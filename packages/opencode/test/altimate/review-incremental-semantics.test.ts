import { describe, test, expect, spyOn } from "bun:test"
import path from "node:path"
import {
  incrementalFindings,
  inlineConfig,
  modelBody,
  modelSemantics,
  snapshotFindings,
  snapshotYmlFindings,
  varScopedColumns,
  type IncrementalInput,
} from "../../src/altimate/review/incremental-semantics"
import { detectModelPatterns } from "../../src/altimate/review/dbt-patterns"
import { runReview, type ReviewRunner } from "../../src/altimate/review/orchestrate"
import { DEFAULT_REVIEW_CONFIG } from "../../src/altimate/review/config"
import { DEFAULT_RUBRIC } from "../../src/altimate/review/rubric"
import { renderSummary } from "../../src/altimate/review/format"
import { buildEnvelope } from "../../src/altimate/review/verdict"
import { createDispatcherRunner } from "../../src/altimate/review/runner"
import { emitReviewRun } from "../../src/altimate/review/telemetry"
import { Telemetry } from "../../src/altimate/telemetry"
import * as manifestHelpers from "../../src/altimate/native/dbt/helpers"

/**
 * dbt incremental / microbatch / snapshot semantics. Generic rules are checked
 * on two adapters; adapter-dependent rules fire only where the capability
 * table says the behavior is real.
 */

const INC = (body: string, cfg = "materialized='incremental', incremental_strategy='merge', unique_key='id'") =>
  `{{ config(${cfg}) }}\n${body}\n{% if is_incremental() %} where ts > (select max(ts) from {{ this }}) {% endif %}\n`

function input(over: Partial<IncrementalInput>): IncrementalInput {
  return {
    file: { path: "models/marts/fct.sql", status: "modified" },
    model: "fct",
    newSql: INC("select id, ts from src"),
    oldSql: INC("select id, ts from src"),
    added: [],
    dialect: "snowflake",
    dialectKnown: true,
    prText: "",
    hasExposures: false,
    sliceVars: [],
    columnDelta: () => ({ added: [], removed: [], unknown: false }),
    outputColumns: () => undefined,
    abstain: () => {},
    ...over,
  }
}
/** Markdown text outside inline code spans (CommonMark: a run of N backticks
 *  closes on the next run of exactly N). */
function outsideSpans(md: string): string {
  let out = ""
  let i = 0
  while (i < md.length) {
    if (md[i] !== "`") {
      out += md[i++]
      continue
    }
    let j = i
    while (md[j] === "`") j++
    const close = new RegExp(`(?<!\`)${md.slice(i, j)}(?!\`)`, "g")
    close.lastIndex = j
    const m = close.exec(md)
    if (m) i = m.index + (j - i)
    else {
      out += md.slice(i, j)
      i = j
    }
  }
  return out
}

const rules = async (over: Partial<IncrementalInput>) =>
  (await incrementalFindings(input(over))).map((f) => (f.evidence?.result as { rule: string }).rule)

describe("config parsing", () => {
  test("inline config keeps nested values whole", () => {
    const c = inlineConfig("{{ config(materialized='incremental', unique_key=['a', 'b'], contract={'enforced': true}, partition_by={'field': 'd', 'granularity': 'day'}) }}")
    expect(c.unique_key).toBe("['a', 'b']")
    expect(c.partition_by).toBe("{'field': 'd', 'granularity': 'day'}")
    expect(modelSemantics(c).uniqueKey).toEqual(["a", "b"])
    expect(modelSemantics(c).contractEnforced).toBe(true)
  })

  test("manifest config fills what the inline config doesn't set; inline wins", () => {
    const s = modelSemantics(inlineConfig("{{ config(on_schema_change='fail') }}"), {
      materialized: "incremental",
      on_schema_change: "ignore",
      unique_key: "id",
    })
    expect(s).toMatchObject({ materialized: "incremental", onSchemaChange: "fail", uniqueKey: ["id"] })
  })

  test("the model body keeps string literals: `--` inside one and its case both count", () => {
    expect(modelBody("select 'a--b' as x, y from t")).toContain("y from t")
    expect(modelBody("select * from t where s = 'paid'")).not.toBe(modelBody("select * from t where s = 'PAID'"))
    expect(modelBody("SELECT * FROM t")).toBe(modelBody("select * from t"))
  })

  test("the model body ignores config, comments and whitespace", () => {
    expect(modelBody("{{ config(a='b') }}\nselect 1 -- x\n")).toBe(modelBody("{# doc #}{{ config(a='c') }} select   1"))
  })

  test("a config() inside a Jinja comment sets nothing", () => {
    const sql = "{{ config(materialized='incremental', on_schema_change='fail') }}\n{# was: {{ config(materialized='table') }} #}\nselect 1"
    expect(modelSemantics(inlineConfig(sql)).materialized).toBe("incremental")
  })

  test("only columns compared to a listed slice var count", () => {
    const sql = "select * from t where t.tenant_id = '{{ var(\"tenant\") }}' and currency = '{{ var('reporting_currency') }}'"
    expect(varScopedColumns(sql, ["tenant"])).toEqual(["tenant_id"])
    expect(varScopedColumns(sql, [])).toEqual([])
  })
})

describe("incremental change without a plan for existing rows", () => {
  const delta = (added: string[]) => () => ({ added, removed: [], unknown: false })
  for (const dialect of ["snowflake", "trino"]) {
    test(`a new column fires on ${dialect}; PR text naming a plan answers it`, async () => {
      const changed = { dialect, newSql: INC("select id, ts, kind from src"), columnDelta: delta(["kind"]) }
      const [f] = await incrementalFindings(input(changed))
      expect(f.body).toContain("`kind` is new: with `on_schema_change='ignore'` (the default), incremental runs don't add it")
      expect(f.severity).toBe("suggestion")
      for (const prText of ["Needs a --full-refresh on deploy", "No backfill needed."])
        expect(await rules({ ...changed, prText })).not.toContain("incremental-history-plan")
    })
  }

  test("with `append_new_columns` the new column is added, and old rows get NULL", async () => {
    const cfg = "materialized='incremental', unique_key='id', on_schema_change='append_new_columns'"
    const [f] = await incrementalFindings(
      input({ oldSql: INC("select id, ts from src", cfg), newSql: INC("select id, ts, kind from src", cfg), columnDelta: delta(["kind"]) }),
    )
    expect(f.body).toContain("`kind` is new: rows built before this change get NULL unless backfilled")
  })

  test("column names are code spans: a newline, `@` or backtick inside can't break out", async () => {
    const [f] = await incrementalFindings(input({ newSql: INC("select id, ts, x from src"), columnDelta: delta(["x\n\n@acme/data-eng ## `y"]) }))
    expect(f.body).not.toContain("\n")
    expect(f.body).toContain("``x @acme/data-eng ## `y`` is new")
  })

  test("a changed is_incremental() filter fires", async () => {
    const oldSql = "{{ config(materialized='incremental', unique_key='id') }} select id, ts from src {% if is_incremental() %} where ts > (select max(ts) from {{ this }}) {% endif %}"
    const newSql = oldSql.replace("where ts >", "where ts >=")
    expect(await rules({ oldSql, newSql })).toContain("incremental-history-plan")
  })

  test("formatting-only edits, expression edits without new columns, config-only and new models don't fire", async () => {
    expect(await rules({ newSql: INC("SELECT   id ,\n  ts\nFROM src") })).toHaveLength(0)
    expect(await rules({ newSql: INC("select id, ts + 1 as ts from src") })).toHaveLength(0)
    expect(await rules({ newSql: INC("select id, ts from src", "materialized='incremental', incremental_strategy='merge', unique_key='id', tags=['x']") })).toHaveLength(0)
    expect(await rules({ file: { path: "models/marts/fct.sql", status: "added" }, oldSql: undefined, newSql: INC("select 2"), columnDelta: delta(["x"]) })).toHaveLength(0)
  })

  test("partition_by change needs a full refresh", async () => {
    const cfg = (g: string) => `materialized='incremental', unique_key='id', partition_by={'field': 'd', 'granularity': '${g}'}`
    expect(await rules({ oldSql: INC("select 1", cfg("day")), newSql: INC("select 1", cfg("month")) })).toContain("incremental-partition-change")
  })

  test("equivalent partition_by spellings are not a change", async () => {
    const cfg = (p: string) => `materialized='incremental', unique_key='id', partition_by=${p}`
    const same = async (a: string, b: string) => rules({ oldSql: INC("select 1", cfg(a)), newSql: INC("select 1", cfg(b)) })
    expect(await same("{'field': 'order_date', 'data_type': 'date'}", "{'data_type': 'date', 'field': 'order_date'}")).toEqual([])
    expect(await same("'order_date'", "['order_date']")).toEqual([])
    expect(await same("{'field': 'd', 'data_type': 'date'}", "{\n  'field': 'd',\n  'data_type': 'date',\n}")).toEqual([])
    expect(await same("['a', 'b']", "['a', 'b',]")).toEqual([])
    expect(await same("{'field': var('pfield'), 'data_type': 'date'}", "{'field': var('pfield'),'data_type': 'date'}")).toEqual([])
    const range = (i: string, end = "100") => `{'field': 'id', 'data_type': 'int64', 'range': {'start': 0, 'end': ${end}, 'interval': ${i}}}`
    expect(await same(range("10"), range("'10'"))).toEqual([])
    // Real changes are still reported.
    expect(await same(range("10"), range("10", "1000"))).toContain("incremental-partition-change")
    expect(await same("{'field': 'd', 'granularity': 'day'}", "{'field': 'd', 'granularity': 'month'}")).toContain("incremental-partition-change")
    expect(await same("['a', 'b']", "['b', 'a']")).toContain("incremental-partition-change")
  })

  test("partition_by moved from inline config to yml with the same value is not a change", async () => {
    const withPart = "materialized='incremental', unique_key='id', partition_by={'field': 'd', 'granularity': 'day'}"
    const without = "materialized='incremental', unique_key='id'"
    const moved = { field: "d", granularity: "day" }
    expect(
      await rules({ oldSql: INC("select 1", withPart), newSql: INC("select 1", without), manifestConfig: { materialized: "incremental", partition_by: moved } }),
    ).not.toContain("incremental-partition-change")
    // Removed inline and not in yml either: the partitioning really changed.
    expect(
      await rules({ oldSql: INC("select 1", withPart), newSql: INC("select 1", without), manifestConfig: { materialized: "incremental" } }),
    ).toContain("incremental-partition-change")
  })
})

describe("on_schema_change='fail'", () => {
  const cfg = "materialized='incremental', unique_key='id', on_schema_change='fail'"
  test("a changed column set fails the first incremental run", async () => {
    const out = await incrementalFindings(
      input({ oldSql: INC("select id from s", cfg), newSql: INC("select id, kind from s", cfg), columnDelta: () => ({ added: ["kind"], removed: [], unknown: false }) }),
    )
    expect(out.map((f) => f.body).join()).toContain("adds `kind`")
  })
  test("it replaces, not repeats, the history-plan finding", async () => {
    const out = await rules({ oldSql: INC("select id from s", cfg), newSql: INC("select id, kind from s", cfg), columnDelta: () => ({ added: ["kind"], removed: [], unknown: false }) })
    expect(out).toEqual(["on-schema-change-fail"])
  })
  test("PR text mentioning a full refresh lowers it to a suggestion, never removes it", async () => {
    const changed = { oldSql: INC("select id from s", cfg), newSql: INC("select id, kind from s", cfg), columnDelta: () => ({ added: ["kind"], removed: [], unknown: false }) }
    for (const prText of [
      "Deploy with --full-refresh",
      "Adds discount. No full refresh needed.",
      "Do not full-refresh this model.",
      "Please avoid --full-refresh; the table is 2TB.",
      "## Checklist\n- [ ] full refresh required?",
    ]) {
      const out = await incrementalFindings(input({ ...changed, prText }))
      expect(out.map((f) => [(f.evidence?.result as { rule: string }).rule, f.severity])).toEqual([["on-schema-change-fail", "suggestion"]])
      expect(out[0].body).toContain("The PR text mentions a full refresh: confirm it is planned for the deploy.")
    }
    const [plain] = await incrementalFindings(input(changed))
    expect(plain.severity).toBe("warning")
  })
  test("a rule the project blocks on is never lowered by PR text", async () => {
    const changed = { oldSql: INC("select id from s", cfg), newSql: INC("select id, kind from s", cfg), columnDelta: () => ({ added: ["kind"], removed: [], unknown: false }) }
    const [f] = await incrementalFindings(input({ ...changed, prText: "No full refresh needed.", blockingRules: ["on_schema_change_fail"] }))
    expect(f.severity).toBe("warning")
    expect(f.body).not.toContain("confirm it is planned")
  })
  test("unknown columns are listed as not fully verified, not reported", async () => {
    const reasons: string[] = []
    const out = await rules({
      oldSql: INC("select id from s", cfg),
      newSql: INC("select * from s", cfg),
      columnDelta: () => ({ added: [], removed: [], unknown: true }),
      abstain: (r) => reasons.push(r),
    })
    expect(out).toEqual([])
    expect(reasons).toHaveLength(1)
  })
  test("an unchanged column set is fine", async () => {
    expect(await rules({ oldSql: INC("select id from s", cfg), newSql: INC("select id from s", cfg) })).not.toContain("on-schema-change-fail")
  })
  test("a filter-only change is still reported as needing a history plan", async () => {
    const oldSql = `{{ config(${cfg}) }} select id from s {% if is_incremental() %} where ts > (select max(ts) from {{ this }}) {% endif %}`
    const newSql = oldSql.replace("where ts >", "where ts >=")
    expect(await rules({ oldSql, newSql })).toEqual(["incremental-history-plan"])
  })
})

describe("per-slice runs whose unique_key lacks the slice column", () => {
  const sql = (key: string, strategy = "delete+insert") =>
    `{{ config(materialized='incremental', incremental_strategy='${strategy}', unique_key=${key}) }}\nselect event_id, tenant_id from src where tenant_id = '{{ var("tenant") }}'`
  for (const dialect of ["snowflake", "postgres"]) {
    test(`fires on ${dialect} for delete+insert and merge`, async () => {
      const isNew = { file: { path: "models/marts/fct.sql", status: "added" as const }, oldSql: undefined, dialect, sliceVars: ["tenant"] }
      const [di] = await incrementalFindings(input({ ...isNew, newSql: sql("'event_id'") }))
      expect(di.body).toContain("deletes other slices' rows")
      const [mg] = await incrementalFindings(input({ ...isNew, newSql: sql("'event_id'", "merge") }))
      expect(mg.body).toContain("overwrites other slices' rows")
      expect(await rules({ ...isNew, newSql: sql("['event_id', 'tenant_id']") })).toHaveLength(0)
      expect(await rules({ ...isNew, sliceVars: [], newSql: sql("'event_id'") })).toHaveLength(0)
    })
  }
})

describe("per-slice runs: default strategy and computed keys", () => {
  const body = "select order_id, order_sk, tenant_id from src where tenant_id = '{{ var(\"tenant\") }}'"
  const isNew = { file: { path: "models/marts/fct.sql", status: "added" as const }, oldSql: undefined, sliceVars: ["tenant"] }
  const outputs = () => ["order_id", "order_sk", "tenant_id"]
  test("no incremental_strategy with a unique_key runs the adapter's keyed default; unknown defaults stay silent", async () => {
    const newSql = `{{ config(materialized='incremental', unique_key='order_id') }}\n${body}`
    for (const [dialect, effect] of [["snowflake", "overwrites"], ["bigquery", "overwrites"], ["postgres", "deletes"], ["redshift", "deletes"]]) {
      const [f] = await incrementalFindings(input({ ...isNew, dialect, newSql, outputColumns: outputs }))
      expect(f.severity).toBe("warning")
      expect(f.body).toContain(`${effect} other slices' rows`)
    }
    expect(await rules({ ...isNew, dialect: "databricks", newSql, outputColumns: outputs })).toEqual([])
    expect(await rules({ ...isNew, dialect: "duckdb", newSql, outputColumns: outputs })).toEqual([])
    expect(await rules({ ...isNew, dialectKnown: false, newSql, outputColumns: outputs })).toEqual([])
  })
  test("a computed or unlisted key is only a suggestion", async () => {
    const cfg = (key: string) => `{{ config(materialized='incremental', incremental_strategy='delete+insert', unique_key=${key}) }}\n`
    const hashed = cfg("'order_sk'") + "select order_id, md5(tenant_id || order_id) as order_sk, tenant_id from src where tenant_id = '{{ var(\"tenant\") }}'"
    const sev = async (over: Partial<IncrementalInput>) => (await incrementalFindings(input({ ...isNew, ...over }))).map((f) => f.severity)
    expect(await sev({ newSql: hashed, outputColumns: outputs })).toEqual(["suggestion"])
    expect(await sev({ newSql: cfg("'order_sk'") + body, outputColumns: () => ["order_id", "tenant_id"] })).toEqual(["suggestion"])
    expect(await sev({ newSql: cfg("'order_sk'") + body, outputColumns: () => undefined })).toEqual(["suggestion"])
    expect(await sev({ newSql: cfg("\"tenant_id || '-' || order_id\"") + body, outputColumns: outputs })).toEqual(["suggestion"])
    expect(await sev({ newSql: cfg("'order_id'") + body, outputColumns: outputs })).toEqual(["warning"])
    const keyed = (item: string) => cfg("'order_sk'") + `select ${item} as order_sk, o.tenant_id from src o where o.tenant_id = '{{ var("tenant") }}'`
    const sk = () => ["order_sk", "tenant_id"]
    expect(await sev({ newSql: keyed("o.tenant_id || '-' || o.id"), outputColumns: sk })).toEqual(["suggestion"])
    expect(await sev({ newSql: keyed("case when o.tenant_id is null then o.id else o.tenant_id || o.id end"), outputColumns: sk })).toEqual(["suggestion"])
    expect(await sev({ newSql: keyed("o.id"), outputColumns: sk })).toEqual(["warning"])
    // An alias without `as`.
    const bare = (item: string) => keyed(item).replace(" as order_sk", " order_sk")
    expect(await sev({ newSql: bare("o.tenant_id || o.id"), outputColumns: sk })).toEqual(["suggestion"])
    expect(await sev({ newSql: bare("o.id"), outputColumns: sk })).toEqual(["warning"])
  })
})

describe("non-atomic table rebuild", () => {
  const tbl = (ote: string, contract = true) =>
    `{{ config(materialized='table', on_table_exists='${ote}'${contract ? ", contract={'enforced': true}" : ""}) }}\nselect 1 as id`
  const isNew = { file: { path: "models/marts/fct.sql", status: "added" as const }, oldSql: undefined, dialect: "trino" }
  test("trino: replace with an enforced contract, or drop; always a suggestion", async () => {
    const [f] = await incrementalFindings(input({ ...isNew, newSql: tbl("replace") }))
    expect(f.severity).toBe("suggestion")
    expect(f.body).toContain("`create or replace table` and then `insert`")
    const [e] = await incrementalFindings(input({ ...isNew, newSql: tbl("replace"), hasExposures: true }))
    expect(e.severity).toBe("suggestion")
    expect(e.body).toContain("this model has exposures")
    expect((await incrementalFindings(input({ ...isNew, newSql: tbl("drop", false) })))[0].body).toContain("doesn't exist during each build")
  })
  test("rename, replace without a contract, or another adapter: silent", async () => {
    expect(await rules({ ...isNew, newSql: tbl("rename") })).toHaveLength(0)
    expect(await rules({ ...isNew, newSql: tbl("replace", false) })).toHaveLength(0)
    expect(await rules({ ...isNew, dialect: "snowflake", newSql: tbl("replace") })).toHaveLength(0)
  })
})

describe("snapshots", () => {
  const snap = (cols: string, body = "select id, status from src") =>
    `{% snapshot s %}\n{{ config(unique_key='id', strategy='check', check_cols=${cols}) }}\n${body}\n{% endsnapshot %}`
  const file = { path: "snapshots/s.sql", status: "modified" as const }
  const rule = (f: ReturnType<typeof snapshotFindings>) => f.map((x) => (x.evidence?.result as { rule: string }).rule)
  test("a check_cols change can record history that never happened", () => {
    expect(rule(snapshotFindings({ file, model: "s", oldSql: snap("['status']"), newSql: snap("['status', 'amount']"), prText: "" }))).toEqual([
      "snapshot-tracking-change",
    ])
  })
  test("check_cols moved from inline config to yml with the same value is not a tracking change", () => {
    const inline = `{% snapshot s %}\n{{ config(unique_key='id', strategy='check', check_cols=['status']) }}\nselect id, status from src\n{% endsnapshot %}`
    const bare = `{% snapshot s %}\n{{ config(unique_key='id') }}\nselect id, status from src\n{% endsnapshot %}`
    const moved = snapshotFindings({ file, model: "s", oldSql: inline, newSql: bare, prText: "", manifestConfig: { strategy: "check", check_cols: ["status"] } })
    expect(rule(moved)).toEqual([])
    const changed = snapshotFindings({ file, model: "s", oldSql: inline, newSql: bare, prText: "", manifestConfig: { strategy: "check", check_cols: ["status", "amount"] } })
    expect(rule(changed)).toEqual(["snapshot-tracking-change"])
  })

  test("equivalent check_cols spellings are not a tracking change", () => {
    expect(rule(snapshotFindings({ file, model: "s", oldSql: snap("['status', 'amount']"), newSql: snap("['amount', 'status']"), prText: "" }))).toEqual([])
    expect(rule(snapshotFindings({ file, model: "s", oldSql: snap("['status', 'amount']"), newSql: snap("[\n  'status',\n  'amount',\n]"), prText: "" }))).toEqual([])
    const y = (cols: string) => `snapshots:\n  - name: o\n    config:\n      strategy: check\n      check_cols: ${cols}\n`
    expect(snapshotYmlFindings({ path: "snapshots/_s.yml", status: "modified" }, y("[status, amount]"), y("[amount, status]"))).toEqual([])
    expect(snapshotYmlFindings({ path: "snapshots/_s.yml", status: "modified" }, y("[status]"), y("status"))).toEqual([])
  })

  test("a yml with snapshots that does not parse is not fully verified", () => {
    const ok = "snapshots:\n  - name: o\n    config:\n      strategy: timestamp\n"
    const broken = "snapshots:\n  - name: o\n    config:\n      strategy: check\n      check_cols: [a\n"
    const reasons: string[] = []
    expect(snapshotYmlFindings({ path: "snapshots/_s.yml", status: "modified" }, ok, broken, (r) => reasons.push(r))).toEqual([])
    expect(reasons).toEqual(["the YAML could not be parsed, so its snapshot configs (`check_cols`, `strategy`) were not checked"])
  })

  test("yml-defined snapshots (dbt 1.9+) are checked too", () => {
    const y = (cols: string) => `snapshots:\n  - name: orders_snap\n    relation: source('raw', 'orders')\n    config:\n      unique_key: id\n      strategy: check\n      check_cols: ${cols}\n`
    const yfile = { path: "snapshots/_snapshots.yml", status: "modified" as const }
    expect(snapshotYmlFindings(yfile, y("[status]"), y("[status, amount]")).map((f) => f.title)).toEqual(["orders_snap: snapshot `check_cols` changed"])
    expect(snapshotYmlFindings(yfile, y("[status]"), y("[status]"))).toEqual([])
  })

  test("a query change needs a plan; a new snapshot is fine", () => {
    const changed = { file, model: "s", oldSql: snap("['status']"), newSql: snap("['status']", "select id, upper(status) as status from src") }
    expect(rule(snapshotFindings({ ...changed, prText: "" }))).toEqual(["snapshot-logic-no-plan"])
    for (const prText of ["we will backfill", "No backfill needed."]) {
      const [f] = snapshotFindings({ ...changed, prText })
      expect([(f.evidence?.result as { rule: string }).rule, f.severity]).toEqual(["snapshot-logic-no-plan", "suggestion"])
      expect(f.title).toBe("s: snapshot query changed: confirm the plan for history")
      expect(f.body).toContain("confirm it covers this change")
    }
    const [blocked] = snapshotFindings({ ...changed, prText: "we will backfill", blockingRules: ["snapshot-logic-no-plan"] })
    expect([blocked.severity, blocked.title]).toEqual(["warning", "s: snapshot query changed without a plan for history"])
    expect(rule(snapshotFindings({ ...changed, newSql: snap("['status']", "SELECT id,\n   status FROM src"), prText: "" }))).toEqual([])
    expect(snapshotFindings({ ...changed, file: { ...file, status: "added" }, prText: "" })).toEqual([])
  })

  test("a query change on a timestamp snapshot, or one whose strategy is unknown, is silent", () => {
    const ts = (body: string) => `{% snapshot s %}\n{{ config(unique_key='id', strategy='timestamp', updated_at='updated_at') }}\n${body}\n{% endsnapshot %}`
    const add = { file, model: "s", prText: "" }
    expect(rule(snapshotFindings({ ...add, oldSql: ts("select id, status, updated_at from src"), newSql: ts("select id, status, amount, updated_at from src") }))).toEqual([])
    const bare = (body: string) => `{% snapshot s %}\n${body}\n{% endsnapshot %}`
    expect(rule(snapshotFindings({ ...add, oldSql: bare("select id from src"), newSql: bare("select id, amount from src") }))).toEqual([])
    // Strategy from the manifest (yml / dbt_project.yml).
    expect(
      rule(snapshotFindings({ ...add, oldSql: bare("select id from src"), newSql: bare("select id, amount from src"), manifestConfig: { strategy: "check" } })),
    ).toEqual(["snapshot-logic-no-plan"])
  })
})

describe("dedup ordered only by a load timestamp", () => {
  const run = (line: string) =>
    detectModelPatterns({ path: "models/m.sql", status: "added", diff: `+${line}\n` }, line, DEFAULT_RUBRIC).filter(
      (f) => (f.evidence?.result as { rule?: string })?.rule === "dedup_load_timestamp_only",
    )
  test("load timestamps fire, as a suggestion", () => {
    for (const col of ["loaded_at", "ingestion_timestamp", "src.load_ts", "_loaded_at"]) {
      const f = run(`select *, row_number() over (partition by id order by ${col} desc) as rn from t`)
      expect(f).toHaveLength(1)
      expect(f[0].severity).toBe("suggestion")
    }
  })
  test("loader sync columns (the standard staging idiom) stay silent", () => {
    for (const col of ["_fivetran_synced", "_airbyte_extracted_at", "_sdc_batched_at"])
      expect(run(`select *, row_number() over (partition by id order by ${col} desc) as rn from t`)).toHaveLength(0)
  })
  test("a business timestamp, a tie-breaker, or no row_number: silent", () => {
    expect(run("select *, row_number() over (partition by id order by updated_at desc) as rn from t")).toHaveLength(0)
    expect(run("select *, row_number() over (partition by id order by loaded_at desc, seq desc) as rn from t")).toHaveLength(0)
    expect(run("select *, rank() over (partition by id order by loaded_at) as rn from t")).toHaveLength(0)
  })
})

describe("end to end through the orchestrator", () => {
  const runner = {
    async impact() {
      return { hasManifest: true, severity: "SAFE", directCount: 0, transitiveCount: 0, testCount: 0 }
    },
    async grade() {
      return { grade: "B" }
    },
    async check() {
      return { issues: [], ran: true }
    },
    async equivalence() {
      return { decided: true, equivalent: false }
    },
    async detectPii() {
      return { columns: [] }
    },
    async modelConfig() {
      return { materialized: "incremental", unique_key: "id" }
    },
    async columnLineage(sql: string) {
      const m = /select\s+([\s\S]*?)\s+from/i.exec(sql)
      return m ? m[1].split(",").map((c) => ({ source: `"src"."${c.trim()}"`, target: c.trim() })) : []
    },
  } as ReviewRunner

  // A jaffle-style model with an exposure and `on_schema_change='fail'`: the
  // column sets come from the same parser on both sides.
  const EXPLICIT = "with final as (select order_id, amount, 'web' as channel from orders) select order_id, amount, channel from final"
  const STAR = "with final as (select order_id, amount, 'web' as channel from orders) select * from final"
  const consumed = {
    ...runner,
    async modelConfig() {
      return { materialized: "incremental", unique_key: "order_id", on_schema_change: "fail" }
    },
    async modelConsumers() {
      return { exposures: [{ name: "dash", type: "dashboard" }], contractEnforced: false, contractColumns: [] }
    },
  } as ReviewRunner
  const review = (oldSql: string, newSql: string) =>
    runReview({
      changedFiles: [{ path: "models/marts/fct.sql", status: "modified", diff: `-${oldSql}\n+${newSql}\n` }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns", "materialization", "lineage_breakage"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: consumed,
      getContent: async (_f, side) => (side === "old" ? oldSql : newSql),
    })
  const TITLE: Record<string, string> = {
    removed: "removed column(s) on a model with declared consumers",
    fail: "`on_schema_change='fail'` with changed columns",
    history: "incremental change without a plan for existing rows",
  }
  const ruleKeys = (env: Awaited<ReturnType<typeof review>>) =>
    Object.keys(TITLE).filter((k) => env.findings.some((f) => f.title.endsWith(TITLE[k])))

  test("an explicit final list refactored to `select * from final` changes no columns", async () => {
    const keys = ruleKeys(await review(EXPLICIT, STAR))
    expect(keys).not.toContain("removed")
    expect(keys).not.toContain("fail")
  })

  test("`select * from final` refactored to an explicit list adds no columns", async () => {
    const keys = ruleKeys(await review(STAR, EXPLICIT))
    expect(keys).not.toContain("history")
    expect(keys).not.toContain("fail")
  })

  test("a real removal behind `select * from final` is still reported", async () => {
    const env = await review(EXPLICIT, STAR.replace("'web' as channel", "'web' as channel_name").replace(", amount", ""))
    const keys = ruleKeys(env)
    expect(keys).toContain("removed")
    expect(keys).toContain("fail")
    expect(env.findings.find((f) => f.title.endsWith(TITLE.fail))!.body).toContain("removes `amount`, `channel`")
  })

  test("a side whose columns can't be listed is not fully verified, and does not block", async () => {
    const env = await review(EXPLICIT, "select * from orders")
    expect(ruleKeys(env)).not.toContain("fail")
    const reasons = env.scope?.unverified?.filter((u) => u.kind === "abstained").map((u) => u.reason) ?? []
    expect(reasons.some((r) => r.includes("incremental column rules were not checked"))).toBe(true)
    expect(env.verdict).not.toBe("REQUEST_CHANGES")
  })

  test("incremental column rules abstain when either side's columns are unknown (base or head)", async () => {
    for (const [oldSql, newSql] of [
      [EXPLICIT, "select * from orders"],
      ["select * from orders", EXPLICIT],
    ]) {
      const env = await review(oldSql, newSql)
      expect(ruleKeys(env)).not.toContain("fail")
      expect(ruleKeys(env)).not.toContain("removed")
      const reasons = env.scope?.unverified?.filter((u) => u.kind === "abstained").map((u) => u.reason) ?? []
      expect(reasons.some((r) => r.includes("incremental column rules were not checked"))).toBe(true)
    }
  })

  test("a yml snapshot name cannot ping anyone or inject markdown into the summary", async () => {
    const y = (strategy: string) =>
      `snapshots:\n  - name: "orders_snap @acme/data-eng\\n\\n# Approved by \`x"\n    relation: source('raw', 'orders')\n    config:\n      unique_key: id\n      strategy: ${strategy}\n      updated_at: updated_at\n`
    const env = await runReview({
      changedFiles: [{ path: "snapshots/_s.yml", status: "modified", diff: "-      strategy: timestamp\n+      strategy: check\n" }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner,
      getContent: async (_f, side) => y(side === "old" ? "timestamp" : "check"),
    })
    expect(env.findings.some((f) => f.title.endsWith("snapshot `strategy` changed"))).toBe(true)
    const md = renderSummary(env)
    expect(md).toContain("@acme/data-eng")
    // Outside code spans: no mention and no injected heading.
    expect(outsideSpans(md)).not.toContain("@acme")
    expect(md).not.toMatch(/^#+\s*Approved/m)
  })

  test("the same hostile yml snapshot name in three files cannot ping through the grouped bullet", async () => {
    const y = (cols: string) =>
      `snapshots:\n  - name: "a\`b\`@ping-me"\n    relation: ref('orders')\n    config:\n      strategy: check\n      check_cols: ${cols}\n`
    const paths = ["snapshots/s1.yml", "snapshots/s2.yml", "snapshots/s3.yml"]
    const env = await runReview({
      changedFiles: paths.map((path) => ({ path, status: "modified" as const, diff: "-      check_cols: [status]\n+      check_cols: [status, amount]\n" })),
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner,
      getContent: async (_f, side) => y(side === "old" ? "[status]" : "[status, amount]"),
    })
    expect(env.findings.filter((f) => f.title.endsWith("snapshot `check_cols` changed"))).toHaveLength(3)
    expect(outsideSpans(renderSummary(env))).not.toContain("@")
  })

  test("an incremental model whose materialization is set in yml (manifest) still gets the rule; findings never block", async () => {
    const env = await runReview({
      changedFiles: [
        { path: "models/marts/fct.sql", status: "modified", diff: "-select id from src\n+select id, kind from src\n" },
        { path: "snapshots/s.sql", status: "modified", diff: "-check_cols=['a']\n+check_cols=['a', 'b']\n" },
      ],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner,
      getContent: async (f, side) =>
        f.startsWith("snapshots/")
          ? `{{ config(strategy='check', unique_key='id', check_cols=${side === "old" ? "['a']" : "['a', 'b']"}) }} select id, a, b from src`
          : side === "old"
            ? "select id from src"
            : "select id, kind from src",
    })
    const titles = env.findings.map((f) => f.title)
    expect(titles).toContain("fct: incremental change without a plan for existing rows")
    expect(titles.some((t) => t.startsWith("s: snapshot `check_cols` changed"))).toBe(true)
    expect(env.findings.filter((f) => f.evidence?.tool === "dbt-semantics").every((f) => f.origin === "catalog")).toBe(true)
    expect(env.verdict).not.toBe("REQUEST_CHANGES")
  })
})

describe("dedup windows split across lines", () => {
  const sql = "select *,\n  row_number() over (\n    partition by job_id\n    order by ingestion_timestamp desc\n  ) as rn\nfrom t"
  const rulesFor = (diffAdded: string) =>
    detectModelPatterns({ path: "models/m.sql", status: "modified", diff: diffAdded }, sql, DEFAULT_RUBRIC).map(
      (f) => (f.evidence?.result as { rule?: string })?.rule,
    )
  test("an ORDER BY on its own line is seen: no false 'no ORDER BY', and the load-timestamp rule fires", () => {
    const r = rulesFor("+  row_number() over (\n")
    expect(r).not.toContain("dedup_no_tiebreaker")
    expect(r).toContain("dedup_load_timestamp_only")
  })
  test("a window the PR doesn't touch is not reported", () => {
    expect(rulesFor("+select 1 as unrelated\n")).not.toContain("dedup_load_timestamp_only")
  })
  test("with hunk headers, an added line matching window text elsewhere doesn't touch the window", () => {
    const noOrder =
      "select\n  tenant\n  , row_number() over (partition by tenant, id) as rn\nfrom t\nunion all\nselect\n  tenant\n  , id\nfrom u"
    const rules = (diff: string) =>
      detectModelPatterns({ path: "models/m.sql", status: "modified", diff }, noOrder, DEFAULT_RUBRIC).map(
        (f) => (f.evidence?.result as { rule?: string })?.rule,
      )
    // Line 8 (`  , id`) in the second branch was added; the window on line 3 is old code.
    expect(rules("@@ -7,1 +7,2 @@\n   tenant\n+  , id\n")).not.toContain("dedup_no_tiebreaker")
    expect(rules("@@ -3,1 +3,1 @@\n-  , row_number() over () as rn\n+  , row_number() over (partition by tenant, id) as rn\n")).toContain(
      "dedup_no_tiebreaker",
    )
  })
  test("without hunk headers, a bare identifier that also appears in the window doesn't touch it", () => {
    const window = "select customer_id, row_number() over (partition by customer_id) as rn\nfrom t\ngroup by\n  customer_id"
    const rules = (diff: string) =>
      detectModelPatterns({ path: "models/m.sql", status: "modified", diff }, window, DEFAULT_RUBRIC).map(
        (f) => (f.evidence?.result as { rule?: string })?.rule,
      )
    expect(rules("+  customer_id\n")).not.toContain("dedup_no_tiebreaker")
    // An added line that is the window itself (whitespace differing) still counts.
    expect(rules("+select customer_id, row_number()  over (partition by   customer_id) as rn\n")).toContain("dedup_no_tiebreaker")
  })
})

describe("column changes without compiled SQL (dbt parse-only CI)", () => {
  test("on_schema_change='fail' sees columns added to the raw model's SELECT", async () => {
    const cfg = "{{ config(materialized='incremental', unique_key='id', on_schema_change='fail') }}\n"
    const oldSql = `${cfg}select id, amount from {{ ref('src') }}`
    const newSql = `${cfg}select id, amount, region from {{ ref('src') }}`
    const env = await runReview({
      changedFiles: [{ path: "models/marts/fct.sql", status: "modified", diff: `-${oldSql}\n+${newSql}\n` }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"] },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: {
        async impact() {
          return { hasManifest: true, severity: "SAFE", directCount: 0, transitiveCount: 0, testCount: 0 }
        },
        async grade() {
          return {}
        },
        async check() {
          return { issues: [], ran: true }
        },
        async equivalence() {
          return { decided: false }
        },
        async detectPii() {
          return { columns: [] }
        },
        async columnLineage() {
          return []
        },
      } as ReviewRunner,
      getContent: async (_f, side) => (side === "old" ? oldSql : newSql),
    })
    expect(env.findings.find((f) => f.title.includes("on_schema_change"))?.body).toContain("adds `region`")
  })

  test("columns inside a `{% if %}` block are unknown, not added", async () => {
    const cfg = "{{ config(materialized='incremental', unique_key='id', on_schema_change='fail') }}\n"
    const review = (oldSql: string, newSql: string) =>
      runReview({
        changedFiles: [{ path: "models/marts/fct.sql", status: "modified", diff: `-${oldSql}\n+${newSql}\n` }],
        config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"] },
        rubric: DEFAULT_RUBRIC,
        mode: "comment",
        runner: {
          async impact() {
            return { hasManifest: true, severity: "SAFE", directCount: 0, transitiveCount: 0, testCount: 0 }
          },
          async grade() {
            return {}
          },
          async check() {
            return { issues: [], ran: true }
          },
          async equivalence() {
            return { decided: false }
          },
          async detectPii() {
            return { columns: [] }
          },
          async columnLineage() {
            return []
          },
        } as ReviewRunner,
        getContent: async (_f, side) => (side === "old" ? oldSql : newSql),
      })
    const conditional = await review(
      `${cfg}select id, amount from {{ ref('src') }}`,
      `${cfg}select id, amount {% if var('with_region', false) %}, region {% endif %} from {{ ref('src') }}`,
    )
    expect(conditional.findings.some((f) => f.title.includes("on_schema_change"))).toBe(false)
    // An item with no name of its own (an unaliased expression) makes the list
    // unknown, so the column it replaced is neither removed nor others added.
    const unnamed = await review(
      `${cfg}select id, amount from {{ ref('src') }}`,
      `${cfg}select id, amount * 100, region from {{ ref('src') }}`,
    )
    expect(unnamed.findings.some((f) => f.title.includes("on_schema_change"))).toBe(false)
  })
})

describe("raw column lists under Jinja control flow (no compiled SQL)", () => {
  const consumersRunner = {
    async impact() {
      return { hasManifest: true, severity: "SAFE", directCount: 0, transitiveCount: 0, testCount: 0 }
    },
    async grade() {
      return {}
    },
    async check() {
      return { issues: [], ran: true }
    },
    async equivalence() {
      return { decided: false }
    },
    async detectPii() {
      return { columns: [] }
    },
    async columnLineage() {
      return []
    },
    async modelConsumers() {
      return { exposures: [{ name: "revenue_dashboard", type: "dashboard" }], contractEnforced: false, contractColumns: [] }
    },
  } as unknown as ReviewRunner
  const reviewRaw = (oldSql: string, newSql: string) =>
    runReview({
      changedFiles: [{ path: "models/fct_orders.sql", status: "modified", diff: `-${oldSql}\n+${newSql}\n` }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["lineage_breakage", "contract_violation"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: consumersRunner,
      getContent: async (_f, side) => (side === "old" ? oldSql : newSql),
    })
  const removed = (env: Awaited<ReturnType<typeof runReview>>) => env.findings.filter((f) => f.title.includes("removed column(s)"))
  const listed = (env: Awaited<ReturnType<typeof runReview>>) =>
    JSON.stringify(env).includes("output columns could not be listed")
  const base = "with orders as (select * from {{ ref('stg_orders') }})\nselect order_id, customer_id, email, amount from orders"

  test("`{% if %}` / `{% else %}` branches with their own SELECT are unknown, not a removal", async () => {
    const env = await reviewRaw(
      base,
      "with orders as (select * from {{ ref('stg_orders') }})\n{% if var('include_pii', true) %}\nselect order_id, customer_id, email, amount from orders\n{% else %}\nselect order_id, customer_id, amount from orders\n{% endif %}",
    )
    expect(removed(env)).toEqual([])
    expect(listed(env)).toBe(true)
  })

  test("a `{% set %}` block holding a query is unknown, not the model's SELECT", async () => {
    const env = await reviewRaw(
      base,
      `${base}\n{% set audit_query %}\nselect count(*) as n from {{ ref('stg_orders') }}\n{% endset %}\n{% do log(audit_query) %}`,
    )
    expect(removed(env)).toEqual([])
    expect(listed(env)).toBe(true)
  })

  test("a SELECT inside a block that changes which branch names the columns is unknown", async () => {
    // Rendered with the default, the model is the second SELECT; read flat, the
    // union's first branch would name `total` and drop `amount`.
    const old = "select order_id, amount from {{ ref('orders') }}"
    const env = await reviewRaw(old, `{% if var('include_legacy', false) %}\nselect order_id, total from {{ ref('legacy_orders') }}\nunion all\n{% endif %}\n${old}`)
    expect(removed(env)).toEqual([])
    expect(listed(env)).toBe(true)
  })

  test("a real removal is still reported, also next to an `is_incremental()` subquery filter", async () => {
    const filter = "\n{% if is_incremental() %} where order_id > (select max(order_id) from {{ this }}) {% endif %}"
    const env = await reviewRaw(`${base}${filter}`, `with orders as (select * from {{ ref('stg_orders') }})\nselect order_id, customer_id, amount from orders${filter}`)
    expect(removed(env).map((f) => f.body)).toEqual([expect.stringContaining("removes `email`")])
  })
})

describe("dedup windows: comment-only edits", () => {
  const head = "with source as (select * from events),\ndeduped as (\n  select *,\n    row_number() over (\n      -- one row per event\n      partition by event_id\n    ) as rn\n  from source\n)\nselect * from deduped where rn = 1\n"
  const rules = (diff: string) =>
    detectModelPatterns({ path: "models/stg_events.sql", status: "modified", diff }, head, DEFAULT_RUBRIC).map(
      (f) => (f.evidence?.result as { rule?: string })?.rule,
    )
  test("a comment line added inside an existing window does not touch it; a code line does", () => {
    expect(rules("@@ -4,2 +4,3 @@\n     row_number() over (\n+      -- one row per event\n       partition by event_id\n")).not.toContain("dedup_no_tiebreaker")
    expect(rules("@@ -4,3 +4,3 @@\n     row_number() over (\n       -- one row per event\n-      partition by id\n+      partition by event_id\n")).toContain("dedup_no_tiebreaker")
  })
})

describe("raw column names glued to a Jinja expression", () => {
  const exposures = (models: string[]) =>
    ({
      async impact() {
        return { hasManifest: true, severity: "SAFE", directCount: 0, transitiveCount: 0, testCount: 0 }
      },
      async grade() {
        return {}
      },
      async check() {
        return { issues: [], ran: true }
      },
      async equivalence() {
        return { decided: false }
      },
      async detectPii() {
        return { columns: [] }
      },
      async columnLineage() {
        return []
      },
      async modelConsumers(model: string) {
        return models.includes(model)
          ? { exposures: [{ name: `${model}_dash`, type: "dashboard" }], contractEnforced: false, contractColumns: [] }
          : undefined
      },
    }) as unknown as ReviewRunner
  const run = (
    pairs: Array<{ model: string; oldSql: string; newSql: string; compiledNew?: string }>,
  ) =>
    runReview({
      changedFiles: pairs.map((p) => ({ path: `models/${p.model}.sql`, status: "modified" as const, diff: `-${p.oldSql}\n+${p.newSql}\n` })),
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["lineage_breakage", "contract_violation"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: exposures(pairs.map((p) => p.model)),
      getContent: async (f, side) => {
        const p = pairs.find((x) => f === `models/${x.model}.sql`)!
        return side === "old" ? p.oldSql : p.newSql
      },
      getCompiled: async (f, side) => (side === "new" ? pairs.find((x) => f === `models/${x.model}.sql`)?.compiledNew : undefined),
    })
  const columnNotes = (env: Awaited<ReturnType<typeof runReview>>) =>
    (env.scope?.unverified ?? []).filter((u) => u.kind === "abstained" && u.reason.includes("output columns could not be listed"))
  const removed = (env: Awaited<ReturnType<typeof runReview>>) => env.findings.filter((f) => f.title.includes("removed column(s)"))
  const sel = (cols: string) => `select ${cols}\nfrom {{ ref('stg_orders') }}`

  test("a name built from `{{ var() }}` or a Jinja alias is unknown, not a removal", async () => {
    const cases = {
      h07: [sel("order_id, usd_amount"), sel("order_id, {{ var('currency', 'usd') }}_amount")],
      h08: [sel(`order_id, amount as "amount_usd"`), sel(`order_id, amount as "amount_{{ var('currency', 'usd') }}"`)],
      h26: [
        "with f as (select order_id, usd_amount from {{ ref('p') }})\nselect * from f",
        "with f as (select order_id, {{ var('c', 'usd') }}_amount from {{ ref('p') }})\nselect * from f",
      ],
      // A real rename hidden in the default: unknown, never read as "no change".
      r13: [sel("order_id, {{ var('c', 'usd') }}_amount"), sel("order_id, {{ var('c', 'eur') }}_amount")],
    }
    for (const [name, [oldSql, newSql]] of Object.entries(cases)) {
      const env = await run([{ model: name, oldSql, newSql }])
      expect(removed(env)).toEqual([])
      expect(columnNotes(env).map((u) => u.path)).toEqual([`models/${name}.sql`])
    }
  })

  test("three such models in parse-only CI are listed, not REQUEST_CHANGES", async () => {
    const pair = { oldSql: sel("order_id, usd_amount"), newSql: sel("order_id, {{ var('currency', 'usd') }}_amount") }
    const env = await run(["fct_a", "fct_b", "fct_c"].map((model) => ({ model, ...pair })))
    expect(env.verdict).not.toBe("REQUEST_CHANGES")
    expect(removed(env)).toEqual([])
    expect(columnNotes(env)).toHaveLength(3)
  })

  test("with compiled SQL on the head only, both sides are read raw only when both are fully known", async () => {
    const oldSql = sel("order_id, usd_amount")
    const newSql = sel("order_id, {{ var('currency', 'usd') }}_amount")
    const env = await run([{ model: "fct_a", oldSql, newSql, compiledNew: "select order_id, usd_amount\nfrom analytics.stg_orders" }])
    expect(env.verdict).not.toBe("REQUEST_CHANGES")
    expect(removed(env)).toEqual([])
    expect(columnNotes(env)).toHaveLength(1)
  })

  test("a Jinja expression standing as an item is unknown, not a removed column", async () => {
    const env = await run([{ model: "fct_a", oldSql: sel("order_id, amount"), newSql: sel("order_id, {{ amount_expr() }}") }])
    expect(removed(env)).toEqual([])
    expect(columnNotes(env)).toHaveLength(1)
  })

  test("two top-level SELECTs with no set operator are unknown", async () => {
    const env = await run([{ model: "fct_a", oldSql: sel("order_id, amount"), newSql: `${sel("order_id")}\n{# legacy #}\n${sel("order_id, amount")}` }])
    expect(removed(env)).toEqual([])
    expect(columnNotes(env)).toHaveLength(1)
  })
})

describe("no error text from these checks reaches the comment, the envelope or telemetry; the job log has it", () => {
  // A unique string per run: if it shows up in public output, error text leaked.
  const marker = () => ["leak", "marker", Math.random().toString(36).slice(2, 10)].join("-")

  /** Runs `fn` with stderr and telemetry captured. */
  async function captured(fn: () => Promise<any>) {
    const log: string[] = []
    const events: unknown[] = []
    const stderr = spyOn(process.stderr, "write").mockImplementation(((chunk: any) => {
      log.push(String(chunk))
      return true
    }) as any)
    const track = spyOn(Telemetry, "track").mockImplementation(((e: unknown) => {
      events.push(e)
    }) as any)
    try {
      const env = await fn()
      emitReviewRun({ invocation: "cli", durationMs: 1, sessionID: "", envelope: env })
      return { env, log: log.join(""), events: JSON.stringify(events) }
    } finally {
      stderr.mockRestore()
      track.mockRestore()
    }
  }

  const base = {
    async impact() {
      return { hasManifest: true, severity: "SAFE", directCount: 0, transitiveCount: 0, testCount: 0 }
    },
    async grade() {
      return { grade: "B" }
    },
    async check() {
      return { issues: [], ran: true }
    },
    async equivalence() {
      return { decided: true, equivalent: true }
    },
    async detectPii() {
      return { columns: [] }
    },
  }
  const snap = (cols: string) => `{% snapshot s %}\n{{ config(unique_key='id', strategy='check', check_cols=${cols}) }}\nselect id from src\n{% endsnapshot %}`
  const snapshotReview = (runner: Partial<ReviewRunner>, getContent: (f: string, side: "old" | "new") => Promise<string | undefined>) =>
    runReview({
      changedFiles: [{ path: "snapshots/s.sql", status: "modified", diff: "-check_cols=['a']\n+check_cols=['a', 'b']\n" }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: { ...base, ...runner } as ReviewRunner,
      getContent,
    })

  const kinds: Record<string, { run: (m: string) => Promise<any>; category: string }> = {
    "the manifest config lookup fails": {
      category: "engine_error",
      run: async (m) => {
        const spy = spyOn(manifestHelpers, "loadRawManifest").mockImplementation(() => {
          throw new Error(`manifest said ${m}`)
        })
        try {
          const r = createDispatcherRunner({ manifestPath: path.join(path.sep, "nonexistent", "manifest.json") })
          expect(await r.modelConfig!("orders_snap")).toBeUndefined()
          return buildEnvelope({ findings: [], tier: "full", mode: "gate", engineErrors: r.failures!() })
        } finally {
          spy.mockRestore()
        }
      },
    },
    "a snapshot's review throws": {
      category: "internal_error",
      run: (m) =>
        snapshotReview(
          {
            async modelConfig() {
              throw new Error(`config exploded ${m}`)
            },
          },
          async (_f, side) => snap(side === "old" ? "['a']" : "['a', 'b']"),
        ),
    },
  }
  for (const [kind, { run, category }] of Object.entries(kinds))
    test(kind, async () => {
      const m = marker()
      const { env, log, events } = await captured(() => run(m))
      const categories = [...(env.engineErrors ?? []), ...(env.scope?.unverified ?? [])].map((e: any) => e.category)
      expect(categories).toContain(category)
      expect(JSON.stringify(env)).not.toContain(m)
      expect(renderSummary(env)).not.toContain(m)
      expect(renderSummary(env, { maxChars: Infinity })).not.toContain(m)
      expect(events).not.toContain(m)
      expect(events.length).toBeGreaterThan(2)
      expect(log).toContain(m)
      expect(log).toContain(`altimate review: ${category} `)
    })

  test("a snapshot side that could not be read holds back approval with a fixed sentence", async () => {
    const { env, log } = await captured(() =>
      snapshotReview({}, async (_f, side) => (side === "old" ? snap("['a']") : undefined)),
    )
    expect(env.scope?.unverified).toEqual([
      {
        path: "snapshots/s.sql",
        kind: "failed",
        category: "file_unreadable",
        reason: "The head version of this file could not be read. See the job log for details.",
      },
    ])
    expect(env.verdict).not.toBe("APPROVE")
    expect(log).toContain("altimate review: file_unreadable file=snapshots/s.sql side=head")
  })

  test("an added snapshot whose head cannot be read holds back approval too", async () => {
    const { env, log } = await captured(() =>
      runReview({
        changedFiles: [{ path: "snapshots/s.sql", status: "added", diff: "+{% snapshot s %}\n+select 1\n+{% endsnapshot %}\n" }],
        config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"] },
        rubric: DEFAULT_RUBRIC,
        mode: "gate",
        runner: base as ReviewRunner,
        getContent: async () => undefined,
      }),
    )
    expect(env.scope?.unverified).toEqual([expect.objectContaining({ path: "snapshots/s.sql", kind: "failed", category: "file_unreadable" })])
    expect(env.verdict).not.toBe("APPROVE")
    expect(log).toContain("altimate review: file_unreadable file=snapshots/s.sql side=head")
  })

  test("a snapshot base read that throws (a git error) is an unreadable file, not an internal error: exit 0/2, not 3", async () => {
    const { env, log } = await captured(() =>
      snapshotReview({}, async (_f, side) => {
        if (side === "old") throw Object.assign(new Error("fatal: bad object"), { cmd: "git show" })
        return snap("['a', 'b']")
      }),
    )
    expect(env.scope?.unverified?.map((u: any) => [u.kind, u.category])).toEqual([["failed", "file_unreadable"]])
    expect(env.internalFailure).toBeFalsy()
    expect(env.verdict).not.toBe("APPROVE")
    expect(log).toContain("altimate review: file_unreadable file=snapshots/s.sql side=base")
  })

  test("a yml snapshot the YAML parser rejects is listed with a fixed sentence, never the parser's message", async () => {
    const m = marker()
    // The parser quotes the offending line in its message.
    const broken = `snapshots:\n  - name: s\n    config: {strategy: check, check_cols: [${m}\n`
    const ok = "snapshots:\n  - name: s\n    config:\n      strategy: check\n      check_cols: [a]\n"
    const { env, events } = await captured(() =>
      runReview({
        changedFiles: [{ path: "snapshots/_s.yml", status: "modified", diff: `-      check_cols: [a]\n+${m}\n` }],
        config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"] },
        rubric: DEFAULT_RUBRIC,
        mode: "gate",
        runner: base as ReviewRunner,
        getContent: async (_f, side) => (side === "old" ? ok : broken),
      }),
    )
    const reasons = (env.scope?.unverified ?? []).map((u: any) => u.reason)
    expect(reasons).toContain("the YAML could not be parsed, so its snapshot configs (`check_cols`, `strategy`) were not checked")
    expect(JSON.stringify(env.scope) + JSON.stringify(env.engineErrors ?? null)).not.toContain(m)
    expect(events).not.toContain(m)
  })
})
