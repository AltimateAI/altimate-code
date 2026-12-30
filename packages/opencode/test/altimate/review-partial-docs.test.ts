import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test"
import { writeFileSync } from "node:fs"
import path from "node:path"
import { createDispatcherRunner } from "../../src/altimate/review/runner"
import { registerAll } from "../../src/altimate/native/altimate-core"
import { Dispatcher } from "../../src/altimate/native"
import { runReview, UNRESOLVED_COLUMNS_REASON } from "../../src/altimate/review/orchestrate"
import { DEFAULT_REVIEW_CONFIG } from "../../src/altimate/review/config"
import { DEFAULT_RUBRIC } from "../../src/altimate/review/rubric"
import { tmpdir } from "../fixture/fixture"
import { reviewPair } from "./fixtures/review-gate-pairs"

const ROOT = path.resolve(import.meta.dir, "../..")

// "Column not found" against an upstream model whose yml documents only some of
// its columns, with the real engine. Without catalog.json the column lists come
// from each upstream model's SQL; yml alone never counts as complete.

const STG_SQL = "select id as order_id, user_id as customer_id, status from analytics.raw_shop.orders"
const STG_RAW = "select id as order_id, user_id as customer_id, status from {{ source('shop', 'orders') }}"
const STAR_SQL = "select * from analytics.raw_shop.orders"
const ALL_DOCS = ["order_id", "customer_id", "status"]
const CATALOG = {
  tables: {
    "analytics.dbt.stg_orders": {
      columns: ["order_id", "customer_id", "status"].map((name) => ({ name, type: "integer" })),
    },
  },
  version: "1",
}

interface Upstream {
  /** yml-documented columns. */
  docs: string[]
  compiled?: string
  raw?: string
  /** Read through `source()` instead of `ref()`. */
  source?: boolean
}

function writeManifest(dir: string, up: Upstream): string {
  const columns = Object.fromEntries(up.docs.map((name) => [name, { name, data_type: "integer" }]))
  const manifestPath = path.join(dir, "manifest.json")
  const stg = up.source
    ? {}
    : {
        "model.demo.stg_orders": {
          resource_type: "model",
          name: "stg_orders",
          schema: "dbt",
          database: "analytics",
          language: "sql",
          depends_on: { nodes: [] },
          columns,
          ...(up.raw ? { raw_code: up.raw } : {}),
          ...(up.compiled ? { compiled_code: up.compiled } : {}),
        },
      }
  const sources = up.source
    ? {
        "source.demo.shop.stg_orders": {
          resource_type: "source",
          name: "stg_orders",
          source_name: "shop",
          schema: "dbt",
          database: "analytics",
          columns,
        },
      }
    : {}
  writeFileSync(manifestPath, JSON.stringify({ metadata: { adapter_type: "duckdb" }, nodes: stg, sources }))
  return manifestPath
}

const childSql = (col: string) => `select o.order_id, o.${col} from analytics.dbt.stg_orders as o`

beforeAll(() => {
  process.env.ALTIMATE_TELEMETRY_DISABLED = "true"
  registerAll()
})
afterAll(() => {
  delete process.env.ALTIMATE_TELEMETRY_DISABLED
})

let spy: ReturnType<typeof spyOn> | undefined
afterEach(() => {
  spy?.mockRestore()
  spy = undefined
})

describe("validate: missing columns against partially documented upstream models", () => {
  const cases: Array<{
    name: string
    up: Upstream
    catalog?: boolean
    column: string
    reported: boolean
    unresolved?: boolean
  }> = [
    {
      name: "complete docs, a column the upstream lacks: reported",
      up: { docs: ALL_DOCS, compiled: STG_SQL },
      column: "nope",
      reported: true,
    },
    {
      name: "partial docs, an undocumented column the upstream selects: not reported",
      up: { docs: ["order_id"], compiled: STG_SQL },
      column: "customer_id",
      reported: false,
    },
    {
      name: "partial docs, a column absent from the upstream SQL: reported",
      up: { docs: ["order_id"], compiled: STG_SQL },
      column: "nope",
      reported: true,
    },
    {
      name: "partial docs, read from the raw SQL when nothing is compiled: not reported",
      up: { docs: ["order_id"], raw: STG_RAW },
      column: "customer_id",
      reported: false,
    },
    {
      name: "partial docs, raw SQL, a column absent from it: reported",
      up: { docs: ["order_id"], raw: STG_RAW },
      column: "nope",
      reported: true,
    },
    {
      name: "catalog overrides partial docs: an undocumented column is not reported",
      up: { docs: ["order_id"] },
      catalog: true,
      column: "customer_id",
      reported: false,
    },
    {
      name: "catalog: a column absent from it is reported",
      up: { docs: ["order_id"] },
      catalog: true,
      column: "nope",
      reported: true,
    },
    {
      name: "upstream `select *` over a source: not reported, columns not checked",
      up: { docs: ["order_id"], compiled: STAR_SQL },
      column: "customer_id",
      reported: false,
      unresolved: true,
    },
    {
      name: "upstream with no SQL in the manifest: not reported, columns not checked",
      up: { docs: ["order_id"] },
      column: "nope",
      reported: false,
      unresolved: true,
    },
    {
      name: "a source documented in part: not reported, columns not checked",
      up: { docs: ["order_id"], source: true },
      column: "customer_id",
      reported: false,
      unresolved: true,
    },
  ]
  for (const c of cases)
    test(c.name, async () => {
      await using tmp = await tmpdir()
      const runner = createDispatcherRunner({
        manifestPath: writeManifest(tmp.path, c.up),
        ...(c.catalog ? { schemaContext: CATALOG } : {}),
      })
      const res = await runner.check(childSql(c.column), "duckdb")
      const validate = (res.issues ?? []).filter((i) => i.rule === "validate").map((i) => i.message)
      expect(validate).toEqual(c.reported ? [`Column '${c.column}' not found in table 'o'`] : [])
      expect(!!res.unresolvedColumns).toBe(!!c.unresolved)
      expect(res.faulted).toBeUndefined()
      expect(runner.failures?.()).toEqual([])
    })

  test("a failed second check is an engine error and leaves the columns unchecked", async () => {
    await using tmp = await tmpdir()
    const real = Dispatcher.call
    let calls = 0
    spy = spyOn(Dispatcher, "call").mockImplementation((async (method: string, params: any, ctx: any) => {
      if (method === "altimate_core.check" && ++calls === 2) throw new Error("engine exploded")
      return real(method as any, params, ctx)
    }) as any)
    const runner = createDispatcherRunner({
      manifestPath: writeManifest(tmp.path, { docs: ["order_id"], compiled: STG_SQL }),
    })
    const res = await runner.check(childSql("customer_id"), "duckdb")
    expect(calls).toBe(2)
    expect((res.issues ?? []).filter((i) => i.rule === "validate")).toEqual([])
    expect(res.unresolvedColumns).toBe(true)
    expect(res.faulted).toBe(true)
    expect(runner.failures?.().map((f) => f.method)).toEqual(["check"])
  })
})

describe("validate: a planner error over a column read from SQL", () => {
  // `amount` is selected by the upstream but not documented, so the second check
  // types it as text: `sum(amount)` can stop that run before it checks columns.
  const STG_AMOUNT = "select id as order_id, user_id as customer_id, status, amount from analytics.raw_shop.orders"
  const DOCS = ["order_id", "customer_id", "status"]
  const check = async (sql: string) => {
    await using tmp = await tmpdir()
    const runner = createDispatcherRunner({
      manifestPath: writeManifest(tmp.path, { docs: DOCS, compiled: STG_AMOUNT }),
    })
    const res = await runner.check(sql, "duckdb")
    expect(res.faulted).toBeUndefined()
    expect(runner.failures?.()).toEqual([])
    return {
      validate: (res.issues ?? []).filter((i) => i.rule === "validate").map((i) => i.message),
      unresolved: !!res.unresolvedColumns,
    }
  }

  test("a typo after a sum in a CTE is listed as not checked, never clean", async () => {
    const res = await check(
      "with a as (select customer_id, sum(amount) as rev from analytics.dbt.stg_orders group by 1) select a.customer_id, a.revv from a",
    )
    expect(res).toEqual({ validate: [], unresolved: true })
  })

  test("a typo with no planner error is still reported", async () => {
    expect(await check("select o.customer_id, o.statsu from analytics.dbt.stg_orders o")).toEqual({
      validate: ["Column 'statsu' not found in table 'o'"],
      unresolved: false,
    })
  })

  test("a typo next to arithmetic or a sum over the untyped column is still reported", async () => {
    for (const sql of [
      "select o.customer_id, sum(o.amount) as rev, max(o.statsu) as s from analytics.dbt.stg_orders o group by o.customer_id",
      "select o.customer_id, max(o.statsu) as s, sum(o.amount) as rev from analytics.dbt.stg_orders o group by o.customer_id",
      "select o.amount + 1 as a1, o.statsu from analytics.dbt.stg_orders o",
    ]) {
      expect([sql, await check(sql)]).toEqual([sql, { validate: ["Column 'statsu' not found in table 'o'"], unresolved: false }])
    }
  })

  test("end to end: the model is listed as not fully verified instead of passing clean", async () => {
    const STG =
      "select\n    id as order_id,\n    user_id as customer_id,\n    status,\n    amount\nfrom {{ source('shop', 'orders') }}\n"
    const YML =
      "version: 2\nmodels:\n  - name: stg_orders\n    columns:\n      - name: order_id\n        data_type: integer\n      - name: customer_id\n        data_type: integer\n      - name: status\n        data_type: varchar\n"
    const MART = (c: string) =>
      `{{ config(materialized='table') }}\n\nwith rev as (\n    select customer_id, sum(amount) as revenue\n    from {{ ref('stg_orders') }}\n    group by customer_id\n)\nselect\n    customer_id,\n    ${c}\nfrom rev\n`
    const { env } = await reviewPair(ROOT, {
      base: { "models/staging/stg_orders.sql": STG, "models/schema.yml": YML, "models/marts/r0.sql": MART("revenue") },
      head: { "models/marts/r0.sql": MART("revenu") },
    })
    expect(
      (env.scope?.unverified ?? []).filter((u: any) => u.reason === UNRESOLVED_COLUMNS_REASON).map((u: any) => u.path),
    ).toEqual(["models/marts/r0.sql"])
    expect(env.engineErrors ?? []).toEqual([])
  }, 60_000)
})

describe("validate: other errors from the check against SQL-read columns", () => {
  // Each upstream documents some columns in yml; the others are read from its
  // SQL and have no type.
  const models: Record<string, { docs: string[]; compiled: string }> = {
    stg_orders: {
      docs: ["order_id", "customer_id", "status"],
      compiled: "select id as order_id, user_id as customer_id, status, amount from analytics.raw_shop.orders",
    },
    a: { docs: ["id"], compiled: "select id, x from analytics.raw_shop.a" },
    b: { docs: ["id"], compiled: "select id, x, y from analytics.raw_shop.b" },
  }
  const check = async (sql: string) => {
    await using tmp = await tmpdir()
    const manifestPath = path.join(tmp.path, "manifest.json")
    const nodes = Object.fromEntries(
      Object.entries(models).map(([name, m]) => [
        `model.demo.${name}`,
        {
          resource_type: "model",
          name,
          schema: "dbt",
          database: "analytics",
          language: "sql",
          depends_on: { nodes: [] },
          columns: Object.fromEntries(m.docs.map((c) => [c, { name: c, data_type: c === "status" ? "varchar" : "integer" }])),
          compiled_code: m.compiled,
        },
      ]),
    )
    writeFileSync(manifestPath, JSON.stringify({ metadata: { adapter_type: "duckdb" }, nodes, sources: {} }))
    const runner = createDispatcherRunner({ manifestPath })
    const res = await runner.check(sql, "duckdb")
    expect(res.faulted).toBeUndefined()
    expect(runner.failures?.()).toEqual([])
    return {
      validate: (res.issues ?? []).filter((i) => i.rule === "validate").map((i) => i.message),
      unresolved: !!res.unresolvedColumns,
    }
  }

  test("query errors the missing types do not explain are reported, not listed as not checked", async () => {
    for (const [sql, message] of [
      [
        "select o.customer_id, o.amount, count(*) as n from analytics.dbt.stg_orders o group by o.customer_id",
        /^Error during planning: Projection references non-aggregate values: Expression o\.amount could not be resolved/,
      ],
      ["select x from analytics.dbt.a join analytics.dbt.b using (id)", /^Ambiguous reference to unqualified field 'x'$/],
      [
        "select order_id, amount from analytics.dbt.stg_orders union all select order_id from analytics.dbt.stg_orders",
        /^Error during planning: UNION queries have different number of columns$/,
      ],
    ] as const) {
      const res = await check(sql)
      expect([sql, res.unresolved, res.validate.length]).toEqual([sql, false, 1])
      expect(res.validate[0]).toMatch(message)
    }
  })

  test("a type error over an untyped column stays not checked, even next to a GROUP BY bug", async () => {
    expect(
      await check(
        "select o.customer_id, o.status, sum(o.amount) as r from analytics.dbt.stg_orders o group by o.customer_id",
      ),
    ).toEqual({ validate: [], unresolved: true })
  })

  const PIVOT =
    "with c as (select order_id, status, amount from analytics.dbt.stg_orders), p as (select * from c pivot (sum(amount) for status in ('a', 'b'))) select * from p"

  test("an engine gap is passed on as the engine's error, not listed as not checked", async () => {
    const res = await check(PIVOT)
    expect(res.unresolved).toBe(false)
    expect(res.validate.map((m) => m.startsWith("This feature is not implemented"))).toEqual([true])
  })

  test("end to end: an engine gap holds back approval as an engine error", async () => {
    await using tmp = await tmpdir()
    const manifestPath = path.join(tmp.path, "manifest.json")
    writeFileSync(
      manifestPath,
      JSON.stringify({
        metadata: { adapter_type: "duckdb" },
        sources: {},
        nodes: {
          "model.demo.stg_orders": {
            resource_type: "model",
            name: "stg_orders",
            schema: "dbt",
            database: "analytics",
            language: "sql",
            depends_on: { nodes: [] },
            columns: { order_id: { name: "order_id", data_type: "integer" }, status: { name: "status", data_type: "varchar" } },
            compiled_code: models.stg_orders.compiled,
          },
        },
      }),
    )
    const env = await runReview({
      changedFiles: [{ path: "models/marts/p.sql", status: "added", diff: "@@ -0,0 +1 @@\n+" + PIVOT }],
      config: { ...structuredClone(DEFAULT_REVIEW_CONFIG), dialect: "duckdb", ai: false },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: createDispatcherRunner({ manifestPath }),
      getContent: async (_p: string, side: "old" | "new") => (side === "new" ? PIVOT : undefined),
      getCompiled: async (_p: string, side: "old" | "new") => (side === "new" ? PIVOT : undefined),
      isDisabledModel: () => false,
      generatedAt: "2026-12-10T00:00:00Z",
      dialectKnown: true,
      aiDisabledReason: "disabled by --no-ai",
    } as any)
    expect((env.engineErrors ?? []).length).toBeGreaterThan(0)
    expect(env.verdict).not.toBe("APPROVE")
    expect((env.scope?.unverified ?? []).filter((u: any) => u.reason === UNRESOLVED_COLUMNS_REASON)).toEqual([])
  })
})

describe("validate: an upstream with only raw SQL whose columns depend on Jinja", () => {
  // A `dbt parse` manifest has no compiled SQL; the raw template is read
  // without rendering, so a list that a tag can change at any depth is unknown.
  const RAW = "analytics.raw_shop.orders"
  const conditional: Record<string, string> = {
    "an `if` inside a CTE's SELECT list": `with c as (\n  select order_id {% if false %}, extra{% endif %} from ${RAW}\n)\nselect * from c`,
    "a `for` loop inside a CTE's SELECT list": `with c as (\n  select order_id {% for x in ['extra'] %}, {{ x }}{% endfor %} from ${RAW}\n)\nselect * from c`,
    "a macro call inside a CTE's SELECT list": `with c as (\n  select order_id, {{ extra_columns() }} from ${RAW}\n)\nselect * from c`,
    "an `if` around a whole CTE": `with c as (select order_id from ${RAW})\n{% if var('x') %}, d as (select order_id, extra from ${RAW}){% endif %}\nselect * from c`,
    "an `if` around a join": `with c as (select order_id from ${RAW}), d as (select order_id, extra from ${RAW})\nselect * from c {% if var('x') %} join d using (order_id) {% endif %}`,
    "an `if` inside a subquery's SELECT list": `select s.order_id, s.extra from (select order_id {% if false %}, extra{% endif %} from ${RAW}) s`,
    "an `if` inside a set operation's branch": `with c as (select order_id, extra from ${RAW} union all select order_id {% if x %}, extra{% endif %} from ${RAW}) select * from c`,
    ...Object.fromEntries(
      ['"from"', '"order"', '"group"', "`from`", "[from]"].map((alias) => [
        `an \`if\` after a column aliased ${alias}`,
        `select order_id, id as ${alias}\n{% if false %}, extra{% endif %}\nfrom ${RAW}`,
      ]),
    ),
  }

  for (const [name, raw] of Object.entries(conditional))
    test(`${name}: listed as not checked, never clean`, async () => {
      await using tmp = await tmpdir()
      const runner = createDispatcherRunner({ manifestPath: writeManifest(tmp.path, { docs: ["order_id"], raw }) })
      const res = await runner.check(childSql("extra"), "duckdb")
      expect((res.issues ?? []).filter((i) => i.rule === "validate")).toEqual([])
      expect(res.unresolvedColumns).toBe(true)
      // An abstention, not an engine failure (which also leaves the columns unchecked).
      expect(res.faulted).toBeUndefined()
      expect(runner.failures?.()).toEqual([])
    })

  const CHAIN = `{{ config(materialized='table') }}\nwith src as (select id, user_id from {{ source('shop', 'orders') }}),\nrenamed as (select id as order_id, user_id as customer_id from src)\nselect * from renamed\n{% if is_incremental() %} where order_id > (select max(order_id) from {{ this }}) {% endif %}`

  test("an unconditional raw CTE chain still gives a complete list", async () => {
    for (const [column, reported] of [
      ["customer_id", false],
      ["nope", true],
    ] as const) {
      await using tmp = await tmpdir()
      const runner = createDispatcherRunner({ manifestPath: writeManifest(tmp.path, { docs: ["order_id"], raw: CHAIN }) })
      const res = await runner.check(childSql(column), "duckdb")
      expect((res.issues ?? []).filter((i) => i.rule === "validate").map((i) => i.message)).toEqual(
        reported ? [`Column '${column}' not found in table 'o'`] : [],
      )
      expect(!!res.unresolvedColumns).toBe(false)
    }
  })

  test("end to end: a conditional column in a raw CTE lists the model as not fully verified", async () => {
    await using tmp = await tmpdir()
    const FCT = childSql("extra") + "\n"
    const env = await runReview({
      changedFiles: [{ path: "models/marts/fct_orders.sql", status: "added", diff: "@@ -0,0 +1 @@\n+" + FCT }],
      config: { ...structuredClone(DEFAULT_REVIEW_CONFIG), dialect: "duckdb", ai: false },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: createDispatcherRunner({
        manifestPath: writeManifest(tmp.path, { docs: ["order_id"], raw: conditional["an `if` inside a CTE's SELECT list"] }),
      }),
      getContent: async (_p: string, side: "old" | "new") => (side === "new" ? FCT : undefined),
      getCompiled: async (_p: string, side: "old" | "new") => (side === "new" ? FCT : undefined),
      isDisabledModel: () => false,
      generatedAt: "2026-12-10T00:00:00Z",
      dialectKnown: true,
      aiDisabledReason: "disabled by --no-ai",
    } as any)
    expect(env.findings.filter((f) => f.title === "fct_orders: validate")).toEqual([])
    expect(
      (env.scope?.unverified ?? []).filter((u: any) => u.reason === UNRESOLVED_COLUMNS_REASON).map((u: any) => u.path),
    ).toEqual(["models/marts/fct_orders.sql"])
    expect(env.engineErrors ?? []).toEqual([])
  })
})

describe("review of a model reading a partially documented upstream", () => {
  const FCT = "select o.order_id, o.customer_id from analytics.dbt.stg_orders as o\n"
  const review = async (up: Upstream) => {
    await using tmp = await tmpdir()
    return await runReview({
      changedFiles: [{ path: "models/marts/fct_orders.sql", status: "added", diff: "@@ -0,0 +1 @@\n+" + FCT }],
      config: { ...structuredClone(DEFAULT_REVIEW_CONFIG), dialect: "duckdb", ai: false },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: createDispatcherRunner({ manifestPath: writeManifest(tmp.path, up) }),
      getContent: async (_p: string, side: "old" | "new") => (side === "new" ? FCT : undefined),
      getCompiled: async (_p: string, side: "old" | "new") => (side === "new" ? FCT : undefined),
      isDisabledModel: () => false,
      generatedAt: "2026-12-10T00:00:00Z",
      dialectKnown: true,
      aiDisabledReason: "disabled by --no-ai",
    } as any)
  }

  test("an undocumented column the upstream selects is no finding", async () => {
    const env = await review({ docs: ["order_id"], compiled: STG_SQL })
    expect(env.findings.filter((f) => f.title === "fct_orders: validate")).toEqual([])
    expect(env.scope?.unverified ?? []).toEqual([])
  })

  test("an upstream whose columns are not known lists the model as not fully verified", async () => {
    const env = await review({ docs: ["order_id"], compiled: STAR_SQL })
    expect(env.findings.filter((f) => f.title === "fct_orders: validate")).toEqual([])
    expect(
      (env.scope?.unverified ?? []).filter((u: any) => u.reason === UNRESOLVED_COLUMNS_REASON).map((u: any) => u.path),
    ).toEqual(["models/marts/fct_orders.sql"])
  })
})

describe("validate: upstream models the column lists cannot name safely", () => {
  const node = (name: string, compiled: string, docs: string[], extra: Record<string, unknown> = {}) => ({
    resource_type: "model",
    name,
    schema: "dbt",
    database: "analytics",
    language: "sql",
    depends_on: { nodes: [] },
    columns: Object.fromEntries(docs.map((c) => [c, { name: c, data_type: "integer" }])),
    compiled_code: compiled,
    ...extra,
  })
  const check = async (nodes: Record<string, unknown>, sql: string, dialect: string) => {
    await using tmp = await tmpdir()
    const manifestPath = path.join(tmp.path, "manifest.json")
    writeFileSync(manifestPath, JSON.stringify({ metadata: { adapter_type: dialect }, nodes, sources: {} }))
    const runner = createDispatcherRunner({ manifestPath })
    const res = await runner.check(sql, dialect)
    expect(res.faulted).toBeUndefined()
    expect(runner.failures?.()).toEqual([])
    return {
      validate: (res.issues ?? []).filter((i) => i.rule === "validate").map((i) => i.message),
      unresolved: !!res.unresolvedColumns,
    }
  }

  test("a model with several versions is listed as not checked, never cleared by another version's columns", async () => {
    // v1 is the `orders` relation and has no `extra`; v2 (`orders_v2`) does.
    const nodes = {
      "model.demo.orders.v1": node("orders", "select id as order_id from analytics.raw_shop.orders", ["order_id"], { version: 1, alias: "orders" }),
      "model.demo.orders.v2": node("orders", "select id as order_id, extra from analytics.raw_shop.orders", ["order_id"], {
        version: 2,
        alias: "orders_v2",
      }),
    }
    expect(await check(nodes, "select o.order_id, o.extra from analytics.dbt.orders as o", "duckdb")).toEqual({
      validate: [],
      unresolved: true,
    })
  })

  const QUOTED = 'select id as order_id, value as "CustomerID" from analytics.raw_shop.orders'

  test("an undocumented quoted mixed-case output is listed as not checked, never matched in another case", async () => {
    const nodes = { "model.demo.stg_orders": node("stg_orders", QUOTED, ["order_id"]) }
    for (const column of ['"customerid"', '"CustomerID"']) {
      expect([column, await check(nodes, `select o.order_id, o.${column} from analytics.dbt.stg_orders as o`, "postgres")]).toEqual([
        column,
        { validate: [], unresolved: true },
      ])
    }
  })

  test("a documented quoted mixed-case output is checked with its documented spelling", async () => {
    const nodes = { "model.demo.stg_orders": node("stg_orders", QUOTED, ["order_id", "CustomerID"]) }
    expect(await check(nodes, 'select o.order_id, o."CustomerID", o.extra from analytics.dbt.stg_orders as o', "postgres")).toEqual({
      validate: ["Column 'extra' not found in table 'o'"],
      unresolved: false,
    })
  })
})
