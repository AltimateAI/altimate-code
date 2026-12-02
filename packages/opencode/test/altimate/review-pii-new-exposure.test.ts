import { describe, test, expect } from "bun:test"
import { rawRelationsMatch } from "../../src/altimate/review/rule-catalog"
import { runReview, DEFAULT_RUBRIC, DEFAULT_REVIEW_CONFIG, type ReviewRunner, type ChangedFile } from "../../src/altimate/review"

// The PII check reports only columns a change NEWLY exposes, and is one-sided:
// when it cannot tell, it reports. Three shapes it used to wave through:
//  1. a UNION branch that computes PII under a name the first branch already had;
//  2. a schema-only source swap, read as a dev/prod environment difference;
//  3. no compiled base, but the raw base provably lacks the output name.

const base: ReviewRunner = {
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
  async detectPii() {
    return { columns: [] }
  },
} as any
// Output names a PII source column reaches: its aliases, else the column itself.
const outputNames = (sql: string, col: string): string[] => {
  const aliases = [...sql.matchAll(new RegExp(`\\b${col}\\s+as\\s+(\\w+)`, "gi"))].map((m) => m[1])
  if (aliases.length) return aliases
  return new RegExp(`\\b${col}\\b`, "i").test(sql) ? [col] : []
}
const piiRunner = (cols: string[], classify: ReviewRunner["classifyPii"] = async () => []): ReviewRunner => ({
  ...base,
  async detectPii(sql: string) {
    return { columns: [...new Set(cols.flatMap((c) => outputNames(sql, c)))] }
  },
  async columnLineage(sql: string) {
    return ["customer_id", ...cols].flatMap((c) => outputNames(sql, c).map((target) => ({ source: `customers.${c}`, target })))
  },
  classifyPii: classify,
})
const classifyAll = (re: RegExp) => async (cols: string[]) =>
  cols.map((c) => ({ column: c, classification: re.test(c) ? "PII" : "none", confidence: re.test(c) ? 0.95 : 0.1 }))
const P = "models/marts/m.sql"
const run = async (o: {
  head: string
  base: string
  diff: string
  reviewers: string[]
  runner: ReviewRunner
  compiled?: (side: "old" | "new") => string | undefined
}) => {
  const env = await runReview({
    changedFiles: [{ path: P, status: "modified", diff: o.diff } as ChangedFile],
    config: { ...DEFAULT_REVIEW_CONFIG, reviewers: o.reviewers },
    rubric: DEFAULT_RUBRIC,
    mode: "gate",
    runner: o.runner,
    getContent: async (_f: string, side: "old" | "new") => (side === "new" ? o.head : o.base),
    getCompiled: o.compiled ? async (_f: string, side: "old" | "new") => o.compiled!(side) : undefined,
  })
  const pii = env.findings.filter((f) => f.category === "pii_exposure")
  return {
    verdict: env.verdict,
    pii,
    critical: pii.some((f) => f.severity === "critical"),
  }
}
const REVIEWER_SETS = [["pii_exposure", "dbt_patterns"], ["pii_exposure"], []]
const expectBlocks = (r: Awaited<ReturnType<typeof run>>, label: unknown) =>
  expect({ label, verdict: r.verdict, critical: r.critical }).toEqual({ label, verdict: "REQUEST_CHANGES", critical: true })
const expectQuiet = (r: Awaited<ReturnType<typeof run>>, label: unknown) =>
  expect({ label, pii: r.pii.map((f) => f.title), blocks: r.verdict === "REQUEST_CHANGES" }).toEqual({ label, pii: [], blocks: false })

describe("1: a UNION branch that computes PII under a name the first branch had", () => {
  const baseSql = "select customer_id, email from customers"
  const runner = () => piiRunner(["email"])

  test("`lower(ssn) as email` in a new branch is new exposure", async () => {
    const head = `${baseSql}\nunion all\nselect customer_id, lower(ssn) as email from secrets`
    for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"]]) {
      const r = await run({ base: baseSql, head, diff: "+union all\n+select customer_id, lower(ssn) as email from secrets\n", reviewers, runner: runner() })
      expectBlocks(r, reviewers)
      expect(r.pii.some((f) => f.evidence?.tool === "schema.detect_pii")).toBe(true)
    }
  })

  test("a raw `ssn as email` branch still blocks", async () => {
    const head = `${baseSql}\nunion all\nselect customer_id, ssn as email from secrets`
    for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"]])
      expectBlocks(await run({ base: baseSql, head, diff: "+union all\n+select customer_id, ssn as email from secrets\n", reviewers, runner: runner() }), reviewers)
  })

  test("a branch over the same source column is not new", async () => {
    for (const branch of ["select customer_id, email from customers where customer_id < 0", "select customer_id, lower(email) as email from customers"]) {
      const head = `${baseSql}\nunion all\n${branch}`
      for (const reviewers of REVIEWER_SETS) {
        const r = await run({ base: baseSql, head, diff: `+union all\n+${branch}\n`, reviewers, runner: runner() })
        expect({ reviewers, branch, pii: r.pii.map((f) => f.title) }).toEqual({ reviewers, branch, pii: [] })
      }
    }
  })

  test("the same union already in the base is not new", async () => {
    const union = `${baseSql}\nunion all\nselect customer_id, lower(ssn) as email from secrets`
    for (const reviewers of REVIEWER_SETS) {
      const r = await run({ base: union, head: `-- unioned contacts\n${union}`, diff: "+-- unioned contacts\n", reviewers, runner: runner() })
      expect({ reviewers, pii: r.pii.map((f) => f.title) }).toEqual({ reviewers, pii: [] })
    }
  })

  // The base already exposes `email` (raw from `customers`, computed from `s.ssn`).
  const cteUnion = (cte: string, branch = "lower(ssn) as email") =>
    `with s as (\n  select customer_id,\n    ${cte}\n  from secrets\n)\nselect customer_id, email from customers\nunion all\nselect customer_id, ${branch} from s`

  test("an unrelated edit to the CTE a branch reads keeps an already-exposed name quiet", async () => {
    for (const [label, head, diff] of [
      ["new filter", cteUnion("ssn").replace("  from secrets\n", "  from secrets\n  where active\n"), "+  where active\n"],
      ["new column", cteUnion("region,\n    ssn"), "+    region,\n"],
    ])
      for (const reviewers of REVIEWER_SETS) {
        const r = await run({ base: cteUnion("ssn"), head, diff, reviewers, runner: runner() })
        expectQuiet(r, { label, reviewers })
      }
  })

  test("unmasking the column a branch computes the name from is new exposure", async () => {
    // In the branch itself, and inside the CTE it reads.
    const cases = [
      { base: cteUnion("ssn", "md5(ssn) as email"), head: cteUnion("ssn", "lower(ssn) as email"), diff: "-select customer_id, md5(ssn) as email from s\n+select customer_id, lower(ssn) as email from s\n" },
      { base: cteUnion("md5(ssn) as ssn"), head: cteUnion("ssn"), diff: "-    md5(ssn) as ssn\n+    ssn\n" },
    ]
    for (const c of cases)
      for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"]])
        expectBlocks(await run({ ...c, reviewers, runner: runner() }), { diff: c.diff, reviewers })
  })
})

describe("2: a schema-only source swap is a different table unless the raw code names it the same way", () => {
  const runner = () => piiRunner(["ssn"])

  test("a literal `masked.customers` → `raw.customers` swap is new exposure", async () => {
    const b = "select customer_id, ssn from masked.customers"
    const h = "select customer_id, ssn from raw.customers"
    for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"]])
      expectBlocks(await run({ base: b, head: h, diff: `-${b}\n+${h}\n`, reviewers, runner: runner() }), reviewers)
  })

  test("`source('masked', …)` → `source('raw', …)` is new exposure", async () => {
    const raw = (schema: string) => `select customer_id,\n  ssn\nfrom {{ source('${schema}', 'customers') }}`
    const compiled = (side: "old" | "new") => `select customer_id,\n  ssn\nfrom analytics.${side === "old" ? "masked" : "raw"}.customers`
    for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"]])
      expectBlocks(
        await run({
          base: raw("masked"),
          head: raw("raw"),
          diff: "-from {{ source('masked', 'customers') }}\n+from {{ source('raw', 'customers') }}\n",
          reviewers,
          runner: runner(),
          compiled,
        }),
        reviewers,
      )
  })

  test("the same `ref` compiled into another schema stays quiet", async () => {
    const b = "select customer_id,\n  ssn\nfrom {{ ref('customers') }}"
    const h = b.replace("select customer_id,", "select customer_id, region,")
    const compiled = (side: "old" | "new") =>
      (side === "old" ? b : h).replace("{{ ref('customers') }}", side === "old" ? "prod.customers" : "dev_x.customers")
    for (const reviewers of REVIEWER_SETS) {
      const r = await run({ base: b, head: h, diff: "-select customer_id,\n+select customer_id, region,\n", reviewers, runner: runner(), compiled })
      expect({ reviewers, pii: r.pii.map((f) => f.title), verdict: r.verdict === "REQUEST_CHANGES" }).toEqual({ reviewers, pii: [], verdict: false })
    }
  })

  // Raw model code on each side, and the compiled SQL with `from` replaced.
  const sides = (rawBase: string, rawHead: string, fromBase: string, fromHead: string, diff: string) => ({
    base: `select customer_id,\n  ssn\nfrom ${rawBase}`,
    head: `select customer_id, region,\n  ssn\nfrom ${rawHead}`,
    compiled: (side: "old" | "new") =>
      side === "old" ? `select customer_id,\n  ssn\nfrom ${fromBase}` : `select customer_id, region,\n  ssn\nfrom ${fromHead}`,
    diff: `-select customer_id,\n+select customer_id, region,\n${diff}`,
  })

  test("the same `ref` to a model compiled under another name (alias, version) stays quiet across environments", async () => {
    const cases = {
      alias: sides("{{ ref('customers') }}", "{{ ref('customers') }}", "analytics.dbt_prod.customers_v2", "analytics.dbt_ci_42.customers_v2", ""),
      version: sides("{{ ref('customers', v=2) }}", "{{ ref('customers', v=2) }}", "dbt_prod.customers_v2", "dbt_ci.customers_v2", ""),
    }
    for (const [label, c] of Object.entries(cases))
      for (const reviewers of REVIEWER_SETS) expectQuiet(await run({ ...c, reviewers, runner: runner() }), { label, reviewers })
  })

  test("a reformatted `ref` call is the same relation", async () => {
    const cases = {
      quotes: sides("{{ ref('customers') }}", '{{ ref("customers") }}', "dbt_prod.customers", "dbt_ci.customers", "-from {{ ref('customers') }}\n+from {{ ref(\"customers\") }}\n"),
      spacing: sides("{{ ref('customers') }}", "{{ref( 'customers' )}}", "dbt_prod.customers", "dbt_ci.customers", "-from {{ ref('customers') }}\n+from {{ref( 'customers' )}}\n"),
      "quotes, aliased model": sides("{{ ref('customers') }}", '{{ ref("customers") }}', "dbt_prod.customers_v2", "dbt_ci.customers_v2", "-from {{ ref('customers') }}\n+from {{ ref(\"customers\") }}\n"),
    }
    for (const [label, c] of Object.entries(cases))
      for (const reviewers of REVIEWER_SETS) expectQuiet(await run({ ...c, reviewers, runner: runner() }), { label, reviewers })
  })

  test("a compiled name no unchanged relation call explains is a different table", async () => {
    const cases = {
      // Two different models aliased to the same table name.
      "another ref, same alias": sides("{{ ref('masked_customers') }}", "{{ ref('raw_customers') }}", "analytics.masked.customers", "analytics.dbt_ci.customers", "-x\n+y\n"),
      // One-sided: `customers_v2` is tied to no unchanged call once another relation call changed.
      "aliased, another ref changed": sides(
        "{{ ref('customers') }} c join {{ ref('orders') }} o on true",
        "{{ ref('customers') }} c join {{ ref('orders_v2') }} o on true",
        "dbt_prod.customers_v2 c join dbt_prod.orders o on true",
        "dbt_ci.customers_v2 c join dbt_ci.orders_v2 o on true",
        "-x\n+y\n",
      ),
    }
    for (const [label, c] of Object.entries(cases))
      for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"]]) expectBlocks(await run({ ...c, reviewers, runner: runner() }), { label, reviewers })
  })

  test("a macro that emits the whole query proves no relation unchanged", () => {
    // The parser lists no relation for either side, so "nothing changed" would be vacuous.
    expect(rawRelationsMatch("{{ customer_rows('masked') }}", "{{ customer_rows('raw') }}")("customers")).toBe(false)
    expect(rawRelationsMatch("{{ customer_rows('masked') }}", "{{ customer_rows('masked') }}")("customers")).toBe(false)
    // A fully read model whose calls are unchanged still explains an aliased name.
    const same = "select id from {{ ref('customers', v=2) }}"
    expect(rawRelationsMatch(same, same)("customers_v2")).toBe(true)
  })

  test("a swapped Jinja prefix is a different table, whatever its length", async () => {
    const cases = {
      "same length": sides("{{ var('masked') }}.customers", "{{ var('raw_db') }}.customers", "analytics.pii_masked.customers", "analytics.pii_raw.customers", "-x\n+y\n"),
      "other length": sides("{{ var('masked') }}.customers", "{{ var('rawdata') }}.customers", "analytics.pii_masked.customers", "analytics.pii_raw.customers", "-x\n+y\n"),
    }
    for (const [label, c] of Object.entries(cases))
      for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"]]) expectBlocks(await run({ ...c, reviewers, runner: runner() }), { label, reviewers })
    // The same Jinja prefix compiled into another schema is an environment change.
    const same = sides("{{ var('db') }}.customers", "{{ var('db') }}.customers", "analytics.pii_masked.customers", "analytics.dbt_ci.customers", "")
    for (const reviewers of REVIEWER_SETS) expectQuiet(await run({ ...same, reviewers, runner: runner() }), reviewers)
  })

  test("quoted relation names that differ only in case are different tables", async () => {
    const c = sides('{{ var(\'db\') }}."Customers"', '{{ var(\'db\') }}."customers"', 'analytics.prod."Customers"', 'analytics.dbt_ci."customers"', "-x\n+y\n")
    for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"]]) expectBlocks(await run({ ...c, reviewers, runner: runner() }), reviewers)
  })

  test("without a compile step, an unqualified name qualified in the head is reported", async () => {
    // `customers` resolves through the search path, so `analytics.customers` may be another table.
    const b = "select customer_id,\n  ssn\nfrom customers"
    const h = "select customer_id,\n  ssn\nfrom analytics.customers"
    for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"]])
      expectBlocks(await run({ base: b, head: h, diff: "-from customers\n+from analytics.customers\n", reviewers, runner: runner() }), reviewers)
  })
})

describe("3: without a compiled base, a column the raw base provably lacks blocks", () => {
  const ref = "{{ ref('stg_customers') }}"
  const compiledHead = (h: string) => (side: "old" | "new") => (side === "new" ? h.replace(ref, "analytics.stg_customers") : undefined)

  for (const col of ["email", "national_id", "iban"]) {
    test(`\`${col}\` added over a raw base that lacks it is new exposure`, async () => {
      const b = `select customer_id\nfrom ${ref}`
      const h = `select customer_id,\n  ${col}\nfrom ${ref}`
      for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"], []])
        expectBlocks(
          await run({ base: b, head: h, diff: `+  ${col}\n`, reviewers, runner: piiRunner([col], classifyAll(new RegExp(col))), compiled: compiledHead(h) }),
          { col, reviewers },
        )
    })
  }

  test("a raw base that may expose the column keeps it a non-blocking warning", async () => {
    const h = `select customer_id,\n  email\nfrom ${ref}`
    const bases = {
      star: `select *\nfrom ${ref}`,
      names: `select customer_id\nfrom ${ref}\nwhere email is not null`,
      macro: `select {{ dbt_utils.star(ref('stg_customers'), except=['customer_id']) }}, customer_id\nfrom ${ref}`,
    }
    for (const [kind, b] of Object.entries(bases))
      for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"], []]) {
        const r = await run({ base: b, head: h, diff: "+  email\n", reviewers, runner: piiRunner(["email"], classifyAll(/email/)), compiled: compiledHead(h) })
        expect({ kind, reviewers, reported: r.pii.length > 0, critical: r.critical, verdict: r.verdict }).toEqual({
          kind,
          reviewers,
          reported: true,
          critical: false,
          verdict: "COMMENT",
        })
        expect(r.pii.every((f) => f.confidence === "unknown")).toBe(true)
      }
  })

  test("a dynamic projection in the raw base (`COLUMNS(…)`, `* like`) leaves the column undecided", async () => {
    const h = `select customer_id,\n  email\nfrom ${ref}`
    const bases = {
      regex: `select customer_id, COLUMNS('^e')\nfrom ${ref}`,
      // No select list: every column is selected.
      table: `table ${ref}`,
      fromFirst: `from ${ref}`,
      lambda: `select customer_id, columns(c -> c like 'e%')\nfrom ${ref}`,
      all: `select columns(*)\nfrom ${ref}`,
      like: `select * like 'e%'\nfrom ${ref}`,
    }
    for (const [kind, b] of Object.entries(bases))
      for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"], []]) {
        const r = await run({ base: b, head: h, diff: "+  email\n", reviewers, runner: piiRunner(["email"], classifyAll(/email/)), compiled: compiledHead(h) })
        expect({ kind, reviewers, reported: r.pii.length > 0, critical: r.critical, unknown: r.pii.every((f) => f.confidence === "unknown") }).toEqual({
          kind,
          reviewers,
          reported: true,
          critical: false,
          unknown: true,
        })
      }
  })

  test("a column proven new is reported once: the regex twins defer to the engine finding", async () => {
    const b = `select customer_id\nfrom ${ref}`
    for (const col of ["ssn", "email"])
      for (const classify of [classifyAll(new RegExp(col)), undefined]) {
        const h = `select customer_id,\n  ${col}\nfrom ${ref}`
        for (const reviewers of [["pii_exposure", "dbt_patterns"], []]) {
          const r = await run({ base: b, head: h, diff: `+  ${col}\n`, reviewers, runner: piiRunner([col], classify), compiled: compiledHead(h) })
          const label = { col, classified: !!classify, reviewers }
          expectBlocks(r, label)
          expect({ label, findings: r.pii.map((f) => `${f.severity}/${f.evidence?.tool}`) }).toEqual({
            label,
            findings: [`critical/${classify ? "altimate_core.classify_pii" : "schema.detect_pii"}`],
          })
        }
      }
  })

  test("a regex twin for a column no engine lane reported is kept, and blocks when proven new", async () => {
    // Only the pattern lanes run with a classifier that misses `ssn`.
    const b = `select customer_id\nfrom ${ref}`
    const h = `select customer_id,\n  ssn\nfrom ${ref}`
    const r = await run({ base: b, head: h, diff: "+  ssn\n", reviewers: ["dbt_patterns"], runner: piiRunner(["ssn"]), compiled: compiledHead(h) })
    expectBlocks(r, "twin")
    expect(r.pii.some((f) => f.evidence?.tool === "dbt-patterns" && f.severity === "critical")).toBe(true)
  })

  test("a renamed output (`email as contact`) is reported: the base never named `contact`", async () => {
    // The proof is about the output name the base would need to expose. The raw
    // base names only `email`, so it cannot have exposed `contact`; without a
    // compiled base nothing shows `contact` carries the same values, so the
    // one-sided answer is to report it.
    const b = `select customer_id,\n  email\nfrom ${ref}`
    const h = `select customer_id,\n  email as contact\nfrom ${ref}`
    for (const reviewers of [["pii_exposure"], []])
      expectBlocks(
        await run({ base: b, head: h, diff: "-  email\n+  email as contact\n", reviewers, runner: piiRunner(["email"], classifyAll(/email|contact/)), compiled: compiledHead(h) }),
        reviewers,
      )
  })
})
