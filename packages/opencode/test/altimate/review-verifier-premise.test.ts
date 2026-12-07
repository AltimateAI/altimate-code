import { describe, test, expect, spyOn, mock, afterEach, beforeEach } from "bun:test"
import path from "node:path"
import { promises as fs } from "node:fs"
import * as core from "@altimateai/altimate-core"
import {
  NO_VERIFIER_PREMISE,
  VERIFIER_PREMISE,
  runAiReview,
  withoutVerifierPremise,
  type AiReviewFile,
} from "../../src/altimate/review/ai-review"
import { runAiVerify, triage, DEFAULT_TRIAGE_KNOBS } from "../../src/altimate/review/ai-verify"
import { makeFinding } from "../../src/altimate/review/finding"
import { inlineEligible } from "../../src/altimate/review/format"
import { DEFAULT_POSTING_POLICY } from "../../src/altimate/review/verdict"
import { Dispatcher } from "../../src/altimate/native"
import { LLM } from "../../src/session/llm"
import { Provider } from "../../src/provider/provider"
import { tmpdir } from "../fixture/fixture"

const CORE_PROMPT = `You review dbt pull requests.\n\n${VERIFIER_PREMISE}\n\n## Output contract\nReturn a JSON array.`

const aiFile = (p: string): AiReviewFile => ({
  path: p,
  status: "modified",
  model: p.split("/").pop()!.replace(/\.\w+$/, ""),
  kind: "model_sql",
  diff: `@@ -1,2 +1,3 @@\n select a,\n+  b / 100 as amount,\n from t\n`,
  sql: "select a,\n  b / 100 as amount,\nfrom t\n",
})

const evidence = {
  files: [],
  isSymlink: async () => false,
  runner: {} as any,
  addedLines: new Map(),
  readFile: async () => undefined,
  compiledSql: async () => undefined,
}

/** Runs the lane with a stubbed core prompt and model; returns the system prompt the finder got. */
async function systemSent(input: Partial<Parameters<typeof runAiReview>[0]> = {}): Promise<string> {
  spyOn(Provider, "defaultModel").mockResolvedValue({ providerID: "fake", modelID: "m" } as any)
  spyOn(Provider, "getModel").mockResolvedValue({ providerID: "fake", id: "m", api: { npm: "x" }, cost: {} } as any)
  spyOn(Dispatcher, "call").mockImplementation((async (method: string) =>
    method === "altimate_core.review_ai_prompt"
      ? { success: true, data: { prompt: CORE_PROMPT } }
      : { success: true, data: { findings: [] } }) as any)
  const seen: any[] = []
  spyOn(LLM, "stream").mockImplementation(async (call: any) => {
    seen.push(call)
    return {
      fullStream: (async function* () {})(),
      text: Promise.resolve("[]"),
      finishReason: Promise.resolve("stop"),
      response: Promise.resolve({ messages: [] }),
      totalUsage: Promise.resolve(undefined),
      providerMetadata: Promise.resolve(undefined),
    } as any
  })
  await runAiReview({ files: [aiFile("models/marts/fct_orders.sql")], grounding: [], ...input })
  expect(seen.length).toBeGreaterThan(0)
  return String(seen[0].system[0])
}

describe("the finder is told about a verifier only when one runs", () => {
  // A developer's own prompt file must not change what these tests see.
  let savedPromptFile: string | undefined
  beforeEach(() => {
    savedPromptFile = process.env.ALTIMATE_REVIEW_AI_SYSTEM_PROMPT_FILE
    delete process.env.ALTIMATE_REVIEW_AI_SYSTEM_PROMPT_FILE
  })
  afterEach(() => {
    mock.restore()
    if (savedPromptFile === undefined) delete process.env.ALTIMATE_REVIEW_AI_SYSTEM_PROMPT_FILE
    else process.env.ALTIMATE_REVIEW_AI_SYSTEM_PROMPT_FILE = savedPromptFile
  })

  test("the claim is replaced by a precision instruction; a prompt without it is unchanged", () => {
    const out = withoutVerifierPremise(CORE_PROMPT)
    expect(out).not.toContain("verifier before it is posted")
    expect(out).toContain(NO_VERIFIER_PREMISE)
    expect(out.replace(NO_VERIFIER_PREMISE, VERIFIER_PREMISE)).toBe(CORE_PROMPT)
    expect(withoutVerifierPremise("an older core prompt")).toBe("an older core prompt")
  })

  test("verifier off (switch off, or no evidence for it): the finder is not told one exists", async () => {
    expect(await systemSent({ switches: { verify: false }, evidence })).toContain(NO_VERIFIER_PREMISE)
    mock.restore()
    expect(await systemSent({ switches: { verify: true } })).toContain(NO_VERIFIER_PREMISE)
  })

  test("verifier on: the core prompt is sent unchanged", async () => {
    const system = await systemSent({ switches: { verify: true }, evidence })
    expect(system).toContain(VERIFIER_PREMISE)
    expect(system).not.toContain(NO_VERIFIER_PREMISE)
  })

  test("an operator's prompt file is sent as written, verifier or not", async () => {
    await using tmp = await tmpdir()
    await using repo = await tmpdir({ git: true })
    const file = path.join(tmp.path, "prompt.md")
    await fs.writeFile(file, CORE_PROMPT)
    process.env.ALTIMATE_REVIEW_AI_SYSTEM_PROMPT_FILE = file
    const system = await systemSent({ switches: { verify: false }, reviewDir: repo.path })
    expect(system).toContain(VERIFIER_PREMISE)
  })

  test("the bundled core prompt either asks for nothing a verifier would filter, or carries the exact sentence this lane replaces", () => {
    // A core release that rewords the sentence fails here instead of silently skipping the swap:
    // any prompt that names a verifier, or asks for every or small defects, must carry it verbatim.
    const prompt = core.reviewAiSystemPrompt()
    if (/verifier|checked by|small ones|every such defect|report every/i.test(prompt)) expect(prompt).toContain(VERIFIER_PREMISE)
  })
})

describe("a finding the verifier never checked is not posted inline", () => {
  const f = { category: "sql_correctness" } as any
  const ts = {} as any

  test("no verdict (failed call, unparsable answer, skipped id): summary under the open fail mode", () => {
    expect(triage(f, ts, undefined, DEFAULT_TRIAGE_KNOBS)).toEqual({ decision: "summary", rule: "unreviewed" })
    expect(triage(f, ts, undefined, DEFAULT_TRIAGE_KNOBS, true)).toEqual({ decision: "summary", rule: "unreviewed_stopped" })
  })

  test("a verifier that fails before any batch answers moves every finding to the summary", async () => {
    const finding = makeFinding({
      severity: "warning",
      category: "sql_correctness",
      title: "fct: Division drops cents",
      body: "Integer division truncates `amount`.",
      file: "models/fct.sql",
      model: "fct",
      startLine: 11,
      endLine: 11,
      confidence: "medium",
      evidence: { tool: "ai-review", result: { confidence: "medium" } },
    })
    let llmCalls = 0
    const { findings, status } = await runAiVerify(
      {
        findings: [finding],
        grounding: [],
        evidence: {
          dialect: "snowflake",
          files: [{ path: "models/fct.sql", status: "modified", model: "fct", diff: "@@ -10,2 +10,3 @@\n a\n+b\n c\n" } as any],
          isSymlink: async () => false,
          addedLines: new Map([["models/fct.sql", new Set([11])]]),
          // Throws synchronously while the dbt graph is gathered, before any model call.
          runner: {
            graphParents: () => {
              throw new Error("manifest not loaded")
            },
          } as any,
          readFile: async () => undefined,
          compiledSql: async () => undefined,
        },
        model: { providerID: "fake", id: "verifier", api: { npm: "x" }, cost: {} } as any,
      },
      {
        llm: async () => {
          llmCalls++
          return { text: "[]", finishReason: "stop", toolCalls: [], messages: [] } as any
        },
        env: {},
      },
    )
    expect(llmCalls).toBe(0)
    expect(status).toMatchObject({ state: "error", kept: 0, summary: 1, unreviewed: 1 })
    expect(findings[0].tier).toBe("summary")
    expect(inlineEligible(findings[0], DEFAULT_POSTING_POLICY)).toBe(false)
  })

  test("the closed fail mode still discards it", () => {
    expect(triage(f, ts, undefined, { ...DEFAULT_TRIAGE_KNOBS, failMode: "closed" })).toEqual({ decision: "discard", rule: "unreviewed" })
  })
})
