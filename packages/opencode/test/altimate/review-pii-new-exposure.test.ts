import { describe, test, expect } from "bun:test"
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
