import { describe, test, expect } from "bun:test"
import { runReview, type ReviewRunner } from "../../src/altimate/review/orchestrate"
import { DEFAULT_REVIEW_CONFIG } from "../../src/altimate/review/config"
import { DEFAULT_RUBRIC } from "../../src/altimate/review/rubric"

// The same engine issue on an unchanged line and on a line the PR adds shares one
// fingerprint (fingerprints exclude lines). The instance the PR added must decide the verdict.
describe("dedupe keeps the instance the PR added", () => {
  const runner = {
    async impact() {
      return { hasManifest: true, severity: "SAFE", directCount: 0, transitiveCount: 0, testCount: 0 }
    },
    async grade() {
      return { grade: "B" }
    },
    async equivalence() {
      return { decided: true, equivalent: true }
    },
    async detectPii() {
      return { columns: [] }
    },
  }
  const sql = "select a\nfrom t\nselect b\n"
  const diff = "@@ -1,2 +1,3 @@\n select a\n from t\n+select b\n"
  const review = (lines: number[]) =>
    runReview({
      changedFiles: [{ path: "models/m.sql", status: "modified", diff }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["sql_quality"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: {
        ...runner,
        async check() {
          return {
            issues: lines.map((line) => ({ rule: "contract_x", category: "contract_violation", message: "same", line, severity: "error" })),
            ran: true,
          }
        },
      } as ReviewRunner,
      getContent: async () => sql,
      forceTier: "full",
    })

  test("a pre-existing instance alone does not block", async () => {
    const env = await review([1])
    expect(env.findings.find((f) => f.category === "contract_violation")?.preExisting).toBe(true)
    expect(env.verdict).not.toBe("REQUEST_CHANGES")
  })

  test("a newly added instance blocks even when the rule also fires on an unchanged line", async () => {
    for (const lines of [[1, 3], [3, 1]]) {
      const env = await review(lines)
      const f = env.findings.find((x) => x.category === "contract_violation")
      expect(f?.startLine).toBe(3)
      expect(f?.preExisting).toBeUndefined()
      expect(env.verdict).toBe("REQUEST_CHANGES")
    }
  })
})

describe("a dbt_project.yml whose content cannot be read", () => {
  test("degrades that file only: the rest of the review completes and it is listed as failed", async () => {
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
      async equivalence() {
        return { decided: true, equivalent: true }
      },
      async detectPii() {
        return { columns: [] }
      },
    } as ReviewRunner
    const env = await runReview({
      changedFiles: [
        { path: "dbt_project.yml", status: "modified", diff: "@@ -1 +1 @@\n-name: a\n+name: b\n" },
        { path: "models/m.sql", status: "modified", diff: "@@ -1 +1 @@\n-select 1\n+select 2\n" },
      ],
      config: { ...DEFAULT_REVIEW_CONFIG },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner,
      getContent: async (p) => {
        if (p === "dbt_project.yml") throw new Error("unreadable")
        return "select 2"
      },
      forceTier: "full",
    })
    expect(env.scope?.unverified?.some((u) => u.path === "dbt_project.yml" && u.kind === "failed")).toBe(true)
    expect(env.verdict).not.toBe("APPROVE")
  })
})

describe("graph context sent to the AI lane", () => {
  test("a parent file whose content carries key material is not sent; a clean parent is", async () => {
    let seen: { path: string; content: string }[] | undefined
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
      async equivalence() {
        return { decided: true, equivalent: true }
      },
      async detectPii() {
        return { columns: [] }
      },
      async graphParents() {
        return [
          { path: "models/stg.sql", kind: "model", name: "stg", forPaths: ["models/marts/m.sql"] },
          { path: "models/keyed.sql", kind: "model", name: "keyed", forPaths: ["models/marts/m.sql"] },
        ]
      },
    } as unknown as ReviewRunner
    const content: Record<string, string> = {
      "models/marts/m.sql": "select id from {{ ref('stg') }}",
      "models/stg.sql": "select id from raw",
      // A marker line only, enough to trip the screen.
      "models/keyed.sql": "-- -----BEGIN PRIVATE KEY-----\nselect 1 as id",
    }
    await runReview({
      changedFiles: [{ path: "models/marts/m.sql", status: "modified", diff: "@@ -1 +1 @@\n-select 1\n+select id from {{ ref('stg') }}\n" }],
      config: { ...DEFAULT_REVIEW_CONFIG },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner,
      aiGraphContext: true,
      forceTier: "full",
      getContent: async (f, side) => (side === "old" ? undefined : content[f]),
      aiReview: async (input) => {
        seen = input.context as typeof seen
        return { findings: [], status: { state: "ok" } }
      },
    })
    expect(seen?.map((c) => c.path)).toEqual(["models/stg.sql"])
  })
})

describe("a file only the AI lane would check", () => {
  test("is listed as not reviewed when its AI call fails", async () => {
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
      async equivalence() {
        return { decided: true, equivalent: true }
      },
      async detectPii() {
        return { columns: [] }
      },
    } as ReviewRunner
    const review = (state: "ok" | "error") =>
      runReview({
        changedFiles: [{ path: "macros/m.sql", status: "modified", diff: "@@ -1 +1 @@\n-{% macro m() %}1{% endmacro %}\n+{% macro m() %}2{% endmacro %}\n" }],
        config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["ai_review"] },
        rubric: DEFAULT_RUBRIC,
        mode: "comment",
        runner,
        forceTier: "full",
        getContent: async () => "{% macro m() %}2{% endmacro %}",
        aiReview: async () => ({ findings: [], status: state === "ok" ? { state: "ok" } : { state: "error", reason: "rate limited" } }),
      })
    const listed = (env: Awaited<ReturnType<typeof review>>) => (env.scope?.notReviewed ?? []).some((n) => n.path === "macros/m.sql")
    expect(listed(await review("ok"))).toBe(false)
    expect(listed(await review("error"))).toBe(true)
  })
})

describe("two consumer column lists in one file", () => {
  test("each out-of-step list is reported, not collapsed into one finding", async () => {
    const OLD = "select id, email, amount from src"
    const NEW = "select id, amount, region from src"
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
      async equivalence() {
        return { decided: true, equivalent: false }
      },
      async detectPii() {
        return { columns: [] }
      },
      async columnLineage(sql: string) {
        const m = /select\s+([\s\S]*?)\s+from/i.exec(sql)
        return m ? m[1].split(",").map((c) => ({ source: `"src"."${c.trim()}"`, target: c.trim() })) : []
      },
      async modelConsumers() {
        return { exposures: [], contractEnforced: false, contractColumns: [] }
      },
    } as unknown as ReviewRunner
    const env = await runReview({
      changedFiles: [{ path: "models/marts/fct.sql", status: "modified", diff: `-${OLD}\n+${NEW}\n` }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["lineage_breakage"] },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner,
      getContent: async (_f, side) => (side === "old" ? OLD : NEW),
      getCompiled: async (_f, side) => (side === "old" ? OLD : NEW),
      consumerLists: [
        { path: "loaders/fct.py", columns: ["id", "amount"], content: "fct" },
        { path: "loaders/fct.py", columns: ["id", "email", "amount", "region"], content: "fct" },
      ],
    })
    // Shown as one merged comment that lists both.
    const text = env.findings
      .filter((f) => f.rule === "consumer-column-list:stale")
      .map((f) => f.body)
      .join("\n")
    expect(text).toContain("lacks the new column(s) `region`")
    expect(text).toContain("still lists the removed column(s) `email`")
  })
})
