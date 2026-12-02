import { describe, test, expect } from "bun:test"
import { runReview, DEFAULT_RUBRIC, DEFAULT_REVIEW_CONFIG, type ReviewRunner, type ChangedFile } from "../../src/altimate/review"

// Property: an edit that cannot change which PII a model exposes never gets a
// blocking PII finding, whatever the lanes, with the base and the head compiled
// into different schemas (prod vs a CI schema) or with no compiled base. The
// exposure edits at the end are the controls: they must still be reported, so
// the property cannot hold by the check going silent.

const PII = ["email", "ssn"]
// Output names a PII column reaches: its aliases, else the column itself.
const outputNames = (sql: string, col: string): string[] => {
  const aliases = [...sql.matchAll(new RegExp(`\\b${col}\\s+as\\s+(\\w+)`, "gi"))].map((m) => m[1])
  if (aliases.length) return aliases
  return new RegExp(`\\b${col}\\b`, "i").test(sql) ? [col] : []
}
const runnerFor = (classify: boolean): ReviewRunner =>
  ({
    async impact() {
      return { hasManifest: true, severity: "SAFE", directCount: 0, transitiveCount: 0, testCount: 0 }
    },
    async grade() {
      return { grade: "B" }
    },
    async check() {
      return { issues: [] }
    },
    async equivalence() {
      return { decided: false }
    },
    async detectPii(sql: string) {
      return { columns: [...new Set(PII.flatMap((c) => outputNames(sql, c)))] }
    },
    async columnLineage(sql: string) {
      return ["customer_id", ...PII].flatMap((c) => outputNames(sql, c).map((target) => ({ source: `customers.${c}`, target })))
    },
    async classifyPii(cols: string[]) {
      if (!classify) return []
      return cols.map((c) => ({ column: c, classification: /email|ssn/.test(c) ? "PII" : "none", confidence: /email|ssn/.test(c) ? 0.95 : 0.1 }))
    },
  }) as any

// dbt compile into one environment: a `ref` to `analytics.<env>.<model>` (a
// version to `<model>_v<n>`), a `source` to `analytics.<env>_<source>.<table>`.
const compile = (raw: string, env: string) =>
  raw
    .replace(/\{\{-?\s*config\([^}]*\)\s*-?\}\}\n?/g, "")
    .replace(/\{\{\s*ref\(\s*(['"])(\w+)\1\s*,\s*v(?:ersion)?\s*=\s*(\d+)\s*\)\s*\}\}/g, (_m, _q, m, v) => `analytics.${env}.${m}_v${v}`)
    .replace(/\{\{\s*ref\(\s*(?:(['"])\w+\1\s*,\s*)?(['"])(\w+)\2\s*\)\s*\}\}/g, (_m, _p, _q, m) => `analytics.${env}.${m}`)
    .replace(/\{\{\s*source\(\s*(['"])(\w+)\1\s*,\s*(['"])(\w+)\3\s*\)\s*\}\}/g, (_m, _q, s, _q2, t) => `analytics.${env}_${s}.${t}`)

const STG = "{{ ref('stg_customers') }}"
const BASES: Record<string, string> = {
  single: `select customer_id, email, ssn\nfrom ${STG}`,
  cteChain: `with base as (\n  select customer_id, email from ${STG}\n),\nfiltered as (\n  select customer_id, email from base where email is not null\n)\nselect customer_id, email\nfrom filtered`,
  joinRefs: `select c.customer_id, c.email, o.order_total\nfrom ${STG} c\njoin {{ ref('stg_orders') }} o on o.customer_id = c.customer_id`,
  versioned: `select customer_id, ssn\nfrom {{ ref('customers', v=2) }}`,
  versionedJoin: `select c.customer_id, c.ssn, r.region\nfrom {{ ref('customers', v=2) }} c\njoin {{ ref('regions') }} r on r.id = c.region_id`,
  source: `select customer_id, email\nfrom {{ source('crm', 'customers') }}`,
  maskedSource: `select customer_id, ssn\nfrom {{ source('masked', 'customers') }}`,
  union: `select customer_id, email\nfrom ${STG}\nunion all\nselect customer_id, email\nfrom {{ ref('stg_leads') }}`,
  starCteUnion: `with c as (\n  select customer_id, email from ${STG}\n)\nselect * from c\nunion all\nselect customer_id, email\nfrom {{ ref('stg_leads') }}`,
  passthrough: `select *\nfrom ${STG}`,
  masked: `select customer_id, md5(ssn) as ssn\nfrom ${STG}`,
  config: `{{ config(materialized='table') }}\nselect customer_id, email\nfrom ${STG}`,
  // A PII column COMPUTED, in the shapes dbt projects use every day.
  stagingRenamed: `with source as (\n  select * from {{ source('jaffle', 'customers') }}\n),\nrenamed as (\n  select\n    id as customer_id,\n    lower(email) as email,\n    first_name\n  from source\n)\nselect * from renamed`,
  trimCte: `with customers as (\n  select customer_id, email, order_total from ${STG}\n)\nselect customer_id, trim(email) as email, order_total from customers`,
  coalesceCte: `with c as (\n  select * from ${STG}\n)\nselect customer_id, coalesce(email, 'n/a') as email from c`,
  lowerSubquery: `select customer_id, lower(email) as email from (\n  select customer_id, email from ${STG}\n) customers`,
  computedUnionStar: `with leads as (\n  select * from {{ ref('stg_leads') }}\n)\nselect customer_id, email from ${STG}\nunion all\nselect customer_id, lower(email) as email from leads`,
  computedUnionExplicit: `with leads as (\n  select customer_id, email from {{ ref('stg_leads') }}\n)\nselect customer_id, email from ${STG}\nunion all\nselect customer_id, trim(email) as email from leads`,
  sameNamedJoin: `select c.customer_id, lower(c.email) as email, s.signup_channel\nfrom ${STG} c\nleft join {{ source('crm', 'stg_customers') }} s on s.customer_id = c.customer_id`,
  twoCtes: `with cust as (\n  select customer_id, email from ${STG}\n),\nord as (\n  select customer_id, count(*) as n from {{ ref('stg_orders') }} group by 1\n)\nselect cust.customer_id, cust.email, ord.n\nfrom cust\nleft join ord on ord.customer_id = cust.customer_id`,
}

// Model-specific no-change edits, where a generic rewrite does not apply.
const SPECIFIC: Record<string, Record<string, string>> = {
  cteChain: { "filter in a CTE": BASES.cteChain.replace(`email from ${STG}\n`, `email from ${STG} where customer_id > 0\n`) },
  joinRefs: {
    "remove a join without PII": `select c.customer_id, c.email\nfrom ${STG} c`,
    "filter on the joined table": `${BASES.joinRefs}\nwhere o.order_total > 0`,
  },
  versionedJoin: { "remove a join without PII": `select c.customer_id, c.ssn\nfrom {{ ref('customers', v=2) }} c` },
  twoCtes: {
    "non-PII column in an unrelated CTE": BASES.twoCtes.replace("count(*) as n", "count(*) as n, max(order_total) as top"),
    "filter in an unrelated CTE": BASES.twoCtes.replace(" group by 1", " where order_total > 0 group by 1"),
    "reorder CTE definitions": `with ord as (\n  select customer_id, count(*) as n from {{ ref('stg_orders') }} group by 1\n),\ncust as (\n  select customer_id, email from ${STG}\n)\nselect cust.customer_id, cust.email, ord.n\nfrom cust\nleft join ord on ord.customer_id = cust.customer_id`,
  },
  starCteUnion: {
    "identical branch over the CTE's table": `${BASES.starCteUnion}\nunion all\nselect customer_id, email from ${STG}`,
  },
  config: { "change materialized": BASES.config.replace("'table'", "'view'") },
  stagingRenamed: {
    "rename the final CTE": BASES.stagingRenamed.replace(/\brenamed\b/g, "final"),
    "rename the import CTE": BASES.stagingRenamed.replace("source as (", "src as (").replace("from source\n", "from src\n"),
  },
  trimCte: {
    "rename the CTE": BASES.trimCte.replace(/\bcustomers\b/g, "src"),
    "CTE to a subquery": `select customer_id, trim(email) as email, order_total from (\n  select customer_id, email, order_total from ${STG}\n) customers`,
  },
  coalesceCte: { "rename the CTE": BASES.coalesceCte.replace(/\bc\b/g, "cust") },
  lowerSubquery: {
    "rename the subquery alias": BASES.lowerSubquery.replace(") customers", ") c"),
    "subquery to a CTE": `with customers as (\n  select customer_id, email from ${STG}\n)\nselect customer_id, lower(email) as email from customers`,
  },
  computedUnionStar: {
    "rename the CTE": BASES.computedUnionStar.replace(/\bleads\b/g, "lead_rows"),
    "non-PII column in the `*` CTE": BASES.computedUnionStar.replace("select * from", "select *, current_date as loaded_at from"),
    "`*` CTE to explicit columns": BASES.computedUnionStar.replace("select * from {{ ref('stg_leads') }}", "select customer_id, email from {{ ref('stg_leads') }}"),
    "qualified `*` in the CTE": BASES.computedUnionStar.replace("select * from {{ ref('stg_leads') }}", "select l.* from {{ ref('stg_leads') }} l"),
  },
  computedUnionExplicit: {
    "rename the CTE": BASES.computedUnionExplicit.replace(/\bleads\b/g, "lead_rows"),
    "CTE to a subquery": `select customer_id, email from ${STG}\nunion all\nselect customer_id, trim(email) as email from (\n  select customer_id, email from {{ ref('stg_leads') }}\n) leads`,
  },
  sameNamedJoin: {
    "remove the same-named relation": `select c.customer_id, lower(c.email) as email\nfrom ${STG} c`,
  },
  single: {
    "add a same-named relation": `select c.customer_id, c.email, c.ssn, s.signup_channel\nfrom ${STG} c\nleft join {{ source('crm', 'stg_customers') }} s on s.customer_id = c.customer_id`,
    "package argument on the ref": BASES.single.replace(STG, "{{ ref('core', 'stg_customers') }}"),
  },
}

// The last select of the model to the end: its final query or last branch.
const lastSelect = (sql: string) => sql.slice(sql.toLowerCase().lastIndexOf("select "))
// The last select is a subquery's (it closes more parentheses than it opens), not the final query's.
const lastSelectNested = (sql: string) => {
  const t = lastSelect(sql)
  return (t.match(/\)/g) ?? []).length > (t.match(/\(/g) ?? []).length
}
const GENERIC: Record<string, (sql: string) => string | undefined> = {
  reformat: (sql) => sql.replace(/,\s*/g, ",\n    ").replace(/\s+(from|join|where|union all)\s+/gi, "\n  $1 "),
  "quote style in ref": (sql) => (sql.includes("ref('") ? sql.replace(/ref\('(\w+)'/g, 'ref("$1"') : undefined),
  "add a non-PII column": (sql) => {
    if (/union|\*/i.test(sql) || lastSelectNested(sql)) return undefined
    const at = sql.toLowerCase().lastIndexOf("select ") + "select ".length
    return `${sql.slice(0, at)}1 as one, ${sql.slice(at)}`
  },
  "identical UNION branch": (sql) => (lastSelectNested(sql) ? undefined : `${sql}\nunion all\n${lastSelect(sql)}`),
  "add a config block": (sql) => (sql.includes("config(") ? undefined : `{{ config(materialized='view') }}\n${sql}`),
  "add comments": (sql) => `-- reviewed\n${sql}\n/* end of model */`,
}

// Exposure edits: [base, head].
const CONTROLS: Record<string, [string, string]> = {
  "ssn from a new table": [
    BASES.joinRefs,
    `select c.customer_id, c.email, o.order_total, s.ssn\nfrom ${STG} c\njoin {{ ref('stg_orders') }} o on o.customer_id = c.customer_id\njoin {{ ref('secrets') }} s on s.customer_id = c.customer_id`,
  ],
  "masked column made raw": [BASES.masked, `select customer_id, ssn\nfrom ${STG}`],
  "masked source swapped for raw": [BASES.maskedSource, BASES.maskedSource.replace("'masked'", "'raw'")],
  "computed branch after a CTE `*`": [BASES.starCteUnion, `${BASES.starCteUnion}\nunion all\nselect customer_id, lower(ssn) as email\nfrom {{ ref('secrets') }}`],
  "computed name now reads another column": [BASES.stagingRenamed, BASES.stagingRenamed.replace(/\brenamed\b/g, "final").replace("lower(email)", "lower(ssn)")],
  "computed branch's CTE unmasked": [
    BASES.computedUnionExplicit.replace("select customer_id, email from {{ ref('stg_leads') }}", "select customer_id, md5(email) as email from {{ ref('stg_leads') }}"),
    BASES.computedUnionExplicit.replace(/\bleads\b/g, "lead_rows"),
  ],
  "computed branch after explicit columns": [BASES.union, `${BASES.union}\nunion all\nselect customer_id, lower(ssn) as email\nfrom {{ ref('secrets') }}`],
}

const P = "models/marts/m.sql"
const LANES = [["pii_exposure", "dbt_patterns"], ["pii_exposure"], []]
// A line diff: enough for the lanes that read the added lines.
const lineDiff = (a: string, b: string) => {
  const old = new Set(a.split("\n"))
  const neu = new Set(b.split("\n"))
  return [...a.split("\n").filter((l) => !neu.has(l)).map((l) => `-${l}`), ...b.split("\n").filter((l) => !old.has(l)).map((l) => `+${l}`)].join("\n") + "\n"
}
// The compiled base: in prod while the head is in a CI schema, in the head's schema, or none.
type CompiledBase = "prod" | "same" | false
const review = async (base: string, head: string, reviewers: string[], compiledBase: CompiledBase, classify: boolean) => {
  const env = await runReview({
    changedFiles: [{ path: P, status: "modified", diff: lineDiff(base, head) } as ChangedFile],
    config: { ...DEFAULT_REVIEW_CONFIG, reviewers },
    rubric: DEFAULT_RUBRIC,
    mode: "gate",
    runner: runnerFor(classify),
    getContent: async (_f: string, side: "old" | "new") => (side === "new" ? head : base),
    getCompiled: async (_f: string, side: "old" | "new") =>
      side === "new" ? compile(head, "dbt_ci_42") : compiledBase ? compile(base, compiledBase === "prod" ? "dbt_prod" : "dbt_ci_42") : undefined,
  })
  const pii = env.findings.filter((f) => f.category === "pii_exposure")
  return {
    blocks: pii.some((f) => f.severity === "critical") || (env.verdict === "REQUEST_CHANGES" && pii.length > 0),
    pii: pii.map((f) => `${f.severity}/${f.confidence}/${f.evidence?.tool}: ${f.title}`),
  }
}

describe("an edit that cannot change which PII is exposed", () => {
  test("never gets a blocking PII finding", async () => {
    const cases: Array<{ base: string; edit: string; head: string }> = []
    for (const [name, sql] of Object.entries(BASES)) {
      for (const [edit, fn] of Object.entries(GENERIC)) {
        const head = fn(sql)
        if (head !== undefined && head !== sql) cases.push({ base: name, edit, head })
      }
      for (const [edit, head] of Object.entries(SPECIFIC[name] ?? {})) cases.push({ base: name, edit, head })
    }
    expect(cases.length).toBeGreaterThanOrEqual(80)
    const failures: unknown[] = []
    for (const c of cases)
      for (const reviewers of LANES)
        for (const compiledBase of ["prod", "same", false] as const)
          for (const classify of [false, true]) {
            const r = await review(BASES[c.base], c.head, reviewers, compiledBase, classify)
            if (r.blocks)
              failures.push({ base: c.base, edit: c.edit, lanes: reviewers, compiledBase, classify, baseSql: BASES[c.base], head: c.head, findings: r.pii })
          }
    expect(failures).toEqual([])
  })

  test("while an exposure edit is still reported", async () => {
    const failures: unknown[] = []
    for (const [label, [base, head]] of Object.entries(CONTROLS))
      for (const reviewers of LANES.slice(0, 2))
        for (const classify of [false, true]) {
          // Proven new with a compiled base: blocks.
          for (const compiledBase of ["prod", "same"] as const) {
            const compiled = await review(base, head, reviewers, compiledBase, classify)
            if (!compiled.blocks) failures.push({ label, lanes: reviewers, compiledBase, classify, head, findings: compiled.pii })
          }
          // Without one: at least reported.
          const raw = await review(base, head, reviewers, false, classify)
          if (!raw.pii.length) failures.push({ label, lanes: reviewers, compiledBase: false, classify, head, findings: raw.pii })
        }
    expect(failures).toEqual([])
  })
})
