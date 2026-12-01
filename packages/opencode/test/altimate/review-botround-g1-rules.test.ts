import { describe, test, expect } from "bun:test"
import { detectModelPatterns, detectSchemaYmlPatterns, DEFAULT_RUBRIC, type ChangedFile } from "../../src/altimate/review"
import { finalSelectNames, selectListNames } from "../../src/altimate/review/select-list"
import {
  incrementalFilter,
  incrementalFindings,
  inlineConfig,
  snapshotFindings,
  snapshotYmlFindings,
} from "../../src/altimate/review/incremental-semantics"
import { detectTestAdequacy } from "../../src/altimate/review/test-adequacy"
import { detectUnitTestFixtures } from "../../src/altimate/review/unit-tests"

/** Regressions for the deterministic dbt rules, one case per confirmed defect. */

const modified = (path: string, added: string[] = []): ChangedFile => ({
  path,
  status: "modified",
  diff: added.map((l) => "+" + l).join("\n"),
})
const rules = (fs: { rule?: string }[]) => fs.map((f) => f.rule)

describe("select list", () => {
  test("a quoted output name holding `from` or a comma is one item", () => {
    expect(selectListNames('select id, 1 as "from" from t')).toEqual(["id", "from"])
    expect(selectListNames('select 1 as "a,b", id from t')).toEqual(["a,b", "id"])
  })
  test("DISTINCT ON (…) is skipped before the first item", () => {
    expect(selectListNames("select distinct on (o.id) o.id, o.ts from t o")).toEqual(["id", "ts"])
  })
  test("a fully quoted qualified column keeps its name", () => {
    expect(selectListNames('select "o"."id", x from t o')).toEqual(["id", "x"])
  })
  test("a `--` comment ends at a CR line break", () => {
    expect(selectListNames("select id, -- c\r name from t")).toEqual(["id", "name"])
  })
  test("a SELECT with no FROM stops at ORDER BY / LIMIT", () => {
    expect(selectListNames("select 1 as one, 2 as two order by one")).toEqual(["one", "two"])
    expect(selectListNames("select 1 as one, 2 as two limit 1")).toEqual(["one", "two"])
  })
  test("a CTE name defined twice (nested WITH) is ambiguous: unknown", () => {
    const sql = "with a as (with final as (select x from t) select * from final), final as (select id from a) select * from final"
    expect(finalSelectNames(sql)).toBeNull()
    expect(finalSelectNames("with final as (select id from t) select * from final")).toEqual(["id"])
  })
})

describe("snapshot and incremental semantics", () => {
  const snap = (oldSql: string, newSql: string) =>
    snapshotFindings({ file: modified("snapshots/s.sql"), model: "s", oldSql, newSql, prText: "" })

  test("case inside a double-quoted name or string is a change", () => {
    expect(rules(snap('select "Amount" from t', 'select "amount" from t'))).toEqual(["dbt-semantics:snapshot-logic-no-plan"])
    expect(snap("select AMOUNT from t", "select amount from t")).toEqual([])
  })
  test("whitespace inside a literal is a change; outside it is not", () => {
    expect(rules(snap("select 'a  b' as x from t", "select 'a b' as x from t"))).toEqual(["dbt-semantics:snapshot-logic-no-plan"])
    expect(snap("select  'a b' as x\nfrom t", "select 'a b' as x from t")).toEqual([])
  })
  test("Jinja whitespace control is formatting", () => {
    expect(snap("select id from {{ ref('x') }}", "select id from {{- ref('x') -}}")).toEqual([])
    expect(snap("{% if a %}select 1{% endif %}", "{%- if a -%}select 1{%- endif -%}")).toEqual([])
  })
  test("a changed unique_key or updated_at on an existing snapshot is reported", () => {
    const cfg = (k: string, ts: string) => `{{ config(strategy='timestamp', unique_key='${k}', updated_at='${ts}') }}\nselect * from t`
    expect(snap(cfg("id", "ts"), cfg("customer_id", "ts")).map((f) => f.title)).toEqual(["s: snapshot `unique_key` changed"])
    expect(snap(cfg("id", "ts"), cfg("id", "modified_at")).map((f) => f.title)).toEqual(["s: snapshot `updated_at` changed"])
    expect(snap(cfg("id", "ts"), cfg("id", "ts"))).toEqual([])
    const yml = (k: string) => `snapshots:\n  - name: s\n    config:\n      strategy: timestamp\n      unique_key: ${k}\n      updated_at: ts\n`
    const ymlFile = modified("snapshots/s.yml")
    expect(snapshotYmlFindings(ymlFile, yml("id"), yml("customer_id")).map((f) => f.title)).toEqual(["s: snapshot `unique_key` changed"])
  })
  test("a nested {% if %} inside the incremental branch does not cut the filter", () => {
    const m = (k: number) =>
      `select * from t\n{% if is_incremental() %}\nwhere ts > (select max(ts) from {{ this }})\n{% if var('r', none) %} and r = 1 {% endif %}\nand k > ${k}\n{% else %}\nwhere true\n{% endif %}`
    expect(incrementalFilter(m(1))).not.toBe(incrementalFilter(m(2)))
    expect(incrementalFilter(m(1))).toContain("k > 1")
    expect(incrementalFilter(m(1))).not.toContain("true")
  })
  test("a config() inside a Jinja comment is ignored", () => {
    expect(inlineConfig("{{ config(materialized='incremental') }}\n{# {{ config(materialized='table') }} #}").materialized).toBe("'incremental'")
  })
  test("reordered keys in a dict-valued partition_by are not a change", async () => {
    const m = (p: string) => `{{ config(materialized='incremental', partition_by=${p}) }}\nselect * from t`
    const run = (o: string, n: string) =>
      incrementalFindings({
        file: modified("models/m.sql"),
        model: "m",
        oldSql: m(o),
        newSql: m(n),
        added: [],
        dialect: "bigquery",
        dialectKnown: true,
        prText: "",
        hasExposures: false,
        sliceVars: [],
        columnDelta: async () => ({ added: [], removed: [] }),
      })
    expect(await run("{'field': 'd', 'data_type': 'date'}", "{'data_type': 'date', 'field': 'd'}")).toEqual([])
    expect(rules(await run("{'field': 'd', 'data_type': 'date'}", "{'field': 'e', 'data_type': 'date'}"))).toEqual([
      "dbt-semantics:incremental-partition-change",
    ])
  })
})

describe("data test adequacy", () => {
  const rule = (fs: { evidence?: { result?: unknown } }[]) => fs.map((f) => (f.evidence?.result as { rule: string }).rule)
  const test1 = "models:\n  - name: m\n    columns:\n      - name: id\n        data_tests:\n          - not_null\n"

  test("a multi-segment model path is stripped whole", () => {
    const layout = { root: "", dirs: { model: ["warehouse/models"], snapshot: [], seed: [], macro: [], test: [], analysis: [] } }
    const out = detectTestAdequacy({
      file: { path: "warehouse/models/marts/_m.yml", status: "modified" },
      oldContent: "models: []\n",
      newContent: test1,
      projectYml: "name: p\ndata_tests:\n  p:\n    marts:\n      +severity: warn\n",
      layout,
    })
    expect(rule(out)).toEqual(["test-inherits-warn"])
  })
  test("tests added on source tables are checked", () => {
    const src = "sources:\n  - name: raw\n    tables:\n      - name: orders\n        columns:\n          - name: id\n            data_tests:\n              - unique\n"
    const out = detectTestAdequacy({
      file: { path: "models/staging/_src.yml", status: "modified" },
      oldContent: "sources: []\n",
      newContent: src,
      projectYml: "name: p\ndata_tests:\n  +severity: warn\n",
    })
    expect(rule(out)).toEqual(["test-inherits-warn"])
  })
  test("the `{name, test_name}` form is read by its test_name", () => {
    const y = "models:\n  - name: m\n    columns:\n      - name: id\n        data_tests:\n          - name: m_id_rel\n            test_name: relationships\n            arguments:\n              to: ref('m')\n              field: id\n"
    expect(rule(detectTestAdequacy({ file: { path: "models/_m.yml", status: "added" }, newContent: y }))).toEqual([
      "test-compares-model-with-itself",
    ])
  })
  test("literal case counts when comparing aggregation expressions", () => {
    const y = (cmp: string) =>
      `models:\n  - name: m\n    data_tests:\n      - dbt_expectations.expect_table_aggregation_to_equal_other_table:\n          expression: "sum(case when s = 'A' then 1 end)"\n          compare_model: ref('m')\n          compare_expression: "${cmp}"\n`
    const run = (cmp: string) => rule(detectTestAdequacy({ file: { path: "models/_m.yml", status: "added" }, newContent: y(cmp) }))
    expect(run("sum(case when s = 'a' then 1 end)")).toEqual([])
    expect(run("SUM(case when S = 'A' then 1 end)")).toEqual(["test-compares-model-with-itself"])
  })
  test("inherited severity and threshold are reported independently", () => {
    const y = "models:\n  - name: m\n    columns:\n      - name: id\n        data_tests:\n          - not_null\n          - unique:\n              config:\n                severity: error\n"
    const out = detectTestAdequacy({
      file: { path: "models/_m.yml", status: "modified" },
      oldContent: "models: []\n",
      newContent: y,
      projectYml: "name: p\ndata_tests:\n  +severity: warn\n  +error_if: '>10'\n",
    })
    expect(rule(out)).toEqual(["test-inherits-warn", "test-inherits-threshold"])
  })
})

describe("unit test fixtures", () => {
  const file = { path: "models/_u.yml", status: "modified" as const }
  const t = (name: string, model: string, rows: string) =>
    `  - name: ${name}\n    model: ${model}\n    given:\n      - input: ref('a')\n        rows: ${rows}\n    expect:\n      rows: []\n`
  test("reordered keys in an unchanged unit test are not a change", () => {
    const before = "unit_tests:\n" + t("t1", "fct", "[]")
    const after = "unit_tests:\n  - model: fct\n    name: t1\n    expect:\n      rows: []\n    given:\n      - rows: []\n        input: ref('a')\n"
    expect(detectUnitTestFixtures(file, before, after)).toEqual([])
    expect(detectUnitTestFixtures(file, undefined, after)).toHaveLength(1)
  })
  test("tests are keyed by model and name", () => {
    const before = "unit_tests:\n" + t("t1", "a", "[{id: 1}]")
    const after = "unit_tests:\n" + t("t1", "b", "[]") + t("t1", "a", "[{id: 1}]")
    expect(detectUnitTestFixtures(file, before, after).map((f) => f.model)).toEqual(["b"])
  })
})

describe("model pattern detectors", () => {
  const run = (sql: string, added: string[]) => detectModelPatterns(modified("models/marts/m.sql", added), sql, DEFAULT_RUBRIC)

  test("count( distinct …) with a space is not an inflating aggregate", () => {
    const sql = "select a.k, count( distinct b.id) as n\nfrom a\njoin b on a.k = b.k\ngroup by 1"
    expect(run(sql, ["join b on a.k = b.k"]).some((f) => f.category === "fanout")).toBe(false)
    const plain = sql.replace("count( distinct b.id)", "count( b.id)")
    expect(run(plain, ["join b on a.k = b.k"]).some((f) => f.category === "fanout")).toBe(true)
  })

  const selfJoin = (fs: { rule?: string }[]) => fs.some((f) => f.rule === "dbt-patterns:self-join")
  test("self-join: a pre-existing self-join in another CTE does not explain an unrelated new join", () => {
    const sql = [
      "with s as (select x.* from {{ ref('a') }} x join {{ ref('a') }} y on x.p = y.id)",
      "select * from s",
      "join {{ ref('b') }} b on s.id = b.id",
    ].join("\n")
    expect(selfJoin(run(sql, ["join {{ ref('b') }} b on s.id = b.id"]))).toBe(false)
    expect(selfJoin(run(sql, ["with s as (select x.* from {{ ref('a') }} x join {{ ref('a') }} y on x.p = y.id)"]))).toBe(true)
  })
  test("self-join: a function call in an earlier join predicate does not split the join chain", () => {
    const sql = [
      "select * from {{ ref('a') }} a",
      "join {{ ref('b') }} b on lower(a.k) = b.k",
      "join {{ ref('a') }} a2 on a2.id = a.id",
    ].join("\n")
    expect(selfJoin(run(sql, ["join {{ ref('a') }} a2 on a2.id = a.id"]))).toBe(true)
  })

  test("window without PARTITION BY is anchored on that window's line", () => {
    const sql = "select\n  row_number() over (partition by k order by ts) as rn,\n  sum(x) over (order by ts) as s\nfrom t"
    const f = run(sql, sql.split("\n")).find((x) => x.rule === "dbt-patterns:window-no-partition")
    expect((f?.evidence?.result as { line?: string })?.line).toBe("sum(x) over (order by ts) as s")
  })

  test("redundant join predicate: differently cased quoted names are different columns", () => {
    const body = 'select * from a inner join b on a."ID" = b.id inner join c on c.id = b.id and a."id" = b.id'
    expect(run(body, [body]).filter((f) => f.rule === "dbt-patterns:redundant-join-predicate")).toHaveLength(0)
    const same = 'select * from a inner join b on a."ID" = b.id inner join c on c.id = b.id and a."ID" = b.id'
    expect(run(same, [same]).filter((f) => f.rule === "dbt-patterns:redundant-join-predicate")).toHaveLength(1)
  })
})

describe("test removals with a column rename", () => {
  const yml = (cols: string[]) =>
    "models:\n  - name: m\n    columns:\n" + cols.map((c) => `      - name: ${c}\n        data_tests:\n          - unique\n`).join("")
  const removals = (oldCols: string[], newCols: string[]) =>
    detectSchemaYmlPatterns({ path: "models/_m.yml", status: "modified" }, DEFAULT_RUBRIC, {
      oldContent: yml(oldCols),
      newContent: yml(newCols),
    }).filter((f) => f.category === "test_coverage" && /unique/i.test(f.title))
  test("one renamed test cannot account for two removed tests", () => {
    expect(removals(["account_id", "order_id"], ["purchase_id"]).length).toBe(2)
  })
  test("a clean one-to-one rename is still not a removal", () => {
    expect(removals(["order_id"], ["purchase_id"])).toHaveLength(0)
  })
})
