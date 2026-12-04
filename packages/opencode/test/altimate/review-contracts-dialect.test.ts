import { afterEach, describe, test, expect, spyOn } from "bun:test"
import { promises as fs } from "node:fs"
import path from "node:path"
import { tmpdir } from "../fixture/fixture"
import { execFile, execFileSync } from "node:child_process"
import { promisify } from "node:util"
import { evaluateCatalog, finalOutputs } from "../../src/altimate/review/rule-catalog"
import {
  markPreExisting,
  isCatalogPortability,
  removedColumnAnchor,
  runReview,
  ymlModelColumns,
  type ReviewRunner,
} from "../../src/altimate/review/orchestrate"
import { inlineComments } from "../../src/altimate/review/format"
import { buildEnvelope, verdictEligible } from "../../src/altimate/review/verdict"
import { DEFAULT_REVIEW_CONFIG } from "../../src/altimate/review/config"
import { DEFAULT_RUBRIC } from "../../src/altimate/review/rubric"
import {
  extractColumnLists,
  listMirrorsModel,
  loadConsumerLists,
  findColumnLists,
  droppedLists,
  listLabel,
  identifierNamesModel,
  mentionsModel,
  type ConsumerColumnList,
  type ConsumerListLoad,
} from "../../src/altimate/review/consumer-lists"
import { coverageNotes, renderSummary } from "../../src/altimate/review/format"
import { detectUnitTestFixtures } from "../../src/altimate/review/unit-tests"
import { capabilityFor } from "../../src/altimate/review/adapter-capabilities"
import { createDispatcherRunner } from "../../src/altimate/review/runner"
import { detectDialect, reviewPullRequest } from "../../src/altimate/review/run"
import { Dispatcher } from "../../src/altimate/native"
import * as git from "../../src/altimate/review/git"
import * as manifestHelpers from "../../src/altimate/native/dbt/helpers"
import { emitReviewRun } from "../../src/altimate/review/telemetry"
import { Telemetry } from "../../src/altimate/telemetry"

/**
 * Checks that work on any dbt project from the manifest and the diff:
 * engine-aware integer division, columns removed under exposures or an
 * enforced contract, contract-vs-SELECT, unit-test fixtures that can't test
 * anything, and opt-in consumer column lists outside dbt.
 */

const exec = promisify(execFile)

describe("integer division follows the adapter", () => {
  const file = { path: "models/marts/m.sql", status: "modified" as const }
  const run = (line: string, ctx?: { dialect: string; dialectKnown: boolean }) =>
    evaluateCatalog(file, line, [line], [], DEFAULT_RUBRIC, ctx).filter((f) => f.title.includes("integer division"))

  test("truncating engines get the correctness finding", () => {
    for (const dialect of ["trino", "postgres", "redshift", "tsql"]) {
      expect(capabilityFor(dialect)?.integerDivisionTruncates).toBe(true)
      const [f] = run("select count(*) / count(distinct user_id) as r", { dialect, dialectKnown: true })
      expect(f.body).toContain("returns 3, not 3.5")
      expect(isCatalogPortability(f)).toBe(false)
    }
  })

  test("non-truncating engines get a portability finding (dropped for single-engine projects)", () => {
    for (const dialect of ["snowflake", "bigquery", "databricks", "duckdb"]) {
      const [f] = run("select 7 / 2 as r", { dialect, dialectKnown: true })
      expect(f.body).toContain(`returns a decimal on ${dialect}`)
      expect(isCatalogPortability(f)).toBe(true)
    }
  })

  test("unknown engine keeps the generic finding", () => {
    expect(run("select 7 / 2 as r", { dialect: "snowflake", dialectKnown: false })[0].body).toContain("returns 3")
    expect(run("select 7 / 2 as r")[0].body).toContain("returns 3")
  })

  test("an integer cast on either side of a count ratio still truncates; a numeric cast does not", () => {
    for (const line of [
      "select count(*) / count(x)::bigint as r",
      "select count(*) / count(x) :: integer as r",
      "select count(*)::int / count(x) as r",
    ])
      expect({ line, n: run(line).length }).toEqual({ line, n: 1 })
    for (const line of ["select count(*) / count(x)::numeric as r", "select count(*) / count(x)::decimal(10, 2) as r"])
      expect({ line, n: run(line).length }).toEqual({ line, n: 0 })
  })

  test("shapes: count ratio and underscore literals match; casts and decimals don't", () => {
    expect(run("select 1_000 / 3 as r")).toHaveLength(1)
    expect(run("select count(*) / nullif(count(x), 0) as r")).toHaveLength(1)
    expect(run("select count(*) * 1.0 / count(x) as r")).toHaveLength(0)
    // Already numeric: a decimal multiplier before the ratio, or a cast on the divisor.
    expect(run("select 100.0 * count(*) / nullif(count(x), 0) as pct")).toHaveLength(0)
    expect(run("select 1.0 * count(*) / count(x) as r")).toHaveLength(0)
    expect(run("select count(*) / count(x)::float as r")).toHaveLength(0)
    expect(run("select count(*) / nullif(count(x), 0)::numeric as r")).toHaveLength(0)
    expect(run("select 100 * count(*) / count(x) as pct")).toHaveLength(1)
    expect(run("select cast(count(*) as double) / count(x) as r")).toHaveLength(0)
    expect(run("select 7.0 / 2 as r")).toHaveLength(0)
    expect(run("select col1 / 2 as r")).toHaveLength(0)
    expect(run("where dt >= '2024/01/15'")).toHaveLength(0)
    expect(run("select 'a 1/2 b' as label, 3 / 4 as r")).toHaveLength(1)
  })

  test("end to end: a Snowflake project drops it, a multi-adapter package keeps it", async () => {
    const base = {
      changedFiles: [{ path: "models/m.sql", status: "added" as const, diff: "+select 7 / 2 as r\n" }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"], dialect: "snowflake" },
      rubric: DEFAULT_RUBRIC,
      mode: "comment" as const,
      runner: fakeRunner(),
      getContent: async () => "select 7 / 2 as r",
      dialectKnown: true,
    }
    const has = (fs: { title: string }[]) => fs.some((f) => f.title.includes("integer division"))
    expect(has((await runReview({ ...base, suppressPortability: true })).findings)).toBe(false)
    expect(has((await runReview({ ...base, suppressPortability: false })).findings)).toBe(true)
    const trino = { ...base, config: { ...base.config, dialect: "trino" } }
    expect(has((await runReview({ ...trino, suppressPortability: true })).findings)).toBe(true)
  })
})

/** Output columns are read from a simple `select a, b from …`. */
function fakeRunner(consumers?: Awaited<ReturnType<NonNullable<ReviewRunner["modelConsumers"]>>>): ReviewRunner {
  return {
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
    async columnLineage(sql: string) {
      const m = /select\s+([\s\S]*?)\s+from/i.exec(sql)
      if (!m) return []
      return m[1].split(",").map((c) => ({ source: `"src"."${c.trim()}"`, target: c.trim().split(/\s+as\s+/i).pop()! }))
    },
    async modelConsumers() {
      return consumers
    },
  } as ReviewRunner
}

const OLD = "select id, email, amount from src"
const NEW = "select id, amount, region from src"
const changed = [{ path: "models/marts/fct.sql", status: "modified" as const, diff: "-select id, email, amount from src\n+select id, amount, region from src\n" }]

function review(consumers: Parameters<typeof fakeRunner>[0], extra: Partial<Parameters<typeof runReview>[0]> = {}) {
  return runReview({
    changedFiles: changed,
    config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["lineage_breakage", "contract_violation"] },
    rubric: DEFAULT_RUBRIC,
    mode: "comment",
    runner: fakeRunner(consumers),
    getContent: async (_f, side) => (side === "old" ? OLD : NEW),
    getCompiled: async (_f, side) => (side === "old" ? OLD : NEW),
    ...extra,
  })
}

describe("consumers outside the DAG", () => {
  test("a removed column on a model with exposures names them", async () => {
    const env = await review({ exposures: [{ name: "revenue_dashboard", type: "dashboard" }], contractEnforced: false, contractColumns: [] })
    const f = env.findings.find((x) => x.title.includes("declared consumers"))
    expect(f?.body).toContain("`email`")
    expect(f?.body).toContain("`revenue_dashboard` (dashboard)")
    expect(f?.origin).toBe("engine")
  })

  test("a removed column on a contracted model is flagged; a model with neither is not", async () => {
    const contracted = await review({ exposures: [], contractEnforced: true, contractColumns: ["id", "amount", "region"] })
    expect(contracted.findings.find((x) => x.title.includes("declared consumers"))?.body).toContain("enforced contract")
    const plain = await review({ exposures: [], contractEnforced: false, contractColumns: [] })
    expect(plain.findings.some((x) => x.title.includes("declared consumers"))).toBe(false)
  })

  test("nothing declared: a final-layer model still gets a suggestion, an intermediate model does not", async () => {
    const none = { exposures: [], contractEnforced: false, contractColumns: [] }
    const mart = (await review(none)).findings.find((x) => x.title.includes("final-layer"))
    expect(mart?.severity).toBe("suggestion")
    expect(mart?.body).toContain("`email`")
    const inter = await review(none, {
      changedFiles: [{ ...changed[0], path: "models/intermediate/int_x.sql" }],
    })
    expect(inter.findings.some((x) => x.title.includes("final-layer"))).toBe(false)
    const nested = await review(none, {
      changedFiles: [{ ...changed[0], path: "models/extracts/tableau/intermediate/int_roster.sql" }],
    })
    expect(nested.findings.some((x) => x.title.includes("final-layer"))).toBe(false)
  })

  test("final-layer `select * from final`: a renamed alias in the CTE is a removed column", async () => {
    const none = { exposures: [], contractEnforced: false, contractColumns: [] }
    const model = (alias: string) =>
      `with payments as (\n  select customer_id, amount from src\n),\nfinal as (\n  select customer_id, ${alias}\n  from payments\n)\nselect * from final`
    const before = model("sum(amount) as customer_lifetime_value")
    // Lineage that only traces plain columns, as the engine does without a schema.
    const runner = { ...fakeRunner(none), columnLineage: async () => [{ source: '"src"."customer_id"', target: "customer_id" }] } as ReviewRunner
    const run = (after: string) =>
      review(none, { runner, getContent: async (_f, side) => (side === "old" ? before : after), getCompiled: async (_f, side) => (side === "old" ? before : after) })
    const renamed = (await run(model("sum(amount) as lifetime_value"))).findings.find((x) => x.rule === "dbt.manifest:removed-final-layer-columns")
    expect(renamed?.body).toContain("`customer_lifetime_value`")
    const kept = await run(model("coalesce(sum(amount), 0) as customer_lifetime_value"))
    expect(kept.findings.some((x) => x.rule === "dbt.manifest:removed-final-layer-columns")).toBe(false)
  })

  const optIn = { config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["lineage_breakage", "contract_violation"], checkContractColumns: true } }

  test("opt-in: a new column missing from the enforced contract is reported, and never blocks", async () => {
    const env = await review({ exposures: [], contractEnforced: true, contractColumns: ["id", "email", "amount"] }, optIn)
    const f = env.findings.find((x) => x.title.includes("missing from the enforced contract"))
    expect(f?.body).toContain("`region`")
    expect(f?.origin).toBe("catalog")
    // Only an added column (nothing removed), so the contract finding is the only one.
    const added = "select id, email, amount, region from src"
    const only = await review({ exposures: [], contractEnforced: true, contractColumns: ["id", "email", "amount"] }, {
      ...optIn,
      mode: "gate",
      getContent: async (_f, side) => (side === "old" ? OLD : added),
      getCompiled: async (_f, side) => (side === "old" ? OLD : added),
    })
    expect(only.findings.map((x) => x.title)).toEqual(["fct: new column(s) missing from the enforced contract"])
    expect(only.idealVerdict).not.toBe("REQUEST_CHANGES")
    expect(only.verdict).not.toBe("REQUEST_CHANGES")
  })

  test("off by default (dbt build enforces it), and skipped when the PR declares the column in a changed yml", async () => {
    const consumers = { exposures: [], contractEnforced: true, contractColumns: ["id", "email", "amount"] }
    const def = await review(consumers)
    expect(def.findings.some((x) => x.title.includes("missing from the enforced contract"))).toBe(false)
    const yml = await review(consumers, {
      ...optIn,
      changedFiles: [...changed, { path: "models/marts/_fct.yml", status: "modified", diff: "+      - name: region\n" }],
      getContent: async (f, side) => (f.endsWith(".yml") ? "models:\n  - name: fct\n    columns:\n      - name: region\n" : side === "old" ? OLD : NEW),
    })
    expect(yml.findings.some((x) => x.title.includes("missing from the enforced contract"))).toBe(false)
  })

  test("a changed schema file that cannot be read: the contract check abstains, never reads it as empty", async () => {
    const consumers = { exposures: [], contractEnforced: true, contractColumns: ["id", "email", "amount"] }
    const env = await review(consumers, {
      ...optIn,
      changedFiles: [...changed, { path: "models/marts/_fct.yml", status: "modified", diff: "+      - name: region\n" }],
      getContent: async (f, side) => (f.endsWith(".yml") ? undefined : side === "old" ? OLD : NEW),
    })
    expect(env.findings.some((x) => x.title.includes("missing from the enforced contract"))).toBe(false)
    expect(env.scope?.unverified).toContainEqual({
      path: "models/marts/fct.sql",
      reason: "a schema file this PR changes could not be read, so the new columns were not checked against the enforced contract",
      kind: "abstained",
    })
  })

  test("a column another model declares in a changed yml does not count for this model", async () => {
    const consumers = { exposures: [], contractEnforced: true, contractColumns: ["id", "email", "amount"] }
    const other = await review(consumers, {
      ...optIn,
      changedFiles: [...changed, { path: "models/marts/_other.yml", status: "modified", diff: "+      - name: region\n" }],
      getContent: async (f, side) =>
        f.endsWith(".yml") ? "models:\n  - name: dim_region\n    columns:\n      - name: region\n" : side === "old" ? OLD : NEW,
    })
    expect(other.findings.find((x) => x.title.includes("missing from the enforced contract"))?.body).toContain("`region`")
  })

  test("a version's include/exclude applies to the model's columns, and `defined_in` names the version's file", () => {
    const yml =
      "models:\n  - name: fct\n    columns:\n      - name: id\n      - name: region\n    versions:\n" +
      "      - v: 2\n        columns:\n          - include: all\n            exclude: [region]\n          - name: tier\n" +
      "      - v: 3\n        defined_in: fct_current\n"
    expect([...ymlModelColumns([yml], "fct_v2")].sort()).toEqual(["id", "tier"])
    expect([...ymlModelColumns([yml], "fct_current")].sort()).toEqual(["id", "region"])
    const only = "models:\n  - name: fct\n    columns:\n      - name: id\n      - name: region\n    versions:\n      - v: 2\n        columns:\n          - include: [id]\n"
    expect([...ymlModelColumns([only], "fct_v2")]).toEqual(["id"])
  })

  test("with the manifest's name and version, another version's `defined_in` never selects it", () => {
    // v2 lives in `fct_v3.sql` (declares `region`); v3 lives in `fct_current.sql` (does not).
    const yml =
      "models:\n  - name: fct\n    columns:\n      - name: id\n    versions:\n" +
      "      - v: 2\n        defined_in: fct_v3\n        columns:\n          - include: all\n          - name: region\n" +
      "      - v: 3\n        defined_in: fct_current\n"
    expect([...ymlModelColumns([yml], "fct_current", { name: "fct", version: 3 })].sort()).toEqual(["id"])
    expect([...ymlModelColumns([yml], "fct_v3", { name: "fct", version: 2 })].sort()).toEqual(["id", "region"])
    // Another model's entry never counts.
    expect([...ymlModelColumns([yml], "fct_current", { name: "dim", version: 3 })]).toEqual([])
  })

  test("the contract check matches a changed yml by the manifest node's name and version, not the file name", async () => {
    const consumers = { exposures: [], contractEnforced: true, contractColumns: ["id", "email", "amount"], name: "fct", version: "3" }
    const added = "select id, email, amount, region from src"
    const env = await review(consumers, {
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["lineage_breakage", "contract_violation"], checkContractColumns: true },
      changedFiles: [
        { path: "models/marts/fct_current.sql", status: "modified", diff: "-x\n+y\n" },
        { path: "models/marts/_fct.yml", status: "modified", diff: "+          - name: region\n" },
      ],
      getContent: async (f, side) =>
        f.endsWith(".yml")
          ? "models:\n  - name: fct\n    versions:\n      - v: 3\n        defined_in: fct_current\n        columns:\n          - include: all\n          - name: region\n"
          : side === "old"
            ? OLD
            : added,
      getCompiled: async (_f, side) => (side === "old" ? OLD : added),
    })
    expect(env.findings.some((x) => x.title.includes("missing from the enforced contract"))).toBe(false)
  })

  test("ymlModelColumns reads the model's own entry, including versions", () => {
    const yml =
      "models:\n  - name: fct\n    columns:\n      - name: id\n    versions:\n      - v: 2\n        columns:\n          - name: region\n" +
      "  - name: other\n    columns:\n      - name: email\n"
    expect([...ymlModelColumns([yml], "fct")].sort()).toEqual(["id", "region"])
    expect([...ymlModelColumns([yml], "fct_v2")].sort()).toEqual(["id", "region"])
    expect(ymlModelColumns([yml, "not: [valid"], "missing").size).toBe(0)
  })

  // Output names come from the projection: the engine's lineage leaves out
  // outputs with no source column and columns of tables it has no schema for.
  const exposed = { exposures: [{ name: "revenue_dashboard", type: "dashboard" }], contractEnforced: false, contractColumns: [] }
  const reviewSql = (o: string, n: string, consumers: Parameters<typeof fakeRunner>[0] = exposed) =>
    review(consumers, {
      changedFiles: [{ path: "models/marts/fct.sql", status: "modified", diff: `-${o}\n+${n}\n` }],
      getContent: async (_f, side) => (side === "old" ? o : n),
      getCompiled: async (_f, side) => (side === "old" ? o : n),
      // The engine's behaviour: no edge for an output without a source column.
      runner: { ...fakeRunner(consumers), columnLineage: async () => [] },
    })
  const removes = (env: Awaited<ReturnType<typeof review>>) => env.findings.filter((x) => x.title.includes("declared consumers"))

  test("columns still selected are not reported removed: count(*), literals, a column from a newly joined table", async () => {
    expect(removes(await reviewSql(
      "select o.customer_id, count(o.order_id) as order_count from orders o group by 1",
      "select o.customer_id, count(*) as order_count from orders o group by 1",
    ))).toEqual([])
    expect(removes(await reviewSql(
      "select o.order_id, o.status from orders o",
      "select o.order_id, 'completed' as status, current_timestamp as loaded_at from orders o",
      { exposures: [], contractEnforced: true, contractColumns: ["order_id", "status"] },
    ))).toEqual([])
    expect(removes(await reviewSql(
      "select o.order_id, o.status from stg_orders o",
      "select o.order_id, s.status from stg_orders o left join order_status_map s on o.status_code = s.code",
    ))).toEqual([])
    // A real removal is still reported.
    expect(removes(await reviewSql("select o.order_id, o.amount from orders o", "select o.order_id from orders o"))).toHaveLength(1)
  })

  // The dbt shape: CTEs, then `select * from final`.
  const jaffle = (finalCols: string) => `with customers as (
    select * from "db"."main"."stg_customers"
),
orders as (
    select * from "db"."main"."stg_orders"
),
customer_orders as (
    select customer_id, min(order_date) as first_order, count(order_id) as number_of_orders
    from orders group by customer_id
),
final as (
    select
        ${finalCols}
    from customers
    left join customer_orders on customers.customer_id = customer_orders.customer_id
)
select * from final`
  const jaffleCols = "customers.customer_id, customers.first_name, customer_orders.first_order, customer_orders.number_of_orders"

  test("`select * from final` over named CTE columns is a complete list: a removed column is reported", async () => {
    const env = await reviewSql(jaffle(jaffleCols), jaffle("customers.customer_id, customers.first_name, customer_orders.first_order"))
    expect(removes(env)[0]?.body).toContain("removes `number_of_orders`")
    expect(env.scope?.unverified ?? []).toEqual([])
  })

  test("`* exclude (…)` over a CTE applies the exclusion: a column dropped upstream is reported", async () => {
    const env = await reviewSql(
      "with f as (select order_id, amount, secret, status from orders) select * exclude (secret) from f",
      "with f as (select order_id, amount, secret from orders) select * exclude (secret) from f",
    )
    expect(removes(env)[0]?.body).toContain("removes `status`")
    expect(removes(env)[0]?.body).not.toContain("secret")
    // `rename` gives the new name; `replace` keeps the slot and the name.
    const renamed = await reviewSql(
      "with f as (select order_id, amount from orders) select * rename (amount as total) from f",
      "with f as (select order_id, amount from orders) select * replace (amount * 100 as amount) from f",
    )
    expect(removes(renamed)[0]?.body).toContain("removes `total`")
  })

  test("a new contract column on a `select * from final` model is reported when the check is on", async () => {
    const consumers = { exposures: [], contractEnforced: true, contractColumns: ["customer_id", "first_name", "first_order", "number_of_orders"] }
    const o = jaffle(jaffleCols)
    const n = jaffle(`${jaffleCols}, customers.email`)
    const env = await review(consumers, {
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["lineage_breakage", "contract_violation"], checkContractColumns: true },
      changedFiles: [{ path: "models/marts/fct.sql", status: "modified", diff: `-x\n+y\n` }],
      getContent: async (_f, side) => (side === "old" ? o : n),
      getCompiled: async (_f, side) => (side === "old" ? o : n),
    })
    expect(env.findings.find((x) => x.title.includes("missing from the enforced contract"))?.body).toContain("`email`")
  })

  test("a source the parser cannot name does not matter when the projection names its columns", async () => {
    const env = await reviewSql(
      "select o.order_id, m.label from orders o join (values (1, 'a')) m(id, label) on o.k = m.id",
      "select o.order_id from orders o join (values (1, 'a')) m(id, label) on o.k = m.id",
    )
    expect(removes(env)[0]?.body).toContain("removes `label`")
    // A `*` over it cannot be listed.
    const star = await reviewSql(
      "select o.order_id, m.* from orders o join (values (1, 'a')) m(id, label) on o.k = m.id",
      "select o.order_id from orders o join (values (1, 'a')) m(id, label) on o.k = m.id",
    )
    expect(removes(star)).toEqual([])
    expect(star.scope?.unverified).toContainEqual(expect.objectContaining({ kind: "abstained" }))
  })

  test("FROM items whose columns the parser does not follow are abstained on, at the root or through a CTE", async () => {
    const piv = (vals: string) =>
      `with f as (select id, status, amount from orders) select * from f pivot (sum(amount) for status in (${vals}))`
    const cases: Array<[string, string, Parameters<typeof fakeRunner>[0]?]> = [
      [piv("'a', 'b'"), piv("'a', 'b', 'c'"), { exposures: [], contractEnforced: true, contractColumns: ["id", "a", "b"] }],
      [piv("'a', 'b'"), piv("'a'")],
      [
        "with f as (select id, status, amount from orders), p as (select * from f pivot (sum(amount) for status in ('a', 'b')) as p (id, a, b)) select id, a, b from p",
        "with f as (select id, status, amount from orders), p as (select * from f pivot (sum(amount) for status in ('a' as a, 'b' as b))) select * from p",
      ],
      [
        "with f as (select id, status, amount from orders) select id, sum(case when status = 'a' then amount end) as a from f group by id",
        "with f as (select id, status, amount from orders) select * from f pivot (sum(amount) for status in ('a' as a))",
      ],
      [
        "with f as (select id, a, b from orders) select * from f unpivot (val for col in (a, b))",
        "with f as (select id, a, b from orders) select * from f unpivot (amount for col in (a, b))",
      ],
      [
        "with f as (select id, amount from orders) select * from f join (values (1, 'a', 'x')) m(id2, label, extra) on f.id = m.id2",
        "with f as (select id, amount from orders) select * from f join (values (1, 'a')) m(id2, label) on f.id = m.id2",
      ],
      [
        "with f as (select id, amount from orders) select f.*, m.id2, m.label from f join (values (1, 'a')) m(id2, label) on f.id = m.id2",
        "with f as (select id, amount from orders), g as (select * from f join (values (1, 'a')) m(id2, label) on f.id = m.id2) select * from g",
      ],
      [
        "with f as (select id, arr from orders) select * from f lateral view explode(arr) t as tag",
        "with f as (select id, arr from orders) select * from f lateral view explode(arr) t as tag_value",
      ],
    ]
    for (const [o, n, consumers] of cases) {
      const env = await reviewSql(o, n, consumers ?? exposed)
      expect({ n, findings: env.findings.filter((x) => /removed column|missing from the enforced/.test(x.title)).length }).toEqual({ n, findings: 0 })
      expect(env.scope?.unverified).toContainEqual(expect.objectContaining({ path: "models/marts/fct.sql", kind: "abstained" }))
      expect(env.idealVerdict).toBe(cleanVerdict)
    }
  })

  test("`columns` is an allow-list: other FROM syntax and set operators are unknown", () => {
    for (const sql of [
      "with f as (select id from t) select * from f cross join generate_series(1, 3) g(n)",
      "with f as (select id, arr from t) select * from f, table(flatten(input => f.arr)) l",
      "with f as (select id, amount from t) select * from f match_recognize (partition by id order by amount measures count(*) as c one row per match pattern (a+) define a as amount > 0)",
      "with f as (select id, amount from t) select * from f at (offset => -60)",
      "with f as (select id, amount from t) select * from f tablesample (10)",
      "with a as (select id from t), b as (select name from u) select * from a positional join b",
      "with a as (select id from t), b as (select name from u) select * from a natural join b",
      "with a as (select id, amount from t), b as (select id, amount from u) select * from a minus select * from b",
      "with a as (select id from t), b as (select s, id from u) select * from a union all by name select * from b",
      "with f as (select id, id, amount from t) select * from f",
      "with f as (select id, amount from t) select *, sum(amount) over w as s from f window w as (partition by id)",
    ])
      expect({ sql, columns: finalOutputs(sql).columns }).toEqual({ sql, columns: undefined })
    for (const [sql, cols] of [
      ["with a as (select id, amount from t), b as (select id, name from u) select a.*, b.name from a join b on a.id = b.id", ["id", "amount", "name"]],
      ["with f as (select id, amount from t) select * from f where amount > 0 qualify row_number() over (partition by id order by amount) = 1 order by id limit 5", ["id", "amount"]],
      ["with a as (select id, amount from t), b as (select customer_id, amount from t) select * from a union all select * from b", ["id", "amount"]],
      ["with f as (select id, amount from t) select * from (select * from f) x", ["id", "amount"]],
      ["with f as (select id, amount, status from t) select * exclude (status) from f", ["id", "amount"]],
    ] as const)
      expect(finalOutputs(sql).columns).toEqual([...cols])
  })

  test("a `*` over an undocumented table or an unnamed expression: abstained, listed, not reported", async () => {
    for (const n of [
      "select o.*, c.name from orders o join cust c on o.customer_id = c.id",
      "select o.order_id, count(*) from orders o group by 1",
    ]) {
      const env = await reviewSql("select o.order_id, o.amount, c.name from orders o join cust c on o.customer_id = c.id", n)
      expect(removes(env)).toEqual([])
      expect(env.scope?.unverified).toContainEqual(expect.objectContaining({ path: "models/marts/fct.sql", kind: "abstained" }))
      expect(env.idealVerdict).toBe(cleanVerdict)
    }
  })

  test("names from the manifest and the SQL stay inside code spans", async () => {
    const col = ["e", "`", "m @", "y"].join("")
    const dash = ["d", "`", " @", "x"].join("")
    const env = await reviewSql(`select id, "${col}" from src`, "select id from src", { exposures: [{ name: dash, type: "dashboard" }], contractEnforced: false, contractColumns: [] })
    const body = removes(env)[0]?.body ?? ""
    expect(body).toContain("removes ``e`m @y``")
    expect(body).toContain("exposure(s) ``d` @x`` (dashboard)")
  })

  test("a versioned model is found by its file, and a removal under its exposure is reported", async () => {
    await using tmp = await tmpdir()
    const manifestPath = path.join(tmp.path, "manifest.json")
    const uid = "model.shop.fct_orders.v2"
    await fs.writeFile(
      manifestPath,
      JSON.stringify({
        metadata: { adapter_type: "snowflake" },
        nodes: {
          [uid]: {
            resource_type: "model", name: "fct_orders", version: 2, original_file_path: "models/fct_orders_v2.sql",
            depends_on: { nodes: [] }, config: { contract: { enforced: true } },
            columns: { order_id: { name: "order_id", data_type: "int" }, amount: { name: "amount", data_type: "int" } },
          },
        },
        sources: {},
        exposures: { "exposure.shop.rev": { name: "revenue_dashboard", type: "dashboard", depends_on: { nodes: [uid] } } },
      }),
    )
    const real = createDispatcherRunner({ manifestPath })
    const consumers = await real.modelConsumers!("fct_orders_v2", "dbt/models/fct_orders_v2.sql")
    expect(consumers?.exposures.map((e) => e.name)).toEqual(["revenue_dashboard"])
    expect(await real.modelConsumers!("fct_orders_v2")).toEqual(consumers)
    const o = "select o.order_id, o.amount from orders o"
    const n = "select o.order_id from orders o"
    const env = await review(undefined, {
      changedFiles: [{ path: "dbt/models/fct_orders_v2.sql", status: "modified", diff: `-${o}\n+${n}\n` }],
      getContent: async (_f, side) => (side === "old" ? o : n),
      getCompiled: async (_f, side) => (side === "old" ? o : n),
      runner: { ...fakeRunner(), modelConsumers: real.modelConsumers },
    })
    expect(env.findings.find((x) => x.title.includes("declared consumers"))?.body).toContain("removes `amount`")
  })

  test("a dependency package's model with the same file path is not picked; two equal candidates abstain", async () => {
    await using tmp = await tmpdir()
    const manifestPath = path.join(tmp.path, "manifest.json")
    const node = (pkg: string) => ({
      resource_type: "model", name: "fct", package_name: pkg, original_file_path: "models/fct.sql", depends_on: { nodes: [] }, config: {}, columns: {},
    })
    const write = (metadata: Record<string, string>) =>
      fs.writeFile(
        manifestPath,
        JSON.stringify({
          metadata,
          nodes: { "model.vendor_pkg.fct": node("vendor_pkg"), "model.shop.fct": node("shop") },
          sources: {},
          exposures: { "exposure.shop.rev": { name: "revenue_dashboard", type: "dashboard", depends_on: { nodes: ["model.shop.fct"] } } },
        }),
      )
    await write({ adapter_type: "duckdb", project_name: "shop" })
    const consumers = await createDispatcherRunner({ manifestPath }).modelConsumers!("fct", "dbt/models/fct.sql")
    expect(consumers?.exposures.map((e) => e.name)).toEqual(["revenue_dashboard"])
    expect(consumers?.ambiguous).toBeUndefined()
    // Without the project's name both nodes fit: none is picked.
    await write({ adapter_type: "duckdb" })
    const real = createDispatcherRunner({ manifestPath })
    expect((await real.modelConsumers!("fct", "dbt/models/fct.sql"))?.ambiguous).toBe(true)
    const env = await review(undefined, { runner: { ...fakeRunner(), modelConsumers: real.modelConsumers } })
    expect(env.findings.some((x) => x.title.includes("declared consumers"))).toBe(false)
    expect(env.scope?.unverified).toContainEqual({
      path: "models/marts/fct.sql",
      reason: "several models in the manifest match this file, so its declared consumers were not checked",
      kind: "abstained",
    })
  })

  test("a base without engine SQL is not blamed on the parser: no extra abstention", async () => {
    const env = await review(exposed, { getCompiled: async (_f, side) => (side === "old" ? undefined : NEW), getContent: async (_f, side) => (side === "old" ? "select {{ x }} from src" : NEW) })
    expect(env.scope?.unverified?.filter((u) => u.reason.includes("could not be listed")) ?? []).toEqual([])
    expect(env.scope?.unverified).toContainEqual(expect.objectContaining({ kind: "not_compiled", side: "base" }))
  })

  test("a qualified `*` over one side of a `using` join is that side's columns", () => {
    expect(finalOutputs("with a as (select id, amount from t), b as (select id, name from u) select a.* from a join b using (id)").columns).toEqual(["id", "amount"])
    expect(finalOutputs("with a as (select id, amount from t), b as (select id, name from u) select * from a join b using (id)").columns).toBeUndefined()
  })

  test("a file is matched by path across packages first: a local package's file is its model; an exact path beats a suffix", async () => {
    await using tmp = await tmpdir()
    const manifestPath = path.join(tmp.path, "manifest.json")
    const node = (pkg: string, name: string, p: string) => ({ resource_type: "model", name, package_name: pkg, original_file_path: p, depends_on: { nodes: [] }, config: {}, columns: {} })
    const exposure = (uid: string) => ({ "exposure.root.d": { name: "dash", type: "dashboard", depends_on: { nodes: [uid] } } })
    await fs.writeFile(
      manifestPath,
      JSON.stringify({
        metadata: { project_name: "root" },
        nodes: { "model.root.stg_x": node("root", "stg_x", "models/stg_x.sql"), "model.local.stg_x": node("local", "stg_x", "models/staging/stg_x.sql") },
        exposures: exposure("model.local.stg_x"),
      }),
    )
    const local = await createDispatcherRunner({ manifestPath }).modelConsumers!("stg_x", "packages/local/models/staging/stg_x.sql")
    expect(local?.exposures.map((e) => e.name)).toEqual(["dash"])
    await fs.writeFile(
      manifestPath,
      JSON.stringify({
        metadata: { project_name: "root" },
        nodes: { "model.root.a": node("root", "orders", "models/orders.sql"), "model.root.b": node("root", "orders_x", "x/models/orders.sql") },
        exposures: exposure("model.root.b"),
      }),
    )
    const exact = await createDispatcherRunner({ manifestPath }).modelConsumers!("orders", "x/models/orders.sql")
    expect(exact?.ambiguous).toBeUndefined()
    expect(exact?.name).toBe("orders_x")
    expect(exact?.exposures.map((e) => e.name)).toEqual(["dash"])
  })

  test("a star select is never guessed at", async () => {
    const env = await review(
      { exposures: [{ name: "d" }], contractEnforced: false, contractColumns: [] },
      { getCompiled: async (_f, side) => (side === "old" ? "select * from src" : NEW) },
    )
    expect(env.findings.some((x) => x.title.includes("declared consumers"))).toBe(false)
  })
})

describe("removed-column findings anchor where the column was removed", () => {
  const hunk = (start: number, rows: string[]) => `@@ -${start},${rows.length} +${start},${rows.length} @@\n` + rows.join("\n") + "\n"

  test("rename: the added line that replaced the removed one in the same change block", () => {
    const diff = hunk(10, [
      "     select",
      "         s.first_name,",
      "-        c.mclass_period,",
      "-        c.mclass_measure_year_growth,",
      "+        c.period,",
      "+        c.measure_year_growth,",
      "     from s",
    ])
    expect(removedColumnAnchor(diff, ["mclass_measure_year_growth"])).toEqual({ startLine: 13, endLine: 13, deletionSite: true })
    expect(removedColumnAnchor(diff, ["mclass_period"]).startLine).toBe(12)
    // An alias rename: `expr as old` -> `expr as new`.
    const alias = hunk(4, [" select", "-    sum(amount) as customer_lifetime_value", "+    sum(amount) as lifetime_value", " from p"])
    expect(removedColumnAnchor(alias, ["customer_lifetime_value"]).startLine).toBe(5)
  })

  test("the select-list line that defined the column wins over a later mention", () => {
    const diff = hunk(1, [
      " select",
      "-    platform",
      "+    platform_fk",
      "     , user_id",
      " from t",
      "-group by platform, user_id",
      "+group by platform_fk, user_id",
    ])
    expect(removedColumnAnchor(diff, ["platform"]).startLine).toBe(2)
  })

  test("pure deletion: the next head line in the hunk, marked as a deletion site", () => {
    const diff = hunk(5, ["     id,", "-    email,", "     amount", " from src"])
    expect(removedColumnAnchor(diff, ["email"])).toEqual({ startLine: 6, endLine: 6, deletionSite: true })
    // A deletion at the end of a hunk falls back to the line before it.
    const tail = hunk(5, ["     id,", "     amount,", "-    email"])
    expect(removedColumnAnchor(tail, ["email"]).startLine).toBe(6)
  })

  test("multi-hunk: the anchor is in the hunk that removed the column; the first removed column found wins", () => {
    const diff =
      hunk(1, [" with a as (", "-  select x from t", "+  select y from t", " )"]) +
      hunk(20, [" select", "     id,", "-    email,", "     amount", " from a"])
    expect(removedColumnAnchor(diff, ["email"]).startLine).toBe(22)
    expect(removedColumnAnchor(diff, ["not_in_diff", "email", "x"]).startLine).toBe(22)
    expect(removedColumnAnchor(diff, ["x"]).startLine).toBe(2)
  })

  test("a column the diff never removes, or a diff without hunks, stays unanchored", () => {
    const diff = hunk(1, [" select", "-    a,", "+    b,", " from t"])
    expect(removedColumnAnchor(diff, ["c"])).toEqual({})
    expect(removedColumnAnchor(diff, ["ab"])).toEqual({})
    expect(removedColumnAnchor("-select a from t\n+select b from t\n", ["a"])).toEqual({})
    expect(removedColumnAnchor(undefined, ["a"])).toEqual({})
  })

  test("a deletion site on a context line is the PR's change: not pre-existing, inline-eligible, verdict-eligible", () => {
    const diff = hunk(5, ["     id,", "-    email,", "     amount", " from src"])
    const file = { path: "models/marts/fct.sql", status: "modified" as const, diff }
    const base = {
      id: "f1",
      severity: "warning" as const,
      category: "lineage_breakage" as const,
      title: "fct: removed column(s) on a model with declared consumers",
      body: "b",
      file: file.path,
      confidence: "high" as const,
      degraded: false,
      tier: "inline" as const,
      evidence: { tool: "dbt.manifest", result: { removed: ["email"] } },
    }
    const [site] = markPreExisting([{ ...base, ...removedColumnAnchor(diff, ["email"]) }], [file])
    expect(site.startLine).toBe(6)
    expect(site.preExisting).toBeUndefined()
    expect(verdictEligible(site)).toBe(true)
    expect(inlineComments(buildEnvelope({ findings: [site], tier: "lite", mode: "comment" })).comments.map((c) => c.line)).toEqual([6])
    // An engine finding is never pre-existing; a catalog finding on the same
    // context line without the marker is.
    const [engine] = markPreExisting([{ ...base, startLine: 6, endLine: 6 }], [file])
    expect(engine.preExisting).toBeUndefined()
    const [plain] = markPreExisting([{ ...base, startLine: 6, endLine: 6, evidence: { tool: "rule-catalog", result: { rule: "x" } } }], [file])
    expect(plain.preExisting).toBe(true)
  })

  test("end to end: both removed-column rules carry the anchor", async () => {
    const diff = hunk(1, ["-select id, email, amount from src", "+select id, amount, region from src"])
    const files = [{ ...changed[0], diff }]
    const declared = await review({ exposures: [], contractEnforced: true, contractColumns: ["id", "amount", "region"] }, { changedFiles: files })
    const d = declared.findings.find((x) => x.rule === "dbt.manifest:removed-columns-declared-consumers")
    expect(d?.startLine).toBe(1)
    expect(d?.preExisting).toBeUndefined()
    const none = await review({ exposures: [], contractEnforced: false, contractColumns: [] }, { changedFiles: files })
    const f = none.findings.find((x) => x.rule === "dbt.manifest:removed-final-layer-columns")
    expect(f?.startLine).toBe(1)
    expect(f?.body).toContain("`email`")
  })
})

describe("opt-in consumer column lists", () => {
  test("lists are extracted from the capture group; models matched by name", () => {
    const py = 'MART_COLUMNS = [\n  "id",\n  "amount",\n  \'email\',\n]\nTABLE = "fct"\n'
    expect(extractColumnLists(py, /MART_COLUMNS\s*=\s*\[([^\]]*)\]/)).toEqual([["id", "amount", "email"]])
    const [found] = findColumnLists(py, /MART_COLUMNS\s*=\s*\[([^\]]*)\]/)
    const list = { path: "loaders/fct.py", content: py, ...found }
    // `TABLE = "fct"` is a neighbouring line, not the match's own: undecided.
    expect(listMirrorsModel(list, "fct")).toBeUndefined()
    expect(listMirrorsModel(list, "fct_orders")).toBe(false)
    expect(listMirrorsModel({ ...list, model: "other" }, "fct")).toBe(false)
    // Where the match is is not known: the file naming the model is not enough.
    expect(listMirrorsModel({ path: "loaders/fct.py", columns: ["id"], content: py }, "fct")).toBeUndefined()
  })

  test("a named capture group is a capture; an empty list is kept, a capture that is not a list is not", async () => {
    expect(findColumnLists('COLUMNS = ["id", "amount"]', /COLUMNS = \[(?<columns>[^\]]*)\]/).map((l) => l.columns)).toEqual([["id", "amount"]])
    await using noRepo = await tmpdir()
    const load = await loadConsumerLists({
      configs: [
        { files: "x/**", pattern: "COLUMNS = \\[(?<columns>[^\\]]*)\\]" },
        { files: "x/**", pattern: "(?<=COLUMNS = )\\[.*\\]" },
      ],
      gitRoot: noRepo.path,
      read: async () => "",
    })
    expect(load.invalid).toEqual(["entry 2: the pattern has no capture group, so it selects no list"])
    expect(findColumnLists("COLUMNS = []\n", /COLUMNS = \[([^\]]*)\]/).map((l) => l.columns)).toEqual([[]])
    expect(findColumnLists("COLUMNS = [1, 2]\n", /COLUMNS = \[([^\]]*)\]/)).toEqual([])
    const env = await review(undefined, { consumerLists: loaded([{ path: "loaders/fct.py", model: "fct", columns: [], content: "COLUMNS = []" }]) })
    expect(env.findings.find((x) => x.title.includes("loaders/fct.py"))?.body).toContain("lacks the new column(s) `region`")
  })

  test("a broad pattern keeps an empty list only when its identifier or the entry says it is a column list", async () => {
    const content = 'orders = []\nfor row in fetch("orders", []):\n    orders.append(row)\nORDERS_COLUMNS = ["order_id", "amount"]\nOTHER_COLUMNS = []\n'
    const found = findColumnLists(content, /\[([^\]]*)\]/)
    expect(found.map((l) => l.name)).toEqual(["ORDERS_COLUMNS", "OTHER_COLUMNS"])
    expect(findColumnLists("orders = []\n", /\[([^\]]*)\]/, { model: "orders" }).map((l) => l.columns)).toEqual([[]])
    const o = "select id as order_id, amount from src"
    const n = "select id as order_id, amount, status from src"
    const env = await review(undefined, {
      changedFiles: [{ path: "models/orders.sql", status: "modified", diff: `-${o}\n+${n}\n` }],
      getContent: async (_f, side) => (side === "old" ? o : n),
      getCompiled: async (_f, side) => (side === "old" ? o : n),
      consumerLists: loaded(findColumnLists(content, /\[([^\]]*)\]/).map((l) => ({ path: "loaders/orders.py", content, ...l }))),
    })
    expect(env.findings.filter((x) => x.title.includes("column list")).map((x) => x.title)).toEqual([
      "orders: column list `ORDERS_COLUMNS` in `loaders/orders.py` is out of step",
    ])
  })

  test("globs as git read them: `./dir/*.py` and a bare directory match; a pattern matching nothing is listed", async () => {
    await using tmp = await tmpdir()
    const root = tmp.path
    await exec("git", ["init", "-q", "-b", "main"], { cwd: root })
    await fs.mkdir(path.join(root, "loaders"), { recursive: true })
    await fs.writeFile(path.join(root, "loaders", "fct.py"), "COLS = [id]\n")
    await fs.writeFile(path.join(root, "loaders", "gone.py"), "COLS = [x]\n")
    await exec("git", ["add", "-A"], { cwd: root })
    // Tracked but deleted on disk: not at the head, not a read failure.
    await fs.rm(path.join(root, "loaders", "gone.py"))
    const read = async (p: string) => fs.readFile(path.join(root, p), "utf8").catch(() => undefined)
    const pattern = "COLS = \\[([^\\]]*)\\]"
    for (const files of ["./loaders/*.py", "loaders", "loaders/", "loaders/fct.py"]) {
      const load = await loadConsumerLists({ configs: [{ files, pattern, model: "fct" }], gitRoot: root, read })
      expect({ files, paths: load.lists.map((l) => l.path), errors: load.errors }).toEqual({ files, paths: ["loaders/fct.py"], errors: [] })
    }
    const none = await loadConsumerLists({ configs: [{ files: "exports/*.py", pattern }], gitRoot: root, read })
    expect(none.invalid).toEqual(["entry 1: the files pattern matches no file"])
  })

  test("a match that ends with a line break does not take the next line as its own", () => {
    const content = "exports:\n  - columns:\n      - id\n      - amount\n  - model: dim\n    columns:\n      - customer_id\n"
    const [first] = findColumnLists(content, /columns:\s*\n((?:\s*-\s*\w+\n)+)/)
    expect(first.own).not.toContain("dim")
    expect(listMirrorsModel({ path: "e.yml", content, ...first }, "dim")).toBeUndefined()
  })

  test("the finding id of a list does not change when a line is added above it", async () => {
    const at = (content: string) => findColumnLists(content, /\[([^\]]*)\]/).map((l) => ({ path: "loaders/x.py", model: "fct", content, ...l }))
    const ids = async (content: string) =>
      (await review(undefined, { consumerLists: loaded(at(content)) })).findings.filter((x) => x.title.includes("loaders/x.py")).map((x) => x.id)
    const body = 'load(["id", "email", "amount"])\nload(["id", "email", "amount"])\n'
    const before = await ids(body)
    // Repeats of one rule in one file are merged into one finding, keyed by the group.
    expect(before).toHaveLength(1)
    expect(await ids("# a comment\n" + body)).toEqual(before)
  })

  test("two lists in one file are kept apart, so a stale one is not masked", () => {
    const py = 'A = [id, amount, region]\nB = [id, amount]\n'
    expect(extractColumnLists(py, /= \[([^\]]*)\]/)).toEqual([
      ["id", "amount", "region"],
      ["id", "amount"],
    ])
  })

  test("a list missing the new column and keeping the removed one is reported", async () => {
    const env = await review(undefined, {
      consumerLists: loaded([{ path: "loaders/fct.py", columns: ["id", "email", "amount"], content: "fct", own: "fct" }]),
    })
    const f = env.findings.find((x) => x.title.includes("loaders/fct.py"))
    expect(f?.body).toContain("lacks the new column(s) `region`")
    expect(f?.body).toContain("still lists the removed column(s) `email`")
    expect(f?.origin).toBe("catalog")
  })

  test("an up-to-date list, or no lists configured, reports nothing", async () => {
    const ok = await review(undefined, {
      consumerLists: loaded([{ path: "loaders/fct.py", columns: ["id", "amount", "region"], content: "fct", own: "fct" }]),
    })
    expect(ok.findings.some((x) => x.title.includes("loaders/fct.py"))).toBe(false)
  })

  test("lists are read from the head with git; a bad pattern is reported, not fatal", async () => {
    await using tmp = await tmpdir()
    const root = tmp.path
    const g = (...a: string[]) => exec("git", a, { cwd: root })
    await g("init", "-q", "-b", "main")
    await fs.mkdir(path.join(root, "loaders"), { recursive: true })
    await fs.writeFile(path.join(root, "loaders", "fct.py"), 'COLS = ["id", "amount"]\n')
    await fs.writeFile(path.join(root, "loaders", "other.txt"), 'COLS = ["x"]\n')
    await g("add", "-A")
    const lists = await loadConsumerLists({
      configs: [
        { files: "loaders/**/*.py", pattern: "COLS\\s*=\\s*\\[([^\\]]*)\\]", model: "fct" },
        { files: "loaders/**", pattern: "([", model: "fct" },
      ],
      gitRoot: root,
      read: (p) => fs.readFile(path.join(root, p), "utf8"),
    })
    expect(lists.lists.map((l) => [l.path, l.columns, l.name, l.line])).toEqual([["loaders/fct.py", ["id", "amount"], "COLS", 1]])
    // One usable entry: the bad one is listed for the author to fix, the run is not failed.
    expect(lists.invalid).toHaveLength(1)
    expect(lists.invalid).toEqual(["entry 2: the pattern is not a valid regular expression"])
    expect(lists.errors).toEqual([])
  })

  test("with a head ref the files are listed from that commit (ls-tree takes no glob magic)", async () => {
    await using tmp = await tmpdir()
    const root = tmp.path
    const g = (...a: string[]) => exec("git", a, { cwd: root })
    await g("init", "-q", "-b", "main")
    await fs.mkdir(path.join(root, "loaders", "nested"), { recursive: true })
    await fs.writeFile(path.join(root, "loaders", "nested", "fct.py"), 'COLS = ["id", "amount"]\n')
    await fs.writeFile(path.join(root, "loaders", "other.txt"), 'COLS = ["x"]\n')
    await g("add", "-A")
    await g("-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init")
    // Only in the working tree: must not be listed when reading the head.
    await fs.writeFile(path.join(root, "loaders", "untracked.py"), 'COLS = ["y"]\n')
    const lists = await loadConsumerLists({
      configs: [{ files: "loaders/**/*.py", pattern: "COLS\\s*=\\s*\\[([^\\]]*)\\]", model: "fct" }],
      gitRoot: root,
      head: "HEAD",
      read: (p) => fs.readFile(path.join(root, p), "utf8"),
    })
    expect(lists.lists.map((l) => [l.path, l.columns])).toEqual([["loaders/nested/fct.py", ["id", "amount"]]])
  })

  test("a submodule under the glob is not read as a file, at the head or in the working tree", async () => {
    await using tmp = await tmpdir()
    const root = tmp.path
    const g = (...a: string[]) => exec("git", a, { cwd: root })
    await g("init", "-q", "-b", "main")
    await fs.mkdir(path.join(root, "loaders"), { recursive: true })
    await fs.writeFile(path.join(root, "loaders", "fct.py"), "COLS = [id]\n")
    await g("add", "-A")
    await g("-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init")
    // A gitlink (mode 160000) at loaders/vendor_sdk, as `git submodule add` leaves it.
    const sha = (await g("rev-parse", "HEAD")).stdout.trim()
    await g("update-index", "--add", "--cacheinfo", `160000,${sha},loaders/vendor_sdk`)
    await g("-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "submodule")
    const read = async (p: string) => fs.readFile(path.join(root, p), "utf8").catch(() => undefined)
    const cfg = [{ files: "loaders/**", pattern: "COLS = \\[([^\\]]*)\\]", model: "fct" }]
    for (const head of ["HEAD", undefined]) {
      const load = await loadConsumerLists({ configs: cfg, gitRoot: root, head, read })
      expect(load.errors).toEqual([])
      expect(load.lists.map((l) => l.path)).toEqual(["loaders/fct.py"])
    }
  })

  test("`files: .` is every path; a tracked symlink whose target is missing is a read failure, not a deleted file", async () => {
    await using tmp = await tmpdir()
    const root = tmp.path
    await exec("git", ["init", "-q", "-b", "main"], { cwd: root })
    await fs.mkdir(path.join(root, "loaders"), { recursive: true })
    await fs.writeFile(path.join(root, "loaders", "a.py"), "COLS = [id]\n")
    await fs.symlink("missing-target.py", path.join(root, "loaders", "link.py"))
    await exec("git", ["add", "-A"], { cwd: root })
    const cfg = { files: ".", pattern: "COLS = \\[([^\\]]*)\\]", model: "fct" }
    const read = async (p: string) => (p === "loaders/a.py" ? "COLS = [id]\n" : undefined)
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true)
    const load = await loadConsumerLists({ configs: [cfg], gitRoot: root, read }).finally(() => stderr.mockRestore())
    expect(load.invalid).toEqual([])
    expect(load.lists.map((l) => l.path)).toEqual(["loaders/a.py"])
    expect(load.errors.map((e) => [e.method, e.count])).toEqual([["consumerColumnLists.read", 1]])
  })

  test("a failed file listing or list read is an engine error, so the run cannot approve", async () => {
    await using noRepo = await tmpdir()
    const cfg = { files: "loaders/**", pattern: "COLS = \\[([^\\]]*)\\]", model: "fct" }
    const unlisted = await loadConsumerLists({ configs: [cfg], gitRoot: noRepo.path, read: async () => "" })
    expect(unlisted.errors.map((e) => e.method)).toEqual(["consumerColumnLists.listFiles"])

    await using tmp = await tmpdir()
    const root = tmp.path
    await exec("git", ["init", "-q", "-b", "main"], { cwd: root })
    await fs.mkdir(path.join(root, "loaders"), { recursive: true })
    await fs.writeFile(path.join(root, "loaders", "a.py"), "COLS = [id]\n")
    await fs.writeFile(path.join(root, "loaders", "b.py"), "COLS = [id]\n")
    await exec("git", ["add", "-A"], { cwd: root })
    const unread = await loadConsumerLists({ configs: [cfg], gitRoot: root, read: async () => undefined })
    expect(unread.errors).toEqual([
      // A fixed sentence: the path (PR-controlled) is in the job log only.
      { method: "consumerColumnLists.read", reason: "a list file could not be read, so its lists were not checked; see the job log", count: 2, category: "file_unreadable" },
    ])

    const env = await review(undefined, { consumerLists: unread })
    expect(env.engineErrors?.find((e) => e.method === "consumerColumnLists.read")?.category).toBe("file_unreadable")
    expect(env.idealVerdict).not.toBe("APPROVE")
    // A file that could not be read is not a fault in the review: no exit 3.
    expect(env.internalFailure).toBeUndefined()
    expect(coverageNotes(env).join("\n")).toContain("consumerColumnLists.read")
  })

  test("unusable patterns are listed and never block, even when none is usable", async () => {
    const bad = { files: "loaders/**", pattern: "([" }
    const noGroup = { files: "loaders/**", pattern: "COLS = \\[.*\\]" }
    await using noRepo = await tmpdir()
    const none = await loadConsumerLists({ configs: [bad, noGroup], gitRoot: noRepo.path, read: async () => "COLS = [id]" })
    expect(none.invalid).toHaveLength(2)
    expect(none.invalid[1]).toContain("no capture group")
    // Fixed sentences: neither the pattern nor the regex engine's message is quoted.
    expect(none.invalid).toEqual([
      "entry 1: the pattern is not a valid regular expression",
      "entry 2: the pattern has no capture group, so it selects no list",
    ])
    // A `(` in a character class is no group: such a pattern is listed, never silently skipped.
    const classParen = await loadConsumerLists({ configs: [{ files: "loaders/**", pattern: "COLS = [(].*" }], gitRoot: noRepo.path, read: async () => "COLS = (id)" })
    expect(classParen.invalid).toEqual(["entry 1: the pattern has no capture group, so it selects no list"])
    // The policy comes from the base: failing the run would also fail the PR that fixes the pattern.
    expect(none.errors).toEqual([])
    const env = await review(undefined, { consumerLists: none })
    expect(env.engineErrors).toBeUndefined()
    expect(env.idealVerdict).toBe(cleanVerdict)
    expect(env.scope?.unverified?.filter((u) => u.path === ".altimate/review.yml" && u.kind === "abstained")).toHaveLength(2)
    // Not selected by the tier's lanes: nothing to report.
    const off = await review(undefined, { consumerLists: none, config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["sql_quality"] } })
    expect(off.scope?.unverified ?? []).toEqual([])
  })

  test("a secret-shaped pattern is not quoted in the reason", async () => {
    const value = ["Zq9", "xxxx", "Lm2Pq8Rt7Vw"].join("")
    const secret = ["pass", "word=", value].join("")
    await using noRepo = await tmpdir()
    const load = await loadConsumerLists({ configs: [{ files: "x/**", pattern: `${secret}([` }], gitRoot: noRepo.path, read: async () => "" })
    expect(load.invalid.join()).not.toContain(value)
    const env = await review(undefined, { consumerLists: load })
    expect(coverageNotes(env).join("\n")).not.toContain(value)
  })

  test("a list path with a backtick or @ stays inside a code span", async () => {
    const weird = "loaders/we`ird@team.py"
    const env = await review(undefined, {
      consumerLists: loaded([{ path: weird, columns: ["id", "email", "amount"], content: "fct", own: "fct" }]),
    })
    const f = env.findings.find((x) => x.title.includes(weird))
    expect(f?.title).toContain("``loaders/we`ird@team.py``")
    expect(f?.body).toContain("The column list ``loaders/we`ird@team.py`` mirrors `fct`")
  })

  test("without `model`, the match's own lines and identifier decide; a neighbouring line leaves it undecided", async () => {
    const lists = (content: string, re = /\[([^\]]*)\]/) =>
      findColumnLists(content, re).map((l) => ({ path: "loaders/export.py", content, ...l }))
    const decide = (content: string, model: string) => {
      const all = lists(content)
      return all.map((l) => listMirrorsModel(l, model, all))
    }
    // Adjacent calls: each list belongs to the model named on its own line.
    const calls = 'load("fct", ["id", "email", "amount"])\nload("dim_customers", ["customer_id", "name"])\n'
    expect(decide(calls, "fct")).toEqual([true, false])
    expect(decide(calls, "dim_customers")).toEqual([false, true])
    // Dict entries, keyed on the line the list opens on.
    const dict = 'COLUMNS = {\n    "dim_customers": [\n        "customer_id",\n    ],\n    "fct": [\n        "id",\n    ],\n}\n'
    expect(decide(dict, "fct")).toEqual([false, true])
    // An identifier naming the model, on `_` and case boundaries.
    expect(decide('fct_orders_columns = ["id"]\nDimCustomersCols = ["customer_id"]\n', "fct_orders")).toEqual([true, false])
    expect(decide('FCT_ORDERS_COLS = ["id"]\n', "fct_orders")).toEqual([true])
    expect(decide('FCT_ORDERS_COLS = ["id"]\n', "orders_daily")).toEqual([false])
    // Named only on the line above, or elsewhere: undecided, never a match.
    expect(decide('# Columns of fct\nORDER_COLUMNS = ["id"]\n', "fct")).toEqual([undefined])
    expect(decide('ORDER_COLUMNS = ["id"]\n\n\nload("fct", ORDER_COLUMNS)\n', "fct")).toEqual([undefined])

    const env = await review(undefined, { consumerLists: loaded(lists(calls)) })
    expect(env.findings.filter((x) => x.title.includes("export.py")).map((x) => x.title)).toEqual([
      "fct: column list `line 1` in `loaders/export.py` is out of step",
    ])
    const comment = await review(undefined, { consumerLists: loaded(lists('# Columns of fct\nORDER_COLUMNS = ["id", "email"]\n')) })
    expect(comment.findings.filter((x) => x.title.includes("export.py"))).toEqual([])
    expect(comment.scope?.unverified?.filter((u) => u.reason.includes("ORDER_COLUMNS")).map((u) => u.kind)).toEqual(["abstained"])
    expect(comment.idealVerdict).toBe(cleanVerdict)
  })

  test("an identifier names a model only as its exact words plus one list suffix; own lines only as a whole identifier", async () => {
    expect(identifierNamesModel("ORDERS_COLUMNS", "orders")).toBe(true)
    expect(identifierNamesModel("fctOrdersCols", "fct_orders")).toBe(true)
    expect(identifierNamesModel("FCT_ORDERS", "fct_orders")).toBe(true)
    expect(identifierNamesModel("STG_ORDERS_COLUMNS", "orders")).toBe(false)
    expect(identifierNamesModel("FCT_ORDERS_DAILY_COLUMNS", "fct_orders")).toBe(false)
    expect(identifierNamesModel("CUSTOMERS_ORDERS_JOIN_COLUMNS", "orders")).toBe(false)
    expect(identifierNamesModel("WEBHOOK_EVENTS_ALLOWED", "events")).toBe(false)
    expect(mentionsModel('load("stg_orders", [', "orders")).toBe(false)
    expect(mentionsModel('load("orders", [', "orders")).toBe(true)
    const listsOf = (path: string, content: string) =>
      findColumnLists(content, /\[([^\]]*)\]/).map((l) => ({ path, content, ...l }))
    const add = "select id, email, amount, region from src"
    const run = (model: string, lists: ConsumerColumnList[]) =>
      review(undefined, {
        changedFiles: [{ path: `models/${model}.sql`, status: "modified", diff: "-x\n+y\n" }],
        getContent: async (_f, side) => (side === "old" ? OLD : add),
        getCompiled: async (_f, side) => (side === "old" ? OLD : add),
        consumerLists: loaded(lists),
      })
    const titles = (env: Awaited<ReturnType<typeof review>>) => env.findings.filter((x) => x.title.includes("column list")).map((x) => x.title)
    expect(titles(await run("orders", listsOf("loaders/columns.py", 'ORDERS_COLUMNS = ["id", "email", "amount"]\nSTG_ORDERS_COLUMNS = ["id", "email", "amount"]\n')))).toEqual([
      "orders: column list `ORDERS_COLUMNS` in `loaders/columns.py` is out of step",
    ])
    expect(titles(await run("fct_orders", listsOf("exports/daily.py", 'FCT_ORDERS_DAILY_COLUMNS = ["id", "email", "amount"]\n')))).toEqual([])
    expect(titles(await run("orders", listsOf("exports/join.py", 'CUSTOMERS_ORDERS_JOIN_COLUMNS = ["id", "email", "amount"]\n')))).toEqual([])
    expect(titles(await run("events", listsOf("app/settings.py", 'WEBHOOK_EVENTS_ALLOWED = ["id", "email", "amount"]\n')))).toEqual([])
  })

  test("two lists with the same identifier in one file are both reported, told apart by line", async () => {
    const content =
      "exports:\n  - target: s3://bucket/full\n    columns:\n      - id\n      - email\n  - target: s3://bucket/lite\n    columns:\n      - id\n      - email\n"
    const found = findColumnLists(content, /columns:\s*\n((?:\s*-\s*\w+\n)+)/)
    const lists = found.map((l) => ({ path: "exports/fct.yml", model: "fct", content, ...l }))
    expect(lists.map((l) => listLabel(l, lists))).toEqual(["columns (line 3)", "columns (line 7)"])
    const env = await review(undefined, { consumerLists: loaded(lists) })
    const hits = env.findings.filter((x) => x.title.includes("exports/fct.yml"))
    // Repeats of one rule in one file merge into one finding that lists each list.
    expect(hits.map((x) => x.title)).toEqual(["fct: column list `columns (line 3)` in `exports/fct.yml` is out of step (+1 more)"])
    expect(hits[0].body).toContain("`columns (line 7)`")
  })

  test("the multi-list file from the audit: no finding for the other model's list", async () => {
    const content =
      "# Nightly export of fct_orders and dim_customers to the CRM\n" +
      'ORDERS_COLUMNS = ["order_id", "customer_id", "amount", "discount"]\n' +
      'CUSTOMERS_COLUMNS = ["customer_id", "name", "email"]\n'
    const lists = findColumnLists(content, /= \[([^\]]*)\]/).map((l) => ({ path: "loaders/export.py", content, ...l }))
    const o = "select o.order_id, o.customer_id, o.amount from orders o"
    const n = "select o.order_id, o.customer_id, o.amount, o.discount from orders o"
    const env = await review(undefined, {
      changedFiles: [{ path: "models/fct_orders.sql", status: "modified", diff: `-${o}\n+${n}\n` }],
      getContent: async (_f, side) => (side === "old" ? o : n),
      getCompiled: async (_f, side) => (side === "old" ? o : n),
      consumerLists: loaded(lists),
    })
    expect(env.findings.filter((x) => x.title.includes("export.py"))).toEqual([])
    expect(env.scope?.unverified?.some((u) => u.reason.includes("CUSTOMERS_COLUMNS"))).toBe(true)
  })

  test("dropped lists: counted per identifier; moved files and rewritten calls with the same columns are kept", () => {
    const Y = /columns:\s*\n((?:\s*-\s*\w+\n)+)/
    const B = /\[([^\]]*)\]/
    const mk = (path: string, content: string, re: RegExp) => findColumnLists(content, re).map((l) => ({ path, content, ...l }))
    const yBase = "exports:\n  - model: fct\n    columns:\n      - order_id\n      - amount\n  - model: dim\n    columns:\n      - customer_id\n      - name\n"
    const yHead = "exports:\n  - model: dim\n    columns:\n      - customer_id\n      - name\n"
    expect(droppedLists(mk("exports.yml", yBase, Y), mk("exports.yml", yHead, Y))).toEqual([
      { path: "exports.yml", reason: "consumerColumnLists: column list columns (line 3) is no longer found at the head, so it is not checked" },
    ])
    const py = 'ORDER_COLUMNS = ["order_id", "amount"]\n'
    expect(droppedLists(mk("loaders/a.py", py, B), mk("loaders/export/a.py", py, B))).toEqual([])
    expect(
      droppedLists(mk("l.py", 'load(["order_id", "amount"])\n', B), mk("l.py", 'COLS = ["order_id", "amount"]\nload(COLS)\n', B)),
    ).toEqual([])
    // Same file and identifier first: the removed list is the one named.
    expect(droppedLists(mk("a.py", 'A = ["x", "y"]\nB = ["x", "y"]\n', B), mk("a.py", 'B = ["x", "y"]\n', B))).toEqual([
      { path: "a.py", reason: "consumerColumnLists: column list A is no longer found at the head, so it is not checked" },
    ])
    // A deleted list file is not kept alive by a lookalike list in another file the head still has.
    const fixture = mk("tests/fixtures.py", 'SAMPLE = ["order_id", "amount"]\n', B)
    expect(droppedLists([...mk("exports/orders.py", 'ORDERS = ["order_id", "amount"]\n', B), ...fixture], fixture)).toEqual([
      { path: "exports/orders.py", reason: "consumerColumnLists: column list ORDERS is no longer found at the head, so it is not checked" },
    ])
    // Unnamed lists are told apart by their own lines, not by their file.
    const calls = (orders: string, customers: string) =>
      mk("l.py", `load("orders", [${orders}])\nload("customers", [${customers}])\n`, B)
    expect(droppedLists(calls('"id", "amount"', '"customer_id", "name"'), mk("l.py", 'load("customers", ["customer_id", "email"])\n', B))).toEqual([
      { path: "l.py", reason: "consumerColumnLists: column list line 1 is no longer found at the head, so it is not checked" },
    ])
    // An edited list under the same identifier is kept (the lanes check its columns).
    expect(droppedLists(mk("l.py", py, B), mk("l.py", 'ORDER_COLUMNS = ["order_id"]\n', B))).toEqual([])
  })

  test("dropped lists: another model's list with the same columns never stands in for a removed one", () => {
    const B = /\[([^\]]*)\]/
    const mk = (path: string, content: string, model?: string) =>
      findColumnLists(content, B, { model }).map((l) => ({ path, content, model, ...l }))
    // The configured `orders` list file is deleted; a configured `customers` list with the same columns is added.
    expect(droppedLists(mk("exports/orders.py", 'COLS = ["id", "name"]\n', "orders"), mk("exports/customers.py", 'COLS = ["id", "name"]\n', "customers"))).toEqual([
      { path: "exports/orders.py", reason: "consumerColumnLists: column list COLS is no longer found at the head, so it is not checked" },
    ])
    // Same file: `ORDERS_COLUMNS` removed, `CUSTOMERS_COLUMNS` with the same columns added.
    expect(droppedLists(mk("l.py", 'ORDERS_COLUMNS = ["id", "name"]\n'), mk("l.py", 'CUSTOMERS_COLUMNS = ["id", "name"]\n'))).toEqual([
      { path: "l.py", reason: "consumerColumnLists: column list ORDERS_COLUMNS is no longer found at the head, so it is not checked" },
    ])
    // The same model's list moved to another file is kept.
    expect(droppedLists(mk("a/orders.py", 'COLS = ["id", "name"]\n', "orders"), mk("b/orders.py", 'COLS = ["id", "name"]\n', "orders"))).toEqual([])
  })

  test("a list the base had and the head no longer yields is listed, not silently dropped", async () => {
    await using tmp = await tmpdir()
    const root = tmp.path
    const g = (...a: string[]) => exec("git", a, { cwd: root })
    await g("init", "-q", "-b", "main")
    await fs.mkdir(path.join(root, "exports"))
    await fs.writeFile(path.join(root, "exports", "fct.py"), 'COLUMNS = ["id", "email", "amount"]\n')
    await g("add", "-A")
    await g("-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "base")
    await fs.writeFile(path.join(root, "exports", "fct.py"), 'COLUMNS = list(["id", "email", "amount"])\n')
    await g("-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-qam", "head")
    const configs = [{ files: "exports/**/*.py", pattern: "COLUMNS\\s*=\\s*\\[([^\\]]*)\\]", model: "fct" }]
    const at = (ref: string) => (p: string) => exec("git", ["show", `${ref}:${p}`], { cwd: root }).then((r) => r.stdout)
    const atHead = await loadConsumerLists({ configs, gitRoot: root, head: "HEAD", read: at("HEAD") })
    const atBase = await loadConsumerLists({ configs, gitRoot: root, head: "HEAD~1", read: at("HEAD~1") })
    expect(atHead.lists).toEqual([])
    atHead.dropped = droppedLists(atBase.lists, atHead.lists)
    expect(atHead.dropped).toEqual([
      { path: "exports/fct.py", reason: "consumerColumnLists: column list COLUMNS is no longer found at the head, so it is not checked" },
    ])
    const env = await review(undefined, { consumerLists: atHead })
    expect(env.scope?.unverified).toContainEqual({ ...atHead.dropped[0], kind: "abstained" })
    expect(env.idealVerdict).toBe(cleanVerdict)
  })
})

/** The verdict `review()` gives with nothing to report. */
const cleanVerdict = "APPROVE"

describe("a PR that switches a consumer list off", () => {
  let spy: ReturnType<typeof spyOn> | undefined
  afterEach(() => {
    spy?.mockRestore()
    spy = undefined
  })

  test("end to end: the head edits the list so the pattern no longer matches; the run lists it", async () => {
    await using tmp = await tmpdir({ git: true })
    const dir = tmp.path
    const g = (...a: string[]) => execFileSync("git", a, { cwd: dir }).toString().trim()
    // A fixed base branch name: the head branch `pr` must differ from it whatever `init.defaultBranch` is.
    g("branch", "-M", "fixture-base")
    const base = g("rev-parse", "--abbrev-ref", "HEAD")
    await fs.writeFile(path.join(dir, "dbt_project.yml"), "name: demo\nversion: '1'\nprofile: demo\n")
    await fs.mkdir(path.join(dir, "models"))
    await fs.mkdir(path.join(dir, "exports"))
    await fs.mkdir(path.join(dir, ".altimate"))
    await fs.writeFile(
      path.join(dir, ".altimate/review.yml"),
      'reviewers: [lineage_breakage]\nconsumerColumnLists:\n  - files: "exports/*.py"\n    pattern: "COLUMNS = \\\\[([^\\\\]]*)\\\\]"\n    model: m\n',
    )
    await fs.writeFile(path.join(dir, "models/m.sql"), "select 1 as id\n")
    await fs.writeFile(path.join(dir, "exports/m.py"), 'COLUMNS = ["id"]\n')
    g("add", "-A")
    g("commit", "-qm", "base")
    g("checkout", "-q", "-b", "pr")
    await fs.writeFile(path.join(dir, "models/m.sql"), "select 2 as id\n")
    await fs.writeFile(path.join(dir, "exports/m.py"), 'COLUMNS = list(["id"])\n')
    g("add", "-A")
    g("commit", "-qm", "pr")
    spy = spyOn(Dispatcher, "call").mockImplementation((async () => ({ success: true, data: {} })) as any)
    const saved = { ref: process.env.GITHUB_BASE_REF, event: process.env.GITHUB_EVENT_PATH }
    process.env.GITHUB_BASE_REF = base
    delete process.env.GITHUB_EVENT_PATH
    try {
      const env = await reviewPullRequest({ cwd: dir, head: "pr", noAi: true })
      expect(env.scope?.unverified).toContainEqual({
        path: "exports/m.py",
        reason: "consumerColumnLists: column list COLUMNS is no longer found at the head, so it is not checked",
        kind: "abstained",
      })
      expect(env.engineErrors).toBeUndefined()
    } finally {
      if (saved.ref === undefined) delete process.env.GITHUB_BASE_REF
      else process.env.GITHUB_BASE_REF = saved.ref
      if (saved.event !== undefined) process.env.GITHUB_EVENT_PATH = saved.event
    }
  }, 60000)

  test("a base list that cannot be read holds back approval like a head one, without an internal failure", async () => {
    await using tmp = await tmpdir({ git: true })
    const dir = tmp.path
    const g = (...a: string[]) => execFileSync("git", a, { cwd: dir }).toString().trim()
    // A fixed base branch name: the head branch `pr` must differ from it whatever `init.defaultBranch` is.
    g("branch", "-M", "fixture-base")
    const base = g("rev-parse", "--abbrev-ref", "HEAD")
    await fs.writeFile(path.join(dir, "dbt_project.yml"), "name: demo\nversion: '1'\nprofile: demo\n")
    await fs.mkdir(path.join(dir, "models"))
    await fs.mkdir(path.join(dir, "exports"))
    await fs.mkdir(path.join(dir, ".altimate"))
    await fs.writeFile(
      path.join(dir, ".altimate/review.yml"),
      'reviewers: [lineage_breakage]\nconsumerColumnLists:\n  - files: "exports/*.py"\n    pattern: "COLUMNS = \\\\[([^\\\\]]*)\\\\]"\n    model: m\n',
    )
    await fs.writeFile(path.join(dir, "models/m.sql"), "select 1 as id\n")
    await fs.writeFile(path.join(dir, "exports/m.py"), 'COLUMNS = ["id"]\n')
    g("add", "-A")
    g("commit", "-qm", "base")
    g("checkout", "-q", "-b", "pr")
    await fs.writeFile(path.join(dir, "models/m.sql"), "select 2 as id\n")
    g("add", "-A")
    g("commit", "-qm", "pr")
    spy = spyOn(Dispatcher, "call").mockImplementation((async () => ({ success: true, data: {} })) as any)
    // Reading the list file at the base fails; everything else reads as usual.
    const real = git.showAtRef
    const show = spyOn(git, "showAtRef").mockImplementation((async (cwd: string, ref: string, rel: string) => {
      if (rel === "exports/m.py") throw new Error("object file is empty")
      return real(cwd, ref, rel)
    }) as any)
    const saved = { ref: process.env.GITHUB_BASE_REF, event: process.env.GITHUB_EVENT_PATH }
    process.env.GITHUB_BASE_REF = base
    delete process.env.GITHUB_EVENT_PATH
    try {
      const env = await reviewPullRequest({ cwd: dir, head: "pr", noAi: true })
      expect(env.engineErrors).toEqual([
        expect.objectContaining({ method: "consumerColumnLists.base.read", category: "file_unreadable", count: 1 }),
      ])
      expect(JSON.stringify(env)).not.toContain("object file is empty")
      expect(env.verdict).not.toBe("APPROVE")
      expect(env.internalFailure).toBeUndefined()
      expect(env.scope?.unverified).toContainEqual(expect.objectContaining({ path: ".altimate/review.yml", kind: "abstained" }))
    } finally {
      show.mockRestore()
      if (saved.ref === undefined) delete process.env.GITHUB_BASE_REF
      else process.env.GITHUB_BASE_REF = saved.ref
      if (saved.event !== undefined) process.env.GITHUB_EVENT_PATH = saved.event
    }
  }, 60000)
})

function loaded(lists: ConsumerColumnList[]): ConsumerListLoad {
  return { lists, errors: [], invalid: [] }
}

describe("unit tests that cannot exercise the model", () => {
  const file = { path: "models/marts/_fct.yml", status: "modified" as const }
  const yml = (expectRows: string) => `unit_tests:
  - name: t1
    model: fct
    given:
      - input: ref('a')
        rows: []
      - input: this
        rows: []
    expect:
      rows: ${expectRows}
`
  test("all inputs empty and nothing expected: cannot fail", () => {
    const [f] = detectUnitTestFixtures(file, undefined, yml("[]"))
    expect(f.title).toContain("doesn't exercise the model")
    expect(f.severity).toBe("suggestion")
  })

  test("a null `given` entry (valid YAML) is skipped, not a crash", () => {
    const doc = `unit_tests:
  - name: t1
    model: fct
    given: [null]
    expect:
      rows: []
`
    expect(detectUnitTestFixtures(file, undefined, doc)).toEqual([])
  })

  test("all inputs empty but rows expected", () => {
    const [f] = detectUnitTestFixtures(file, undefined, yml("\n        - {id: 1}"))
    expect(f.title).toContain("expects rows from empty inputs")
  })

  test("an empty `this` next to a populated input is fine; unchanged tests are skipped", () => {
    const ok = `unit_tests:
  - name: t1
    model: fct
    given:
      - input: ref('a')
        rows:
          - {id: 1}
      - input: this
        rows: []
    expect:
      rows:
        - {id: 1}
`
    expect(detectUnitTestFixtures(file, undefined, ok)).toHaveLength(0)
    expect(detectUnitTestFixtures(file, yml("[]"), yml("[]"))).toHaveLength(0)
  })

  test("unit tests are keyed by model and name: the same name on two models is two tests", () => {
    const doc = (rowsB: string) => `unit_tests:
  - name: t1
    model: a
    given:
      - input: ref('x')
        rows: []
    expect:
      rows: []
  - name: t1
    model: b
    given:
      - input: ref('x')
        rows: ${rowsB}
    expect:
      rows: []
`
    const fs1 = detectUnitTestFixtures(file, undefined, doc("[{id: 1}]"))
    expect(fs1.map((f) => f.model)).toEqual(["a"])
    // Only b's test changed: a's is unchanged and not reported again.
    expect(detectUnitTestFixtures(file, doc("[{id: 1}]"), doc("[]")).map((f) => f.model)).toEqual(["b"])
  })

  test("a number or boolean `model` is read as text, not a crash", () => {
    const doc = "unit_tests:\n  - name: t1\n    model: 42\n    given:\n      - input: ref('a')\n        rows: []\n    expect:\n      rows: []\n"
    expect(detectUnitTestFixtures(file, undefined, doc).map((f) => f.title)).toEqual(["`42`: unit test `t1` doesn't exercise the model"])
  })

  test("a modified schema file whose base cannot be read gets no unit-test finding; it is reported as unreadable", async () => {
    const env = await runReview({
      changedFiles: [{ path: "models/marts/_fct.yml", status: "modified", diff: "+  - name: t1\n" }],
      config: { ...DEFAULT_REVIEW_CONFIG },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: fakeRunner(),
      getContent: async (_f, side) => (side === "old" ? undefined : yml("[]")),
    })
    expect(env.findings.some((f) => f.title.includes("unit test"))).toBe(false)
    expect(env.scope?.unverified).toContainEqual(expect.objectContaining({ path: "models/marts/_fct.yml", kind: "failed" }))
  })

  test("a test or model name with a backtick, a line break or @ stays inside one code span", () => {
    const name = ["t", "`", "\n\n@", "someone ping"].join("")
    const model = ["fct @", "team"].join("")
    const doc = `unit_tests:\n  - name: ${JSON.stringify(name)}\n    model: ${JSON.stringify(model)}\n    given:\n      - input: ref('a')\n        rows: []\n    expect:\n      rows: []\n`
    const [f] = detectUnitTestFixtures(file, undefined, doc)
    expect(f.title).toBe("`fct @team`: unit test ``t` @someone ping`` doesn't exercise the model")
    expect(f.title).not.toContain("\n")
  })
})

describe("adapters the dialect map lacks", () => {
  const writeManifest = async (dir: string, adapter: string) => {
    const p = path.join(dir, `${adapter}.json`)
    await fs.writeFile(p, JSON.stringify({ metadata: { adapter_type: adapter }, nodes: {} }))
    return p
  }
  const division = (dialect: string) =>
    evaluateCatalog({ path: "models/m.sql", status: "modified" }, "select 7 / 2 as r", ["select 7 / 2 as r"], [], DEFAULT_RUBRIC, {
      dialect,
      dialectKnown: true,
    }).find((f) => f.title.includes("integer division"))

  test("clickhouse maps to its dialect and gets its capability", async () => {
    await using tmp = await tmpdir()
    expect(await detectDialect(await writeManifest(tmp.path, "clickhouse"))).toBe("clickhouse")
    expect(capabilityFor("clickhouse")).toBeDefined()
    expect(division("clickhouse")?.body).toContain("returns a decimal on clickhouse")
  })

  test("an unmapped adapter is still a known dialect; only the capability gate is skipped", async () => {
    await using tmp = await tmpdir()
    expect(await detectDialect(await writeManifest(tmp.path, "materialize"))).toBe("materialize")
    expect(capabilityFor("materialize")).toBeUndefined()
    // The generic advice, as without a capability entry.
    expect(division("materialize")?.body).toContain("returns 3, not 3.5")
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

  const cfg = { files: "loaders/**", pattern: "COLS = \\[([^\\]]*)\\]", model: "fct" }
  async function repoWithList() {
    const tmp = await tmpdir()
    await exec("git", ["init", "-q", "-b", "main"], { cwd: tmp.path })
    await fs.mkdir(path.join(tmp.path, "loaders"), { recursive: true })
    await fs.writeFile(path.join(tmp.path, "loaders", "a.py"), "COLS = [id]\n")
    await exec("git", ["add", "-A"], { cwd: tmp.path })
    return tmp
  }

  const kinds: Record<string, (m: string) => Promise<any>> = {
    "listing the list files fails (git)": async (m) => {
      await using tmp = await repoWithList()
      // git names the ref it cannot resolve in its error.
      const load = await loadConsumerLists({ configs: [cfg], gitRoot: tmp.path, head: `refs/heads/${m}`, read: async () => "" })
      expect(load.errors.map((e) => [e.method, e.category])).toEqual([["consumerColumnLists.listFiles", "file_unreadable"]])
      return review(undefined, { consumerLists: load })
    },
    "reading a list file fails": async (m) => {
      await using tmp = await repoWithList()
      const load = await loadConsumerLists({
        configs: [cfg],
        gitRoot: tmp.path,
        read: async () => {
          throw new Error(`fs said ${m}`)
        },
      })
      expect(load.errors.map((e) => [e.method, e.category])).toEqual([["consumerColumnLists.read", "file_unreadable"]])
      return review(undefined, { consumerLists: load })
    },
    "the manifest lookup for exposures and contracts fails": async (m) => {
      const spy = spyOn(manifestHelpers, "loadRawManifest").mockImplementation(() => {
        throw new Error(`manifest said ${m}`)
      })
      try {
        const r = createDispatcherRunner({ manifestPath: path.join(path.sep, "nonexistent", "manifest.json") })
        expect(await r.modelConsumers!("fct_orders")).toBeUndefined()
        return buildEnvelope({ findings: [], tier: "full", mode: "gate", engineErrors: r.failures!() })
      } finally {
        spy.mockRestore()
      }
    },
  }
  for (const [kind, run] of Object.entries(kinds))
    test(kind, async () => {
      const m = marker()
      const { env, log, events } = await captured(() => run(m))
      expect(env.engineErrors?.length).toBeGreaterThan(0)
      expect(env.internalFailure).toBeUndefined()
      expect(JSON.stringify(env)).not.toContain(m)
      expect(renderSummary(env)).not.toContain(m)
      expect(renderSummary(env, { maxChars: Infinity })).not.toContain(m)
      expect(events).not.toContain(m)
      // `events` is the JSON text of what telemetry received: the run's `review_run` event.
      expect(events).toContain('"review_run"')
      expect(log).toContain(m)
      expect(log).toMatch(/altimate review: (file_unreadable|engine_error) check=(consumerColumnLists\.\w+|modelConsumers)\b/)
    })
})

describe("dialect packs apply to their own engine", () => {
  const file = { path: "models/marts/fct_orders.sql", status: "added" as const }
  const sql = "select count(distinct user_id) from `proj`.`ds`.`events_fct`"
  const packs = (ctx?: { dialect: string; dialectKnown: boolean }) =>
    evaluateCatalog(file, sql, [sql], [], DEFAULT_RUBRIC, ctx)
      .map((f) => f.title)
      .filter((t) => /: (BigQuery|Snowflake|Redshift|Databricks):/.test(t))

  test("a DuckDB or Snowflake project gets no BigQuery advice", () => {
    expect(packs({ dialect: "duckdb", dialectKnown: true })).toEqual([])
    expect(packs({ dialect: "snowflake", dialectKnown: true })).toEqual([])
  })

  test("a BigQuery project, or an unknown engine, keeps it", () => {
    expect(packs({ dialect: "bigquery", dialectKnown: true }).length).toBeGreaterThan(0)
    expect(packs({ dialect: "snowflake", dialectKnown: false }).length).toBeGreaterThan(0)
    expect(packs().length).toBeGreaterThan(0)
  })
  test("Spark rules fire only on Databricks/Spark once the engine is known", () => {
    const line = "select to_date(order_date), explode(items) from t"
    const spark = (ctx?: { dialect: string; dialectKnown: boolean }) =>
      evaluateCatalog(file, line, [line], [], DEFAULT_RUBRIC, ctx)
        .map((f) => f.title)
        .filter((t) => /: Spark(\/Databricks)?:/.test(t))
    expect(spark({ dialect: "snowflake", dialectKnown: true })).toEqual([])
    expect(spark({ dialect: "postgres", dialectKnown: true })).toEqual([])
    expect(spark({ dialect: "databricks", dialectKnown: true })).toHaveLength(2)
    expect(spark({ dialect: "spark", dialectKnown: true })).toHaveLength(2)
    expect(spark()).toHaveLength(2)
  })
})

describe("consumer column lists: bounded scan", () => {
  test("a list file over the size cap, or past the time budget, is not scanned and is listed; the scan stays fast", async () => {
    await using tmp = await tmpdir()
    const gitc = (...a: string[]) => execFileSync("git", ["-c", "commit.gpgsign=false", ...a], { cwd: tmp.path, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } })
    await fs.mkdir(path.join(tmp.path, "loaders"), { recursive: true })
    // A quadratic shape for the documented pattern.
    const big = "COLUMNS=[a,".repeat(40_000)
    await fs.writeFile(path.join(tmp.path, "loaders/big.py"), big)
    await fs.writeFile(path.join(tmp.path, "loaders/small.py"), 'COLUMNS = ["id", "amount"]\n')
    gitc("init", "-q")
    gitc("add", "-A")
    gitc("commit", "-qm", "x")
    const read = async (p: string) => fs.readFile(path.join(tmp.path, p), "utf8")
    const configs = [{ files: "loaders/**", pattern: "COLUMNS\\s*=\\s*\\[([^\\]]*)\\]", model: "fct" }]
    const t0 = Date.now()
    const load = await loadConsumerLists({ configs, gitRoot: tmp.path, read })
    expect(Date.now() - t0).toBeLessThan(5_000)
    expect(load.lists.map((l) => [l.path, l.columns])).toEqual([["loaders/small.py", ["id", "amount"]]])
    expect(load.invalid).toEqual(["entry 1: 1 matched file(s) over 128 KB were not scanned, so their lists were not checked"])
    expect(load.errors).toEqual([])
    const late = await loadConsumerLists({ configs, gitRoot: tmp.path, read, scanMs: -1 })
    expect(late.lists).toEqual([])
    expect(late.invalid).toEqual(["entry 1: 2 matched file(s) were not scanned within the time budget, so their lists were not checked"])
  }, 30_000)
})
