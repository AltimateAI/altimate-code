import { describe, test, expect, spyOn, mock, afterEach } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { replayFindings } from "../../src/altimate/review/ai-replay"
import { aiVerifierNote } from "../../src/altimate/review/format"
import { runAiVerify, type AiVerifyEvidence, type VerifierLlm } from "../../src/altimate/review/ai-verify"
import { runAiReview, type AiLaneStatus, type AiReviewFile } from "../../src/altimate/review/ai-review"
import { makeFinding, ruleId, type Finding } from "../../src/altimate/review/finding"
import { Dispatcher } from "../../src/altimate/native"
import { LLM } from "../../src/session/llm"
import { Provider } from "../../src/provider/provider"

/**
 * Replay mode (`ALTIMATE_REVIEW_AI_REPLAY`): the generator's findings come from
 * an earlier envelope and only the verifier runs. Every model here is scripted;
 * no test reaches a provider.
 */

const DIFF =
  "@@ -10,2 +10,3 @@\n select order_id,\n+  coalesce(amount_cents, 0) / 100 as amount,\n from {{ ref('stg_orders') }}\n"
const FILE: AiReviewFile = { path: "models/fct.sql", status: "modified", model: "fct", diff: DIFF }
const FAKE_MODEL = { providerID: "fake", id: "verifier", api: { npm: "x" }, cost: {} } as unknown as Provider.Model
const TOKENS = { input: 30_000, inputTotal: 32_000, output: 2_000, reasoning: 0, cacheRead: 2_000 }

/** A finding as the generator lane builds it. */
function generated(title: string, category: Finding["category"] = "sql_correctness", over: Record<string, unknown> = {}) {
  return makeFinding({
    severity: "warning",
    category,
    title: `fct: ${title}`,
    body: `${title}: integer division truncates \`amount\`.`,
    file: "models/fct.sql",
    model: "fct",
    startLine: 11,
    endLine: 11,
    confidence: "medium",
    evidence: { tool: "ai-review", result: { confidence: "medium" } },
    ruleKey: `ai:${category}:${title}`,
    rule: ruleId("ai-review", category),
    ...over,
  })
}

function evidence(): AiVerifyEvidence {
  const head = "select order_id,\n  coalesce(amount_cents, 0) / 100 as amount,\nfrom {{ ref('stg_orders') }}"
  return {
    files: [FILE],
    isSymlink: async () => false,
    addedLines: new Map([["models/fct.sql", new Set([11])]]),
    prTitle: "Fix revenue rounding",
    runner: { graphParents: async () => [], downstreamModels: async () => [] } as any,
    readFile: async (_p, side) => (side === "new" ? head : undefined),
    compiledSql: async () => head,
  }
}

const answer = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  claim_type: "code_fact",
  verdict: "confirmed",
  value: "actionable",
  requires_assumed_input: false,
  evidence: "line 11: coalesce(amount_cents, 0) / 100",
  tools_used: ["compiled_sql"],
  ...over,
})

/** Five generator findings, one per verifier outcome: verified, summary, refuted, nit, unreviewed. */
const GENERATED = [
  generated("Division drops cents"),
  generated("Upstream column may be renamed", "sql_correctness", { body: "`stg_orders` may rename `amount_cents`." }),
  generated("Null amounts become zero"),
  generated("Alias style", "sql_quality", { confidence: "low", evidence: { tool: "ai-review", result: { confidence: "low" } } }),
  generated("Missing test on amount", "test_coverage"),
]
const VERDICTS = [
  answer("c1"),
  answer("c2", { claim_type: "cross_file", verdict: "unverifiable", tools_used: [] }),
  answer("c3", { verdict: "refuted", evidence: "line 11 keeps nulls via coalesce" }),
  answer("c4", { claim_type: "convention", value: "nit" }),
]

/** An envelope as an earlier verifier run left it: kept findings tiered and stamped, the rest dropped. */
async function storedEnvelope(): Promise<{ envelope: any; status: AiLaneStatus }> {
  const llm: VerifierLlm = async () => ({
    text: JSON.stringify(VERDICTS),
    finishReason: "stop",
    toolCalls: [],
    messages: [],
  })
  const v = await runAiVerify(
    { findings: GENERATED, grounding: [], evidence: evidence(), model: FAKE_MODEL },
    { llm, env: {} },
  )
  const status: AiLaneStatus = { state: "ok", model: "fake/m", durationMs: 1, tokens: TOKENS, cost: 0.12, calls: 1, verifier: v.status }
  // What the envelope stores: posting tier from policy, origin stamped, sorted by severity and file.
  // Envelopes from earlier builds carry the verifier's evidence as a `Verified:` body suffix; the
  // fixture keeps one so the replay's reversal of it stays covered.
  const suffix = (f: Finding) => {
    const ver = (f.evidence?.result as any)?.verification
    return ver?.rule === "verified" && ver.evidence ? `${f.body}\n\nVerified: ${ver.evidence}` : f.body
  }
  const findings = [...v.findings].reverse().map((f) => ({ ...f, body: suffix(f), origin: "ai", tier: f.tier ?? "inline" }))
  const engine = makeFinding({ severity: "warning", category: "sql_quality", title: "engine", body: "b", file: "models/fct.sql", evidence: { tool: "dbt.manifest" } })
  return { envelope: JSON.parse(JSON.stringify({ findings: [engine, ...findings], ai: status })), status }
}

describe("replayFindings (envelope → the generator's findings)", () => {
  test("round trip: same ids as kept ∪ dropped, in the generator's order, as the generator built them", async () => {
    const { envelope, status } = await storedEnvelope()
    const kept = envelope.findings.filter((f: any) => f.evidence?.tool === "ai-review").map((f: any) => f.id)
    const dropped = status.verifier!.dropped!.map((d) => d.id)
    expect(kept).toHaveLength(3)
    expect(dropped).toHaveLength(2)
    // The fixture exercises every reversal: a Verified suffix, a summary tier, a verification record.
    expect(envelope.findings.some((f: any) => f.body.includes("\n\nVerified: "))).toBe(true)
    // One summary by triage, one never checked (an omitted id: open fail mode moves it there).
    expect(status.verifier!.summary).toBe(2)

    const lane = replayFindings(envelope)
    expect(new Set(lane.findings.map((f) => f.id))).toEqual(new Set([...kept, ...dropped]))
    expect(lane.findings).toEqual(GENERATED)
    expect(lane.warnings).toEqual([])
    expect(lane.status).toEqual({ state: "ok", model: "fake/m", tokens: TOKENS, cost: 0.12, calls: 1, replayed: true })
  })

  test("a dropped list shorter than the discard count marks the replay incomplete", async () => {
    const { envelope } = await storedEnvelope()
    envelope.ai.verifier.dropped = envelope.ai.verifier.dropped.slice(0, 1)
    const lane = replayFindings(envelope)
    expect(lane.findings).toHaveLength(4)
    expect(lane.status.replayIncomplete).toBe(true)
    expect(lane.warnings.join("\n")).toContain("discarded 2 findings but the envelope lists 1")
  })

  test("an envelope from a run without the verifier replays its AI findings unchanged", () => {
    // Orchestrator post-processing (origin, tier, preExisting, evidenceLine) is undone too.
    const f = { ...GENERATED[0], origin: "ai", tier: "inline", preExisting: true, evidenceLine: "select 1" }
    const lane = replayFindings({ findings: [f], ai: { state: "ok", calls: 1 } })
    expect(lane.findings).toEqual([GENERATED[0]])
    expect(lane.status).toEqual({ state: "ok", calls: 1, replayed: true })
  })

  test("a partly failed lane keeps its failed files, so the ledger still lists them", () => {
    const lane = replayFindings({
      findings: [],
      ai: { state: "ok", calls: 2, reason: "1 of 2 calls failed: boom", failedCalls: 1, unreviewed: ["models/b.sql"] },
    })
    expect(lane.status.unreviewed).toEqual(["models/b.sql"])
    expect(lane.status.failedCalls).toBe(1)
  })

  test("an envelope without an AI lane cannot be replayed", () => {
    expect(() => replayFindings({ findings: [] })).toThrow("no AI lane status")
  })
})

describe("runAiReview with ALTIMATE_REVIEW_AI_REPLAY", () => {
  const saved = { ...process.env }
  const dirs: string[] = []
  afterEach(() => {
    mock.restore()
    for (const k of ["ALTIMATE_REVIEW_AI_REPLAY", "ALTIMATE_REVIEW_AI_VERIFY", "ALTIMATE_REVIEW_AI_VERIFY_FAIL"]) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  const write = (data: string) => {
    const dir = mkdtempSync(path.join(tmpdir(), "ai-replay-"))
    dirs.push(dir)
    const p = path.join(dir, "stored.json")
    writeFileSync(p, data)
    return p
  }

  test("verifier off: no model or core call; the stored findings and generator usage come back, marked replayed", async () => {
    const { envelope } = await storedEnvelope()
    process.env.ALTIMATE_REVIEW_AI_REPLAY = write(JSON.stringify(envelope))
    delete process.env.ALTIMATE_REVIEW_AI_VERIFY
    const stream = spyOn(LLM, "stream")
    const core = spyOn(Dispatcher, "call")
    const getModel = spyOn(Provider, "getModel")
    const res = await runAiReview({ files: [FILE], grounding: [], evidence: evidence() })
    expect(stream).not.toHaveBeenCalled()
    expect(core).not.toHaveBeenCalled()
    expect(getModel).not.toHaveBeenCalled()
    expect(res.findings.map((f) => f.id)).toEqual(GENERATED.map((f) => f.id))
    expect(res.status).toMatchObject({ state: "ok", replayed: true, tokens: TOKENS, cost: 0.12, calls: 1 })
    expect(res.status.verifier).toBeUndefined()
  })

  test("verifier on: only the verifier calls the model", async () => {
    const { envelope } = await storedEnvelope()
    process.env.ALTIMATE_REVIEW_AI_REPLAY = write(JSON.stringify(envelope))
    process.env.ALTIMATE_REVIEW_AI_VERIFY = "1"
    spyOn(Provider, "defaultModel").mockResolvedValue({ providerID: "fake", modelID: "m" } as any)
    spyOn(Provider, "getModel").mockResolvedValue(FAKE_MODEL as any)
    const core = spyOn(Dispatcher, "call")
    const agents: string[] = []
    spyOn(LLM, "stream").mockImplementation(async (input: any) => {
      agents.push(input.agent.name)
      const text = JSON.stringify(VERDICTS)
      return {
        fullStream: (async function* () {})(),
        text: Promise.resolve(text),
        finishReason: Promise.resolve("stop"),
        response: Promise.resolve({ messages: [{ role: "assistant", content: text }] }),
        totalUsage: Promise.resolve({ inputTokens: 1_000, outputTokens: 100, totalTokens: 1_100 }),
        providerMetadata: Promise.resolve(undefined),
      } as any
    })
    const res = await runAiReview({ files: [FILE], grounding: [], evidence: evidence() })
    expect(agents).toEqual(["dbt-ai-verifier"])
    expect(core).not.toHaveBeenCalledWith("altimate_core.review_ai_prompt", expect.anything())
    expect(res.status).toMatchObject({ state: "ok", replayed: true, tokens: TOKENS, calls: 1 })
    expect(res.status.verifier).toMatchObject({ reviewed: 4, kept: 1, summary: 2, discarded: 2, unreviewed: 1 })
    expect(res.status.verifier?.tokens?.inputTotal).toBe(1_000)
  })

  test("verifier on but no usable model: the replayed findings stand in the summary, verifier skipped", async () => {
    const { envelope } = await storedEnvelope()
    process.env.ALTIMATE_REVIEW_AI_REPLAY = write(JSON.stringify(envelope))
    process.env.ALTIMATE_REVIEW_AI_VERIFY = "1"
    spyOn(Provider, "defaultModel").mockResolvedValue({ providerID: "fake", modelID: "missing" } as any)
    spyOn(Provider, "getModel").mockRejectedValue(new Error("model not found"))
    const stream = spyOn(LLM, "stream")
    const res = await runAiReview({ files: [FILE], grounding: [], evidence: evidence() })
    expect(stream).not.toHaveBeenCalled()
    expect(res.findings.map((f) => f.id)).toEqual(GENERATED.map((f) => f.id))
    // Never checked, so never inline.
    expect(res.findings.every((f) => f.tier === "summary")).toBe(true)
    expect(res.status).toMatchObject({ state: "ok", replayed: true })
    expect(res.status.verifier).toMatchObject({ state: "skipped", reviewed: 0, kept: 0, summary: GENERATED.length })
    expect(res.status.verifier?.reason).toContain("no usable model")
    // The comment names the reason with fixed text, and counts the findings once.
    expect(aiVerifierNote({ ai: res.status as any, findings: res.findings })).toBe(
      `Advisory AI verifier was skipped (no usable model): 0 AI finding(s) discarded, ${GENERATED.length} moved to the summary; none of these were reviewed.`,
    )
  })

  test("verifier on but no usable model, closed fail mode: the replayed findings are discarded", async () => {
    const { envelope } = await storedEnvelope()
    process.env.ALTIMATE_REVIEW_AI_REPLAY = write(JSON.stringify(envelope))
    process.env.ALTIMATE_REVIEW_AI_VERIFY = "1"
    process.env.ALTIMATE_REVIEW_AI_VERIFY_FAIL = "closed"
    spyOn(Provider, "defaultModel").mockResolvedValue({ providerID: "fake", modelID: "missing" } as any)
    spyOn(Provider, "getModel").mockRejectedValue(new Error("model not found"))
    const res = await runAiReview({ files: [FILE], grounding: [], evidence: evidence() })
    expect(res.findings).toEqual([])
    expect(res.status.verifier).toMatchObject({ state: "skipped", kept: 0, summary: 0, discarded: GENERATED.length })
    expect(aiVerifierNote({ ai: res.status as any, findings: res.findings })).toBe(
      `Advisory AI verifier was skipped (no usable model): ${GENERATED.length} AI finding(s) discarded, 0 moved to the summary; none of these were reviewed.`,
    )
  })

  test("a replayed envelope is operator input: refused inside the checkout, foreign files left out", async () => {
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true)
    const { envelope } = await storedEnvelope()
    // A copy inside the repository checkout is refused before it is read.
    process.env.ALTIMATE_REVIEW_AI_REPLAY = path.join(process.cwd(), "package.json")
    const inside = await runAiReview({ files: [FILE], grounding: [] })
    expect(inside.status).toMatchObject({ state: "error", replayed: true })
    expect(stderr.mock.calls.map((c) => String(c[0])).join("")).toContain("is inside the git work tree")
    // A finding on a file this run's lane was not given is left out.
    const foreign = { ...envelope.findings.at(-1), id: "f_foreign", file: "models/other.sql" }
    const dir = mkdtempSync(path.join(tmpdir(), "ai-replay-"))
    try {
      const p = path.join(dir, "stored.json")
      writeFileSync(p, JSON.stringify({ ...envelope, findings: [...envelope.findings, foreign] }))
      process.env.ALTIMATE_REVIEW_AI_REPLAY = p
      delete process.env.ALTIMATE_REVIEW_AI_VERIFY
      const res = await runAiReview({ files: [FILE], grounding: [] })
      expect(res.findings.map((f) => f.id)).toEqual(GENERATED.map((f) => f.id))
      expect(stderr.mock.calls.map((c) => String(c[0])).join("")).toContain("1 finding(s) on files this run's AI lane was not given were left out")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("only the files this run sends: a finding on a deleted (unsent) file and a stored unreviewed path of another run are left out", async () => {
    const { envelope } = await storedEnvelope()
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true)
    // The same file, deleted in this run: the lane would not send it.
    const deleted = { ...FILE, status: "deleted" as const }
    process.env.ALTIMATE_REVIEW_AI_REPLAY = write(JSON.stringify({ ...envelope, ai: { ...envelope.ai, unreviewed: ["models/elsewhere.sql", FILE.path] } }))
    delete process.env.ALTIMATE_REVIEW_AI_VERIFY
    const res = await runAiReview({ files: [deleted], grounding: [] })
    expect(res.findings).toEqual([])
    const kept = await runAiReview({ files: [FILE], grounding: [] })
    expect(kept.status.unreviewed).toEqual([FILE.path])
    stderr.mockRestore()
  })

  test("a missing or unparsable file is an error on stderr, never a generator call", async () => {
    const stream = spyOn(LLM, "stream")
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true)
    for (const p of [path.join(tmpdir(), "does-not-exist-ai-replay.json"), write("{ not json")]) {
      process.env.ALTIMATE_REVIEW_AI_REPLAY = p
      const res = await runAiReview({ files: [FILE], grounding: [] })
      expect(res.findings).toEqual([])
      expect(res.status).toMatchObject({ state: "error", replayed: true })
      // Fixed text in public output; the detail is in the job log only.
      expect(res.status.reason).toBe("the stored AI review could not be replayed. See the job log for details.")
    }
    expect(stream).not.toHaveBeenCalled()
    expect(stderr.mock.calls.map((c) => String(c[0])).join("")).toContain("ai_error check=replay")
  })
})
