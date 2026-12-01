import { describe, test, expect } from "bun:test"
import { runReview, type ReviewRunner } from "../../src/altimate/review/orchestrate"
import { DEFAULT_REVIEW_CONFIG } from "../../src/altimate/review/config"
import { DEFAULT_RUBRIC } from "../../src/altimate/review/rubric"
import { renderSummary, inlineComments } from "../../src/altimate/review/format"

// A hardcoded-credential finding points at the line; the posted comment must not repeat the value.
describe("a credential finding does not quote the secret", () => {
  const VALUE = "not-a-real-secret"
  const added = `where api_key = '${VALUE}'`
  const sql = `select id\nfrom t\n${added}\n`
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
    async check() {
      return { issues: [], ran: true }
    },
  } as unknown as ReviewRunner

  test("the finding is reported, anchored, and carries no evidence line", async () => {
    const env = await runReview({
      changedFiles: [{ path: "models/m.sql", status: "modified", diff: `@@ -1,2 +1,3 @@\n select id\n from t\n+${added}\n` }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner,
      getContent: async () => sql,
      forceTier: "full",
    })
    const f = env.findings.find((x) => x.rule === "rule-catalog:hardcoded-credential")
    expect(f).toBeDefined()
    expect(f?.startLine).toBe(3)
    expect(f?.evidenceLine).toBeUndefined()
    const posted = renderSummary(env) + JSON.stringify(inlineComments(env))
    expect(posted).not.toContain(VALUE)
  })
})
