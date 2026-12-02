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
  /** Other files the pull request changes (a `sources.yml`, say), with their content. */
  others?: Array<ChangedFile & { content?: { old?: string; new?: string } }>
  rubric?: typeof DEFAULT_RUBRIC
}) => {
  const env = await runReview({
    changedFiles: [{ path: P, status: "modified", diff: o.diff } as ChangedFile, ...(o.others ?? [])],
    config: { ...DEFAULT_REVIEW_CONFIG, reviewers: o.reviewers },
    rubric: o.rubric ?? DEFAULT_RUBRIC,
    mode: "gate",
    runner: o.runner,
    getContent: async (f: string, side: "old" | "new") =>
      f === P ? (side === "new" ? o.head : o.base) : o.others?.find((x) => x.path === f)?.content?.[side],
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

  test("a macro that emits the whole query proves no relation unchanged, or changed", () => {
    // The parser lists no relation for either side: its Jinja may only emit the
    // select list, so neither "nothing changed" nor "replaced" can be told.
    expect(rawRelationsMatch("{{ customer_rows('masked') }}", "{{ customer_rows('raw') }}")("customers")).toBe("unknown")
    expect(rawRelationsMatch("{{ customer_rows('masked') }}", "{{ customer_rows('masked') }}")("customers")).toBe("unknown")
    // A fully read model whose calls are unchanged still explains an aliased name.
    const same = "select id from {{ ref('customers', v=2) }}"
    expect(rawRelationsMatch(same, same)("customers_v2")).toBe("same")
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

  test("a renamed output (`email as contact`) over a base that names `email` is undecided, never a block", async () => {
    // The base never named `contact`, but it names the column `contact` reads:
    // it may already expose those values, so the rename proves nothing new.
    const b = `select customer_id,\n  email\nfrom ${ref}`
    const h = `select customer_id,\n  email as contact\nfrom ${ref}`
    for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"], []]) {
      const r = await run({ base: b, head: h, diff: "-  email\n+  email as contact\n", reviewers, runner: piiRunner(["email"], classifyAll(/email|contact/)), compiled: compiledHead(h) })
      expect({ reviewers, critical: r.critical, blocks: r.verdict === "REQUEST_CHANGES" }).toEqual({ reviewers, critical: false, blocks: false })
    }
  })

  test("a new output under another name (`email as contact`) over a base that names neither blocks", async () => {
    const b = `select customer_id,\n  region\nfrom ${ref}`
    const h = `select customer_id,\n  region,\n  email as contact\nfrom ${ref}`
    for (const reviewers of [["pii_exposure"], []])
      expectBlocks(
        await run({ base: b, head: h, diff: "+  email as contact\n", reviewers, runner: piiRunner(["email"], classifyAll(/email|contact/)), compiled: compiledHead(h) }),
        reviewers,
      )
  })
})

// Undecided: reported as a warning of unknown confidence, which never blocks.
const expectUndecided = (r: Awaited<ReturnType<typeof run>>, label: unknown) =>
  expect({
    label,
    reported: r.pii.length > 0,
    critical: r.critical,
    blocks: r.verdict === "REQUEST_CHANGES",
    unknown: r.pii.every((f) => f.confidence === "unknown"),
    // A warning, so `severityThreshold: warning` still shows it.
    warning: r.pii.every((f) => f.severity === "warning"),
  }).toEqual({ label, reported: true, critical: false, blocks: false, unknown: true, warning: true })

describe("lineage follows each read to its own source", () => {
  test("editing a joined CTE the branch does not read keeps an already-exposed name quiet", async () => {
    // `s` and `d` both expose `email`; the branch reads `s.email` only.
    const sql = (d: string) =>
      `with s as (select email from secrets),\n     d as (select ${d} as email from other)\nselect email from customers\nunion all\nselect lower(s.email) as email from s cross join d`
    for (const reviewers of REVIEWER_SETS)
      expectQuiet(
        await run({ base: sql("md5(email)"), head: sql("email"), diff: "-     d as (select md5(email) as email from other)\n+     d as (select email as email from other)\n", reviewers, runner: piiRunner(["email"]) }),
        reviewers,
      )
  })

  test("unmasking the CTE a qualified read names is still new exposure", async () => {
    const sql = (s: string) =>
      `with s as (select ${s} as email from secrets),\n     d as (select email from other)\nselect email from customers\nunion all\nselect lower(s.email) as email from s cross join d`
    for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"]])
      expectBlocks(
        await run({ base: sql("md5(email)"), head: sql("email"), diff: "-with s as (select md5(email) as email from secrets),\n+with s as (select email as email from secrets),\n", reviewers, runner: piiRunner(["email"]) }),
        reviewers,
      )
  })
})

describe("only the final query's explicit projection proves a column absent", () => {
  const ref = "{{ ref('stg_customers') }}"
  const h = `select customer_id,\n  email\nfrom ${ref}`
  const compiledHead = (side: "old" | "new") => (side === "new" ? h.replace(ref, "analytics.stg_customers") : undefined)

  test("a base whose final query selects every column, or a whole row or struct, leaves the column undecided", async () => {
    const bases = {
      "CTE then table": `with unused as (select customer_id from ${ref})\ntable ${ref}`,
      "CTE then FROM-only": `with unused as (select customer_id from ${ref})\nfrom ${ref}`,
      unnest: `select unnest(payload)\nfrom ${ref}`,
      "whole row": `select c\nfrom ${ref} c`,
      "row as JSON": `select to_json(t) as payload\nfrom ${ref} t`,
    }
    for (const [kind, b] of Object.entries(bases))
      for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"], []])
        expectUndecided(
          await run({ base: b, head: h, diff: "+  email\n", reviewers, runner: piiRunner(["email"], classifyAll(/email/)), compiled: compiledHead }),
          { kind, reviewers },
        )
  })

  test("a quoted identifier or dollar-quoted string holding `--` does not hide a mention", async () => {
    const bases = {
      backtick: `select customer_id, \`a--b\`.email\nfrom ${ref} as \`a--b\``,
      dollar: `select customer_id, $q$--$q$ || email as note\nfrom ${ref}`,
    }
    for (const [kind, b] of Object.entries(bases))
      for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"], []])
        expectUndecided(
          await run({ base: b, head: h, diff: "+  email\n", reviewers, runner: piiRunner(["email"], classifyAll(/email/)), compiled: compiledHead }),
          { kind, reviewers },
        )
  })
})

describe("a prefix difference the raw code cannot explain is undecided", () => {
  const runner = () => piiRunner(["ssn"])
  const compiledFrom = (b: string, h: string, fromBase: string, fromHead: string) => (side: "old" | "new") =>
    side === "old" ? b.replace(/\{\{ source\('crm', 'cust'\) \}\}|\{\{ ref\('customers'\) \}\}/, fromBase) : h.replace(/\{\{ source\('crm', 'cust'\) \}\}|\{\{ ref\('customers'\) \}\}/, fromHead).replace("{{ ref('regions') }}", "analytics.dbt_ci.regions")

  test("a source with `identifier:` plus an added join, across environments", async () => {
    // `cust` compiles to `customers` (`identifier:`), so the compiled name is tied to no call.
    const b = "select c.customer_id,\n  c.ssn\nfrom {{ source('crm', 'cust') }} c"
    const h = "select c.customer_id, r.region,\n  c.ssn\nfrom {{ source('crm', 'cust') }} c\njoin {{ ref('regions') }} r on r.id = c.region_id"
    const compiled = compiledFrom(b, h, "analytics.dbt_prod.customers", "analytics.dbt_ci.customers")
    for (const reviewers of REVIEWER_SETS)
      expectUndecided(await run({ base: b, head: h, diff: "+join {{ ref('regions') }} r on r.id = c.region_id\n", reviewers, runner: runner(), compiled }), reviewers)
  })

  test("an unmodelled raw parse with no relation change, across environments", async () => {
    // Two Jinja alternatives of one body: the parser does not model the raw query.
    const alt = (cols: string) =>
      `{% if var('full', false) %}\nselect ${cols}\nfrom {{ ref('customers') }}\n{% else %}\nselect ${cols}\nfrom {{ ref('customers') }}\nwhere active\n{% endif %}`
    const b = alt("customer_id,\n  ssn")
    const h = alt("customer_id, region,\n  ssn")
    const compiled = (side: "old" | "new") =>
      side === "old" ? "select customer_id,\n  ssn\nfrom analytics.dbt_prod.customers_v2" : "select customer_id, region,\n  ssn\nfrom analytics.dbt_ci.customers_v2"
    for (const reviewers of REVIEWER_SETS)
      expectUndecided(await run({ base: b, head: h, diff: "-select customer_id,\n+select customer_id, region,\n", reviewers, runner: runner(), compiled }), reviewers)
  })

  test("`version=` and `v=` name the same model version", () => {
    expect(rawRelationsMatch("select id from {{ ref('customers', version=2) }}", "select id from {{ ref('customers', v=2) }}")("customers_v2")).toBe("same")
  })

  test("a schema swap made in `sources.yml` is undecided when the pull request edits it", async () => {
    const b = "select customer_id,\n  ssn\nfrom {{ source('crm', 'customers') }}"
    const h = b.replace("select customer_id,", "select customer_id, region,")
    const compiled = (side: "old" | "new") =>
      (side === "old" ? b : h).replace("{{ source('crm', 'customers') }}", `analytics.${side === "old" ? "masked" : "raw"}.customers`)
    const yml = (diff: string) => [{ path: "models/staging/sources.yml", status: "modified", diff } as ChangedFile]
    const diff = "-select customer_id,\n+select customer_id, region,\n"
    for (const reviewers of REVIEWER_SETS) {
      expectUndecided(
        await run({ base: b, head: h, diff, reviewers, runner: runner(), compiled, others: yml("@@ -3,1 +3,1 @@\n-    schema: masked\n+    schema: raw\n") }),
        reviewers,
      )
      // A `sources.yml` edit that moves no relation leaves the environment difference quiet.
      expectQuiet(await run({ base: b, head: h, diff, reviewers, runner: runner(), compiled, others: yml("@@ -5,1 +5,1 @@\n-    description: old\n+    description: new\n") }), reviewers)
    }
  })
})

describe("a later UNION branch after a first-branch `*`", () => {
  test("`lower(email)` from another table in a branch after `select * from c` is new exposure", async () => {
    const b = "with c as (select email from customers)\nselect * from c"
    const h = `${b}\nunion all\nselect lower(email) as email from secrets`
    for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"]])
      expectBlocks(await run({ base: b, head: h, diff: "+union all\n+select lower(email) as email from secrets\n", reviewers, runner: piiRunner(["email"]) }), reviewers)
  })

  const cte = "with c as (select id, email from customers)\n"
  test("an identical branch after a `*` over a CTE is not new exposure", async () => {
    const b = `${cte}select * from c`
    const h = `${b}\nunion all\nselect id, email from customers`
    for (const reviewers of REVIEWER_SETS)
      expectQuiet(await run({ base: b, head: h, diff: "+union all\n+select id, email from customers\n", reviewers, runner: piiRunner(["email"]) }), reviewers)
  })

  test("a later branch maps through the `*`'s columns: `select *, 'web' as channel from c`", async () => {
    const b = `${cte}select *, 'web' as channel from c`
    // Position 1 is `email` (the second column of `c`), not `channel`.
    const same = `${b}\nunion all\nselect id, email, 'web' from customers`
    for (const reviewers of REVIEWER_SETS)
      expectQuiet(await run({ base: b, head: same, diff: "+union all\n+select id, email, 'web' from customers\n", reviewers, runner: piiRunner(["email"]) }), reviewers)
    const computed = `${b}\nunion all\nselect id, lower(ssn), 'web' from secrets`
    for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"]])
      expectBlocks(await run({ base: b, head: computed, diff: "+union all\n+select id, lower(ssn), 'web' from secrets\n", reviewers, runner: piiRunner(["email"]) }), reviewers)
  })

  test("after a `*` over a table, a later branch keeps its position mapping", async () => {
    // The table's columns are unknown, so `lower(ssn)` is placed at its position
    // among the select items (under `email`), as before: never attached to every
    // output, so an identical branch stays quiet.
    const b = "select c.*, 'internal' as email from customers c"
    const h = `${b}\nunion all\nselect id, lower(ssn) from secrets`
    for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"]])
      expectBlocks(await run({ base: b, head: h, diff: "+union all\n+select id, lower(ssn) from secrets\n", reviewers, runner: piiRunner(["email"]) }), reviewers)
    const star = "select * from customers"
    const same = `${star}\nunion all\nselect * from customers`
    for (const reviewers of REVIEWER_SETS)
      expectQuiet(await run({ base: star, head: same, diff: "+union all\n+select * from customers\n", reviewers, runner: piiRunner(["email"]) }), reviewers)
  })

  test("swapping which table each computation reads is new exposure", async () => {
    // `email` stays raw from `customers`; `a`'s email is no longer hashed.
    const sql = (fa: string, fb: string) =>
      `select email from customers\nunion all\nselect ${fa}(email) as email from a\nunion all\nselect ${fb}(email) as email from b`
    const diff = "-select md5(email) as email from a\n+select lower(email) as email from a\n-select lower(email) as email from b\n+select md5(email) as email from b\n"
    for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"]])
      expectBlocks(await run({ base: sql("md5", "lower"), head: sql("lower", "md5"), diff, reviewers, runner: piiRunner(["email"]) }), reviewers)
    // The same branches compiled into another environment are not.
    const compiled = (side: "old" | "new") =>
      sql("md5", "lower").replace(/from (customers|a|b)\b/g, `from ${side === "old" ? "dbt_prod" : "dbt_ci_42"}.$1`)
    const raw = sql("md5", "lower").replace(/from (customers|a|b)\b/g, "from {{ ref('$1') }}")
    const head = raw.replace("select email from", "select email\nfrom")
    for (const reviewers of REVIEWER_SETS)
      expectQuiet(await run({ base: raw, head, diff: "-select email from\n+select email\n+from\n", reviewers, runner: piiRunner(["email"]), compiled }), reviewers)
  })
})

describe("the same table across environments when the compiled name is tied to no `ref` call", () => {
  const runner = () => piiRunner(["ssn"])
  // `customers` compiles to `customers_v2` (a version), so no raw call names it.
  const joined = "select c.id, c.ssn, r.region\nfrom {{ ref('customers', v=2) }} c\njoin {{ ref('regions') }} r on r.id = c.region_id"
  const compiled = (b: string, h: string) => (side: "old" | "new") =>
    (side === "old" ? b : h)
      .replace("{{ ref('customers', v=2) }}", side === "old" ? "analytics.dbt_prod.customers_v2" : "analytics.dbt_ci_42.customers_v2")
      .replace(/\{\{ ref\('(\w+)'\) \}\}/g, `analytics.${side === "old" ? "dbt_prod" : "dbt_ci_42"}.$1`)

  test("removing a join is not a swap", async () => {
    const h = "select c.id, c.ssn\nfrom {{ ref('customers', v=2) }} c"
    for (const reviewers of REVIEWER_SETS)
      expectQuiet(
        await run({ base: joined, head: h, diff: "-select c.id, c.ssn, r.region\n+select c.id, c.ssn\n-join {{ ref('regions') }} r on r.id = c.region_id\n", reviewers, runner: runner(), compiled: compiled(joined, h) }),
        reviewers,
      )
    expect(rawRelationsMatch(joined, h)("customers_v2")).toBe("same")
  })

  test("replacing an unrelated join still blocks (the documented trade-off)", async () => {
    // The `customers_v2` read cannot be told from the replaced relation, so the
    // one-sided answer is a different table.
    const h = joined.replace("{{ ref('regions') }} r", "{{ ref('regions_v3') }} r")
    for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"]])
      expectBlocks(
        await run({ base: joined, head: h, diff: "-join {{ ref('regions') }} r on r.id = c.region_id\n+join {{ ref('regions_v3') }} r on r.id = c.region_id\n", reviewers, runner: runner(), compiled: compiled(joined, h) }),
        reviewers,
      )
  })

  test("a `config()` or select-list Jinja edit on an incomplete parse is no evidence of a swap", () => {
    const alt = (cfg: string, col: string) =>
      `{{ config(materialized='${cfg}') }}\n{% if var('full', false) %}\nselect id, ${col}\nfrom {{ ref('customers', v=2) }}\n{% else %}\nselect id, ${col}\nfrom {{ ref('customers', v=2) }}\nwhere active\n{% endif %}`
    expect(rawRelationsMatch(alt("view", "ssn"), alt("table", "ssn"))("customers_v2")).toBe("unknown")
    // A Jinja relation that is not a `ref`/`source` leaves the parse incomplete.
    const joined = (col: string) => `select c.id, ${col}\nfrom {{ ref('customers', v=2) }} c\njoin {{ lookup_table() }} l on l.id = c.id`
    expect(rawRelationsMatch(joined("c.ssn"), joined("{{ mask('c.ssn') }} as ssn"))("customers_v2")).toBe("unknown")
    // A whole-query macro lists no relation: no edit beside or in it is evidence either way.
    expect(rawRelationsMatch("{{ config(materialized='view') }}\n{{ customer_rows('masked') }}", "{{ config(materialized='table') }}\n{{ customer_rows('masked') }}")("customers")).toBe("unknown")
    expect(rawRelationsMatch("{{ customer_rows('masked') }}", "{{ customer_rows('raw') }}")("customers")).toBe("unknown")
  })

  test("two different relations with one unqualified table name are undecided", async () => {
    const sql = (q: string) =>
      `select ${q}.id, ${q}.ssn\nfrom {{ source('crm', 'customers') }} a\njoin {{ source('erp', 'customers') }} b on a.id = b.id`
    expect(rawRelationsMatch(sql("a"), sql("b"))("customers")).toBe("unknown")
    const compiledSide = (side: "old" | "new") =>
      side === "old"
        ? "select a.id, a.ssn\nfrom analytics.crm_prod.customers a\njoin analytics.erp_prod.customers b on a.id = b.id"
        : "select b.id, b.ssn\nfrom analytics.crm_ci.customers a\njoin analytics.erp_ci.customers b on a.id = b.id"
    for (const reviewers of REVIEWER_SETS)
      expectUndecided(
        await run({ base: sql("a"), head: sql("b"), diff: "-select a.id, a.ssn\n+select b.id, b.ssn\n", reviewers, runner: runner(), compiled: compiledSide }),
        reviewers,
      )
  })
})

describe("a source YAML edit that may move a `source()`", () => {
  const runner = () => piiRunner(["ssn"])
  const b = "select customer_id,\n  ssn\nfrom {{ source('crm', 'customers') }}"
  const h = b.replace("select customer_id,", "select customer_id, region,")
  const compiled = (side: "old" | "new") =>
    (side === "old" ? b : h).replace("{{ source('crm', 'customers') }}", `analytics.${side === "old" ? "dbt_prod" : "dbt_ci_42"}.customers`)
  const diff = "-select customer_id,\n+select customer_id, region,\n"
  const sourcesYml = "version: 2\nsources:\n  - name: crm\n    schema: raw\n    tables:\n      - name: customers\n"
  const yml = (path: string, ydiff: string | undefined, content?: { old?: string; new?: string }, status = "modified") =>
    [{ path, status, diff: ydiff, content } as ChangedFile & { content?: { old?: string; new?: string } }]

  test("a quoted or flow-style key, or a column-0 list item, counts as an edit", async () => {
    const edits = {
      quoted: '-    "schema": masked\n+    "schema": raw\n',
      single: "-    'database': masked\n+    'database': raw\n",
      flow: "-  - {name: crm, schema: masked}\n+  - {name: crm, schema: raw}\n",
      column0: "-- schema: masked\n+- schema: raw\n",
    }
    for (const [label, ydiff] of Object.entries(edits))
      for (const reviewers of REVIEWER_SETS)
        expectUndecided(
          await run({ base: b, head: h, diff, reviewers, runner: runner(), compiled, others: yml("models/staging/_sources.yml", ydiff, { old: sourcesYml, new: sourcesYml }) }),
          { label, reviewers },
        )
  })

  test("a `schema:` edit outside a source YAML does not", async () => {
    const files = {
      // `dbt_project.yml`'s `sources:` block holds configs, not sources.
      project: yml("dbt_project.yml", "-    +schema: masked\n+    +schema: raw\n-    +schema: a\n+    +schema: b\n", { old: "name: p\nsources:\n  p:\n    +schema: a\n", new: "name: p\nsources:\n  p:\n    +schema: b\n" }),
      ci: yml(".github/workflows/ci.yml", "-      schema: dbt_prod\n+      schema: dbt_ci\n", { old: "jobs:\n", new: "jobs:\n" }),
      schemaYml: yml("models/marts/_models.yml", "-    schema: a\n+    schema: b\n", { old: "version: 2\nmodels:\n", new: "version: 2\nmodels:\n" }),
    }
    for (const [label, others] of Object.entries(files))
      for (const reviewers of REVIEWER_SETS) expectQuiet(await run({ base: b, head: h, diff, reviewers, runner: runner(), compiled, others }), { label, reviewers })
  })

  test("a deleted source YAML, or one whose diff is missing, counts as an edit", async () => {
    const cases = {
      deleted: yml("models/staging/_sources.yml", undefined, { old: sourcesYml }, "deleted"),
      "no diff": yml("models/staging/_sources.yml", undefined, { old: sourcesYml, new: sourcesYml }),
    }
    for (const [label, others] of Object.entries(cases))
      for (const reviewers of REVIEWER_SETS) expectUndecided(await run({ base: b, head: h, diff, reviewers, runner: runner(), compiled, others }), { label, reviewers })
  })
})

describe("absence proof from a raw base", () => {
  test("a Unicode-escaped identifier (`U&\"…\"`) leaves the column undecided", async () => {
    const ref = "{{ ref('stg_customers') }}"
    const h = `select customer_id,\n  email\nfrom ${ref}`
    const b = `select customer_id,\n  value as U&"e\\006Dail"\nfrom ${ref}`
    const compiledHead = (side: "old" | "new") => (side === "new" ? h.replace(ref, "analytics.stg_customers") : undefined)
    for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"], []])
      expectUndecided(
        await run({ base: b, head: h, diff: '-  value as U&"e\\006Dail"\n+  email\n', reviewers, runner: piiRunner(["email"], classifyAll(/email/)), compiled: compiledHead }),
        reviewers,
      )
  })
})

describe("a raw base read through comments and literals", () => {
  const ref = "{{ ref('stg_customers') }}"
  const go = (b: string, h: string, reviewers: string[]) =>
    run({ base: b, head: h, diff: "+  ssn\n", reviewers, runner: piiRunner(["ssn"], classifyAll(/ssn/)), compiled: (side) => (side === "new" ? h.replace(ref, "analytics.stg_customers") : undefined) })
  const shape = (prefix: string, item: string) => [`${prefix}select customer_id,\n  ${item}\nfrom ${ref}`, `${prefix}select customer_id,\n  ${item},\n  ssn\nfrom ${ref}`]

  test("a commented-out line, a block comment with Jinja, a quoted literal or name: a column the base lacks blocks", async () => {
    const cases = {
      "commented-out config": shape("-- {{ config(materialized='table') }}\n", "region"),
      "block comment with a ref": shape("/* depends on {{ ref('x') }} */\n", "region"),
      "Snowflake `//` comment line": shape("// legacy\n", "region"),
      "dollar-quoted literal": shape("", "$$x$$ as tag"),
      "backslash-escaped quote": shape("", "'it\\'s' as tag"),
      "parentheses in a quoted name": shape("", '"total (usd)"'),
    }
    for (const [label, [b, h]] of Object.entries(cases))
      for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"], []]) expectBlocks(await go(b, h, reviewers), { label, reviewers })
  })

  test("a base the parser does not read fully stays undecided", async () => {
    const cases = {
      "CTE column list": [`with x(customer_id, region) as (select customer_id, region from ${ref})\nselect customer_id,\n  region\nfrom x`, `with x(customer_id, region) as (select customer_id, region from ${ref})\nselect customer_id,\n  region,\n  ssn\nfrom x`],
      "integer division `//`": shape("", "age // 10 as decade"),
      "parenthesised union": [`(select customer_id,\n  region\nfrom ${ref})\nunion all\n(select customer_id, region from {{ ref('leads') }})`, `(select customer_id,\n  region,\n  ssn\nfrom ${ref})\nunion all\n(select customer_id, region, ssn from {{ ref('leads') }})`],
      // `region` may be the whole row of the model `region`.
      "column named like its unaliased ref": [`select customer_id,\n  region\nfrom {{ ref('region') }}`, `select customer_id,\n  region,\n  ssn\nfrom {{ ref('region') }}`],
    }
    for (const [label, [b, h]] of Object.entries(cases))
      for (const reviewers of [["pii_exposure"], []]) expectUndecided(await go(b, h, reviewers), { label, reviewers })
  })
})

describe("relation texts: only a replacement is a swap", () => {
  const STG = "{{ ref('stg_customers') }}"
  const one = `select c.customer_id, c.email\nfrom ${STG} c`
  const two = `${one}\nleft join {{ source('crm', 'stg_customers') }} s on s.customer_id = c.customer_id`

  test("adding or removing a second relation with the same table name is undecided", () => {
    expect(rawRelationsMatch(one, two)("stg_customers")).toBe("unknown")
    expect(rawRelationsMatch(two, one)("stg_customers")).toBe("unknown")
    // Every text replaced is a swap.
    expect(rawRelationsMatch(one, `select c.customer_id, c.email\nfrom {{ source('crm', 'stg_customers') }} c`)("stg_customers")).toBe("different")
  })

  test("a package argument on a ref is undecided, a version change is a swap", () => {
    const pkg = one.replace(STG, "{{ ref('core', 'stg_customers') }}")
    expect(rawRelationsMatch(one, pkg)("stg_customers")).toBe("unknown")
    expect(rawRelationsMatch(pkg, one)("stg_customers")).toBe("unknown")
    expect(rawRelationsMatch(pkg, pkg.replace("'core'", "'raw_pkg'"))("stg_customers")).toBe("different")
    expect(rawRelationsMatch("select id from {{ ref('customers', v=1) }}", "select id from {{ ref('customers', v=2) }}")("customers")).toBe("different")
  })

  test("a relation built from a changed `{% set %}` variable is a swap", async () => {
    const sql = (v: string) => `{% set s = '${v}' %}\nselect customer_id,\n  ssn\nfrom {{ s }}.customers`
    expect(rawRelationsMatch(sql("masked"), sql("raw"))("customers")).toBe("different")
    expect(rawRelationsMatch(sql("masked"), sql("masked"))("customers")).toBe("same")
    // Another changed variable leaves the relation's Jinja undecided.
    const other = (v: string) => `{% set t = '${v}' %}\n${sql("masked")}`
    expect(rawRelationsMatch(other("a"), other("b"))("customers")).toBe("unknown")
    const compiled = (side: "old" | "new") => `select customer_id,\n  ssn\nfrom analytics.${side === "old" ? "masked" : "raw"}.customers`
    for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"]])
      expectBlocks(await run({ base: sql("masked"), head: sql("raw"), diff: "-{% set s = 'masked' %}\n+{% set s = 'raw' %}\n", reviewers, runner: piiRunner(["ssn"]), compiled }), reviewers)
  })
})

describe("a first-branch `*` over a `using` or `natural` join", () => {
  const ctes = "with a as (select customer_id, region from x), b as (select customer_id, email from y)\n"
  const go = (join: string, branch: string, reviewers: string[]) => {
    const b = `${ctes}select * from a ${join}\nunion all\nselect ${branch.replace("lower(ssn)", "email")} from leads`
    const h = `${ctes}select * from a ${join}\nunion all\nselect ${branch} from secrets`
    return run({ base: b, head: h, diff: `-select ${branch.replace("lower(ssn)", "email")} from leads\n+select ${branch} from secrets\n`, reviewers, runner: piiRunner(["email"]) })
  }

  test("outputs a merged column once, so a later computed branch is undecided", async () => {
    for (const join of ["join b using (customer_id)", "natural join b"])
      for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"]]) expectUndecided(await go(join, "customer_id, region, lower(ssn)", reviewers), { join, reviewers })
  })

  test("an `on` join keeps both columns and still blocks", async () => {
    for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"]])
      expectBlocks(await go("join b on a.customer_id = b.customer_id", "customer_id, region, customer_id, lower(ssn)", reviewers), reviewers)
  })
})

describe("an ephemeral upstream model (a known false block)", () => {
  test("replacing an unrelated ref beside it still blocks: the compiled table is tied to no raw call", async () => {
    // `ref('eph_customers')` compiles to a `__dbt__cte__` CTE reading `raw_customers`, a
    // name the raw code never writes; like an aliased model, it cannot be told from a swap.
    const raw = (orders: string) => `select\n  c.customer_id,\n  c.ssn,\n  o.order_total\nfrom {{ ref('eph_customers') }} c\njoin {{ ref('${orders}') }} o using (customer_id)`
    const compiled = (side: "old" | "new") => {
      const env = side === "old" ? "dbt_prod" : "dbt_ci_42"
      return `with __dbt__cte__eph_customers as (\n  select * from analytics.${env}.raw_customers\n)\n${raw(side === "old" ? "stg_orders" : "int_orders").replace("{{ ref('eph_customers') }}", "__dbt__cte__eph_customers").replace(/\{\{ ref\('(\w+)'\) \}\}/, `analytics.${env}.$1`)}`
    }
    expectBlocks(
      await run({ base: raw("stg_orders"), head: raw("int_orders"), diff: "-join {{ ref('stg_orders') }} o using (customer_id)\n+join {{ ref('int_orders') }} o using (customer_id)\n", reviewers: ["pii_exposure"], runner: piiRunner(["ssn"]), compiled }),
      "ephemeral",
    )
  })
})

describe("how a computation is written does not count, what it computes does", () => {
  const leads = (branch: string) => `select id, email from customers\nunion all\n${branch}`
  const computed = leads("select id, lower(email) as email from leads")

  test("qualifying a computed branch's columns, or adding a non-PII join to it, is not new exposure", async () => {
    const heads = {
      alias: leads("select l.id, lower(l.email) as email from leads l"),
      "table name": leads("select leads.id, lower(leads.email) as email from leads"),
      join: leads("select l.id, lower(l.email) as email from leads l\njoin regions r on r.id = l.region_id"),
    }
    for (const [label, h] of Object.entries(heads))
      for (const reviewers of REVIEWER_SETS)
        expectQuiet(await run({ base: computed, head: h, diff: "-x\n+y\n", reviewers, runner: piiRunner(["email"]) }), { label, reviewers })
  })

  test("re-reading a computed CTE column after `select *` from it is not new exposure", async () => {
    const b = "with c as (select lower(email) as email from customers)\nselect * from c"
    const heads = {
      "raw re-read": `${b}\nunion all\nselect email from c`,
      "same computation over the table": `${b}\nunion all\nselect lower(email) as email from customers`,
    }
    for (const [label, h] of Object.entries(heads))
      for (const reviewers of REVIEWER_SETS)
        expectQuiet(await run({ base: b, head: h, diff: "+union all\n+select email from c\n", reviewers, runner: piiRunner(["email"]) }), { label, reviewers })
  })

  test("a computation whose tables sort differently in another environment is the same", async () => {
    const raw = `select lower(a.email || b.email) as email\nfrom {{ ref("a") }} a cross join {{ ref("b") }} b`
    const head = `-- note\n${raw}`
    // `x.a` < `y.b` in the base, `w.b` < `z.a` in the head.
    const compiled = (side: "old" | "new") =>
      (side === "old" ? raw : head).replace('{{ ref("a") }}', side === "old" ? "x.a" : "z.a").replace('{{ ref("b") }}', side === "old" ? "y.b" : "w.b")
    for (const reviewers of REVIEWER_SETS)
      expectQuiet(await run({ base: raw, head, diff: "+-- note\n", reviewers, runner: piiRunner(["email"]), compiled }), reviewers)
  })

  test("swapping which CTE each argument reads is new exposure", async () => {
    // `m` masks the column, `r` does not: `coalesce` now returns the raw value first.
    const sql = (args: string) =>
      `with m as (select id, md5(email) as email from customers),\nr as (select id, email from customers)\nselect coalesce(${args}) as email\nfrom m join r on m.id = r.id`
    for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"]])
      expectBlocks(
        await run({ base: sql("m.email, r.email"), head: sql("r.email, m.email"), diff: "-select coalesce(m.email, r.email) as email\n+select coalesce(r.email, m.email) as email\n", reviewers, runner: piiRunner(["email"]) }),
        reviewers,
      )
  })

  test("unmasking is still new exposure however the branch is qualified", async () => {
    const b = leads("select id, md5(email) as email from leads")
    for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"]])
      expectBlocks(await run({ base: b, head: leads("select l.id, lower(l.email) as email from leads l"), diff: "-x\n+y\n", reviewers, runner: piiRunner(["email"]) }), reviewers)
  })
})

describe("an undecided finding never hides a blocking one", () => {
  test("an undecided `email` beside a `passport` only the pattern check finds, with `blockingRules` set", async () => {
    // `customers` compiles under another name (an alias), so `email` is undecided once a relation is added.
    const b = "select c.id, c.email\nfrom {{ ref('customers') }} c"
    const h = "select c.id, c.email,\n  s.passport\nfrom {{ ref('customers') }} c\njoin {{ ref('secrets') }} s on s.id = c.id"
    const compiled = (side: "old" | "new") => {
      const env = side === "old" ? "dbt_prod" : "dbt_ci_42"
      return (side === "old" ? b : h).replace("{{ ref('customers') }}", `analytics.${env}.dim_customers`).replace("{{ ref('secrets') }}", `analytics.${env}.secrets`)
    }
    const diff = "-select c.id, c.email\n+select c.id, c.email,\n+  s.passport\n+join {{ ref('secrets') }} s on s.id = c.id\n"
    for (const reviewers of [["pii_exposure", "dbt_patterns"], []]) {
      const r = await run({ base: b, head: h, diff, reviewers, runner: piiRunner(["email"], classifyAll(/email/)), compiled, rubric: { ...DEFAULT_RUBRIC, blockingRules: ["pii-into-mart"] } })
      expect({ reviewers, verdict: r.verdict, passport: r.pii.some((f) => f.severity === "critical" && /PII column added/.test(f.title)) }).toEqual({ reviewers, verdict: "REQUEST_CHANGES", passport: true })
    }
  })
})

describe("evidence the raw code cannot give is undecided, never a swap", () => {
  test("a select-list macro edit in a query with no parsed relation is not a swap", async () => {
    const b = "select {{ column_list('old_style') }} {{ from_customers() }}"
    const h = b.replace("old_style", "new_style")
    const compiled = (side: "old" | "new") => `select email from analytics.${side === "old" ? "dbt_prod" : "dbt_ci_42"}.customers`
    expect(rawRelationsMatch(b, h)("customers")).toBe("unknown")
    for (const reviewers of REVIEWER_SETS) {
      const r = await run({ base: b, head: h, diff: `-${b}\n+${h}\n`, reviewers, runner: piiRunner(["email"]), compiled })
      expect({ reviewers, critical: r.critical, blocks: r.verdict === "REQUEST_CHANGES" }).toEqual({ reviewers, critical: false, blocks: false })
    }
  })

  const model = (set: string) => `${set}\nselect ssn from {{ s }}.customers`
  const env = (side: "old" | "new") => `select ssn from ${side === "old" ? "prod_db" : "ci_db"}.analytics.customers`
  const db = "{% set s = target.database ~ '.analytics' %}"

  test("a `{% set %}` edit that changes nothing is not a swap", async () => {
    const edits: Record<string, [string, string]> = {
      "quote style": [db, `{% set s = target.database ~ ".analytics" %}`],
      parentheses: ["{% set s = target.schema %}", "{% set s = (target.schema) %}"],
      "commented-out assignment": [db, `${db}\n{# {% set s = 'raw' %} #}`],
      "literal quote style": ["{% set s = 'analytics' %}", '{% set s = "analytics" %}'],
    }
    for (const [label, [b, h]] of Object.entries(edits)) {
      expect({ label, match: rawRelationsMatch(model(b), model(h))("customers") }).not.toEqual({ label, match: "different" })
      for (const reviewers of REVIEWER_SETS) {
        const r = await run({ base: model(b), head: model(h), diff: `-${b}\n+${h}\n`, reviewers, runner: piiRunner(["ssn"]), compiled: env })
        expect({ label, reviewers, critical: r.critical, blocks: r.verdict === "REQUEST_CHANGES" }).toEqual({ label, reviewers, critical: false, blocks: false })
      }
    }
  })

  test("a `{% set %}` literal replaced is a swap, in any assignment and whatever its literals hold", () => {
    const two = (first: string) => model(`{% set s = '${first}' %}\n{% if x %}{% set s = 'pii_masked' %}{% endif %}`)
    expect(rawRelationsMatch(two("masked"), two("raw"))("customers")).toBe("different")
    expect(rawRelationsMatch(model("{% set s = 'masked' %}"), model('{% set s = "raw" %}'))("customers")).toBe("different")
    // A `%}` inside a literal does not end the tag.
    expect(rawRelationsMatch(model("{% set s = 'a%}b' %}"), model("{% set s = 'a%}c' %}"))("customers")).toBe("different")
    // Whitespace inside a literal counts.
    expect(rawRelationsMatch(model("{% set s = 'raw db' %}"), model("{% set s = 'rawdb' %}"))("customers")).toBe("different")
    // An expression is undecided.
    expect(rawRelationsMatch(model(db), model("{% set s = target.schema %}"))("customers")).toBe("unknown")
    // An assignment added after it replaces the value: a swap. Under a tag that may skip it, undecided.
    expect(rawRelationsMatch(model("{% set s = 'masked' %}"), model("{% set s = 'masked' %}\n{% set s = 'raw' %}"))("customers")).toBe("different")
    expect(rawRelationsMatch(model("{% set s = 'masked' %}"), model("{% set s = 'masked' %}\n{% if var('x') %}{% set s = 'raw' %}{% endif %}"))("customers")).toBe("unknown")
  })

  test("a changed `{% set %}` makes only the relation that names it a swap", () => {
    const sql = (v: string) => `{% set s = '${v}' %}\nselect c.ssn, o.total\nfrom {{ ref('customers', v=2) }} c\njoin {{ s }}.orders o on o.id = c.id`
    expect(rawRelationsMatch(sql("a"), sql("b"))("orders")).toBe("different")
    // `customers_v2` is written by no relation: undecided, not a swap.
    expect(rawRelationsMatch(sql("a"), sql("b"))("customers_v2")).toBe("unknown")
  })
})

describe("known gaps and warnings, pinned", () => {
  test("a raw PII branch after a `*` over a table is not reliably detected (a known gap)", async () => {
    // `customers` has `email`, so both sides expose it; the `*`'s columns are
    // unknown, so `ssn as email` lands on no known output name.
    const runner: ReviewRunner = { ...piiRunner(["email"]), detectPii: async () => ({ columns: ["email"] }) }
    const b = "select * from customers"
    const h = `${b}\nunion all\nselect id, ssn as email from secrets`
    for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"]]) {
      const r = await run({ base: b, head: h, diff: "+union all\n+select id, ssn as email from secrets\n", reviewers, runner })
      // At most a non-blocking warning (here: the branch maps to no name, so it is undecided).
      expect({ reviewers, blocks: r.verdict === "REQUEST_CHANGES", pii: r.pii.map((f) => `${f.severity}/${f.confidence}`) }).toEqual({ reviewers, blocks: false, pii: ["warning/unknown"] })
    }
  })

  test("removing one of two relations with the same table name is undecided", async () => {
    const two = "select a.id, a.ssn\nfrom {{ source('crm', 'customers') }} a\njoin {{ source('erp', 'customers') }} b on a.id = b.id"
    const one = "select a.id, a.ssn\nfrom {{ source('crm', 'customers') }} a"
    const compiled = (side: "old" | "new") =>
      side === "old"
        ? "select a.id, a.ssn\nfrom analytics.crm_prod.customers a\njoin analytics.erp_prod.customers b on a.id = b.id"
        : "select a.id, a.ssn\nfrom analytics.crm_ci.customers a"
    for (const reviewers of REVIEWER_SETS)
      expectUndecided(await run({ base: two, head: one, diff: "-join {{ source('erp', 'customers') }} b on a.id = b.id\n", reviewers, runner: piiRunner(["ssn"]), compiled }), reviewers)
  })

  const b = "select customer_id,\n  ssn\nfrom {{ source('crm', 'customers') }}"
  const h = b.replace("select customer_id,", "select customer_id, region,")
  const compiled = (side: "old" | "new") =>
    (side === "old" ? b : h).replace("{{ source('crm', 'customers') }}", `analytics.${side === "old" ? "dbt_prod" : "dbt_ci_42"}.customers`)
  const diff = "-select customer_id,\n+select customer_id, region,\n"
  const crm = "version: 2\nsources:\n  - name: crm\n    schema: raw\n    tables:\n      - name: customers\n"
  const erp = "version: 2\nsources:\n  - name: erp\n    schema: erp_raw\n    tables:\n      - name: orders\n"

  test("a moved source, or an edit to an unrelated source's schema, is a warning for every `source()` (per-source comparison is a follow-up)", async () => {
    const others = {
      moved: [
        { path: "models/staging/_crm.yml", status: "added", diff: crm.split("\n").map((l) => `+${l}`).join("\n"), content: { new: crm } },
        { path: "models/staging/_sources.yml", status: "deleted", diff: crm.split("\n").map((l) => `-${l}`).join("\n"), content: { old: crm } },
      ],
      unrelated: [{ path: "models/staging/_erp.yml", status: "modified", diff: "-    schema: erp_raw\n+    schema: erp_v2\n", content: { old: erp, new: erp.replace("erp_raw", "erp_v2") } }],
    }
    for (const [label, files] of Object.entries(others))
      for (const reviewers of REVIEWER_SETS)
        expectUndecided(await run({ base: b, head: h, diff, reviewers, runner: piiRunner(["ssn"]), compiled, others: files as any }), { label, reviewers })
  })

  test("a comma-separated description is not a flow-mapping key", async () => {
    const files = [{ path: "models/staging/_sources.yml", status: "modified", diff: "-    description: raw rows\n+    description: raw rows, schema: x\n", content: { old: crm, new: crm } }]
    for (const reviewers of REVIEWER_SETS) expectQuiet(await run({ base: b, head: h, diff, reviewers, runner: piiRunner(["ssn"]), compiled, others: files as any }), reviewers)
  })

  test("a pull request that edits only a source YAML gets no PII finding", async () => {
    const env = await runReview({
      changedFiles: [{ path: "models/staging/_sources.yml", status: "modified", diff: "-    schema: masked\n+    schema: raw\n" } as ChangedFile],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["pii_exposure", "dbt_patterns"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: piiRunner(["ssn"]),
      getContent: async (_f: string, side: "old" | "new") => (side === "old" ? crm.replace("raw", "masked") : crm),
    })
    expect(env.findings.filter((f) => f.category === "pii_exposure")).toEqual([])
  })
})

describe("a raw base read in one pass", () => {
  const ref = "{{ ref('stg_customers') }}"
  const go = (b: string, reviewers: string[]) => {
    const h = `select customer_id,\n  region,\n  ssn\nfrom ${ref}`
    return run({ base: b, head: h, diff: "+  ssn\n", reviewers, runner: piiRunner(["ssn"], classifyAll(/ssn/)), compiled: (side) => (side === "new" ? h.replace(ref, "analytics.stg_customers") : undefined) })
  }

  test("a mention inside a literal is kept, whatever the literal holds", async () => {
    const bases = {
      "backslash escape before `--`": `select customer_id,\n  'it\\'s -- ssn' as region\nfrom ${ref}`,
      "`//` line inside a literal": `select customer_id,\n  'a\n// ssn\n' as region\nfrom ${ref}`,
      "unclosed literal": `select customer_id,\n  region -- it's\nfrom ${ref} where x = 'a`,
    }
    for (const [label, b] of Object.entries(bases))
      for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"], []]) expectUndecided(await go(b, reviewers), { label, reviewers })
  })
})

describe("a literal the dialects end differently", () => {
  test("a base that already selects the column, after `'C:\\'` and a literal starting with `--`, never blocks", async () => {
    // On Postgres and DuckDB `'C:\'` is whole; read as an escape, the rest of
    // the line up to the next quote looked like a comment and hid `email`.
    const ref = "{{ ref('stg_customers') }}"
    const b = `select 'C:\\' as dir, '-- b' as note, email\nfrom ${ref}`
    const h = `select 'C:\\' as dir, '-- b' as note, email,\n  region\nfrom ${ref}`
    for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"], []]) {
      const r = await run({ base: b, head: h, diff: "+  region\n", reviewers, runner: piiRunner(["email"], classifyAll(/email/)), compiled: (side) => (side === "new" ? h.replace(ref, "analytics.stg_customers") : undefined) })
      expect({ reviewers, verdict: r.verdict, critical: r.pii.some((f) => f.severity === "critical") }).toEqual({ reviewers, verdict: "COMMENT", critical: false })
    }
  })
})

describe("a column the engine left undecided is not reported as new by a pattern check", () => {
  test("a pre-existing `ssn` only re-qualified, in a model compiled under an alias, with `blockingRules` set", async () => {
    const b = "select customer_id,\n  ssn\nfrom {{ ref('customers') }}"
    const h = "select u.customer_id,\n  u.ssn,\n  r.region\nfrom {{ ref('customers') }} u\njoin {{ ref('regions') }} r on r.id = u.region_id"
    const compiled = (side: "old" | "new") => {
      const env = side === "old" ? "dbt_prod" : "dbt_ci_42"
      return (side === "old" ? b : h).replace("{{ ref('customers') }}", `analytics.${env}.dim_customers`).replace("{{ ref('regions') }}", `analytics.${env}.regions`)
    }
    const diff = "-select customer_id,\n-  ssn\n-from {{ ref('customers') }}\n+select u.customer_id,\n+  u.ssn,\n+  r.region\n+from {{ ref('customers') }} u\n+join {{ ref('regions') }} r on r.id = u.region_id\n"
    for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"], []]) {
      const r = await run({ base: b, head: h, diff, reviewers, runner: piiRunner(["ssn"], classifyAll(/ssn/)), compiled, rubric: { ...DEFAULT_RUBRIC, blockingRules: ["pii-into-mart"] } })
      expect({ reviewers, verdict: r.verdict, critical: r.pii.some((f) => f.severity === "critical") }).toEqual({ reviewers, verdict: "COMMENT", critical: false })
    }
  })
})

describe("a pattern finding for an undecided column whose alias is on the next line", () => {
  test("`ssn\\n  as contact` reformatted while the `ref` gains a package argument: never a block", async () => {
    const b = "select customer_id, ssn as contact\nfrom {{ ref('stg_customers') }}"
    const h = "select\n  customer_id,\n  ssn\n    as contact,\n  1 as one\nfrom {{ ref('my_project', 'stg_customers') }}"
    const compiled = (side: "old" | "new") =>
      (side === "old" ? b : h).replace(/\{\{[^}]*\}\}/, `analytics.${side === "old" ? "prod" : "ci"}.stg_customers`)
    const diff = "-select customer_id, ssn as contact\n-from {{ ref('stg_customers') }}\n+select\n+  customer_id,\n+  ssn\n+    as contact,\n+  1 as one\n+from {{ ref('my_project', 'stg_customers') }}\n"
    for (const rubric of [DEFAULT_RUBRIC, { ...DEFAULT_RUBRIC, blockingRules: ["pii-into-mart", "select-pii-columns"] }])
      for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"], []]) {
        const r = await run({ base: b, head: h, diff, reviewers, runner: piiRunner(["ssn"], classifyAll(/ssn|contact/)), compiled, rubric })
        expect({ reviewers, critical: r.pii.some((f) => f.severity === "critical"), blocks: r.verdict === "REQUEST_CHANGES" }).toEqual({ reviewers, critical: false, blocks: false })
      }
  })
})

describe("`{% set %}` tags in every form", () => {
  const model = (set: string, relation = "{{ s }}.customers") => `${set}\nselect customer_id, ssn from ${relation}`
  const go = (b: string, h: string, compiledBase: string, compiledHead: string, reviewers: string[]) =>
    run({ base: b, head: h, diff: "-x\n+y\n", reviewers, runner: piiRunner(["ssn"], classifyAll(/ssn/)), compiled: (side) => `select customer_id, ssn from ${side === "old" ? compiledBase : compiledHead}` })
  const LANES = [["pii_exposure", "dbt_patterns"], ["pii_exposure"]]

  test("a literal swap behind `+` white space control blocks", async () => {
    for (const reviewers of LANES)
      expectBlocks(await go(model("{%+ set s = 'masked' +%}"), model("{%+ set s = 'raw' +%}"), "masked.customers", "raw.customers", reviewers), reviewers)
  })

  test("a swap in a tuple assignment is reported, undecided", async () => {
    const set = (schema: string) => `{% set (s, unused) = ('${schema}', 1) %}`
    for (const reviewers of LANES) expectUndecided(await go(model(set("masked")), model(set("raw")), "masked.customers", "raw.customers", reviewers), reviewers)
  })

  test("a changed variable the relation only names as an attribute (`target.schema`) is no swap", async () => {
    const relation = "{{ target.schema }}.customers"
    for (const reviewers of LANES) {
      const r = await go(model("{% set schema = 'masked' %}", relation), model("{% set schema = 'raw' %}", relation), "prod.customers", "ci.customers", reviewers)
      expect({ reviewers, critical: r.pii.some((f) => f.severity === "critical"), blocks: r.verdict === "REQUEST_CHANGES" }).toEqual({ reviewers, critical: false, blocks: false })
    }
  })

  test("an assignment that is always overwritten changes nothing", async () => {
    const set = (first: string) => `{% set s = '${first}' %}\n{% set s = 'analytics' %}`
    for (const reviewers of LANES) expectQuiet(await go(model(set("masked")), model(set("raw")), "prod.analytics.customers", "ci.analytics.customers", reviewers), reviewers)
  })

  test("the same edit under an `{% if %}` may still take effect: not quiet", async () => {
    const set = (first: string) => `{% if var('x') %}{% set s = '${first}' %}{% endif %}\n{% set s = 'analytics' %}`
    for (const reviewers of LANES) {
      const r = await go(model(set("masked")), model(set("raw")), "prod.analytics.customers", "ci.analytics.customers", reviewers)
      expect({ reviewers, reported: r.pii.length > 0 }).toEqual({ reviewers, reported: true })
    }
  })
})

describe("a relation whose table the code does not name is undecided, never a swap", () => {
  const model = (from: string, set = "") => `${set}select customer_id, email\nfrom ${from}`

  test("a `{% set %}` variable inside `source()` renamed or inlined", () => {
    const base = model("{{ source(sch, 'customers') }}", "{% set sch = 'masked' %}\n")
    expect(rawRelationsMatch(base, model("{{ source(schema_name, 'customers') }}", "{% set schema_name = 'masked' %}\n"))("customers")).toBe("unknown")
    expect(rawRelationsMatch(base, model("{{ source('masked', 'customers') }}"))("customers")).toBe("unknown")
    // Its literal replaced is a swap.
    expect(rawRelationsMatch(base, model("{{ source(sch, 'customers') }}", "{% set sch = 'raw' %}\n"))("customers")).toBe("different")
  })

  test("a replaced relation beside a macro that may produce the same table name", () => {
    const join = (source: string) => model(`{{ masked('customers') }} a\njoin {{ source('${source}', 'customers') }} b on b.customer_id = a.customer_id`)
    expect(rawRelationsMatch(join("masked"), join("erp"))("customers")).toBe("unknown")
  })

  test("an `{% if %}` that chooses the relation, rewritten", () => {
    const pick = (test: string, first: string, second: string) =>
      model(`{% if target.name ${test} 'prod' %}{{ source('${first}', 'customers') }}{% else %}{{ source('${second}', 'customers') }}{% endif %}`)
    expect(rawRelationsMatch(pick("==", "raw", "masked"), pick("!=", "masked", "raw"))("customers")).toBe("unknown")
    expect(rawRelationsMatch(pick("==", "raw", "masked"), pick("==", "raw", "raw"))("customers")).toBe("unknown")
  })
})

describe("a head the parser cannot follow is undecided when the base was followed", () => {
  test("DuckDB `from … select`: same computation, never a block", async () => {
    const b = "select customer_id, lower(email) as email\nfrom {{ ref('stg_customers') }}"
    const h = "from {{ ref('stg_customers') }}\nselect customer_id, lower(email) as email"
    const compiled = (side: "old" | "new") => (side === "old" ? b : h).replace("{{ ref('stg_customers') }}", side === "old" ? "analytics.prod.stg_customers" : "analytics.ci.stg_customers")
    for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"], []]) {
      const r = await run({ base: b, head: h, diff: "-x\n+y\n", reviewers, runner: piiRunner(["email"], classifyAll(/email/)), compiled })
      expect({ reviewers, critical: r.critical, blocks: r.verdict === "REQUEST_CHANGES" }).toEqual({ reviewers, critical: false, blocks: false })
    }
  })
})

describe("a raw base that gives a column another name proves nothing absent", () => {
  test("an alias column list or an `unpivot` over the relation: a column named in the head is undecided", async () => {
    const ref = "{{ ref('stg_customers') }}"
    const h = `select customer_id,\n  email\nfrom ${ref}`
    const bases = {
      "alias column list": `select id as customer_id,\n  e as contact\nfrom ${ref} as t(id, e)`,
      unpivot: `select customer_id,\n  v as contact\nfrom (unpivot ${ref} on columns('^em') into name k value v) u`,
    }
    for (const [label, b] of Object.entries(bases))
      for (const reviewers of [["pii_exposure", "dbt_patterns"], ["pii_exposure"], []]) {
        const r = await run({ base: b, head: h, diff: "-x\n+  email\n", reviewers, runner: piiRunner(["email"], classifyAll(/email/)), compiled: (side) => (side === "new" ? h.replace(ref, "analytics.stg_customers") : undefined) })
        expect({ label, reviewers, critical: r.critical, blocks: r.verdict === "REQUEST_CHANGES" }).toEqual({ label, reviewers, critical: false, blocks: false })
      }
  })
})
