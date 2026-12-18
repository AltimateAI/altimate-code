// altimate_change - new file
/**
 * Databricks savings: measures usage facts per SQL warehouse, all-purpose cluster and job of
 * every workspace the connection's system tables show, and hands them to altimate-core, which
 * decides what qualifies and what that saves. The rules and prices live in core; this file only
 * measures.
 */

import * as core from "@altimateai/altimate-core"
import { Flag } from "@opencode-ai/core/flag/flag"
import * as Registry from "../connections/registry"
import { silenceWith, type CoreTelemetrySwitch } from "../core-telemetry"
import type { QueryContext } from "../query-execution"
import { reasonOf, savingsRun } from "./savings-run"
import { resolveFinopsWarehouse } from "./warehouse-resolver"
import type { DatabricksSavingsParams, DatabricksSavingsResult, DatabricksSavingsReport } from "../types"

const SUPPORTED_TYPES = ["databricks"] as const

/** Days of usage the facts cover; the rules price a day of this window. */
const LOOKBACK_DAYS = 7

const DAY_MS = 86_400_000

/**
 * The window ends at 00:00 UTC on its end date, and a run happens at least a day after that: Databricks
 * writes a day's billing records within about 12 hours of the usage, so a shorter wait can read a
 * partly billed last day.
 */
const BILLING_SETTLE_MS = DAY_MS

/** Rows read per query; a query that fills it says so in the result. */
export const ROW_LIMIT = 10_000

const SUBMITTED_CHECK = "Repeated Submitted Runs on All-Purpose Compute"

export { SAVINGS_RUN_LIMIT_MS } from "./savings-run"

/** A SQL warehouse's id in a connection's HTTP path (`/sql/1.0/warehouses/<id>`, or the older `/sql/1.0/endpoints/<id>`). */
const WAREHOUSE_PATH = /\/(?:warehouses|endpoints)\/([0-9a-z]+)\/?$/i

/** List price of a usage row: the price in force when the usage started. */
const LIST_PRICE_JOIN = `LEFT JOIN system.billing.list_prices lp
    ON u.sku_name = lp.sku_name AND u.cloud = lp.cloud
   AND u.usage_start_time >= lp.price_start_time
   AND (lp.price_end_time IS NULL OR u.usage_start_time < lp.price_end_time)`

/** 00:00 UTC on a date, whatever the session time zone (casting a date to a timestamp uses the session's). */
function utcTimestamp(date: string): string {
  return `make_timestamp(year(${date}), month(${date}), day(${date}), 0, 0, 0, 'UTC')`
}

/** The UTC date of a timestamp, whatever the session time zone. */
function utcDate(timestamp: string): string {
  return `CAST(to_utc_timestamp(${timestamp}, current_timezone()) AS DATE)`
}

const WINDOW_START = utcTimestamp("DATE_SUB(p.we_date, 7)")
const WINDOW_END = utcTimestamp("p.we_date")

/**
 * Per-warehouse usage over the seven full UTC days before the parameter, for every warehouse of
 * every workspace the connection's system tables cover, each row naming its workspace. Uptime, busy
 * time and billing all cover the same days. Uptime runs
 * from each event to the next: the last event before the window says whether a warehouse was
 * running when it opened, and a period still open at the window's end closes there, so a warehouse
 * that never stops is measured too. Busy time is the union of the queries' execution intervals, so
 * queries running side by side count their shared time once, and a query that started or waited for
 * compute before the window counts the part it executed inside it.
 */
export const DATABRICKS_WAREHOUSE_FACTS_SQL = `
WITH p AS (
  SELECT CAST(? AS DATE) AS we_date
),
w AS (
  SELECT p.we_date, ${WINDOW_END} AS r, ${WINDOW_START} AS rs
  FROM p
),
inv AS (
  SELECT workspace_id, warehouse_id, warehouse_name, warehouse_type, warehouse_size, delete_time
  FROM system.compute.warehouses
  QUALIFY ROW_NUMBER() OVER (PARTITION BY workspace_id, warehouse_id ORDER BY change_time DESC) = 1
),
ev_in AS (
  SELECT e.workspace_id, e.warehouse_id, e.event_time, e.cluster_count, 1 AS ord
  FROM system.compute.warehouse_events e CROSS JOIN w
  WHERE e.event_time >= w.rs AND e.event_time < w.r
    AND e.workspace_id IN (SELECT workspace_id FROM inv) AND e.warehouse_id IN (SELECT warehouse_id FROM inv)
),
ev_before AS (
  SELECT e.workspace_id, e.warehouse_id, w.rs AS event_time, e.cluster_count, 0 AS ord
  FROM system.compute.warehouse_events e CROSS JOIN w
  WHERE e.event_time < w.rs
    AND e.workspace_id IN (SELECT workspace_id FROM inv) AND e.warehouse_id IN (SELECT warehouse_id FROM inv)
  QUALIFY ROW_NUMBER() OVER (PARTITION BY e.workspace_id, e.warehouse_id ORDER BY e.event_time DESC) = 1
),
ev AS (
  SELECT x.workspace_id, x.warehouse_id, x.cluster_count,
         unix_timestamp(COALESCE(LEAD(x.event_time) OVER (PARTITION BY x.workspace_id, x.warehouse_id ORDER BY x.event_time, x.ord), w.r))
           - unix_timestamp(x.event_time) AS dur_sec
  FROM (SELECT * FROM ev_in UNION ALL SELECT * FROM ev_before) x CROSS JOIN w
),
up AS (
  SELECT workspace_id, warehouse_id,
         SUM(CASE WHEN cluster_count > 0 THEN dur_sec ELSE 0 END)                 AS wall_clock_uptime_sec,
         SUM(CASE WHEN cluster_count > 0 THEN cluster_count * dur_sec ELSE 0 END) AS cluster_weighted_uptime_sec
  FROM ev GROUP BY workspace_id, warehouse_id
),
q AS (
  SELECT h.workspace_id, h.compute.warehouse_id AS warehouse_id,
         h.execution_duration_ms, h.total_task_duration_ms,
         h.waiting_at_capacity_duration_ms, h.spilled_local_bytes,
         (h.execution_status = 'FINISHED'
          AND (h.from_result_cache IS NULL OR h.from_result_cache = false)
          AND COALESCE(h.statement_type, '') NOT IN ('SET', 'USE', 'SHOW', 'DESCRIBE', 'ALTER', 'DROP')
          AND COALESCE(h.execution_duration_ms, 0) > 0) AS is_compute_query
  FROM system.query.history h CROSS JOIN w
  WHERE h.start_time >= w.rs AND h.start_time < w.r AND h.compute.warehouse_id IS NOT NULL
    AND h.workspace_id IN (SELECT workspace_id FROM inv) AND h.compute.warehouse_id IN (SELECT warehouse_id FROM inv)
),
query_exec AS (
  SELECT h.workspace_id, h.compute.warehouse_id AS warehouse_id, w.rs, w.r,
         timestampadd(MILLISECOND, COALESCE(h.waiting_for_compute_duration_ms, 0) + COALESCE(h.waiting_at_capacity_duration_ms, 0)
                                   + COALESCE(h.compilation_duration_ms, 0), h.start_time) AS exec_start,
         h.execution_duration_ms
  FROM system.query.history h CROSS JOIN w
  -- A query that ended in the window can have started well before it: statements execute for up to two
  -- days, after any time waiting for compute or queued. The start_time bound only limits the scan.
  WHERE h.end_time > w.rs AND h.start_time >= w.rs - INTERVAL 7 DAYS AND h.start_time < w.r
    AND h.compute.warehouse_id IS NOT NULL
    AND h.execution_duration_ms > 0
    AND h.workspace_id IN (SELECT workspace_id FROM inv) AND h.compute.warehouse_id IN (SELECT warehouse_id FROM inv)
),
qi AS (
  SELECT workspace_id, warehouse_id, GREATEST(exec_start, rs) AS s,
         LEAST(timestampadd(MILLISECOND, execution_duration_ms, exec_start), r) AS e
  FROM query_exec
  WHERE exec_start < r AND timestampadd(MILLISECOND, execution_duration_ms, exec_start) > rs
),
qf AS (
  SELECT *, CASE WHEN s <= MAX(e) OVER (PARTITION BY workspace_id, warehouse_id ORDER BY s, e
                                        ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) THEN 0 ELSE 1 END AS starts_stretch
  FROM qi
),
qg AS (
  SELECT *, SUM(starts_stretch) OVER (PARTITION BY workspace_id, warehouse_id ORDER BY s, e
                                      ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS stretch
  FROM qf
),
busy AS (
  SELECT workspace_id, warehouse_id, SUM(sec) AS busy_sec FROM (
    SELECT workspace_id, warehouse_id, stretch, (unix_millis(MAX(e)) - unix_millis(MIN(s))) / 1000.0 AS sec
    FROM qg GROUP BY workspace_id, warehouse_id, stretch
  ) GROUP BY workspace_id, warehouse_id
),
aq AS (
  SELECT workspace_id, warehouse_id,
         COUNT(*)                                                   AS total_query_count,
         COUNT_IF(is_compute_query)                                 AS compute_query_count,
         COUNT_IF(is_compute_query AND COALESCE(spilled_local_bytes, 0) = 0)            AS no_spill_query_count,
         COUNT_IF(is_compute_query AND COALESCE(waiting_at_capacity_duration_ms, 0) = 0) AS no_queue_query_count,
         COUNT_IF(is_compute_query AND execution_duration_ms > 0 AND total_task_duration_ms > 0) AS parallelism_query_count,
         MAX(CASE WHEN is_compute_query AND execution_duration_ms > 0 AND total_task_duration_ms > 0
                  THEN total_task_duration_ms * 1.0 / execution_duration_ms END)                AS parallelism_ratio_max,
         try_element_at(sort_array(collect_list(CASE WHEN is_compute_query AND execution_duration_ms > 0 AND total_task_duration_ms > 0
                                                  THEN total_task_duration_ms * 1.0 / execution_duration_ms END)),
                    CAST(FLOOR(COUNT_IF(is_compute_query AND execution_duration_ms > 0 AND total_task_duration_ms > 0) * 0.99) AS INT) + 1)
                                                                    AS parallelism_ratio_p99,
         try_element_at(sort_array(collect_list(CASE WHEN is_compute_query AND execution_duration_ms > 0 AND total_task_duration_ms > 0
                                                  THEN total_task_duration_ms * 1.0 / execution_duration_ms END)),
                    CAST(FLOOR(COUNT_IF(is_compute_query AND execution_duration_ms > 0 AND total_task_duration_ms > 0) * 0.5) AS INT) + 1)
                                                                    AS parallelism_ratio_p50
  FROM q GROUP BY workspace_id, warehouse_id
),
bill_rows AS (
  SELECT u.workspace_id, u.usage_metadata.warehouse_id AS warehouse_id, u.sku_name, u.usage_quantity,
         lp.pricing.default AS price, u.usage_quantity * lp.pricing.default AS cost
  FROM system.billing.usage u
  CROSS JOIN w
  ${LIST_PRICE_JOIN}
  WHERE u.billing_origin_product = 'SQL'
    AND u.usage_metadata.warehouse_id IS NOT NULL
    AND u.workspace_id IN (SELECT workspace_id FROM inv) AND u.usage_metadata.warehouse_id IN (SELECT warehouse_id FROM inv)
    AND u.usage_date >= DATE_SUB(w.we_date, 7) AND u.usage_date < w.we_date
),
bill AS (
  SELECT workspace_id, warehouse_id, SUM(usage_quantity) AS total_dbu_consumed, SUM(COALESCE(cost, 0)) AS total_cost
  FROM bill_rows GROUP BY workspace_id, warehouse_id
),
type_prices AS (
  SELECT MAX(CASE WHEN sku_name LIKE '%SERVERLESS_SQL_COMPUTE%' THEN price END) AS serverless_price_per_dbu
  FROM bill_rows
)
SELECT inv.workspace_id, inv.warehouse_id, inv.warehouse_name, inv.warehouse_type, inv.warehouse_size,
       COALESCE(up.wall_clock_uptime_sec, 0.0)          AS wall_clock_uptime_sec,
       COALESCE(up.cluster_weighted_uptime_sec, 0.0)    AS cluster_weighted_uptime_sec,
       CASE WHEN COALESCE(up.wall_clock_uptime_sec, 0) <= 0 THEN 0.0
            ELSE GREATEST(0.0, LEAST(1.0, 1.0 - COALESCE(busy.busy_sec, 0) / up.wall_clock_uptime_sec)) END AS idle_ratio,
       COALESCE(bill.total_dbu_consumed, 0.0)           AS total_dbu_consumed,
       COALESCE(bill.total_cost, 0.0)                   AS total_cost,
       CASE WHEN bill.total_dbu_consumed > 0 THEN bill.total_cost / bill.total_dbu_consumed ELSE 0.0 END AS price_per_dbu,
       tp.serverless_price_per_dbu,
       COALESCE(aq.total_query_count, 0)                AS total_query_count,
       COALESCE(aq.parallelism_query_count, 0)          AS parallelism_query_count,
       COALESCE(aq.parallelism_ratio_p50, 0.0)          AS parallelism_ratio_p50,
       COALESCE(aq.parallelism_ratio_p99, 0.0)          AS parallelism_ratio_p99,
       COALESCE(aq.parallelism_ratio_max, 0.0)          AS parallelism_ratio_max,
       CASE WHEN aq.compute_query_count > 0 THEN aq.no_spill_query_count * 1.0 / aq.compute_query_count ELSE 1.0 END AS no_spill_query_pct,
       CASE WHEN aq.compute_query_count > 0 THEN aq.no_queue_query_count * 1.0 / aq.compute_query_count ELSE 1.0 END AS no_queue_query_pct
FROM inv
LEFT JOIN up   ON up.workspace_id = inv.workspace_id AND up.warehouse_id = inv.warehouse_id
LEFT JOIN aq   ON aq.workspace_id = inv.workspace_id AND aq.warehouse_id = inv.warehouse_id
LEFT JOIN busy ON busy.workspace_id = inv.workspace_id AND busy.warehouse_id = inv.warehouse_id
LEFT JOIN bill ON bill.workspace_id = inv.workspace_id AND bill.warehouse_id = inv.warehouse_id
CROSS JOIN type_prices tp
WHERE inv.delete_time IS NULL
ORDER BY inv.warehouse_name
`

/**
 * Per all-purpose cluster (created from the UI or API, not deleted) of every workspace the
 * connection's system tables cover: worker node minutes, active UTC days, idle worker minutes (CPU
 * under 5%, CPU wait under 5%, under 10 MB of network a minute), CPU averages, and the
 * all-purpose cost it billed (Databricks does not mark job runs on these billing rows, so their
 * time is included). A minute in which a cluster ran no workers (single-node) measures its driver
 * instead, so a cluster that changes between single-node and workers is measured on what ran each minute.
 * Seven full UTC days before the window end, the parameter.
 */
export const DATABRICKS_CLUSTER_FACTS_SQL = `
WITH p AS (
  SELECT CAST(? AS DATE) AS we_date
),
inv AS (
  SELECT workspace_id, cluster_id, cluster_name, auto_termination_minutes, cluster_source, delete_time
  FROM system.compute.clusters
  QUALIFY ROW_NUMBER() OVER (PARTITION BY workspace_id, cluster_id ORDER BY change_time DESC) = 1
),
all_nodes AS (
  SELECT n.workspace_id, n.cluster_id, n.start_time, n.end_time, COALESCE(n.driver, false) AS is_driver,
         COALESCE(n.cpu_user_percent, 0) + COALESCE(n.cpu_system_percent, 0)        AS cpu_active,
         COALESCE(n.cpu_wait_percent, 0)                                              AS cpu_wait,
         COALESCE(n.network_sent_bytes, 0) + COALESCE(n.network_received_bytes, 0)    AS network_bytes
  FROM system.compute.node_timeline n CROSS JOIN p
  WHERE n.start_time >= ${WINDOW_START} AND n.start_time < ${WINDOW_END}
    AND n.cluster_id IN (SELECT cluster_id FROM inv)
),
nodes AS (
  SELECT * FROM (
    SELECT *, MAX(CASE WHEN is_driver THEN 0 ELSE 1 END)
                OVER (PARTITION BY workspace_id, cluster_id, date_trunc('MINUTE', start_time)) AS has_workers
    FROM all_nodes
  ) WHERE is_driver = (has_workers = 0)
),
util AS (
  SELECT workspace_id, cluster_id,
         COUNT(DISTINCT ${utcDate("start_time")})                                    AS active_util_days,
         SUM(timestampdiff(MINUTE, start_time, end_time))                              AS total_node_minutes,
         COUNT(*)                                                                      AS total_worker_minutes,
         COUNT_IF(cpu_active < 5.0 AND cpu_wait < 5.0 AND network_bytes < 10485760)    AS idle_node_minutes,
         AVG(cpu_active)                                                               AS avg_cpu_active_pct,
         MAX(cpu_active)                                                               AS peak_cpu_active_pct
  FROM nodes GROUP BY workspace_id, cluster_id
),
bill AS (
  SELECT u.workspace_id, u.usage_metadata.cluster_id AS cluster_id, SUM(u.usage_quantity * lp.pricing.default) AS total_cost
  FROM system.billing.usage u CROSS JOIN p
  ${LIST_PRICE_JOIN}
  WHERE u.billing_origin_product = 'ALL_PURPOSE'
    AND u.usage_metadata.cluster_id IS NOT NULL
    AND u.usage_date >= DATE_SUB(p.we_date, 7) AND u.usage_date < p.we_date
  GROUP BY u.workspace_id, u.usage_metadata.cluster_id
)
SELECT inv.workspace_id, inv.cluster_id, inv.cluster_name, inv.auto_termination_minutes,
       util.total_node_minutes, util.active_util_days, util.total_worker_minutes, util.idle_node_minutes,
       util.avg_cpu_active_pct, util.peak_cpu_active_pct,
       COALESCE(bill.total_cost, 0.0) AS total_cost
FROM inv
JOIN util ON util.workspace_id = inv.workspace_id AND util.cluster_id = inv.cluster_id
LEFT JOIN bill ON bill.workspace_id = inv.workspace_id AND bill.cluster_id = inv.cluster_id
WHERE inv.delete_time IS NULL AND inv.cluster_source IN ('UI', 'API')
ORDER BY COALESCE(bill.total_cost, 0.0) DESC, inv.cluster_name
`

/**
 * Task runs on live all-purpose clusters (created from the UI or API, not deleted) in the window,
 * through the compute the task timeline names: each timeline row counted once, for the lowest
 * cluster id it names, then summed per run, task and cluster. Shared by the job and submitted-run
 * queries, so both see the same runs.
 */
const ALL_PURPOSE_RUN_CTES = `clusters AS (
  SELECT workspace_id, cluster_id, cluster_name FROM (
    SELECT workspace_id, cluster_id, cluster_name, cluster_source, delete_time
    FROM system.compute.clusters
    QUALIFY ROW_NUMBER() OVER (PARTITION BY workspace_id, cluster_id ORDER BY change_time DESC) = 1
  )
  WHERE delete_time IS NULL AND cluster_source IN ('UI', 'API')
),
timeline AS (
  SELECT t.workspace_id, t.job_id, COALESCE(NULLIF(TRIM(t.task_key), ''), '(no task key)') AS task_key,
         COALESCE(NULLIF(t.job_run_id, ''), t.run_id) AS job_run_id,
         t.run_id, t.period_start_time, t.period_end_time, explode(t.compute_ids) AS compute_id
  FROM system.lakeflow.job_task_run_timeline t CROSS JOIN p
  WHERE t.period_start_time >= ${WINDOW_START} AND t.period_start_time < ${WINDOW_END}
    AND t.job_id IS NOT NULL AND t.job_id <> ''
),
timeline_row AS (
  SELECT tl.workspace_id, tl.job_id, tl.task_key, tl.job_run_id, tl.run_id, tl.period_start_time,
         MIN(c.cluster_id) AS cluster_id,
         MAX(timestampdiff(SECOND, tl.period_start_time, tl.period_end_time)) AS seconds
  FROM timeline tl
  JOIN clusters c ON c.workspace_id = tl.workspace_id AND c.cluster_id = tl.compute_id
  GROUP BY tl.workspace_id, tl.job_id, tl.task_key, tl.job_run_id, tl.run_id, tl.period_start_time
),
run_on_cluster AS (
  SELECT workspace_id, job_id, task_key, job_run_id, cluster_id, SUM(seconds) AS seconds
  FROM timeline_row
  GROUP BY workspace_id, job_id, task_key, job_run_id, cluster_id
)`

/**
 * Each cluster's all-purpose billing in the window (each billed period once, however many SKUs bill
 * it) and each workspace's classic jobs-compute rate. Shared by the job and submitted-run queries:
 * core refuses rows that disagree on them. Serverless jobs bill well above classic jobs compute, so
 * they stay out of the rate a job moved off an all-purpose cluster would pay.
 */
const CLUSTER_BILL_CTES = `bill AS (
  SELECT u.workspace_id, u.usage_metadata.cluster_id AS cluster_id, u.billing_origin_product AS product,
         COALESCE(u.product_features.is_serverless, false) AS serverless,
         u.usage_start_time, u.usage_end_time, u.usage_quantity AS dbus, u.usage_quantity * lp.pricing.default AS cost
  FROM system.billing.usage u CROSS JOIN p
  ${LIST_PRICE_JOIN}
  WHERE u.billing_origin_product IN ('ALL_PURPOSE', 'JOBS')
    AND u.usage_date >= DATE_SUB(p.we_date, 7) AND u.usage_date < p.we_date
),
billed_period AS (
  SELECT workspace_id, cluster_id, usage_start_time, usage_end_time,
         SUM(COALESCE(cost, 0)) AS cost, SUM(dbus) AS dbus,
         timestampdiff(SECOND, usage_start_time, usage_end_time) AS seconds
  FROM bill WHERE product = 'ALL_PURPOSE' AND cluster_id IS NOT NULL
  GROUP BY workspace_id, cluster_id, usage_start_time, usage_end_time
),
cluster_bill AS (
  SELECT workspace_id, cluster_id, SUM(cost) AS cost, SUM(dbus) AS dbus, SUM(seconds) / 3600.0 AS billed_hours
  FROM billed_period GROUP BY workspace_id, cluster_id
),
jobs_rate AS (
  SELECT workspace_id, CASE WHEN SUM(dbus) > 0 THEN SUM(COALESCE(cost, 0)) / SUM(dbus) END AS rate
  FROM bill WHERE product = 'JOBS' AND NOT serverless GROUP BY workspace_id
)`

/**
 * Per job task of every workspace the connection's system tables cover that ran on an all-purpose
 * cluster (created from the UI or API, not deleted) in the window, one row per job, task, cluster
 * and trigger: its runs and hours, what started them, and the cluster's own all-purpose billing and
 * the workspace's jobs-compute rate to price them. The task timeline names the compute a run used
 * (billing does not name the job on all-purpose compute). It splits a run into contiguous rows cut
 * at each hour, so a run's hours are the sum of its rows, credited to the cluster it spent most of
 * them on. Deleted jobs, one-time submissions (`SUBMIT_RUN`, which the submitted-run check
 * reads), and runs with no row in the job run timeline (which cannot be told from a submission) are left out. Job ids repeat across workspaces, so every key pairs the
 * workspace with the id. Seven full days before the window end, the parameter.
 */
export const DATABRICKS_JOB_FACTS_SQL = `
WITH p AS (
  SELECT CAST(? AS DATE) AS we_date
),
${ALL_PURPOSE_RUN_CTES},
task_run AS (
  SELECT workspace_id, job_id, task_key, job_run_id,
         MIN_BY(cluster_id, struct(-seconds, cluster_id)) AS cluster_id,
         SUM(seconds) / 3600.0 AS hours
  FROM run_on_cluster
  GROUP BY workspace_id, job_id, task_key, job_run_id
),
run_trigger AS (
  SELECT r.workspace_id, r.run_id, MAX(r.trigger_type) AS trigger_type,
         MAX(CASE WHEN r.run_type = 'SUBMIT_RUN' THEN 1 ELSE 0 END) AS submitted
  FROM system.lakeflow.job_run_timeline r CROSS JOIN p
  WHERE r.period_start_time >= ${WINDOW_START} AND r.period_start_time < ${WINDOW_END}
  GROUP BY r.workspace_id, r.run_id
),
task AS (
  SELECT tr.workspace_id, tr.job_id, tr.task_key, tr.cluster_id, rt.trigger_type,
         COUNT(*) AS task_runs, SUM(tr.hours) AS task_hours
  FROM task_run tr
  JOIN run_trigger rt ON rt.workspace_id = tr.workspace_id AND rt.run_id = tr.job_run_id
  WHERE rt.submitted = 0
  GROUP BY tr.workspace_id, tr.job_id, tr.task_key, tr.cluster_id, rt.trigger_type
),
${CLUSTER_BILL_CTES},
inv AS (
  SELECT workspace_id, job_id, name, delete_time FROM system.lakeflow.jobs
  QUALIFY ROW_NUMBER() OVER (PARTITION BY workspace_id, job_id ORDER BY change_time DESC) = 1
)
SELECT t.workspace_id, t.job_id, COALESCE(NULLIF(TRIM(inv.name), ''), 'job ' || t.job_id) AS job_name,
       t.task_key, t.trigger_type, t.cluster_id AS host_cluster_id,
       COALESCE(NULLIF(TRIM(c.cluster_name), ''), t.cluster_id) AS host_cluster_name,
       t.task_runs, t.task_hours,
       COALESCE(cb.cost, 0) AS host_cluster_cost,
       COALESCE(cb.dbus, 0) AS host_cluster_dbus,
       COALESCE(cb.billed_hours, 0) AS host_cluster_billed_hours,
       jr.rate AS jobs_rate_per_dbu
FROM task t
JOIN clusters c ON c.workspace_id = t.workspace_id AND c.cluster_id = t.cluster_id
LEFT JOIN inv ON inv.workspace_id = t.workspace_id AND inv.job_id = t.job_id
LEFT JOIN cluster_bill cb ON cb.workspace_id = t.workspace_id AND cb.cluster_id = t.cluster_id
LEFT JOIN jobs_rate jr ON jr.workspace_id = t.workspace_id
WHERE inv.delete_time IS NULL
ORDER BY t.task_hours DESC, t.workspace_id, t.job_id, t.task_key, t.cluster_id, t.trigger_type
`

/**
 * Per-run tokens a submitted run's name carries: UUIDs (dashed or underscored), dates with an
 * optional time and zone, `yyyymmdd_hhmmss` stamps, and runs of 10 or more digits. Shorter numbers
 * are usually part of the name and stay. The list and the folding below are Altimate's pipeline's,
 * so a workload is named here as the pipeline names it.
 */
export const RUN_NAME_TOKENS = [
  "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}",
  "[0-9a-fA-F]{8}_[0-9a-fA-F]{4}_[0-9a-fA-F]{4}_[0-9a-fA-F]{4}_[0-9a-fA-F]{12}",
  "[0-9]{4}[-_/][0-9]{2}[-_/][0-9]{2}([-_ T][0-9]{2}[-_:][0-9]{2}([-_:][0-9]{2})?([.][0-9]{1,6})?([+-][0-9]{2}:?[0-9]{2}|Z)?)?",
  "[0-9]{8}[-_][0-9]{6}",
  "[0-9]{10,}",
] as const
/** Two or more separators left where a token was are folded into one `_`. */
export const RUN_NAME_SEPARATORS = "[-_. ]{2,}"
export const RUN_NAME_TRAILING = "[-_ .:]+$"

function normalizedRunNameSql(column: string): string {
  let out = `COALESCE(${column}, '')`
  for (const token of RUN_NAME_TOKENS) out = `regexp_replace(${out}, '${token}', '')`
  return `TRIM(regexp_replace(regexp_replace(${out}, '${RUN_NAME_SEPARATORS}', '_'), '${RUN_NAME_TRAILING}', ''))`
}

/**
 * Per workload of one-time submissions (`SUBMIT_RUN`) on an all-purpose cluster, across every
 * workspace the connection's system tables cover: one row per orchestrator, normalized run name
 * and cluster, with its submissions and hours, and the cluster's billing and the workspace's
 * jobs-compute rate as the job query reads them. Each submission mints a new job id, so the run
 * name names the workload. A run goes to the cluster its task runs spent most time on, with all
 * their hours. A name under 3 characters once its tokens are removed, or `Untitled`, names no
 * workload. The orchestrator is read from the raw name as Altimate's pipeline reads it. Seven
 * full days before the window end, the parameter.
 */
export const DATABRICKS_SUBMIT_RUN_FACTS_SQL = `
WITH p AS (
  SELECT CAST(? AS DATE) AS we_date
),
${ALL_PURPOSE_RUN_CTES},
run_cluster AS (
  SELECT workspace_id, job_run_id,
         MIN_BY(cluster_id, struct(-seconds, cluster_id)) AS cluster_id,
         SUM(seconds) / 3600.0 AS hours
  FROM (
    SELECT workspace_id, job_run_id, cluster_id, SUM(seconds) AS seconds
    FROM run_on_cluster GROUP BY workspace_id, job_run_id, cluster_id
  )
  GROUP BY workspace_id, job_run_id
),
submitted AS (
  SELECT r.workspace_id, r.run_id, MAX(r.run_name) AS raw_name
  FROM system.lakeflow.job_run_timeline r CROSS JOIN p
  WHERE r.period_start_time >= ${WINDOW_START} AND r.period_start_time < ${WINDOW_END}
    AND r.run_type = 'SUBMIT_RUN'
  GROUP BY r.workspace_id, r.run_id
),
named AS (
  SELECT workspace_id, run_id,
         CASE
           WHEN left(raw_name, 4) = 'ADF_' THEN 'ADF'
           WHEN raw_name LIKE 'MLflow Run for%' THEN 'MLFLOW'
           WHEN lower(raw_name) LIKE 'automl%' THEN 'AUTOML'
           ELSE 'API_SUBMIT'
         END AS orchestrator,
         ${normalizedRunNameSql("raw_name")} AS run_name
  FROM submitted WHERE raw_name IS NOT NULL AND raw_name <> ''
),
workload AS (
  SELECT n.workspace_id, n.orchestrator, n.run_name, rc.cluster_id,
         COUNT(*) AS submit_runs, SUM(rc.hours) AS run_hours
  FROM named n
  JOIN run_cluster rc ON rc.workspace_id = n.workspace_id AND rc.job_run_id = n.run_id
  WHERE length(n.run_name) >= 3 AND lower(n.run_name) <> 'untitled'
  GROUP BY n.workspace_id, n.orchestrator, n.run_name, rc.cluster_id
),
${CLUSTER_BILL_CTES}
SELECT w.workspace_id, w.orchestrator, w.run_name, w.cluster_id AS host_cluster_id,
       COALESCE(NULLIF(TRIM(c.cluster_name), ''), w.cluster_id) AS host_cluster_name,
       w.submit_runs, w.run_hours,
       COALESCE(cb.cost, 0) AS host_cluster_cost,
       COALESCE(cb.dbus, 0) AS host_cluster_dbus,
       COALESCE(cb.billed_hours, 0) AS host_cluster_billed_hours,
       jr.rate AS jobs_rate_per_dbu
FROM workload w
JOIN clusters c ON c.workspace_id = w.workspace_id AND c.cluster_id = w.cluster_id
LEFT JOIN cluster_bill cb ON cb.workspace_id = w.workspace_id AND cb.cluster_id = w.cluster_id
LEFT JOIN jobs_rate jr ON jr.workspace_id = w.workspace_id
ORDER BY w.run_hours DESC, w.workspace_id, w.orchestrator, w.run_name, w.cluster_id
`

/** Core's rules: a `DatabricksSavingsInput` as JSON in, the report out. */
export type RulesEngine = (input: string) => DatabricksSavingsReport

type CoreModule = { databricksSavings?: unknown } & CoreTelemetrySwitch

/**
 * The installed core's rules, or null when its binary predates them. In assessment mode core's own
 * usage event is switched off first: core reads its telemetry opt-out variables or `initSdk`, not
 * assessment mode, and a variable set from here does not reach it. `initSdk` only stores the setting.
 */
export function rulesEngine(lib: CoreModule = core as unknown as CoreModule): RulesEngine | null {
  const found = lib.databricksSavings
  if (typeof found !== "function") return null
  if (Flag.ALTIMATE_ASSESSMENT_MODE) silenceWith(lib)
  return found as RulesEngine
}

/**
 * The seven-day window the facts cover: it ends at 00:00 UTC on `end`, the latest date whose midnight is
 * at least `settleMs` past, so the sources have recorded the window's last day in full.
 */
export function savingsWindow(nowMs: number, settleMs: number): { start: string; end: string } {
  const today = Math.floor((nowMs - settleMs) / DAY_MS) * DAY_MS
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)
  return { start: day(today - LOOKBACK_DAYS * DAY_MS), end: day(today) }
}

function num(value: unknown): number {
  const parsed = typeof value === "bigint" ? Number(value) : Number(value ?? 0)
  return Number.isFinite(parsed) ? parsed : 0
}

/** One returned row as the facts core reads; database types are coerced here, not in core. */
export function toFacts(row: Record<string, unknown>) {
  const id = String(row.warehouse_id ?? "")
  const serverless = row.serverless_price_per_dbu
  return {
    warehouse_id: id,
    workspace_id: row.workspace_id == null ? null : String(row.workspace_id),
    warehouse_name: String(row.warehouse_name ?? id),
    warehouse_type: String(row.warehouse_type ?? ""),
    warehouse_size: row.warehouse_size == null ? null : String(row.warehouse_size),
    wall_clock_uptime_sec: num(row.wall_clock_uptime_sec),
    cluster_weighted_uptime_sec: num(row.cluster_weighted_uptime_sec),
    idle_ratio: num(row.idle_ratio),
    total_dbu_consumed: num(row.total_dbu_consumed),
    total_cost: num(row.total_cost),
    price_per_dbu: num(row.price_per_dbu),
    serverless_price_per_dbu: serverless == null ? null : num(serverless),
    total_query_count: Math.round(num(row.total_query_count)),
    parallelism_query_count: Math.round(num(row.parallelism_query_count)),
    parallelism_ratio_p50: num(row.parallelism_ratio_p50),
    parallelism_ratio_p99: num(row.parallelism_ratio_p99),
    parallelism_ratio_max: num(row.parallelism_ratio_max),
    no_spill_query_pct: num(row.no_spill_query_pct),
    no_queue_query_pct: num(row.no_queue_query_pct),
  }
}

/** One cluster row as the facts core reads. */
export function toClusterFacts(row: Record<string, unknown>) {
  const id = String(row.cluster_id ?? "")
  const autoTermination = row.auto_termination_minutes
  return {
    cluster_id: id,
    workspace_id: row.workspace_id == null ? null : String(row.workspace_id),
    cluster_name: String(row.cluster_name ?? id),
    auto_termination_minutes: autoTermination == null ? null : Math.max(0, Math.round(num(autoTermination))),
    total_node_minutes: num(row.total_node_minutes),
    active_util_days: Math.round(num(row.active_util_days)),
    total_worker_minutes: num(row.total_worker_minutes),
    idle_node_minutes: num(row.idle_node_minutes),
    avg_cpu_active_pct: num(row.avg_cpu_active_pct),
    peak_cpu_active_pct: num(row.peak_cpu_active_pct),
    total_cost: num(row.total_cost),
  }
}

/** One job task row as the facts core reads. */
export function toJobFacts(row: Record<string, unknown>) {
  const id = String(row.job_id ?? "")
  const cluster = String(row.host_cluster_id ?? "")
  const rate = row.jobs_rate_per_dbu
  return {
    job_id: id,
    workspace_id: row.workspace_id == null ? null : String(row.workspace_id),
    job_name: String(row.job_name ?? `job ${id}`),
    task_key: String(row.task_key ?? ""),
    trigger_type: row.trigger_type == null ? null : String(row.trigger_type),
    host_cluster_id: cluster,
    host_cluster_name: String(row.host_cluster_name || cluster),
    task_runs: Math.round(num(row.task_runs)),
    task_hours: num(row.task_hours),
    host_cluster_cost: num(row.host_cluster_cost),
    host_cluster_dbus: num(row.host_cluster_dbus),
    host_cluster_billed_hours: num(row.host_cluster_billed_hours),
    jobs_rate_per_dbu: rate == null ? null : num(rate),
  }
}

/** One submitted-workload row as the facts core reads. */
export function toSubmitRunFacts(row: Record<string, unknown>) {
  const cluster = String(row.host_cluster_id ?? "")
  const rate = row.jobs_rate_per_dbu
  return {
    workspace_id: row.workspace_id == null ? null : String(row.workspace_id),
    orchestrator: String(row.orchestrator ?? ""),
    run_name: String(row.run_name ?? ""),
    host_cluster_id: cluster,
    host_cluster_name: String(row.host_cluster_name || cluster),
    submit_runs: Math.round(num(row.submit_runs)),
    run_hours: num(row.run_hours),
    host_cluster_cost: num(row.host_cluster_cost),
    host_cluster_dbus: num(row.host_cluster_dbus),
    host_cluster_billed_hours: num(row.host_cluster_billed_hours),
    jobs_rate_per_dbu: rate == null ? null : num(rate),
  }
}

type BilledRow = Pick<
  ReturnType<typeof toJobFacts>,
  "workspace_id" | "host_cluster_id" | "host_cluster_cost" | "host_cluster_dbus" | "host_cluster_billed_hours" | "jobs_rate_per_dbu"
>

/**
 * The job and submitted-run queries read billing separately, and billing rows can land between
 * them; core refuses rows that disagree on a cluster's bill or a workspace's jobs rate. A
 * submitted row takes the job rows' figures where both name the cluster or workspace.
 */
export function alignBilling<T extends BilledRow>(jobs: BilledRow[], submitted: T[]): T[] {
  const clusters = new Map<string, BilledRow>()
  const rates = new Map<string, number | null>()
  for (const job of jobs) {
    clusters.set(`${job.workspace_id ?? ""}/${job.host_cluster_id.trim()}`, job)
    rates.set(job.workspace_id ?? "", job.jobs_rate_per_dbu)
  }
  return submitted.map((row) => {
    const bill = clusters.get(`${row.workspace_id ?? ""}/${row.host_cluster_id.trim()}`)
    const workspace = row.workspace_id ?? ""
    return {
      ...row,
      host_cluster_id: row.host_cluster_id.trim(),
      ...(bill && {
        host_cluster_cost: bill.host_cluster_cost,
        host_cluster_dbus: bill.host_cluster_dbus,
        host_cluster_billed_hours: bill.host_cluster_billed_hours,
      }),
      ...(rates.has(workspace) && { jobs_rate_per_dbu: rates.get(workspace) ?? null }),
    }
  })
}

function records(result: { columns: string[]; rows: unknown[][] }): Record<string, unknown>[] {
  return result.rows.map((row) => Object.fromEntries(result.columns.map((name, at) => [name, row[at]])))
}

/** The SQL warehouse a connection's queries run on, from its http_path; undefined when it names none. */
function sqlWarehouseOf(connection: string): string | undefined {
  const config = Registry.getConfig(connection) as Record<string, unknown> | undefined
  return WAREHOUSE_PATH.exec(String(config?.http_path ?? config?.httpPath ?? ""))?.[1]
}

/** With no connection named: the first Databricks connection that runs through a SQL warehouse, if any. */
function preferredConnection(): string | undefined {
  return Registry.list().warehouses.find((one) => {
    // `connections.json` is edited by hand: a `type` that is not a string is not Databricks.
    if (typeof one.type !== "string" || one.type.toLowerCase() !== "databricks") return false
    return sqlWarehouseOf(one.name) !== undefined
  })?.name
}

function resolveConnection(warehouse: string | undefined) {
  return resolveFinopsWarehouse({
    requested: warehouse?.trim() || preferredConnection(),
    supportedTypes: SUPPORTED_TYPES,
    operationName: "The Databricks savings check",
  })
}

const notOnWarehouse = (connection: string) =>
  `Connection ${JSON.stringify(connection)} does not go through a SQL warehouse. ` +
  "Its http_path must name one (/sql/1.0/warehouses/<id>): the check's queries run on that warehouse."

/** The connection a check with this `warehouse` argument runs on, or why it cannot run on one. */
export function savingsConnection(warehouse?: string): { warehouse: string } | { error: string } {
  const resolved = resolveConnection(warehouse)
  if (resolved.kind === "error") return { error: resolved.error }
  return sqlWarehouseOf(resolved.warehouse) ? { warehouse: resolved.warehouse } : { error: notOnWarehouse(resolved.warehouse) }
}

/** `rules` defaults to the installed core's; tests pass their own. */
export async function databricksSavings(
  params: DatabricksSavingsParams,
  rules: RulesEngine | null = rulesEngine(),
  context?: QueryContext,
): Promise<DatabricksSavingsResult> {
  const window = savingsWindow(params.now_ms ?? Date.now(), BILLING_SETTLE_MS)
  const failed = (error: string): DatabricksSavingsResult => ({ success: false, window, error })

  const resolved = resolveConnection(params.warehouse)
  if (resolved.kind === "error") return failed(resolved.error)

  const runsOn = sqlWarehouseOf(resolved.warehouse)
  if (!runsOn) return failed(notOnWarehouse(resolved.warehouse))

  if (!rules) {
    return failed("This altimate-code build's altimate-core has no Databricks savings rules. Update altimate-code, then try again.")
  }

  const run = savingsRun(context)
  const signal = run.signal

  try {
    const connector = await run.beforeStop(() => Registry.get(resolved.warehouse), "Connecting to the warehouse")
    const binds = [window.end]
    // A query that fills the row limit reads only its first rows; the result names it.
    const limited: string[] = []
    const read = async (what: string, sql: string, rows = what) => {
      const result = await run.query(connector, what, sql, ROW_LIMIT, binds)
      if (result.truncated) limited.push(rows)
      return records(result)
    }
    const warehouses = await read("SQL warehouses", DATABRICKS_WAREHOUSE_FACTS_SQL)
    if (warehouses.length === 0) {
      return failed(
        `No SQL warehouses were found in system.compute.warehouses. The check reads every workspace's warehouses there; ` +
          `warehouse ${runsOn} only runs the queries.`,
      )
    }
    // A table the connection may not read stops only its own check; the rest still report.
    const skipped: { check: string; reason: string }[] = []
    const optional = async (check: string, what: string, sql: string, rows = what) => {
      try {
        return await read(what, sql, rows)
      } catch (e) {
        if (signal?.aborted) throw e
        skipped.push({ check, reason: reasonOf(e) })
        return []
      }
    }
    const clusters = await optional("Idle Cluster Detection", "all-purpose clusters", DATABRICKS_CLUSTER_FACTS_SQL)
    // Every job and submitted-run row repeats its host cluster's whole bill, and core splits that bill across
    // the rows it is given. A cut list leaves peers out, so the rest would each take too much of it: a check
    // that fills the row limit is not run.
    const sharedBilling = async (check: string, what: string, sql: string, rows: string) => {
      const found = await optional(check, what, sql, rows)
      const cut = limited.indexOf(rows)
      if (cut === -1) return found
      limited.splice(cut, 1)
      skipped.push({
        check,
        reason: `more than the ${ROW_LIMIT.toLocaleString("en-US")}-row limit of ${rows}, and a partial list would overstate each one's share of its cluster's bill`,
      })
      return []
    }
    const jobs = await sharedBilling("Job Running on All-Purpose Compute", "jobs", DATABRICKS_JOB_FACTS_SQL, "job task rows")
    const submitted = await sharedBilling(SUBMITTED_CHECK, "submitted runs", DATABRICKS_SUBMIT_RUN_FACTS_SQL, "submitted workload rows")
    const jobFacts = jobs.map(toJobFacts)
    const input = {
      lookback_days: LOOKBACK_DAYS,
      warehouses: warehouses.map(toFacts),
      clusters: clusters.map(toClusterFacts),
      jobs: jobFacts,
      submit_runs: alignBilling(jobFacts, submitted.map(toSubmitRunFacts)),
    }
    let report: DatabricksSavingsReport
    try {
      report = rules(JSON.stringify(input))
    } catch (e) {
      // Core refuses the whole input over one bad value. If the warehouses alone pass, the
      // cluster and job checks are named as skipped instead of losing every finding.
      if (input.clusters.length === 0 && input.jobs.length === 0 && input.submit_runs.length === 0) throw e
      report = rules(JSON.stringify({ ...input, clusters: [], jobs: [], submit_runs: [] }))
      const reason = `core refused their facts: ${reasonOf(e, 240)}`
      if (input.clusters.length > 0) skipped.push({ check: "Idle Cluster Detection", reason })
      if (input.jobs.length > 0) skipped.push({ check: "Job Running on All-Purpose Compute", reason })
      if (input.submit_runs.length > 0) skipped.push({ check: SUBMITTED_CHECK, reason })
      clusters.length = 0
      jobs.length = 0
      submitted.length = 0
    }
    // Every workspace a checked row came from, whether or not it has a finding or a SQL warehouse.
    const workspaces = new Set(
      [...warehouses, ...clusters, ...jobs, ...submitted]
        .map((row) => (row.workspace_id == null ? "" : String(row.workspace_id).trim()))
        .filter((id) => id !== ""),
    )
    return {
      success: true,
      window,
      warehouse: resolved.warehouse,
      ran_on: runsOn,
      workspaces_checked: workspaces.size,
      warehouses_checked: warehouses.length,
      clusters_checked: clusters.length,
      // The query gives a row per task, cluster and trigger: each job is counted once.
      jobs_checked: new Set(jobs.map((row) => `${row.workspace_id ?? ""}/${row.job_id}`)).size,
      // A row per workload and cluster: each workload is counted once.
      submitted_workloads_checked: new Set(
        submitted.map((row) => `${row.workspace_id ?? ""}/${row.orchestrator}/${row.run_name}`),
      ).size,
      skipped,
      limited,
      // What each warehouse is and costs now, so a later run can tell what changed.
      warehouses: warehouses.map((row) => ({
        id: String(row.warehouse_id ?? ""),
        workspace_id: row.workspace_id == null ? null : String(row.workspace_id),
        name: String(row.warehouse_name ?? row.warehouse_id ?? ""),
        type: String(row.warehouse_type ?? ""),
        size: row.warehouse_size == null ? null : String(row.warehouse_size),
        window_cost: num(row.total_cost),
      })),
      report,
    }
  } catch (e) {
    return failed(e instanceof Error ? e.message : String(e))
  }
}
