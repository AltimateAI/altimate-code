import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ENGINE, MAX_ANSWER_COLUMNS, columnAnswer, describeAnswer, type ColumnAnswer } from "../../src/altimate/native/dbt/column-answer"
import { columnReach, namesColumn } from "../../src/altimate/native/dbt/column-reach"
import { dbtLineage } from "../../src/altimate/native/dbt/lineage"
import { castColumn, clearLineageCaches, engineMade, everySelectItems, hasNestedWith, howOf, itemName, quotingIsClear, relationUse, selectItems, shapeFlags, starQualifier, stripAggFilter, stripSql, warehouseNames } from "../../src/altimate/native/dbt/project-lineage"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  clearLineageCaches()
})

const model = (
  name: string,
  deps: string[],
  sql: string,
  columns: string[] = [],
  extra: Record<string, unknown> = {},
) => ({
  resource_type: "model",
  unique_id: `model.shop.${name}`,
  name,
  alias: name,
  database: "shop",
  schema: "main",
  original_file_path: `models/marts/${name}.sql`,
  depends_on: { nodes: deps.map((d) => (d.includes(".") ? d : `model.shop.${d}`)) },
  config: { materialized: "table" },
  compiled_code: sql,
  columns: Object.fromEntries(columns.map((c) => [c, { name: c, data_type: "double" }])),
  ...extra,
})

const source = (name: string, columns: string[]) => ({
  resource_type: "source",
  unique_id: `source.shop.raw.${name}`,
  name,
  identifier: name,
  database: "shop",
  schema: "raw",
  columns: Object.fromEntries(columns.map((c) => [c, { name: c }])),
})

const T = (name: string) => `shop.main.${name}`

// fct_orders.revenue (renamed from stg_orders.amount) is:
// - summed under a FILTER into fct_daily.paid_revenue,
// - renamed and calculated by mart_ltv (an enforced contract), then passed through a CTE by rpt_ltv,
// - only filtered on by rpt_big_orders (whose child may carry it),
// - read by rpt_nested through a WITH inside a CTE (unresolved; its child may carry it),
// - never read by rpt_counts (not traced).
function shop() {
  const nodes: Record<string, any> = {
    "model.shop.stg_orders": model(
      "stg_orders",
      ["source.shop.raw.orders"],
      "select order_id, customer_id, amount, status from shop.raw.orders",
    ),
    "model.shop.fct_orders": model(
      "fct_orders",
      ["stg_orders"],
      `select order_id, customer_id, amount as revenue, status from ${T("stg_orders")}`,
      ["order_id", "revenue"],
    ),
    "model.shop.fct_daily": model(
      "fct_daily",
      ["fct_orders"],
      `select customer_id, sum(revenue) filter (where status = 'paid') as paid_revenue, count(*) as orders from ${T("fct_orders")} group by customer_id`,
    ),
    "model.shop.mart_ltv": model(
      "mart_ltv",
      ["fct_orders"],
      `select order_id, revenue as ltv, revenue * 2 as double_rev from ${T("fct_orders")}`,
      [],
      { config: { materialized: "table", contract: { enforced: true } } },
    ),
    "model.shop.rpt_ltv": model(
      "rpt_ltv",
      ["mart_ltv"],
      `with x as (select order_id, ltv from ${T("mart_ltv")}) select order_id, ltv from x`,
    ),
    "model.shop.rpt_big_orders": model(
      "rpt_big_orders",
      ["fct_orders"],
      `select order_id from ${T("fct_orders")} where revenue > 100`,
    ),
    "model.shop.rpt_big_child": model(
      "rpt_big_child",
      ["rpt_big_orders"],
      `select order_id from ${T("rpt_big_orders")}`,
    ),
    "model.shop.rpt_counts": model(
      "rpt_counts",
      ["fct_orders"],
      `select count(order_id) as orders from ${T("fct_orders")}`,
    ),
    "model.shop.rpt_nested": model(
      "rpt_nested",
      ["fct_orders"],
      `with a as (with b as (select order_id, revenue from ${T("fct_orders")}) select order_id, revenue from b) select order_id, revenue from a`,
    ),
    "model.shop.rpt_nested_child": model(
      "rpt_nested_child",
      ["rpt_nested"],
      `select order_id, revenue from ${T("rpt_nested")}`,
    ),
    "test.shop.not_null_fct_orders_revenue": {
      resource_type: "test",
      depends_on: { nodes: ["model.shop.fct_orders"] },
    },
  }
  return {
    metadata: { adapter_type: "duckdb", generated_at: "2026-01-01T00:00:00Z" },
    nodes,
    sources: { "source.shop.raw.orders": source("orders", ["order_id", "customer_id", "amount", "status"]) },
    exposures: {
      "exposure.shop.ltv_board": {
        name: "ltv_board",
        label: "LTV board",
        depends_on: { nodes: ["model.shop.rpt_ltv"] },
      },
    },
  }
}

function write(manifest: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "column-answer-"))
  dirs.push(dir)
  mkdirSync(join(dir, "target"))
  const file = join(dir, "target", "manifest.json")
  writeFileSync(file, JSON.stringify(manifest))
  return file
}

const at = (a: ColumnAnswer, model: string, column: string) =>
  a.columns.findIndex((c) => a.nodes[c.model]!.name === model && c.column === column)
const col = (a: ColumnAnswer, model: string, column: string) => a.columns[at(a, model, column)]
const named = (a: ColumnAnswer, idx: number) => a.nodes[idx]!.name

describe("column answer: downstream", () => {
  test("follows the value through a rename, a calculation, an aggregate FILTER and a CTE", () => {
    const a = columnAnswer(write(shop()), "fct_orders", "revenue")
    const reached = a.columns
      .slice(1)
      .map((c) => `${a.nodes[c.model]!.name}.${c.column}`)
      .sort()
    expect(reached).toEqual(["fct_daily.paid_revenue", "mart_ltv.double_rev", "mart_ltv.ltv", "rpt_ltv.ltv"])
    expect(a.counts).toMatchObject({ columns: 4, models: 3, hops: 2, contracts: 1, ends: 3 })
  })

  test("an aggregate FILTER clause no longer hides the aggregate, and is flagged", () => {
    const a = columnAnswer(write(shop()), "fct_orders", "revenue")
    expect(at(a, "fct_daily", "paid_revenue")).toBeGreaterThan(0)
    expect(a.flags).toContainEqual({
      model: a.nodes.findIndex((n) => n.name === "fct_daily"),
      flag: "filter_rewritten",
    })
  })

  test("tiers: also reads, unresolved and what sits past them may carry it; so may the rest, as not traced", () => {
    const a = columnAnswer(write(shop()), "fct_orders", "revenue")
    expect(
      a.also_reads.map((r) => ({ name: named(a, r.model), columns: r.columns, downstream: r.downstream })),
    ).toEqual([{ name: "rpt_big_orders", columns: ["revenue"], downstream: 1 }])
    expect(a.unresolved.map((u) => [named(a, u.model), u.downstream])).toEqual([["rpt_nested", 1]])
    // value 3 + may carry 5 (rpt_big_orders, rpt_big_child, rpt_nested, rpt_nested_child, and rpt_counts, not traced)
    expect(a.counts).toMatchObject({ may_carry_models: 5, not_traced_models: 1, model_level: 8 })
    expect(a.may_carry).toContainEqual({ id: "model.shop.rpt_counts", name: "rpt_counts", reason: "not_traced" })
    // Every model past the edited one is in one of the two tiers.
    expect(a.counts.models + a.counts.may_carry_models).toBe(a.counts.model_level)
    expect(a.nodes.map((n) => n.name)).not.toContain("rpt_counts")
  })

  test("a WITH nested inside a CTE is unresolved with the reason, and flagged", () => {
    const a = columnAnswer(write(shop()), "fct_orders", "revenue")
    const nested = a.unresolved.find((u) => named(a, u.model) === "rpt_nested")!
    expect(nested.reason).toContain("WITH nested inside a CTE")
    expect(a.flags).toContainEqual({ model: nested.model, flag: "nested_with" })
    expect(at(a, "rpt_nested", "revenue")).toBe(-1)
  })

  test("a union all of select * over columns the engine can't see is unresolved", () => {
    const m = {
      metadata: { adapter_type: "duckdb" },
      sources: { "source.shop.raw.a": source("a", []), "source.shop.raw.b": source("b", []) },
      nodes: {
        "model.shop.m_a": model("m_a", ["source.shop.raw.a"], "select * from shop.raw.a"),
        "model.shop.m_b": model("m_b", ["source.shop.raw.b"], "select * from shop.raw.b"),
        "model.shop.m_union": model(
          "m_union",
          ["m_a", "m_b"],
          `select * from ${T("m_a")} union all select * from ${T("m_b")}`,
        ),
      },
    }
    const a = columnAnswer(write(m), "m_a", "id")
    expect(a.unresolved.map((u) => named(a, u.model))).toEqual(["m_union"])
    expect(a.unresolved[0]!.reason).toContain("traced no column")
    expect(a.counts).toMatchObject({ columns: 0, may_carry_models: 1, model_level: 1 })
  })

  test("an ephemeral focus's readers may carry it: their SQL names its parents' columns", () => {
    const m = {
      metadata: { adapter_type: "duckdb" },
      sources: {},
      nodes: {
        "model.shop.base": model("base", [], "select 1 as id, 2 as amount", ["id", "amount"]),
        "model.shop.eph": model("eph", ["base"], `select * from ${T("base")}`, ["id", "amount"], { config: { materialized: "ephemeral" } }),
        "model.shop.r_star": model("r_star", ["eph"], `with __dbt__cte__eph as (select * from ${T("base")}) select * from __dbt__cte__eph`),
      },
    }
    const a = columnAnswer(write(m), "eph", "amount")
    expect(a.may_carry.map((m) => [m.name, m.reason])).toEqual([["r_star", "ephemeral"]])
  })

  test("a reader the engine reads only in part, or whose columns it can't list, is unresolved", () => {
    // Snowflake path access the engine parses only in part (`::variant:`), in a filter and in an output.
    const m = {
      metadata: { adapter_type: "snowflake" },
      sources: {},
      nodes: {
        "model.shop.f": model("f", [], "select 1 as a, 2 as b", ["a", "b"]),
        "model.shop.r_filter": model("r_filter", ["f"], `select a from ${T("f")} where b::variant:ok::boolean`),
        "model.shop.r_value": model("r_value", ["f"], `select a, b::variant:path::string as c from ${T("f")}`),
        "model.shop.after_filter": model("after_filter", ["r_filter"], `select a from ${T("r_filter")}`),
      },
    }
    const a = columnAnswer(write(m), "f", "b")
    expect(a.may_carry.map((one) => [one.name, one.reason])).toEqual([["after_filter", "below"], ["r_filter", "read_in_part"]])
    expect(a.unresolved.map((u) => named(a, u.model)).sort()).toEqual(["r_filter", "r_value"])
    expect(a.unresolved.every((u) => u.reason.length > 0)).toBe(true)
    // What the engine did trace still stands.
    expect(a.columns.map((c) => `${named(a, c.model)}.${c.column}`)).toContain("r_value.c")
    expect(a.counts.may_carry_models).toBeGreaterThanOrEqual(2)
  })

  test("a reader through an ephemeral model is reached", () => {
    const m = shop()
    m.nodes["model.shop.eph"] = model("eph", ["fct_orders"], `select order_id, revenue from ${T("fct_orders")}`, [], {
      config: { materialized: "ephemeral" },
    })
    m.nodes["model.shop.rpt_eph"] = model(
      "rpt_eph",
      ["eph"],
      `with __dbt__cte__eph as (select order_id, revenue from ${T("fct_orders")}) select revenue as eph_revenue from __dbt__cte__eph`,
    )
    const a = columnAnswer(write(m), "fct_orders", "revenue")
    expect(at(a, "rpt_eph", "eph_revenue")).toBeGreaterThan(0)
  })

  test("stops at the column limit, says so, and leaves what it never traced as may carry it", () => {
    // One wide model fills the answer; a reader after it, and that reader's child, are never traced.
    const wide = Array.from({ length: MAX_ANSWER_COLUMNS + 5 }, (_, i) => `revenue as c${i}`).join(", ")
    const m = shop()
    m.nodes["model.shop.rpt_wide"] = model("rpt_wide", ["fct_orders"], `select ${wide} from ${T("fct_orders")}`)
    m.nodes["model.shop.rpt_late"] = model("rpt_late", ["fct_orders"], `select order_id, revenue from ${T("fct_orders")}`)
    m.nodes["model.shop.rpt_late_child"] = model("rpt_late_child", ["rpt_late"], "")
    const a = columnAnswer(write(m), "fct_orders", "revenue")
    expect(a.columns).toHaveLength(MAX_ANSWER_COLUMNS)
    expect(a.truncated).toBe(true)
    const why = Object.fromEntries(a.may_carry.map((m) => [m.name, m.reason]))
    expect(why.rpt_late).toBe("capped")
    expect(why.rpt_late_child).toBe("below")
    expect(a.counts.may_carry_models).toBeGreaterThanOrEqual(4)
  })
})

describe("column answer: upstream", () => {
  test("traces a column back to the source through a CTE, a rename and a staging model", () => {
    const a = columnAnswer(write(shop()), "rpt_ltv", "ltv", "upstream")
    expect(a.direction).toBe("upstream")
    const reached = a.columns.slice(1).map((c) => [`${a.nodes[c.model]!.name}.${c.column}`, c.hop])
    expect(reached).toEqual([
      ["mart_ltv.ltv", 1],
      ["fct_orders.revenue", 2],
      ["stg_orders.amount", 3],
      ["orders.amount", 4],
    ])
    expect(a.counts).toMatchObject({ columns: 4, models: 4, hops: 4, ends: 1 })
    expect(col(a, "orders", "amount")!.end).toBe(true)
    // Edges point from the source column to the column it feeds.
    expect(a.edges).toContainEqual([at(a, "fct_orders", "revenue"), at(a, "mart_ltv", "ltv"), "~"])
  })

  test("an unresolved model on the way is reported, and what's above it may carry", () => {
    const a = columnAnswer(write(shop()), "rpt_nested_child", "revenue", "upstream")
    // rpt_nested's SELECT list names revenue, so it is reached; its own SQL is unresolved.
    expect(a.columns.slice(1).map((c) => `${named(a, c.model)}.${c.column}`)).toEqual(["rpt_nested.revenue"])
    expect(
      a.unresolved.map((u) => [named(a, u.model), u.reason.includes("nested inside a CTE"), u.downstream]),
    ).toEqual([["rpt_nested", true, 3]])
    // Everything above it may carry the value: fct_orders, stg_orders and the source.
    expect(a.counts).toMatchObject({ may_carry_models: 3, model_level: 4 })
  })

  test("ancestors the value isn't traced to may carry it as not traced, by name, outside nodes", () => {
    const m: any = shop()
    m.sources["source.shop.raw.customers"] = source("customers", ["customer_id", "name"])
    m.nodes["model.shop.stg_customers"] = model(
      "stg_customers",
      ["source.shop.raw.customers"],
      "select customer_id, name from shop.raw.customers",
    )
    m.nodes["model.shop.fct_mix"] = model(
      "fct_mix",
      ["fct_orders", "stg_customers"],
      `select o.revenue from ${T("fct_orders")} o join ${T("stg_customers")} c on o.customer_id = c.customer_id`,
    )
    const a = columnAnswer(write(m), "fct_mix", "revenue", "upstream")
    expect(a.may_carry).toEqual([
      { id: "source.shop.raw.customers", name: "customers", reason: "not_traced" },
      { id: "model.shop.stg_customers", name: "stg_customers", reason: "not_traced" },
    ])
    expect(a.counts).toMatchObject({ models: 3, may_carry_models: 2, model_level: 5 })
    expect(a.nodes.map((n) => n.name)).not.toContain("stg_customers")
  })
})

describe("column answer: how", () => {
  test("uses the engine's label, and marks a name match as inferred", () => {
    const a = columnAnswer(write(shop()), "fct_orders", "revenue")
    const edge = (m: string, c: string) => a.edges.find((e) => e[1] === at(a, m, c))
    expect(edge("mart_ltv", "ltv")).toEqual([0, at(a, "mart_ltv", "ltv"), "~"])
    expect(edge("mart_ltv", "double_rev")![2]).toBe("ƒ")
    // Through a CTE the engine gives no label: "=" by matching names, never as certain.
    expect(edge("rpt_ltv", "ltv")).toEqual([at(a, "mart_ltv", "ltv"), at(a, "rpt_ltv", "ltv"), "=", "name"])
    expect(col(a, "rpt_ltv", "ltv")).toMatchObject({ how: "=", how_from: "name" })
    expect(col(a, "mart_ltv", "ltv")).toMatchObject({ how: "~", how_from: "engine" })
    expect(a.columns[0]).toMatchObject({ how: null, how_from: null, hop: 0, end: false })
  })

  test("maps each lens to a glyph", () => {
    expect(howOf("Original", [], "a", "a")).toEqual({ how: "=", howFrom: "engine" })
    expect(howOf("Alias", [], "a", "b")).toEqual({ how: "~", howFrom: "engine" })
    expect(howOf("Transformation", [{ expression: "a * 2 AS b" }], "a", "b")).toEqual({ how: "ƒ", howFrom: "engine" })
    expect(howOf("Transformation", [{ expression: "SUM(a) AS b" }], "a", "b")).toEqual({ how: "Σ", howFrom: "engine" })
    expect(howOf("Not sure", [], "a", "a")).toEqual({ how: "=", howFrom: "name" })
    expect(howOf("Not sure", [], "a", "b")).toEqual({ how: "?", howFrom: null })
  })
})

describe("column answer: SQL rewrites and shapes", () => {
  test("drops aggregate FILTER clauses, parentheses and quotes included", () => {
    expect(stripAggFilter("select sum(x) filter (where (a) = ')') as s, count(*) FILTER(WHERE b) n from t")).toBe(
      "select sum(x) as s, count(*) n from t",
    )
    expect(stripAggFilter("select x from t where y in (select 1)")).toBe("select x from t where y in (select 1)")
  })

  test("finds a WITH nested inside a CTE, not one in a comment", () => {
    expect(hasNestedWith("with a as (with b as (select 1) select * from b) select * from a", "postgres")).toBe(true)
    expect(hasNestedWith("with a as (select 1), b as (select 2) select * from a, b", "postgres")).toBe(false)
    expect(hasNestedWith("with a as (select 1 -- (with b as (\n) select * from a", "postgres")).toBe(false)
  })

  test("flags unnest, pivot and except", () => {
    expect(shapeFlags("select v from t cross join unnest(t.arr) as u(v)", "postgres")).toEqual(["unnest"])
    expect(shapeFlags("select * from t pivot (sum(x) for k in ('a'))", "postgres")).toEqual(["pivot"])
    expect(shapeFlags("select a from t except select a from u", "postgres")).toEqual(["except"])
    expect(shapeFlags("select 'unnest(' as s -- pivot", "postgres")).toEqual([])
  })
})

describe("column answer: consumers", () => {
  const exposure = (name: string, deps: string[], extra: Record<string, unknown> = {}) => ({
    name,
    type: "dashboard",
    depends_on: { nodes: deps },
    ...extra,
  })
  const withExposures = (exposures: Record<string, unknown>, more: Record<string, unknown> = {}) => ({
    ...shop(),
    exposures,
    ...more,
  })

  test("each exposure lands in the tier of the models it reads, the closest tier first", () => {
    const a = columnAnswer(
      write(
        withExposures({
          "exposure.shop.z_untraced": exposure("z_untraced", ["model.shop.rpt_counts"]),
          "exposure.shop.m_maybe": exposure("m_maybe", ["model.shop.rpt_big_child"], { type: "notebook" }),
          "exposure.shop.c_carries": exposure("c_carries", ["model.shop.rpt_ltv", "model.shop.rpt_counts"], {
            label: "Carries board",
            url: "https://bi.example.com/1",
            owner: { name: "Data team", email: "data@example.com" },
          }),
          "exposure.shop.a_focus": exposure("a_focus", ["model.shop.fct_orders"]),
          "exposure.shop.upstream_only": exposure("upstream_only", ["model.shop.stg_orders"]),
        }),
      ),
      "fct_orders",
      "revenue",
    )
    expect(a.consumers.declared).toBe(5)
    expect(a.consumers.exposures.map((c) => [c.label, c.tier, c.via])).toEqual([
      ["Carries board", "carries", ["rpt_ltv"]],
      ["a_focus", "carries", ["fct_orders"]],
      ["m_maybe", "may_carry", ["rpt_big_child"]],
      ["z_untraced", "may_carry", ["rpt_counts"]],
    ])
    expect(a.consumers.exposures[0]).toMatchObject({ type: "dashboard", url: "https://bi.example.com/1", owner: "Data team" })
    expect(JSON.stringify(a.consumers)).not.toContain("data@example.com")
  })

  test("an exposure that reads a metric reaches the model behind it", () => {
    const a = columnAnswer(
      write(
        withExposures(
          { "exposure.shop.via_metric": exposure("via_metric", ["metric.shop.ltv"]) },
          {
            metrics: { "metric.shop.ltv": { depends_on: { nodes: ["semantic_model.shop.ltv"] } } },
            semantic_models: { "semantic_model.shop.ltv": { depends_on: { nodes: ["model.shop.mart_ltv"] } } },
          },
        ),
      ),
      "fct_orders",
      "revenue",
    )
    expect(a.consumers.exposures.map((c) => [c.name, c.tier, c.via])).toEqual([["via_metric", "carries", ["mart_ltv"]]])
  })

  test("declared tells a project with no exposures from one with none downstream", () => {
    const none = columnAnswer(write(withExposures({})), "fct_orders", "revenue")
    expect(none.consumers).toEqual({ declared: 0, exposures: [] })
    const elsewhere = columnAnswer(
      write(withExposures({ "exposure.shop.up": exposure("up", ["model.shop.stg_orders"]) })),
      "fct_orders",
      "revenue",
    )
    expect(elsewhere.consumers).toEqual({ declared: 1, exposures: [] })
  })

  test("upstream lists none", () => {
    const a = columnAnswer(write(shop()), "fct_orders", "revenue", "upstream")
    expect(a.consumers).toEqual({ declared: 1, exposures: [] })
  })
})

describe("column answer: a column the model doesn't have", () => {
  test("is an error when the model's columns are settled, naming them", () => {
    expect(() => columnAnswer(write(shop()), "fct_orders", "not_a_column")).toThrow(
      "fct_orders has no column not_a_column; its columns are customer_id, order_id, revenue, status",
    )
    expect(() => columnAnswer(write(shop()), "fct_orders", "not_a_column", "upstream")).toThrow("has no column")
  })

  test("matches the column in any case", () => {
    expect(columnAnswer(write(shop()), "fct_orders", "Revenue").counts.models).toBe(3)
  })

  test("answers when a select * leaves the model's columns open", () => {
    const value: any = shop()
    value.sources["source.shop.raw.events"] = source("events", [])
    value.nodes["model.shop.stg_events"] = model("stg_events", ["source.shop.raw.events"], "select * from shop.raw.events")
    const a = columnAnswer(write(value), "stg_events", "kind")
    expect(a.focus).toEqual({ model: "model.shop.stg_events", column: "kind" })
  })
})

describe("column answer: contract", () => {
  test("has the fixed shape", () => {
    const a = columnAnswer(write(shop()), "fct_orders", "revenue")
    expect(Object.keys(a)).toEqual([
      "version",
      "focus",
      "direction",
      "inputs",
      "counts",
      "nodes",
      "columns",
      "edges",
      "also_reads",
      "unresolved",
      "may_carry",
      "flags",
      "consumers",
      "truncated",
      "next",
    ])
    expect(a.version).toBe(1)
    expect(a.focus).toEqual({ model: "model.shop.fct_orders", column: "revenue" })
    expect(a.direction).toBe("downstream")
    expect(a.inputs).toMatchObject({
      manifest: { generated_at: "2026-01-01T00:00:00Z", older_than_sql: false },
      sql: "compiled_code",
      catalog: null,
      engine: ENGINE,
    })
    expect(a.inputs.workarounds).toContain("aggregate FILTER clause dropped before analysis")
    expect(Object.keys(a.counts).sort()).toEqual(
      ["columns", "contracts", "ends", "hops", "may_carry_models", "model_level", "models", "not_traced_models"].sort(),
    )
    expect(a.nodes[0]).toEqual({
      id: "model.shop.fct_orders",
      name: "fct_orders",
      folder: "marts",
      materialized: "table",
      contract: false,
      tests: 1,
      exposures: [],
    })
    expect(a.nodes.find((n) => n.name === "mart_ltv")!.contract).toBe(true)
    expect(a.nodes.find((n) => n.name === "rpt_ltv")!.exposures).toEqual(["LTV board"])
    expect(a.columns[0]).toMatchObject({ model: 0, column: "revenue", hop: 0, type: "double" })
    for (const e of a.edges) {
      expect(typeof e[0]).toBe("number")
      expect(typeof e[1]).toBe("number")
      expect(["=", "~", "ƒ", "Σ", "?"]).toContain(e[2])
    }
    expect(a.truncated).toBe(false)
    expect(a.next).toBeNull()
  })

  test("the engine label matches the pinned altimate-core", () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "../../package.json"), "utf8"))
    expect(ENGINE).toBe(`altimate-core ${pkg.dependencies["@altimateai/altimate-core"]}`)
  })

  test("says when a model file changed after the manifest was written", () => {
    const file = write(shop())
    const dir = join(file, "..", "..")
    mkdirSync(join(dir, "models", "marts"), { recursive: true })
    const later = new Date(Date.now() + 60_000)
    writeFileSync(join(dir, "models", "marts", "mart_ltv.sql"), "select 1")
    require("node:fs").utimesSync(join(dir, "models", "marts", "mart_ltv.sql"), later, later)
    expect(columnAnswer(file, "fct_orders", "revenue").inputs.manifest.older_than_sql).toBe(true)
  })

  test("an unknown model throws", () => {
    expect(() => columnAnswer(write(shop()), "nope", "x")).toThrow("not found")
  })
})

// Each case below is a shape where an earlier answer called a model unaffected although it can carry the column.
describe("column answer: a model that can carry the column may carry it, with its reason", () => {
  const names = (a: ColumnAnswer) => ({
    unresolved: a.unresolved.map((u) => named(a, u.model)),
    also: a.also_reads.map((x) => named(a, x.model)),
    mayCarry: Object.fromEntries(a.may_carry.map((m) => [m.name, m.reason])),
  })

  test("a star reader over a parent with no known columns, beside another parent's edge, may carry it", () => {
    const m = {
      metadata: { adapter_type: "duckdb" },
      sources: { "source.shop.raw.u": source("u", []) },
      nodes: {
        "model.shop.f": model("f", ["source.shop.raw.u"], "select * from shop.raw.u"),
        "model.shop.g": model("g", [], "select 1 as x", ["x"]),
        "model.shop.r": model("r", ["f", "g"], `select f.*, g.x from ${T("f")} f cross join ${T("g")} g`),
      },
    }
    const a = names(columnAnswer(write(m), "f", "val"))
    expect(a.mayCarry.r).toBe("star")
  })

  test("a star reader over a parent whose known columns lack the column may carry it, both ways", () => {
    const m = {
      metadata: { adapter_type: "duckdb" },
      sources: { "source.shop.raw.orders": source("orders", []) },
      nodes: {
        "model.shop.stg": model("stg", ["source.shop.raw.orders"], "select * from shop.raw.orders", ["order_id"]),
        "model.shop.rpt": model("rpt", ["stg"], `select * from ${T("stg")}`),
      },
      exposures: { "exposure.shop.dash": { name: "dash", label: "Dash", depends_on: { nodes: ["model.shop.rpt"] } } },
    }
    const path = write(m)
    const down = columnAnswer(path, "stg", "amount")
    expect(names(down).mayCarry.rpt).toBe("star")
    expect(down.consumers.exposures.map((one) => [one.name, one.tier])).toEqual([["dash", "may_carry"]])
    const up = columnAnswer(path, "rpt", "amount", "upstream")
    expect(names(up).mayCarry).toEqual({ orders: "below", stg: "below" })
  })

  test("a qualified star inside a function may carry it even when every column is declared", () => {
    const m = {
      metadata: { adapter_type: "snowflake" },
      sources: {},
      nodes: {
        "model.shop.f": model("f", [], "select 1 as id, 2 as val", ["id", "val"]),
        "model.shop.r": model("r", ["f"], `select hash(f.*) as h, id from ${T("f")} f`),
      },
    }
    const a = names(columnAnswer(write(m), "f", "val"))
    expect(a.mayCarry.r).toBe("star")
  })

  test("what reads a value model may carry it: the value model may filter, join or group on the column", () => {
    const m = {
      metadata: { adapter_type: "duckdb" },
      sources: {},
      nodes: {
        "model.shop.f": model("f", [], "select 1 as id, 2 as val", ["id", "val"]),
        "model.shop.r": model("r", ["f"], `select val as v, id from ${T("f")} where val > 1`),
        "model.shop.child": model("child", ["r"], `select id from ${T("r")}`),
      },
    }
    const a = names(columnAnswer(write(m), "f", "val"))
    expect(a.mayCarry.child).toBe("reads_value_model")
  })

  test("a NATURAL JOIN reader and an IDENTIFIER() reader may carry it", () => {
    const natural = {
      metadata: { adapter_type: "duckdb" },
      sources: {},
      nodes: {
        "model.shop.f": model("f", [], "select 1 as id, 2 as val", ["id", "val"]),
        "model.shop.g": model("g", [], "select 1 as id, 2 as val", ["id", "val"]),
        "model.shop.r": model("r", ["f", "g"], `select g.id from ${T("f")} natural join ${T("g")}`),
      },
    }
    expect(names(columnAnswer(write(natural), "f", "val")).mayCarry.r).toBe("natural_join")
    const identifier = {
      metadata: { adapter_type: "snowflake" },
      sources: {},
      nodes: {
        "model.shop.f": model("f", [], "select 1 as id, 2 as val", ["id", "val"]),
        "model.shop.r": model("r", ["f"], `select id, identifier('val') as x from ${T("f")}`),
      },
    }
    const b = names(columnAnswer(write(identifier), "f", "val"))
    expect(b.mayCarry.r).toBe("dynamic_name")
  })

  test("upstream, an ephemeral model the value passes through may carry it as ephemeral", () => {
    const m = {
      metadata: { adapter_type: "duckdb" },
      sources: {},
      nodes: {
        "model.shop.base": model("base", [], "select 1 as id, 2 as amount", ["id", "amount"]),
        "model.shop.eph": model("eph", ["base"], `select id, amount * 2 as doubled from ${T("base")}`, ["id", "doubled"], {
          config: { materialized: "ephemeral" },
        }),
        "model.shop.r": model(
          "r",
          ["eph"],
          `with __dbt__cte__eph as (select id, amount * 2 as doubled from ${T("base")}) select doubled as total from __dbt__cte__eph`,
          ["total"],
        ),
      },
    }
    const a = columnAnswer(write(m), "r", "total", "upstream")
    expect(a.columns.map((c) => `${named(a, c.model)}.${c.column}`)).toContain("base.amount")
    expect(names(a).mayCarry.eph).toBe("ephemeral")
  })

  test("upstream, an ephemeral model that starts the value as a constant may carry it as ephemeral", () => {
    const m = {
      metadata: { adapter_type: "duckdb" },
      sources: {},
      nodes: {
        "model.shop.e": model("e", [], "select 2 as val", ["val"], { config: { materialized: "ephemeral" } }),
        "model.shop.r": model("r", ["e"], "with __dbt__cte__e as (select 2 as val) select val from __dbt__cte__e", ["val"]),
      },
    }
    expect(names(columnAnswer(write(m), "r", "val", "upstream")).mayCarry).toEqual({ e: "ephemeral" })
  })

  test("a filter on the name of an output the column feeds counts as reading it", () => {
    const m = {
      metadata: { adapter_type: "duckdb" },
      sources: {},
      nodes: {
        "model.shop.f": model("f", [], "select 1 as id, 2 as val", ["id", "val"]),
        "model.shop.r": model("r", ["f"], `with x as (select val as v, id from ${T("f")}) select v, id from x where v > 1`),
        "model.shop.child": model("child", ["r"], `select id from ${T("r")}`),
      },
    }
    const a = names(columnAnswer(write(m), "f", "val"))
    expect(a.mayCarry.child).toBe("reads_value_model")
  })

  test("IDENTIFIER() naming a longer column doesn't make a reader of a shorter one unresolved", () => {
    const m = {
      metadata: { adapter_type: "snowflake" },
      sources: {},
      nodes: {
        "model.shop.f": model("f", [], "select 1 as id, 2 as order_id", ["id", "order_id"]),
        "model.shop.r": model("r", ["f"], `select id, identifier('order_id') as x from ${T("f")}`),
      },
    }
    expect(names(columnAnswer(write(m), "f", "id")).unresolved).toEqual([])
  })

  test("a quoted relation (BigQuery backticks) still ties a qualified star to its parent", () => {
    const m = {
      metadata: { adapter_type: "bigquery" },
      sources: { "source.shop.raw.orders": source("orders", []) },
      nodes: {
        "model.shop.stg": model("stg", ["source.shop.raw.orders"], "select * from `shop`.`raw`.`orders`", ["order_id"]),
        "model.shop.rpt": model("rpt", ["stg"], "select o.* from `shop`.`main`.`stg` o"),
      },
    }
    const a = names(columnAnswer(write(m), "stg", "amount"))
    expect(a.mayCarry.rpt).toBe("star")
  })

  test("upstream, IDENTIFIER() naming a parent's column leaves the output unresolved", () => {
    const m = {
      metadata: { adapter_type: "snowflake" },
      sources: {},
      nodes: {
        "model.shop.f": model("f", [], "select 1 as id, 2 as val", ["id", "val"]),
        "model.shop.r": model("r", ["f"], `select id, identifier('val') as x from ${T("f")}`, ["id", "x"]),
      },
    }
    expect(names(columnAnswer(write(m), "r", "x", "upstream")).mayCarry).toEqual({ f: "below" })
  })

  test("a filter on the column after a subquery in the same WHERE still counts as reading it", () => {
    const m = {
      metadata: { adapter_type: "duckdb" },
      sources: {},
      nodes: {
        "model.shop.f": model("f", [], "select 1 as id, 2 as val", ["id", "val"]),
        "model.shop.g": model("g", [], "select 1 as k", ["k"]),
        "model.shop.r": model("r", ["f", "g"], `select f.val as v, f.id from ${T("f")} f where exists (select 1 from ${T("g")}) and f.val > 0`),
        "model.shop.child": model("child", ["r"], `select id from ${T("r")}`),
      },
    }
    const a = names(columnAnswer(write(m), "f", "val"))
    expect(a.mayCarry.child).toBe("reads_value_model")
  })

  test("a seed whose header can't be read isn't settled by its docs", () => {
    const seed = {
      resource_type: "seed",
      unique_id: "seed.shop.s",
      name: "s",
      alias: "s",
      database: "shop",
      schema: "main",
      original_file_path: "seeds/missing.csv",
      config: { materialized: "seed" },
      columns: { id: { name: "id" } },
    }
    const m = {
      metadata: { adapter_type: "duckdb" },
      sources: {},
      nodes: {
        "seed.shop.s": seed,
        "model.shop.stg": model("stg", ["seed.shop.s"], `select * from ${T("s")}`),
        "model.shop.rpt": model("rpt", ["stg"], `select id, amount from ${T("stg")}`),
      },
    }
    const path = write(m)
    expect(() => columnAnswer(path, "stg", "amount")).not.toThrow()
    expect(columnReach(path, "stg", "amount").models.map((one) => one.name)).toEqual(["rpt"])
  })

  test("a filter on a quoted name with a space or a dot still counts as reading it", () => {
    const m = {
      metadata: { adapter_type: "snowflake" },
      sources: {},
      nodes: {
        "model.shop.f": model("f", [], 'select 1 as id, 2 as "net.amount"', ["id", "net.amount"]),
        "model.shop.r": model("r", ["f"], `select "net.amount" as v, id from ${T("f")} where "net.amount" > 0`),
        "model.shop.child": model("child", ["r"], `select id from ${T("r")}`),
      },
    }
    const a = names(columnAnswer(write(m), "f", "net.amount"))
    expect(a.mayCarry.child).toBe("reads_value_model")
    const spaced = {
      metadata: { adapter_type: "snowflake" },
      sources: {},
      nodes: {
        "model.shop.f": model("f", [], 'select 1 as id, 2 as "order id"', ["id", "order id"]),
        "model.shop.r": model("r", ["f"], `select "order id" as v, id from ${T("f")} where "order id" > 0`),
        "model.shop.child": model("child", ["r"], `select id from ${T("r")}`),
      },
    }
    expect(names(columnAnswer(write(spaced), "f", "order id")).mayCarry.child).toBe("reads_value_model")
  })

  test("a seed with an empty first line isn't settled by its docs", () => {
    const dir = mkdtempSync(join(tmpdir(), "column-answer-"))
    dirs.push(dir)
    mkdirSync(join(dir, "target"))
    mkdirSync(join(dir, "seeds"))
    writeFileSync(join(dir, "seeds", "s.csv"), "\n1,2\n")
    writeFileSync(join(dir, "dbt_project.yml"), "name: shop\n")
    const seed = {
      resource_type: "seed",
      unique_id: "seed.shop.s",
      name: "s",
      alias: "s",
      database: "shop",
      schema: "main",
      original_file_path: "seeds/s.csv",
      config: { materialized: "seed" },
      columns: { id: { name: "id" } },
    }
    const m = {
      metadata: { adapter_type: "duckdb" },
      sources: {},
      nodes: {
        "seed.shop.s": seed,
        "model.shop.stg": model("stg", ["seed.shop.s"], `select * from ${T("s")}`),
        "model.shop.rpt": model("rpt", ["stg"], `select id, amount from ${T("stg")}`),
      },
    }
    const file = join(dir, "target", "manifest.json")
    writeFileSync(file, JSON.stringify(m))
    expect(() => columnAnswer(file, "stg", "amount")).not.toThrow()
  })

  test("a star over a source documented only in part leaves its other columns real, in both tools", () => {
    const m = {
      metadata: { adapter_type: "duckdb" },
      sources: { "source.shop.raw.orders": source("orders", ["order_id"]) },
      nodes: {
        "model.shop.stg": model("stg", ["source.shop.raw.orders"], "select * from shop.raw.orders"),
        "model.shop.rpt": model("rpt", ["stg"], `select order_id, amount from ${T("stg")}`),
      },
    }
    const path = write(m)
    expect(() => columnAnswer(path, "stg", "amount")).not.toThrow()
    expect(columnReach(path, "stg", "amount").models.map((one) => one.name)).toEqual(["rpt"])
  })
})

// Nothing past the edited model is reported unaffected. A reader of it gets the first sign found that it may
// read the column: SQL the engine couldn't read in full, a `*`, NATURAL JOIN, run-time name, whole-row value,
// ephemeral model or SQL naming the column; with none of those, `not_traced`.
describe("column answer: why a model may carry it", () => {
  const base = (sql: string, dialect = "duckdb") => ({
    metadata: { adapter_type: dialect },
    sources: {},
    nodes: {
      "model.shop.f": model("f", [], "select 1 as id, 2 as val", ["id", "val"]),
      "model.shop.r": model("r", ["f"], sql),
      "model.shop.after": model("after", ["r"], `select 1 as one from ${T("r")}`),
    },
  })
  const reasons = (a: ColumnAnswer) => Object.fromEntries(a.may_carry.map((m) => [m.name, [m.reason, m.via ?? null]]))
  // SQL that the engine or the text checks couldn't read for certain.
  const UNREAD = ["unresolved", "read_in_part", "read_columns_unknown", "unclear_sql"]

  test("a reader that never names the column, read in full, may carry it as not traced, and so may what sits past it", () => {
    const a = columnAnswer(write(base(`select id from ${T("f")} where id > 0`)), "f", "val")
    expect(reasons(a)).toEqual({ after: ["not_traced", null], r: ["not_traced", null] })
    expect(a.counts).toMatchObject({ models: 0, may_carry_models: 2, not_traced_models: 2, model_level: 2 })
    expect(describeAnswer(a)).toContain("; 2 more of the 2 downstream may carry it, 2 of them not traced (no sign either way)")
  })

  test("a reader that names the column with no traced edge may carry it, and what sits past it is below it", () => {
    const a = columnAnswer(write(base(`select id from ${T("f")} where val > 0`)), "f", "val")
    expect(reasons(a)).toEqual({ r: ["names_column", null], after: ["below", "r"] })
  })

  test("a whole row used as a value may carry it", () => {
    for (const sql of [`select to_json(t) as j from ${T("f")} t`, `select t::varchar as j from ${T("f")} t`]) {
      expect(reasons(columnAnswer(write(base(sql)), "f", "val")).r?.[0]).toBe("row_reference")
    }
  })

  test("a column named at run time may carry it: IDENTIFIER (a comment before its parenthesis too), COLUMNS, $n", () => {
    for (const [sql, dialect] of [
      [`select id, identifier /* c */ ('id') as x from ${T("f")}`, "snowflake"],
      [`select id, columns('i.*') from ${T("f")}`, "duckdb"],
      [`select id, $1 as x from ${T("f")}`, "snowflake"],
    ] as const) {
      expect(reasons(columnAnswer(write(base(sql, dialect)), "f", "val")).r?.[0]).toBe("dynamic_name")
    }
  })

  test("what reads a model the value reaches may carry it, naming that model; the reached model itself carries it", () => {
    const m = {
      metadata: { adapter_type: "duckdb" },
      sources: {},
      nodes: {
        "model.shop.f": model("f", [], "select 1 as id, 2 as val", ["id", "val"]),
        "model.shop.v": model("v", ["f"], `select val * 2 as doubled, id from ${T("f")}`),
        "model.shop.ids": model("ids", ["v"], `select id from ${T("v")}`),
      },
    }
    const a = columnAnswer(write(m), "f", "val")
    expect(a.columns.map((c) => `${named(a, c.model)}.${c.column}`)).toContain("v.doubled")
    expect(reasons(a)).toEqual({ ids: ["reads_value_model", "v"] })
    expect(a.counts).toMatchObject({ models: 1, may_carry_models: 1 })
  })

  test("only models the engine couldn't read are unresolved, each with its code", () => {
    const m = base(`select id from ${T("f")} where val::variant:ok::boolean`, "snowflake")
    const a = columnAnswer(write(m), "f", "val")
    expect(a.unresolved.map((u) => [named(a, u.model), u.code])).toEqual([["r", "read_in_part"]])
    expect(reasons(a).r?.[0]).toBe("read_in_part")
    // A `*` is a reason to doubt, not a failure to read: the star reader isn't listed as unresolved.
    const star = columnAnswer(write(base(`select id, hash(*) as h from ${T("f")} where val > 0`)), "f", "val")
    expect(star.unresolved.map((u) => named(star, u.model))).not.toContain("r")
  })

  test("a quoted name holding comment marks is one name, so a filter on it still counts", () => {
    const m = {
      metadata: { adapter_type: "duckdb" },
      sources: {},
      nodes: {
        "model.shop.f": model("f", [], 'select 1 as id, 2 as "a--b", 3 as "c/*d"', ["id", "a--b", "c/*d"]),
        "model.shop.r": model("r", ["f"], `select id from ${T("f")} where "a--b" > 0`),
        "model.shop.s": model("s", ["f"], `select id from ${T("f")} where "c/*d" > 0 and id > 0`),
      },
    }
    const path = write(m)
    // The engine can't parse these names today, so both are unresolved; the text check keeps them whole either way.
    expect(reasons(columnAnswer(path, "f", "a--b")).r?.[0]).toBe("unresolved")
    expect(reasons(columnAnswer(path, "f", "c/*d")).s?.[0]).toBe("unresolved")
    expect(namesColumn('select id from f where "a--b" > 0', "a--b", "postgres")).toBe(true)
    expect(namesColumn('select id from f where "c/*d" > 0 and id > 0', "c/*d", "postgres")).toBe(true)
    expect(stripSql('select id from f where "a--b" > 0', "postgres")).toBe('select id from f where "a--b" > 0')
    expect(stripSql("select id from f where `c/*d` > 0 -- note", "postgres")).toBe("select id from f where `c/*d` > 0  ")
  })

  test("a whole row selected under an alias, or from a table listed after a comma, may carry it", () => {
    const m = {
      metadata: { adapter_type: "duckdb" },
      sources: {},
      nodes: {
        "model.shop.f": model("f", [], "select 1 as id, 2 as val", ["id", "val"]),
        "model.shop.g": model("g", [], "select 1 as k", ["k"]),
        "model.shop.r_as": model("r_as", ["f"], `select t as row_value from ${T("f")} t`),
        "model.shop.r_comma": model("r_comma", ["f", "g"], `select o.k, to_json(f) as j from ${T("g")} o, ${T("f")}`),
      },
    }
    const a = reasons(columnAnswer(write(m), "f", "val"))
    expect(a.r_as?.[0]).toBe("row_reference")
    expect(a.r_comma?.[0]).toBe("row_reference")
  })

  test("quoting the check can't read for certain is a reason: a bracket name, a backslash, a dollar-quote", () => {
    for (const sql of [
      `select id from ${T("f")} where [c--d] > 0`,
      `select id from ${T("f")} where id <> 'it\\'s'`,
      `select id, $$x$$ as note from ${T("f")}`,
    ]) {
      // The guard itself, then the answer: a reason, whether the engine or the guard gives it.
      expect(quotingIsClear(sql, "postgres")).toBe(false)
      const a = columnAnswer(write(base(sql, "duckdb")), "f", "val")
      expect(UNREAD).toContain(String(reasons(a).r?.[0]))
    }
    expect(quotingIsClear(`select id from ${T("f")} where note = 'a''b' and "c""d" > 0`, "postgres")).toBe(true)
    expect(stripSql("select id from f where [c--d] > 0", "postgres")).toBe("select id from f where [c--d] > 0")
    // A model the engine reads in full but whose quoting the check can't: the guard alone gives the reason.
    const guarded = reasons(columnAnswer(write(base(`select id, $$x$$ as note from ${T("f")}`, "snowflake")), "f", "val"))
    expect(guarded.r?.[0]).toBe("unclear_sql")
  })

  test("a FROM list the check can't classify is a reason: a table function, TABLESAMPLE, an unquoted dash", () => {
    for (const [sql, dialect] of [
      [`select f.id, x.value from ${T("f")} f, lateral flatten(input => f.id) x`, "snowflake"],
      [`select id from ${T("f")} tablesample (10)`, "duckdb"],
    ] as const) {
      expect(relationUse(sql, "postgres")).toBe("unclear")
      const a = columnAnswer(write(base(sql, dialect)), "f", "val")
      expect(UNREAD).toContain(String(reasons(a).r?.[0]))
    }
    expect(relationUse("select id from my-project.ds.f o", "postgres")).toBe("unclear")
    // FROM inside extract/trim/substring is syntax, not a table list; inside other functions it stays a table list.
    for (const expression of ["extract(year from d)", "trim(both from d)", "substring(d from 1 for 2)", "overlay(d placing x from 1)"]) {
      expect(relationUse(`select ${expression} as y, d from db.s.f`, "postgres")).toBeNull()
    }
    expect(relationUse("select array(select t from db.s.g t) as a from db.s.f", "postgres")).toBe("row")
    // A table after a comma that follows a join condition is still in the list, so its whole row counts.
    expect(relationUse("select c, f.id from shop.main.f f join shop.main.g g on f.id = g.k, shop.main.c", "postgres")).toBe("row")
    expect(relationUse("select c, f.id from shop.main.f f join shop.main.g g using (id), shop.main.c", "postgres")).toBe("row")
    expect(relationUse("select f.id from shop.main.f f join shop.main.g g on f.id = g.k, shop.main.c c where c.x > 0", "postgres")).toBeNull()
  })

  test("the FROM reader reads a join chain item by item and ends only at a clause, a closing parenthesis or the end", () => {
    const chain =
      "from shop.main.a a join shop.main.b b on a.id = b.id left join shop.main.c c using (id) cross join shop.main.d d, shop.main.e e, " +
      "lateral (select count(*) as n from shop.main.g g where g.k = a.id) l where a.id > 0"
    // ON, USING, CROSS JOIN, commas and a LATERAL subquery are all read through.
    expect(relationUse(`select a.id, b.k, c.v, d.w, e.x, l.n ${chain}`, "postgres")).toBeNull()
    // So a table listed after them is still watched for whole-row use.
    expect(relationUse(`select to_json(e) as j ${chain}`, "postgres")).toBe("row")
    // Anything the reader can't place is unclear.
    expect(relationUse("select a.id from shop.main.a a, lateral flatten(input => a.v) x", "postgres")).toBe("unclear")
    expect(relationUse("select a.id from shop.main.a a foo bar", "postgres")).toBe("unclear")
    // FROM as syntax is no FROM list.
    expect(relationUse("select a from shop.main.t where a is distinct from b", "postgres")).toBeNull()
    expect(relationUse("select id from db.s.f f left join db.s.g g using (id) where f.id > 1", "postgres")).toBeNull()
    // OFFSET and FETCH end the list; FOR doesn't, since FOR SYSTEM_TIME AS OF sits inside one.
    expect(relationUse("select f.id from db.s.f f order by f.id offset 5 rows fetch first 10 rows only", "postgres")).toBeNull()
    expect(relationUse("select f.id from db.s.f f offset 5", "postgres")).toBeNull()
    expect(relationUse("select f.id from db.s.f f for update", "postgres")).toBe("unclear")
    // A column named like a clause word, qualified, stays inside its ON condition.
    expect(relationUse("select f.id from db.s.f f join db.s.g g on f.offset = g.offset, lateral flatten(input => f.v) x", "postgres")).toBe("unclear")
    expect(relationUse("select to_json(c) as j from a join b on a.offset = b.offset join c on true", "postgres")).toBe("row")
    expect(relationUse("select f.id from db.s.f f join db.s.g g on f.offset = g.offset where f.id > 0", "postgres")).toBeNull()
  })

  test("a parenthesised join is read as a FROM list, so its tables are watched for whole-row use", () => {
    expect(relationUse("select to_json(b) from (a join b on a.id = b.id)", "postgres")).toBe("row")
    expect(relationUse("select to_json(c) from a join (b join c on b.id = c.id) on a.id = b.id", "postgres")).toBe("row")
    expect(relationUse("select a.id, c.v from ((a join b on a.id = b.id) join c using (id)) j where a.id > 0", "postgres")).toBeNull()
    expect(relationUse("select x.id from ((select 1 as id) x join b on x.id = b.id)", "postgres")).toBeNull()
    // A subquery's own FROM is still read where the scan meets it; a parenthesised group it can't place is unclear.
    expect(relationUse("select t.id from (select to_json(b) as j, b.id from b) t", "postgres")).toBe("row")
    expect(relationUse("select u.id from ((select 1 as id) union (select 2 as id)) u", "postgres")).toBe("unclear")
    const a = columnAnswer(write(base(`select to_json(f) as j from (${T("f")} f join ${T("f")} g on f.id = g.id)`)), "f", "val")
    // The engine can't read the parenthesised join today; either way it is a reason, never not_traced.
    expect(["unresolved", "row_reference"]).toContain(String(reasons(a).r?.[0]))
  })

  test("a filter the text check can't see behind a # or // comment still names the column, by the engine's read list", () => {
    for (const [sql, dialect] of [
      ["select id  # the customer's id\nfrom `shop`.`main`.`f`\nwhere val > 1  # don't count small ones", "bigquery"],
      ["select id  // the customer's id\nfrom shop.main.f\nwhere val > 1  // don't count small ones", "snowflake"],
    ] as const) {
      expect(reasons(columnAnswer(write(base(sql, dialect)), "f", "val"))).toEqual({ r: ["names_column", null], after: ["below", "r"] })
    }
  })

  test("DuckDB's FROM-only statement is a star: the engine's `* → *` edge reads every column", () => {
    for (const sql of [`from ${T("f")}`, `from ${T("f")} where id > 0`]) {
      expect(reasons(columnAnswer(write(base(sql)), "f", "val"))).toEqual({ r: ["star", null], after: ["below", "r"] })
    }
  })

  test("upstream, an ephemeral grandparent off the value path may carry it as ephemeral", () => {
    const m = {
      metadata: { adapter_type: "duckdb" },
      sources: {},
      nodes: {
        "model.shop.a": model("a", [], "select 1 as id, 2 as x", ["id", "x"]),
        "model.shop.eph": model("eph", [], "select 1 as id", ["id"], { config: { materialized: "ephemeral" } }),
        "model.shop.b": model("b", ["eph"], "with __dbt__cte__eph as (select 1 as id) select id from __dbt__cte__eph", ["id"]),
        "model.shop.r": model("r", ["a", "b"], `select a.x from ${T("a")} a join ${T("b")} b on a.id = b.id`, ["x"]),
      },
    }
    // Only the upstream ephemeral rule reaches eph: no blocker runs on b, which the value doesn't pass.
    expect(reasons(columnAnswer(write(m), "r", "x", "upstream"))).toEqual({ b: ["not_traced", null], eph: ["ephemeral", null] })
  })

  test("the same manifest gives the same may_carry list, in name order", () => {
    const m = {
      metadata: { adapter_type: "duckdb" },
      sources: {},
      nodes: {
        "model.shop.f": model("f", [], "select 1 as id, 2 as val", ["id", "val"]),
        "model.shop.z": model("z", ["f"], `select to_json(t) as j from ${T("f")} t`),
        "model.shop.a": model("a", ["f"], `select id from ${T("f")} where val > 1`),
      },
    }
    const path = write(m)
    const one = JSON.stringify(columnAnswer(path, "f", "val").may_carry)
    clearLineageCaches()
    expect(JSON.stringify(columnAnswer(path, "f", "val").may_carry)).toBe(one)
    expect(JSON.parse(one).map((x: any) => x.name)).toEqual(["a", "z"])
  })
})

// Names the engine hands back that aren't columns of the model must not settle it or hide a real column.
describe("both tools: names that aren't columns", () => {
  test("a COLUMNS() alias template isn't a column, and doesn't settle the model's columns", () => {
    const f = model("f", [], "select 1 as id, 2 as val", ["id", "val"])
    const template = `select columns('.*') as "col_\\0" from ${T("f")}`
    const m = {
      metadata: { adapter_type: "duckdb" },
      sources: {},
      nodes: {
        "model.shop.f": f,
        "model.shop.r": model("r", ["f"], template),
        "model.shop.child": model("child", ["r"], `select col_val from ${T("r")}`),
      },
    }
    const path = write(m)
    expect(columnReach(path, "r", "col_val").models.map((one) => one.name)).toEqual(["child"])
    expect(() => columnAnswer(path, "r", "col_val")).not.toThrow()
    // Declared columns plus a star over them: dbt_lineage lists only the real ones.
    const declared = {
      ...m,
      nodes: {
        "model.shop.f": f,
        "model.shop.r": model("r", ["f"], template, ["col_id", "col_val"]),
        "model.shop.child": model("child", ["r"], `select * from ${T("r")}`),
      },
    }
    const lineage = dbtLineage({ manifest_path: write(declared), model: "child" })
    expect(Object.keys((lineage.raw_lineage as any).column_dict ?? {}).sort()).toEqual(["col_id", "col_val"])
  })

  test("a documented column whose name holds a backslash stays a column", () => {
    const m = {
      metadata: { adapter_type: "duckdb" },
      sources: {},
      nodes: { "model.shop.f": model("f", [], 'select 1 as id, 2 as "a\\b"', ["id", "a\\b"]) },
    }
    expect(() => columnAnswer(write(m), "f", "a\\b")).not.toThrow()
  })

  test("SQL that isn't text gives a low-confidence answer, not a throw", () => {
    const m = {
      metadata: { adapter_type: "duckdb" },
      sources: {},
      nodes: {
        "model.shop.f": model("f", [], "select 1 as id", ["id"]),
        "model.shop.g": model("g", [], ""),
        "model.shop.r": { ...model("r", ["f", "g"], ""), compiled_code: 42 },
      },
    }
    expect(dbtLineage({ manifest_path: write(m), model: "r" }).confidence).toBe("low")
  })

  test("an unaliased expression adds no engine-made column: a select * child lists only the real ones", () => {
    for (const [dialect, cast] of [["duckdb", "amount::decimal(10,2)"], ["snowflake", "amount::number(10,2)"], ["bigquery", "cast(amount as numeric)"]] as const) {
      const m = {
        metadata: { adapter_type: dialect },
        sources: {},
        nodes: {
          "model.shop.orders": model("orders", [], "select 1 as order_id, 2.5 as amount, 'x' as status", ["order_id", "amount", "status"]),
          "model.shop.r": model("r", ["orders"], `select order_id, ${cast} from ${T("orders")}`, ["order_id", "amount"]),
          "model.shop.child": model("child", ["r"], `select * from ${T("r")}`),
        },
      }
      const path = write(m)
      const lineage = dbtLineage({ manifest_path: path, model: "child" })
      expect(Object.keys((lineage.raw_lineage as any).column_dict ?? {}).map((k) => k.toLowerCase()).sort()).toEqual(["amount", "order_id"])
      const a = columnAnswer(path, "orders", "amount")
      const made = a.columns.map((c) => `${named(a, c.model)}.${c.column}`).filter((k) => /\._(col_)?\d+$/i.test(k))
      // The value does reach r's unaliased output: one column, as the engine names it, never a child's.
      expect(made).toEqual(["r._col_1"])
    }
  })

  test("a column the SQL itself aliases like an engine name (amount as _1) is a real column", () => {
    const m = {
      metadata: { adapter_type: "duckdb" },
      sources: {},
      nodes: {
        "model.shop.orders": model("orders", [], "select 1 as order_id, 2.5 as amount", ["order_id", "amount"]),
        "model.shop.r": model("r", ["orders"], `select order_id, amount as _1 from ${T("orders")}`),
        "model.shop.child": model("child", ["r"], `select * from ${T("r")}`),
      },
    }
    const path = write(m)
    expect(Object.keys((dbtLineage({ manifest_path: path, model: "child" }).raw_lineage as any).column_dict ?? {}).sort()).toEqual(["_1", "order_id"])
    expect(columnReach(path, "r", "_1").models.map((one) => one.name)).toEqual(["child"])
  })

  test("a real column whose name holds a backslash and a digit stays a column when nothing calls COLUMNS()", () => {
    const m = {
      metadata: { adapter_type: "duckdb" },
      sources: {},
      nodes: {
        "model.shop.f": model("f", [], 'select 1 as id, 2 as "a\\1"'),
        "model.shop.r": model("r", ["f"], `select "a\\1" as x from ${T("f")}`),
      },
    }
    const path = write(m)
    expect(columnReach(path, "f", "a\\1").models.map((one) => one.name)).toEqual(["r"])
    expect(() => columnAnswer(path, "f", "a\\1")).not.toThrow()
  })

  test("a SELECT list that repeats a name doesn't settle: the warehouse renames the second", () => {
    const m = {
      metadata: { adapter_type: "duckdb" },
      sources: {},
      nodes: {
        "model.shop.f": model("f", [], "select 1 as id, 2 as val", ["id", "val"]),
        "model.shop.r": model("r", ["f"], `select id, val as id from ${T("f")}`),
        "model.shop.child": model("child", ["r"], `select id_1 as x from ${T("r")}`),
      },
    }
    const path = write(m)
    expect(columnReach(path, "r", "id_1").models.map((one) => one.name)).toEqual(["child"])
    expect(() => columnAnswer(path, "r", "id_1")).not.toThrow()
  })

  test("a real column named like the internal placeholder keeps its edge", () => {
    const m = {
      metadata: { adapter_type: "duckdb" },
      sources: {},
      nodes: {
        "model.shop.f": model("f", [], "select 2 as __altimate_unknown_0__", ["__altimate_unknown_0__"]),
        "model.shop.g": model("g", [], ""),
        "model.shop.r": model("r", ["f", "g"], `select f.__altimate_unknown_0__ as val from ${T("f")} f cross join ${T("g")} g`),
      },
    }
    const lineage = dbtLineage({ manifest_path: write(m), model: "r" })
    expect(lineage.confidence).toBe("high")
    expect(lineage.unexpanded_stars).toBeUndefined()
    expect(JSON.stringify((lineage.raw_lineage as any).column_dict?.val ?? [])).toContain("__altimate_unknown_0__")
  })
})

// Names at the edges: aliases that look like the engine's own names, templates, casts, repeats.
describe("both tools: names at the edges", () => {
  const nodes = (dialect: string, list: any[]) => ({ metadata: { adapter_type: dialect }, sources: {}, nodes: Object.fromEntries(list.map((n) => [n.unique_id, n])) })
  const carried = (a: ColumnAnswer) => a.columns.slice(1).map((c) => `${named(a, c.model)}.${c.column}`)

  test("a real _1 column a select * child inherits stays a column of the child", () => {
    const path = write(nodes("duckdb", [
      model("f", [], "select 1 as id, 2.5 as amount", ["id", "amount"]),
      model("r", ["f"], `select id, amount as _1 from ${T("f")}`),
      model("child", ["r"], `select * from ${T("r")}`),
    ]))
    expect(() => columnReach(path, "child", "_1")).not.toThrow()
    expect(carried(columnAnswer(path, "child", "_1", "upstream"))).toEqual(expect.arrayContaining(["r._1", "f.amount"]))
  })

  test("a real alias named like the engine's _N keeps its edge beside an engine-named twin", () => {
    for (const sql of [`select amount as _1, amount as _col_1 from ${T("f")}`, `select id, amount * 2, amount as _1 from ${T("f")}`]) {
      const path = write(nodes("duckdb", [
        model("f", [], "select 1 as id, 2.5 as amount", ["id", "amount"]),
        model("r", ["f"], sql),
        model("child", ["r"], `select _1 as x from ${T("r")}`),
      ]))
      expect(carried(columnAnswer(path, "f", "amount"))).toEqual(expect.arrayContaining(["r._1", "child.x"]))
    }
  })

  test("a repeated name beside a * doesn't settle: the warehouse renames it", () => {
    // With AS, without AS, and after a quoted name that is a keyword.
    for (const item of ["val as id", "val id", `val as "from", val as id`]) {
      const path = write(nodes("duckdb", [
        model("f", [], "select 1 as id, 2 as val", ["id", "val"]),
        model("r", ["f"], `select *, ${item} from ${T("f")}`),
        model("child", ["r"], `select id_1 as x from ${T("r")}`),
      ]))
      expect(columnReach(path, "r", "id_1").models.map((one) => one.name)).toEqual(["child"])
      expect(() => columnAnswer(path, "r", "id_1")).not.toThrow()
    }
  })

  test("an alias without AS is read, and the end of an expression isn't taken for one", () => {
    const named = { "val id": "id", "count(*) n": "n", "t.col c2": "c2", "'' label": "label", '"My Col"': "my col", "a.b as c": "c", "f.*": "*",
      // An operator word after a dot is a column name; a complete interval literal can carry an alias.
      "t.mod id": "id", "t.div total": "total", "interval '' id": "id", "interval 1 day total": "total",
      // A quoted name drops its own doubled quote; Unicode names are names.
      '"a""b"': 'a"b', 'x as "a""b"': 'a"b', "`a``b`": "a`b", '"a``b"': "a``b", "allé": "allé", "x allé": "allé", "t.日本": "日本",
      // `isnull` and `notnull` end an expression, and `filter` takes `(`: the next word is an alias.
      "x isnull flag": "flag", "x notnull flag": "flag", "filter _1": "_1", "count(*) filter (where x) n": "n" }
    for (const [item, name] of Object.entries(named)) expect(itemName(item)).toBe(name)
    for (const item of ["x is null", "x is not true", "case when a > 0 then 1 else 0 end", "sum(x) over w", "a and b", "a + b",
      "a div b", "a mod b", "a xor b", "x between a and b", "interval '' day", "interval 1 day", "interval 1.5 hour", "interval '' days",
      "interval '' minute", `x collate "C"`, "amount::numeric"])
      expect(itemName(item)).toBeNull()
  })

  test("a COLUMNS() alias without a \\N marker is the output's name, not a template", () => {
    const path = write(nodes("duckdb", [
      model("f", [], "select 1 as id, 2.5 as amount", ["id", "amount"]),
      model("r", ["f"], `select id, columns('amount') as total, columns('amount') as "x_\\0" from ${T("f")}`),
      model("child", ["r"], `select * from ${T("r")}`),
    ]))
    const lineage = dbtLineage({ manifest_path: path, model: "child" })
    const names = Object.keys((lineage.raw_lineage as any).column_dict ?? {})
    expect(names).toContain("total")
    expect(names).not.toContain("x_\\0")
  })

  test("a quoted name holding a paren doesn't hide a COLUMNS() template", () => {
    const path = write(nodes("duckdb", [
      model("f", [], `select 1 as id, 2.5 as "amount)"`, ["id", "amount)"]),
      model("r", ["f"], `select id, columns("amount)") as "x_\\0" from ${T("f")}`),
      model("child", ["r"], `select * from ${T("r")}`),
    ]))
    const lineage = dbtLineage({ manifest_path: path, model: "child" })
    expect(Object.keys((lineage.raw_lineage as any).column_dict ?? {})).not.toContain("x_\\0")
  })

  test("a COLUMNS() call elsewhere in the SQL leaves a real backslash alias a column", () => {
    const path = write(nodes("duckdb", [
      model("f", [], "select 1 as id, 2.5 as amount", ["id", "amount"]),
      model("r", ["f"], `select id, amount as "col_\\0" from ${T("f")} where columns('amount') > 0`),
      model("child", ["r"], `select * from ${T("r")}`),
    ]))
    const lineage = dbtLineage({ manifest_path: path, model: "child" })
    expect(Object.keys((lineage.raw_lineage as any).column_dict ?? {}).sort()).toEqual(["col_\\0", "id"])
  })

  test("on Postgres and Redshift a cast of a column is named after it, so the trace goes on", () => {
    for (const dialect of ["postgres", "redshift"]) {
      for (const cast of ["amount::numeric", "cast(amount as numeric)", "amount::int[]", "cast(amount as int[])", `amount::"numeric"`, "amount::numeric::int",
        "amount::int[3]", "amount::pg_catalog.numeric", "amount::double precision", "amount::numeric(10, 2)"]) {
        if (dialect === "redshift" && cast.includes("[")) continue // Redshift has no array types
        const path = write(nodes(dialect, [
          model("orders", [], "select 1 as order_id, 2.5 as amount", ["order_id", "amount"]),
          model("r", ["orders"], `select order_id, ${cast} from ${T("orders")}`),
          model("child", ["r"], `select order_id, amount from ${T("r")}`),
        ]))
        expect(carried(columnAnswer(path, "orders", "amount"))).toEqual(expect.arrayContaining(["r.amount", "child.amount"]))
        const up = columnAnswer(path, "child", "amount", "upstream")
        expect(up.may_carry.map((m) => m.name)).not.toContain("orders")
      }
    }
    // A quoted name that is a keyword doesn't end the SELECT list, so the cast after it is still read.
    const quoted = write(nodes("postgres", [
      model("orders", [], `select 1 as "order", 2.5 as amount`, ["order", "amount"]),
      model("r", ["orders"], `select "order", amount::numeric from ${T("orders")}`),
    ]))
    expect(carried(columnAnswer(quoted, "orders", "amount"))).toEqual(["r.amount"])
    // `_col_N` counts SELECT items from 0, unnamed or not: each of two casts keeps its own column's name.
    const two = write(nodes("postgres", [
      model("orders", [], "select 1 as order_id, 2 as status, 2.5 as amount", ["order_id", "status", "amount"]),
      model("r", ["orders"], `select order_id::int, status, amount::numeric from ${T("orders")}`),
    ]))
    expect(carried(columnAnswer(two, "orders", "amount"))).toEqual(["r.amount"])
    expect(carried(columnAnswer(two, "orders", "order_id"))).toEqual(["r.order_id"])
    // Elsewhere the warehouse picks another name: the engine's label stays.
    const duck = write(nodes("duckdb", [
      model("orders", [], "select 1 as order_id, 2.5 as amount", ["order_id", "amount"]),
      model("r", ["orders"], `select order_id, amount::decimal(10,2) from ${T("orders")}`),
    ]))
    expect(carried(columnAnswer(duck, "orders", "amount"))).toEqual(["r._col_1"])
  })

  test("a column name that starts with all or distinct isn't read as a SELECT modifier", () => {
    for (const name of ["allocation", "distinct_users", "all_time", "all$x"]) {
      const path = write(nodes("postgres", [
        model("f", [], `select 2.5 as ${name}`, [name]),
        model("r", ["f"], `with q as (select * from ${T("f")}) select ${name}::numeric from q`),
        model("child", ["r"], `select * from ${T("r")}`),
      ]))
      expect(() => columnReach(path, "r", name)).not.toThrow()
      expect(() => columnAnswer(path, "r", name)).not.toThrow()
      const lineage = dbtLineage({ manifest_path: path, model: "child" })
      expect(Object.keys((lineage.raw_lineage as any).column_dict ?? {})).toContain(name)
    }
  })

  test("a cast after a SELECT modifier is named after its column, so a settled model has it", () => {
    // Most throw "r has no column amount" on main, where the modifier or the parentheses hid the cast.
    // `distinct on (id) id, …` and `top 5 amount…` already answer there; they stay as controls.
    for (const dialect of ["postgres", "redshift"]) {
      const lists = ["distinct(amount)::numeric, id", "all(amount)::numeric, id", "distinct ((amount))::numeric, id", "id, (amount)::numeric",
        "id, cast((amount) as numeric)"]
      // DISTINCT ON is Postgres only; TOP is Redshift's.
      if (dialect === "postgres")
        lists.push("distinct on(id)amount::numeric, id", "distinct on (coalesce(id, 0)) id, amount::numeric", "distinct on (id) id, amount::numeric")
      if (dialect === "redshift") lists.push("top 5amount::numeric, id", "top 5 amount::numeric, id")
      for (const list of lists) {
        const path = write(nodes(dialect, [
          model("f", [], "select 1 as id, 2.5 as amount", ["id", "amount"]),
          model("r", ["f"], `with q as (select * from ${T("f")}) select ${list} from q`),
          model("child", ["r"], `select * from ${T("r")}`),
        ]))
        expect(() => columnReach(path, "r", "amount")).not.toThrow()
        expect(carried(columnAnswer(path, "r", "amount"))).toEqual(["child.amount"])
      }
    }
  })

  test("a qualified column named like a literal keeps its name through a cast", () => {
    for (const dialect of ["postgres", "redshift"]) {
      for (const [name, cast] of [["end", "q.end::int"], ["end", "cast(q.end as int)"], ["end", "(q.end)::int"], ["null", "q.null::int"], ["true", "q.true::int"]]) {
        const path = write(nodes(dialect, [
          model("f", [], `select 1 as id, 2 as "${name}"`, ["id", name!]),
          model("r", ["f"], `with q as (select * from ${T("f")}) select id, ${cast} from q`),
          model("child", ["r"], `select * from ${T("r")}`),
        ]))
        expect(() => columnReach(path, "r", name!)).not.toThrow()
        expect(carried(columnAnswer(path, "r", name!))).toEqual([`child.${name}`])
      }
    }
  })

  // Every cast form the reviews of this reader found, with the name Postgres gives it (null: not a cast of a column, so
  // the engine's `_col_N` stays). Items are as `selectItems` hands them over: string literals already stripped to `''`.
  const CAST_FORMS: [string, string | null][] = [
    // Whole-item casts of a column.
    ["amount::numeric", "amount"], ["cast(amount as numeric)", "amount"], ["t.amount::numeric", "amount"],
    ["cast(t.amount as numeric)", "amount"], ["amount::int[]", "amount"], ["cast(amount as int[])", "amount"],
    ["amount::int[3]", "amount"], ['amount::"numeric"', "amount"], ["amount::pg_catalog.numeric", "amount"],
    ["amount::double precision", "amount"], ["amount::numeric(10, 2)", "amount"], ["cast(amount as numeric(10, 2))", "amount"],
    ["amount::timestamp(3) with time zone", "amount"], ["amount::geometry(Point,4326)", "amount"],
    ["cast(amount as geometry(Point, 4326))", "amount"], ["amount::varchar(max)", "amount"],
    // Chains and parentheses.
    ["amount::numeric::int", "amount"], ["cast(amount as numeric)::int", "amount"], ["cast(cast(amount as numeric) as int)", "amount"],
    ["(amount::numeric)::int", "amount"], ["(amount)::numeric", "amount"], ["((amount))::numeric", "amount"],
    ["cast((amount) as numeric)", "amount"], ["(amount)", "amount"],
    // No space beside `as`, and quoted names.
    ["cast((amount)as numeric)", "amount"], ['cast("amount"as numeric)', "amount"], ['cast(amount as"numeric")', "amount"],
    ['"Amount"::int', "amount"], ['("a""b")::numeric', 'a"b'], ['("null")::int', "null"], ['"a``b"::int', "a``b"], ['`a""b`::int', 'a""b'],
    // Qualified names that read like literals or keywords.
    ["q.end::int", "end"], ["cast(q.end as int)", "end"], ["(q.end)::int", "end"], ["q.null::int", "null"], ["q.true::int", "true"],
    ["cast(t.has as int)", "has"], ["allé::numeric", "allé"],
    // Not a cast of a column.
    ["amount", null], ["t.amount", null], ["(null)::int", null], ["(true)::boolean", null], ["(1)::int", null], ["1::int", null],
    ["cast(1.5 as numeric)", null], ["(1.0)::numeric", null], ["''::int", null], ["coalesce(amount)::numeric", null],
    ["-(amount)::numeric", null], ["(amount)::numeric * 2", null], ["(amount + 1)::int", null], ["amount::numeric + 1", null],
    ["cast(amount as int) * 2", null], ["amount::text || ''", null], ["cast(amount as int) between 1 and 2", null],
    ["amount::numeric is not null", null], ["amount::int in (1, 2)", null], ["amount::numeric as _col_1", null],
    ["amount::timestamp at time zone ''", null], ["amount::text collate \"C\"", "amount"], ['amount collate "C"', "amount"], ["(amount)::text collate pg_catalog.default", "amount"],
    ["amount::text collate", null], ["1::text collate \"C\"", null], ["arr[1]::int", null], ["cast(amount)", null],
    ["cast(amount as)", null], ["amount::", null], ["(amount", null],
  ]

  test("castColumn reads every cast form found so far", () => {
    const wrong = CAST_FORMS.filter(([item, name]) => castColumn(item) !== name).map(([item, name]) => `${item} → ${castColumn(item)} (want ${name})`)
    expect(wrong).toEqual([])
  })

  test("castColumn gives nothing, rather than overflowing, for deeply nested parentheses", () => {
    expect(castColumn(`${"(".repeat(50_000)}amount${")".repeat(50_000)}::int`)).toBeNull()
    expect(castColumn(`${"(".repeat(20)}amount${")".repeat(20)}::int`)).toBe("amount")
  })

  test("an E glued to a quote ends a name, so it starts no escape string", () => {
    // `ée'a\'` is the name `ée` and the plain string 'a\'; the items after it stay where they are.
    const sql = "select ée'a\\', c::int, 'b', b::int from t"
    expect(selectItems(stripSql(sql, "postgres"))).toEqual(["ée''", "c::int", "''", "b::int"])
    const casts = [{ source: "m|c", to: "_col_1" }, { source: "m|b", to: "_col_3" }]
    expect(warehouseNames(casts, stripSql(sql, "postgres"), "postgres")).toEqual(["c", "b"])
    // Every non-ASCII character continues a name, as in Postgres's scanner: a letter outside the BMP, a combining mark,
    // a currency sign, an emoji, a middle dot.
    for (const name of ["𐐨e", "xe\u0301e", "€e", "😀e", "x·e"]) {
      expect(selectItems(stripSql(`select ${name}'a\\', c::int, 'b', b::int from t`, "postgres"))).toEqual([`${name}''`, "c::int", "''", "b::int"])
    }
    // An E that starts its own token is still an escape string.
    expect(stripSql("select E'it\\'s, x', (E'a\\'b') as c from t", "postgres")).toBe("select '', ('') as c from t")
  })

  test("only the Postgres family reads E'…' as an escape string; elsewhere e is a column", () => {
    // A dialect named in any case, or as `postgresql`, is the same dialect.
    for (const dialect of ["postgres", "redshift", "duckdb", "materialize", "cockroachdb", "risingwave", "datafusion", "Postgres", "POSTGRES", "postgresql", "PostgreSQL", "Redshift", "DuckDB", "Materialize"]) {
      expect(stripSql("select e'label' from t", dialect)).toBe("select '' from t")
      expect(stripSql("select E'it\\'s, x', c from t", dialect)).toBe("select '', c from t")
      expect(namesColumn("select e'label' from t", "e", dialect)).toBe(false)
    }
    for (const dialect of ["mysql", "tsql", "snowflake", "bigquery", "databricks", "spark", "clickhouse", "trino", "constructor"]) {
      expect(stripSql("select e'label' from t", dialect)).toBe("select e'' from t")
      expect(stripSql("select E'label' as x from t", dialect)).toBe("select E'' as x from t")
      expect(namesColumn("select e'label' from t", "e", dialect)).toBe(true)
    }
  })

  test("an adapter named like an Object method is answered like any other adapter the engine doesn't know", () => {
    const answer = (adapter: string) => {
      const a = columnAnswer(write(nodes(adapter, [model("f", [], "select 1 as id", ["id"]), model("r", ["f"], `select id from ${T("f")}`)])), "f", "id")
      return { carried: carried(a), mayCarry: a.may_carry.map((m) => `${m.name}:${m.reason}`) }
    }
    const unknown = answer("no-such-adapter")
    expect(unknown.mayCarry).toEqual(["r:unresolved"])
    for (const adapter of ["constructor", "toString"]) expect(answer(adapter)).toEqual(unknown)
  })

  test("every caller reads the model's SQL in the model's dialect", () => {
    // MySQL: `e'label'` is the column `e` with an alias, so the model that names it may read it.
    const mysql = write(nodes("mysql", [model("f", [], "select 1 as e", ["e"]), model("r", ["f"], `select e'label' from ${T("f")}`)]))
    const reach = columnReach(mysql, "f", "e")
    expect([...reach.models, ...reach.uncertain].map((one) => one.name)).toEqual(["r"])
    // Materialize: an escape string hides no column after it, so `val` in the WHERE keeps `r` a possible reader.
    for (const dialect of ["materialize", "cockroachdb", "risingwave", "datafusion"]) {
      const path = write(nodes(dialect, [
        model("f", [], "select 1 as id, 2 as val, 'x' as note", ["id", "val", "note"]),
        model("r", ["f"], `select id from ${T("f")} where note <> E'it\\'s' and val > 0 and note <> 'b'`),
      ]))
      expect(columnReach(path, "f", "val").uncertain.map((one) => one.name)).toEqual(["r"])
      expect(columnAnswer(path, "f", "val").may_carry.map((m) => [m.name, m.reason])).toEqual([["r", "names_column"]])
    }
    // Text an escape string hides is no SQL: no `*`, positional name, row value, nested WITH or UNNEST.
    for (const hidden of [", *, ", "$1", "|| f ||", "(with x as (", "unnest("]) {
      const path = write(nodes("materialize", [
        model("f", [], "select 1 as id, 2 as val, 'x' as note", ["id", "val", "note"]),
        model("r", ["f"], `select id from ${T("f")} as f where val > 0 and note <> E'a\\' ${hidden} \\''`),
      ]))
      const a = columnAnswer(path, "f", "val")
      expect([hidden, a.may_carry.map((m) => [m.name, m.reason]), a.flags]).toEqual([hidden, [["r", "names_column"]], []])
    }
    // Text inside an escape string is no column: nothing carries `amount` to a `_1` the model never wrote.
    const strings = write(nodes("materialize", [
      model("t", [], "select 1 as amount", ["amount"]),
      model("r", ["t"], `select E'a\\' as _1, "x\\'y"' as s, amount::int from ${T("t")}`),
      model("child", ["r"], `select * from ${T("r")}`),
    ]))
    expect(carried(columnAnswer(strings, "t", "amount")).filter((c) => c.endsWith("._1"))).toEqual([])
    // dbt_lineage names Postgres's casts by the same text: the hidden `as _1` keeps no `_1`.
    const pg = write(nodes("postgres", [
      model("t", [], "select 1 as amount", ["amount"]),
      model("r", ["t"], `select E'a\\' as _1, "x\\'y"' as s, amount::int from ${T("t")}`),
    ]))
    expect(dbtLineage({ manifest_path: pg, model: "r" }).raw_lineage.column_dict).toEqual({ amount: expect.anything() })
  })

  test("in DuckDB, a Unicode space before E'…' ends the name before it, as an ASCII space does", () => {
    // DuckDB reads these as spaces before it tokenizes; Postgres reads them as name characters.
    for (const space of [" ", "\u00a0", "\u2000", "\u2009", "\u200b", "\u202f", "\u205f", "\u2060", "\u3000", "\ufeff"]) {
      const sql = `select 1,${space}E'it\\'s pivot', c from t`
      expect(stripSql(sql, "duckdb")).toBe(`select 1,${space}'', c from t`)
      expect(shapeFlags(sql, "duckdb")).toEqual([])
      expect(quotingIsClear(sql, "duckdb")).toBe(true)
    }
    expect(stripSql("select 1,\u00a0E'it\\'s pivot', c from t", "postgres")).toBe("select 1,\u00a0E''s pivot', c from t")
    // Any other non-ASCII character still continues a name in DuckDB.
    expect(selectItems(stripSql("select ée'a\\', c::int, 'b', b::int from t", "duckdb"))).toEqual(["ée''", "c::int", "''", "b::int"])
  })

  test("regexp and rlike can name a type after ::, as on main before the shared word list", () => {
    expect(castColumn("amount::public.regexp")).toBe("amount")
    expect(castColumn("amount::regexp")).toBe("amount")
    expect(castColumn("amount::rlike")).toBe("amount")
    // The other operator words still end a cast: they can't name a Postgres type.
    for (const word of ["any", "all", "some", "exists", "like", "and"]) expect(castColumn(`amount::${word}`)).toBeNull()
  })

  test("a Postgres E'' string with an escaped quote doesn't shift the SELECT items", () => {
    const path = write(nodes("postgres", [
      model("f", [], "select 1 as id, 2 as b, 3 as c", ["id", "b", "c"]),
      model("r", ["f"], `select id, E'it\\'s, (b)::int, example', c::int, b as b from ${T("f")}`),
      model("child", ["r"], `select * from ${T("r")}`),
    ]))
    expect(carried(columnAnswer(path, "f", "c"))).toEqual(expect.arrayContaining(["r.c", "child.c"]))
    expect(carried(columnAnswer(path, "f", "c"))).not.toEqual(expect.arrayContaining(["r.b"]))
  })

  test("a keyword ends a SELECT list only as a whole name, in any script", () => {
    expect(selectItems("select éfrom, id from t")).toEqual(["éfrom", "id"])
    expect(selectItems("select fromage, prix_é from t where x")).toEqual(["fromage", "prix_é"])
    expect(selectItems("select 日本, id from t")).toEqual(["日本", "id"])
    // A name outside the BMP is two UTF-16 units; the keyword check reads the whole code point before `from`.
    expect(selectItems("select 𐐨from, id from t")).toEqual(["𐐨from", "id"])
  })

  test("every SELECT list is found and split at whole-name keywords only, in any script", () => {
    // `éselect` and `selecté` are names, so the outer list is the last SELECT.
    expect(selectItems("with éselect as (select 1 as x), selecté as (select 2 as y) select a from éselect, selecté")).toEqual(["a"])
    // `fromé` is a name, so it ends no list.
    expect(selectItems("select fromé, id from t")).toEqual(["fromé", "id"])
    // `réunion` is a function's name, not a set operator: the SELECT inside it names its own outputs.
    expect(everySelectItems("select réunion((select max(x) as top from t)) as n from u")).toEqual([
      ["réunion((select max(x) as top from t)) as n"],
      ["max(x) as top"],
    ])
  })

  test("brackets that close two arrays or subscripts (`]]`) end there, so no SELECT item or list is hidden", () => {
    expect(selectItems(stripSql("select a[b[1]] as x, c[2] as y from t", "postgres"))).toEqual(["a[b[1]] as x", "c[2] as y"])
    const nested = stripSql("select array[[1]], (select 42 as _1), array[2]", "postgres")
    expect(everySelectItems(nested)).toEqual([["array[[1]]", "(select 42 as _1)", "array[2]"], ["42 as _1"]])
    // The subquery writes `_1`, so it isn't the engine's.
    expect(engineMade("_1", nested)).toBe(false)
  })

  test("a column named filter, given an engine-style alias without AS, writes that alias", () => {
    expect(engineMade("_1", stripSql("select filter _1 from f", "postgres"))).toBe(false)
  })

  test("a star's qualifier may be a name in any script", () => {
    expect(starQualifier("é.*")).toBe("é")
    expect(starQualifier("s.𐐨.*")).toBe("𐐨")
    expect(itemName("é.*")).toBe("*")
  })

  test("an engine-style name inside a Unicode name (é_1) writes no _1, so the engine's twin still goes", () => {
    const path = write(nodes("duckdb", [
      model("f", [], `select 1 as "é_1", 2.5 as amount`, ["é_1", "amount"]),
      model("r", ["f"], `select é_1, amount * 2 from ${T("f")}`),
      model("child", ["r"], `select * from ${T("r")}`),
    ]))
    const raw = dbtLineage({ manifest_path: path, model: "child" }).raw_lineage as any
    expect(raw.error).toBeUndefined()
    const listed = Object.keys(raw.column_dict ?? {})
    expect(listed).toContain("é_1")
    expect(listed).not.toContain("_1")
  })

  test("a Unicode name right after SELECT isn't read as a modifier", () => {
    const path = write(nodes("postgres", [
      model("f", [], `select 2.5 as "allé"`, ["allé"]),
      model("r", ["f"], `with q as (select * from ${T("f")}) select allé::numeric from q`),
      model("child", ["r"], `select * from ${T("r")}`),
    ]))
    expect(() => columnReach(path, "r", "allé")).not.toThrow()
    const lineage = dbtLineage({ manifest_path: path, model: "child" })
    expect(Object.keys((lineage.raw_lineage as any).column_dict ?? {})).toContain("allé")
  })

  test("mixed and nested cast chains of a column are named after it", () => {
    for (const cast of ["cast(amount as numeric)::int", "cast(cast(amount as numeric) as int)", "(amount::numeric)::int"]) {
      const path = write(nodes("postgres", [
        model("orders", [], "select 1 as order_id, 2.5 as amount", ["order_id", "amount"]),
        model("r", ["orders"], `select order_id, ${cast} from ${T("orders")}`),
      ]))
      expect(carried(columnAnswer(path, "orders", "amount"))).toEqual(["r.amount"])
    }
  })

  test("an expression that only starts with a cast isn't named after the column, and a _col_N the SQL writes stays", () => {
    for (const item of ["amount::numeric is not null", "amount::int in (1, 2)", "cast(amount as int) between 1 and 2", "amount::numeric as _col_1",
      "(amount + 1)::int", "amount::numeric + 1", "cast(amount as int) * 2"]) {
      const path = write(nodes("postgres", [
        model("orders", [], "select 1 as order_id, 2.5 as amount", ["order_id", "amount"]),
        model("r", ["orders"], `select order_id, ${item} from ${T("orders")}`),
      ]))
      expect(carried(columnAnswer(path, "orders", "amount"))).toEqual(["r._col_1"])
    }
  })

  test("DuckDB names a repeated output from a join val_1, and a select * child lists it", () => {
    const path = write(nodes("duckdb", [
      model("a", [], "select 1 as id, 2 as val", ["id", "val"]),
      model("b", [], "select 1 as id, 3 as val", ["id", "val"]),
      model("r", ["a", "b"], `select a.id, a.val, b.val from ${T("a")} a join ${T("b")} b on a.id = b.id`),
      model("child", ["r"], `select * from ${T("r")}`),
    ]))
    const lineage = dbtLineage({ manifest_path: path, model: "child" })
    expect(Object.keys((lineage.raw_lineage as any).column_dict ?? {}).sort()).toEqual(["id", "val", "val_1"])
    // Docs that list the rename add no `val_2`.
    const documented = write(nodes("duckdb", [
      model("a", [], "select 1 as id, 2 as val", ["id", "val"]),
      model("b", [], "select 1 as id, 3 as val", ["id", "val"]),
      model("r", ["a", "b"], `select a.id, a.val, b.val from ${T("a")} a join ${T("b")} b on a.id = b.id`, ["id", "val", "val_1"]),
      model("child", ["r"], `select * from ${T("r")}`),
    ]))
    const listed = dbtLineage({ manifest_path: documented, model: "child" })
    expect(Object.keys((listed.raw_lineage as any).column_dict ?? {}).sort()).toEqual(["id", "val", "val_1"])
    // In list order, as DuckDB names them: `id, id, amount as id_1` is `id, id_1, id_1_1`, with no `id_2`.
    const clash = write(nodes("duckdb", [
      model("f", [], "select 1 as id, 2.5 as amount", ["id", "amount"]),
      model("r", ["f"], `select id, id, amount as id_1 from ${T("f")}`),
      model("child", ["r"], `select * from ${T("r")}`),
    ]))
    const named = dbtLineage({ manifest_path: clash, model: "child" })
    expect(Object.keys((named.raw_lineage as any).column_dict ?? {}).sort()).toEqual(["id", "id_1", "id_1_1"])
    // Names repeat regardless of case: `Val, val` is `val, val_1`.
    const cased = write(nodes("duckdb", [
      model("f", [], "select 1 as id, 2.5 as amount", ["id", "amount"]),
      model("r", ["f"], `select id, amount as Val, id as val from ${T("f")}`),
      model("child", ["r"], `select * from ${T("r")}`),
    ]))
    const folded = dbtLineage({ manifest_path: cased, model: "child" })
    expect(Object.keys((folded.raw_lineage as any).column_dict ?? {}).sort()).toEqual(["id", "val", "val_1"])
  })

  test("a _N written outside the SELECT lists is no alias: a table alias _1 adds no fake _1 column", () => {
    for (const [dialect, sql] of [["duckdb", "select _1.order_id, _1.amount * 2 from"], ["snowflake", "select _1.order_id, _1.amount * 2 from"],
      ["postgres", "select _1.order_id, _1.amount * 2 from"], ["duckdb", "SELECT _1.order_id, _1.amount * 2 FROM"]]) {
      const path = write(nodes(dialect!, [
        model("orders", [], "select 1 as order_id, 2.5 as amount", ["order_id", "amount"]),
        model("r", ["orders"], `${sql} ${T("orders")} _1`),
        model("child", ["r"], `select * from ${T("r")}`),
      ]))
      expect(carried(columnAnswer(path, "orders", "amount"))).not.toEqual(expect.arrayContaining(["r._1"]))
      const lineage = dbtLineage({ manifest_path: path, model: "child" })
      expect(Object.keys((lineage.raw_lineage as any).column_dict ?? {})).not.toContain("_1")
    }
  })

  test("a _col_N written outside the SELECT lists doesn't stop a cast from taking its column's name", () => {
    for (const r of [`select id, amount::numeric from ${T("f")} as _col_1`, `select id, amount::numeric from ${T("f")} where _col_1 > 0`]) {
      const path = write(nodes("postgres", [
        model("f", [], "select 1 as id, 2.5 as amount, 3 as _col_1", ["id", "amount", "_col_1"]),
        model("r", ["f"], r),
      ]))
      expect(carried(columnAnswer(path, "f", "amount"))).toEqual(["r.amount"])
    }
  })

  test("a repeat beside a qualified or CTE-wrapped star doesn't settle, and a join that repeats nothing still does", () => {
    for (const r of [`select f.*, val as id from ${T("f")} f`, `with q as (select *, val as id from ${T("f")}) select * from q`,
      `SELECT f.*, val AS id FROM ${T("f")} f`]) {
      const path = write(nodes("duckdb", [
        model("f", [], "select 1 as id, 2 as val", ["id", "val"]),
        model("r", ["f"], r),
        model("child", ["r"], `select id_1 as x from ${T("r")}`),
      ]))
      expect(() => columnReach(path, "r", "id_1")).not.toThrow()
      expect(() => columnAnswer(path, "r", "id_1")).not.toThrow()
    }
    // A star over one parent that resolves through its alias: a repeat of its own column, two stars that share a
    // column, a quoted qualifier.
    const two = (r: string, col: string) => {
      const path = write(nodes("duckdb", [
        model("orders", [], "select 1 as id, 2 as customer_id", ["id", "customer_id"]),
        model("customers", [], "select 2 as customer_id, 'x' as name", ["customer_id", "name"]),
        model("r", ["orders", "customers"], r),
      ]))
      expect(() => columnReach(path, "r", col)).not.toThrow()
    }
    two(`select o.*, o.id from ${T("orders")} o`, "id_1")
    two(`select o.*, c.* from ${T("orders")} o join ${T("customers")} c on o.customer_id = c.customer_id`, "customer_id_1")
    two(`select "o".*, o.customer_id as id from ${T("orders")} "o"`, "id_1")
    // An alias hides a parent of the same name: `customers` is aliased `orders` here, so `orders.*` reads customers.
    two(`select orders.*, 1 as name from ${T("customers")} orders join ${T("orders")} o2 on orders.customer_id = o2.customer_id`, "name_1")
    // Two parents of one name in different schemas: the relation's schema says which one the star reads, in either order.
    for (const order of [["one_shared", "two_shared"], ["two_shared", "one_shared"]]) {
      const path = write(nodes("duckdb", [
        model("one_shared", [], "select 1 as id", ["id"], { alias: "shared", schema: "one" }),
        model("two_shared", [], "select 2 as other", ["other"], { alias: "shared", schema: "two" }),
        model("r", order, `select f.*, f.id from "shop"."one"."shared" f cross join "shop"."two"."shared" g`),
      ]))
      expect(() => columnReach(path, "r", "id_1")).not.toThrow()
    }
    // An alias resolves in the star's own SELECT: a CTE's alias `orders` for customers doesn't reach the outer `orders.*`.
    const scoped = write(nodes("duckdb", [
      model("orders", [], "select 1 as id, 2 as customer_id", ["id", "customer_id"]),
      model("customers", [], "select 2 as customer_id, 'x' as name", ["customer_id", "name"]),
      model("r", ["orders", "customers"], `with x as (select orders.customer_id from ${T("customers")} orders) select orders.*, 1 as name from ${T("orders")} cross join x`),
    ]))
    expect(() => columnReach(scoped, "r", "nope")).toThrow(/has no column nope/)
    // A name that starts like an end word (`group1`) is a whole name: it ends no FROM clause, so the alias after it holds.
    const words = write(nodes("duckdb", [
      model("orders", [], "select 1 as id", ["id"]),
      model("group1", [], "select 2 as id, 'x' as name", ["id", "name"]),
      model("r", ["orders", "group1"], `select orders.*, 1 as name from ${T("group1")} orders cross join ${T("orders")} o`),
    ]))
    expect(() => columnReach(words, "r", "name_1")).not.toThrow()
    // An alias that is also a clause word in some dialect (`start`, `offset`) still names its relation.
    const aliasWords = write(nodes("duckdb", [
      model("orders", [], "select 1 as id", ["id"]),
      model("group1", [], "select 2 as id, 'x' as name", ["id", "name"]),
      model("r", ["orders", "group1"], `select start.*, start.name from ${T("group1")} as start cross join ${T("orders")} o`),
    ]))
    expect(() => columnReach(aliasWords, "r", "name_1")).not.toThrow()
    // A UNION's branches each name their own list: two stars in two branches repeat nothing.
    const union = write(nodes("duckdb", [
      model("a", [], "select 1 as id", ["id"]),
      model("b", [], "select 2 as id", ["id"]),
      model("r", ["a", "b"], `select a.* from ${T("a")} a union all select b.* from ${T("b")} b`),
    ]))
    expect(() => columnReach(union, "r", "nope")).toThrow(/has no column nope/)
    // `o.*` brings no `name`, so `c.name` repeats nothing and the model's columns stay settled.
    const join = write(nodes("duckdb", [
      model("orders", [], "select 1 as id, 2 as customer_id", ["id", "customer_id"]),
      model("customers", [], "select 2 as customer_id, 'x' as name", ["customer_id", "name"]),
      model("r", ["orders", "customers"], `select o.*, c.name from ${T("orders")} o join ${T("customers")} c on o.customer_id = c.customer_id`),
    ]))
    expect(() => columnReach(join, "r", "nope")).toThrow(/has no column nope/)
  })

  test("an alias in a later UNION branch names no output, so the engine's _col_1 there stays an engine name", () => {
    const path = write(nodes("duckdb", [
      model("a", [], "select 1 as id, 2.5 as amount", ["id", "amount"]),
      model("b", [], "select 2 as id, 3.5 as amount", ["id", "amount"]),
      model("r", ["a", "b"], `select id, amount * 2 from ${T("a")} union all select id, amount as _col_1 from ${T("b")}`),
      model("child", ["r"], `select * from ${T("r")}`),
    ]))
    // The lineage must have worked: the child lists `id`, and no engine error stands in for an empty answer.
    const listed = (manifest: string) => {
      const raw = dbtLineage({ manifest_path: manifest, model: "child" }).raw_lineage as any
      expect(raw.error).toBeUndefined()
      return Object.keys(raw.column_dict ?? {})
    }
    expect(listed(path)).toContain("id")
    expect(listed(path)).not.toContain("_col_1")
    // However far indentation puts the operator from the branch's SELECT.
    const indented = write(nodes("duckdb", [
      model("a", [], "select 1 as id, 2.5 as amount", ["id", "amount"]),
      model("b", [], "select 2 as id, 3.5 as amount", ["id", "amount"]),
      model("r", ["a", "b"], `select id, amount * 2 from ${T("a")} union all\n${" ".repeat(60)}(\n${" ".repeat(60)}select id, amount as _col_1 from ${T("b")})`),
      model("child", ["r"], `select * from ${T("r")}`),
    ]))
    expect(listed(indented)).toContain("id")
    expect(listed(indented)).not.toContain("_col_1")
  })

  test("a column that starts like an end word (order1) doesn't end the SELECT list before a written _1", () => {
    const path = write(nodes("duckdb", [
      model("f", [], "select 1 as order1, 2.5 as amount", ["order1", "amount"]),
      model("r", ["f"], `select order1, amount as _1 from ${T("f")}`),
      model("child", ["r"], `select * from ${T("r")}`),
    ]))
    const raw = dbtLineage({ manifest_path: path, model: "child" }).raw_lineage as any
    expect(Object.keys(raw.column_dict ?? {}).sort()).toEqual(["_1", "order1"])
  })

  test("a _N written in upper-case SQL is still a real alias", () => {
    const path = write(nodes("duckdb", [
      model("f", [], "select 1 as id, 2.5 as amount", ["id", "amount"]),
      model("r", ["f"], `SELECT id, amount AS _1 FROM ${T("f")}`),
      model("child", ["r"], `select * from ${T("r")}`),
    ]))
    const lineage = dbtLineage({ manifest_path: path, model: "child" })
    expect(Object.keys((lineage.raw_lineage as any).column_dict ?? {}).sort()).toEqual(["_1", "id"])
  })

  test("dbt_lineage keeps a written _1 beside a renamed cast, and an output named __proto__", () => {
    const written = write(nodes("postgres", [
      model("orders", [], "select 1 as order_id, 2.5 as amount", ["order_id", "amount"]),
      model("r", ["orders"], `select amount as _1, amount::numeric from ${T("orders")}`),
    ]))
    expect(Object.keys((dbtLineage({ manifest_path: written, model: "r" }).raw_lineage as any).column_dict ?? {}).sort()).toEqual(["_1", "amount"])
    const proto = write(nodes("postgres", [
      model("f", [], `select 1 as id, 2 as "__proto__"`, ["id", "__proto__"]),
      model("r", ["f"], `select id, "__proto__"::numeric from ${T("f")}`),
    ]))
    expect(Object.keys((dbtLineage({ manifest_path: proto, model: "r" }).raw_lineage as any).column_dict ?? {}).sort()).toEqual(["__proto__", "id"])
  })

  test("dbt_lineage names a model's own unaliased cast after its column on Postgres and Redshift, as column_answer does", () => {
    for (const dialect of ["postgres", "redshift"]) {
      const path = write(nodes(dialect, [
        model("orders", [], "select 1 as order_id, 2.5 as amount", ["order_id", "amount"]),
        model("r", ["orders"], `select order_id, amount::numeric from ${T("orders")}`),
      ]))
      const lineage = dbtLineage({ manifest_path: path, model: "r" })
      expect(Object.keys((lineage.raw_lineage as any).column_dict ?? {}).sort()).toEqual(["amount", "order_id"])
    }
  })

  test("the text line says how many may-carry models are only not traced, without suggesting no effect", () => {
    const path = write(nodes("duckdb", [
      model("f", [], "select 1 as id, 2 as val", ["id", "val"]),
      model("r", ["f"], `select id from ${T("f")} where id > 0`),
    ]))
    expect(describeAnswer(columnAnswer(path, "f", "val"))).toContain("; 1 more of the 1 downstream may carry it, 1 of them not traced (no sign either way)")
  })
})

