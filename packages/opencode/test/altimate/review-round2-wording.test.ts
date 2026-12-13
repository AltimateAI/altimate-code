import { describe, expect, test } from "bun:test"
import { buildEnvelope, signEnvelope } from "../../src/altimate/review/verdict"
import { makeFinding } from "../../src/altimate/review/finding"
import { BUDGET_AI_REASON, mergeProjectEnvelopes } from "../../src/altimate/review/multi-project"
import { coverageNotes, isSilentClean, renderSummary } from "../../src/altimate/review/format"
import { DEFAULT_RUBRIC } from "../../src/altimate/review/rubric"
import { postOutcomeLine } from "../../src/cli/cmd/review"

/** What the comment says about hidden findings, the AI lane under the `--all-projects` budget and a post. */

const posting = { source: "base" as const, hash: "h", posting: { inlineBudget: 10, inlineSeverityFloor: "warning" as const, silentWhenClean: true } }

describe("hidden findings", () => {
  test("a rule off by default is not said to be off under the `rules:` policy", () => {
    const env = buildEnvelope({
      findings: [],
      tier: "lite",
      mode: "comment",
      policy: posting,
      withheld: [
        { rule: "rule-catalog:case-no-else", reason: "rule_off", count: 1, verdict: 0, byDefault: true },
        { rule: "rule-catalog:other", reason: "rule_off", count: 2, verdict: 0 },
      ],
    } as any)
    const notes = coverageNotes(env).join("\n")
    expect(notes).toContain("1 of 3 finding(s) not posted: the rule is `off` in the default rule tiers: `rule-catalog:case-no-else` ×1")
    expect(notes).toContain("2 of 3 finding(s) not posted under the `rules:` policy (`off`): `rule-catalog:other` ×2")
  })

  test("merged: a hidden finding that decides only its own project does not claim the merged verdict", () => {
    const crit = makeFinding({ severity: "critical", category: "contract_violation", title: "x: contract broken", body: "b", file: "a/models/x.sql", startLine: 1, confidence: "high", tier: "inline", rule: "altimate-core.contract:dropped", evidence: { tool: "altimate-core.contract", result: {} } } as any)
    const hid = makeFinding({ severity: "warning", category: "sql_quality", title: "y: hidden warn", body: "b", file: "b/models/y.sql", startLine: 2, confidence: "high", tier: "summary", rule: "rule-catalog:hid" } as any)
    const A = signEnvelope(buildEnvelope({ findings: [crit], tier: "full", mode: "gate", policy: posting, rubric: { ...DEFAULT_RUBRIC, blockingRules: ["dropped"] }, scope: { projectRoot: "a", notReviewed: [] } } as any))
    const withheld = [{ rule: "rule-catalog:hid", reason: "refuted" as const, count: 1, verdict: 1, findings: [{ id: hid.id, file: hid.file, line: 2, severity: "warning" as const, verdict: true }] }]
    const B = signEnvelope(buildEnvelope({ findings: [], verdictFindings: [hid], tier: "lite", mode: "gate", policy: posting, scope: { projectRoot: "b", notReviewed: [] }, withheld, withheldDecides: true } as any))
    const merged = mergeProjectEnvelopes([
      { root: "a", paths: ["a/models/x.sql"], env: A },
      { root: "b", paths: ["b/models/y.sql"], env: B },
    ] as any)
    expect(merged.withheldDecides).toBe(false)
    expect(renderSummary(merged)).not.toContain("This verdict counts")
    // Alone, B's hidden finding does decide the merged verdict.
    const onlyB = mergeProjectEnvelopes([{ root: "b", paths: ["b/models/y.sql"], env: B }] as any)
    expect(onlyB.withheldDecides).toBe(true)
  })
})

describe("the AI lane under the `--all-projects` time budget", () => {
  const budgetNote = "the `--all-projects` time budget left no time for the AI lane of `b`; their deterministic review ran in full"
  test("a lane the budget turned off reads as skipped, not failed", () => {
    const env = buildEnvelope({ findings: [], tier: "lite", mode: "comment", policy: posting, ai: { state: "ok", reason: budgetNote } } as any)
    const notes = coverageNotes(env).join("\n")
    expect(notes).toContain("Advisory AI review partly skipped:")
    expect(notes).not.toContain("partly failed")
  })
  test("a clean merged run is not silent when the budget turned a lane off", () => {
    for (const reason of [budgetNote, BUDGET_AI_REASON]) {
      const env = buildEnvelope({ findings: [], tier: "lite", mode: "comment", policy: posting, ai: { state: "skipped", reason } } as any)
      expect(isSilentClean(env)).toBe(false)
    }
    const tier = buildEnvelope({ findings: [], tier: "lite", mode: "comment", policy: posting, ai: { state: "skipped", reason: "not part of the lite tier" } } as any)
    expect(isSilentClean(tier)).toBe(true)
  })
})

describe("the CLI line after posting", () => {
  test("nothing posted says so; a failed summary update is reported", () => {
    expect(postOutcomeLine({ inlineFellBack: false, silent: true, reviewSkipped: true }, "o/r#1")).toBe("Nothing posted to o/r#1 (clean run)")
    expect(postOutcomeLine({ inlineFellBack: false, silent: true, reviewSkipped: true, summaryWritten: true }, "o/r#1")).toBe(
      "Updated the summary on o/r#1 (clean run; no review posted)",
    )
    // A clean run that created its summary (no earlier one to update) says it posted it.
    expect(
      postOutcomeLine({ inlineFellBack: false, silent: true, reviewSkipped: true, summaryWritten: true, summaryCreated: true }, "o/r#1"),
    ).toBe("Posted the summary to o/r#1 (clean run; no review posted)")
    expect(postOutcomeLine({ inlineFellBack: false, silent: true, summaryCreated: true, postError: "fixed" }, "o/r#1")).toBe(
      "⚠️  Posted the summary comment to o/r#1, but a later summary update failed: fixed",
    )
    // No review event was attempted on a silent or skipped-review run: a failure is a later summary update.
    for (const r of [{ silent: true }, { reviewSkipped: true }])
      expect(postOutcomeLine({ inlineFellBack: false, ...r, postError: "fixed" }, "o/r#1")).toBe(
        "⚠️  Updated the summary comment on o/r#1, but a later summary update failed: fixed",
      )
    // A run with something to post whose review was skipped (same headline) posted no review:
    // the line says what happened to the summary.
    expect(postOutcomeLine({ inlineFellBack: false, reviewSkipped: true, summaryWritten: true }, "o/r#1")).toBe(
      "Updated the summary on o/r#1 (no new review needed)",
    )
    expect(
      postOutcomeLine({ inlineFellBack: false, reviewSkipped: true, summaryWritten: true, summaryCreated: true }, "o/r#1"),
    ).toBe("Posted the summary to o/r#1 (no new review needed)")
    expect(postOutcomeLine({ inlineFellBack: false, reviewId: 3, summaryWritten: true }, "o/r#1")).toBe("Posted review to o/r#1")
    expect(postOutcomeLine({ inlineFellBack: false, postError: "fixed" }, "o/r#1")).toContain("but the review event failed")
    expect(postOutcomeLine({ inlineFellBack: false, reviewId: 3, postError: "fixed" }, "o/r#1")).toContain("part of the post failed")
  })
})

describe("URL userinfo", () => {
  test("a token with a slash in it is stripped, in the comment and for the AI provider", async () => {
    const { stripUrlUserinfo } = await import("../../src/altimate/review/format")
    const { packagesFindings } = await import("../../src/altimate/review/project-rules")
    const { maskForAi } = await import("../../src/altimate/review/ai-review")
    const a = "Ab9" + "Qz7Lm"
    const b = "Xy3Kp" + "8Rt2Vw"
    for (const git of [`https://${a}/${b}@github.com/o/r.git`, `https://user:${a}/${b}@github.com/o/r.git`]) {
      expect(stripUrlUserinfo(git)).toBe("https://github.com/o/r.git")
      const yml = `packages:\n  - git: "${git}"\n    revision: main\n`
      const text = packagesFindings({ path: "packages.yml", status: "modified", diff: yml.split("\n").map((l) => "+" + l).join("\n") } as any, yml)
        .map((x) => x.title + " " + x.body)
        .join(" ")
      expect(text).toContain("github.com")
      for (const t of [a, b]) {
        expect(text).not.toContain(t)
        expect(maskForAi(yml)).not.toContain(t)
      }
    }
  })
})
