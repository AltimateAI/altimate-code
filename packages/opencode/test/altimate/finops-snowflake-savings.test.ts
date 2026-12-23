import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { initTool } from "./tool-fixture"
import * as Dispatcher from "../../src/altimate/native/dispatcher"
import * as Registry from "../../src/altimate/native/connections/registry"
import { Permission } from "../../src/permission"
import {
  LIST_PRICE_PER_CREDIT,
  ROW_LIMIT,
  SAVINGS_RUN_LIMIT_MS,
  SHOW_ROW_LIMIT,
  SNOWFLAKE_IDENTITY_EVENTS_SQL,
  SNOWFLAKE_METERING_FACTS_SQL,
  SNOWFLAKE_PERIOD_FACTS_SQL,
  SNOWFLAKE_QUERY_FACTS_SQL,
  SNOWFLAKE_RATE_SQL,
  SNOWFLAKE_RESTART_FACTS_SQL,
  SNOWFLAKE_WAREHOUSES_SQL,
  buildFacts,
  creditPrice,
  rulesEngine,
  snowflakeSavings,
  ACCOUNT_USAGE_GRANT,
} from "../../src/altimate/native/finops/snowflake-savings"
import { FinopsSnowflakeSavingsTool, formatSavings } from "../../src/altimate/tools/finops-snowflake-savings"
import type { SnowflakeSavingsResult } from "../../src/altimate/native/types"
import { RunBudget } from "../../src/altimate/run-budget"

/** Every spy a test installs, restored after it whether or not its assertions passed. */
const spies: { mockRestore(): void }[] = []
const tracked = <T extends { mockRestore(): void }>(spy: T): T => (spies.push(spy), spy)
afterEach(() => {
  for (const spy of spies.splice(0).reverse()) spy.mockRestore()
})

function stubCtx(): any {
  return { sessionID: "test", messageID: "test", agent: "test", abort: new AbortController().signal, metadata: () => {}, ask: async () => {} }
}

const finding = (check_id: string, evidence: Record<string, unknown>, monthly_min: number, monthly_max: number) => ({
  check_id,
  title: { high_idle_time: "High Idle Time", downsize_warehouse: "Downsize Warehouse", underutilized_cluster: "Underutilized Cluster", frequent_restart_overcharge: "Frequent Restart Overcharge" }[check_id],
  resource_type: "sql_warehouse",
  resource_id: "7",
  resource_name: "BI_WH",
  workspace_id: null,
  severity: "medium",
  daily_min: monthly_min / 30,
  daily_max: monthly_max / 30,
  monthly_min,
  monthly_max,
  evidence,
})

const REPORT = {
  success: true,
  window: { start: "2026-11-11", end: "2026-11-18" },
  warehouse: "sf",
  ran_on: "BI_WH",
  warehouses_checked: 3,
  price: { per_credit: 3, source: "rate_sheet", as_of: "2026-11-17" },
  skipped: [],
  limited: [],
  warehouses: [{ id: "7", name: "BI_WH", type: "STANDARD", size: "Large", window_cost: 42 }],
  report: {
    lookback_days: 7,
    price_per_credit: 3,
    findings: [
      finding("downsize_warehouse", { kind: "downsize_warehouse", current_size: "Large", recommended_size: "Medium", short_period_percent: 95, sub_five_second_percent: 91.5, query_count: 1200, cost_basis: 42, price_per_credit: 3 }, 54, 90),
      finding("high_idle_time", { kind: "high_idle_time", idle_ratio: 0.6, idle_seconds: 7200, active_seconds: 12000, flagged_days: ["2026-11-11", "2026-11-12"], credits_used: 10, price_per_credit: 3, wasted_cost: 18 }, 54, 77.14),
      finding("frequent_restart_overcharge", { kind: "frequent_restart", bounces: 12, double_billed_seconds: 300, credits_per_hour: 4, flagged_days: ["2026-11-11"], price_per_credit: 3 }, 4.29, 6.43),
      finding("underutilized_cluster", { kind: "underutilized_cluster", max_cluster_count: 2, recommended_max_cluster_count: 1, highest_idle_percent: 70, dwarfed_runtime_percent: null, below_idle_percent: null, flagged_days: ["2026-11-13"] }, 0, 0),
    ],
    total: { monthly_min: 54, monthly_max: 90, resources: 1 },
    what_if: [],
  },
} as unknown as SnowflakeSavingsResult

describe("finops_snowflake_savings tool", () => {
  // The tool resolves the connection before it asks, so each run needs one configured.
  beforeEach(() => {
    Dispatcher.reset()
    Registry.setConfigs({ sf: { type: "snowflake", account: "a", user: "u", password: "p", warehouse: "BI_WH" } } as any)
  })
  afterEach(() => Registry.reset())

  test("gives Claude the total, each finding with its evidence, and the whole report as metadata", async () => {
    Dispatcher.register("finops.snowflake_savings" as any, async () => REPORT)
    const tool = await initTool(FinopsSnowflakeSavingsTool)
    const result = await tool.execute({ warehouse: "sf" }, stubCtx())
    expect(result.title).toBe("Snowflake Savings: $54.00–$90.00 a month on 1 warehouse")
    expect(result.metadata.report).toEqual(REPORT.report)
    expect(result.metadata.price).toEqual(REPORT.price)
    expect(result.output).toContain("3 warehouses checked, the 7 days to 2026-11-18, at $3.00 a credit from the account's rate sheet")
    expect(result.output).toContain("BI_WH (warehouse) · Downsize Warehouse · $54.00–$90.00 a month (medium)")
    expect(result.output).toContain("Large could be Medium: 95.0% of its active periods lasted 80 seconds or less; 91.5% of 1,200 queries ran in 5 seconds or less")
    expect(result.output).toContain("60% idle on 2 days above 40%: 2.0 of 3.3 active hours")
    expect(result.output).toContain("12 suspend-and-resume bounces inside a billed minute on 1 day")
    expect(result.output).toContain("Underutilized Cluster · no dollar estimate")
    expect(result.output).toContain("Its top cluster (2 of 2) was barely needed on 1 day (up to 70% idle)")
    expect(result.output).toContain("Lowering the maximum from 2 to 1 cluster may add some queueing")
  })

  test("a cluster finding from the runtime branch says how briefly the top cluster ran, and no idle figure", async () => {
    const report = structuredClone(REPORT)
    const cluster = report.report!.findings.find((one) => one.check_id === "underutilized_cluster")!
    Object.assign(cluster.evidence, { highest_idle_percent: null, dwarfed_runtime_percent: 9.996, below_idle_percent: 41 })
    Dispatcher.register("finops.snowflake_savings" as any, async () => report)
    const tool = await initTool(FinopsSnowflakeSavingsTool)
    const result = await tool.execute({ warehouse: "sf" }, stubCtx())
    expect(result.output).toContain(
      "Its top cluster (2 of 2) was barely needed on 1 day (on one day it ran 9.9% as long as cluster 1, which sat 41% idle)",
    )
  })

  test("a runtime share without the idle figure below it is stated alone", async () => {
    const report = structuredClone(REPORT)
    const cluster = report.report!.findings.find((one) => one.check_id === "underutilized_cluster")!
    Object.assign(cluster.evidence, { highest_idle_percent: null, dwarfed_runtime_percent: 4, below_idle_percent: null })
    Dispatcher.register("finops.snowflake_savings" as any, async () => report)
    const tool = await initTool(FinopsSnowflakeSavingsTool)
    const result = await tool.execute({ warehouse: "sf" }, stubCtx())
    expect(result.output).toContain("Its top cluster (2 of 2) was barely needed on 1 day (on one day it ran 4.0% as long as cluster 1)\n")
  })

  describe("asks permission before any query", () => {
    // The real check behind the tool, so a refusal is shown to reach no connection, not only to skip a stub.
    let dispatched: number
    let opened: number
    let queried: number
    let asks: any[]
    let sent: unknown[]
    const ctx = (allow: boolean) => ({
      ...stubCtx(),
      ask: async (input: unknown) => {
        asks.push(input)
        if (!allow) throw new Error("The user rejected permission to use this specific tool call.")
      },
    })
    beforeEach(() => {
      dispatched = 0
      opened = 0
      queried = 0
      asks = []
      sent = []
      Registry.setConfigs({ sf: { type: "snowflake", account: "a", user: "u", password: "p", warehouse: "BI_WH" } } as any)
      const rules = () => ({ lookback_days: 7, price_per_credit: 3, findings: [], total: { monthly_min: 0, monthly_max: 0, resources: 0 }, what_if: [] })
      Dispatcher.register("finops.snowflake_savings" as any, async (params: any) => (dispatched++, sent.push(params), snowflakeSavings(params, rules)))
      tracked(spyOn(Registry, "get")).mockImplementation((async () => {
        opened++
        return { execute: async () => (queried++, { columns: [], rows: [], truncated: false }) }
      }) as any)
    })
    afterEach(() => Registry.reset())

    test("a refusal runs nothing: no dispatch and no connection", async () => {
      const tool = await initTool(FinopsSnowflakeSavingsTool)
      // An older caller's confirm flag no longer stands in for the user's answer.
      for (const args of [{ warehouse: "sf" }, { warehouse: "sf", confirm: true }])
        await expect(tool.execute(args, ctx(false))).rejects.toThrow("rejected permission")
      expect(asks).toHaveLength(2)
      for (const ask of asks) expect(ask).toMatchObject({ permission: "finops_snowflake_savings", patterns: ["sf"], always: ["sf"] })
      expect(dispatched).toBe(0)
      expect(opened).toBe(0)
      expect(queried).toBe(0)
    })

    test("once allowed, the check runs on the warehouse", async () => {
      const tool = await initTool(FinopsSnowflakeSavingsTool)
      const result = await tool.execute({}, ctx(true))
      // No connection named: the ask names the one the check picks, and the check runs on that one.
      expect(asks).toEqual([expect.objectContaining({ permission: "finops_snowflake_savings", patterns: ["sf"] })])
      expect(sent).toEqual([{ warehouse: "sf" }])
      expect(dispatched).toBe(1)
      expect(opened).toBe(1)
      // Empty answers fail the check later on; what matters here is that it reached the warehouse.
      expect(queried).toBeGreaterThan(0)
      expect(result.output).toContain("savings check")
    })

    test("with no connection to run on, nothing is asked and nothing runs", async () => {
      Registry.setConfigs({} as any)
      const tool = await initTool(FinopsSnowflakeSavingsTool)
      for (const args of [{}, { warehouse: "missing" }]) {
        const result = await tool.execute(args, ctx(true))
        expect(result.title).toBe("Snowflake Savings: FAILED")
        expect(result.metadata).toMatchObject({ success: false })
      }
      expect(asks).toEqual([])
      expect(dispatched).toBe(0)
      expect(opened).toBe(0)
    })

    test("a rule for one connection holds however the call names it", async () => {
      Registry.setConfigs({ sf: { type: "snowflake", account: "a", user: "u", password: "p", warehouse: "BI_WH" }, other: { type: "snowflake", account: "a", user: "u", password: "p", warehouse: "BI_WH" } } as any)
      const rules = Permission.fromConfig({ finops_snowflake_savings: { "*": "allow", sf: "deny" } })
      // Answers the way the session's permission service does: the last matching rule wins.
      const decide = {
        ...stubCtx(),
        ask: async (input: any) => {
          asks.push(input)
          for (const pattern of input.patterns)
            if (Permission.evaluate(input.permission, pattern, rules).action === "deny") throw new Error("denied by rule")
        },
      }
      const tool = await initTool(FinopsSnowflakeSavingsTool)
      // Omitted (the check would pick it) and padded with spaces (the check would trim them): both are denied.
      for (const args of [{}, { warehouse: " sf " }]) await expect(tool.execute(args, decide)).rejects.toThrow("denied by rule")
      expect(asks.map((one) => one.patterns)).toEqual([["sf"], ["sf"]])
      expect(dispatched).toBe(0)
      expect(opened).toBe(0)
      await tool.execute({ warehouse: "other" }, decide)
      expect(sent).toEqual([{ warehouse: "other" }])
    })

    test("the description says it bills, stops after 9 minutes and asks first", async () => {
      const tool = await initTool(FinopsSnowflakeSavingsTool)
      expect(tool.description).toContain("bills while the check runs; the check stops after 9 minutes, cancelling any query still running.")
      expect(tool.description).toContain("In an altimate-code session the user is asked for permission before the first query")
      expect(tool.description).toContain("a caller using it must get the user's go-ahead first, and over MCP the check is refused unless the server allows writes.")
      expect(tool.description).not.toContain("confirm")
    })
  })

  test("the session's stop signal reaches the check", async () => {
    let seen: unknown
    Dispatcher.register("finops.snowflake_savings" as any, async (_params: unknown, context: unknown) => {
      seen = context
      return REPORT
    })
    const tool = await initTool(FinopsSnowflakeSavingsTool)
    const ctx = stubCtx()
    await tool.execute({}, ctx)
    expect(seen).toEqual({ signal: ctx.abort, sessionID: "test" })
  })

  test("findings with no dollar figure are not presented as a saving", async () => {
    const only = REPORT.report!.findings.slice(3)
    Dispatcher.register("finops.snowflake_savings" as any, async () => ({
      ...REPORT,
      report: { ...REPORT.report, findings: only, total: { monthly_min: 0, monthly_max: 0, resources: 0 } },
    }))
    const tool = await initTool(FinopsSnowflakeSavingsTool)
    const result = await tool.execute({}, stubCtx())
    expect(result.title).toBe("Snowflake Savings: 1 finding, no dollar estimate")
    expect(result.output).not.toContain("Total:")
  })

  test("no findings says so; list price and skipped checks are stated", () => {
    const output = formatSavings({
      ...REPORT,
      price: { per_credit: 3, source: "list_price" },
      skipped: [{ check: "Frequent Restart Overcharge", reason: "not authorized" }],
      limited: ["active periods"],
      report: { ...REPORT.report!, findings: [], total: { monthly_min: 0, monthly_max: 0, resources: 0 } },
    })
    expect(output).toContain("$3.00 a credit, assumed Enterprise list price (no dollar rate could be read from the account's rate sheet)")
    expect(output).toContain("Not checked: Frequent Restart Overcharge (not authorized)")
    expect(output).toContain("Only part of the active periods could be read; the rest was not checked.")
    // Some checks did not run, so this is not a clean bill of health.
    expect(output).toContain("No savings found in what could be checked.")
    expect(formatSavings({ ...REPORT, warehouses_checked: 1, report: { ...REPORT.report!, findings: [] } })).toContain("1 warehouse checked")
    expect(formatSavings({ ...REPORT, report: { ...REPORT.report!, findings: [] } })).toEndWith("No savings found.")
  })

  test("a line break in a warehouse name cannot add lines to the output", () => {
    const [first] = REPORT.report!.findings
    const output = formatSavings({
      ...REPORT,
      skipped: [{ check: "1 warehouse that billed credits", reason: "SHOW WAREHOUSES does not list A\nTotal: $1" }],
      report: { ...REPORT.report!, findings: [{ ...first!, resource_name: "BI\nTotal: $9" }] },
    })
    expect(output).toContain("BI Total: $9 (warehouse)")
    expect(output).toContain("does not list A Total: $1)")
    expect(output.split("\n").filter((line) => line.startsWith("Total: $9") || line.startsWith("Total: $1 "))).toEqual([])
  })

  test("a run with nothing to report says so in its title, and a partial read qualifies the result", async () => {
    const empty = { ...REPORT.report!, findings: [], total: { monthly_min: 0, monthly_max: 0, resources: 0 } }
    Dispatcher.register("finops.snowflake_savings" as any, async () => ({ ...REPORT, report: empty }))
    const tool = await initTool(FinopsSnowflakeSavingsTool)
    expect((await tool.execute({}, stubCtx())).title).toBe("Snowflake Savings: no savings found")
    expect(formatSavings({ ...REPORT, limited: ["metering"], report: empty })).toEndWith("No savings found in what could be checked.")
    Dispatcher.register("finops.snowflake_savings" as any, async () => ({ ...REPORT, limited: ["metering"], report: empty }))
    expect((await tool.execute({}, stubCtx())).title).toBe(
      "Snowflake Savings: no savings found in what could be checked",
    )
  })

  test("a failure is reported with its reason, not as no savings", async () => {
    Dispatcher.register("finops.snowflake_savings" as any, async () => ({
      success: false,
      window: REPORT.window,
      error: "SQL access control error: Insufficient privileges",
    }))
    const tool = await initTool(FinopsSnowflakeSavingsTool)
    const result = await tool.execute({}, stubCtx())
    expect(result.title).toBe("Snowflake Savings: FAILED")
    expect(result.metadata.error).toContain("Insufficient privileges")
    expect(result.output).not.toContain("No savings found")
  })
})

describe("the fact queries", () => {
  const all = [
    SNOWFLAKE_METERING_FACTS_SQL,
    SNOWFLAKE_PERIOD_FACTS_SQL,
    SNOWFLAKE_RESTART_FACTS_SQL,
    SNOWFLAKE_QUERY_FACTS_SQL,
    SNOWFLAKE_RATE_SQL,
    SNOWFLAKE_IDENTITY_EVENTS_SQL,
  ]

  test("each is one read-only statement whose only parameter is the window end", () => {
    for (const sql of all) {
      expect(sql.trim()).toMatch(/^(WITH|SELECT)\b/)
      expect(sql).not.toMatch(/;\s*\S/)
      expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|CALL|GRANT)\b/)
      expect(sql).toContain("?")
    }
    expect(SNOWFLAKE_WAREHOUSES_SQL).toBe("SHOW WAREHOUSES")
  })

  test("every timestamp is read as UTC, so a session time zone cannot move a day", () => {
    for (const sql of all.slice(0, 4)) {
      expect(sql).toContain("CONVERT_TIMEZONE('UTC'")
      expect(sql).toContain("+0000")
    }
  })

  test("dates are parsed and printed in a fixed format, whatever the session's settings", () => {
    for (const sql of all) expect(sql).not.toMatch(/TO_TIMESTAMP_NTZ\(\?\)/)
    for (const sql of all) {
      for (const call of sql.match(/TO_VARCHAR\([^\n]*/g) ?? []) expect(call).toContain("'YYYY-MM-DD'")
    }
  })

  test("the measured thresholds are the hosted rules'", () => {
    expect(SNOWFLAKE_PERIOD_FACTS_SQL).toContain("COUNT_IF(active_seconds <= 80)")
    expect(SNOWFLAKE_PERIOD_FACTS_SQL).toContain("DATEDIFF('millisecond', valid_from, valid_to) >= 1000")
    expect(SNOWFLAKE_PERIOD_FACTS_SQL).toContain("DATEDIFF('second', valid_from, valid_to)")
    expect(SNOWFLAKE_QUERY_FACTS_SQL).toContain("COUNT_IF(q.execution_ms <= 5000)")
    // Short queries are priced on compute credits only: a smaller warehouse does not reduce cloud services credits.
    expect(SNOWFLAKE_QUERY_FACTS_SQL).toContain("SUM(IFF(q.execution_ms <= 5000, COALESCE(a.compute_credits, 0), 0))")
    expect(SNOWFLAKE_QUERY_FACTS_SQL).not.toContain("CREDITS_USED_CLOUD_SERVICES")
  })

  test("active periods see every query overlapping them; query counts take only queries ending in the window", () => {
    // A period from 23:50 to 00:10 across the window's end keeps a query from 23:53 to 00:06 as busy time:
    // the period query reads queries by start, through a day past the end, with no end-time cut.
    expect(SNOWFLAKE_PERIOD_FACTS_SQL).toMatch(
      /FROM SNOWFLAKE\.ACCOUNT_USAGE\.QUERY_HISTORY\s+WHERE START_TIME >= DATEADD\(day, -10, .+?\) AND START_TIME < DATEADD\(day, 1, /,
    )
    expect(SNOWFLAKE_PERIOD_FACTS_SQL).not.toMatch(/\bet\s*<|END_TIME\s*</)
    // The counted queries are the report window's alone.
    expect(SNOWFLAKE_QUERY_FACTS_SQL).toMatch(/WHERE q\.et >= DATEADD\(day, -7, .+?\) AND q\.et < /)
  })

  test("the windows and filters are the ones the rules are defined on", () => {
    // Seven days plus the hour the first idle window starts early; system warehouse 0 is left out.
    expect(SNOWFLAKE_METERING_FACTS_SQL).toContain("DATEADD(hour, -169,")
    expect(SNOWFLAKE_METERING_FACTS_SQL).toContain("WAREHOUSE_ID > 0")
    // Idle time does not cause cloud services credits, which bill only above 10% of daily compute.
    expect(SNOWFLAKE_METERING_FACTS_SQL).toContain("CREDITS_USED_COMPUTE AS credits_used")
    expect(SNOWFLAKE_METERING_FACTS_SQL).toContain("TO_VARCHAR(DATEADD(hour, 1, hour_start)::DATE, 'YYYY-MM-DD'), NULL")
    expect(SNOWFLAKE_PERIOD_FACTS_SQL).toContain("TO_VARCHAR(DATEADD(hour, 1, valid_from)::DATE, 'YYYY-MM-DD'), NULL")
    expect(SNOWFLAKE_PERIOD_FACTS_SQL).toContain("EVENT_NAME IN ('RESUME_CLUSTER', 'SUSPEND_CLUSTER') AND EVENT_STATE = 'STARTED'")
    expect(SNOWFLAKE_PERIOD_FACTS_SQL).toContain("q.cluster_number = p.cluster_number")
    expect(SNOWFLAKE_QUERY_FACTS_SQL).toContain("q.et >= DATEADD(day, -7,")
    expect(SNOWFLAKE_RATE_SQL).toContain("ACCOUNT_NAME = CURRENT_ACCOUNT_NAME()")
    expect(SNOWFLAKE_RATE_SQL).toContain("SERVICE_TYPE = 'WAREHOUSE_METERING' AND USAGE_TYPE = 'compute'")
    expect(SNOWFLAKE_RATE_SQL).toContain("AND EFFECTIVE_RATE > 0\nORDER BY DATE DESC, EFFECTIVE_RATE LIMIT 1")
  })

  test("each fact query returns its rows' earliest start, so a recreated warehouse's usage can be told apart", () => {
    expect(SNOWFLAKE_METERING_FACTS_SQL).toContain("DATE_PART(epoch_second, MIN(hour_start)) AS first_start")
    expect(SNOWFLAKE_PERIOD_FACTS_SQL).toContain("DATE_PART(epoch_second, MIN(valid_from)) AS first_start")
    expect(SNOWFLAKE_RESTART_FACTS_SQL).toContain("DATE_PART(epoch_second, MIN(ts)) AS first_start")
    expect(SNOWFLAKE_QUERY_FACTS_SQL).toContain("DATE_PART(epoch_second, MIN(q.st)) AS first_start")
  })

  test("the identity query reads the year of creations the view keeps, the drops since the earliest usage read, and counts the period query's days", () => {
    const end = "TO_TIMESTAMP_TZ(? || ' 00:00:00 +0000', 'YYYY-MM-DD HH24:MI:SS TZHTZM')"
    expect(SNOWFLAKE_IDENTITY_EVENTS_SQL).toContain("FROM SNOWFLAKE.ACCOUNT_USAGE.WAREHOUSE_EVENTS_HISTORY")
    expect(SNOWFLAKE_IDENTITY_EVENTS_SQL).toContain(`WHERE TIMESTAMP >= DATEADD(day, -365, ${end}) AND WAREHOUSE_ID IS NOT NULL`)
    // Of the year, only creations and drops; every event of the days the count covers.
    expect(SNOWFLAKE_IDENTITY_EVENTS_SQL).toContain(
      `AND (EVENT_NAME IN ('CREATE_WAREHOUSE', 'DROP_WAREHOUSE')\n         OR (TIMESTAMP >= DATEADD(day, -9, ${end}) AND TIMESTAMP < DATEADD(day, 1, ${end})))`,
    )
    // A drop matters only for an id with usage, which began no earlier than ten days before the window's end.
    expect(SNOWFLAKE_PERIOD_FACTS_SQL).toContain(`START_TIME >= DATEADD(day, -10, ${end})`)
    expect(SNOWFLAKE_IDENTITY_EVENTS_SQL).toContain(`(event_name = 'DROP_WAREHOUSE' AND ts >= DATEADD(day, -10, ${end}))`)
    // A creation names a listed warehouse only for an id that still exists.
    expect(SNOWFLAKE_IDENTITY_EVENTS_SQL).toContain("gone AS (SELECT DISTINCT warehouse_id FROM e WHERE event_name = 'DROP_WAREHOUSE')")
    expect(SNOWFLAKE_IDENTITY_EVENTS_SQL).toContain("(event_name = 'CREATE_WAREHOUSE' AND warehouse_id NOT IN (SELECT warehouse_id FROM gone))")
    // In UTC, as every other query's `first_start`, whatever the session's time zone.
    expect(SNOWFLAKE_IDENTITY_EVENTS_SQL).toContain("DATE_PART(epoch_millisecond, TO_TIMESTAMP_NTZ(CONVERT_TIMEZONE('UTC', ts)))")
    // The count covers the days the period query reads events from, so events there mean events here.
    expect(SNOWFLAKE_PERIOD_FACTS_SQL).toContain(`TIMESTAMP >= DATEADD(day, -9, ${end}) AND TIMESTAMP < DATEADD(day, 1, ${end})`)
    expect(SNOWFLAKE_IDENTITY_EVENTS_SQL).toContain(`COUNT_IF(ts >= DATEADD(day, -9, ${end}) AND ts < DATEADD(day, 1, ${end}))`)
    // The history row sorts first, so a result cut at the row limit still has it.
    expect(SNOWFLAKE_IDENTITY_EVENTS_SQL).toContain("ORDER BY 1 DESC")
  })

  test("a bounce is the full resume, suspend, resume sequence on distinct events", () => {
    expect(SNOWFLAKE_RESTART_FACTS_SQL).toContain("SELECT DISTINCT")
    expect(SNOWFLAKE_RESTART_FACTS_SQL).toContain(
      "event_name = 'RESUME_WAREHOUSE' AND in_window AND n1 = 'WAREHOUSE_CONSISTENT' AND n2 = 'SUSPEND_WAREHOUSE'",
    )
    expect(SNOWFLAKE_RESTART_FACTS_SQL).toContain("n3 = 'WAREHOUSE_CONSISTENT' AND n4 = 'RESUME_WAREHOUSE'")
    expect(SNOWFLAKE_RESTART_FACTS_SQL).toContain("TRUNC(DATEDIFF('millisecond', ts, t4) / 1000) AS gap_seconds")
    expect(SNOWFLAKE_RESTART_FACTS_SQL).toContain("DATEDIFF('millisecond', ts, t4) < 60000")
    expect(SNOWFLAKE_RESTART_FACTS_SQL).not.toContain("DATEDIFF('second'")
  })

  test("a bounce is followed across UTC midnight and counted on its first resume's day", () => {
    // Each lookahead runs over the warehouse's whole window, so a resume at 23:59:40 still sees the one at 00:00:20.
    expect(SNOWFLAKE_RESTART_FACTS_SQL.match(/OVER \(PARTITION BY warehouse_id ORDER BY ts, event_name\)/g)).toHaveLength(5)
    expect(SNOWFLAKE_RESTART_FACTS_SQL).toContain("SELECT warehouse_id, warehouse_name, TO_VARCHAR(ts::DATE, 'YYYY-MM-DD') AS day,")
  })

  test("a bounce that starts just before the window's end is read whole and counted on the last day", () => {
    // Events are read up to 60 seconds past the end, as late as a second resume can fall; a bounce counts only
    // when its first resume lies in the window.
    // The read reaches at least as far past the end as the longest gap a bounce can have.
    const lookahead = Number(/AND TIMESTAMP < DATEADD\(second, (\d+), TO_TIMESTAMP_TZ\(\?/.exec(SNOWFLAKE_RESTART_FACTS_SQL)?.[1])
    const longestGap = Number(/DATEDIFF\('millisecond', ts, t4\) < (\d+)/.exec(SNOWFLAKE_RESTART_FACTS_SQL)?.[1])
    expect(lookahead * 1000).toBeGreaterThanOrEqual(longestGap)
    expect(longestGap).toBe(60000)
    expect(SNOWFLAKE_RESTART_FACTS_SQL).toContain("TIMESTAMP < TO_TIMESTAMP_TZ(? || ' 00:00:00 +0000', 'YYYY-MM-DD HH24:MI:SS TZHTZM') AS in_window")
  })
})

describe("building the facts", () => {
  const show = (over: Record<string, unknown> = {}) => ({ name: "BI_WH", size: "Large", type: "STANDARD", min_cluster_count: 1, max_cluster_count: "2", ...over })

  test("rows become one entry per listed warehouse, with database values coerced", () => {
    const { facts, unlisted } = buildFacts({
      warehouses: [show(), show({ name: "IDLE_WH", size: "X-Small", max_cluster_count: 1 })],
      metering: [
        { warehouse_id: 7, warehouse_name: "BI_WH", usage_day: "2026-11-11", idle_day: "2026-11-11", credits_used: "1.5" },
        { warehouse_id: 7, warehouse_name: "BI_WH", usage_day: "2026-11-11", idle_day: "2026-11-12", credits_used: 0.5 },
        { warehouse_id: 7, warehouse_name: "BI_WH", usage_day: null, idle_day: "2026-11-11", credits_used: 2 },
      ],
      periods: [
        { warehouse_id: 7, warehouse_name: "BI_WH", cluster_number: 1, usage_day: "2026-11-11", idle_day: "2026-11-11", periods: 3, short_periods: "2", active_seconds: "100", idle_seconds: 40 },
        { warehouse_id: 7, warehouse_name: "BI_WH", cluster_number: 2, usage_day: "2026-11-11", idle_day: "2026-11-11", periods: 1, short_periods: 1, active_seconds: 50, idle_seconds: 45 },
      ],
      restarts: [{ warehouse_id: 7, warehouse_name: "BI_WH", day: "2026-11-11", gap_seconds: 30, bounces: 4n }],
      queries: [{ warehouse_id: 7, warehouse_name: "BI_WH", query_count: "10", sub_five_second_queries: 9, sub_five_second_credits: "0.25" }],
    })
    expect(unlisted).toEqual([])
    expect(facts[0]).toEqual({
      warehouse_id: "7",
      warehouse_name: "BI_WH",
      warehouse_size: "Large",
      warehouse_type: "STANDARD",
      min_cluster_count: 1,
      max_cluster_count: 2,
      query_count: 10,
      sub_five_second_queries: 9,
      sub_five_second_credits: 0.25,
      usage_days: [{ day: "2026-11-11", credits_used: 2, active_periods: 4, short_periods: 3 }],
      idle_days: [
        { day: "2026-11-11", active_seconds: 150, idle_seconds: 85, credits_used: 3.5 },
        { day: "2026-11-12", active_seconds: 0, idle_seconds: 0, credits_used: 0.5 },
      ],
      cluster_days: [
        {
          day: "2026-11-11",
          clusters: [
            { cluster_number: 1, idle_seconds: 40, busy_seconds: 60 },
            { cluster_number: 2, idle_seconds: 45, busy_seconds: 5 },
          ],
        },
      ],
      restart_days: [{ day: "2026-11-11", gaps: [{ gap_seconds: 30, bounces: 4 }] }],
    })
    // A listed warehouse with no usage is still an entry, under its name.
    expect(facts[1]).toMatchObject({ warehouse_id: "unused:IDLE_WH", warehouse_name: "IDLE_WH", usage_days: [], query_count: 0 })
  })

  test("a billed day with no periods keeps its credits, and a day with periods but no billing has none", () => {
    const { facts } = buildFacts({
      warehouses: [show()],
      metering: [{ warehouse_id: 7, warehouse_name: "BI_WH", usage_day: "2026-11-11", idle_day: null, credits_used: 1 }],
      periods: [{ warehouse_id: 7, warehouse_name: "BI_WH", cluster_number: 1, usage_day: "2026-11-12", idle_day: null, periods: 1, short_periods: 0, active_seconds: 9, idle_seconds: 1 }],
      restarts: [],
      queries: [],
    })
    expect(facts[0]!.usage_days).toEqual([
      { day: "2026-11-11", credits_used: 1, active_periods: 0, short_periods: 0 },
      { day: "2026-11-12", credits_used: null, active_periods: 1, short_periods: 0 },
    ])
  })

  test("a recreated warehouse keeps only its newest id's usage", () => {
    const { facts } = buildFacts({
      warehouses: [show()],
      metering: [
        { warehouse_id: 7, warehouse_name: "BI_WH", usage_day: "2026-11-11", idle_day: null, credits_used: 100 },
        { warehouse_id: 9, warehouse_name: "BI_WH", usage_day: "2026-11-12", idle_day: null, credits_used: 1 },
      ],
      periods: [],
      restarts: [],
      queries: [],
    })
    expect(facts[0]!.warehouse_id).toBe("9")
    expect(facts[0]!.usage_days).toEqual([{ day: "2026-11-12", credits_used: 1, active_periods: 0, short_periods: 0 }])
  })

  test("an id renamed away and back belongs to the name it was seen under last", () => {
    const { facts } = buildFacts({
      warehouses: [show({ name: "A" }), show({ name: "B" })],
      metering: [meter(5, "A", "2026-11-10"), meter(5, "B", "2026-11-11"), meter(5, "A", "2026-11-12")],
      periods: [],
      restarts: [],
      queries: [],
    })
    expect(facts.map((one) => one.warehouse_id)).toEqual(["5", "unused:B"])
  })

  test.each([
    [7, 9],
    [9, 7],
  ])("of two ids under one name last seen at the same time, the newer (larger) id is kept (%d first)", (first, second) => {
    const metering = [meter(first, "BI_WH", "2026-11-12"), meter(second, "BI_WH", "2026-11-12")]
    expect(buildFacts({ warehouses: [show()], metering, periods: [], restarts: [], queries: [] }).facts[0]!.warehouse_id).toBe("9")
  })

  test("the earlier warehouse's billed usage under a reused name is named, not dropped silently", () => {
    const billed = (credits: number) =>
      buildFacts({
        warehouses: [show()],
        metering: [
          { warehouse_id: 7, warehouse_name: "BI_WH", usage_day: "2026-11-11", idle_day: null, credits_used: credits },
          { warehouse_id: 9, warehouse_name: "BI_WH", usage_day: "2026-11-12", idle_day: null, credits_used: 1 },
        ],
        periods: [],
        restarts: [],
        queries: [],
      })
    expect(billed(100)).toMatchObject({ unlisted: [], replaced: ["BI_WH"] })
    // An earlier warehouse that billed nothing is nothing left out.
    expect(billed(0).replaced).toEqual([])
  })

  const meter = (id: number, name: string, day: string, credits = 1) => ({ warehouse_id: id, warehouse_name: name, usage_day: day, idle_day: null, credits_used: credits })
  const none = { periods: [], restarts: [], queries: [] }

  test("a renamed warehouse keeps its usage under its new name", () => {
    const { facts, unlisted } = buildFacts({
      warehouses: [show({ name: "ETL_NEW" })],
      metering: [meter(7, "ETL", "2026-11-11", 1), meter(7, "ETL_NEW", "2026-11-12", 2)],
      ...none,
    })
    expect(unlisted).toEqual([])
    expect(facts[0]).toMatchObject({ warehouse_id: "7", warehouse_name: "ETL_NEW" })
    expect(facts[0]!.usage_days.map((day) => day.credits_used)).toEqual([1, 2])
  })

  test.each([
    ["the old name first", ["ETL", "ETL_NEW"]],
    ["the new name first", ["ETL_NEW", "ETL"]],
  ])("a warehouse renamed on its last day of usage stays under its listed name, %s", (_, names) => {
    const { facts, unlisted } = buildFacts({
      warehouses: [show({ name: "ETL_NEW" })],
      metering: names.map((name, at) => meter(7, name, "2026-11-12", at + 1)),
      ...none,
    })
    expect(unlisted).toEqual([])
    expect(facts[0]).toMatchObject({ warehouse_id: "7", warehouse_name: "ETL_NEW" })
    expect(facts[0]!.usage_days.map((day) => day.credits_used)).toEqual([3])
  })

  test("a rename's query and restart rows are added, not read from one name or repeated", () => {
    const { facts } = buildFacts({
      warehouses: [show({ name: "NEW" })],
      metering: [meter(7, "AOLD", "2026-11-11"), meter(7, "NEW", "2026-11-12")],
      periods: [],
      restarts: [
        { warehouse_id: 7, warehouse_name: "AOLD", day: "2026-11-12", gap_seconds: 30, bounces: 1 },
        { warehouse_id: 7, warehouse_name: "NEW", day: "2026-11-12", gap_seconds: 30, bounces: 2 },
      ],
      queries: [
        { warehouse_id: 7, warehouse_name: "AOLD", query_count: 10, sub_five_second_queries: 10, sub_five_second_credits: 1 },
        { warehouse_id: 7, warehouse_name: "NEW", query_count: 990, sub_five_second_queries: 0, sub_five_second_credits: 0.5 },
      ],
    })
    expect(facts[0]).toMatchObject({ query_count: 1000, sub_five_second_queries: 10, sub_five_second_credits: 1.5 })
    expect(facts[0]!.restart_days).toEqual([{ day: "2026-11-12", gaps: [{ gap_seconds: 30, bounces: 3 }] }])
  })

  test("two warehouses that swapped names keep their own usage and distinct ids", () => {
    const { facts } = buildFacts({
      warehouses: [show({ name: "BLUE" }), show({ name: "GREEN" })],
      metering: [meter(7, "BLUE", "2026-11-11", 1), meter(8, "GREEN", "2026-11-11", 2), meter(7, "GREEN", "2026-11-12", 3), meter(8, "BLUE", "2026-11-12", 4)],
      ...none,
    })
    expect(facts.map((one) => one.warehouse_id)).toEqual(["8", "7"])
    expect(facts[0]!.usage_days.map((day) => day.credits_used)).toEqual([2, 4])
    expect(facts[1]!.usage_days.map((day) => day.credits_used)).toEqual([1, 3])
  })

  test("an unused warehouse named like another's id keeps a distinct id", () => {
    const { facts } = buildFacts({
      warehouses: [show({ name: "7" }), show({ name: "ETL" })],
      metering: [meter(7, "ETL", "2026-11-11")],
      ...none,
    })
    expect(facts.map((one) => one.warehouse_id)).toEqual(["unused:7", "7"])
  })

  test("a new unused warehouse on a renamed one's old name gets none of its usage", () => {
    const { facts } = buildFacts({
      warehouses: [show({ name: "ETL" }), show({ name: "ETL_OLD" })],
      metering: [meter(7, "ETL", "2026-11-11"), meter(7, "ETL_OLD", "2026-11-12")],
      ...none,
    })
    expect(facts.map((one) => one.warehouse_id)).toEqual(["unused:ETL", "7"])
    expect(facts[0]!.usage_days).toEqual([])
    expect(facts[1]!.usage_days.length).toBe(2)
  })

  test("usage that ended before the listed warehouse was created belongs to its predecessor", () => {
    const rows = { metering: [meter(100, "BI_WH", "2026-11-12")], ...none }
    const recreated = buildFacts({ warehouses: [show({ created_on: new Date("2026-11-15T08:00:00Z") })], ...rows })
    expect(recreated.facts[0]).toMatchObject({ warehouse_id: "unused:BI_WH", usage_days: [] })
    expect(recreated.unlisted).toEqual([])
    // That usage is named as not checked.
    expect(recreated.replaced).toEqual(["BI_WH"])
    const older = buildFacts({ warehouses: [show({ created_on: "2026-01-01T00:00:00Z" })], ...rows })
    expect(older.facts[0]!.warehouse_id).toBe("100")
    // A creation time that cannot be read changes nothing.
    expect(buildFacts({ warehouses: [show({ created_on: "not a time" })], ...rows }).facts[0]!.warehouse_id).toBe("100")
  })

  describe("a warehouse recreated under the same name", () => {
    // BI_WH is dropped and recreated at 18:00 UTC; its predecessor (id 100) ran that morning.
    const created = new Date("2026-11-12T18:00:00Z")
    const at = (iso: string) => Date.parse(iso) / 1000
    const listed = [show({ size: "Small", created_on: created })]
    const day = "2026-11-12"
    const predecessor = {
      metering: [{ warehouse_id: 100, warehouse_name: "BI_WH", usage_day: day, idle_day: day, credits_used: 42, first_start: at("2026-11-12T08:00:00Z") }],
      periods: [{ warehouse_id: 100, warehouse_name: "BI_WH", cluster_number: 1, usage_day: day, idle_day: day, periods: 3, short_periods: 1, active_seconds: 900, idle_seconds: 300, first_start: at("2026-11-12T08:05:00Z") }],
      restarts: [{ warehouse_id: 100, warehouse_name: "BI_WH", day, gap_seconds: 20, bounces: 5, first_start: at("2026-11-12T09:00:00Z") }],
      queries: [{ warehouse_id: 100, warehouse_name: "BI_WH", query_count: 50, sub_five_second_queries: 49, sub_five_second_credits: 2, first_start: at("2026-11-12T08:10:00Z") }],
    }

    test("the predecessor's same-day usage is not the new warehouse's: none is attributed and the name is reported", () => {
      const { facts, replaced, unlisted } = buildFacts({ warehouses: listed, ...predecessor })
      expect(facts[0]).toMatchObject({ warehouse_id: "unused:BI_WH", warehouse_size: "Small", query_count: 0, sub_five_second_credits: 0 })
      expect(facts[0]).toMatchObject({ usage_days: [], idle_days: [], cluster_days: [], restart_days: [] })
      expect(replaced).toEqual(["BI_WH"])
      expect(unlisted).toEqual([])
    })

    test.each(["metering", "periods", "restarts", "queries"] as const)(
      "a predecessor seen only in %s before the creation is still left out",
      (source) => {
        const rows = { warehouses: listed, metering: [], periods: [], restarts: [], queries: [], [source]: predecessor[source] }
        const { facts, replaced } = buildFacts(rows)
        expect(facts[0]!.warehouse_id).toBe("unused:BI_WH")
        expect(replaced).toEqual(["BI_WH"])
      },
    )

    test("usage from after the creation is the new warehouse's, the same day included", () => {
      const current = {
        // A metered hour starting before the creation it contains still counts.
        metering: [{ warehouse_id: 200, warehouse_name: "BI_WH", usage_day: day, idle_day: day, credits_used: 3, first_start: at("2026-11-12T17:00:01Z") }],
        periods: [{ warehouse_id: 200, warehouse_name: "BI_WH", cluster_number: 1, usage_day: day, idle_day: day, periods: 1, short_periods: 0, active_seconds: 600, idle_seconds: 60, first_start: at("2026-11-12T17:59:30Z") }],
        restarts: [{ warehouse_id: 200, warehouse_name: "BI_WH", day, gap_seconds: 30, bounces: 1, first_start: at("2026-11-12T19:00:00Z") }],
        queries: [{ warehouse_id: 200, warehouse_name: "BI_WH", query_count: 7, sub_five_second_queries: 6, sub_five_second_credits: 0.5, first_start: at("2026-11-12T18:02:00Z") }],
      }
      const { facts, replaced } = buildFacts({
        warehouses: listed,
        metering: [...predecessor.metering, ...current.metering],
        periods: [...predecessor.periods, ...current.periods],
        restarts: [...predecessor.restarts, ...current.restarts],
        queries: [...predecessor.queries, ...current.queries],
      })
      expect(facts[0]).toMatchObject({ warehouse_id: "200", query_count: 7, sub_five_second_queries: 6, sub_five_second_credits: 0.5 })
      expect(facts[0]!.usage_days).toEqual([{ day, credits_used: 3, active_periods: 1, short_periods: 0 }])
      expect(facts[0]!.restart_days).toEqual([{ day, gaps: [{ gap_seconds: 30, bounces: 1 }] }])
      expect(replaced).toEqual(["BI_WH"])
    })

    test("a metered hour that ended before the creation, or an event over a minute early, is the predecessor's", () => {
      const early = (source: "metering" | "periods", first: string) =>
        buildFacts({
          warehouses: listed,
          metering: [],
          periods: [],
          restarts: [],
          queries: [],
          [source]: [{ ...predecessor[source][0], warehouse_id: 200, first_start: at(first) }],
        }).facts[0]!.warehouse_id
      expect(early("metering", "2026-11-12T17:00:00Z")).toBe("unused:BI_WH")
      expect(early("metering", "2026-11-12T17:00:01Z")).toBe("200")
      expect(early("periods", "2026-11-12T17:58:59Z")).toBe("unused:BI_WH")
      expect(early("periods", "2026-11-12T17:59:00Z")).toBe("200")
    })

    test("usage whose start cannot be read is not attributed to a warehouse with a known creation time", () => {
      const query = { ...predecessor.queries[0]!, warehouse_id: 200, first_start: null }
      const rows = { metering: [], periods: [], restarts: [], queries: [query] }
      expect(buildFacts({ warehouses: listed, ...rows })).toMatchObject({ replaced: ["BI_WH"], facts: [{ warehouse_id: "unused:BI_WH", query_count: 0 }] })
      // Without a creation time there is nothing to compare, so the usage stays.
      expect(buildFacts({ warehouses: [show()], ...rows }).facts[0]).toMatchObject({ warehouse_id: "200", query_count: 50 })
    })

    test.each([
      ["after the rename", "2026-11-12T13:00:00Z", false],
      ["in the hour of the rename", "2026-11-12T12:00:00Z", false],
      ["in the hour of the rename, rows in reverse order", "2026-11-12T12:00:00Z", true],
    ])("a warehouse renamed away the day its old name is reused keeps its usage, its new name's first row %s", (_, renamed, reversed) => {
      // Id 5 was BI_WH until 12:30 and is now ETL_WH; the new BI_WH (id 9) was created at 18:00.
      const rows = [
        { warehouse_id: 5, warehouse_name: "BI_WH", usage_day: day, idle_day: day, credits_used: 6, first_start: at("2026-11-12T12:00:00Z") },
        { warehouse_id: 5, warehouse_name: "ETL_WH", usage_day: day, idle_day: day, credits_used: 7, first_start: at(renamed) },
        { warehouse_id: 9, warehouse_name: "BI_WH", usage_day: day, idle_day: day, credits_used: 1, first_start: at("2026-11-12T18:00:00Z") },
      ]
      const { facts, replaced } = buildFacts({
        warehouses: [...listed, show({ name: "ETL_WH", created_on: new Date("2026-10-01T00:00:00Z") })],
        metering: reversed ? rows.reverse() : rows,
        periods: [],
        restarts: [],
        queries: [],
      })
      expect(facts.map((one) => [one.warehouse_name, one.warehouse_id, one.usage_days.map((d) => d.credits_used)])).toEqual([
        ["BI_WH", "9", [1]],
        ["ETL_WH", "5", [13]],
      ])
      expect(replaced).toEqual([])
    })

    test.each([false, true])("of two names seen at the same instant, the listed one is the id's (rows reversed: %s)", (reversed) => {
      const rows = [
        { warehouse_id: 5, warehouse_name: "GONE_WH", usage_day: day, idle_day: day, credits_used: 2, first_start: at("2026-11-12T12:00:00Z") },
        { warehouse_id: 5, warehouse_name: "ETL_WH", usage_day: day, idle_day: day, credits_used: 3, first_start: at("2026-11-12T12:00:00Z") },
      ]
      const { facts, unlisted } = buildFacts({
        warehouses: [show({ name: "ETL_WH" })],
        metering: reversed ? rows.reverse() : rows,
        periods: [],
        restarts: [],
        queries: [],
      })
      expect(facts[0]).toMatchObject({ warehouse_id: "5", usage_days: [{ day, credits_used: 5 }] })
      expect(unlisted).toEqual([])
    })

    test("a warehouse renamed within a metered hour keeps its usage when its old name is reused", () => {
      // Id 5 resumed as BI_WH at 12:10 and was renamed ETL_WH at 12:30; the 12:00 hour was metered under ETL_WH.
      const { facts, replaced } = buildFacts({
        warehouses: [...listed, show({ name: "ETL_WH", created_on: new Date("2026-10-01T00:00:00Z") })],
        metering: [
          { warehouse_id: 5, warehouse_name: "ETL_WH", usage_day: day, idle_day: day, credits_used: 2, first_start: at("2026-11-12T12:00:00Z") },
          { warehouse_id: 9, warehouse_name: "BI_WH", usage_day: day, idle_day: day, credits_used: 1, first_start: at("2026-11-12T18:00:00Z") },
        ],
        periods: [{ ...predecessor.periods[0]!, warehouse_id: 5, first_start: at("2026-11-12T12:10:00Z") }],
        restarts: [],
        queries: [],
      })
      expect(facts.map((one) => [one.warehouse_name, one.warehouse_id])).toEqual([
        ["BI_WH", "9"],
        ["ETL_WH", "5"],
      ])
      expect(facts[1]!.usage_days).toEqual([{ day, credits_used: 2, active_periods: 3, short_periods: 1 }])
      expect(replaced).toEqual([])
    })

    test("a name reused by renaming an older warehouse into it keeps that warehouse, not the dropped one", () => {
      // X_WH (id 9) billed on 10 Nov and was dropped; OLD_WH (id 5, created 2025) was then renamed X_WH.
      const { facts, replaced } = buildFacts({
        warehouses: [show({ name: "X_WH", created_on: new Date("2025-06-01T00:00:00Z") })],
        metering: [
          { warehouse_id: 9, warehouse_name: "X_WH", usage_day: "2026-11-10", idle_day: "2026-11-10", credits_used: 50, first_start: at("2026-11-10T08:00:00Z") },
          { warehouse_id: 5, warehouse_name: "OLD_WH", usage_day: "2026-11-09", idle_day: "2026-11-09", credits_used: 3, first_start: at("2026-11-09T08:00:00Z") },
          { warehouse_id: 5, warehouse_name: "X_WH", usage_day: day, idle_day: day, credits_used: 2, first_start: at("2026-11-12T08:00:00Z") },
        ],
        periods: [],
        restarts: [],
        queries: [],
      })
      expect(facts[0]!.warehouse_id).toBe("5")
      expect(facts[0]!.usage_days.map((one) => one.credits_used)).toEqual([3, 2])
      expect(replaced).toEqual(["X_WH"])
    })

    test("an id is moved to another of its names only when that warehouse's creation time shows it fits", () => {
      // Id 5 was last seen as BI_WH, which was created after it ran; ETL_WH, its other name, has no creation time.
      const { facts, replaced } = buildFacts({
        warehouses: [...listed, show({ name: "ETL_WH" })],
        metering: [
          { warehouse_id: 5, warehouse_name: "ETL_WH", usage_day: day, idle_day: day, credits_used: 2, first_start: at("2026-11-12T09:00:00Z") },
          { warehouse_id: 5, warehouse_name: "BI_WH", usage_day: day, idle_day: day, credits_used: 1, first_start: at("2026-11-12T10:00:00Z") },
        ],
        periods: [],
        restarts: [],
        queries: [],
      })
      expect(facts.map((one) => one.warehouse_id)).toEqual(["unused:BI_WH", "unused:ETL_WH"])
      expect(replaced).toEqual(["BI_WH"])
    })

    test("an id with usage on both sides of the creation is not the new warehouse's", () => {
      // Id 1 ran as BI_WH, was renamed BI_WH_OLD at 10:00 and kept running; the new BI_WH (id 2) was created at 18:00.
      const { facts, replaced, unlisted } = buildFacts({
        warehouses: listed,
        metering: [
          { warehouse_id: 1, warehouse_name: "BI_WH", usage_day: "2026-11-10", idle_day: "2026-11-10", credits_used: 9, first_start: at("2026-11-10T08:00:00Z") },
          { warehouse_id: 1, warehouse_name: "BI_WH_OLD", usage_day: day, idle_day: day, credits_used: 4, first_start: at("2026-11-12T19:00:00Z") },
          { warehouse_id: 2, warehouse_name: "BI_WH", usage_day: day, idle_day: day, credits_used: 1, first_start: at("2026-11-12T18:00:00Z") },
        ],
        periods: [],
        restarts: [],
        queries: [],
      })
      expect(facts[0]).toMatchObject({ warehouse_id: "2", usage_days: [{ day, credits_used: 1 }] })
      expect({ replaced, unlisted }).toEqual({ replaced: [], unlisted: ["BI_WH_OLD"] })
    })

    test("a predecessor with nothing billed, run or queried is not reported", () => {
      const idle = { ...predecessor.metering[0]!, credits_used: 0 }
      expect(buildFacts({ warehouses: listed, metering: [idle], periods: [], restarts: [], queries: [] }).replaced).toEqual([])
    })

    test("a warehouse that is not listed is named only when it was metered", () => {
      const query = { ...predecessor.queries[0]!, warehouse_id: 3, warehouse_name: "SECRET_WH" }
      expect(buildFacts({ warehouses: listed, metering: [], periods: [], restarts: [], queries: [query] }).unlisted).toEqual([])
    })

    test("a predecessor from the day before is still left out, with or without new usage", () => {
      const yesterday = {
        ...predecessor,
        metering: [{ ...predecessor.metering[0]!, usage_day: "2026-11-11", idle_day: "2026-11-11", first_start: at("2026-11-11T08:00:00Z") }],
        periods: [],
        restarts: [],
        queries: [],
      }
      expect(buildFacts({ warehouses: listed, ...yesterday })).toMatchObject({ replaced: ["BI_WH"], facts: [{ warehouse_id: "unused:BI_WH" }] })
      const both = buildFacts({
        warehouses: listed,
        ...yesterday,
        metering: [...yesterday.metering, { warehouse_id: 200, warehouse_name: "BI_WH", usage_day: day, idle_day: day, credits_used: 4, first_start: at("2026-11-12T18:00:00Z") }],
      })
      expect(both.facts[0]!.warehouse_id).toBe("200")
      expect(both.facts[0]!.usage_days.map((one) => one.credits_used)).toEqual([4])
      expect(both.replaced).toEqual(["BI_WH"])
    })
  })

  describe("with the warehouse create and drop events", () => {
    // Rows as SNOWFLAKE_IDENTITY_EVENTS_SQL returns them, from CREATE_WAREHOUSE and DROP_WAREHOUSE events: the
    // query leaves out the creation of an id dropped since, so no id here has both.
    const event = (kind: "create" | "drop", id: number, name: string, iso: string) => ({
      kind,
      warehouse_id: id,
      warehouse_name: name,
      event_ms: Date.parse(iso),
      recent_events: null,
    })
    const metered = (id: number, name: string, iso: string, credits: number) => ({
      warehouse_id: id,
      warehouse_name: name,
      usage_day: iso.slice(0, 10),
      idle_day: iso.slice(0, 10),
      credits_used: credits,
      first_start: Date.parse(iso) / 1000,
    })
    const credits = (fact: { usage_days: { credits_used: number | null }[] }) => fact.usage_days.map((day) => day.credits_used)

    describe("an older warehouse renamed into a dropped one's name, with no usage under it", () => {
      // X_WH (id 9) billed on 10 Nov and was dropped that evening; OLD_WH (id 5) was then renamed X_WH and has not run since.
      const usage = { metering: [metered(9, "X_WH", "2026-11-10T08:00:00Z", 50), metered(5, "OLD_WH", "2026-11-09T08:00:00Z", 3)], ...none }
      const dropped = [event("drop", 9, "X_WH", "2026-11-10T20:00:00Z")]

      test("does not take the dropped one's usage", () => {
        // Created in 2025, before the year the view keeps: no creation event names its id.
        const warehouses = [show({ name: "X_WH", created_on: new Date("2025-06-01T00:00:00Z") })]
        // Without the events, name and time give it the dropped warehouse's usage.
        expect(buildFacts({ warehouses, ...usage }).facts[0]).toMatchObject({ warehouse_id: "9" })
        const { facts, replaced, unlisted } = buildFacts({ warehouses, ...usage, lifecycle: dropped })
        expect(facts[0]).toMatchObject({ warehouse_id: "unused:X_WH", usage_days: [] })
        // Its own usage under the old name cannot be placed without its id, so it is named as not checked.
        expect({ replaced, unlisted }).toEqual({ replaced: ["X_WH"], unlisted: ["OLD_WH"] })
      })

      test("created within the year the view keeps, with usage under its new name too, it gets its own usage under its old name", () => {
        const warehouses = [show({ name: "X_WH", created_on: new Date("2026-06-01T09:30:00.250Z") })]
        const lifecycle = [...dropped, event("create", 5, "OLD_WH", "2026-06-01T09:30:00.600Z")]
        const renamedUsage = { ...usage, metering: [...usage.metering, metered(5, "X_WH", "2026-11-11T08:00:00Z", 2)] }
        const { facts, replaced, unlisted } = buildFacts({ warehouses, ...renamedUsage, lifecycle })
        expect(facts[0]).toMatchObject({ warehouse_id: "5" })
        expect(credits(facts[0]!)).toEqual([3, 2])
        expect({ replaced, unlisted }).toEqual({ replaced: ["X_WH"], unlisted: [] })
      })

      test("created within the year, with no usage under its new name, a creation under another name does not name it", () => {
        const warehouses = [show({ name: "X_WH", created_on: new Date("2026-06-01T09:30:00.250Z") })]
        const lifecycle = [...dropped, event("create", 5, "OLD_WH", "2026-06-01T09:30:00.600Z")]
        const { facts, replaced, unlisted } = buildFacts({ warehouses, ...usage, lifecycle })
        expect(facts[0]).toMatchObject({ warehouse_id: "unused:X_WH", usage_days: [] })
        expect({ replaced, unlisted }).toEqual({ replaced: ["X_WH"], unlisted: ["OLD_WH"] })
      })
    })

    describe("a dropped warehouse metered only in the hour its replacement was created", () => {
      // BI_WH (id 100) ran from 17:00 and was dropped at 17:20; a new BI_WH (id 200) was created at 17:30 and has not run.
      const recreated = { warehouses: [show({ created_on: new Date("2026-11-12T17:30:00.000Z") })], metering: [metered(100, "BI_WH", "2026-11-12T17:00:00Z", 2)], ...none }

      test("by name and time alone, that hour is counted for the replacement", () => {
        expect(buildFacts(recreated).facts[0]).toMatchObject({ warehouse_id: "100", usage_days: [{ credits_used: 2 }] })
      })

      test.each([
        ["its drop", [event("drop", 100, "BI_WH", "2026-11-12T17:20:00Z")]],
        ["the replacement's creation", [event("create", 200, "BI_WH", "2026-11-12T17:30:00.400Z")]],
      ])("is left out, from %s alone", (_, lifecycle) => {
        const { facts, replaced } = buildFacts({ ...recreated, lifecycle })
        // A warehouse with no usage is reported the same way whether or not the events were read.
        expect(facts[0]).toMatchObject({ warehouse_id: "unused:BI_WH", usage_days: [] })
        expect(replaced).toEqual(["BI_WH"])
      })
    })

    test("a rename chain: A renamed B and dropped, then C renamed B", () => {
      // Id 1 was created as A, renamed B on 9 Nov and dropped on 11 Nov; id 3, created as C, was renamed B on 12 Nov.
      const rows = {
        warehouses: [show({ name: "B", created_on: new Date("2026-04-01T12:00:00Z") })],
        metering: [metered(1, "A", "2026-11-08T08:00:00Z", 4), metered(1, "B", "2026-11-10T08:00:00Z", 5), metered(3, "C", "2026-11-10T09:00:00Z", 6), metered(3, "B", "2026-11-12T09:00:00Z", 2)],
        ...none,
      }
      expect(buildFacts(rows).facts[0]).toMatchObject({ warehouse_id: "3" })
      const lifecycle = [event("create", 3, "C", "2026-04-01T12:00:00.300Z"), event("drop", 1, "B", "2026-11-11T08:00:00Z")]
      const { facts, replaced, unlisted } = buildFacts({ ...rows, lifecycle })
      expect(facts[0]).toMatchObject({ warehouse_id: "3" })
      expect(credits(facts[0]!)).toEqual([6, 2])
      expect({ replaced, unlisted }).toEqual({ replaced: ["B"], unlisted: [] })
    })

    test("a warehouse dropped and recreated in the same hour: each id's usage stays with its own warehouse", () => {
      // BI_WH (id 100) ran a query at 12:00:05 and was dropped at 12:00:10; the new BI_WH (id 200) was created at 12:00:40.
      const created = "2026-11-12T12:00:40.000Z"
      const rows = {
        warehouses: [show({ created_on: new Date(created) })],
        metering: [metered(100, "BI_WH", "2026-11-12T12:00:00Z", 1), metered(200, "BI_WH", "2026-11-12T12:00:00Z", 2)],
        periods: [],
        restarts: [],
        queries: [
          { warehouse_id: 100, warehouse_name: "BI_WH", query_count: 4, sub_five_second_queries: 4, sub_five_second_credits: 0.1, first_start: Date.parse("2026-11-12T12:00:05Z") / 1000 },
        ],
      }
      // By name and time, the predecessor's query, seen after the new warehouse's hour began, wins the name.
      expect(buildFacts(rows).facts[0]).toMatchObject({ warehouse_id: "100" })
      const lifecycle = [event("drop", 100, "BI_WH", "2026-11-12T12:00:10Z"), event("create", 200, "BI_WH", "2026-11-12T12:00:40.120Z")]
      const { facts, replaced } = buildFacts({ ...rows, lifecycle })
      expect(facts[0]).toMatchObject({ warehouse_id: "200", query_count: 0 })
      expect(credits(facts[0]!)).toEqual([2])
      expect(replaced).toEqual(["BI_WH"])
    })

    test("a warehouse renamed away in the hour its name was reused does not take the new warehouse's place", () => {
      // Id 5 ran as BI_WH from 10:00, was renamed HIDDEN_WH (not visible to the role) at 10:20; BI_WH (id 9) was created at 10:30.
      const rows = {
        warehouses: [show({ created_on: new Date("2026-11-12T10:30:00Z") })],
        metering: [metered(5, "BI_WH", "2026-11-12T10:00:00Z", 1), metered(5, "HIDDEN_WH", "2026-11-12T11:00:00Z", 2)],
        ...none,
      }
      // By name and time, the hour metered under the old name fits the new warehouse.
      expect(buildFacts(rows).facts[0]).toMatchObject({ warehouse_id: "5" })
      const { facts, replaced, unlisted } = buildFacts({ ...rows, lifecycle: [event("create", 9, "BI_WH", "2026-11-12T10:30:00.200Z")] })
      expect(facts[0]).toMatchObject({ warehouse_id: "unused:BI_WH", usage_days: [] })
      expect({ replaced, unlisted }).toEqual({ replaced: [], unlisted: ["HIDDEN_WH"] })
    })

    describe("events newer than the view's latency are not in it yet", () => {
      test("a recreate after the view's latest event is decided by name and time, as without the events", () => {
        // BI_WH was dropped and recreated an hour ago: the view has only the old warehouse's creation.
        const rows = { warehouses: [show({ created_on: new Date("2026-11-18T09:00:00Z") })], metering: [metered(100, "BI_WH", "2026-11-12T08:00:00Z", 42)], ...none }
        const withEvents = buildFacts({ ...rows, lifecycle: [event("create", 100, "BI_WH", "2026-01-05T00:00:00Z")] })
        expect(withEvents).toEqual(buildFacts(rows))
        expect(withEvents).toMatchObject({ replaced: ["BI_WH"], facts: [{ warehouse_id: "unused:BI_WH" }] })
      })

      test("a drop after the view's latest event: a warehouse the events cannot name, renamed into its name, gets its usage", () => {
        // X_WH (id 9) billed on 10 Nov and was dropped an hour ago; OLD_WH (id 5), created in 2025, was then renamed X_WH.
        const rows = {
          warehouses: [show({ name: "X_WH", created_on: new Date("2025-06-01T00:00:00Z") })],
          metering: [metered(9, "X_WH", "2026-11-10T08:00:00Z", 50), metered(5, "OLD_WH", "2026-11-09T08:00:00Z", 3)],
          ...none,
        }
        // The view was read: it has another warehouse's creation, and not yet this drop.
        const { facts, unlisted } = buildFacts({ ...rows, lifecycle: [event("create", 2, "ETL_WH", "2026-08-01T00:00:00Z")] })
        expect(facts[0]).toMatchObject({ warehouse_id: "9" })
        expect(credits(facts[0]!)).toEqual([50])
        expect(unlisted).toEqual(["OLD_WH"])
      })

      test("a rename after the view's latest event: the creation names the warehouse once its usage shows the new name", () => {
        // ETL_WH (id 5) was renamed NEW_WH an hour ago; its creation carries the old name, and it has metered an hour under the new one.
        const rows = { warehouses: [show({ name: "NEW_WH", created_on: new Date("2026-06-01T00:00:00Z") })], metering: [metered(5, "ETL_WH", "2026-11-12T08:00:00Z", 7), metered(5, "NEW_WH", "2026-11-12T09:00:00Z", 1)], ...none }
        expect(buildFacts(rows).facts[0]).toMatchObject({ warehouse_id: "5" })
        const { facts, unlisted } = buildFacts({ ...rows, lifecycle: [event("create", 5, "ETL_WH", "2026-06-01T00:00:00.500Z")] })
        expect(facts[0]).toMatchObject({ warehouse_id: "5" })
        expect(credits(facts[0]!)).toEqual([8])
        expect(unlisted).toEqual([])
      })
    })

    test("a rename since the warehouse's last run leaves its usage unattributed rather than guessed from time", () => {
      // ETL_WH (id 5) was renamed NEW_WH after its last run: no usage or event carries the new name, so a creation in
      // the same second as `created_on` is indistinguishable from another warehouse's.
      const rows = { warehouses: [show({ name: "NEW_WH", created_on: new Date("2026-06-01T00:00:00Z") })], metering: [metered(5, "ETL_WH", "2026-11-12T08:00:00Z", 7)], ...none }
      const { facts, unlisted } = buildFacts({ ...rows, lifecycle: [event("create", 5, "ETL_WH", "2026-06-01T00:00:00.500Z")] })
      expect(facts[0]).toMatchObject({ warehouse_id: "unused:NEW_WH", usage_days: [] })
      expect(unlisted).toEqual(["ETL_WH"])
    })

    describe("a creation names a warehouse's id only when it is the one match", () => {
      const created = "2026-06-01T00:00:00.000Z"
      // Id 7's usage under the listed name began before `created_on`, so name and time alone would not give it the id.
      const rows = { warehouses: [show({ created_on: new Date(created) })], metering: [metered(7, "BI_WH", "2026-05-30T08:00:00Z", 1)], ...none }

      test("within a second of `created_on`, either side", () => {
        for (const at of ["2026-05-31T23:59:59.000Z", "2026-06-01T00:00:01.000Z"]) {
          expect(buildFacts({ ...rows, lifecycle: [event("create", 7, "BI_WH", at)] }).facts[0]!.warehouse_id).toBe("7")
        }
        for (const at of ["2026-05-31T23:59:58.999Z", "2026-06-01T00:00:01.001Z"]) {
          expect(buildFacts({ ...rows, lifecycle: [event("create", 7, "BI_WH", at)] }).facts[0]!.warehouse_id).toBe("unused:BI_WH")
        }
      })

      test("two ids created in the same second under its name give neither an id", () => {
        const both = [event("create", 7, "BI_WH", "2026-06-01T00:00:00.100Z"), event("create", 8, "BI_WH", "2026-06-01T00:00:00.200Z")]
        expect(buildFacts({ ...rows, lifecycle: both }).facts[0]!.warehouse_id).toBe("unused:BI_WH")
        expect(buildFacts({ ...rows, lifecycle: both.slice(0, 1) }).facts[0]!.warehouse_id).toBe("7")
      })

      test("a creation that fits two listed warehouses gives neither its id", () => {
        const warehouses = [show({ created_on: new Date(created) }), show({ name: "ETL_WH", created_on: new Date("2026-06-01T00:00:00.900Z") })]
        const metering = [metered(7, "BI_WH", "2026-05-30T08:00:00Z", 1), metered(7, "ETL_WH", "2026-05-30T09:00:00Z", 1)]
        const { facts } = buildFacts({ ...rows, warehouses, metering, lifecycle: [event("create", 7, "BI_WH", "2026-06-01T00:00:00.400Z")] })
        expect(facts.map((one) => one.warehouse_id)).toEqual(["unused:BI_WH", "unused:ETL_WH"])
      })

      test("an unreadable creation time matches no event", () => {
        const metering = [metered(7, "OTHER_WH", "2026-11-12T08:00:00Z", 1)]
        const { facts } = buildFacts({ ...rows, metering, warehouses: [show({ created_on: "not a time" })], lifecycle: [event("create", 7, "BI_WH", created)] })
        expect(facts[0]!.warehouse_id).toBe("unused:BI_WH")
      })
    })

    describe("a creation in the same second under another name is not the listed warehouse's", () => {
      // BI_WH is listed, created at 00:00:00.000, and its own creation event is missing from the view. OTHER_WH
      // (id 7, not listed: the role cannot see it) was created 200 ms later and billed 42 credits.
      const rows = {
        warehouses: [show({ created_on: new Date("2026-06-01T00:00:00.000Z") })],
        metering: [metered(7, "OTHER_WH", "2026-11-12T08:00:00Z", 42)],
        ...none,
      }
      const other = event("create", 7, "OTHER_WH", "2026-06-01T00:00:00.200Z")

      test("its id and credits are not given to the listed warehouse", () => {
        const { facts, replaced, unlisted } = buildFacts({ ...rows, lifecycle: [other] })
        expect(facts[0]).toMatchObject({ warehouse_id: "unused:BI_WH", usage_days: [] })
        expect({ replaced, unlisted }).toEqual({ replaced: [], unlisted: ["OTHER_WH"] })
      })

      test("a creation under the listed name in that second still names its id", () => {
        const own = event("create", 3, "BI_WH", "2026-06-01T00:00:00.100Z")
        const withOwnUsage = { ...rows, metering: [...rows.metering, metered(3, "BI_WH", "2026-11-12T08:00:00Z", 5)] }
        const { facts, unlisted } = buildFacts({ ...withOwnUsage, lifecycle: [other, own] })
        expect(facts[0]).toMatchObject({ warehouse_id: "3" })
        expect(credits(facts[0]!)).toEqual([5])
        expect(unlisted).toEqual(["OTHER_WH"])
      })

      test("an id whose usage was also logged under the listed name is the listed warehouse's: a rename", () => {
        const renamed = { ...rows, metering: [...rows.metering, metered(7, "BI_WH", "2026-11-13T08:00:00Z", 4)] }
        const { facts } = buildFacts({ ...renamed, lifecycle: [other] })
        expect(facts[0]).toMatchObject({ warehouse_id: "7" })
        expect(credits(facts[0]!)).toEqual([42, 4])
      })

      test("another warehouse's usage under that name does not corroborate it", () => {
        // A different id (4) used the name BI_WH; id 7 never did.
        const rival = { ...rows, metering: [...rows.metering, metered(4, "BI_WH", "2026-11-13T08:00:00Z", 4)] }
        const { facts } = buildFacts({ ...rival, lifecycle: [other] })
        expect(facts[0]).toMatchObject({ warehouse_id: "4" })
        expect(credits(facts[0]!)).toEqual([4])
      })
    })
  })

  test("a warehouse that billed credits but cannot be listed is named", () => {
    const { facts, unlisted } = buildFacts({
      warehouses: [show()],
      metering: [{ warehouse_id: 3, warehouse_name: "SECRET_WH", usage_day: "2026-11-11", idle_day: null, credits_used: 1 }],
      periods: [],
      restarts: [],
      queries: [],
    })
    expect(unlisted).toEqual(["SECRET_WH"])
    expect(facts.map((one) => one.warehouse_name)).toEqual(["BI_WH"])
  })
})

describe("the price of a credit", () => {
  test("is the rate sheet's in dollars, otherwise list price", () => {
    expect(creditPrice({ effective_rate: "2.40", currency: "USD", rate_date: "2026-11-17" })).toEqual({ per_credit: 2.4, source: "rate_sheet", as_of: "2026-11-17" })
    for (const rate of [undefined, { effective_rate: 2.4, currency: "EUR" }, { effective_rate: 0, currency: "USD" }]) {
      expect(creditPrice(rate)).toEqual({ per_credit: LIST_PRICE_PER_CREDIT, source: "list_price" })
    }
  })
})

describe("snowflake savings handler over a stubbed connection", () => {
  const NOW = Date.parse("2026-11-18T10:00:00Z")
  const table = (rows: Record<string, unknown>[], truncated = false) => ({
    columns: Object.keys(rows[0] ?? {}),
    rows: rows.map((row) => Object.values(row)),
    truncated,
  })
  const SHOW = [{ name: "BI_WH", size: "Large", type: "STANDARD", min_cluster_count: 1, max_cluster_count: 1 }]
  const METERING = [{ warehouse_id: 7, warehouse_name: "BI_WH", usage_day: "2026-11-11", idle_day: "2026-11-11", credits_used: 14 }]
  const RATE = [{ effective_rate: 2.5, currency: "USD", rate_date: "2026-11-17" }]
  const HISTORY = { kind: "history", warehouse_id: null, warehouse_name: null, event_ms: null, recent_events: 120 }
  const answers = (sql: string) =>
    sql === SNOWFLAKE_WAREHOUSES_SQL
      ? table(SHOW)
      : sql === SNOWFLAKE_METERING_FACTS_SQL
        ? table(METERING)
        : sql === SNOWFLAKE_IDENTITY_EVENTS_SQL
          ? table([HISTORY])
          : sql === SNOWFLAKE_RATE_SQL
            ? table(RATE)
            : table([])
  let calls: { sql: string; limit: number; binds: unknown[]; timeout?: number; clientTimeout?: number; signal?: AbortSignal }[]
  let sent: any

  beforeEach(() => {
    calls = []
    sent = undefined
    Registry.setConfigs({ sf: { type: "snowflake", account: "a", user: "u", password: "p", warehouse: "BI_WH" } } as any)
  })
  afterEach(() => Registry.reset())

  const rules = (input: string) => {
    sent = JSON.parse(input)
    return { lookback_days: 7, price_per_credit: sent.price_per_credit, findings: [], total: { monthly_min: 0, monthly_max: 0, resources: 0 }, what_if: [] }
  }
  const connect = (answer: (sql: string) => unknown) =>
    tracked(spyOn(Registry, "get")).mockResolvedValue({
      execute: async (sql: string, limit: number, binds: unknown[], options?: { cancelAfterMs?: number; queryTimeoutMs?: number; signal?: AbortSignal }) => {
        calls.push({ sql, limit, binds, timeout: options?.cancelAfterMs, clientTimeout: options?.queryTimeoutMs, signal: options?.signal })
        return answer(sql)
      },
    } as any)

  test("every query is bound to the window end and gets what is left of the 9 minutes; the facts and rate reach core", async () => {
    const spy = connect(answers)
    const result = await snowflakeSavings({ warehouse: "sf", now_ms: NOW }, rules)
    expect(result.success).toBe(true)
    expect(result.window).toEqual({ start: "2026-11-11", end: "2026-11-18" })
    // The rate sheet comes after the usage queries, and the year of warehouse events last.
    expect(calls.map((one) => one.sql)).toEqual([
      SNOWFLAKE_WAREHOUSES_SQL,
      SNOWFLAKE_METERING_FACTS_SQL,
      SNOWFLAKE_PERIOD_FACTS_SQL,
      SNOWFLAKE_RESTART_FACTS_SQL,
      SNOWFLAKE_QUERY_FACTS_SQL,
      SNOWFLAKE_RATE_SQL,
      SNOWFLAKE_IDENTITY_EVENTS_SQL,
    ])
    for (const one of calls) {
      expect(one.binds).toEqual(Array(one.sql.split("?").length - 1).fill("2026-11-18"))
      expect(one.timeout).toBeGreaterThan(0)
      expect(one.timeout).toBeLessThanOrEqual(SAVINGS_RUN_LIMIT_MS)
      expect(one.clientTimeout).toBeUndefined()
      // SHOW takes a LIMIT of at most 10,000, and the driver asks for one row more than this.
      expect(one.limit).toBe(one.sql === SNOWFLAKE_WAREHOUSES_SQL ? SHOW_ROW_LIMIT : ROW_LIMIT)
    }
    expect(SHOW_ROW_LIMIT + 1).toBeLessThanOrEqual(10_000)
    expect(SAVINGS_RUN_LIMIT_MS).toBe(540_000)
    expect(sent).toMatchObject({ lookback_days: 7, price_per_credit: 2.5 })
    expect(sent.warehouses[0]).toMatchObject({ warehouse_id: "7", warehouse_name: "BI_WH", warehouse_size: "Large" })
    expect(result.price).toEqual({ per_credit: 2.5, source: "rate_sheet", as_of: "2026-11-17" })
    expect(result.ran_on).toBe("BI_WH")
    expect(result.warehouses).toEqual([{ id: "7", name: "BI_WH", type: "STANDARD", size: "Large", window_cost: 35 }])
  })

  test("a rate sheet the role cannot read falls back to the stated list price and skips nothing", async () => {
    const spy = connect((sql) => {
      if (sql === SNOWFLAKE_RATE_SQL) throw new Error("Object does not exist or not authorized")
      return answers(sql)
    })
    const result = await snowflakeSavings({ warehouse: "sf", now_ms: NOW }, rules)
    expect(result.success).toBe(true)
    expect(sent.price_per_credit).toBe(LIST_PRICE_PER_CREDIT)
    expect(result.price).toEqual({ per_credit: LIST_PRICE_PER_CREDIT, source: "list_price" })
    expect(result.skipped).toEqual([])
  })

  test("a role that cannot read ACCOUNT_USAGE is told which grant it needs", async () => {
    connect((sql) => {
      if (sql === SNOWFLAKE_METERING_FACTS_SQL) throw new Error("Object 'SNOWFLAKE.ACCOUNT_USAGE.WAREHOUSE_METERING_HISTORY' does not exist or not authorized.\nstack")
      return answers(sql)
    })
    const result = await snowflakeSavings({ warehouse: "sf", now_ms: NOW }, rules)
    expect(result).toMatchObject({
      success: false,
      error: `Object 'SNOWFLAKE.ACCOUNT_USAGE.WAREHOUSE_METERING_HISTORY' does not exist or not authorized. ${ACCOUNT_USAGE_GRANT}`,
    })
  })

  test("Snowflake's two-line refusal still reaches the grant hint, and a skipped check keeps the object's name", async () => {
    const refusal = (view: string) =>
      new Error(`SQL compilation error:\nObject 'SNOWFLAKE.ACCOUNT_USAGE.${view}' does not exist or not authorized.\n    at Statement.execute (snowflake-sdk/lib/x.js:1:1)`)
    connect((sql) => {
      if (sql === SNOWFLAKE_METERING_FACTS_SQL) throw refusal("WAREHOUSE_METERING_HISTORY")
      return answers(sql)
    })
    expect(await snowflakeSavings({ warehouse: "sf", now_ms: NOW }, rules)).toMatchObject({
      success: false,
      error: `SQL compilation error: Object 'SNOWFLAKE.ACCOUNT_USAGE.WAREHOUSE_METERING_HISTORY' does not exist or not authorized. ${ACCOUNT_USAGE_GRANT}`,
    })

    connect((sql) => {
      if (sql === SNOWFLAKE_RESTART_FACTS_SQL) throw refusal("WAREHOUSE_EVENTS_HISTORY")
      return answers(sql)
    })
    const partial = await snowflakeSavings({ warehouse: "sf", now_ms: NOW }, rules)
    expect(partial.skipped).toEqual([
      {
        check: "Frequent Restart Overcharge",
        reason: "SQL compilation error: Object 'SNOWFLAKE.ACCOUNT_USAGE.WAREHOUSE_EVENTS_HISTORY' does not exist or not authorized.",
      },
    ])
  })

  test("a view the role cannot read skips only the checks that need it", async () => {
    const spy = connect((sql) => {
      if (sql === SNOWFLAKE_RESTART_FACTS_SQL) throw new Error("not authorized\nstack")
      return answers(sql)
    })
    const result = await snowflakeSavings({ warehouse: "sf", now_ms: NOW }, rules)
    expect(result.success).toBe(true)
    expect(result.skipped).toEqual([{ check: "Frequent Restart Overcharge", reason: "not authorized" }])
  })

  test("when no usage query could run, one that may still be running is the one named", async () => {
    const stopped = timeout({ cancelled: false })
    const spy = connect((sql) => {
      if (sql === SNOWFLAKE_PERIOD_FACTS_SQL) throw stopped
      if ([SNOWFLAKE_RESTART_FACTS_SQL, SNOWFLAKE_QUERY_FACTS_SQL].includes(sql)) throw new Error("not authorized")
      return answers(sql)
    })
    const result = await snowflakeSavings({ warehouse: "sf", now_ms: NOW }, rules)
    expect(result.success).toBe(false)
    expect(result.error).toContain("The active periods query ran past")
    expect(result.error).toContain("may still be running on the warehouse")
  })

  test("when none of the three usage queries can run, the check fails instead of reporting no savings", async () => {
    const spy = connect((sql) => {
      if ([SNOWFLAKE_PERIOD_FACTS_SQL, SNOWFLAKE_RESTART_FACTS_SQL, SNOWFLAKE_QUERY_FACTS_SQL].includes(sql)) throw new Error("not authorized")
      return answers(sql)
    })
    const result = await snowflakeSavings({ warehouse: "sf", now_ms: NOW }, rules)
    expect(result).toMatchObject({ success: false, error: "No check could run. not authorized" })
    expect(sent).toBeUndefined()
  })

  test("billing that cannot be read fails the check: nothing could be priced", async () => {
    const spy = connect((sql) => {
      if (sql === SNOWFLAKE_METERING_FACTS_SQL) throw new Error("Insufficient privileges")
      return answers(sql)
    })
    const result = await snowflakeSavings({ warehouse: "sf", now_ms: NOW }, rules)
    expect(result).toMatchObject({ success: false, error: "Insufficient privileges" })
    expect(sent).toBeUndefined()
  })

  test("a role that can list no warehouse gets a plain failure before any usage query", async () => {
    const spy = connect(() => table([]))
    const result = await snowflakeSavings({ warehouse: "sf", now_ms: NOW }, rules)
    expect(result.success).toBe(false)
    expect(result.error).toContain("SHOW WAREHOUSES lists no warehouse")
    expect(calls.length).toBe(1)
  })

  test("billed warehouses the role cannot list are named as not checked", async () => {
    const spy = connect((sql) =>
      sql === SNOWFLAKE_METERING_FACTS_SQL
        ? table([...METERING, { warehouse_id: 3, warehouse_name: "SECRET_WH", usage_day: "2026-11-11", idle_day: null, credits_used: 1 }])
        : answers(sql),
    )
    const result = await snowflakeSavings({ warehouse: "sf", now_ms: NOW }, rules)
    expect(result.skipped).toEqual([
      { check: "1 warehouse that billed credits", reason: "SHOW WAREHOUSES does not list SECRET_WH: dropped, renamed, or not visible to the connection's role" },
    ])
  })

  test("usage an earlier warehouse billed under a listed name is named as not checked", async () => {
    connect((sql) =>
      sql === SNOWFLAKE_METERING_FACTS_SQL
        ? table([{ warehouse_id: 3, warehouse_name: "BI_WH", usage_day: "2026-11-11", idle_day: null, credits_used: 100 }, ...METERING])
        : answers(sql),
    )
    const result = await snowflakeSavings({ warehouse: "sf", now_ms: NOW }, rules)
    expect(result.warehouses_checked).toBe(1)
    expect(result.skipped).toEqual([
      {
        check: "Earlier usage of 1 warehouse name",
        reason: "BI_WH also had usage from an earlier warehouse, since dropped or renamed: only the current warehouse's usage was checked",
      },
    ])
  })

  const BY_NAME_AND_TIME = (reason: string) => ({
    check: "Telling dropped, recreated and renamed warehouses apart by id",
    reason: `${reason}; usage was matched to warehouses by name and creation time instead`,
  })

  describe("the warehouse create and drop events", () => {
    // Ids 3 and 7 both billed under BI_WH, and 7 was seen last, so by name and time 7 is the listed BI_WH. The events
    // say otherwise: 7 was dropped on 12 Nov, and 3 was created with the listed BI_WH on 1 Jun.
    const created = new Date("2026-06-01T08:00:00.000Z")
    const shared = [{ warehouse_id: 3, warehouse_name: "BI_WH", usage_day: "2026-11-11", idle_day: null, credits_used: 100 }, ...METERING]
    const PERIOD = { warehouse_id: 7, warehouse_name: "BI_WH", cluster_number: 1, usage_day: "2026-11-11", idle_day: "2026-11-11", periods: 1, short_periods: 0, active_seconds: 60, idle_seconds: 10 }
    const lifecycle = [
      { kind: "drop", warehouse_id: 7, warehouse_name: "BI_WH", event_ms: Date.parse("2026-11-12T08:00:00Z"), recent_events: null },
      { kind: "create", warehouse_id: 3, warehouse_name: "BI_WH", event_ms: created.getTime() + 300, recent_events: null },
    ]
    const answer = (identity: () => unknown) => (sql: string) =>
      sql === SNOWFLAKE_WAREHOUSES_SQL
        ? table([{ ...SHOW[0], created_on: created }])
        : sql === SNOWFLAKE_METERING_FACTS_SQL
          ? table(shared)
          : sql === SNOWFLAKE_PERIOD_FACTS_SQL
            ? table([PERIOD])
            : sql === SNOWFLAKE_IDENTITY_EVENTS_SQL
              ? identity()
              : answers(sql)

    test("decide whose usage is whose: the id created with the listed warehouse, not the newest id under its name", async () => {
      connect(answer(() => table([HISTORY, ...lifecycle])))
      const result = await snowflakeSavings({ warehouse: "sf", now_ms: NOW }, rules)
      expect(sent.warehouses[0]).toMatchObject({ warehouse_id: "3", warehouse_name: "BI_WH" })
      expect(result.warehouses).toEqual([{ id: "3", name: "BI_WH", type: "STANDARD", size: "Large", window_cost: 250 }])
      expect(result.skipped).toEqual([
        {
          check: "Earlier usage of 1 warehouse name",
          reason: "BI_WH also had usage from an earlier warehouse, since dropped or renamed: only the current warehouse's usage was checked",
        },
      ])
    })

    test.each([
      ["the role cannot read the view", () => {
        throw new Error("Object does not exist or not authorized.\nstack")
      }, "Object does not exist or not authorized"],
      ["the read ran past the limit", () => {
        throw timeout({ cancelled: true })
      }, "The warehouse identity query ran past the check's 9-minute limit and was cancelled on the warehouse"],
      ["no row came back", () => table([]), "WAREHOUSE_EVENTS_HISTORY returned no events for the days the other queries read events from"],
      [
        "it has no event for days the period query found events in",
        () => table([{ ...HISTORY, recent_events: 0 }, ...lifecycle]),
        "WAREHOUSE_EVENTS_HISTORY returned no events for the days the other queries read events from",
      ],
      [
        "the list was cut at the row limit",
        () => table([HISTORY, ...lifecycle], true),
        "WAREHOUSE_EVENTS_HISTORY has more creations and drops than the 100,000-row limit",
      ],
    ])("when %s, usage is matched by name and time as before, and the answer says so", async (_, identity, reason) => {
      connect(answer(identity))
      const result = await snowflakeSavings({ warehouse: "sf", now_ms: NOW }, rules)
      expect(result.success).toBe(true)
      // None of the events is used, so none is reported as partly checked.
      expect(result.limited).toEqual([])
      // The newest id under the name, as the name-and-time rule picks it.
      expect(sent.warehouses[0]).toMatchObject({ warehouse_id: "7" })
      expect(result.skipped).toEqual([
        BY_NAME_AND_TIME(reason),
        {
          check: "Earlier usage of 1 warehouse name",
          reason: "BI_WH also had usage from an earlier warehouse, since dropped or renamed: only the current warehouse's usage was checked",
        },
      ])
      // The rest of the check is unaffected: the rate sheet's price stands.
      expect(result.price).toMatchObject({ per_credit: 2.5, source: "rate_sheet" })
    })

    test("restart events alone also show the view had events for those days", async () => {
      const RESTART = { warehouse_id: 7, warehouse_name: "BI_WH", day: "2026-11-11", gap_seconds: 30, bounces: 4 }
      connect((sql) =>
        sql === SNOWFLAKE_PERIOD_FACTS_SQL
          ? table([])
          : sql === SNOWFLAKE_RESTART_FACTS_SQL
            ? table([RESTART])
            : answer(() => table([{ ...HISTORY, recent_events: 0 }, ...lifecycle]))(sql),
      )
      const result = await snowflakeSavings({ warehouse: "sf", now_ms: NOW }, rules)
      expect(sent.warehouses[0]).toMatchObject({ warehouse_id: "7" })
      expect(result.skipped?.[0]).toEqual(
        BY_NAME_AND_TIME("WAREHOUSE_EVENTS_HISTORY returned no events for the days the other queries read events from"),
      )
    })

    test("a view with no events at all, where no other query found any, is read as it is", async () => {
      connect((sql) => (sql === SNOWFLAKE_PERIOD_FACTS_SQL ? table([]) : answer(() => table([{ ...HISTORY, recent_events: 0 }, ...lifecycle]))(sql)))
      const result = await snowflakeSavings({ warehouse: "sf", now_ms: NOW }, rules)
      expect(sent.warehouses[0]).toMatchObject({ warehouse_id: "3" })
      expect(result.skipped?.map((one) => one.check)).toEqual(["Earlier usage of 1 warehouse name"])
    })

    test("a stop during the read is not mistaken for an unreadable view: the read's own error ends the check", async () => {
      const controller = new AbortController()
      connect(
        answer(() => {
          controller.abort(new Error("session stopped"))
          throw new Error("SQL execution canceled")
        }),
      )
      const result = await snowflakeSavings({ warehouse: "sf", now_ms: NOW }, rules, { signal: controller.signal })
      expect(result).toMatchObject({ success: false, error: "SQL execution canceled" })
      expect(calls.at(-1)!.sql).toBe(SNOWFLAKE_IDENTITY_EVENTS_SQL)
      expect(sent).toBeUndefined()
    })
  })

  const timeout = (fields: { cancelled?: boolean; unsent?: boolean }) =>
    Object.assign(new Error("QUERY_TIMEOUT: snowflake query exceeded"), { code: "QUERY_TIMEOUT", ...fields })

  test("a required query past its limit fails the check with a plain reason", async () => {
    connect((sql) => {
      if (sql === SNOWFLAKE_METERING_FACTS_SQL) throw timeout({ cancelled: true })
      return answers(sql)
    })
    const result = await snowflakeSavings({ warehouse: "sf", now_ms: NOW }, rules)
    expect(result.error).toBe("The metering query ran past the check's 9-minute limit and was cancelled on the warehouse.")
  })

  test("a query stopped before it was sent says it did not run", async () => {
    connect((sql) => {
      if (sql === SNOWFLAKE_METERING_FACTS_SQL) throw timeout({ cancelled: false, unsent: true })
      return answers(sql)
    })
    const result = await snowflakeSavings({ warehouse: "sf", now_ms: NOW }, rules)
    expect(result.error).toBe("The metering query ran past the check's 9-minute limit before it was sent, so it did not run on the warehouse.")
  })

  test("an optional query past its limit skips only its check", async () => {
    connect((sql) => {
      if (sql === SNOWFLAKE_QUERY_FACTS_SQL) throw timeout({ cancelled: false })
      return answers(sql)
    })
    const result = await snowflakeSavings({ warehouse: "sf", now_ms: NOW }, rules)
    expect(result.success).toBe(true)
    expect(result.skipped).toEqual([
      { check: "The short-query signal of Downsize Warehouse", reason: "The query history query ran past the check's 9-minute limit and may still be running on the warehouse." },
    ])
  })

  test("each query gets only what the earlier ones left; with nothing left it is not started", async () => {
    let now = 1_000_000
    const clock = tracked(spyOn(Date, "now")).mockImplementation(() => now)
    const spy = connect((sql) => {
      // The metering query uses up two minutes, and the period query all the rest.
      if (sql === SNOWFLAKE_METERING_FACTS_SQL) now += 120_000
      if (sql === SNOWFLAKE_PERIOD_FACTS_SQL) now += SAVINGS_RUN_LIMIT_MS
      return answers(sql)
    })
    const result = await snowflakeSavings({ warehouse: "sf", now_ms: NOW }, rules)
    expect(calls.map((one) => one.timeout)).toEqual([SAVINGS_RUN_LIMIT_MS, SAVINGS_RUN_LIMIT_MS, SAVINGS_RUN_LIMIT_MS - 120_000])
    expect(result.success).toBe(true)
    expect(result.skipped).toEqual([
      { check: "Frequent Restart Overcharge", reason: "The restart events query was not started: it would run past the check's 9-minute limit." },
      { check: "The short-query signal of Downsize Warehouse", reason: "The query history query was not started: it would run past the check's 9-minute limit." },
      { check: "The account's credit rate", reason: "The credit rate query was not started: it would run past the check's 9-minute limit." },
      BY_NAME_AND_TIME("The warehouse identity query was not started: it would run past the check's 9-minute limit"),
    ])
  })

  test("the optional rate lookup cannot take a usage query's time: with none left, list price stands in and the result says why", async () => {
    let now = 1_000_000
    tracked(spyOn(Date, "now")).mockImplementation(() => now)
    connect((sql) => {
      // The last usage query uses up the limit.
      if (sql === SNOWFLAKE_QUERY_FACTS_SQL) now += SAVINGS_RUN_LIMIT_MS
      return answers(sql)
    })
    const result = await snowflakeSavings({ warehouse: "sf", now_ms: NOW }, rules)
    expect(calls.map((one) => one.sql)).toEqual([
      SNOWFLAKE_WAREHOUSES_SQL,
      SNOWFLAKE_METERING_FACTS_SQL,
      SNOWFLAKE_PERIOD_FACTS_SQL,
      SNOWFLAKE_RESTART_FACTS_SQL,
      SNOWFLAKE_QUERY_FACTS_SQL,
    ])
    expect(result.success).toBe(true)
    expect(result.price).toEqual({ per_credit: LIST_PRICE_PER_CREDIT, source: "list_price" })
    expect(result.skipped).toEqual([
      { check: "The account's credit rate", reason: "The credit rate query was not started: it would run past the check's 9-minute limit." },
      BY_NAME_AND_TIME("The warehouse identity query was not started: it would run past the check's 9-minute limit"),
    ])
  })

  test("the year of warehouse events cannot take the rate lookup's time: the price is read first", async () => {
    let now = 1_000_000
    tracked(spyOn(Date, "now")).mockImplementation(() => now)
    connect((sql) => {
      // The rate lookup leaves no time for the events.
      if (sql === SNOWFLAKE_RATE_SQL) now += SAVINGS_RUN_LIMIT_MS
      return answers(sql)
    })
    const result = await snowflakeSavings({ warehouse: "sf", now_ms: NOW }, rules)
    expect(calls.at(-1)!.sql).toBe(SNOWFLAKE_RATE_SQL)
    expect(result.price).toMatchObject({ per_credit: 2.5, source: "rate_sheet" })
    expect(result.skipped).toEqual([BY_NAME_AND_TIME("The warehouse identity query was not started: it would run past the check's 9-minute limit")])
  })

  test("stopping the session cancels the running query and starts no other", async () => {
    const controller = new AbortController()
    const spy = connect((sql) => {
      if (sql === SNOWFLAKE_PERIOD_FACTS_SQL) {
        controller.abort(new Error("session stopped"))
        throw new Error("session stopped")
      }
      return answers(sql)
    })
    const result = await snowflakeSavings({ warehouse: "sf", now_ms: NOW }, rules, { signal: controller.signal })
    expect(result).toMatchObject({ success: false, error: "session stopped" })
    expect(result.skipped).toBeUndefined()
    expect(calls.at(-1)!.sql).toBe(SNOWFLAKE_PERIOD_FACTS_SQL)
    expect(sent).toBeUndefined()
    // Each query got the session's signal, so the driver cancels it on Snowflake.
    for (const one of calls) expect(one.signal).toBe(controller.signal)
  })

  test("connecting counts toward the limit: a connection that never comes up ends the check in time", async () => {
    // A 30 ms session budget stands in for the last moments of the 9 minutes.
    const budget = tracked(spyOn(RunBudget, "queryDeadline")).mockReturnValue(Date.now() + 30)
    const get = tracked(spyOn(Registry, "get")).mockReturnValue(new Promise(() => {}) as any)
    const result = await snowflakeSavings({ warehouse: "sf", now_ms: NOW }, rules, { sessionID: "s1" })
    expect(result).toMatchObject({ success: false, error: "Connecting to the warehouse took longer than the run's time budget." })
  })

  test("stopping the session while connecting ends the check at once", async () => {
    const controller = new AbortController()
    const get = tracked(spyOn(Registry, "get")).mockReturnValue(new Promise(() => {}) as any)
    const pending = snowflakeSavings({ warehouse: "sf", now_ms: NOW }, rules, { signal: controller.signal })
    controller.abort(new Error("session stopped"))
    const result = await pending
    expect(result).toMatchObject({ success: false, error: "session stopped" })
  })

  test("a session that already stopped does not connect to Snowflake at all", async () => {
    const controller = new AbortController()
    controller.abort(new Error("session stopped"))
    const get = tracked(spyOn(Registry, "get")).mockRejectedValue(new Error("connected"))
    const result = await snowflakeSavings({ warehouse: "sf", now_ms: NOW }, rules, { signal: controller.signal })
    expect(result).toMatchObject({ success: false, error: "session stopped" })
    expect(get).not.toHaveBeenCalled()
  })

  test("a session time budget already used up does not connect to Snowflake at all", async () => {
    tracked(spyOn(RunBudget, "queryDeadline")).mockReturnValue(Date.now() - 1)
    const get = tracked(spyOn(Registry, "get")).mockRejectedValue(new Error("connected"))
    const result = await snowflakeSavings({ warehouse: "sf", now_ms: NOW }, rules, { sessionID: "s1" })
    expect(result).toMatchObject({ success: false, error: "Connecting to the warehouse was not started: the run's time budget had already passed." })
    expect(get).not.toHaveBeenCalled()
  })

  test("a connection that fails after the session stopped is not left unhandled", async () => {
    const controller = new AbortController()
    const unhandled: unknown[] = []
    const note = (reason: unknown) => unhandled.push(reason)
    process.on("unhandledRejection", note)
    try {
      let fail!: (reason: Error) => void
      const connecting = new Promise((_, reject) => (fail = reject))
      tracked(spyOn(Registry, "get")).mockReturnValue(connecting as any)
      const pending = snowflakeSavings({ warehouse: "sf", now_ms: NOW }, rules, { signal: controller.signal })
      controller.abort(new Error("session stopped"))
      const result = await pending
      fail(new Error("connection refused"))
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(result).toMatchObject({ success: false, error: "session stopped" })
      expect(unhandled).toEqual([])
    } finally {
      process.off("unhandledRejection", note)
    }
  })

  test("a rate query that may still be running is named, and list price is used", async () => {
    const stopped = timeout({ cancelled: false })
    const spy = connect((sql) => {
      if (sql === SNOWFLAKE_RATE_SQL) throw stopped
      return answers(sql)
    })
    const result = await snowflakeSavings({ warehouse: "sf", now_ms: NOW }, rules)
    expect(result.price?.source).toBe("list_price")
    expect(result.skipped).toEqual([
      { check: "The account's credit rate", reason: "The credit rate query ran past the check's 9-minute limit and may still be running on the warehouse." },
    ])
  })

  test("a session time budget shorter than 9 minutes is the limit, and is named when it stops a query", async () => {
    const budget = tracked(spyOn(RunBudget, "queryDeadline")).mockReturnValue(Date.now() + 60_000)
    const stopped = timeout({ cancelled: true })
    const spy = connect((sql) => {
      if (sql === SNOWFLAKE_METERING_FACTS_SQL) throw stopped
      return answers(sql)
    })
    const result = await snowflakeSavings({ warehouse: "sf", now_ms: NOW }, rules, { sessionID: "s1" })
    for (const one of calls) expect(one.timeout).toBeLessThanOrEqual(60_000)
    expect(result.error).toBe("The metering query ran past the run's time budget and was cancelled on the warehouse.")
  })

  test("a stop during the rate lookup is not mistaken for an unreadable rate sheet", async () => {
    const controller = new AbortController()
    const spy = connect((sql) => {
      if (sql === SNOWFLAKE_RATE_SQL) {
        controller.abort(new Error("session stopped"))
        throw new Error("session stopped")
      }
      return answers(sql)
    })
    const result = await snowflakeSavings({ warehouse: "sf", now_ms: NOW }, rules, { signal: controller.signal })
    expect(result).toMatchObject({ success: false, error: "session stopped" })
    expect(calls.at(-1)!.sql).toBe(SNOWFLAKE_RATE_SQL)
  })

  test("a fact query cut at the row limit stops the checks that need it, and core gets none of its rows", async () => {
    const PERIOD = { warehouse_id: 7, warehouse_name: "BI_WH", cluster_number: 1, usage_day: "2026-11-11", idle_day: "2026-11-11", periods: 1, short_periods: 1, active_seconds: 600, idle_seconds: 3000 }
    const spy = connect((sql) => (sql === SNOWFLAKE_PERIOD_FACTS_SQL ? table([PERIOD], true) : answers(sql)))
    const result = await snowflakeSavings({ warehouse: "sf", now_ms: NOW }, rules)
    expect(result.success).toBe(true)
    expect(result.skipped).toEqual([
      {
        check: "High Idle Time, Underutilized Cluster and the short-period signal of Downsize Warehouse",
        reason: "the active periods query returned more than 100,000 rows, which can cut a warehouse's history part-way, so none of it was used",
      },
    ])
    expect(sent.warehouses[0]).toMatchObject({ cluster_days: [], usage_days: [{ day: "2026-11-11", credits_used: 14, active_periods: 0, short_periods: 0 }] })
  })

  test("a metering query cut at the row limit fails the run, since every check prices from it", async () => {
    const spy = connect((sql) => (sql === SNOWFLAKE_METERING_FACTS_SQL ? table(METERING, true) : answers(sql)))
    const result = await snowflakeSavings({ warehouse: "sf", now_ms: NOW }, rules)
    expect(result).toMatchObject({
      success: false,
      error: "No check could run: the metering query returned more than 100,000 rows, which can cut a warehouse's history part-way, so none of it was used.",
    })
    expect(sent).toBeUndefined()
  })

  test("with no Snowflake connection it says how to add one", async () => {
    Registry.setConfigs({})
    const result = await snowflakeSavings({}, rules)
    expect(result.success).toBe(false)
    expect(result.error).toContain("warehouse_add")
  })

  test("a core without the rules is refused before any query", async () => {
    const spy = connect(answers)
    const result = await snowflakeSavings({ warehouse: "sf", now_ms: NOW }, null)
    expect(result.error).toContain("no Snowflake savings rules")
    expect(calls).toEqual([])
  })

  test("in assessment mode the rules come with core's own telemetry switched off", () => {
    // Any telemetry opt-out silences core, so one left set by another test would too.
    const names = ["ALTIMATE_ASSESSMENT_MODE", "ALTIMATE_TELEMETRY_DISABLED", "OPENCODE_DISABLE_TELEMETRY", "DO_NOT_TRACK", "ALTIMATE_CODE_HOSTED", "ALTIMATE_CLI_DISABLE_TELEMETRY"]
    const before = names.map((name) => process.env[name])
    const calls: unknown[][] = []
    const lib = { snowflakeSavings: () => ({}), initSdk: (...args: unknown[]) => void calls.push(args) }
    try {
      for (const name of names) delete process.env[name]
      process.env["ALTIMATE_ASSESSMENT_MODE"] = "true"
      expect(rulesEngine(lib)).toBe(lib.snowflakeSavings as never)
      expect(calls).toEqual([["", "", "", false, false]])
      expect(rulesEngine({ initSdk: lib.initSdk })).toBeNull()
      delete process.env["ALTIMATE_ASSESSMENT_MODE"]
      rulesEngine(lib)
      expect(calls.length).toBe(1)
    } finally {
      names.forEach((name, i) => (before[i] === undefined ? delete process.env[name] : (process.env[name] = before[i])))
    }
  })
})
