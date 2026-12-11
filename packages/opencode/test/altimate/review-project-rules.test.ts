import { describe, test, expect, spyOn } from "bun:test"
import YAML from "yaml"
import {
  dbtProjectFindings,
  dispatchKwargFindings,
  dispatchVariants,
  docRefFindings,
  jinjaBalance,
  jinjaFindings,
  joinTargets,
  literalNullColumns,
  missingRefFindings,
  modelConfigFindings,
  packageLockFindings,
  packagesFindings,
  quickstartModelFindings,
  projectIncrementalStrategy,
  testWindowFindings,
  testsOnNullColumns,
  type DocLookup,
  isDbtProjectYaml,
  yamlError,
  yamlParseFindings,
  YAML_CHECK_MAX_BYTES,
  YAML_CHECK_MAX_KEYS,
} from "../../src/altimate/review/project-rules"
import { CATALOG, evaluateCatalog, ruleMatches, leftJoinNullifiedByWhere } from "../../src/altimate/review/rule-catalog"
import { inlineConfigSplats, isSuppressiblePortability } from "../../src/altimate/review/orchestrate"
import { detectMacroPatterns, detectModelPatterns } from "../../src/altimate/review/dbt-patterns"
import { DEFAULT_RUBRIC } from "../../src/altimate/review/rubric"
import type { ChangedFile } from "../../src/altimate/review/diff-filter"
import { runReview, type ReviewRunner } from "../../src/altimate/review/orchestrate"
import { DEFAULT_REVIEW_CONFIG } from "../../src/altimate/review/config"
import { renderSummary } from "../../src/altimate/review/format"
import { buildEnvelope } from "../../src/altimate/review/verdict"
import { emitReviewRun } from "../../src/altimate/review/telemetry"
import { Telemetry } from "../../src/altimate/telemetry"

const stubRunner = {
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
} as unknown as ReviewRunner

/**
 * Rules written from defects human reviewers found on public dbt PRs that a
 * deterministic check can catch. Each test pairs the defect's shape with the
 * nearby shape that must stay silent.
 */

const plus = (s: string) => s.split("\n").map((l) => "+" + l).join("\n")
const file = (path: string, added: string, status: ChangedFile["status"] = "modified"): ChangedFile => ({ path, status, diff: plus(added) })
const titles = (fs: { title: string }[]) => fs.map((f) => f.title)
const rule = (id: string) => CATALOG.find((r) => r.id === id)!
const fires = (id: string, sql: string, added = sql.split("\n"), removed: string[] = []) =>
  ruleMatches(rule(id), { file: { path: "models/m.sql", status: "modified" }, newSql: sql, added, removed })

describe("packages.yml", () => {
  const yml = (rev: string) => `packages:\n  - git: https://github.com/fivetran/dbt_stripe_source.git\n    revision: ${rev}\n`
  test("a git branch pin this PR touched is reported", () => {
    expect(titles(packagesFindings(file("packages.yml", "    revision: feature/new-cols"), yml("feature/new-cols")))).toEqual([
      "packages: package installed from a git branch",
    ])
  })
  test("a release tag, a commit sha, a hub package, or an untouched pin: silent", () => {
    expect(packagesFindings(file("packages.yml", "    revision: v0.15.1"), yml("v0.15.1"))).toHaveLength(0)
    // A 40-hex commit sha, built at run time.
    const sha = "1f2e3d4c5b6a7988".repeat(3).slice(0, 40)
    expect(packagesFindings(file("packages.yml", `    revision: ${sha}`), yml(sha))).toHaveLength(0)
    expect(packagesFindings(file("packages.yml", '    version: [">=0.15.0", "<0.16.0"]'), 'packages:\n  - package: fivetran/stripe_source\n    version: [">=0.15.0", "<0.16.0"]\n')).toHaveLength(0)
    expect(packagesFindings(file("packages.yml", "  - package: dbt-labs/dbt_utils"), yml("main"))).toHaveLength(0)
  })
})

describe("packages.yml text in the comment", () => {
  test("a token in the package git URL never reaches the summary or the envelope", async () => {
    const token = ["ghp", "Z8k3" + "Vb7nQ2mX5rT9wL1pC4dF6hJ0sA"].join("_")
    const pkgs =
      `packages:\n  - git: "https://${token}@github.com/acme/priv.git"\n    revision: main\n  - git: "https://ci:${token}@github.com/acme/other.git"\n    revision: dev\n` +
      `  - git: "https://github.com/acme/third.git?token=${token}#frag"\n    revision: feature/x\n` +
      `  - git: "https://ci:p#a?ss-${token}@github.com/acme/fourth.git"\n    revision: dev2\n` +
      `  - git: "ci:${token}@github.com/acme/fifth.git"\n    revision: dev3\n` +
      `  - git: "https://github.com/${token}/sixth.git"\n    revision: dev4\n`
    const env = await runReview({
      changedFiles: [{ path: "packages.yml", status: "modified", diff: plus(pkgs) }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"] },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: stubRunner,
      getContent: async (_f: string, side: "old" | "new") => (side === "new" ? pkgs : "packages: []\n"),
    })
    const f = env.findings.find((x) => x.title.includes("package installed from a git branch"))
    // Host only: no userinfo, path, query string or fragment (a token can sit in the path too).
    expect(f?.body).toContain("`github.com` @ `main`, `github.com` @ `dev`, `github.com` @ `feature/x`, `github.com` @ `dev2`, `github.com` @ `dev3`, `github.com` @ `dev4`")
    const md = renderSummary(env, { maxChars: 100_000 })
    for (const text of [md, JSON.stringify(env)]) {
      expect(text).not.toContain(token)
      expect(text).not.toContain("ci:")
      expect(text).not.toContain("ss-")
    }
  })
})

describe("dbt_project.yml", () => {
  const f = (added: string) => file("dbt_project.yml", added)
  test("version going down, a duplicate grantee, a newly disabled resource", () => {
    expect(titles(dbtProjectFindings(f("version: '1.0.0'"), "name: x\nversion: '1.3.0'\n", "name: x\nversion: '1.0.0'\n"))).toContain("dbt_project: project version goes down")
    const grants = "models:\n  shop:\n    +grants:\n      select: ['bi', 'reverse_etl', 'bi']\n"
    expect(titles(dbtProjectFindings(f("      select: ['bi', 'reverse_etl', 'bi']"), "models:\n  shop:\n    +grants:\n      select: ['bi']\n", grants))[0]).toContain("duplicate grantee")
    expect(titles(dbtProjectFindings(f("      +enabled: false"), "models:\n  shop: {}\n", "models:\n  shop:\n    legacy:\n      +enabled: false\n"))).toContain("dbt_project: resources disabled in dbt_project.yml")
  })
  test("version going up, distinct grantees: silent", () => {
    expect(dbtProjectFindings(f("version: '2.0.0'"), "version: '1.3.0'\n", "version: '2.0.0'\n")).toHaveLength(0)
    expect(dbtProjectFindings(f("      select: ['bi', 'reverse_etl']"), "models: {}\n", "models:\n  shop:\n    +grants:\n      select: ['bi', 'reverse_etl']\n")).toHaveLength(0)
  })
})

describe("Jinja structure", () => {
  test("a stray endif, a missing endmacro, a macro without a parameter list", () => {
    expect(jinjaBalance("{% if a %}x{% endif %}\n{% endif -%}")).toContain("closes no open")
    expect(jinjaBalance("{% macro redshift__type_string() %}varchar{% macro x() %}y{% endmacro %}")).toContain("never closed")
    expect(jinjaBalance("{% macro postgres__upload_dbt_invocation %}x{% endmacro %}")).toContain("no parameter list")
  })
  test("set blocks, inline sets, raw blocks and whitespace control are balanced", () => {
    expect(jinjaBalance("{%- set q -%}select 1{%- endset -%}{% set y = 2 %}{% raw %}{% endif %}{% endraw %}{%- for c in cols -%}{{ c }}{%- endfor %}")).toBeUndefined()
  })
  test("with/block/autoescape blocks, and a block set whose filter argument holds `=` in a string", () => {
    expect(jinjaBalance("{% with a = 1 %}{{ a }}{% endwith %}{% block b %}x{% endblock %}{% autoescape false %}y{% endautoescape %}")).toBeUndefined()
    expect(jinjaBalance(`{% set q | replace("x", "a=b") %}select x{% endset %}`)).toBeUndefined()
  })
  test("reported only when this change broke it", () => {
    const broken = "{% if a %}x{% endif %}{% endif %}"
    expect(jinjaFindings(file("macros/m.sql", "{% endif %}"), "{% if a %}x{% endif %}", broken).map((f) => f.title)).toContain("m: Jinja block structure is broken")
    expect(jinjaFindings(file("macros/m.sql", "x"), broken, broken + "x").some((f) => /Jinja/.test(f.title))).toBe(false)
  })
  test("a macro parameter inserted before existing ones; appended is fine", () => {
    const old = "{% macro ghost(datatype, col_name, alias=none) %}{% endmacro %}"
    const inserted = "{% macro ghost(datatype, col_name, precision=none, scale=none, alias=none) %}{% endmacro %}"
    const appended = "{% macro ghost(datatype, col_name, alias=none, precision=none) %}{% endmacro %}"
    expect(titles(jinjaFindings(file("macros/ghost.sql", inserted), old, inserted))).toContain("ghost: `ghost` parameters moved position")
    expect(jinjaFindings(file("macros/ghost.sql", appended), old, appended).some((f) => /moved/.test(f.title))).toBe(false)
  })
  describe("macro-param-shifted anchors on the changed signature", () => {
    const shifted = (diff: string, old: string, head: string) =>
      jinjaFindings({ path: "macros/m.sql", status: "modified", diff }, old, head).find((f) => /moved/.test(f.title))

    test("multi-line signature: the inserted parameter line, not the unchanged `{% macro` line", () => {
      const old = "{% macro stab(\n    model,\n    max_change_percent,\n    days_back\n) %}\nx\n{% endmacro %}"
      const head = "{% macro stab(\n    model,\n    max_change_percent,\n    max_change_absolute,\n    days_back\n) %}\nx\n{% endmacro %}"
      const diff = "@@ -2,3 +2,4 @@\n     model,\n     max_change_percent,\n+    max_change_absolute,\n     days_back\n"
      const f = shifted(diff, old, head)!
      expect(f.startLine).toBe(4)
      expect((f.evidence!.result as { line?: string }).line).toBe("    max_change_absolute,")
    })

    test("single-line signature: the changed `{% macro` line", () => {
      const old = "{% macro ghost(a, b) %}{% endmacro %}"
      const head = "-- header\n{% macro ghost(a, x, b) %}{% endmacro %}"
      const diff = "@@ -1 +1,2 @@\n+-- header\n-{% macro ghost(a, b) %}{% endmacro %}\n+{% macro ghost(a, x, b) %}{% endmacro %}\n"
      expect(shifted(diff, old, head)!.startLine).toBe(2)
    })

    test("two macros in one file: each finding anchors inside its own signature", () => {
      const old = "{% macro one(a, b) %}{% endmacro %}\n{% macro two(\n  c,\n  d\n) %}{% endmacro %}"
      const head = "{% macro one(a, b) %}{% endmacro %}\n{% macro two(\n  e,\n  c,\n  d\n) %}{% endmacro %}"
      const diff = "@@ -2,2 +2,3 @@\n {% macro two(\n+  e,\n   c,\n"
      const f = shifted(diff, old, head)!
      expect(f.title).toContain("`two`")
      expect(f.startLine).toBe(3)
    })

    test("no added line inside the signature: no line set here (left to the evidence text)", () => {
      const old = "{% macro ghost(a, b) %}{% endmacro %}"
      const head = "{% macro ghost(b, a) %}{% endmacro %}"
      const f = shifted("@@ -5 +5 @@\n-x\n+y\n", old, head)!
      expect(f.startLine).toBeUndefined()
    })
  })

  test("a var() key renamed without the old key as a fallback", () => {
    const old = "{%- set concat = var('concat_string', '||') -%}"
    const renamed = "{%- set concat = var('datavault4dbt.concat_string', '||') -%}"
    const fallback = "{%- set concat = var('datavault4dbt.concat_string', var('concat_string', '||')) -%}"
    expect(titles(jinjaFindings(file("macros/hash.sql", renamed), old, renamed))).toContain("hash: var() key renamed without a fallback")
    expect(jinjaFindings(file("macros/hash.sql", fallback), old, fallback).some((f) => /renamed/.test(f.title))).toBe(false)

    const old2 = "select * from {{ var('issue_merged') }}"
    const handedOn = "{{ github_union_connections(connection_dictionary=var('github_sources'), single_table_name='issue_merged') }}"
    expect(jinjaFindings(file("models/tmp/t.sql", handedOn), old2, handedOn).some((f) => /renamed/.test(f.title))).toBe(false)
  })
  test("an unrelated var() removed and another added is not a rename", () => {
    const old = "select * from t where region = '{{ var('region') }}'"
    const now = "select * from t\nwhere ds >= '{{ var('start_date') }}'"
    expect(jinjaFindings(file("models/t.sql", now), old, now).some((f) => /renamed/.test(f.title))).toBe(false)
  })
  test("code its own comment marks temporary", () => {
    const sql = "where mod(abs(xxhash64(address)), 1000) = 0 -- TEMP CI VALIDATION SAMPLE - remove before merge"
    expect(titles(jinjaFindings(file("models/m.sql", sql), "select 1", sql))).toContain("m: code marked temporary is part of the change")
    const ok = "where mod(abs(xxhash64(address)), 1000) = 0 -- one in a thousand, as a template example"
    expect(jinjaFindings(file("models/m.sql", ok), "select 1", ok).some((f) => /temporary/.test(f.title))).toBe(false)
  })
  test("temporary-code phrasing: take this out, while debugging, remove it before release", () => {
    const temp = (sql: string) => jinjaFindings(file("models/m.sql", sql), "select 1", sql).some((f) => /temporary/.test(f.title))
    expect(temp("    where order_id < 50  -- sample while debugging locally, take this out before release")).toBe(true)
    expect(temp("    limit 100  -- take it out once the backfill finishes")).toBe(true)
    expect(temp("    and region = 'eu'  {# remove this before deploying #}")).toBe(true)
    expect(temp("    where amount > 0  -- zero-amount rows are voided payments from the card processor")).toBe(false)
    expect(temp("    where released_at < current_date  -- orders placed before release are pre-orders")).toBe(false)
    expect(temp("    -- take this out before release")).toBe(true)
    // Only comments count: the phrase in code or a string literal is not a marker.
    expect(temp("    select 'take this out' as label")).toBe(false)
    // Without removal intent the phrases describe code meant to stay.
    expect(temp("    limit 10  -- handy while debugging: take this out of the CTE to see raw rows")).toBe(false)
    expect(temp("    and is_test = false  -- surfaced while debugging the refund mismatch")).toBe(false)
    expect(temp("    limit 10  -- added while debugging")).toBe(true)
  })
})

describe("model config combinations", () => {
  const run = (sql: string, dialect = "bigquery") => titles(modelConfigFindings(file("models/m.sql", sql), sql, dialect))
  test("unique_key on a table", () => {
    expect(run("{{ config(materialized='table', unique_key='id') }}\nselect 1")).toContain("m: `unique_key` has no effect on a table")
    expect(run("{{ config(materialized='incremental', unique_key='id') }}\nselect 1")).not.toContain("m: `unique_key` has no effect on a table")
  })
  test("microbatch batch_size that can differ from the partition granularity", () => {
    const sql = `{{ config(materialized='incremental', incremental_strategy='microbatch', event_time='closed_at',\n  batch_size=('year' if flags.FULL_REFRESH else 'day'),\n  partition_by={'field': 'day', 'data_type': 'date', 'granularity': 'day'}) }}\nselect 1`
    expect(run(sql, "unknown")).toContain("m: microbatch `batch_size` differs from the partition granularity")
    expect(run(sql.replace("'year' if flags.FULL_REFRESH else 'day'", "'day'"))).not.toContain("m: microbatch `batch_size` differs from the partition granularity")
  })
  test("microbatch granularity mismatch is a BigQuery rule: silent on other known adapters", () => {
    const sql = `{{ config(materialized='incremental', incremental_strategy='microbatch', event_time='paid_at',\n  batch_size='hour',\n  partition_by={'field': 'paid_at', 'data_type': 'timestamp', 'granularity': 'day'}) }}\nselect 1`
    const title = "m: microbatch `batch_size` differs from the partition granularity"
    const at = (dialect: string, known = true) => titles(modelConfigFindings(file("models/m.sql", sql), sql, dialect, undefined, known))
    expect(at("bigquery")).toContain(title)
    for (const d of ["duckdb", "postgres", "snowflake", "databricks"]) expect(at(d)).not.toContain(title)
    // A guessed dialect: the BigQuery `granularity` dict still identifies the adapter.
    expect(at("snowflake", false)).toContain(title)
    expect(titles(modelConfigFindings(file("models/m.sql", sql), sql.replace("'hour'", "'day'"), "bigquery"))).not.toContain(title)
  })
  test("partition column missing from the merge key, and an incremental filter that doesn't prune", () => {
    const sql = `{{ config(materialized='incremental', incremental_strategy='merge', partition_by=['block_month'], unique_key=['tx_hash', 'evt_index']) }}\nselect * from t\n{% if is_incremental() %}\nwhere block_time >= now() - interval '1' day\n{% endif %}`
    const t = run(sql, "trino")
    expect(t).toContain("m: partition column is not in the merge `unique_key`")
    expect(t).toContain("m: incremental filter doesn't use the partition column")
    const ok = sql.replace("['tx_hash', 'evt_index']", "['block_month', 'tx_hash', 'evt_index']").replace("where block_time", "where block_month >= date_trunc('month', now()) and block_time")
    expect(run(ok, "trino")).toHaveLength(0)
  })
  test("merging on a key while filtering on the creation time misses updates", () => {
    const sql = `{{ config(materialized='incremental', unique_key='enrollment_key') }}\nselect * from e\n{% if is_incremental() %}\nwhere enrollment_created_on > (select max(enrollment_created_on) from {{ this }})\n{% endif %}`
    expect(run(sql, "trino")).toContain("m: incremental filter reads new rows only, not updated ones")
    expect(run(sql.replace(/enrollment_created_on/g, "enrollment_updated_on"), "trino")).not.toContain("m: incremental filter reads new rows only, not updated ones")
  })
  test("the creation-time filter finding quotes the added filter line", () => {
    const sql = `{{ config(materialized='incremental', unique_key='enrollment_key') }}\nselect * from e\n{% if is_incremental() %}\n  WHERE   Enrollment_Created_On > (select max(enrollment_created_on) from {{ this }})\n{% endif %}`
    const f = modelConfigFindings(file("models/m.sql", sql), sql, "trino").find((x) => x.rule === "dbt-project-rules:incremental-filter-created-only")
    expect((f?.evidence?.result as { line?: string } | undefined)?.line).toBe("  WHERE   Enrollment_Created_On > (select max(enrollment_created_on) from {{ this }})")
  })
})

describe("ref() targets", () => {
  const names = new Set(["stg_assets", "balancer_v3_avalanche_c_er4626_token_mapping", "dim_customer"])
  test("an unknown name is reported, with a near match when there is one", () => {
    const [f] = missingRefFindings(file("models/m.sql", "from {{ ref('recognized_assets') }}"), names)
    expect(f.title).toBe("m: `ref('recognized_assets')` points at no model")
    const [typo] = missingRefFindings(file("models/m.sql", "from {{ ref('balancer_v3_avalanche_c_erc4626_token_mapping') }}"), names)
    expect(typo.body).toContain("Did you mean `balancer_v3_avalanche_c_er4626_token_mapping`")
  })
  test("a ref in a Jinja comment, outside Jinja, or on an unchanged or removed line: silent", () => {
    const none = (diff: string) => expect(missingRefFindings({ path: "models/m.sql", status: "modified", diff }, names)).toEqual([])
    none("+-- replaces ref('legacy_orders')")
    none("+{# {{ ref('legacy_orders') }} #}")
    none("+{#\n+  {{ ref('legacy_orders') }}\n+#}")
    none("+select 'ref(\"legacy_orders\")' as note")
    none(" select * from {{ ref('legacy_orders') }}\n-select * from {{ ref('legacy_orders') }}\n+select 1")
    // dbt renders Jinja inside SQL comments: these refs break parsing too.
    expect(missingRefFindings(file("models/m.sql", "-- {{ ref('legacy_orders') }}"), names)).toHaveLength(1)
    expect(missingRefFindings(file("models/m.sql", "/* {{ ref('legacy_orders') }} */"), names)).toHaveLength(1)
    expect(missingRefFindings(file("models/m.sql", "from {{ ref('legacy_orders') }} -- moved"), names)).toHaveLength(1)
    expect(missingRefFindings(file("models/m.sql", "{% set rel = ref('legacy_orders') %}"), names)).toHaveLength(1)
  })
  test("comments and Jinja blocks opened on an unchanged line are read over the whole file", () => {
    const at = (sql: string, addedLine: number) => {
      const lines = sql.split("\n")
      const diff = `@@ -1,${lines.length - 1} +1,${lines.length} @@\n` + lines.map((l, i) => (i + 1 === addedLine ? `+${l}` : ` ${l}`)).join("\n")
      return missingRefFindings({ path: "models/m.sql", status: "modified", diff }, names, sql)
    }
    // `{#` on a context line: the ref added inside the comment is not evaluated.
    expect(at("select 1\n{#\n  {{ ref('legacy_orders') }}\n#}", 3)).toEqual([])
    // `{{` on a context line, the ref on the added line: evaluated.
    expect(at("select *\nfrom {{\n  ref('legacy_orders')\n}}", 3)).toHaveLength(1)
    // The same ref on an unchanged line is not this PR's.
    expect(at("select *\nfrom {{ ref('legacy_orders') }}\nwhere 1 = 1", 3)).toEqual([])
    // Without the file or hunk numbers, the diff's own context lines are read the same way.
    const bare = (diff: string) => missingRefFindings({ path: "models/m.sql", status: "modified", diff }, names)
    expect(bare(" {#\n+  {{ ref('legacy_orders') }}\n #}\n select 1")).toEqual([])
    expect(bare(" select * from {{\n+  ref('legacy_orders')\n }}")).toHaveLength(1)
  })
  test("existing, versioned and package-qualified refs: silent", () => {
    expect(missingRefFindings(file("models/m.sql", "from {{ ref('stg_assets') }} join {{ ref('dim_customer', v=2) }}"), names)).toHaveLength(0)
    expect(missingRefFindings(file("models/m.sql", "from {{ ref('dbt_utils', 'some_model') }}"), names)).toHaveLength(0)
  })
  test("a versioned model defined only in `_v1`/`_v2` files resolves with and without a version", () => {
    const versioned = new Set(["dim_customers_v1", "dim_customers_v2"])
    expect(missingRefFindings(file("models/m.sql", "from {{ ref('dim_customers') }} join {{ ref('dim_customers', v=2) }}"), versioned)).toHaveLength(0)
  })
  test("two missing refs in one file keep distinct ids, so dedupe keeps both", () => {
    const fs = missingRefFindings(file("models/m.sql", "from {{ ref('x_missing') }} join {{ ref('y_missing') }}"), names)
    expect(fs).toHaveLength(2)
    expect(new Set(fs.map((f) => f.id)).size).toBe(2)
  })
})

describe("join keys", () => {
  test("a ref joined directly and through a pass-through CTE", () => {
    const sql = `with dim_course_run as (\n  select courserun_pk, courserun_readable_id from {{ ref('dim_course_run') }}\n)\nselect *\nfrom e\nleft join dim_course_run as cr\n  on e.courserun_readable_id = cr.courserun_readable_id\njoin {{ ref('orders') }} o on o.order_id = e.order_id`
    const t = joinTargets(sql, ["left join dim_course_run as cr", "join {{ ref('orders') }} o on o.order_id = e.order_id"])
    expect(t.map((x) => [x.model, x.keys, x.left])).toEqual([
      ["dim_course_run", ["courserun_readable_id"], true],
      ["orders", ["order_id"], false],
    ])
  })
  test("keys inside casts are read; range, OR and Jinja conditions skip the join", () => {
    const cast = `select * from o\nleft join {{ ref('dim_product') }} as p on cast(o.product_id as varchar) = cast(p.source_product_id as varchar) and o.platform = p.platform`
    expect(joinTargets(cast, ["left join {{ ref('dim_product') }} as p"]).map((x) => x.keys)).toEqual([["source_product_id", "platform"]])
    const skipped = [
      `select * from w\nleft join {{ ref('terms') }} as t on w.year = t.year and w.day between t.start_date and t.end_date`,
      `select * from w\nleft join {{ ref('terms') }} as t on w.year = t.year and w.day >= t.start_date`,
      `select * from w\nleft join {{ ref('terms') }} as t on w.id = t.id or w.alt_id = t.id`,
      `select * from w\nleft join {{ ref('terms') }} as t on w.id = t.id and {{ union_dataset_join_clause('w', 't') }}`,
    ]
    for (const sql of skipped) expect(joinTargets(sql, ["left join {{ ref('terms') }} as t"])).toHaveLength(0)
  })
  test("a LEFT JOIN whose rows are grouped back to the other side's grain is marked aggregated", () => {
    const spine = (groupBy: string) =>
      `with days as (select date_day from {{ ref('dim_dates') }})\nselect days.date_day, count(o.order_id) as n\nfrom days\nleft join {{ ref('orders') }} as o\n    on days.date_day = o.order_date\ngroup by ${groupBy}`
    const lines = ["left join {{ ref('orders') }} as o"]
    expect(joinTargets(spine("days.date_day"), lines).map((t) => t.aggregated)).toEqual([true])
    // Grouping on a joined column, positional keys and `group by all` cannot be told apart: not marked.
    for (const g of ["days.date_day, o.status", "1", "all"]) expect(joinTargets(spine(g), lines).map((t) => t.aggregated)).toEqual([undefined])
    // Aggregates over the other side's columns are multiplied by the join: not marked (a real fan-out).
    const sales = `select p.product_id, sum(l.quantity) as units\nfrom {{ ref('products') }} as p\njoin lines as l on p.product_id = l.product_id\nleft join {{ ref('orders') }} as o\n    on p.product_title = o.product_title\ngroup by p.product_id`
    expect(joinTargets(sales, lines).map((t) => t.aggregated)).toEqual([undefined])
    // An unqualified aggregate argument could be either side's: not marked.
    expect(joinTargets(spine("days.date_day").replace("count(o.order_id)", "count(order_id)"), lines).map((t) => t.aggregated)).toEqual([undefined])
    // An aggregate with no column (`count(*)`, `count(1)`, `sum(1)`) or one this check does not
    // read counts the multiplied rows: not marked.
    for (const extra of ["count(*) as rows_n", "count(1) as rows_n", "sum(1) as rows_n", "stddev(days.date_day) as s", "countif(days.date_day > 0) as c"])
      expect([extra, joinTargets(spine("days.date_day").replace("count(o.order_id) as n", `count(o.order_id) as n, ${extra}`), lines).map((t) => t.aggregated)]).toEqual([extra, [undefined]])
    // A GROUP BY in another block (a CTE) does not count.
    const cte = `with x as (select a, count(*) from t group by a)\nselect * from e\nleft join {{ ref('orders') }} as o on e.id = o.customer_id`
    expect(joinTargets(cte, lines).map((t) => t.aggregated)).toEqual([undefined])
  })

  test("left-join-key-not-unique: silent on a date-spine aggregate and on a join the PR only reformats", async () => {
    const runner = {
      ...stubRunner,
      async modelConfig() {
        return { materialized: "table" }
      },
      async declaredUniqueKeys(model: string) {
        return model === "orders" ? [["order_id"]] : []
      },
    } as unknown as ReviewRunner
    const review = async (oldSql: string | undefined, newSql: string) => {
      const env = await runReview({
        changedFiles: [
          {
            path: "models/agg.sql",
            status: oldSql === undefined ? "added" : "modified",
            diff: plus(newSql.split("\n").filter((l) => !(oldSql ?? "").split("\n").includes(l)).join("\n")),
          },
        ],
        config: { ...DEFAULT_REVIEW_CONFIG, dialect: "snowflake", reviewers: ["dbt_patterns"] },
        rubric: DEFAULT_RUBRIC,
        mode: "comment",
        runner,
        getContent: async (_f, side) => (side === "old" ? oldSql : newSql),
      })
      return env.findings.filter((f) => f.rule === "dbt.manifest:left-join-key-not-unique").length
    }
    const body = "select days.date_day, o.amount\nfrom {{ ref('dim_dates') }} as days\n"
    const join = "left join {{ ref('orders') }} as o\n    on days.date_day = o.order_date\n"
    // A new non-key LEFT JOIN: reported (the true positive stays).
    expect(await review(body, body + join)).toBe(1)
    // The same join followed by GROUP BY on the spine: the fan-out is the intent.
    expect(await review(body, body.replace("o.amount", "sum(o.amount) as amount") + join + "group by days.date_day\n")).toBe(0)
    // The join only moved onto one line: same model, same keys, not new.
    expect(await review(body + join, body + join.replace("\n    on", " on"))).toBe(0)
    // The PR changes the key: reported.
    expect(await review(body + join, body + join.replace("o.order_date", "o.order_day"))).toBe(1)
  })

  test("a CTE that aggregates changes the grain, and an unchanged join is not this PR's: skipped", () => {
    const sql = `with o as (\n  select order_id, count(*) n from {{ ref('orders') }} group by 1\n)\nselect * from e join o on o.order_id = e.order_id\njoin {{ ref('users') }} u on u.id = e.user_id`
    expect(joinTargets(sql, ["select * from e join o on o.order_id = e.order_id"])).toHaveLength(0)
  })
})

describe("tests on columns the SQL sets to NULL", () => {
  test("literal NULL projections", () => {
    expect([...literalNullColumns("select id, null as platform_fk, cast(null as varchar) as note, null::int as n, coalesce(x, null) as y")]).toEqual(["platform_fk", "note", "n"])
  })
  test("only the final SELECT counts: a UNION branch or a CTE that sets NULL is not an always-NULL column", () => {
    expect(literalNullColumns("select id, discount from a union all select id, null as discount from b").size).toBe(0)
    expect(literalNullColumns("with s as (select id, null as discount from a)\nselect id, coalesce(discount, 0) as discount from s").size).toBe(0)
    expect([...literalNullColumns("with s as (select id from a)\nselect id, null as discount from s")]).toEqual(["discount"])
  })
  test("a not_null/relationships test added on such a column", () => {
    const yml = "models:\n  - name: tfact_order\n    columns:\n      - name: platform_fk\n        data_tests:\n          - not_null\n          - relationships:\n              to: ref('dim_platform')\n              field: platform_pk\n      - name: order_id\n        data_tests: [not_null]\n"
    const sql = new Map([["tfact_order", "select order_id, null as platform_fk from o"]])
    const fs = testsOnNullColumns(file("models/_fact_tables.yml", "          - not_null"), yml, sql)
    expect(fs.map((f) => f.title)).toEqual(["_fact_tables: `tfact_order.platform_fk` is tested but the model sets it to NULL"])
  })
  test("only a test added on that column counts; relationships alone is not flagged", () => {
    const yml = "models:\n  - name: t\n    columns:\n      - name: platform_fk\n        data_tests:\n          - not_null\n      - name: order_id\n        data_tests:\n          - not_null\n      - name: other_fk\n        data_tests:\n          - relationships:\n              to: ref('d')\n              field: id\n"
    const sql = new Map([["t", "select order_id, null as platform_fk, null as other_fk from o"]])
    const hunk = (line: number, text: string): ChangedFile => ({ path: "models/_t.yml", status: "modified", diff: `@@ -${line},0 +${line},1 @@\n+${text}\n` })
    // `- not_null` added under order_id: the old test on platform_fk is not this PR's.
    expect(testsOnNullColumns(hunk(9, "          - not_null"), yml, sql)).toHaveLength(0)
    // `- not_null` added under platform_fk.
    expect(testsOnNullColumns(hunk(6, "          - not_null"), yml, sql)).toHaveLength(1)
    // A relationships test skips NULL keys.
    expect(testsOnNullColumns(hunk(12, "          - relationships:"), yml, sql)).toHaveLength(0)
  })
})

describe("SQL shapes from the catalog", () => {
  test("left-join-filtered-in-where fires only when the change touches the right side", () => {
    const sql = "select a.id, b.x\nfrom a\nleft join b on a.id = b.id\nwhere b.status = 'active'\n  and a.kind = 'x'"
    // An unrelated `and` on the left side: the old filter is not this PR's.
    expect(fires("left-join-filtered-in-where", sql, ["  and a.kind = 'x'"])).toBe(false)
    expect(fires("left-join-filtered-in-where", sql, ["where b.status = 'active'"])).toBe(true)
    expect(fires("left-join-filtered-in-where", sql, ["left join b on a.id = b.id"])).toBe(true)
    // `is distinct from` is true for NULL: the unmatched rows stay.
    const distinct = "select a.id\nfrom a\nleft join b on a.id = b.id\nwhere b.status is distinct from 'void'"
    expect(fires("left-join-filtered-in-where", distinct)).toBe(false)
    expect(fires("left-join-filtered-in-where", distinct.replace("is distinct", "is not distinct"))).toBe(true)
  })
  test("LEFT JOIN filtered in WHERE; an IS NULL anti-join or a predicate in ON is fine", () => {
    expect(leftJoinNullifiedByWhere("select * from uc left join {{ ref('cd') }} as cd on uc.id = cd.id where cd.kind = ''")).toBe(true)
    expect(leftJoinNullifiedByWhere("select * from s left join g on s.id = g.id where g.id is not null")).toBe(true)
    expect(leftJoinNullifiedByWhere("select * from s left join g on s.id = g.id where g.id is null")).toBe(false)
    expect(leftJoinNullifiedByWhere("select * from s left join g on s.id = g.id and g.kind = '' where s.x = 1")).toBe(false)
    expect(leftJoinNullifiedByWhere("select * from s left join g on s.id = g.id where (g.kind = '' or g.kind is null)")).toBe(false)
  })
  test("case-folded on one side of a join only", () => {
    expect(fires("join-case-folded-one-side", "select * from c\njoin u\n  on lower(c.user_email) = u.email")).toBe(true)
    expect(fires("join-case-folded-one-side", "select * from c\njoin u\n  on lower(c.user_email) = lower(u.email)")).toBe(false)
  })
  test("a moved bare column is unchanged only when the base already had it bare in a join", () => {
    const r = rule("unqualified-column-multi-table")
    const match = (newSql: string, added: string[], removed: string[], oldSql?: string) =>
      ruleMatches(r, { file: { path: "models/m.sql", status: "modified" }, newSql, added, removed, oldSql })
    const joined = (cols: string) => `select\n    a.id,\n${cols}\nfrom a\njoin b on a.k = b.k`
    // A pure reindent of a column the base already selected bare in this join.
    const base = joined("  status")
    expect(match(joined("    status"), ["    status"], ["  status"], base)).toBe(false)
    expect(match(joined("    status"), ["    status"], ["  status"])).toBe(false)
    // Without the move check, the same reindent is reported.
    expect(match(joined("    status"), ["    status"], [], base)).toBe(true)
    // Moved from a single-table CTE into the joined select: new there, reported.
    const fromCte = "with x as (\n  select\n    id,\n    status\n  from s\n)\nselect\n    a.id\nfrom a\njoin b on a.k = b.k"
    expect(match(joined("    status"), ["    status"], ["    status"], fromCte)).toBe(true)
  })
  test("a `select *` that replaced the base's explicit column list is reported; an existing or new passthrough is not", () => {
    const r = rule("select-star-in-cte-final")
    const match = (newSql: string, oldSql: string | undefined, added = newSql.split("\n")) =>
      ruleMatches(r, { file: { path: "models/marts/m.sql", status: oldSql === undefined ? "added" : "modified" }, newSql, added, removed: [], oldSql })
    expect(match("select * from {{ ref('int_x') }}", "select id, name from {{ ref('int_x') }}")).toBe(true)
    expect(match("select *\nfrom {{ ref('int_x') }}\nwhere active", "select id, name\nfrom {{ ref('int_x') }}\nwhere active", ["select *"])).toBe(true)
    expect(match("select * from {{ ref('int_x') }} where active", "select * from {{ ref('int_x') }}")).toBe(false)
    // `exclude`/`except` and `alias.*` are stars; a base list with an expression is still explicit.
    expect(match("select * exclude (secret) from {{ ref('int_x') }}", "select id, name from {{ ref('int_x') }}")).toBe(true)
    expect(match("select x.* from {{ ref('int_x') }} x", "select x.id, x.name from {{ ref('int_x') }} x")).toBe(true)
    expect(match("select * from {{ ref('int_x') }}", "select id, amount * 100 as cents from {{ ref('int_x') }}")).toBe(true)
    expect(match("select * except (a) from {{ ref('int_x') }}", "select * from {{ ref('int_x') }}")).toBe(false)
    expect(match("select * from {{ ref('int_x') }}", undefined)).toBe(false)
    // The dbt CTE idiom: a final `select * from final` reads a CTE of the file.
    expect(match("with final as (select id from {{ ref('int_x') }})\nselect * from final", "select id from {{ ref('int_x') }}")).toBe(false)
  })
  test("one lower() join is reported once, by the case-folding rule; another wrapper keeps join-on-cast", () => {
    const ids = (sql: string) =>
      evaluateCatalog({ path: "models/m.sql", status: "added" }, sql, sql.split("\n"), [], DEFAULT_RUBRIC)
        .map((f) => (f.evidence?.result as { rule: string }).rule)
        .filter((r) => r.startsWith("join-"))
    expect(ids("select * from c\njoin u\n  on lower(c.user_email) = u.email")).toEqual(["join-case-folded-one-side"])
    expect(ids("select * from c\njoin u\n  on lower(c.user_email) = u.email\n  and cast(c.id as varchar) = u.id").sort()).toEqual(["join-case-folded-one-side", "join-on-cast"])
    expect(ids("select * from c\njoin u\n  on lower(c.user_email) = lower(u.email)")).toEqual(["join-on-cast"])
  })
  test("null-safe comparison downgraded to =", () => {
    const sql = "select * from a join b on a.program_id = b.program_id"
    expect(fires("null-safe-join-removed", sql, ["  on a.program_id = b.program_id"], ["  on a.program_id is not distinct from b.program_id"])).toBe(true)
  })
  test("duplicate WHEN compares literal text, so different literals are distinct", () => {
    expect(fires("case-duplicate-when", "case\n when status = 'a' then 1\n when status = 'b' then 2\nend")).toBe(false)
    expect(fires("case-duplicate-when", "case\n when spend = 0 then 1\n when clicks = 0 then 2\n when spend = 0 then 3\nend")).toBe(true)
    expect(fires("case-duplicate-when", "case\n when grade = 'A' then 1\n when grade = 'a' then 2\nend")).toBe(false)
    expect(fires("case-duplicate-when", "case\n when Grade = 'A' then 1\n WHEN grade  =  'A' then 2\nend")).toBe(true)
  })
  test("duplicate WHEN ignores spacing and keyword case, but not literal case", () => {
    const tier = (third: string) =>
      `CASE\n    WHEN s.lifetime_spend >= 1000 THEN 'platinum'\n    WHEN s.lifetime_spend >= 500 THEN 'gold'\n    ${third}\n    ELSE 'standard'\nEND`
    expect(fires("case-duplicate-when", tier("WHEN s.lifetime_spend>=1000 THEN 'vip'"))).toBe(true)
    expect(fires("case-duplicate-when", tier("when S.Lifetime_Spend  >=  1000 then 'vip'"))).toBe(true)
    expect(fires("case-duplicate-when", tier("WHEN s.lifetime_spend>=100 THEN 'silver'"))).toBe(false)
    expect(fires("case-duplicate-when", "case\n when status = 'A' then 1\n when status = 'a' then 2\nend")).toBe(false)
  })
  test("window ORDER BY repeating the partition key", () => {
    expect(fires("window-order-repeats-partition", "row_number() over (partition by tx_hash, evt_index order by tx_hash) as rn")).toBe(true)
    expect(fires("window-order-repeats-partition", "row_number() over (partition by tx_hash order by block_time desc) as rn")).toBe(false)
    expect(fires("window-order-repeats-partition", "row_number() over (partition by a.id order by b.id) as rn")).toBe(false)
    expect(fires("window-order-repeats-partition", "row_number() over (partition by a.id order by a.id, ts) as rn")).toBe(true)
  })
  test("hardcoded year only in a filter, not in a CASE", () => {
    expect(fires("hardcoded-year-filter", "select * from t\nwhere academic_year = 2024")).toBe(true)
    expect(fires("hardcoded-year-filter", "select case when fiscal_year = 2024 then 'current' end as label from t")).toBe(false)
  })
  test("IGNORE NULLS inside the call, across lines", () => {
    const sql = "select\n  last_value(\n    content_title\n    ignore nulls\n  ) over (partition by k order by d) as t\nfrom x"
    expect(fires("ignore-nulls-inside-call", sql, ["    ignore nulls"])).toBe(true)
    expect(fires("ignore-nulls-inside-call", "select last_value(t) ignore nulls over (partition by k order by d) from x")).toBe(false)
    // DuckDB accepts IGNORE NULLS inside a navigation window call, so that form is portable there.
    const duck = rule("ignore-nulls-inside-call").portability?.alsoWorksOn
    expect(duck?.engines).toContain("duckdb")
    expect(duck?.check(sql)).toBe(true)
  })
  test("IGNORE NULLS inside an aggregate call followed by ORDER BY", () => {
    expect(fires("ignore-nulls-inside-call", "select ARRAY_AGG(status IGNORE NULLS ORDER BY order_date) as s from o")).toBe(true)
    expect(fires("ignore-nulls-inside-call", "select ARRAY_AGG(status IGNORE NULLS LIMIT 10) as s from o")).toBe(true)
    expect(fires("ignore-nulls-inside-call", "select ARRAY_AGG(status ORDER BY order_date) FILTER (WHERE status IS NOT NULL) as s from o")).toBe(false)
  })
  test("IGNORE NULLS inside the call: kept on Postgres/Snowflake; dropped on DuckDB for window functions only", () => {
    const ignoreNulls = (sql: string) =>
      evaluateCatalog({ path: "models/m.sql", status: "modified" }, sql, sql.split("\n"), [], DEFAULT_RUBRIC).find(
        (f) => (f.evidence?.result as { rule?: string }).rule === "ignore-nulls-inside-call",
      )!
    const win = ignoreNulls("select last_value(location_id ignore nulls) over (partition by c order by d) as l from o")
    const agg = ignoreNulls("select ARRAY_AGG(status IGNORE NULLS ORDER BY order_date) as s from o")
    expect(isSuppressiblePortability(win, "duckdb")).toBe(true)
    expect(isSuppressiblePortability(win, "bigquery")).toBe(true)
    expect(isSuppressiblePortability(win, "postgres")).toBe(false)
    expect(isSuppressiblePortability(win, "snowflake")).toBe(false)
    expect(isSuppressiblePortability(agg, "duckdb")).toBe(false)
    expect(isSuppressiblePortability(agg, "bigquery")).toBe(true)
  })
})

describe("portability in an adapter's own macro", () => {
  const macro = (path: string, body: string, ctx: { dialect: string; dialectKnown: boolean } | "none" = { dialect: "postgres", dialectKnown: true }) =>
    detectMacroPatterns({ path, status: "modified", diff: plus(body) }, body, DEFAULT_RUBRIC, new Set(), ctx === "none" ? undefined : ctx)
  test("QUALIFY in a BigQuery variant is valid there; in a generic macro it is reported", () => {
    const body = "{% macro default__sat(src) %}\nselect * from {{ src }}\nqualify row_number() over (partition by hk order by ldts) = 1\n{% endmacro %}"
    expect(macro("macros/tables/bigquery/sat_v0.sql", body).some((f) => /QUALIFY/.test(f.title))).toBe(false)
    expect(macro("macros/tables/sat_v0.sql", body).some((f) => /QUALIFY/.test(f.title))).toBe(true)
  })
  test("QUALIFY is silent while the engine is unknown: it is valid on the common ones", () => {
    const body = "{% macro sat(src) %}\nselect * from {{ src }}\nqualify row_number() over (partition by hk order by ldts) = 1\n{% endmacro %}"
    expect(macro("macros/sat.sql", body, "none").some((f) => /QUALIFY/.test(f.title))).toBe(false)
    expect(macro("macros/sat.sql", body, { dialect: "snowflake", dialectKnown: false }).some((f) => /QUALIFY/.test(f.title))).toBe(false)
  })
  test("MIN_BY in a Postgres variant is still reported: Postgres lacks it", () => {
    const body = "{% macro postgres__latest(c) %}\nselect max_by(status, updated_at) from t\n{% endmacro %}"
    expect(macro("macros/latest.sql", body).some((f) => /MIN_BY/.test(f.title))).toBe(true)
  })
})

describe("config read from Jinja variables and project defaults", () => {
  test("batch_size set through a {% set %} variable", () => {
    const sql = `{% set batch_size = 'year' if flags.FULL_REFRESH else 'day' %}\n{{ config(materialized='incremental', incremental_strategy='microbatch', batch_size=batch_size, partition_by={'field': 'day', 'granularity': 'day'}) }}\nselect 1`
    expect(titles(modelConfigFindings(file("models/m.sql", sql), sql, "unknown"))).toContain("m: microbatch `batch_size` differs from the partition granularity")
  })
  test("materialization from the manifest when the file doesn't set it", () => {
    const sql = "{{ config(unique_key=['contract_id']) }}\nselect 1"
    expect(titles(modelConfigFindings(file("models/m.sql", sql), sql, "bigquery", { materialized: "table" }))).toContain("m: `unique_key` has no effect on a table")
    expect(titles(modelConfigFindings(file("models/m.sql", sql), sql, "bigquery", { materialized: "incremental" }))).not.toContain("m: `unique_key` has no effect on a table")
  })
})

describe("what the project rules could not check is listed, not read as clean", () => {
  const review = (o: {
    files: ChangedFile[]
    content: (path: string, side: "old" | "new") => string | undefined
    resourceNames?: () => Promise<Set<string> | undefined>
  }) =>
    runReview({
      changedFiles: o.files,
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"] },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: stubRunner,
      getContent: async (f: string, side: "old" | "new") => o.content(f, side),
      resourceNames: o.resourceNames,
    })
  const abstained = (env: Awaited<ReturnType<typeof review>>) =>
    (env.scope?.unverified ?? []).filter((u) => u.kind === "abstained").map((u) => `${u.path}: ${u.reason}`)

  test("a var name with regex characters is read literally, not as a pattern", async () => {
    const old = "select * from t where d > {{ var('window(days') }}"
    const now = "select * from t where d > {{ var('window_days') }}"
    for (const path of ["macros/m.sql", "models/m.sql"]) {
      const env = await review({ files: [{ path, status: "modified", diff: `-${old}\n+${now}` }], content: (_f, side) => (side === "old" ? old : now) })
      expect((env.scope?.unverified ?? []).filter((u) => u.kind === "failed")).toEqual([])
      expect(env.findings.some((f) => /renamed without a fallback/.test(f.title))).toBe(true)
    }
  })

  test("the resource names cannot be listed: models adding a ref are listed as not fully verified", async () => {
    const sql = "select * from {{ ref('dim_x') }}"
    const env = await review({ files: [{ path: "models/m.sql", status: "added", diff: `+${sql}` }], content: () => sql, resourceNames: async () => undefined })
    expect(abstained(env)).toEqual(["models/m.sql: the project's models, seeds and snapshots could not be listed, so new `ref()` targets were not checked"])
    expect(env.findings.some((f) => /points at no model/.test(f.title))).toBe(false)
    const listed = await review({ files: [{ path: "models/m.sql", status: "added", diff: `+${sql}` }], content: () => sql, resourceNames: async () => new Set(["m"]) })
    expect(listed.findings.some((f) => /points at no model/.test(f.title))).toBe(true)
  })

  test("a macro head that throws or reads as nothing is listed as unreadable, not an internal failure", async () => {
    const failed = (env: Awaited<ReturnType<typeof review>>) => (env.scope?.unverified ?? []).filter((u) => u.kind === "failed").map((u) => [u.path, u.category])
    const thrown = await review({
      files: [{ path: "macros/m.sql", status: "modified", diff: "+-- edit" }],
      content: (_f, side) => {
        if (side === "new") throw new Error("read failed")
        return "{% macro m() %}1{% endmacro %}"
      },
    })
    expect(failed(thrown)).toEqual([["macros/m.sql", "file_unreadable"]])
    expect(thrown.internalFailure).toBeFalsy()
    expect(thrown.verdict).not.toBe("APPROVE")
    const empty = await review({ files: [{ path: "macros/m.sql", status: "modified", diff: "+-- edit" }], content: (_f, side) => (side === "new" ? undefined : "x") })
    expect(failed(empty)).toEqual([["macros/m.sql", "file_unreadable"]])
    expect(empty.verdict).not.toBe("APPROVE")
    const test = await review({ files: [{ path: "tests/t.sql", status: "modified", diff: "+select 1" }], content: () => undefined })
    expect(failed(test)).toEqual([["tests/t.sql", "file_unreadable"]])
  })

  test("a model that only removes or keeps a ref is not listed when the names cannot be listed", async () => {
    const sql = "select * from {{ ref('dim_x') }}"
    const env = await review({
      files: [{ path: "models/m.sql", status: "modified", diff: ` ${sql}\n-select * from {{ ref('old_x') }}\n+select 1 as id` }],
      content: () => sql,
      resourceNames: async () => undefined,
    })
    expect(abstained(env)).toEqual([])
  })

  test("an unparseable packages.yml or dbt_project.yml is listed", async () => {
    const bad = "packages:\n  - git: [unclosed\n"
    const env = await review({
      files: [
        { path: "packages.yml", status: "modified", diff: "+  - git: [unclosed" },
        { path: "dbt_project.yml", status: "modified", diff: "+version: [1" },
      ],
      content: (f, side) => (f === "packages.yml" ? bad : side === "new" ? "name: x\nversion: [1\n" : "name: x\n"),
    })
    // The threshold check below this PR lists the dbt_project.yml side it could not parse too.
    expect(abstained(env)).toEqual(
      expect.arrayContaining([
        "packages.yml: the file could not be parsed as YAML, so its package pins were not checked",
        "dbt_project.yml: dbt_project.yml could not be parsed as YAML, so its version, grants and disabled resources were not checked",
      ]),
    )
  })

  test("a base that could not be read is not an added file: listed as unreadable, no pre-existing problem reported as new", async () => {
    const broken = "{% macro m() %}\n{% if x %}select 1\n{% endmacro %}"
    const macro = await review({ files: [{ path: "macros/m.sql", status: "modified", diff: "+-- edit" }], content: (_f, side) => (side === "old" ? undefined : broken) })
    expect(macro.findings.some((f) => /Jinja block structure/.test(f.title))).toBe(false)
    const failed = (env: Awaited<ReturnType<typeof review>>) =>
      (env.scope?.unverified ?? []).filter((u) => u.kind === "failed").map((u) => `${u.path}: ${u.category}: ${u.reason}`)
    // An unreadable side holds back approval, with the base's fixed sentence.
    expect(failed(macro)).toEqual(["macros/m.sql: file_unreadable: The base version of this file could not be read. See the job log for details."])
    expect(macro.verdict).not.toBe("APPROVE")
    const project = "name: x\nmodels:\n  shop:\n    legacy:\n      +enabled: false\n"
    const env = await review({ files: [{ path: "dbt_project.yml", status: "modified", diff: "+      +enabled: false" }], content: (_f, side) => (side === "old" ? undefined : project) })
    expect(env.findings.some((f) => /resources disabled/.test(f.title))).toBe(false)
    // Reported once, by the threshold check below this PR.
    expect(failed(env)).toEqual(["dbt_project.yml: file_unreadable: The base version of this file could not be read. See the job log for details."])
    const pkgs = await review({ files: [{ path: "packages.yml", status: "modified", diff: "+  - package: a/b" }], content: (_f, side) => (side === "old" ? undefined : "packages: []\n") })
    expect(failed(pkgs)).toEqual(["packages.yml: file_unreadable: The base version of this file could not be read. See the job log for details."])
  })
})

describe("every value this PR's rules print stays inside a code span", () => {
  // A backtick, a team mention, a line break with a heading, an HTML comment and a link.
  const H = (tag: string) => `${tag}\` @acme/team\n# pwn ${tag} <!--z](http://x)`
  // Where the source cannot hold a line break (one diff line) or a `)` (a macro signature).
  const line = (tag: string) => H(tag).replace(/\n/g, " ")
  const noParen = (tag: string) => `${tag}\` @acme/team\n# pwn ${tag} <!--z`

  test("join, unique_key, packages, dbt_project, Jinja, ref, NULL-column and partition values", async () => {
    // Manifest-backed lanes through runReview: the LEFT JOIN key and the unique_key comparison.
    const joined = H("joined")
    const sql = [
      "{{ config(materialized='incremental', unique_key='id') }}",
      "select e.id, cr.name",
      "from {{ ref('events') }} e",
      `left join {{ ref('${joined}') }} as cr on e.course_id = cr.course_id -- see \`email\`, ask @jdoe`,
    ].join("\n")
    const runner = {
      ...stubRunner,
      async modelConfig(model: string) {
        return model === "fct" ? { materialized: "incremental", unique_key: [line("uk"), "id"], incremental_strategy: "merge" } : { materialized: "table" }
      },
      async declaredUniqueKeys(model: string) {
        // Quoted, as a column name holding these characters must be; the lanes compare column sets only.
        return model === "fct" ? [[`"${line("declared")}"`]] : [[`"${line("dimkey")}"`]]
      },
    } as unknown as ReviewRunner
    const env = await runReview({
      changedFiles: [{ path: "models/fct.sql", status: "added", diff: plus(sql) }],
      config: { ...DEFAULT_REVIEW_CONFIG, dialect: "snowflake", reviewers: ["dbt_patterns"] },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner,
      getContent: async () => sql,
    })

    // File-level rules called directly with hostile values in each printed field.
    const pkgs = `packages:\n  - git: "https://github.com/acme/x.git"\n    revision: ${JSON.stringify(H("rev"))}\n`
    const projectOld = "name: x\nversion: '1.0.0'\n"
    const projectNew = YAML.stringify({
      name: "x",
      version: `0.9.0 ${H("ver")}`,
      models: { [H("path")]: { "+grants": { [H("priv")]: [H("grantee"), H("grantee")] } } },
    })
    const oldMacro = `{% macro fmt(x, ${noParen("param")}) %}{% endmacro %}`
    const newMacro = `{% macro fmt(y, x, ${noParen("param")}) %}{% endmacro %}`
    const oldVar = `select {{ var('${line("old")}') }} as v`
    const newVar = `select {{ var('${line("new")}') }} as v`
    const unbalanced = `{% macro ${H("sig")} %}select 1{% endmacro %}`
    const temp = `select 1 -- temp for ci test ${line("marker")}`
    const nullSql = "select id, null as reason from t"
    const yml = YAML.stringify({ models: [{ name: H("model"), columns: [{ name: "reason", data_tests: ["not_null"] }] }] })
    const cfgSql = `{{ config(materialized='incremental', incremental_strategy='merge', partition_by=['${H("part")}'], unique_key=['${H("key")}']) }}\nselect 1 from t\n{% if is_incremental() %} where ts > 1 {% endif %}`
    const direct = [
      ...packagesFindings(file("packages.yml", pkgs), pkgs),
      ...dbtProjectFindings(file("dbt_project.yml", projectNew), projectOld, projectNew),
      ...jinjaFindings(file("macros/fmt.sql", newMacro), oldMacro, newMacro),
      ...jinjaFindings(file("models/v.sql", newVar), oldVar, newVar),
      ...jinjaFindings(file("macros/sig.sql", unbalanced, "added"), undefined, unbalanced),
      ...jinjaFindings(file("models/t.sql", temp), "select 1", temp),
      ...missingRefFindings(file("models/r.sql", `select * from {{ ref('${line("missing")}') }}`), new Set(["orders"])),
      ...testsOnNullColumns(file("models/_m.yml", yml), yml, new Map([[H("model").toLowerCase(), nullSql]])),
      ...modelConfigFindings(file("models/c.sql", cfgSql), cfgSql, "snowflake"),
    ]
    const rules = (fs: { evidence?: { result?: unknown } }[]) => fs.map((f) => (f.evidence?.result as { rule?: string })?.rule).filter(Boolean)
    // Each of this PR's rules fired on its hostile input (other catalog rules may fire too).
    expect([...new Set([...rules(env.findings), ...rules(direct)])]).toEqual(
      expect.arrayContaining([
        "unique-key-test-mismatch",
        "package-git-branch",
        "project-version-lowered",
        "grants-duplicate",
        "macro-param-shifted",
        "var-renamed-no-fallback",
        "jinja-unbalanced",
        "temporary-code-marker",
        "ref-target-missing",
        "test-on-null-column",
        "partition-not-in-merge-key",
        "incremental-filter-not-partition",
      ]),
    )
    expect(env.findings.some((f) => /LEFT JOIN key/.test(f.title))).toBe(true)
    const all = buildEnvelope({ findings: [...env.findings, ...direct], tier: "full", mode: "comment" })
    for (const md of [renderSummary(all, { maxChars: 100_000 }), renderSummary(all)]) {
      expect(md).toContain("@acme/team")
      const prose = md.replace(/(`+)[\s\S]*?\1/g, "")
      expect(prose).not.toContain("@acme")
      expect(prose).not.toContain("@jdoe")
      expect(prose).not.toContain("pwn")
      expect(prose).not.toContain("<!--z")
      expect(prose).not.toContain("](http://x)")
      expect(md).not.toMatch(/^#+\s*pwn/m)
    }
    // The join's trailing comment is not quoted at all.
    expect(JSON.stringify(env.findings)).not.toContain("@jdoe")
  })
})

describe("no error text from this PR's checks reaches the comment, the envelope or telemetry", () => {
  const marker = () => ["leak", "marker", Math.random().toString(36).slice(2, 10)].join("-")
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
  const sql = "select 1 as id"
  const run = (o: { files: ChangedFile[]; runner?: Partial<ReviewRunner>; content?: (f: string, side: "old" | "new") => Promise<string | undefined>; extra?: Record<string, unknown> }) =>
    runReview({
      changedFiles: o.files,
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["sql_quality", "dbt_patterns"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: { ...stubRunner, ...o.runner } as ReviewRunner,
      getContent: o.content ?? (async () => sql),
      ...o.extra,
    })
  const model: ChangedFile = { path: "models/m.sql", status: "modified", diff: "+select 1 as id" }
  // `logged`: the error text is in the job log (an engine error). `line`: the job-log line the
  // failure writes (an unreadable side logs its category and file, not the read error).
  // `approvable`: a listed abstention, which does not hold back approval by itself.
  const kinds: Record<string, { logged: boolean; line?: RegExp; approvable?: boolean; run: (m: string) => Promise<any> }> = {
    "a feature the engine does not implement": {
      logged: true,
      run: (m) => run({ files: [model], runner: { check: async () => ({ issues: [{ rule: "validate", severity: "error", message: `This feature is not implemented: ${m}` }], ran: true }) } as any }),
    },
    "SQL that does not parse": {
      logged: false,
      run: (m) => run({ files: [model], runner: { check: async () => ({ issues: [{ rule: "validate", severity: "error", message: `Syntax error: sql parser error: ${m}` }], ran: true }) } as any }),
    },
    "a macro base read that throws": {
      logged: false,
      line: /altimate review: file_unreadable file=macros\/x\.sql side=base\b/,
      run: (m) =>
        run({
          files: [{ path: "macros/x.sql", status: "modified", diff: "+{% macro x() %}1{% endmacro %}" }],
          content: async (_f, side) => {
            if (side === "old") throw new Error(`read exploded ${m}`)
            return "{% macro x() %}1{% endmacro %}"
          },
        }),
    },
    "a packages.yml read that throws": {
      logged: false,
      line: /altimate review: file_unreadable file=packages\.yml side=head\b/,
      run: (m) =>
        run({
          files: [{ path: "packages.yml", status: "modified", diff: "+  - package: a/b" }],
          content: async () => {
            throw new Error(`read exploded ${m}`)
          },
        }),
    },
    "resource names that cannot be listed": {
      logged: false,
      run: (m) =>
        run({
          files: [{ path: "models/m.sql", status: "added", diff: "+select * from {{ ref('x') }}" }],
          content: async () => "select * from {{ ref('x') }}",
          extra: { resourceNames: async () => Promise.reject(new Error(`listing exploded ${m}`)) },
        }),
    },
    "an unparseable packages.yml": {
      logged: false,
      approvable: true,
      run: (m) =>
        run({
          files: [{ path: "packages.yml", status: "modified", diff: `+  - git: [${m}` }],
          content: async () => `packages:\n  - git: [${m}\n`,
        }),
    },
  }
  for (const [kind, { logged, line, approvable, run }] of Object.entries(kinds))
    test(kind, async () => {
      const m = marker()
      const { env, log, events } = await captured(() => run(m))
      expect(JSON.stringify(env)).not.toContain(m)
      expect(renderSummary(env)).not.toContain(m)
      expect(renderSummary(env, { maxChars: Infinity })).not.toContain(m)
      expect(events).not.toContain(m)
      if (!approvable) expect(env.verdict).not.toBe("APPROVE")
      if (logged) {
        expect(log).toContain(m)
        expect(log).toMatch(/altimate review: engine_error\b/)
      }
      if (line) expect(log).toMatch(line)
    })
})

describe("GROUP BY a position over a SELECT list that Jinja builds, in macro SQL", () => {
  const macro = (body: string, path = "macros/tables/hub.sql") =>
    detectMacroPatterns({ path, status: "modified", diff: plus(body) }, body, DEFAULT_RUBRIC, new Set())
  const ordinal = <T extends { rule?: string }>(fs: T[]) => fs.filter((f) => f.rule === "rule-catalog:macro-group-by-ordinal")
  const looped = "{% macro counts(dims) %}\nselect\n  {% for d in dims %}{{ d }}, {% endfor %}\n  count(*) as n\nfrom t\ngroup by 1\n{% endmacro %}"
  test("a loop-built SELECT list before the position: fires on the added GROUP BY line", () => {
    const hits = ordinal(macro(looped))
    expect(hits).toHaveLength(1)
    expect((hits[0].evidence?.result as { line?: string }).line).toBe("group by 1")
  })
  test("an expression that renders a column list, or a conditional column, before the position fires", () => {
    expect(ordinal(macro("{% macro m(cols) %}\nselect {{ cols | join(', ') }}, count(*) as n\nfrom t\ngroup by 1\n{% endmacro %}"))).toHaveLength(1)
    expect(ordinal(macro("{% macro m(x) %}\nselect a,\n{% if x %} b, {% endif %}\n c, count(*) as n\nfrom t\ngroup by 2\n{% endmacro %}"))).toHaveLength(1)
  })
  test("a fixed SELECT list is silent (the corpus macro and the stored adversarial shapes)", () => {
    const rowCounts =
      "{% macro row_counts_by_day(relation, date_column) %}\nselect\n    cast({{ date_column }} as date) as day,\n    count(*) as row_count\nfrom {{ relation }}\ngroup by 1\n{% endmacro %}"
    const c10 = "select\n  region,\n  count(distinct\n    ssn\n  ) as people,\n  count(*) as n\nfrom {{ ref('stg_customers') }}\ngroup by 1"
    const c19 = "select\n  region,\n  count(customers) as n,\n  count(distinct\n    ssn\n  ) as people\nfrom {{ ref('customers') }}\ngroup by 1"
    const hub = "{% macro hub(src_loaded_at) %}\nSELECT max(t.{{ src_loaded_at }}) AS {{ src_loaded_at }},\n'x' AS src_label\nFROM {{ this }} t\nGROUP BY 2\n{% endmacro %}"
    for (const body of [rowCounts, c10, c19, hub]) expect(ordinal(macro(body))).toHaveLength(0)
  })
  test("a conditional column after the position does not move it", () => {
    expect(ordinal(macro("{% macro m(x) %}\nselect a, count(*) as n\n{% if x %}, max(b) as b{% endif %}\nfrom t\ngroup by 1\n{% endmacro %}"))).toHaveLength(0)
  })
  test("`group by 1\\n , 2` is read as two positions", () => {
    const fixed = "{% macro m() %}\nselect a, b, count(*) as n\nfrom t\ngroup by 1\n  , 2\n{% endmacro %}"
    expect(ordinal(macro(fixed))).toHaveLength(0)
    // The second position follows a loop-built column, so it depends on the caller.
    const second = "{% macro m(dims) %}\nselect a, {% for d in dims %}{{ d }}, {% endfor %} count(*) as n\nfrom t\ngroup by 1\n  , 2\n{% endmacro %}"
    expect(ordinal(macro(second))).toHaveLength(1)
  })
  test("two positions on one line stay with group-by-positional; a model's GROUP BY 1 is not this rule", () => {
    expect(ordinal(macro(looped.replace("group by 1", "group by 1, 2")))).toHaveLength(0)
    const sql = "select {% for d in dims %}{{ d }}, {% endfor %} count(*) from t\ngroup by 1"
    const model = evaluateCatalog({ path: "models/m.sql", status: "modified" }, sql, sql.split("\n"), [], DEFAULT_RUBRIC)
    expect(ordinal(model)).toHaveLength(0)
  })
  test("an unchanged GROUP BY line is not this change", () => {
    const f: ChangedFile = { path: "macros/m.sql", status: "modified", diff: "@@ -2 +2 @@\n-select\n+select\n" }
    expect(ordinal(detectMacroPatterns(f, looped, DEFAULT_RUBRIC, new Set()))).toHaveLength(0)
  })
})

describe("macro signatures: nested calls and quoted defaults stay inside one parameter", () => {
  const macroFindings = (old: string, head: string) =>
    jinjaFindings({ path: "macros/m.sql", status: "modified", diff: "@@ -1 +1 @@\n-" + old.split("\n")[0] + "\n+" + head.split("\n")[0] + "\n" }, old, head).filter(
      (f) => f.rule === "dbt-project-rules:macro-param-shifted" || f.rule === "dbt-project-rules:macro-param-no-default",
    )
  test("a default holding a call with its own parentheses does not shift the later parameters", () => {
    const old = "{% macro f(x=dateadd(day, -1, d), y) %}\nselect 1\n{% endmacro %}"
    const head = "{% macro f(x=dateadd(day, d), y) %}\nselect 1\n{% endmacro %}"
    expect(macroFindings(old, head)).toEqual([])
  })
  test("a comma or parenthesis inside a quoted default is not a new parameter", () => {
    for (const [a, b] of [
      ["cols='a'", "cols='a,b'"],
      ["sep=','", "sep=', '"],
      ["close=')'", "close='))'"],
    ]) {
      const old = `{% macro m(${a}) %}\nselect 1\n{% endmacro %}`
      const head = `{% macro m(${b}) %}\nselect 1\n{% endmacro %}`
      expect({ a, b, found: macroFindings(old, head) }).toEqual({ a, b, found: [] })
    }
  })
})

describe("parameter added to an existing macro without a default", () => {
  const noDefault = (diff: string, old: string, head: string, path = "macros/tests/anomalies.sql") =>
    jinjaFindings({ path, status: "modified", diff }, old, head).filter((f) => f.rule === "dbt-project-rules:macro-param-no-default")
  const old = "{% test anomalies(\n    model,\n    days_back,\n    sensitivity=3\n) %}\nselect 1\n{% endtest %}"
  const head = (p: string) => `{% test anomalies(\n    model,\n    days_back,\n    sensitivity=3,\n    ${p}\n) %}\nselect 1\n{% endtest %}`
  const diff = (p: string) => `@@ -2,3 +2,4 @@\n     model,\n     days_back,\n-    sensitivity=3\n+    sensitivity=3,\n+    ${p}\n`
  test("fires on the added parameter line of a test block", () => {
    const fs = noDefault(diff("floor_value"), old, head("floor_value"))
    expect(fs).toHaveLength(1)
    expect(fs[0].startLine).toBe(5)
    expect((fs[0].evidence!.result as { line?: string }).line).toBe("    floor_value")
  })
  test("twin: the same parameter with `=none` is silent", () => {
    expect(noDefault(diff("floor_value=none"), old, head("floor_value=none"))).toHaveLength(0)
  })
  test("a new macro, or a parameter that already existed, is not a new required parameter", () => {
    expect(jinjaFindings({ path: "macros/m.sql", status: "added", diff: plus(head("floor_value")) }, undefined, head("floor_value")).filter((f) => f.rule === "dbt-project-rules:macro-param-no-default")).toHaveLength(0)
    const reformatted = "@@ -1 +1 @@\n-{% macro m(a, b) %}\n+{% macro m(a, b) -%}\n"
    expect(noDefault(reformatted, "{% macro m(a, b) %}{% endmacro %}", "{% macro m(a, b) -%}{% endmacro %}", "macros/m.sql")).toHaveLength(0)
  })
  test("an adapter variant gets every argument from its dispatcher: silent", () => {
    const o = "{% macro snowflake__sat(a, b) %}{% endmacro %}"
    const h = "{% macro snowflake__sat(a, b, skip_hwm) %}{% endmacro %}"
    expect(noDefault(`@@ -1 +1 @@\n-${o}\n+${h}\n`, o, h, "macros/sat.sql")).toHaveLength(0)
    const g = "{% macro sat(a, b, skip_hwm) %}{% endmacro %}"
    expect(noDefault(`@@ -1 +1 @@\n-${o.replace("snowflake__", "")}\n+${g}\n`, o.replace("snowflake__", ""), g, "macros/sat.sql")).toHaveLength(1)
  })
  test("a variant for an adapter outside the review's list (teradata) is a variant too; a `legacy__` macro is not", () => {
    const dispatcher = "{% macro cents(column_name, scale=2, round_to=none) %}{{ return(adapter.dispatch('cents')(column_name, scale, round_to)) }}{% endmacro %}\n"
    for (const [name, n] of [["teradata__cents", 0], ["acme__cents", 0], ["legacy__other", 1]] as const) {
      const o = `${dispatcher}{% macro ${name}(column_name, scale) %}{% endmacro %}`
      const h = `${dispatcher}{% macro ${name}(column_name, scale, round_to) %}{% endmacro %}`
      expect(noDefault(`@@ -2 +2 @@\n-{% macro ${name}(column_name, scale) %}{% endmacro %}\n+{% macro ${name}(column_name, scale, round_to) %}{% endmacro %}\n`, o, h, "macros/cents.sql")).toHaveLength(n)
    }
  })
  test("a renamed parameter is not a new parameter every earlier call omits", () => {
    const o = "{% macro m(relation, col) %}{% endmacro %}"
    const h = "{% macro m(model, col) %}{% endmacro %}"
    expect(noDefault(`@@ -1 +1 @@\n-${o}\n+${h}\n`, o, h, "macros/m.sql")).toHaveLength(0)
  })
  test("a parameter inserted mid-signature is one finding: the positional shift", () => {
    const o = "{% macro m(a, b) %}{% endmacro %}"
    const h = "{% macro m(a, c, b) %}{% endmacro %}"
    const fs = jinjaFindings({ path: "macros/m.sql", status: "modified", diff: `@@ -1 +1 @@\n-${o}\n+${h}\n` }, o, h)
    expect(fs.map((f) => f.rule)).toEqual(["dbt-project-rules:macro-param-shifted"])
  })
  test("defaults holding calls and lists do not split the parameter list", () => {
    const o = "{% macro m(a, cols=['x', 'y'], ts=dbt.current_timestamp()) %}{% endmacro %}"
    const h = "{% macro m(a, cols=['x', 'y'], ts=dbt.current_timestamp(), b) %}{% endmacro %}"
    const fs = noDefault(`@@ -1 +1 @@\n-${o}\n+${h}\n`, o, h, "macros/m.sql")
    expect(fs.map((f) => f.title)).toEqual(["m: new parameter `b` of `m` has no default"])
  })
})

describe("adapter.dispatch variants when the repository cannot be searched", () => {
  test("a failed search lists the macro as not checked, never silence", async () => {
    const macro = "{% macro cents(col) %}{{ return(adapter.dispatch('cents')(col=col, scale=2)) }}{% endmacro %}\n"
    const run = (grepFiles: (p: string, f: string[]) => Promise<{ path: string; line: number; text: string }[]>) =>
      runReview({
        changedFiles: [{ path: "macros/cents.sql", status: "added", diff: plus(macro) }],
        config: { ...DEFAULT_REVIEW_CONFIG, dialect: "snowflake", reviewers: ["dbt_patterns"] },
        rubric: DEFAULT_RUBRIC,
        mode: "comment",
        runner: stubRunner as unknown as ReviewRunner,
        getContent: async (_f, side) => (side === "new" ? macro : undefined),
        projectFiles: async () => ["macros/cents.sql", "macros/snowflake__cents.sql"],
        grepFiles,
      } as Parameters<typeof runReview>[0])
    const failed = await run(async () => {
      throw new Error("git grep timed out")
    })
    expect(failed.scope?.unverified?.filter((u) => /adapter\.dispatch/.test(u.reason)).map((u) => u.path)).toEqual(["macros/cents.sql"])
    const ok = await run(async () => [])
    expect(ok.scope?.unverified?.some((u) => /adapter\.dispatch/.test(u.reason)) ?? false).toBe(false)
  })

  test("a variant the search found but that cannot be read is listed, never read as empty", async () => {
    const macro = "{% macro cents(col) %}{{ return(adapter.dispatch('cents')(col=col, scale=2)) }}{% endmacro %}\n"
    const env = await runReview({
      changedFiles: [{ path: "macros/cents.sql", status: "added", diff: plus(macro) }],
      config: { ...DEFAULT_REVIEW_CONFIG, dialect: "snowflake", reviewers: ["dbt_patterns"] },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: stubRunner as unknown as ReviewRunner,
      getContent: async (f: string, side: string) => (f === "macros/cents.sql" && side === "new" ? macro : undefined),
      projectFiles: async () => ["macros/cents.sql", "macros/snowflake__cents.sql"],
      grepFiles: async () => [{ path: "macros/snowflake__cents.sql", line: 1, text: "{% macro snowflake__cents(" }],
    } as Parameters<typeof runReview>[0])
    expect(env.scope?.unverified?.filter((u) => /variant of this macro/.test(u.reason)).map((u) => u.path)).toEqual(["macros/cents.sql"])
  })
})

describe("adapter.dispatch keyword a variant does not take", () => {
  const head = (variantParams: string, body = "select 1", prefix = "snowflake") =>
    [
      "{%- macro ghost(col, dtype, size=none, scale=none) -%}",
      "{{ return(adapter.dispatch('ghost', 'pkg')(col=col,",
      "                                            dtype=dtype,",
      "                                            size=size,",
      "                                            scale=scale)) }}",
      "{%- endmacro -%}",
      "",
      "{%- macro default__ghost(col, dtype, size, scale=none) -%}select 1{%- endmacro -%}",
      `{%- macro ${prefix}__ghost(${variantParams}) -%}${body}{%- endmacro -%}`,
    ].join("\n")
  const diff = "@@ -3,2 +3,3 @@\n                                             dtype=dtype,\n                                             size=size,\n+                                            scale=scale)) }}\n"
  const run = (sql: string) => {
    const f: ChangedFile = { path: "macros/ghost.sql", status: "modified", diff }
    return dispatchKwargFindings(f, sql, (name) => dispatchVariants(sql, name))
  }
  test("a variant without the new keyword: fires on the added keyword line", () => {
    const fs = run(head("col, dtype, size"))
    expect(fs).toHaveLength(1)
    expect(fs[0].rule).toBe("dbt-project-rules:dispatch-kwarg-not-in-variant")
    expect(fs[0].startLine).toBe(5)
    expect(fs[0].body).toContain("`snowflake__ghost`")
    expect(fs[0].body).not.toContain("`default__ghost`")
  })
  test("twin: every variant takes the keyword", () => {
    expect(run(head("col, dtype, size, scale=none"))).toHaveLength(0)
  })
  test("a macro whose prefix is not an adapter is never dispatched to", () => {
    expect(run(head("col, dtype, size", "select 1", "legacy"))).toHaveLength(0)
    expect(dispatchVariants(head("col", "select 1", "legacy"), "ghost").map((v) => v.macro)).toEqual(["default__ghost"])
  })
  test("a variant that reads `kwargs` accepts any keyword", () => {
    expect(run(head("col, dtype, size", "{{ kwargs.get('scale') }}"))).toHaveLength(0)
  })
  test("`varargs` or a `kwargs` mention in a comment or string does not accept keywords", () => {
    expect(run(head("col, dtype, size", "{{ varargs }}"))).toHaveLength(1)
    expect(run(head("col, dtype, size", "{# no kwargs here #}"))).toHaveLength(1)
    expect(run(head("col, dtype, size", "{{ log('kwargs ignored') }}"))).toHaveLength(1)
  })
  test("a `{% test %}` block named like a variant is skipped, not a crash", () => {
    const sql = head("col, dtype, size, scale=none") + "\n{% test bigquery__ghost(model) %}select 1{% endtest %}"
    expect(dispatchVariants(sql, "ghost").map((v) => v.macro)).toEqual(["default__ghost", "snowflake__ghost"])
  })
  test("keywords on unchanged lines are not this change", () => {
    const f: ChangedFile = { path: "macros/ghost.sql", status: "modified", diff: "@@ -9 +9 @@\n-x\n+y\n" }
    const sql = head("col, dtype, size")
    expect(dispatchKwargFindings(f, sql, (name) => dispatchVariants(sql, name))).toHaveLength(0)
  })
})

describe("singular test lookback window shortened", () => {
  const edit = (before: string, after: string, content?: (line: string) => string) =>
    testWindowFindings(
      { path: "tests/recent_rows.sql", status: "modified", diff: `@@ -5,3 +5,3 @@\n from t\n-${before}\n+${after}\n group by 1\n` },
      content?.(after),
    )
  test("1 day to 30 minutes: fires on the added line", () => {
    const fs = edit(
      "where event_at >= timestamp_sub(current_timestamp(), interval 1 day)",
      "where event_at >= timestamp_sub(current_timestamp(), interval 30 minute)",
    )
    expect(fs).toHaveLength(1)
    expect(fs[0].startLine).toBe(6)
    expect(fs[0].body).toContain("from 1 day to 30 minutes")
  })
  test("dbt.dateadd with a negative day count", () => {
    expect(edit("where d >= {{ dbt.dateadd('day', -7, 'current_date') }}", "where d >= {{ dbt.dateadd('day', -3, 'current_date') }}")).toHaveLength(1)
  })
  test("twin: the same window written another way, or a longer window, is silent", () => {
    expect(edit("where d >= current_date - interval 1 day", "where d >= current_date - interval 24 hour")).toHaveLength(0)
    expect(edit("where d >= current_date - interval 1 day", "where d >= current_date - interval 2 day")).toHaveLength(0)
  })
  test("a shorter window that makes the test stricter is silent (future bound, or column below the clock)", () => {
    expect(edit("where ts > current_timestamp + interval '2 day'", "where ts > current_timestamp + interval '1 day'")).toHaveLength(0)
    expect(edit("where ts < {{ dbt.dateadd('day', -30, 'current_date') }}", "where ts < {{ dbt.dateadd('day', -7, 'current_date') }}")).toHaveLength(0)
  })
  test("clock on the left of `<=` is still a lookback", () => {
    expect(edit("where current_date - interval 7 day <= d", "where current_date - interval 3 day <= d")).toHaveLength(1)
  })
  test("a rewritten filter (window replaced by a var) is not a literal shrink", () => {
    expect(edit("where d >= timestamp_sub(ts, interval 1 hour)", "where d >= timestamp('{{ var(\"batch_start\") }}')")).toHaveLength(0)
  })
  test("a window in a SELECT-list CASE, with the WHERE unchanged, is not the tested row set", () => {
    const before = "  case when ts >= current_date - interval '7 day' then 1 end as recent,"
    const after = "  case when ts >= current_date - interval '3 day' then 1 end as recent,"
    // The head file places the line in the SELECT list; the WHERE below it is unchanged.
    const content = (line: string) => `select\n  id,\n  ts,\n  name,\n${line}\n  1 as one\nfrom t\nwhere id is null\n`
    expect(edit(before, after, content)).toHaveLength(0)
    // Without the head file, the line itself shows the CASE.
    expect(edit(before, after)).toHaveLength(0)
    // The same window in the WHERE clause of the head file fires.
    const where = (line: string) => `select *\nfrom t\nwhere id is null\n  and\n${line.replace(/^\s*case when /, "  ").replace(/ then 1 end as recent,$/, "")}\n`
    expect(
      edit("  ts >= current_date - interval '7 day'", "  ts >= current_date - interval '3 day'", (l) => where(`case when ${l.trim()} then 1 end as recent,`)),
    ).toHaveLength(1)
  })
})

/** A head-side repository for `projectFiles` / `grepFiles`: fixed-string search, ≤50 hits. */
function fakeRepo(tree: Record<string, string>, opts: { listing?: boolean; grep?: (pattern: string) => void } = {}) {
  return {
    projectFiles: opts.listing === false ? undefined : async () => Object.keys(tree),
    grepFiles: async (pattern: string, files: string[]) => {
      opts.grep?.(pattern)
      const hits: { path: string; line: number; text: string }[] = []
      for (const p of files)
        for (const [i, text] of (tree[p] ?? "").split("\n").entries()) if (text.includes(pattern)) hits.push({ path: p, line: i + 1, text })
      return hits.slice(0, 50)
    },
  }
}

/** A whole review over files given as head/base contents (diff = every head line added). */
async function prReview(
  files: { path: string; status?: ChangedFile["status"]; head?: string; base?: string; diff?: string }[],
  extra: Partial<Parameters<typeof runReview>[0]> & { tree?: Record<string, string> } = {},
) {
  const runner: ReviewRunner = {
    async impact() {
      return { hasManifest: true, severity: "SAFE", directCount: 0, transitiveCount: 0, testCount: 0 }
    },
    async grade() {
      return { grade: "A" }
    },
    async check() {
      return { issues: [], ran: true }
    },
    async equivalence() {
      return { decided: true, equivalent: true, differences: [], confidence: "high" } as any
    },
    async detectPii() {
      return { columns: [] }
    },
  }
  const byPath = new Map(files.map((f) => [f.path, f]))
  const { tree = {}, ...rest } = extra
  return runReview({
    changedFiles: files.map((f) => ({ path: f.path, status: f.status ?? "modified", diff: f.diff ?? plus(f.head ?? "") })),
    config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"] },
    rubric: DEFAULT_RUBRIC,
    mode: "comment",
    runner,
    forceTier: "full",
    getContent: async (p, side) => (side === "old" ? byPath.get(p)?.base : (byPath.get(p)?.head ?? tree[p])),
    ...rest,
  })
}
const ruleIds = (fs: { rule?: string }[]) => fs.map((f) => f.rule)
const notReviewed = (env: { scope?: { notReviewed?: { path: string }[] } }) => (env.scope?.notReviewed ?? []).map((n) => n.path)

describe("YAML that stops parsing", () => {
  const base = "models:\n  - name: stg_orders\n    description: Orders\n    config:\n      materialized: view\n"
  const good = base + "  - name: stg_refunds\n    description: Refunds\n"
  const bad = base + "  - name: stg_refunds\n    description: Refunds\n    description: Refund rows\n"
  const f = (status: ChangedFile["status"] = "modified"): ChangedFile => ({
    path: "models/staging/_staging.yml",
    status,
    diff: "@@ -5,0 +6,3 @@\n+  - name: stg_refunds\n+    description: Refunds\n+    description: Refund rows\n",
  })
  const check = (file: ChangedFile, head: string, baseText: string | undefined, abstain?: (r: string) => void) =>
    yamlParseFindings(file, head, async () => baseText, abstain)
  test("a key defined twice: fires at the parser's position, with no file text", async () => {
    const fs = await check(f(), bad, base)
    expect(fs).toHaveLength(1)
    expect(fs[0].rule).toBe("dbt-project-rules:yaml-parse-error")
    expect(fs[0].title).toContain("YAML key defined twice")
    expect(fs[0].startLine).toBe(8)
    expect(fs[0].body).toContain("(line 8, column 5)")
    expect(fs[0].evidence!.result).toEqual({ rule: "yaml-parse-error" })
    expect(fs[0].body).not.toContain("Refund rows")
  })
  test("twin: the same key at the right indentation is silent", async () => {
    expect(await check(f(), good, base)).toHaveLength(0)
  })
  test("a file that already failed at base, or whose base could not be read, is not this change", async () => {
    expect(await check(f(), bad, bad)).toHaveLength(0)
    expect(await check(f(), bad, undefined)).toHaveLength(0)
  })
  test("a base that could not be read is listed as undecided, never silent; a base that failed too stays silent", async () => {
    const reasons: string[] = []
    expect(await check(f(), bad, undefined, (r) => reasons.push(r))).toHaveLength(0)
    expect(reasons).toEqual([expect.stringContaining("its base could not be read")])
    const none: string[] = []
    await check(f(), bad, bad, (r) => none.push(r))
    expect(none).toEqual([])
  })
  test("the base is read only when the head fails", async () => {
    let reads = 0
    const readBase = async () => {
      reads++
      return base
    }
    await yamlParseFindings(f(), good, readBase)
    expect(reads).toBe(0)
    await yamlParseFindings(f(), bad, readBase)
    expect(reads).toBe(1)
  })
  test("several `<<:` merge keys in one mapping are not a duplicate key (YAML 1.1 merge, as dbt reads it)", async () => {
    const merged = "x: &a {materialized: view}\ny: &b {tags: [t]}\nmodels:\n  - name: m\n    config:\n      <<: *a\n      <<: *b\n"
    expect(await check(f("added"), merged, undefined)).toHaveLength(0)
  })
  test("a secret on the offending line is never quoted", async () => {
    const token = ["ghp", "Z".repeat(30)].join("_")
    const leaky = `vars:\n  api_key: ${token}\n  api_key: ${token}\n`
    const project: ChangedFile = { path: "dbt_project.yml", status: "modified", diff: plus(`  api_key: ${token}`) }
    const fs = await check(project, leaky, "vars:\n  api_key: x\n")
    expect(fs).toHaveLength(1)
    expect(JSON.stringify(fs)).not.toContain(token)
    const env = buildEnvelope({ findings: fs, tier: "full", mode: "comment" })
    expect(renderSummary(env, { maxChars: 100_000 })).not.toContain(token)
  })
  test("only dbt project YAML is checked: never CI workflows, compose files or profiles.yml", () => {
    const yml = (path: string, kind = "other") => isDbtProjectYaml({ path, kind })
    expect(yml("models/staging/_staging.yml", "schema_yml")).toBe(true)
    expect(yml("dbt_project.yml", "project_config")).toBe(true)
    expect(yml("packages.yml", "project_config")).toBe(true)
    expect(yml("selectors.yml")).toBe(true)
    expect(yml("macros/schema.yml", "macro")).toBe(true)
    expect(yml("profiles.yml", "project_config")).toBe(false)
    expect(yml(".github/workflows/ci.yml")).toBe(false)
    expect(yml(".github/workflows/schema.yml", "schema_yml")).toBe(false)
    expect(yml("docker-compose.yml")).toBe(false)
    expect(yml(".quickstart/quickstart.yml")).toBe(false)
    expect(yml("package-lock.yml")).toBe(false)
    // With a layout, the root files count only at the project root.
    const layout = { root: "transform", dirs: { model: ["models"], snapshot: [], seed: [], macro: [], test: [], analysis: [] } }
    expect(isDbtProjectYaml({ path: "transform/dbt_project.yml", kind: "project_config" }, layout)).toBe(true)
    expect(isDbtProjectYaml({ path: "infra/selectors.yml", kind: "other" }, layout)).toBe(false)
  })
  test("end to end: a broken CI workflow or profiles.yml is not reported; an other file stays not reviewed", async () => {
    const env = await prReview([
      { path: ".github/workflows/ci.yml", head: "on: [push\njobs: x\n", base: "on: push\n" },
      { path: "profiles.yml", head: "a: 1\na: 2\n", base: "a: 1\n" },
      { path: "selectors.yml", head: "selectors: []\n", base: "selectors: []\n" },
    ])
    expect(ruleIds(env.findings)).not.toContain("dbt-project-rules:yaml-parse-error")
    // A syntax parse alone does not make a file reviewed.
    expect(notReviewed(env)).toEqual(expect.arrayContaining([".github/workflows/ci.yml", "selectors.yml"]))
  })
  test("an unterminated quote fails past the edit: anchors on the added line", async () => {
    const b = "models:\n  - name: orders\n    columns:\n      - name: total\n        description: Total in USD.\n      - name: ordered_at\n"
    const h = b.replace("description: Total in USD.", 'description: "Total in USD.')
    const file: ChangedFile = { path: "models/orders.yml", status: "modified", diff: '@@ -5 +5 @@\n-        description: Total in USD.\n+        description: "Total in USD.\n' }
    const fs = await check(file, h, b)
    expect(fs).toHaveLength(1)
    // The parser stops past the edit; the finding sits on the added line.
    expect((yamlError(h) as { line?: number }).line).toBeGreaterThan(5)
    expect(fs[0].startLine).toBe(5)
  })
  test("a deletion-only break anchors on the error line the hunk shows", async () => {
    const b = "models:\n  - name: a\n    columns:\n      - name: id\n"
    const h = "models:\n  - name: a\n      - name: id\n"
    const file: ChangedFile = { path: "models/a.yml", status: "modified", diff: "@@ -1,4 +1,3 @@\n models:\n   - name: a\n-    columns:\n       - name: id\n" }
    const fs = await check(file, h, b)
    expect(fs).toHaveLength(1)
    // The parser's error line is a context line of the hunk (no line is added).
    expect((yamlError(h) as { line?: number }).line).toBeGreaterThan(0)
    expect(fs[0].startLine).toBe((yamlError(h) as { line?: number }).line!)
  })
  test("an error before every added line and outside the hunks stays on the file, not an unrelated added line", async () => {
    const b = "models:\n  - name: a\n    columns:\n      - name: id\n"
    const h = "models:\n  - name: a\n      - name: id\n"
    const file: ChangedFile = { path: "models/a.yml", status: "modified", diff: "@@ -9,0 +9,1 @@\n+# trailing\n" }
    const fs = await check(file, h, b)
    expect(fs).toHaveLength(1)
    expect(fs[0].startLine ?? null).toBeNull()
  })
  test("a dbt property file that breaks is reported end to end", async () => {
    const env = await prReview([{ path: "models/staging/_staging.yml", head: bad, base, diff: f().diff }])
    expect(ruleIds(env.findings)).toContain("dbt-project-rules:yaml-parse-error")
  })
  test("a large flat mapping is skipped with a listed abstention, within a time bound", async () => {
    const big = Array.from({ length: 40_000 }, (_, i) => `key_${i}: value_${i}`).join("\n") + "\nkey_1: again\n"
    const reasons: string[] = []
    const t = performance.now()
    const fs = await check({ path: "models/_big.yml", status: "added", diff: "+key_1: again" }, big, undefined, (r) => reasons.push(r))
    expect(performance.now() - t).toBeLessThan(500)
    expect(fs).toHaveLength(0)
    expect(reasons).toHaveLength(1)
    expect(yamlError(big)).toEqual({ tooLarge: true })
    // Under the byte cap but over the key cap.
    const wide = Array.from({ length: YAML_CHECK_MAX_KEYS + 1 }, (_, i) => `k${i}: 1`).join("\n")
    expect(wide.length).toBeLessThan(YAML_CHECK_MAX_BYTES)
    expect(yamlError(wide)).toEqual({ tooLarge: true })
    // A long list of small mappings (an ordinary schema file) is still checked.
    const schema = "models:\n" + Array.from({ length: 6_000 }, (_, i) => `  - name: m${i}\n    description: d`).join("\n") + "\n"
    expect(yamlError(schema)).toBeUndefined()
  })
})

describe("new model missing from the quickstart public_models", () => {
  const qs = 'public_models: [\n  "crm__deals",\n  "crm__contacts",\n  "crm__companies"\n]\n'
  const model = "select 1 as id"
  test("a new crm__ model not listed: fires on the quickstart file, which counts as reviewed", async () => {
    const env = await prReview([
      { path: ".quickstart/quickstart.yml", head: qs + "# touched\n", base: qs },
      { path: "models/history/crm__daily_deal_history.sql", status: "added", head: model },
      { path: "models/intermediate/int_crm__deal_spine.sql", status: "added", head: model },
    ])
    const f = env.findings.find((x) => x.rule === "dbt-project-rules:quickstart-public-model-missing")!
    expect(f.file).toBe(".quickstart/quickstart.yml")
    expect(f.body).toContain("`crm__daily_deal_history`")
    expect(f.body).not.toContain("int_crm__deal_spine")
    expect(notReviewed(env)).not.toContain(".quickstart/quickstart.yml")
  })
  test("twin: the new model is listed", async () => {
    const listed = qs.replace('"crm__companies"', '"crm__companies",\n  "crm__daily_deal_history"')
    const env = await prReview([
      { path: ".quickstart/quickstart.yml", head: listed, base: qs },
      { path: "models/history/crm__daily_deal_history.sql", status: "added", head: model },
    ])
    expect(ruleIds(env.findings)).not.toContain("dbt-project-rules:quickstart-public-model-missing")
  })
  test("a quickstart file that could not be read stays not reviewed", async () => {
    const env = await prReview(
      [
        { path: ".quickstart/quickstart.yml", head: qs, base: qs },
        { path: "models/crm__new.sql", status: "added", head: model },
      ],
      { getContent: async (p) => (p.endsWith("quickstart.yml") ? undefined : model) },
    )
    expect(notReviewed(env)).toContain(".quickstart/quickstart.yml")
  })
  test("an unrelated duplicate key elsewhere in the quickstart file doesn't hide the list", () => {
    const dup = qs + "table_variables:\n  crm_enabled:\n    - a\n  crm_enabled:\n    - b\n"
    const m: ChangedFile = { path: "models/crm__new.sql", status: "added" }
    expect(quickstartModelFindings(m, ".quickstart/quickstart.yml", dup, ["crm__new"])).toHaveLength(1)
    expect(quickstartModelFindings(m, ".quickstart/quickstart.yml", dup, ["crm__deals"])).toHaveLength(0)
  })
  test("quickstart unchanged: the finding goes on the new model", () => {
    const m: ChangedFile = { path: "models/crm__new.sql", status: "added" }
    expect(quickstartModelFindings(m, ".quickstart/quickstart.yml", qs, ["crm__new"])[0].file).toBe("models/crm__new.sql")
    expect(quickstartModelFindings(m, ".quickstart/quickstart.yml", qs, ["other__new"])).toHaveLength(0)
  })
})

describe("doc() reference with no docs block", () => {
  const base = "models:\n  - name: stg_ads\n    columns:\n      - name: campaign_id\n        description: \"{{ doc('campaign_id') }}\"\n"
  const head = (name: string) => base + `      - name: ${name}\n        description: "{{ doc('${name}') }}"\n`
  const yml = (name: string): ChangedFile => ({
    path: "models/staging/stg_ads.yml",
    status: "modified",
    diff: `@@ -5,0 +6,2 @@\n+      - name: ${name}\n+        description: "{{ doc('${name}') }}"\n`,
  })
  const defined = new Set(["campaign_id", "user_id"])
  const lookup = async (n: string): Promise<DocLookup> => (defined.has(n) ? "project" : "missing")
  test("a new doc() name no docs block defines: fires on its added line", async () => {
    const fs = await docRefFindings(yml("audience_id"), base, head("audience_id"), lookup)
    expect(fs).toHaveLength(1)
    expect(fs[0].rule).toBe("dbt-project-rules:doc-block-missing")
    expect((fs[0].evidence!.result as { line?: string }).line).toBe(`        description: "{{ doc('audience_id') }}"`)
  })
  test("twin: a doc() name the project defines is silent", async () => {
    expect(await docRefFindings(yml("user_id"), base, head("user_id"), lookup)).toHaveLength(0)
  })
  test("no other doc() in the file resolves locally: silent", async () => {
    expect(await docRefFindings(yml("audience_id"), base, head("audience_id"), async () => "missing")).toHaveLength(0)
  })
  test("a name an installed package may define, when the packages cannot be searched, is listed, not reported", async () => {
    const reasons: string[] = []
    const fs = await docRefFindings(yml("email"), base, head("email"), async (n) => (n === "campaign_id" ? "project" : "unknown"), (r) => reasons.push(r))
    expect(fs).toHaveLength(0)
    expect(reasons).toHaveLength(1)
    expect(reasons[0]).toContain("`email`")
  })
  test("a docs search that failed is listed as not checked, never silence", async () => {
    // Every lookup unknown (the search threw or timed out): nothing reported, the reference listed.
    const reasons: string[] = []
    expect(await docRefFindings(yml("payment_idd"), base, head("payment_idd"), async () => "unknown", (r) => reasons.push(r))).toHaveLength(0)
    expect(reasons).toEqual(["the project's docs blocks could not be searched, so the `doc()` reference to `payment_idd` was not checked"])
    // The new name is missing but the other names could not be searched: listed too.
    const other: string[] = []
    const mixed = async (n: string): Promise<DocLookup> => (n === "campaign_id" ? "unknown" : "missing")
    expect(await docRefFindings(yml("payment_idd"), base, head("payment_idd"), mixed, (r) => other.push(r))).toHaveLength(0)
    expect(other).toHaveLength(1)
    // The only doc() and the project's own docs search failed: listed.
    const solo = 'models:\n  - name: orders\n    description: "{{ doc(\'orders_grain\') }}"\n'
    const added: ChangedFile = { path: "models/orders.yml", status: "added", diff: `@@ -0,0 +1,3 @@\n+${solo.trimEnd().split("\n").join("\n+")}\n` }
    const solos: string[] = []
    expect(await docRefFindings(added, undefined, solo, async () => "missing", (r) => solos.push(r), async () => undefined)).toHaveLength(0)
    expect(solos).toHaveLength(1)
  })
  describe("a file whose only doc() is the new one", () => {
    const solo = 'models:\n  - name: orders\n    description: "{{ doc(\'orders_grain\') }}"\n'
    const added: ChangedFile = { path: "models/orders.yml", status: "added", diff: `@@ -0,0 +1,3 @@\n+${solo.trimEnd().split("\n").join("\n+")}\n` }
    test("fires when the project keeps its own docs blocks", async () => {
      const fs = await docRefFindings(added, undefined, solo, async () => "missing", undefined, async () => true)
      expect(fs.map((x) => x.rule)).toEqual(["dbt-project-rules:doc-block-missing"])
      expect(fs[0].body).toContain("the project defines its own docs blocks")
    })
    test("silent when the project has no docs blocks of its own, or the name may be a package's", async () => {
      expect(await docRefFindings(added, undefined, solo, async () => "missing", undefined, async () => false)).toHaveLength(0)
      expect(await docRefFindings(added, undefined, solo, async () => "missing")).toHaveLength(0)
      // A package that could not be searched still abstains.
      const reasons: string[] = []
      expect(await docRefFindings(added, undefined, solo, async () => "unknown", (r) => reasons.push(r), async () => true)).toHaveLength(0)
      expect(reasons).toHaveLength(1)
    })
    test("other doc() names that don't resolve still keep it silent", async () => {
      const two = solo + '  - name: items\n    description: "{{ doc(\'items_grain\') }}"\n'
      const both: ChangedFile = { path: "models/orders.yml", status: "modified", diff: `@@ -3,0 +4,2 @@\n+  - name: items\n+    description: "{{ doc('items_grain') }}"\n` }
      expect(await docRefFindings(both, solo, two, async () => "missing", undefined, async () => true)).toHaveLength(0)
    })
  })
  test("end to end: the project's .md files are searched; declared packages that are not in the repository abstain", async () => {
    const searched: string[] = []
    const tree = { "models/docs.md": "{% docs campaign_id %}\nCampaign\n{% enddocs %}\n" }
    const env = await prReview([{ path: "models/staging/stg_ads.yml", head: head("audience_id"), base, diff: yml("audience_id").diff }], {
      tree,
      ...fakeRepo(tree, { grep: (p) => searched.push(p) }),
    })
    expect(ruleIds(env.findings)).toContain("dbt-project-rules:doc-block-missing")
    expect(searched).toContain("docs audience_id")
    // The project installs packages that are not in the repository: the name may come from one.
    const withPkgs = { ...tree, "packages.yml": "packages:\n  - package: fivetran/hubspot\n    version: 1.0.0\n" }
    const pkgEnv = await prReview([{ path: "models/staging/stg_ads.yml", head: head("email"), base, diff: yml("email").diff }], {
      tree: withPkgs,
      ...fakeRepo(withPkgs),
    })
    expect(ruleIds(pkgEnv.findings)).not.toContain("dbt-project-rules:doc-block-missing")
    expect((pkgEnv.scope?.unverified ?? []).filter((u) => u.kind === "abstained").map((u) => u.path)).toContain("models/staging/stg_ads.yml")
    expect(pkgEnv.verdict).not.toBe("REQUEST_CHANGES")
    // Packages committed under dbt_packages/ are searched: a block there resolves the name.
    const installed = { ...withPkgs, "dbt_packages/hubspot/models/docs.md": "{% docs email %}\nEmail\n{% enddocs %}\n" }
    const inPkg = await prReview([{ path: "models/staging/stg_ads.yml", head: head("email"), base, diff: yml("email").diff }], {
      tree: installed,
      ...fakeRepo(installed),
    })
    expect(ruleIds(inPkg.findings)).not.toContain("dbt-project-rules:doc-block-missing")
    expect((inPkg.scope?.unverified ?? []).filter((u) => u.kind === "abstained")).toEqual([])
  })
  describe("end to end: a file whose only doc() is the new one", () => {
    const solo = 'models:\n  - name: orders\n    description: "{{ doc(\'orders_grain\') }}"\n'
    const diff = `@@ -0,0 +1,3 @@\n+${solo.trimEnd().split("\n").join("\n+")}\n`
    const files = [{ path: "models/orders.yml", status: "added" as const, head: solo, diff }]
    // The project keeps docs blocks of its own, but not `orders_grain`.
    const own = { "models/docs.md": "{% docs other %}\nOther\n{% enddocs %}\n" }
    const pkgs = { "packages.yml": "packages:\n  - package: fivetran/hubspot\n    version: 1.0.0\n" }
    test("no package is declared: fires, and the body says why it is trusted", async () => {
      const env = await prReview(files, { tree: own, ...fakeRepo(own) })
      const f = env.findings.find((x) => x.rule === "dbt-project-rules:doc-block-missing")
      expect(f?.body).toContain("the project defines its own docs blocks")
      expect(f?.body).not.toContain("other `doc()` references")
    })
    test("the project keeps no docs blocks of its own: silent", async () => {
      const env = await prReview(files, { tree: {}, ...fakeRepo({}) })
      expect(ruleIds(env.findings)).not.toContain("dbt-project-rules:doc-block-missing")
    })
    test("packages declared but not in the repository: silent; a package that defines it: silent", async () => {
      const declared = { ...own, ...pkgs }
      const env = await prReview(files, { tree: declared, ...fakeRepo(declared) })
      expect(ruleIds(env.findings)).not.toContain("dbt-project-rules:doc-block-missing")
      const installed = { ...declared, "dbt_packages/hubspot/models/docs.md": "{% docs orders_grain %}\nGrain\n{% enddocs %}\n" }
      const inPkg = await prReview(files, { tree: installed, ...fakeRepo(installed) })
      expect(ruleIds(inPkg.findings)).not.toContain("dbt-project-rules:doc-block-missing")
    })
  })
})

describe("package-lock.yml added to a dbt package", () => {
  const lock = "packages:\n  - package: dbt-labs/dbt_utils\n    version: 1.3.0\nsha1_hash: abc\n"
  const run = (tree: Record<string, string>, listing = true) =>
    prReview([{ path: "package-lock.yml", status: "added", head: lock }], { tree, ...fakeRepo({ ...tree, "package-lock.yml": lock }, { listing }) })
  test("a package (integration_tests project present): fires with a fixed sentence, and the file counts as reviewed", async () => {
    for (const listing of [true, false]) {
      const env = await run({ "dbt_project.yml": "name: pkg\nprofile: dev\n", "integration_tests/dbt_project.yml": "name: pkg_tests\nprofile: ci\n" }, listing)
      const f = env.findings.find((x) => x.rule === "dbt-project-rules:package-lock-in-package")!
      expect(f.file).toBe("package-lock.yml")
      expect(f.evidence!.result).toEqual({ rule: "package-lock-in-package" })
      expect(notReviewed(env)).not.toContain("package-lock.yml")
    }
  })
  test("a package whose integration project is nested under integration_tests/<name>/", async () => {
    const env = await run({ "dbt_project.yml": "name: pkg\nprofile: dev\n", "integration_tests/project/dbt_project.yml": "name: pkg_tests\n" })
    expect(ruleIds(env.findings)).toContain("dbt-project-rules:package-lock-in-package")
  })
  test("a project with no profile and no integration tests (dbt Cloud) is not a package", async () => {
    expect(ruleIds((await run({ "dbt_project.yml": "name: pkg\n" })).findings)).not.toContain("dbt-project-rules:package-lock-in-package")
  })
  test("twin: an application project (profile, no integration_tests) commits its lock file", async () => {
    expect(ruleIds((await run({ "dbt_project.yml": "name: app\nprofile: warehouse\n" })).findings)).not.toContain("dbt-project-rules:package-lock-in-package")
  })
  test("no dbt project next to the lock file: not checked, stays not reviewed", async () => {
    const env = await run({})
    expect(ruleIds(env.findings)).not.toContain("dbt-project-rules:package-lock-in-package")
    expect(notReviewed(env)).toContain("package-lock.yml")
  })
  test("a lock file that was already committed (modified) is not this change", () => {
    expect(packageLockFindings({ path: "package-lock.yml", status: "modified", diff: plus(lock) }, true)).toHaveLength(0)
  })
})

describe("BigQuery incremental merge without incremental_predicates", () => {
  const sql = (extra = "") =>
    [
      "{% set meta_config = {",
      '    "materialized": "incremental",',
      '    "unique_key": ["event_id"],',
      '    "partition_by": {"field": "event_at", "data_type": "timestamp", "granularity": "month"}' + extra,
      "} %}",
      "{{ config(**meta_config) }}",
      "select * from {{ ref('ops') }}",
      "{% if is_incremental() %}",
      "where event_at >= timestamp('{{ var(\"batch_start\") }}')",
      "{% endif %}",
    ].join("\n")
  const changed: ChangedFile = { path: "models/marts/ops.sql", status: "modified", diff: "@@ -8,2 +8,3 @@\n+{% if is_incremental() %}\n+where event_at >= timestamp('{{ var(\"batch_start\") }}')\n" }
  const predicates = (body: string, dialect = "bigquery", project: { strategy?: string } = { strategy: "" }) =>
    modelConfigFindings(changed, inlineConfigSplats(body), dialect, undefined, true, project.strategy).filter(
      (f) => f.rule === "dbt-project-rules:merge-no-incremental-predicates",
    )
  test("partitioned merge with a unique_key and no predicates, incremental filter changed: fires", () => {
    const fs = predicates(sql())
    expect(fs).toHaveLength(1)
    expect(fs[0].body).toContain("`event_at`")
  })
  test("a strategy set in dbt_project.yml (manifest config) counts", () => {
    const run = (strategy: string) =>
      modelConfigFindings(changed, inlineConfigSplats(sql()), "bigquery", { incremental_strategy: strategy }).filter(
        (f) => f.rule === "dbt-project-rules:merge-no-incremental-predicates",
      )
    expect(run("insert_overwrite")).toHaveLength(0)
    expect(run("merge")).toHaveLength(1)
  })
  test("without a manifest, the project-level strategy decides; when it cannot be told, silent", () => {
    expect(predicates(sql(), "bigquery", { strategy: "insert_overwrite" })).toHaveLength(0)
    expect(predicates(sql(), "bigquery", { strategy: "merge" })).toHaveLength(1)
    expect(predicates(sql(), "bigquery", {})).toHaveLength(0)
  })
  test("the project-level strategy is read from dbt_project.yml along the model's path", () => {
    const project = (cfg: string) => `name: shop\nmodels:\n  shop:\n${cfg}`
    expect(projectIncrementalStrategy(project("    marts:\n      +incremental_strategy: insert_overwrite\n"), "models/marts/ops.sql")).toBe("insert_overwrite")
    expect(projectIncrementalStrategy(project("    +incremental_strategy: merge\n    staging:\n      +incremental_strategy: append\n"), "models/marts/ops.sql")).toBe("merge")
    expect(projectIncrementalStrategy(project("    staging:\n      +materialized: view\n"), "models/marts/ops.sql")).toBe("")
    expect(projectIncrementalStrategy(project("    +incremental_strategy: \"{{ var('s') }}\"\n"), "models/marts/ops.sql")).toBeUndefined()
    expect(projectIncrementalStrategy(undefined, "models/marts/ops.sql")).toBeUndefined()
    expect(projectIncrementalStrategy("name: [broken", "models/marts/ops.sql")).toBeUndefined()
  })
  test("end to end without a manifest: a project-level insert_overwrite is not a merge", async () => {
    const body = sql()
    const project = "name: shop\nmodels:\n  shop:\n    +incremental_strategy: insert_overwrite\n"
    const env = await prReview([{ path: "models/marts/ops.sql", head: body, base: body.replace("event_at >=", "event_at >"), diff: changed.diff }], {
      config: { ...DEFAULT_REVIEW_CONFIG, dialect: "bigquery", reviewers: ["dbt_patterns"] },
      dialectKnown: true,
      tree: { "dbt_project.yml": project },
    })
    expect(ruleIds(env.findings)).not.toContain("dbt-project-rules:merge-no-incremental-predicates")
  })
  test("twin: incremental_predicates set", () => {
    expect(predicates(sql(',\n    "incremental_predicates": ["DBT_INTERNAL_DEST.event_at >= current_date - 3"]'))).toHaveLength(0)
  })
  test("another engine is left to partition-not-in-merge-key", () => {
    expect(predicates(sql(), "snowflake")).toHaveLength(0)
  })
})

describe("every value this PR's new rules print stays inside a code span", () => {
  const H = (tag: string) => `${tag}\` @acme/team\n# pwn ${tag} <!--z](http://x)`
  // Where the source cannot hold a line break (a file name, one config literal).
  const line = (tag: string) => H(tag).replace(/\n/g, " ")
  const prose = (md: string) => md.replace(/(`+)[\s\S]*?\1/g, "")
  test("join predicate, partition field, quickstart model and path, docs name", async () => {
    const join = [
      "select *",
      "from a",
      "inner join b on b.id = a.id and a.`x` + 0 = ' @acme/team'",
      `inner join c on c.id = b.id and a.\`x\` + 0 = ' @acme/team'`,
    ].join("\n")
    const joinFile: ChangedFile = { path: "models/j.sql", status: "modified", diff: `@@ -4 +4 @@\n-inner join c on c.id = b.id\n+${join.split("\n")[3]}\n` }
    const cfg = `{{ config(materialized='incremental', partition_by={'field': '${line("part")}', 'data_type': 'date'}, unique_key='id') }}\nselect 1 from t\n{% if is_incremental() %} where ts > 1 {% endif %}`
    const qsModel = line("crm__m").replace(/[/\n]/g, "_")
    const qs = 'public_models: ["crm__a", "crm__b", "crm__c"]\n'
    const direct = [
      ...detectModelPatterns(joinFile, join, DEFAULT_RUBRIC),
      ...modelConfigFindings(file("models/c.sql", cfg), cfg, "bigquery", undefined, true, ""),
      ...quickstartModelFindings({ path: `models/${qsModel}.sql`, status: "added" }, `.quickstart/${line("qs")}.yml`, qs, [`crm__${qsModel}`]),
    ]
    const rules = direct.map((f) => f.rule)
    expect(rules).toEqual(
      expect.arrayContaining([
        "dbt-patterns:redundant-join-predicate",
        "dbt-project-rules:merge-no-incremental-predicates",
        "dbt-project-rules:incremental-filter-not-partition",
        "dbt-project-rules:quickstart-public-model-missing",
      ]),
    )
    const env = buildEnvelope({ findings: direct, tier: "full", mode: "comment" })
    for (const md of [renderSummary(env, { maxChars: 100_000 }), renderSummary(env)]) {
      expect(md).toContain("@acme/team")
      expect(prose(md)).not.toContain("@acme")
      expect(prose(md)).not.toContain("pwn")
      expect(prose(md)).not.toContain("<!--z")
      expect(prose(md)).not.toContain("](http://x)")
    }
  })
  test("the redundant predicate is located by its line, not quoted (a BigQuery backticked column)", () => {
    const join = "select *\nfrom a\ninner join b on b.id = a.id and a.`date` = b.`date`\ninner join c on c.id = b.id and a.`date` = b.`date`"
    const f: ChangedFile = { path: "models/j.sql", status: "modified", diff: `@@ -4 +4 @@\n-inner join c on c.id = b.id\n+${join.split("\n")[3]}\n` }
    const hit = detectModelPatterns(f, join, DEFAULT_RUBRIC).find((x) => x.rule === "dbt-patterns:redundant-join-predicate")!
    expect(hit.startLine).toBe(4)
    expect(hit.body.startsWith("This predicate doesn't involve the relation this join adds")).toBe(true)
    expect(hit.body).not.toContain("`date`")
  })
  test("the redundant predicate's own line must be added: older code is not blamed on an unrelated added line", () => {
    const sql = [
      "with base as (",
      "  select * from stage",
      "  inner join pipeline on pipeline.id = stage.pipeline_id and stage.source_relation = pipeline.source_relation",
      "  inner join owner on owner.id = pipeline.owner_id and stage.source_relation = pipeline.source_relation",
      "), extra as (",
      "  select * from stage left join pipeline on stage.source_relation = pipeline.source_relation",
      ")",
      "select * from base",
    ].join("\n")
    const redundant = (diff: string) =>
      detectModelPatterns({ path: "models/deals.sql", status: "modified", diff }, sql, DEFAULT_RUBRIC).filter((x) => x.rule === "dbt-patterns:redundant-join-predicate")
    // The PR adds the second CTE, whose join needs the predicate; the repeated one on line 4 is older.
    expect(redundant(`@@ -4,0 +5,3 @@\n+), extra as (\n+${sql.split("\n")[5]}\n+)\n`)).toHaveLength(0)
    // The PR adds line 4 itself: reported there.
    const own = redundant(`@@ -4 +4 @@\n-  inner join owner on owner.id = pipeline.owner_id\n+${sql.split("\n")[3]}\n`)
    expect(own).toHaveLength(1)
    expect(own[0].startLine).toBe(4)
  })
})

describe("no error text from this PR's lanes reaches the comment, the envelope or telemetry", () => {
  const marker = () => ["leak", "marker", Math.random().toString(36).slice(2, 10)].join("-")
  async function captured(fn: () => Promise<any>) {
    const log: string[] = []
    const events: unknown[] = []
    const exitCode = process.exitCode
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
      process.exitCode = exitCode
    }
  }
  const lock = "packages: []\n"
  const qs = 'public_models: ["crm__a", "crm__b", "crm__c"]\n'
  const yml = "models:\n  - name: m\n    description: \"{{ doc('fresh') }}\"\n    columns:\n      - name: id\n        description: \"{{ doc('known') }}\"\n"
  const kinds: Record<string, (m: string) => Promise<any>> = {
    "a project search that throws": (m) =>
      prReview([{ path: "models/_m.yml", status: "added", head: yml }], {
        projectFiles: async () => ["models/docs.md"],
        grepFiles: async () => {
          throw new Error(`grep exploded ${m}`)
        },
      }),
    "a file listing that throws": (m) =>
      prReview([{ path: "models/_m.yml", status: "added", head: yml }], {
        projectFiles: async () => {
          throw new Error(`listing exploded ${m}`)
        },
        grepFiles: async () => [],
      }),
    "an unreadable dbt_project.yml next to package-lock.yml": (m) =>
      prReview([{ path: "package-lock.yml", status: "added", head: lock }], {
        getContent: async (p) => {
          if (p === "package-lock.yml") return lock
          throw new Error(`read exploded ${m}`)
        },
      }),
    "a quickstart read that throws": (m) =>
      prReview(
        [
          { path: ".quickstart/quickstart.yml", head: qs, base: qs },
          { path: "models/crm__new.sql", status: "added", head: "select 1 as id" },
        ],
        {
          getContent: async (p) => {
            if (p.endsWith("quickstart.yml")) throw new Error(`read exploded ${m}`)
            return "select 1 as id"
          },
        },
      ),
    "a YAML read that throws": (m) =>
      prReview([{ path: "selectors.yml", head: "selectors: []\n", base: "selectors: []\n" }], {
        getContent: async () => {
          throw new Error(`read exploded ${m}`)
        },
      }),
  }
  for (const [kind, run] of Object.entries(kinds))
    test(kind, async () => {
      const m = marker()
      const { env, log, events } = await captured(() => run(m))
      expect(JSON.stringify(env)).not.toContain(m)
      expect(renderSummary(env)).not.toContain(m)
      expect(renderSummary(env, { maxChars: Infinity })).not.toContain(m)
      expect(events).not.toContain(m)
      // A lookup that failed is not an internal failure of the review.
      expect(env.internalFailure).toBeFalsy()
      expect(log).toContain(m)
    })
})

describe("SQL text concatenated in Jinja without a space", () => {
  const seam = (line: string) => fires("jinja-concat-missing-space", line)
  test("a SQL literal ending in a word right at `~`", () => {
    expect(seam("{{ dbt.datediff('changed_at', 'coalesce(lead(changed_at) over (partition by ticket_id' ~ pkg.cols() ~ ' order by changed_at), now()', 'second') }}")).toBe(true)
    expect(seam("{{ 'select id from' ~ relation }}")).toBe(true)
  })
  test("double-quoted strings", () => {
    expect(seam('{% set q = "select " ~ cols ~ "from " ~ rel %}')).toBe(true)
    expect(seam('{% set q = "select " ~ cols ~ " from " ~ rel %}')).toBe(false)
    expect(seam('{{ elementary.debug_log("column_snapshot_query - \\n" ~ column_snapshot_query) }}')).toBe(false)
    expect(seam("{{ log('query: \\n' ~ q) }}")).toBe(false)
  })
  test("twin: the space is inside the string", () => {
    expect(seam("{{ dbt.datediff('changed_at', 'coalesce(lead(changed_at) over (partition by ticket_id ' ~ pkg.cols() ~ ' order by changed_at), now()', 'second') }}")).toBe(false)
  })
  test("identifier building is not SQL text", () => {
    expect(seam("{{ ref('stg_' ~ source_name) }}")).toBe(false)
    expect(seam("{% set rel = target.schema ~ '_staging' %}")).toBe(false)
    expect(seam("{{ \"'\" ~ value ~ \"'\" }}")).toBe(false)
  })
  test("a Postgres regex match is not Jinja; messages are not SQL", () => {
    expect(seam("where name ~ 'acme corp'")).toBe(false)
    expect(seam("where {{ col }} ~ 'acme corp' and x = {{ var('y') }}")).toBe(false)
    expect(seam("{{ log('Running model' ~ model.name, info=true) }}")).toBe(false)
  })
  test("a long line with an unclosed literal is scanned in linear time", () => {
    const t = performance.now()
    expect(seam("{{ x ~ 'a " + "x ".repeat(50_000))).toBe(false)
    expect(seam("{{ 'a " + "x ".repeat(50_000))).toBe(false)
    expect(performance.now() - t).toBeLessThan(200)
  })
})
