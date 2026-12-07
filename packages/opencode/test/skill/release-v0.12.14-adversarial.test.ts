import { describe, test, expect } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import * as core from "@altimateai/altimate-core"
import {
  NO_VERIFIER_PREMISE,
  VERIFIER_PREMISE,
  operatorPromptFile,
  withoutVerifierPremise,
} from "../../src/altimate/review/ai-review"
import { toSummary, triageKnobs } from "../../src/altimate/review/ai-verify"
import { makeFinding, verifierDemoted } from "../../src/altimate/review/finding"
import { inlineEligible } from "../../src/altimate/review/format"
import { DEFAULT_POSTING_POLICY } from "../../src/altimate/review/verdict"
import { ENGINE } from "../../src/altimate/native/dbt/column-answer"

/**
 * v0.12.14 release: `@altimateai/altimate-core` 0.10.0 (the defect-focused AI finder
 * prompt) and #1918 (the finder is told about a verifier only when one runs; an
 * unchecked finding never posts inline). Adversarial inputs for the prompt swap,
 * the operator prompt file switch, the fail mode and the summary demotion.
 */

const pkg = JSON.parse(readFileSync(path.join(import.meta.dir, "../../package.json"), "utf8"))
const pinned: string = pkg.dependencies["@altimateai/altimate-core"]

describe("core 0.10.0 is the core that runs", () => {
  test("the installed core is the pinned version, and the column-answer ENGINE names it", () => {
    const installed = JSON.parse(
      readFileSync(require.resolve("@altimateai/altimate-core/package.json"), "utf8"),
    ).version
    expect(pinned).toBe("0.10.0")
    expect(installed).toBe(pinned)
    expect(ENGINE).toBe(`altimate-core ${pinned}`)
  })
})

describe("swapping the verifier sentence in the real core prompt", () => {
  const prompt = core.reviewAiSystemPrompt()
  const swapped = withoutVerifierPremise(prompt)

  test("only the one sentence changes; the rest of the prompt is byte-identical", () => {
    const [before, after] = prompt.split(VERIFIER_PREMISE)
    expect(swapped).toBe(before + NO_VERIFIER_PREMISE + after)
    expect(swapped).not.toContain(VERIFIER_PREMISE)
    expect(swapped.split(NO_VERIFIER_PREMISE).length - 1).toBe(1)
  })

  test("the swapped prompt makes no verifier claim and keeps the output contract and the 8-finding cap", () => {
    expect(swapped).not.toMatch(/checked by a separate verifier/i)
    expect(swapped).not.toMatch(/including small ones/i)
    expect(swapped).toContain("Cap the array at 8")
    expect(swapped).toContain("## Output contract")
    expect(swapped).toContain("## Untrusted input")
  })

  test("swapping twice changes nothing more", () => {
    expect(withoutVerifierPremise(swapped)).toBe(swapped)
  })
})

describe("withoutVerifierPremise on prompts it should leave alone", () => {
  test("an empty prompt stays empty", () => {
    expect(withoutVerifierPremise("")).toBe("")
  })

  test("an older core prompt with no verifier sentence is returned unchanged", () => {
    const old = "You review dbt pull requests.\n\nWhen in doubt, stay silent.\n\n## Output contract\nReturn a JSON array."
    expect(withoutVerifierPremise(old)).toBe(old)
  })

  test("replacement-pattern text in the prompt is not expanded", () => {
    const tricky = `Cost is $& and $1 and $$.\n\n${VERIFIER_PREMISE}\n\nThen $' and $\`.`
    const out = withoutVerifierPremise(tricky)
    expect(out).toBe(`Cost is $& and $1 and $$.\n\n${NO_VERIFIER_PREMISE}\n\nThen $' and $\`.`)
    expect(NO_VERIFIER_PREMISE).not.toContain("$")
  })

  test("a near-miss of the sentence (one character changed) is not swapped", () => {
    const nearMiss = VERIFIER_PREMISE.replace("posted.", "posted!")
    expect(withoutVerifierPremise(nearMiss)).toBe(nearMiss)
  })

  test("the sentence repeated is swapped once, the core prompt carries it once", () => {
    const twice = `${VERIFIER_PREMISE} ${VERIFIER_PREMISE}`
    expect(withoutVerifierPremise(twice)).toBe(`${NO_VERIFIER_PREMISE} ${VERIFIER_PREMISE}`)
    expect(core.reviewAiSystemPrompt().split(VERIFIER_PREMISE).length - 1).toBe(1)
  })
})

describe("the operator prompt file switch", () => {
  test("unset or empty means the core prompt", () => {
    expect(operatorPromptFile({})).toBeUndefined()
    expect(operatorPromptFile({ ALTIMATE_REVIEW_AI_SYSTEM_PROMPT_FILE: "" })).toBeUndefined()
    expect(operatorPromptFile({ ALTIMATE_REVIEW_AI_SYSTEM_PROMPT_FILE: undefined })).toBeUndefined()
  })

  test("a set path is returned as given, traversal included (the path check happens on read)", () => {
    expect(operatorPromptFile({ ALTIMATE_REVIEW_AI_SYSTEM_PROMPT_FILE: "prompts/finder.md" })).toBe("prompts/finder.md")
    expect(operatorPromptFile({ ALTIMATE_REVIEW_AI_SYSTEM_PROMPT_FILE: "../../etc/passwd" })).toBe("../../etc/passwd")
  })
})

describe("the verifier fail mode", () => {
  test("open is the default; only the exact value `closed` discards", () => {
    expect(triageKnobs({}).failMode).toBe("open")
    expect(triageKnobs({ ALTIMATE_REVIEW_AI_VERIFY_FAIL: "closed" }).failMode).toBe("closed")
    for (const v of ["CLOSED", " closed", "closed ", "1", "true", "", "open"])
      expect(triageKnobs({ ALTIMATE_REVIEW_AI_VERIFY_FAIL: v }).failMode).toBe("open")
  })
})

describe("an unchecked finding demoted to the summary never posts inline", () => {
  const base = {
    severity: "critical" as const,
    category: "sql_correctness" as const,
    title: "fct: join fans out",
    body: "The join to `orders` is not on its key.",
    file: "models/fct.sql",
    model: "fct",
    startLine: 3,
    endLine: 3,
    confidence: "high" as const,
  }

  test("a critical, high-confidence, inline-tier finding goes to the summary and keeps its other evidence", () => {
    const f = makeFinding({ ...base, tier: "inline", evidence: { tool: "ai-review", result: { confidence: "high", cites: "AGENTS.md" } } })
    expect(inlineEligible(f, DEFAULT_POSTING_POLICY)).toBe(true)
    const s = toSummary(f, "unreviewed")
    expect(s.tier).toBe("summary")
    expect(verifierDemoted(s)).toBe(true)
    expect(inlineEligible(s, DEFAULT_POSTING_POLICY)).toBe(false)
    expect((s.evidence?.result as Record<string, unknown>).cites).toBe("AGENTS.md")
    expect((s.evidence?.result as Record<string, unknown>).verification).toEqual({ decision: "summary", rule: "unreviewed" })
  })

  test("a later re-tier to inline cannot undo the demotion", () => {
    const s = toSummary(makeFinding({ ...base, evidence: { tool: "ai-review", result: {} } }), "unreviewed_stopped")
    expect(inlineEligible({ ...s, tier: "inline" }, DEFAULT_POSTING_POLICY)).toBe(false)
  })

  test("evidence with no result, or a non-object result, still demotes", () => {
    const none = toSummary(makeFinding({ ...base }), "unreviewed")
    expect(none.evidence?.tool).toBe("ai-review")
    expect(verifierDemoted(none)).toBe(true)
    const str = toSummary(makeFinding({ ...base, evidence: { tool: "ai-review", result: "raw text" as any } }), "unreviewed")
    expect(verifierDemoted(str)).toBe(true)
    expect(inlineEligible(str, DEFAULT_POSTING_POLICY)).toBe(false)
  })

  test("demotion does not mutate the original finding", () => {
    const f = makeFinding({ ...base, tier: "inline", evidence: { tool: "ai-review", result: { confidence: "high" } } })
    const snapshot = JSON.stringify(f)
    toSummary(f, "unreviewed")
    expect(JSON.stringify(f)).toBe(snapshot)
  })
})
