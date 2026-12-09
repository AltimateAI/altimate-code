import { describe, test, expect } from "bun:test"
import { runReview, definedVars, inlineConfigSplats, type ReviewRunner } from "../../src/altimate/review/orchestrate"
import { detectMacroPatterns, detectModelPatterns, detectSchemaYmlPatterns } from "../../src/altimate/review/dbt-patterns"
import { CATALOG, ruleMatches, subqueryDepth, caseDepth, finalSelectStarFromRelation } from "../../src/altimate/review/rule-catalog"
import { incrementalFilter } from "../../src/altimate/review/incremental-semantics"
import { DEFAULT_RUBRIC } from "../../src/altimate/review/rubric"
import { DEFAULT_REVIEW_CONFIG } from "../../src/altimate/review/config"
import { verdictEligible } from "../../src/altimate/review/verdict"
import { publicationError, reviewExitCode } from "../../src/cli/cmd/review"
import { CliError } from "../../src/cli/effect-cmd"
import { FormatError } from "../../src/cli/error"

/**
 * False positives found by replaying real PRs from public dbt repos (generic shapes,
 * not tied to any one project). Each case checks both directions: the wrong finding
 * is gone, and the real one still fires.
 */

const rule = (id: string) => CATALOG.find((r) => r.id === id)!
const fires = (id: string, sql: string, added = sql.split("\n")) =>
  ruleMatches(rule(id), { file: { path: "models/m.sql", status: "modified" }, newSql: sql, added, removed: [] })

describe("var with no default", () => {
  test("vars defined in dbt_project.yml are collected, top level and project-scoped", () => {
    const vars = definedVars("name: shop\nvars:\n  start_date: '2020-01-01'\n  shop:\n    window_days: 3\n")
    expect([...vars].sort()).toEqual(["shop", "start_date", "window_days"])
    expect(definedVars(undefined).size).toBe(0)
    expect(definedVars("vars: [oops").size).toBe(0)
  })

  const runner = (rules: { rule: string; message: string }[]) =>
    ({
      async impact() {
        return { hasManifest: true, severity: "SAFE", directCount: 0, transitiveCount: 0, testCount: 0 }
      },
      async grade() {
        return { grade: "B" }
      },
      async check() {
        return { issues: [], ran: true }
      },
      async detectPii() {
        return { columns: [] }
      },
      async dbtConfigLint() {
        return rules.map((r) => ({ ...r, code: "DBT005", severity: "warning" }))
      },
    }) as unknown as ReviewRunner

  const review = async (projectYml: string, model: string) => {
    const env = await runReview({
      changedFiles: [{ path: "models/m.sql", status: "added", diff: model.split("\n").map((l) => "+" + l).join("\n") }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"] },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: runner([{ rule: "var_no_default", message: "`var('start_date')` has no default" }]),
      getContent: async (f) => (f === "dbt_project.yml" ? projectYml : model),
    })
    return env.findings.filter((f) => /var no default/.test(f.title))
  }

  test("defined in dbt_project.yml, or defaulted elsewhere in the model: silent", async () => {
    expect(await review("vars:\n  start_date: '2020-01-01'\n", "select * from t where d > '{{ var(\"start_date\") }}'")).toHaveLength(0)
    expect(await review("name: x\n", "{% if var('start_date', none) %}select '{{ var(\"start_date\") }}'{% endif %}")).toHaveLength(0)
  })

  test("not defined anywhere: still reported", async () => {
    expect(await review("name: x\n", "select * from t where d > '{{ var(\"start_date\") }}'")).toHaveLength(1)
  })
})

describe("structural catalog checks", () => {
  test("nested subqueries count real nesting, not sibling CTEs", () => {
    const ctes = "with a as (select 1), b as (select 2), c as (select 3)\nselect * from a join b on true join c on true"
    expect(subqueryDepth(ctes)).toBe(1)
    expect(fires("nested-subqueries-deep", ctes)).toBe(false)
    expect(fires("nested-subqueries-deep", "select (select (select (select 1)))")).toBe(true)
  })

  test("nested subqueries: an edit outside the deep nesting is not blamed on it; adding the third level is", () => {
    const deep = "select *\nfrom (\n  select *\n  from (\n    select *\n    from (\n      select id from t\n    ) a\n  ) b\n) c"
    const withCte = `with extra as (\n  select id, status from s\n)\n${deep}`
    expect(fires("nested-subqueries-deep", withCte, ["with extra as (", "  select id, status from s", ")"])).toBe(false)
    expect(fires("nested-subqueries-deep", deep, ["    from (", "      select id from t", "    ) a"])).toBe(true)
    // A whole-file rewrite whose nesting lines are unchanged (removed and re-added) is not a change there.
    const r = CATALOG.find((x) => x.id === "nested-subqueries-deep")!
    const rewritten = `${deep}\nwhere id > 0`
    expect(ruleMatches(r, { file: { path: "models/m.sql", status: "modified" }, newSql: rewritten, added: rewritten.split("\n"), removed: deep.split("\n") })).toBe(false)
    // Decided by line numbers: a new CTE whose lines read like the nesting (`select *`, `from (`) is not in it.
    const cte = "with extra as (\n  select *\n  from (\n    select id from s\n  ) q\n),\nbase as (\n" + deep + "\n)\nselect * from base"
    const numbered = (sql: string, from: number, to: number) => {
      const lines = sql.split("\n")
      return `@@ -1,1 +1,${lines.length} @@\n` + lines.map((l, i) => (i + 1 >= from && i + 1 <= to ? `+${l}` : ` ${l}`)).join("\n")
    }
    const input = (sql: string, from: number, to: number) => ({
      file: { path: "models/m.sql", status: "modified" as const, diff: numbered(sql, from, to) },
      newSql: sql,
      added: sql.split("\n").slice(from - 1, to),
      removed: [],
    })
    expect(ruleMatches(r, input(cte, 1, 6))).toBe(false)
    expect(ruleMatches(r, input(cte, 12, 13))).toBe(true)
    // `)` → `),` on the line that closes the nesting, plus a new CTE after it: not inside.
    const closing = "with deep as (\n    select *\n    from (\n        select *\n        from (\n            select id from t where id in (select id from u)\n        ) s1\n    ) s2\n),\n\nextra as (\n    select id, 1 as flag from deep\n)\n\nselect * from extra"
    expect(ruleMatches(r, input(closing, 9, 15))).toBe(false)
  })
  test("nested subqueries in dbt formatting: `(` ends one line and `select` opens the next", () => {
    const sql = "select *\nfrom (\n  select *\n  from (\n    select *\n    from (\n      select id from t\n    ) a\n  ) b\n) c"
    expect(subqueryDepth(sql)).toBe(3)
    expect(fires("nested-subqueries-deep", sql)).toBe(true)
    expect(fires("nested-subqueries-deep", "select *\nfrom (\n  select id from t\n) c")).toBe(false)
  })

  test("nested CASE means a CASE inside a CASE, not two CASEs in one model", () => {
    const two = "select\n  case when a then 1 end as x,\n  case when b then 2 end as y\nfrom t"
    expect(caseDepth(two)).toBe(1)
    expect(fires("nested-case", two)).toBe(false)
    expect(fires("nested-case", "select case when a then case when b then 1 end end from t")).toBe(true)
  })

  test("CASE without END checks the whole model, so a multi-line CASE is fine", () => {
    const multi = "select\n  case\n    when a > 0 then 'pos'\n    else 'neg'\n  end as sign\nfrom t"
    expect(fires("case-when-no-end", multi, ["  case", "    when a > 0 then 'pos'"])).toBe(false)
    expect(fires("case-when-no-end", "select case when a > 0 then 1 from t")).toBe(true)
    // Jinja branches can emit a CASE per branch with one shared END: abstain.
    const jinja = "select {% if x %}case when a then 1{% else %}case when b then 2{% endif %} end from t"
    expect(fires("case-when-no-end", jinja)).toBe(false)
    // A Jinja branch elsewhere (an incremental filter) does not switch the rule off.
    const incremental = "select case when a > 0 then 1 as x from t\n{% if is_incremental() %}\nwhere ts > (select max(ts) from {{ this }})\n{% endif %}"
    expect(fires("case-when-no-end", incremental)).toBe(true)
  })

  test("SELECT * in final projection only when it reads straight from another relation", () => {
    const viaCte = "with final as (\n  select id, name from {{ ref('x') }}\n)\nselect * from final"
    expect(finalSelectStarFromRelation(viaCte)).toBe(false)
    expect(fires("select-star-in-cte-final", viaCte)).toBe(false)
    const importCte = "with src as (\n  select * from {{ source('s', 't') }}\n)\nselect id from src"
    expect(fires("select-star-in-cte-final", importCte)).toBe(false)
    // A lone ref()/source() pass-through is the dbt idiom; a `*` across a join is not.
    expect(fires("select-star-in-cte-final", "select * from {{ ref('orders') }}")).toBe(false)
    expect(fires("select-star-in-cte-final", "select * from {{ source('shop', 'orders') }} where not _deleted")).toBe(false)
    expect(fires("select-star-in-cte-final", "select * from {{ ref('orders') }} o\nleft join {{ ref('customers') }} c on o.customer_id = c.id")).toBe(true)
    expect(fires("select-star-in-cte-final", "select * from {{ ref('orders') }} o, {{ ref('customers') }} c")).toBe(true)
  })
})

describe("function on a column in WHERE", () => {
  const run = (line: string) =>
    detectModelPatterns({ path: "models/m.sql", status: "modified", diff: `+${line}` }, `select * from t\n${line}`, DEFAULT_RUBRIC).filter((f) =>
      /partition pruning/.test(f.title),
    )
  test("a function around a literal, a var or the clock: silent", () => {
    expect(run("where is_deleted = cast(0 as boolean)")).toHaveLength(0)
    expect(run("and event_date >= cast('{{ var(\"start\") }}' as date)")).toHaveLength(0)
    expect(run("and event_date >= date_trunc('day', current_date)")).toHaveLength(0)
  })
  test("a function around a column: still reported", () => {
    expect(run("where year(event_date) = 2024")).toHaveLength(1)
    expect(run("and date_trunc('day', created_at) = '2024-01-01'")).toHaveLength(1)
    expect(run("and cast(o.created_at as date) = current_date")).toHaveLength(1)
  })
  test("a column named like a type is still a column; the cast type operand is not", () => {
    expect(run("where cast(date as timestamp) >= '2024-01-01'")).toHaveLength(1)
    expect(run("and cast(o.date as date) = current_date")).toHaveLength(1)
    expect(run("where year(date) = 2024")).toHaveLength(1)
    expect(run("and ts >= cast(current_date as timestamp)")).toHaveLength(0)
  })
})

describe("data test removed vs moved with a column rename", () => {
  const yml = (col: string) => `version: 2
models:
  - name: dim_ports
    columns:
      - name: ${col}
        data_tests:
          - unique
          - not_null
`
  const removed = (oldCol: string, newContent: string) =>
    detectSchemaYmlPatterns({ path: "models/marts/_dim.yml", status: "modified", diff: undefined }, DEFAULT_RUBRIC, {
      oldContent: yml(oldCol),
      newContent,
    }).filter((f) => /test removed/.test(f.title))

  test("tests that moved to the renamed column are not removals", () => {
    expect(removed("port_sk", yml("port_key"))).toHaveLength(0)
  })
  test("a test dropped for real is still reported", () => {
    const dropped = "version: 2\nmodels:\n  - name: dim_ports\n    columns:\n      - name: port_sk\n        data_tests:\n          - not_null\n"
    expect(removed("port_sk", dropped).map((f) => f.title)).toEqual(["_dim.yml: unique test removed from dim_ports.port_sk"])
  })
  test("one added test cannot account for two removed ones", () => {
    const two = "version: 2\nmodels:\n  - name: dim_ports\n    columns:\n      - name: legacy_id\n        data_tests: [unique]\n      - name: export_id\n        data_tests: [unique]\n"
    const one = "version: 2\nmodels:\n  - name: dim_ports\n    columns:\n      - name: id\n        data_tests: [unique]\n"
    const fs = detectSchemaYmlPatterns({ path: "models/marts/_dim.yml", status: "modified", diff: undefined }, DEFAULT_RUBRIC, {
      oldContent: two,
      newContent: one,
    }).filter((f) => /test removed/.test(f.title))
    expect(fs.map((f) => f.title).sort()).toEqual([
      "_dim.yml: unique test removed from dim_ports.export_id",
      "_dim.yml: unique test removed from dim_ports.legacy_id",
    ])
  })
  test("a column that keeps its yml entry but loses its test is a removal, even when another column gains that test", () => {
    const old = "version: 2\nmodels:\n  - name: dim_ports\n    columns:\n      - name: customer_id\n        data_tests:\n          - not_null\n"
    const now = "version: 2\nmodels:\n  - name: dim_ports\n    columns:\n      - name: customer_id\n      - name: discount_code\n        data_tests:\n          - not_null\n"
    const fs = detectSchemaYmlPatterns({ path: "models/marts/_dim.yml", status: "modified", diff: undefined }, DEFAULT_RUBRIC, {
      oldContent: old,
      newContent: now,
    }).filter((f) => /test removed/.test(f.title))
    expect(fs.map((f) => f.title)).toEqual(["_dim.yml: not_null test removed from dim_ports.customer_id"])
  })
})

describe("incremental filter = predicates of the is_incremental() branch", () => {
  const model = (selectExpr: string, where: string) => `with src as (select * from {{ ref('raw') }})
{% if is_incremental() %}
, merged as (
  select n.id, ${selectExpr} as tags
  from src as n left join {{ this }} as b on n.id = b.id
  ${where}
)
{% else %}
, merged as (select id, tags from src)
{% endif %}
select * from merged`

  test("a select-list edit inside the block is not a filter change", () => {
    expect(incrementalFilter(model("array_distinct(n.tags)", "where n.ts > (select max(ts) from {{ this }})"))).toBe(
      incrementalFilter(model("{{ array_distinct('n.tags') }}", "where n.ts > (select max(ts) from {{ this }})")),
    )
  })
  test("a changed incremental-only join predicate is a filter change", () => {
    const join = (op: string) => `select * from {{ ref('raw') }} as n\n{% if is_incremental() %}\njoin {{ this }} as b on n.id = b.id and n.ts ${op} b.max_ts\n{% endif %}`
    expect(incrementalFilter(join(">"))).not.toBe(incrementalFilter(join(">=")))
  })
  test("a changed predicate is", () => {
    expect(incrementalFilter(model("n.tags", "where n.ts > (select max(ts) from {{ this }})"))).not.toBe(
      incrementalFilter(model("n.tags", "where n.ts >= (select max(ts) - interval 3 day from {{ this }})")),
    )
  })
  test("a bare predicate fragment and the else branch", () => {
    const frag = (op: string) => `select * from t\n{% if is_incremental() %}\n  where updated_at ${op} (select max(updated_at) from {{ this }})\n{% else %}\n  where true\n{% endif %}`
    expect(incrementalFilter(frag(">"))).not.toBe(incrementalFilter(frag(">=")))
    const elseOnly = (w: string) => `select * from t\n{% if is_incremental() %}\n  where u > 1\n{% else %}\n  ${w}\n{% endif %}`
    expect(incrementalFilter(elseOnly("where a"))).toBe(incrementalFilter(elseOnly("where b")))
  })
})

describe("config shared through a dict splat", () => {
  test("a flat literal dict is inlined into config(**dict)", () => {
    const sql = `{% set meta_config = {\n  "materialized": "incremental",\n  "unique_key": ["day", "code"],\n} %}\n{{ config(meta=meta_config, **meta_config) }}\nselect 1`
    const out = inlineConfigSplats(sql)
    expect(out).toContain(`materialized= "incremental"`)
    expect(out).toContain(`unique_key= ["day", "code"]`)
    expect(out).not.toContain("**meta_config")
  })
  test("no literal dict: untouched", () => {
    const sql = "{{ config(**get_config()) }}\nselect 1"
    expect(inlineConfigSplats(sql)).toBe(sql)
  })
})

describe("changed macros are reviewed", () => {
  const macro = (body: string) => ({ path: "macros/m.sql", status: "modified" as const, diff: body.split("\n").map((l) => "+" + l).join("\n") })
  const titles = (body: string, vars = new Set<string>()) =>
    detectMacroPatterns(macro(body), body, DEFAULT_RUBRIC, vars).map((f) => f.title)

  test("SQL shapes that hold in a template fire", () => {
    expect(titles("{% macro m(t) %}\nselect top 1 x from {{ t }}\n{% endmacro %}").some((t) => /TOP/i.test(t))).toBe(true)
    expect(titles("{% macro m(a, b) %}\nselect * from {{ a }} as a join {{ b }} as b\n  on a.id = b.id\n  or a.alt = b.alt\n{% endmacro %}").some((t) => /OR in a join/.test(t))).toBe(true)
  })
  test("var with no default: reported unless the project sets it or it is defaulted elsewhere", () => {
    const body = "{% macro m() %}\n{% if var('dbt_artifacts_exclude_all_results') %}x{% endif %}\n{% endmacro %}"
    expect(titles(body).some((t) => /dbt_artifacts_exclude_all_results/.test(t))).toBe(true)
    expect(titles(body, new Set(["dbt_artifacts_exclude_all_results"]))).toHaveLength(0)
    expect(titles(body + "\n{{ var('dbt_artifacts_exclude_all_results', false) }}")).toHaveLength(0)
  })
  test("model-only rules stay off macros", () => {
    expect(titles("{% macro m() %}\nselect * from {{ ref('x') }}\n{% endmacro %}")).toHaveLength(0)
  })
})

describe("incremental unique_key vs the declared uniqueness test", () => {
  const P = "models/int_latest.sql"
  const OWN_YML = "models:\n  - name: int_latest\n    description: latest rows\n"
  const OTHER_YML = "models:\n  - name: dim_unrelated\n    description: changed text\n"
  const runnerFor = (cfg: (model: string) => Record<string, unknown>, declared: (model: string) => string[][]) =>
    ({
      async impact() {
        return { hasManifest: true, severity: "SAFE", directCount: 0, transitiveCount: 0, testCount: 0 }
      },
      async grade() {
        return { grade: "B" }
      },
      async check() {
        return { issues: [], ran: true }
      },
      async detectPii() {
        return { columns: [] }
      },
      async modelConfig(model: string) {
        return cfg(model)
      },
      async declaredUniqueKeys(model: string) {
        return declared(model)
      },
    }) as unknown as ReviewRunner
  const run = async (o: {
    files: { path: string; status: "added" | "modified"; diff: string }[]
    content: (path: string) => string
    cfg: (model: string) => Record<string, unknown>
    declared: (model: string) => string[][]
    dialect?: string
    mode?: "comment" | "gate"
  }) =>
    runReview({
      changedFiles: o.files,
      config: { ...DEFAULT_REVIEW_CONFIG, dialect: o.dialect ?? "snowflake", reviewers: ["dbt_patterns"] },
      rubric: DEFAULT_RUBRIC,
      mode: o.mode ?? "comment",
      runner: runnerFor(o.cfg, o.declared),
      getContent: async (f: string) => o.content(f),
    })
  const review = async (
    uniqueKey: unknown,
    declared: string[][],
    status: "added" | "modified" = "added",
    diff = "+select 1",
    extra: { path: string; status: "modified"; diff: string; text?: string }[] = [],
    more: { strategy?: string; dialect?: string; sql?: string } = {},
  ) => {
    const env = await run({
      files: [{ path: P, status, diff }, ...extra.map(({ text: _t, ...f }) => f)],
      content: (f) => extra.find((x) => x.path === f)?.text ?? more.sql ?? "select 1",
      cfg: () => ({ materialized: "incremental", unique_key: uniqueKey, ...(more.strategy ? { incremental_strategy: more.strategy } : {}) }),
      declared: () => declared,
      dialect: more.dialect,
    })
    return env.findings.filter((f) => /unique_key differs/.test(f.title))
  }
  test("a merge key with a column the test lacks is a suggestion, never verdict-eligible", async () => {
    const [f] = await review(["charge_point_id", "connector_id", "port_id"], [["charge_point_id", "connector_id"]])
    expect(f.body).toContain("[`charge_point_id`, `connector_id`, `port_id`]")
    expect(f.severity).toBe("suggestion")
    expect(verdictEligible(f)).toBe(false)
  })
  test("same set (any order or case), or no test: silent", async () => {
    expect(await review(["B", "a"], [["a", "b"]])).toHaveLength(0)
    expect(await review("id", [["ID"]])).toHaveLength(0)
    expect(await review(["a", "b"], [])).toHaveLength(0)
  })
  test("declared key plus date/partition columns: silent; plus an entity column or a narrower key: a suggestion", async () => {
    expect(await review(["blockchain", "tx_hash", "evt_index", "block_month"], [["blockchain", "tx_hash", "evt_index"]])).toHaveLength(0)
    expect(await review(["course_pk", "effective_date"], [["course_pk"]])).toHaveLength(0)
    expect((await review(["address", "chain_id"], [["address"]]))[0].severity).toBe("suggestion")
    expect((await review(["date_start", "operator"], [["blockchain", "date_start", "operator"]]))[0].severity).toBe("suggestion")
  })
  test("only a strategy that matches on unique_key: merge, delete+insert, or the adapter's keyed default", async () => {
    const key = ["id", "region"]
    const test = [["id"]]
    expect(await review(key, test, "added", "+select 1", [], { strategy: "insert_overwrite", dialect: "bigquery" })).toHaveLength(0)
    expect(await review(key, test, "added", "+select 1", [], { strategy: "append" })).toHaveLength(0)
    expect(await review(key, test, "added", "+select 1", [], { strategy: "delete+insert", dialect: "duckdb" })).toHaveLength(1)
    // Unset: Postgres defaults to delete+insert; an adapter with no known keyed default stays silent.
    expect(await review(key, test, "added", "+select 1", [], { dialect: "postgres" })).toHaveLength(1)
    expect(await review(key, test, "added", "+select 1", [], { dialect: "duckdb" })).toHaveLength(0)
  })
  test("a single hashed surrogate of the tested columns is that key in another form", async () => {
    const sk = "select {{ dbt_utils.generate_surrogate_key(['order_id', 'line_no']) }} as order_line_sk, * from {{ ref('lines') }}"
    expect(await review("order_line_sk", [["order_id", "line_no"]], "added", "+x", [], { sql: sk })).toHaveLength(0)
    const md5 = "select md5(cast(order_id as varchar) || '-' || cast(line_no as varchar)) as order_line_sk from t"
    expect(await review("order_line_sk", [["order_id", "line_no"]], "added", "+x", [], { sql: md5 })).toHaveLength(0)
    // A hash of other columns, more columns or fewer is a different key.
    const other = "select md5(order_id) as order_line_sk from t"
    expect(await review("order_line_sk", [["order_id", "line_no"]], "added", "+x", [], { sql: other })).toHaveLength(1)
    const wider = "select {{ dbt_utils.generate_surrogate_key(['order_id', 'line_no', 'updated_at']) }} as order_line_sk from t"
    expect(await review("order_line_sk", [["order_id", "line_no"]], "added", "+x", [], { sql: wider })).toHaveLength(1)
    expect(await review("order_line_sk", [["order_id"]], "added", "+x", [], { sql: sk })).toHaveLength(1)
    const md5Wider = "select md5(cast(order_id as varchar) || cast(line_no as varchar) || cast(updated_at as varchar)) as order_line_sk from t"
    expect(await review("order_line_sk", [["order_id", "line_no"]], "added", "+x", [], { sql: md5Wider })).toHaveLength(1)
    // Inputs that cannot be told (an expression item, a Jinja variable): no suggestion.
    const castItem = "select {{ dbt_utils.generate_surrogate_key(['cast(order_id as varchar)', 'line_no']) }} as order_line_sk from t"
    expect(await review("order_line_sk", [["order_id", "line_no"]], "added", "+x", [], { sql: castItem })).toHaveLength(0)
    const viaVar = "{% set cols = ['order_id', 'line_no'] %}\nselect {{ dbt_utils.generate_surrogate_key(cols) }} as order_line_sk from t"
    expect(await review("order_line_sk", [["order_id", "line_no"]], "added", "+x", [], { sql: viaVar })).toHaveLength(0)
    const numberCast = "select md5(cast(order_id as number) || cast(line_no as int64)) as order_line_sk from t"
    expect(await review("order_line_sk", [["order_id", "line_no"]], "added", "+x", [], { sql: numberCast })).toHaveLength(0)
  })
  test("a long-standing mismatch is reported only when the PR touches the merge key or the model's own yml", async () => {
    const key = ["charge_point_id", "connector_id", "port_id"]
    const test = [["charge_point_id", "connector_id"]]
    expect(await review(key, test, "modified", "+  , status")).toHaveLength(0)
    expect(await review(key, test, "modified", "+{{ config(materialized='incremental', unique_key=['charge_point_id','connector_id','port_id']) }}")).toHaveLength(1)
    expect(await review(key, test, "modified", "+  , status", [{ path: "models/_schema.yml", status: "modified", diff: "+  - unique", text: OWN_YML }])).toHaveLength(1)
    // An unrelated model's yml in the same PR does not re-open this model's key.
    expect(await review(key, test, "modified", "+  , status", [{ path: "models/_other.yml", status: "modified", diff: "+    description: x", text: OTHER_YML }])).toHaveLength(0)
  })
  test("three new surrogate-key incremental models with their combination tests do not block", async () => {
    const models = ["fct_orders", "fct_payments", "fct_refunds"]
    const sql = (m: string) =>
      `{{ config(materialized='incremental', unique_key='${m}_sk') }}\nselect {{ dbt_utils.generate_surrogate_key(['source_id', 'event_id']) }} as ${m}_sk, * from {{ ref('stg_${m}') }}`
    const env = await run({
      files: models.map((m) => ({ path: `models/marts/${m}.sql`, status: "added" as const, diff: sql(m).split("\n").map((l) => "+" + l).join("\n") })),
      content: (f) => sql(f.replace(/^.*\/|\.sql$/g, "")),
      cfg: (m) => ({ materialized: "incremental", unique_key: `${m}_sk` }),
      declared: () => [["source_id", "event_id"]],
      mode: "gate",
    })
    expect(env.findings.filter((f) => /unique_key differs/.test(f.title))).toHaveLength(0)
    expect(env.verdict).not.toBe("REQUEST_CHANGES")
  })
})

describe("LEFT JOIN key vs the joined model's declared unique key", () => {
  const review = async (sql: string, declared: string[][]) => {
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
      async detectPii() {
        return { columns: [] }
      },
      async modelConfig() {
        return { materialized: "table" }
      },
      async declaredUniqueKeys(model: string) {
        return model === "dim_course_run" ? declared : []
      },
    } as unknown as ReviewRunner
    const env = await runReview({
      changedFiles: [{ path: "models/fct.sql", status: "added", diff: sql.split("\n").map((l) => "+" + l).join("\n") }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"] },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner,
      getContent: async () => sql,
    })
    return env.findings.filter((f) => /declared unique key/.test(f.title))
  }
  const join = (kind: string) => `select * from e\n${kind} {{ ref('dim_course_run') }} as cr on e.courserun_readable_id = cr.courserun_readable_id`
  test("an SCD2 dimension joined without is_current: reported", async () => {
    const [f] = await review(join("left join"), [["courserun_pk"], ["courserun_readable_id", "is_current"]])
    expect(f.body).toContain("[`courserun_readable_id`, `is_current`]")
  })
  test("join on the declared key, an inner join, or no declared key: silent", async () => {
    expect(await review(join("left join"), [["courserun_readable_id"]])).toHaveLength(0)
    expect(await review(join("join"), [["courserun_pk"]])).toHaveLength(0)
    expect(await review(join("left join"), [])).toHaveLength(0)
  })
})

describe("OR in a join condition", () => {
  const sql = (on: string) => `select * from a\njoin b\n  on ${on}`
  test("alternative keys or overlapping ranges: reported", () => {
    expect(fires("join-or-condition", sql("(a.courserun_fk = b.courserun_fk\n    or a.program_fk = b.program_fk)\n  and a.platform_fk = b.platform_fk"))).toBe(true)
    expect(fires("join-or-condition", sql("a.id = b.id\n  and (\n    a.start_date between b.entrydate and b.exitdate\n    or a.end_date between b.entrydate and b.exitdate\n  )"))).toBe(true)
  })
  test("an open-ended interval or null-safe key guard: silent", () => {
    expect(fires("join-or-condition", sql("d.ts >= lp.day and (lp.next_update_day is null or d.ts < lp.next_update_day)"))).toBe(false)
    expect(fires("join-or-condition", sql("dt.day >= date(t.valid_from)\n  and (dt.day < date(t.valid_to)\n    or t.valid_to is null)"))).toBe(false)
    expect(fires("join-or-condition", sql("a.k = b.k or (a.k is null and b.k is null)"))).toBe(false)
  })
  test("a one-line `join … on …` is read like a multi-line one", () => {
    expect(fires("join-or-condition", "select * from a\nleft join b on a.id = b.id or a.alt = b.alt")).toBe(true)
    expect(fires("join-or-condition", "select * from a\nleft join b\n  on a.id = b.id\n  or a.alt = b.alt", ["  or a.alt = b.alt"])).toBe(true)
    expect(fires("join-on-cast", "select * from a\njoin b on a.id = cast(b.id as varchar)")).toBe(true)
    expect(fires("join-case-folded-one-side", "select * from a\njoin b on lower(a.email) = b.email")).toBe(true)
    // An unrelated added line elsewhere does not make an old ON clause new.
    expect(fires("join-or-condition", "select * from a\nleft join b on a.id = b.id or a.alt = b.alt\nwhere x = 1", ["where x = 1"])).toBe(false)
  })
  test("a disjunct that only starts with IS NULL is a second key: reported", () => {
    expect(fires("join-or-condition", sql("a.email = b.email or b.email is null and a.phone = b.phone"))).toBe(true)
    expect(fires("join-or-condition", sql("a.email = b.email or (b.email is null and a.phone = b.phone)"))).toBe(true)
  })
})

describe("engine check results in a dbt model", () => {
  const run = async (issues: { rule: string; message: string; severity?: string }[], compiled?: string) => {
    const runner = {
      async impact() {
        return { hasManifest: true, severity: "SAFE", directCount: 0, transitiveCount: 0, testCount: 0 }
      },
      async grade() {
        return { grade: "B" }
      },
      async check() {
        return { issues: issues.map((i) => ({ severity: "error", ...i })), ran: true }
      },
      async detectPii() {
        return { columns: [] }
      },
    } as unknown as ReviewRunner
    const env = await runReview({
      changedFiles: [{ path: "models/m.sql", status: "modified", diff: "+select 1" }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["sql_quality"] },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner,
      getContent: async () => "select 1",
      ...(compiled ? { getCompiled: async () => compiled } : {}),
    })
    return env
  }
  const review = async (issues: { rule: string; message: string; severity?: string }[], compiled?: string) =>
    (await run(issues, compiled)).findings.filter((f) => f.evidence?.tool === "altimate_core.check")
  test("repeats merged for display still count one by one toward the verdict", async () => {
    const env = await run(["a", "b", "c"].map((c) => ({ rule: "validate", message: `Column '${c}' not found in table 't'` })))
    expect(env.findings.filter((f) => f.evidence?.tool === "altimate_core.check")).toHaveLength(1)
    expect(env.idealVerdict).toBe("REQUEST_CHANGES")
    expect(env.summary.warning).toBe(3)
  })
  test("injection rules: silent; an unterminated quote is kept", async () => {
    const env = await run([
      { rule: "union_injection", message: "UNION SELECT injection detected" },
      { rule: "comment_injection", message: "Comment injection detected (line comment)" },
    ])
    expect(env.findings.filter((f) => f.evidence?.tool === "altimate_core.check")).toHaveLength(0)
    expect(env.verdict).toBe("APPROVE")
    const quote = await review([{ rule: "unbalanced_quote", message: "Unbalanced string quote (possible injection breakout)" }])
    expect(quote.map((f) => f.title)).toEqual(["m: unbalanced_quote"])
  })
  test("a planner message about the query stays a warning, as on main", async () => {
    const messages = [
      "Error during planning: Projection references non-aggregate values: Expression t.status could not be resolved from available columns: t.country",
      "Error during planning: UNION queries have different number of columns",
      "Error during planning: Cannot coerce arithmetic expression Int64 * Interval(MonthDayNano) to valid types",
      "Execution error: division by zero",
    ]
    const env = await run(messages.map((message) => ({ rule: "validate", message })))
    // Merged for display; each one counts toward the verdict.
    const shown = env.findings.filter((f) => f.evidence?.tool === "altimate_core.check")
    for (const m of messages) expect(shown.some((f) => f.severity === "warning" && f.body.includes(m))).toBe(true)
    expect(env.summary.warning).toBe(messages.length)
    expect(env.engineErrors ?? []).toEqual([])
    expect(env.idealVerdict).toBe("REQUEST_CHANGES")
  })
  test("a feature the engine does not implement is no finding but an engine error with a fixed reason, so the run does not approve", async () => {
    const env = await run([{ rule: "validate", message: "This feature is not implemented: Arrays with unspecified type is not supported" }])
    expect(env.findings.filter((f) => f.evidence?.tool === "altimate_core.check")).toHaveLength(0)
    expect(env.engineErrors?.map((e) => [e.method, e.count, e.category, e.reason])).toEqual([
      ["check", 1, "engine_error", "The engine call check failed. See the job log for details."],
    ])
    expect(env.verdict).toBe("COMMENT")
    // An engine gap is not a fault in the review: the CLI exits as for any COMMENT.
    expect(env.internalFailure).toBeFalsy()
    expect(reviewExitCode(env)).toBe(0)
    // A lane that throws is still an internal failure (exit 3).
    const thrown = await runReview({
      changedFiles: [{ path: "models/m.sql", status: "modified", diff: "+select 1" }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["sql_quality"] },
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
          throw new Error("lane exploded")
        },
        async detectPii() {
          return { columns: [] }
        },
      } as unknown as ReviewRunner,
      getContent: async () => "select 1",
    })
    expect(thrown.internalFailure).toBe(true)
    expect(reviewExitCode(thrown)).toBe(3)
  })
  test("a failed --output write or post after an internal failure still exits 3; otherwise it exits 1", () => {
    const saved = process.exitCode
    try {
      const failed = new Error("EACCES: permission denied, open '/out.json'")
      process.exitCode = 1
      const err = publicationError(failed, { mode: "comment", verdict: "COMMENT", internalFailure: true })
      expect(err).toBeInstanceOf(CliError)
      expect((err as CliError).exitCode).toBe(3)
      expect(FormatError(err)).toBe(failed.message)
      expect(process.exitCode).toBe(3)
      // Without an internal failure the error goes through as it is (the top level exits 1), also over a gate block.
      expect(publicationError(failed, { mode: "gate", verdict: "REQUEST_CHANGES" })).toBe(failed)
    } finally {
      // `undefined` does not reset an exit code that was set: 0 does.
      process.exitCode = saved ?? 0
    }
  })
  test("SQL that does not parse is a warning with a fixed text, so the verdict is COMMENT; an unresolved column stays a warning", async () => {
    for (const compiled of ["select 1 as compiled", undefined]) {
      const env = await run(
        [
          { rule: "validate", message: "Syntax error: sql parser error: Expected: ), found: omit" },
          { rule: "validate", message: "Column 'group_name' not found in table 'run_results'" },
        ],
        compiled,
      )
      const fs = env.findings.filter((f) => f.evidence?.tool === "altimate_core.check")
      const parse = fs.find((f) => /may not parse/.test(f.title))
      expect(parse?.severity).toBe("warning")
      expect(parse?.body).not.toContain("omit")
      expect(parse?.body).toContain("usually a syntax error")
      expect(parse?.body).not.toMatch(/fails when it runs/)
      expect(JSON.stringify(env)).not.toContain("found: omit")
      expect(fs.find((f) => /not found/.test(f.body))?.severity).toBe("warning")
    }
  })
  test("a syntax or tokenization error alone on compiled SQL gives COMMENT, never APPROVE", async () => {
    for (const message of ["Syntax error: sql parser error: Expected: ), found: EOF", "Tokenization error at line 3: unterminated string literal"]) {
      const env = await run([{ rule: "validate", message }], "select sum(amount from t")
      expect(env.verdict).toBe("COMMENT")
      expect(env.findings.map((f) => f.title)).toEqual(["m: SQL may not parse"])
    }
  })
})

describe("whole-model shapes need the shape itself, not its words anywhere", () => {
  test("SELECT * in a UNION: only a branch that is select *", () => {
    expect(fires("union-select-star", "with a as (select id from x union all select id from y)\nselect * from a")).toBe(false)
    expect(fires("union-select-star", "select * from {{ ref('a') }}\nunion all\nselect * from {{ ref('b') }}")).toBe(true)
  })
  test("ORDER BY in a CTE: not a window or aggregate ORDER BY, not a top-N", () => {
    expect(fires("order-by-in-cte", "with x as (\n  select a, row_number() over (partition by k order by ts) as rn from t\n)\nselect * from x")).toBe(false)
    expect(fires("order-by-in-cte", "with x as (\n  select a from t\n  order by a\n  limit 10\n)\nselect * from x")).toBe(false)
    expect(fires("order-by-in-cte", "with x as (\n  select a from t\n  order by a\n)\nselect * from x")).toBe(true)
  })
  test("unqualified column: a bare column on a changed line of a joining SELECT", () => {
    const sql = "select\n  a.id,\n  name\nfrom a\njoin b on a.k = b.k"
    expect(fires("unqualified-column-multi-table", sql, ["  name"])).toBe(true)
    expect(fires("unqualified-column-multi-table", "select\n  a.id,\n  b.name\nfrom a\njoin b on a.k = b.k", ["  b.name"])).toBe(false)
    // A bare column in a SELECT without a join, while another block joins with qualified columns.
    expect(fires("unqualified-column-multi-table", "with s as (select id, name from t)\nselect s.id, u.x from s join u on s.id = u.id", ["with s as (select id, name from t)"])).toBe(false)
  })
})

describe("window function without PARTITION BY", () => {
  const titles = (sql: string) =>
    detectModelPatterns({ path: "models/m.sql", status: "modified", diff: sql.split("\n").map((l) => "+" + l).join("\n") }, sql, DEFAULT_RUBRIC).map((f) => f.title)
  test("PARTITION BY on the line after `over (`: silent", () => {
    expect(titles("select\n  row_number() over (\n    partition by k\n    order by ts\n  ) as rn\nfrom t").some((t) => /PARTITION BY/.test(t))).toBe(false)
  })
  test("a whole-table window: reported", () => {
    expect(titles("select\n  row_number() over (\n    order by ts\n  ) as rn\nfrom t").some((t) => /PARTITION BY/.test(t))).toBe(true)
  })
})

describe("config dict with a nested dict", () => {
  test("a BigQuery partition_by dict inside the splat dict keeps its own keys", () => {
    const sql = `{% set meta_config = {\n  "materialized": "incremental",\n  "batch_size": batch_size,\n  "partition_by": {"field": "day", "granularity": "day"},\n} %}\n{{ config(meta=meta_config, **meta_config) }}\nselect 1`
    const out = inlineConfigSplats(sql)
    expect(out).toContain(`materialized= "incremental"`)
    expect(out).toContain(`partition_by= {"field": "day", "granularity": "day"}`)
  })
})

describe("join, CASE and range detectors need the risky shape, not a look-alike", () => {
  const titles = (sql: string, added = sql.split("\n")) =>
    detectModelPatterns({ path: "models/m.sql", status: "modified", diff: added.map((l) => "+" + l).join("\n") }, sql, DEFAULT_RUBRIC).map(
      (f) => f.title,
    )
  const has = (sql: string, frag: string, added?: string[]) => titles(sql, added).some((t) => t.includes(frag))

  test("fan-out: MIN/MAX and COUNT(DISTINCT) can't inflate; SUM and COUNT can", () => {
    const join = "left join {{ ref('items') }} i on i.oid = o.id"
    const q = (agg: string) => `select o.customer_id, ${agg} from o\n${join}\ngroup by 1`
    expect(has(q("count(distinct i.id) as n"), "fan out", [join])).toBe(false)
    expect(has(q("max(i.created_at) as last_at"), "fan out", [join])).toBe(false)
    expect(has(q("sum(i.amount) as amount"), "fan out", [join])).toBe(true)
    expect(has(q("count(*) as n"), "fan out", [join])).toBe(true)
  })

  test("CASE without ELSE: pivots, conditional counts and coalesce fallbacks are intended NULLs", () => {
    expect(has("select max(case when field = 'status' then value end) as status from t", "CASE without ELSE")).toBe(false)
    expect(has("select count(case when opened then 1 end) as opens from t", "CASE without ELSE")).toBe(false)
    expect(has("select coalesce(case when is_parent then amount end, 0) as a from t", "CASE without ELSE")).toBe(false)
    expect(has("select case when a > 0 then 'pos' end as sign from t", "CASE without ELSE")).toBe(true)
  })

  test("self-join: the same ref in two CTEs or two UNION branches is not a self-join", () => {
    const ctes =
      "with a as (select * from {{ ref('cert') }} where x),\nb as (select * from {{ ref('cert') }} where y)\nselect * from a join b on a.id = b.id"
    expect(has(ctes, "self-join")).toBe(false)
    const union = "select * from {{ ref('s') }} join t1 on 1=1\nunion all\nselect * from {{ ref('s') }} join t2 on 1=1"
    expect(has(union, "self-join")).toBe(false)
    expect(has("select * from {{ ref('o') }} a\njoin {{ ref('o') }} b on a.parent_id = b.id", "self-join")).toBe(true)
    expect(has("with o as (select * from x)\nselect * from o a\njoin o b on a.parent_id = b.id", "self-join")).toBe(true)
  })

  test("BETWEEN: inclusive on a date column is correct; on a timestamp it double-counts", () => {
    expect(has("select * from t where entrydate between '2024-01-01' and '2024-06-30'", "BETWEEN")).toBe(false)
    expect(has("select * from t where report_date between a and b", "BETWEEN")).toBe(false)
    expect(has("select * from t where created_at between '2024-01-01' and '2024-12-31'", "BETWEEN")).toBe(true)
  })
})

describe("dbt-config lint: only what this PR changes about incremental behaviour", () => {
  const runner = (rule: string, message: string) =>
    ({
      async impact() {
        return { hasManifest: true, severity: "SAFE", directCount: 0, transitiveCount: 0, testCount: 0 }
      },
      async grade() {
        return { grade: "B" }
      },
      async check() {
        return { issues: [], ran: true }
      },
      async detectPii() {
        return { columns: [] }
      },
      async dbtConfigLint() {
        return [{ rule, message, code: "DBT000", severity: "warning" }]
      },
    }) as unknown as ReviewRunner
  const review = async (rule: string, message: string, newSql: string, oldSql?: string) => {
    const env = await runReview({
      changedFiles: [{ path: "models/m.sql", status: oldSql === undefined ? "added" : "modified", diff: "+select 1" }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"] },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: runner(rule, message),
      getContent: async (f, side) => (f === "dbt_project.yml" ? "name: x\n" : side === "old" ? oldSql : newSql),
    })
    return env.findings.filter((f) => f.title.includes(rule.replace(/_/g, " ")))
  }
  const NO_GUARD = "Incremental model has no `is_incremental()` guard"
  const inc = "{{ config(materialized='incremental') }}\n"

  test("incremental no guard: a macro-generated model carries its guard in the macro", async () => {
    expect(await review("incremental_no_guard", NO_GUARD, inc + "{{ amm_base_trades(blockchain='x') }}")).toHaveLength(0)
  })
  test("incremental no guard: already unguarded before the PR is not this PR's finding", async () => {
    const before = inc + "select * from {{ ref('a') }}"
    expect(await review("incremental_no_guard", NO_GUARD, before + "\nwhere x > 1", before)).toHaveLength(0)
  })
  test("incremental no guard: a new model, a removed guard, or a switch to incremental is reported", async () => {
    const sql = inc + "select * from {{ ref('a') }}"
    expect(await review("incremental_no_guard", NO_GUARD, sql)).toHaveLength(1)
    expect(await review("incremental_no_guard", NO_GUARD, sql, sql + "\n{% if is_incremental() %} where ts > 1 {% endif %}")).toHaveLength(1)
    expect(await review("incremental_no_guard", NO_GUARD, sql, "{{ config(materialized='table') }}\nselect * from {{ ref('a') }}")).toHaveLength(1)
  })

  test("unique key change: microbatch ignores unique_key; adding the partition column keeps the grain", async () => {
    const mb = "{{ config(materialized='incremental', incremental_strategy='microbatch') }}\nselect 1"
    expect(await review("unique_key_change", "`m` changed [day, account_id] → []. The incremental merge target differs", mb, mb)).toHaveLength(0)
    const part = "{{ config(materialized='incremental', partition_by=['block_month'], unique_key=['block_month','tx_hash']) }}\nselect 1"
    expect(await review("unique_key_change", "`m` changed [tx_hash] → [block_month, tx_hash]. The merge target differs", part, part)).toHaveLength(0)
  })
  test("unique key change: a new key column that only shares a word with the partition field is a grain change", async () => {
    const sql = "{{ config(materialized='incremental', partition_by={'field': 'event_date', 'data_type': 'date'}, unique_key=['id', 'date']) }}\nselect 1"
    expect(await review("unique_key_change", "`m` changed [id] → [id, date]. The merge target differs", sql, sql)).toHaveLength(1)
    const field = "{{ config(materialized='incremental', partition_by={'field': 'event_date', 'data_type': 'date'}, unique_key=['id', 'event_date']) }}\nselect 1"
    expect(await review("unique_key_change", "`m` changed [id] → [id, event_date]. The merge target differs", field, field)).toHaveLength(0)
  })
  test("unique key change: a mutable timestamp partition column is a grain change; an event date is not", async () => {
    const cfg = (part: string, key: string) =>
      `{{ config(materialized='incremental', partition_by={'field': '${part}', 'data_type': 'timestamp'}, unique_key=['id', '${key}']) }}\nselect 1`
    for (const col of ["updated_at", "_fivetran_synced", "modified_at"]) {
      const sql = cfg(col, col)
      expect(await review("unique_key_change", `\`m\` changed [id] → [id, ${col}]. The merge target differs`, sql, sql)).toHaveLength(1)
    }
    // `uploaded_at` / `exchanged_on` only end in a mutable word: not mutable.
    for (const col of ["uploaded_at", "exchanged_on"]) {
      const sql = cfg(col, col)
      expect(await review("unique_key_change", `\`m\` changed [id] → [id, ${col}]. The merge target differs`, sql, sql)).toHaveLength(0)
    }
    const event = cfg("event_date", "event_date")
    expect(await review("unique_key_change", "`m` changed [id] → [id, event_date]. The merge target differs", event, event)).toHaveLength(0)
  })
  test("incremental no guard: a switch to incremental through a `config(**cfg)` splat is reported", async () => {
    const splat = (m: string) => `{% set cfg = {"materialized": "${m}"} %}\n{{ config(**cfg) }}\nselect * from {{ ref('a') }}`
    expect(await review("incremental_no_guard", NO_GUARD, splat("incremental"), splat("table"))).toHaveLength(1)
    expect(await review("incremental_no_guard", NO_GUARD, splat("incremental") + "\nwhere x > 1", splat("incremental"))).toHaveLength(0)
  })
  test("unique key change: a different grain is still reported", async () => {
    const sql = "{{ config(materialized='incremental', unique_key=['order_id']) }}\nselect 1"
    expect(await review("unique_key_change", "`m` changed [order_id, line_id] → [order_id]. The merge target differs", sql, sql)).toHaveLength(1)
    expect(await review("unique_key_change", "`m` changed [order_id] → [customer_id]. The merge target differs", sql, sql)).toHaveLength(1)
  })
})

describe("<> drops NULLs only in a filter", () => {
  test("a CASE or select-list comparison filters nothing", () => {
    expect(fires("not-equal-drops-null", "select case when kind != 'x' then 1 end from t", ["select case when kind != 'x' then 1 end from t"])).toBe(false)
    expect(fires("not-equal-drops-null", "select\n  status <> 'void' as is_live\nfrom t", ["  status <> 'void' as is_live"])).toBe(false)
    expect(fires("not-equal-drops-null", "select * from t\nwhere status <> 'cancelled'", ["where status <> 'cancelled'"])).toBe(true)
    expect(fires("not-equal-drops-null", "select * from t\nwhere a\n  and status != 'x'", ["  and status != 'x'"])).toBe(true)
  })
  test("a CASE elsewhere on the line does not hide a real filter", () => {
    const line = "where status <> 'cancelled' and case when kind = 'a' then 1 else 0 end = 1"
    expect(fires("not-equal-drops-null", `select * from t\n${line}`, [line])).toBe(true)
    const inCase = "where case when status <> 'x' then 1 else 0 end = 1"
    expect(fires("not-equal-drops-null", `select * from t\n${inCase}`, [inCase])).toBe(false)
    const inIff = "where iff(status <> 'x', 1, 0) = 1"
    expect(fires("not-equal-drops-null", `select * from t\n${inIff}`, [inIff])).toBe(false)
  })
})
