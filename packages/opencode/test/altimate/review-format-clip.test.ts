// Posted text clips and escapes (format.ts): escapes apply in a GitHub comment only and never
// inside a code span; every clip is code-point safe and never ends inside an entity; an inline
// comment stays under GitHub's 65,536-character body limit.
import { describe, expect, test } from "bun:test"
import { buildEnvelope, type VerdictEnvelope } from "../../src/altimate/review/verdict"
import { makeFinding, type Finding } from "../../src/altimate/review/finding"
import {
  clampBody,
  clipUnits,
  FOLD_MAX,
  INLINE_BODY_MAX,
  inlineComments,
  projectLabel,
  renderSummary,
} from "../../src/altimate/review/format"
import { BUDGET_REASON, PROJECT_FILE_REASON } from "../../src/altimate/review/multi-project"

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
const CUT_ENTITY = /&#?[A-Za-z0-9]*…/

function finding(over: Partial<Parameters<typeof makeFinding>[0]> & Partial<Finding> = {}): Finding {
  return makeFinding({
    severity: "warning",
    category: "sql_quality",
    title: "m: t",
    body: "body",
    file: "models/m.sql",
    model: "m",
    confidence: "high",
    tier: "inline",
    startLine: 3,
    endLine: 3,
    evidence: { tool: "rule-catalog", result: { rule: "x" } },
    ruleKey: "x:t",
    ...over,
  } as Parameters<typeof makeFinding>[0])
}

const withLedger = (reason: string): VerdictEnvelope =>
  buildEnvelope({ findings: [], tier: "lite", mode: "comment", scope: { notReviewed: [{ path: "models/a_b.sql", reason }] } })

describe("emphasis escapes in the Not reviewed ledger", () => {
  test("terminal output prints the reason as written", () => {
    const md = renderSummary(withLedger("excluded by glob analytics_dbt/**/*.sql"), { terminal: true, allowSilent: false, maxChars: Infinity })
    expect(md).toContain("excluded by glob analytics_dbt/**/*.sql (1):")
    expect(md).not.toContain("\\_")
  })

  test("a GitHub comment escapes emphasis outside code spans only", () => {
    const md = renderSummary(withLedger("excluded by `models/**/_tmp_*.sql` in analytics_dbt"), { allowSilent: false })
    expect(md).toContain("excluded by `models/**/_tmp_*.sql` in analytics\\_dbt (1):")
  })
})

describe("fixed reasons that hold code spans", () => {
  test("are not wrapped in another code span", () => {
    for (const reason of [BUDGET_REASON, PROJECT_FILE_REASON.layout]) {
      const env = buildEnvelope({
        findings: [],
        tier: "lite",
        mode: "comment",
        scope: { unverified: [{ path: "p/models/x.sql", reason, kind: "failed" }], notReviewed: [] },
      })
      const md = renderSummary(env, { allowSilent: false })
      // One code span holding the reason without literal backticks.
      expect(md).toContain("`" + reason.replace(/`/g, "").slice(0, 60))
      expect(md).not.toContain("``")
    }
  })
})

describe("code-point-safe clips", () => {
  const emoji = "😀".repeat(200)
  test("no clip leaves half a surrogate pair", () => {
    expect(projectLabel(emoji)).not.toMatch(LONE_SURROGATE)
    expect(clampBody("x" + emoji, 101)).not.toMatch(LONE_SURROGATE)
    expect(clipUnits("x" + emoji, 10)).not.toMatch(LONE_SURROGATE)
    const env = withLedger("r")
    env.scope!.notReviewed = [{ path: "x" + emoji + ".sql", reason: "r" }]
    expect(renderSummary(env, { allowSilent: false })).not.toMatch(LONE_SURROGATE)
  })

  test("a clip never ends inside an entity", () => {
    expect(clipUnits("ab&#8203;c", 5)).toBe("ab")
    expect(clipUnits("ab&lt;c", 4)).toBe("ab")
    const ai = finding({ title: "<".repeat(400), evidence: { tool: "ai-review", result: {} }, origin: "ai" } as Partial<Finding>)
    const det = finding({ title: "m: " + "<".repeat(400), ruleKey: "x:det" })
    for (const f of [ai, det]) {
      const env = buildEnvelope({ findings: [f], tier: "lite", mode: "comment" })
      const md = renderSummary(env, { alreadyPosted: new Set([f.id]) })
      expect(md).not.toMatch(CUT_ENTITY)
    }
  })

  test("raw text keeps an ampersand and what follows it: only a cut inside a complete entity moves back", () => {
    expect(clipUnits("R&D budget", 3)).toBe("R&D")
    expect(clipUnits("Fix R&D totals", 7)).toBe("Fix R&D")
    expect(clipUnits("a & b", 3)).toBe("a &")
    expect(clipUnits("x &amp; y", 5)).toBe("x ")
    // An AI title cut right after `R&D` still shows `R&D` in the posted comment.
    const ai = finding({ title: "R&D" + " x".repeat(200), evidence: { tool: "ai-review", result: {} }, origin: "ai" } as Partial<Finding>)
    const env = buildEnvelope({ findings: [ai], tier: "lite", mode: "comment" })
    expect(renderSummary(env, { alreadyPosted: new Set([ai.id]) })).toMatch(/R(&amp;|&)D/)
  })

  test("provider-bound clips (PR description, prompt paths) never leave half a surrogate pair", async () => {
    const { promptPath } = await import("../../src/altimate/review/ai-review")
    const { verifierTools } = await import("../../src/altimate/review/ai-verify")
    expect(promptPath("models/" + emoji)).not.toMatch(LONE_SURROGATE)
    const tools = verifierTools({
      files: [],
      runner: {} as never,
      addedLines: new Map(),
      readFile: async () => undefined,
      compiledSql: async () => undefined,
      isSymlink: async () => false,
      prTitle: "t",
      prBody: "x" + emoji.repeat(10),
    })
    expect(await tools.pr_description.run({})).not.toMatch(LONE_SURROGATE)
  })
})

describe("memoizeByPath", () => {
  test("one call per path for the run; a rejection is not kept", async () => {
    const { memoizeByPath } = await import("../../src/altimate/review/run")
    const calls: string[] = []
    let fail = true
    const f = memoizeByPath(async (p: string) => {
      calls.push(p)
      if (p === "bad" && fail) throw new Error("x")
      return p.length
    })
    expect(await Promise.all([f("a"), f("a"), f("bb"), f("a")])).toEqual([1, 1, 2, 1])
    expect(calls).toEqual(["a", "bb"])
    await expect(f("bad")).rejects.toThrow()
    fail = false
    expect(await f("bad")).toBe(3)
  })
})

describe("inline comment size", () => {
  test("a very long title is capped and the body stays under GitHub's limit", () => {
    const env = buildEnvelope({ findings: [finding({ title: "m: " + "wide_column, ".repeat(10_000) })], tier: "lite", mode: "comment" })
    const [c] = inlineComments(env).comments
    expect(c.body.length).toBeLessThan(2_000)
  })

  test("at most FOLD_MAX findings fold into one lead; the rest are deferred to the summary", () => {
    const lead = finding({ ruleKey: "x:lead" })
    const members = Array.from({ length: FOLD_MAX + 30 }, (_, i) =>
      ({ ...finding({ file: `models/m${i}.sql`, model: `m${i}`, ruleKey: `x:m${i}` }), groupedInto: lead.id }) as Finding,
    )
    const env = buildEnvelope({ findings: [lead, ...members], tier: "lite", mode: "comment" })
    const plan = inlineComments(env)
    expect(plan.folded).toHaveLength(FOLD_MAX)
    expect(plan.comments[0].body.length).toBeLessThan(INLINE_BODY_MAX)
    expect(plan.deferred.length).toBeGreaterThanOrEqual(30)
  })
})

describe("uncapped output", () => {
  test("terminal output over 60,000 characters is not cut to GitHub's comment limit", () => {
    const findings = Array.from({ length: 200 }, (_, i) => finding({ file: `models/m${i}.sql`, model: `m${i}`, ruleKey: `x:${i}`, body: "b".repeat(500) }))
    const md = renderSummary(buildEnvelope({ findings, tier: "lite", mode: "comment" }), { maxChars: Infinity, inline: false, terminal: true })
    expect(md.length).toBeGreaterThan(60_000)
    expect(md).not.toContain("cut to fit GitHub's comment limit")
  })
})

describe("merged repeats and the verifier's demotion", () => {
  test("an AI finding moved to the summary never merges into a kept one's inline comment", async () => {
    const { mergeRepeats } = await import("../../src/altimate/review/finding")
    const ai = (line: number, decision?: string) =>
      finding({
        title: "m: possible fan-out",
        body: `body ${line}`,
        startLine: line,
        endLine: line,
        ruleKey: `ai:${line}`,
        evidence: { tool: "ai-review", result: decision ? { verification: { decision } } : {} },
        origin: "ai",
      } as Partial<Finding>)
    const merged = mergeRepeats([ai(3), ai(5, "summary")])
    expect(merged).toHaveLength(2)
    const env = buildEnvelope({ findings: merged, tier: "lite", mode: "comment" })
    const bodies = inlineComments(env).comments.map((c) => c.body).join("\n")
    expect(bodies).not.toContain("body 5")
  })
})

describe("bidirectional controls", () => {
  test("never reach posted or printed text", async () => {
    const { stripControl } = await import("../../src/altimate/tools/dbt-pr-review")
    const rlo = "‮"
    const f = finding({ title: `m: price${rlo}gnp.exe`, body: `see${rlo} here`, ruleKey: "x:bidi" })
    const env = buildEnvelope({ findings: [f], tier: "lite", mode: "comment" })
    for (const md of [renderSummary(env, { inline: false }), renderSummary(env, { terminal: true, maxChars: Infinity, inline: false }), inlineComments(env).comments[0].body])
      expect(md).not.toMatch(/[؜‎‏‪-‮⁦-⁩]/)
    expect(stripControl(`a${rlo}b⁦c`)).toBe("abc")
  })
})
