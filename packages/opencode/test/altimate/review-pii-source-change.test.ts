import { describe, test, expect } from "bun:test"
import * as RC from "../../src/altimate/review/rule-catalog"
import { runReview, DEFAULT_RUBRIC, DEFAULT_REVIEW_CONFIG, type ReviewRunner, type ChangedFile } from "../../src/altimate/review"

// A PII check must not lose a report because a changed FROM/JOIN source hides
// behind a reindent (fix 1), or because a column merged by `using` / `natural`
// joins is credited to a single side (fix 2).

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
const outputNames = (sql: string, col: string): string[] => {
  const aliases = [...sql.matchAll(new RegExp(`\\b${col}\\s+as\\s+(\\w+)`, "gi"))].map((m) => m[1])
  if (aliases.length) return aliases
  return new RegExp(`\\b${col}\\b`, "i").test(sql) ? [col] : []
}
const piiRunner = (cols: string[]): ReviewRunner => ({
  ...base,
  async detectPii(sql: string) {
    return { columns: cols.flatMap((c) => outputNames(sql, c)) }
  },
  async columnLineage(sql: string) {
    return ["customer_id", ...cols].flatMap((c) => outputNames(sql, c).map((target) => ({ source: `customers.${c}`, target })))
  },
  classifyPii: async () => [],
})
const P = "models/marts/m.sql"
const run = async (o: { head: string; base: string; diff: string; reviewers: string[] }) => {
  const env = await runReview({
    changedFiles: [{ path: P, status: "modified", diff: o.diff } as ChangedFile],
    config: { ...DEFAULT_REVIEW_CONFIG, reviewers: o.reviewers },
    rubric: DEFAULT_RUBRIC,
    mode: "gate",
    runner: piiRunner(["ssn"]),
    getContent: async (_f: string, side: "old" | "new") => (side === "new" ? o.head : o.base),
  })
  const pii = env.findings.filter((f) => f.category === "pii_exposure")
  return { verdict: env.verdict, pii, critical: pii.some((f) => f.severity === "critical") }
}
const lines = (sign: "-" | "+", sql: string) => sql.split("\n").map((l) => `${sign}${l}`).join("\n") + "\n"

describe("fix 1: a reindent does not hide a changed FROM/JOIN source", () => {
  const twins = (base: string, head: string, diff: string) => run({ base, head, diff, reviewers: ["dbt_patterns"] })

  test("reindent + table swap is reported", async () => {
    const r = await twins(
      "select customer_id,\n  ssn\nfrom customers",
      "select customer_id,\n    ssn\nfrom spouses",
      "-  ssn\n-from customers\n+    ssn\n+from spouses\n",
    )
    // Reported as critical. Only the pattern check sees it here and the base is readable,
    // so it is advice, not a block (see `provenNewPii`).
    expect(r.critical).toBe(true)
    expect(r.verdict).toBe("COMMENT")
  })

  // With an `on` join the unqualified `ssn` resolves to `customers|spouses.ssn`,
  // which the base's `customers.ssn` covers even without a reindent, so the
  // added join here merges `ssn` by `using` to make it reach `spouses`.
  test("reindent + a join added is reported", async () => {
    const r = await twins(
      "select customer_id,\n  ssn\nfrom customers c",
      "select customer_id,\n    ssn\nfrom customers c\njoin spouses s using (ssn)",
      "-  ssn\n+    ssn\n+join spouses s using (ssn)\n",
    )
    expect(r.critical).toBe(true)
  })

  test("reindent + a joined table swapped is reported", async () => {
    const r = await twins(
      "select customer_id,\n  ssn\nfrom customers c\njoin orders o on o.id = c.id",
      "select customer_id,\n    ssn\nfrom customers c\njoin spouses o on o.id = c.id",
      "-  ssn\n-join orders o on o.id = c.id\n+    ssn\n+join spouses o on o.id = c.id\n",
    )
    expect(r.critical).toBe(true)
  })

  // Without a compiled base the twins are unknown-confidence warnings: the
  // reindented item must report exactly what the same change without a reindent does.
  test("reindent + a ref swapped to a same-length name is reported (Jinja is compared as written)", async () => {
    const shape = (r: Awaited<ReturnType<typeof run>>) => r.pii.map((f) => `${f.severity}/${f.confidence}/${(f.evidence?.result as any)?.rule}`)
    const r = await twins(
      "select customer_id,\n  ssn\nfrom {{ ref('aaaa') }}",
      "select customer_id,\n    ssn\nfrom {{ ref('bbbb') }}",
      "-  ssn\n-from {{ ref('aaaa') }}\n+    ssn\n+from {{ ref('bbbb') }}\n",
    )
    const plain = await twins(
      "select customer_id,\n  ssn\nfrom {{ ref('aaaa') }}",
      "select customer_id,\n    ssn\nfrom {{ ref('bbbb') }}",
      "-from {{ ref('aaaa') }}\n+    ssn\n+from {{ ref('bbbb') }}\n",
    )
    expect(shape(r).length).toBeGreaterThan(0)
    expect(shape(r)).toEqual(shape(plain))
  })

  test("reindent + a source swapped inside the CTE the item reads from is reported", async () => {
    const r = await twins(
      "with a as (\n  select customer_id, ssn\n  from customers\n)\nselect customer_id,\n  ssn\nfrom a",
      "with a as (\n  select customer_id, ssn\n  from spouses\n)\nselect customer_id,\n    ssn\nfrom a",
      "-  from customers\n+  from spouses\n-  ssn\n+    ssn\n",
    )
    expect(r.critical).toBe(true)
  })

  test("control: a pure reindent over identical sources stays suppressed", async () => {
    for (const from of ["from customers", "from customers c\njoin orders o on o.id = c.id", "from {{ ref('customers') }}"]) {
      const r = await twins(`select customer_id,\n  ssn\n${from}`, `select customer_id,\n    ssn\n${from}`, "-  ssn\n+    ssn\n")
      expect(r.pii).toEqual([])
      // Plain SQL is checked whole; the raw-Jinja source has no compiled head SQL, so it is only not blocked.
      if (from.includes("{{")) expect(r.verdict).not.toBe("REQUEST_CHANGES")
      else expect(r.verdict).toBe("APPROVE")
    }
  })

  test("control: keyword case and spacing in the FROM list are not a source change", async () => {
    const r = await twins(
      "select customer_id,\n  ssn\nfrom customers c",
      "select customer_id,\n    ssn\nFROM   Customers   c",
      "-  ssn\n-from customers c\n+    ssn\n+FROM   Customers   c\n",
    )
    expect(r.pii).toEqual([])
  })

  test("control: the same CTE chain, reindented only, stays suppressed", async () => {
    const sql = (pad: string) => `with a as (\n  select customer_id, ssn\n  from customers\n)\nselect customer_id,\n${pad}ssn\nfrom a`
    const r = await twins(sql("  "), sql("    "), "-  ssn\n+    ssn\n")
    expect(r.pii).toEqual([])
  })
})

describe("fix 2: a column merged by USING / NATURAL comes from every joined source", () => {
  const headSql = (join: string) => `select\n  ssn\nfrom customers c\n${join}`
  const baseSql = "select c.ssn from customers c"
  const both = (base: string, head: string) =>
    run({ base, head, diff: lines("-", base) + lines("+", head), reviewers: ["dbt_patterns", "pii_exposure"] })

  for (const kind of ["full outer join", "right join", "left join", "inner join", "join"]) {
    test(`${kind} ... using (ssn): one ref per source, and reported`, async () => {
      const head = headSql(`${kind} contacts d using (ssn)`)
      expect([...(RC.finalOutputs(head).raw.get("ssn") ?? [])].sort()).toEqual(["contacts.ssn", "customers.ssn"])
      const r = await both(baseSql, head)
      expect(r.verdict).toBe("REQUEST_CHANGES")
      expect(r.critical).toBe(true)
    })
  }

  test("multi-column using (id, ssn)", async () => {
    const head = headSql("full outer join contacts d using (id, ssn)")
    expect([...(RC.finalOutputs(head).raw.get("ssn") ?? [])].sort()).toEqual(["contacts.ssn", "customers.ssn"])
    expect((await both(baseSql, head)).critical).toBe(true)
  })

  test("a column not in the using list keeps the existing resolution", () => {
    const out = RC.finalOutputs("select\n  email\nfrom customers c\nfull outer join contacts d using (ssn)")
    expect([...(out.raw.get("email") ?? [])]).toEqual(["contacts|customers.email"])
  })

  test("a qualified c.ssn beside a using join still resolves to customers only", async () => {
    const head = "select\n  c.ssn\nfrom customers c\nfull outer join contacts d using (ssn)"
    expect([...(RC.finalOutputs(head).raw.get("ssn") ?? [])]).toEqual(["customers.ssn"])
    const r = await both(baseSql, head)
    expect(r.critical).toBe(false)
  })

  test("natural join: every unqualified column comes from every source", async () => {
    const head = headSql("natural full outer join contacts d")
    expect([...(RC.finalOutputs(head).raw.get("ssn") ?? [])].sort()).toEqual(["contacts.ssn", "customers.ssn"])
    expect((await both(baseSql, head)).critical).toBe(true)
  })

  test("a base that already merged the same sources covers the head", () => {
    const sql = headSql("full outer join contacts d using (ssn)")
    const exposed = RC.finalOutputs(sql).raw.get("ssn")!
    const head = RC.finalOutputs(sql.replace("\n  ssn", "\n    ssn")).raw.get("ssn")!
    expect([...head].every((ref) => RC.refCovered(ref, exposed))).toBe(true)
  })

  test("control: d.ssn with an on join is reported", async () => {
    const r = await both(baseSql, "select\n  d.ssn\nfrom customers c\nfull outer join contacts d on c.id = d.id")
    expect(r.verdict).toBe("REQUEST_CHANGES")
    expect(r.critical).toBe(true)
  })
})

// A plain-SQL base is readable, but a head that is still raw Jinja gives the engine's
// PII lanes nothing to analyse. The raw-base proof must decide there, or a new column
// would only ever be advice.
describe("a readable base with a head that is not compiled", () => {
  const twins = (base: string, head: string, diff: string) => run({ base, head, diff, reviewers: ["dbt_patterns"] })

  test("a column the base provably lacks blocks", async () => {
    const r = await twins(
      "select customer_id\nfrom customers",
      "select customer_id,\n  ssn\nfrom {{ ref('customers') }}",
      "-from customers\n+  ssn\n+from {{ ref('customers') }}\n",
    )
    expect(r.critical).toBe(true)
    expect(r.verdict).toBe("REQUEST_CHANGES")
  })

  test("control: a column the base already selects does not block", async () => {
    const r = await twins(
      "select customer_id,\n  ssn\nfrom customers",
      "select customer_id,\n  ssn,\n  1 as one\nfrom {{ ref('customers') }}",
      "-  ssn\n-from customers\n+  ssn,\n+  1 as one\n+from {{ ref('customers') }}\n",
    )
    expect(r.verdict).not.toBe("REQUEST_CHANGES")
  })
})
