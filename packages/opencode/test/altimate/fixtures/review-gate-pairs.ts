// Base/head dbt project pairs reviewed end to end with the real engine (`registerAll` +
// `createDispatcherRunner` + `runReview`, AI lane off, gate mode, Snowflake). `root` is the
// `packages/opencode` directory of the tree under test, so the same pairs run against the
// previous release to record its verdicts (`main` below).
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

export interface GatePair {
  id: string
  /** Repo-relative path → content; `null` head deletes the file. */
  base: Record<string, string>
  head: Record<string, string | null>
  /** The previous release's verdict on this pair (recorded with this harness). */
  main: "APPROVE" | "COMMENT" | "REQUEST_CHANGES"
  /** This release's verdict; when it differs from `main`, `why` names the listed behaviour change. */
  branch: "APPROVE" | "COMMENT" | "REQUEST_CHANGES"
  why?: string
}

const STG_ORDERS = "select\n    id as order_id,\n    user_id as customer_id,\n    status,\n    amount\nfrom {{ source('shop', 'orders') }}\n"
const STG_CUSTOMERS = "select\n    id as customer_id,\n    first_name,\n    email,\n    country\nfrom {{ source('shop', 'customers') }}\n"
const YML =
  "version: 2\nmodels:\n" +
  "  - name: stg_orders\n    columns:\n      - name: order_id\n        data_type: integer\n      - name: customer_id\n        data_type: integer\n      - name: status\n        data_type: varchar\n      - name: amount\n        data_type: numeric\n" +
  "  - name: stg_customers\n    columns:\n      - name: customer_id\n        data_type: integer\n      - name: first_name\n        data_type: varchar\n      - name: email\n        data_type: varchar\n      - name: country\n        data_type: varchar\n"
const REV = (col = "amount") =>
  `{{ config(materialized='table') }}\n\nselect\n    customer_id,\n    sum(${col}) as revenue\nfrom {{ ref('stg_orders') }}\ngroup by customer_id\n`
const FCT = (select = "o.order_id,\n    o.customer_id,\n    c.country,\n    o.amount", on = "o.customer_id = c.customer_id", where = "o.status != 'test'") =>
  `{{ config(materialized='table') }}\n\nselect\n    ${select}\nfrom {{ ref('stg_orders') }} as o\nleft join {{ ref('stg_customers') }} as c\n    on ${on}\nwhere ${where}\n`
const MART = (n: number, where = "status != 'test'") =>
  `{{ config(materialized='table') }}\n\nselect\n    customer_id,\n    max(status) as s${n}\nfrom {{ ref('stg_orders') }}\nwhere ${where}\ngroup by customer_id\n`
const common = { "models/staging/stg_orders.sql": STG_ORDERS, "models/staging/stg_customers.sql": STG_CUSTOMERS, "models/schema.yml": YML }
const typo = (k: number) => {
  const base: Record<string, string> = { ...common }
  const head: Record<string, string> = {}
  for (let i = 0; i < k; i++) {
    base[`models/marts/r${i}.sql`] = MART(i)
    head[`models/marts/r${i}.sql`] = MART(i).replace("max(status)", "max(statsu)")
  }
  return { base, head }
}
// A model that drops a column from GROUP BY but still selects it: fails on every warehouse.
const NONAGG = (n: number) => MART(n).replace("    customer_id,\n", "    customer_id,\n    status,\n")
// `misc` has one yml column without `data_type`; no model under review reads it.
const UNTYPED_ELSEWHERE = YML + "  - name: misc\n    columns:\n      - name: code\n        data_type: varchar\n      - name: label\n"
const MISC = "select 'a' as code, 'b' as label\n"
// `stg_orders.amount` documented without `data_type`.
const AMOUNT_UNTYPED = YML.replace("      - name: amount\n        data_type: numeric\n", "      - name: amount\n")
// `stg_orders.status` and `amount` documented without `data_type`.
const STATUS_AMOUNT_UNTYPED = AMOUNT_UNTYPED.replace("      - name: status\n        data_type: varchar\n", "      - name: status\n")
// `stg_customers.first_name` documented without `data_type`.
const FIRST_NAME_UNTYPED = YML.replace("      - name: first_name\n        data_type: varchar\n", "      - name: first_name\n")
/** `k` models whose head is `head(i)`, over the given yml. */
const models = (k: number, yml: string, base: (i: number) => string, head: (i: number) => string) => {
  const b: Record<string, string> = { ...common, "models/schema.yml": yml }
  const h: Record<string, string> = {}
  for (let i = 0; i < k; i++) {
    b[`models/marts/r${i}.sql`] = base(i)
    h[`models/marts/r${i}.sql`] = head(i)
  }
  return { base: b, head: h }
}
const SEL = (i: number, cols: string, from: string, tail = "") =>
  `{{ config(materialized='table') }}\n\nselect\n    ${cols}\nfrom {{ ref('${from}') }}${tail}\n-- ${i}\n`
const groupBy = (k: number, yml: string) => {
  const base: Record<string, string> = { ...common, "models/schema.yml": yml, "models/marts/misc.sql": MISC }
  const head: Record<string, string> = {}
  for (let i = 0; i < k; i++) {
    base[`models/marts/r${i}.sql`] = MART(i)
    head[`models/marts/r${i}.sql`] = NONAGG(i)
  }
  return { base, head }
}
const predicates = (k: number) => {
  const base: Record<string, string> = { ...common }
  const head: Record<string, string> = {}
  for (let i = 0; i < k; i++) {
    base[`models/marts/r${i}.sql`] = MART(i)
    head[`models/marts/r${i}.sql`] = MART(i).replace("where status != 'test'\n", "")
  }
  return { base, head }
}

export const GATE_PAIRS: GatePair[] = [
  { id: "comment-only edit", base: { ...common, "models/marts/rev.sql": REV() }, head: { "models/marts/rev.sql": "-- revenue\n" + REV() }, main: "APPROVE", branch: "APPROVE" },
  { id: "whitespace reformat", base: { ...common, "models/marts/rev.sql": REV() }, head: { "models/marts/rev.sql": REV().replace("group by customer_id", "group by\n    customer_id") }, main: "APPROVE", branch: "APPROVE" },
  { id: "yml description only", base: { ...common, "models/marts/rev.sql": REV() }, head: { "models/schema.yml": YML.replace("  - name: stg_orders\n", "  - name: stg_orders\n    description: orders\n") }, main: "APPROVE", branch: "APPROVE" },
  { id: "column typo, one model", ...typo(1), main: "COMMENT", branch: "COMMENT" },
  { id: "column typo, three models", ...typo(3), main: "REQUEST_CHANGES", branch: "REQUEST_CHANGES" },
  { id: "join key changed", base: { ...common, "models/marts/fct.sql": FCT() }, head: { "models/marts/fct.sql": FCT(undefined, "o.order_id = c.customer_id") }, main: "REQUEST_CHANGES", branch: "REQUEST_CHANGES" },
  { id: "PII column added to a mart", base: { ...common, "models/marts/fct.sql": FCT() }, head: { "models/marts/fct.sql": FCT("o.order_id,\n    o.customer_id,\n    c.country,\n    c.email,\n    o.amount") }, main: "REQUEST_CHANGES", branch: "REQUEST_CHANGES" },
  { id: "cross join added", base: { ...common, "models/marts/fct.sql": FCT() }, head: { "models/marts/fct.sql": FCT().replace("left join {{ ref('stg_customers') }} as c\n    on o.customer_id = c.customer_id", "cross join {{ ref('stg_customers') }} as c") }, main: "COMMENT", branch: "COMMENT" },
  { id: "filter removed, three models", ...predicates(3), main: "REQUEST_CHANGES", branch: "REQUEST_CHANGES" },
  { id: "filter removed, one model", ...predicates(1), main: "COMMENT", branch: "COMMENT" },
  { id: "new clean model", base: { ...common }, head: { "models/marts/rev.sql": REV() }, main: "COMMENT", branch: "COMMENT" },
  { id: "aggregate added", base: { ...common, "models/marts/rev.sql": REV() }, head: { "models/marts/rev.sql": REV().replace("    sum(amount) as revenue\n", "    sum(amount) as revenue,\n    avg(amount) as avg_order\n") }, main: "COMMENT", branch: "COMMENT" },
  { id: "model deleted, no consumer", base: { ...common, "models/marts/rev.sql": REV() }, head: { "models/marts/rev.sql": null }, main: "APPROVE", branch: "APPROVE" },
  {
    id: "column renamed in a mart",
    base: { ...common, "models/marts/fct.sql": FCT() },
    head: { "models/marts/fct.sql": FCT("o.order_id,\n    o.customer_id,\n    c.country as customer_country,\n    o.amount") },
    main: "APPROVE",
    branch: "COMMENT",
    why: "new suggestion `dbt.manifest:removed-final-layer-columns`: a column the mart no longer selects is reported",
  },
  {
    id: "column typo, upstream columns undocumented",
    // `stg_customers` is documented, `stg_orders` (which the model reads) is not.
    base: { ...common, "models/schema.yml": "version: 2\nmodels:\n" + YML.slice(YML.indexOf("  - name: stg_customers")), "models/marts/r0.sql": MART(0) },
    head: { "models/marts/r0.sql": MART(0).replace("max(status)", "max(statsu)") },
    main: "COMMENT",
    branch: "APPROVE",
    why: "manifest-only \"table not found\" dropped; the model is listed as not fully verified (its upstream columns are undocumented)",
  },
  { id: "column missing from GROUP BY, one model", ...groupBy(1, YML), main: "COMMENT", branch: "COMMENT" },
  { id: "column missing from GROUP BY, three models", ...groupBy(3, YML), main: "REQUEST_CHANGES", branch: "REQUEST_CHANGES" },
  { id: "column missing from GROUP BY, one model, an unrelated yml column untyped", ...groupBy(1, UNTYPED_ELSEWHERE), main: "COMMENT", branch: "COMMENT" },
  { id: "column missing from GROUP BY, three models, an unrelated yml column untyped", ...groupBy(3, UNTYPED_ELSEWHERE), main: "REQUEST_CHANGES", branch: "REQUEST_CHANGES" },
  {
    id: "column missing from GROUP BY next to a sum of an untyped column",
    base: { ...common, "models/schema.yml": AMOUNT_UNTYPED, "models/marts/rev.sql": REV() },
    head: { "models/marts/rev.sql": REV().replace("    customer_id,\n", "    customer_id,\n    status,\n") },
    main: "COMMENT",
    branch: "COMMENT",
  },
  {
    id: "sum of a column documented without data_type",
    base: { ...common, "models/schema.yml": AMOUNT_UNTYPED, "models/marts/rev.sql": REV() },
    head: { "models/marts/rev.sql": REV().replace("    sum(amount) as revenue\n", "    sum(amount) as revenue,\n    count(*) as orders\n") },
    main: "COMMENT",
    branch: "COMMENT",
  },
  {
    id: "three models: column missing from GROUP BY next to text functions and a sum over untyped columns",
    ...models(
      3,
      STATUS_AMOUNT_UNTYPED,
      (i) => SEL(i, "customer_id,\n    upper(status) as s,\n    sum(amount) as r", "stg_orders", "\ngroup by customer_id, upper(status)"),
      (i) => SEL(i, "customer_id,\n    upper(status) as s,\n    sum(amount) as r,\n    order_id", "stg_orders", "\ngroup by customer_id, upper(status)"),
    ),
    main: "REQUEST_CHANGES",
    branch: "REQUEST_CHANGES",
  },
  {
    id: "three models: a type error over a typed text column next to an untyped column",
    ...models(
      3,
      FIRST_NAME_UNTYPED,
      (i) => SEL(i, "customer_id,\n    first_name", "stg_customers"),
      (i) => SEL(i, "customer_id,\n    first_name,\n    round(country, 2) as rounded", "stg_customers"),
    ),
    main: "REQUEST_CHANGES",
    branch: "REQUEST_CHANGES",
  },
  {
    id: "three models: a sum of a column documented without data_type",
    ...models(
      3,
      AMOUNT_UNTYPED,
      (i) => SEL(i, "customer_id,\n    count(*) as n", "stg_orders", "\ngroup by customer_id"),
      (i) => SEL(i, "customer_id,\n    count(*) as n,\n    sum(amount) as r", "stg_orders", "\ngroup by customer_id"),
    ),
    main: "REQUEST_CHANGES",
    branch: "REQUEST_CHANGES",
  },
  {
    id: "column typo, upstream fully documented but `select *` over a source",
    base: { ...common, "models/staging/stg_orders.sql": "select * from {{ source('shop', 'orders') }}\n", "models/marts/r0.sql": MART(0) },
    head: { "models/marts/r0.sql": MART(0).replace("max(status)", "max(statsu)") },
    main: "COMMENT",
    branch: "APPROVE",
    why: "without catalog.json, yml alone is not a complete column list and `select *` names none: column references are listed as not checked",
  },
]

/** dbt-like compile of the pairs' Jinja (refs and sources to Snowflake relations). */
function compile(raw: string): string {
  return raw
    .replace(/\{\{\s*config\([\s\S]*?\)\s*\}\}/g, "")
    .replace(/\{\{\s*ref\(\s*'(\w+)'\s*\)\s*\}\}/g, (_m, n) => `analytics.dbt.${n}`)
    .replace(/\{\{\s*source\(\s*'(\w+)'\s*,\s*'(\w+)'\s*\)\s*\}\}/g, (_m, s, t) => `analytics.raw_${s}.${t}`)
    .replace(/^\s*\n/, "")
}

function manifest(files: Record<string, string>): unknown {
  const nodes: Record<string, unknown> = {}
  const sources: Record<string, unknown> = {}
  const yml = files["models/schema.yml"] ?? ""
  const columnsOf = (name: string) => {
    const block = yml.split(/\n  - name: /).find((b) => b.startsWith(name + "\n"))
    const cols: Record<string, unknown> = {}
    for (const m of (block ?? "").matchAll(/- name: (\w+)(?:\n\s+data_type: (\w+))?/g))
      cols[m[1]] = m[2] ? { name: m[1], data_type: m[2] } : { name: m[1] }
    return cols
  }
  for (const [p, sql] of Object.entries(files)) {
    if (!/^models\/.*\.sql$/.test(p)) continue
    const name = path.basename(p, ".sql")
    nodes[`model.demo.${name}`] = {
      resource_type: "model",
      name,
      unique_id: `model.demo.${name}`,
      package_name: "demo",
      original_file_path: p,
      path: p.replace(/^models\//, ""),
      schema: "dbt",
      database: "analytics",
      config: { materialized: /materialized='(\w+)'/.exec(sql)?.[1] ?? "view", enabled: true },
      depends_on: {
        nodes: [
          ...[...sql.matchAll(/ref\('(\w+)'\)/g)].map((m) => `model.demo.${m[1]}`),
          ...[...sql.matchAll(/source\('(\w+)', '(\w+)'\)/g)].map((m) => `source.demo.${m[1]}.${m[2]}`),
        ],
        macros: [],
      },
      columns: columnsOf(name),
      // As `dbt compile` writes them: the review reads upstream output columns from these.
      raw_code: sql,
      compiled_code: compile(sql),
    }
    for (const m of sql.matchAll(/source\('(\w+)', '(\w+)'\)/g))
      sources[`source.demo.${m[1]}.${m[2]}`] = { resource_type: "source", name: m[2], source_name: m[1], schema: `raw_${m[1]}`, database: "analytics", columns: {} }
  }
  return { metadata: { adapter_type: "snowflake", project_name: "demo" }, nodes, sources, exposures: {}, macros: {} }
}

const plusDiff = (a: string | undefined, b: string | undefined): string => {
  const oldLines = a === undefined ? [] : a.replace(/\n$/, "").split("\n")
  const newLines = b === undefined ? [] : b.replace(/\n$/, "").split("\n")
  // One hunk over the whole file: unchanged lines as context, the rest as -/+.
  let i = 0
  while (i < oldLines.length && i < newLines.length && oldLines[i] === newLines[i]) i++
  let j = 0
  while (j < oldLines.length - i && j < newLines.length - i && oldLines[oldLines.length - 1 - j] === newLines[newLines.length - 1 - j]) j++
  const body = [
    ...oldLines.slice(0, i).map((l) => " " + l),
    ...oldLines.slice(i, oldLines.length - j).map((l) => "-" + l),
    ...newLines.slice(i, newLines.length - j).map((l) => "+" + l),
    ...oldLines.slice(oldLines.length - j).map((l) => " " + l),
  ]
  return `@@ -${oldLines.length ? 1 : 0},${oldLines.length} +${newLines.length ? 1 : 0},${newLines.length} @@\n${body.join("\n")}`
}

/** The review's verdict on one pair, with the tree at `root`. */
export async function reviewPair(
  root: string,
  pair: Pick<GatePair, "base" | "head">,
  /** Runs after the engine is registered (to replace a handler, say). */
  afterRegister?: () => void | Promise<void>,
): Promise<{ verdict: string; env: any }> {
  const { registerAll } = await import(root + "/src/altimate/native/altimate-core")
  registerAll()
  const { registerAllSql } = await import(root + "/src/altimate/native/sql/register")
  registerAllSql()
  await afterRegister?.()
  const { runReview } = await import(root + "/src/altimate/review/orchestrate")
  const { DEFAULT_REVIEW_CONFIG } = await import(root + "/src/altimate/review/config")
  const { DEFAULT_RUBRIC } = await import(root + "/src/altimate/review/rubric")
  const { createDispatcherRunner } = await import(root + "/src/altimate/review/runner")
  const headFiles: Record<string, string> = { ...pair.base }
  for (const [p, t] of Object.entries(pair.head)) {
    if (t === null) delete headFiles[p]
    else headFiles[p] = t
  }
  const dir = mkdtempSync(path.join(tmpdir(), "review-gate-pairs-"))
  try {
    const manifestPath = path.join(dir, "manifest.json")
    writeFileSync(manifestPath, JSON.stringify(manifest(headFiles)))
    const changedFiles = Object.keys(pair.head).map((p) => ({
      path: p,
      status: pair.base[p] === undefined ? "added" : pair.head[p] === null ? "deleted" : "modified",
      diff: plusDiff(pair.base[p], pair.head[p] ?? undefined),
    }))
    const env = await runReview({
      changedFiles,
      config: { ...structuredClone(DEFAULT_REVIEW_CONFIG), dialect: "snowflake", ai: false },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: createDispatcherRunner({ manifestPath }),
      getContent: async (p: string, side: "old" | "new") => (side === "old" ? pair.base[p] : (headFiles[p] ?? undefined)),
      getCompiled: async (p: string, side: "old" | "new") => {
        const raw = side === "old" ? pair.base[p] : headFiles[p]
        return raw === undefined || !p.endsWith(".sql") ? undefined : compile(raw)
      },
      isDisabledModel: () => false,
      generatedAt: "2026-12-04T00:00:00Z",
      suppressPortability: true,
      dialectKnown: true,
      aiDisabledReason: "disabled by --no-ai",
    } as any)
    return { verdict: env.verdict, env }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
