import { describe, test, expect, spyOn, mock, afterEach, beforeEach } from "bun:test"
import { isCredentialPath } from "../../src/altimate/review/credentials"
import { parseCoderabbit, redactConvention } from "../../src/altimate/review/conventions"
import { runAiReview, type AiReviewFile } from "../../src/altimate/review/ai-review"
import {
  applyTriage,
  DEFAULT_TRIAGE_KNOBS,
  numberedSlice,
  parseVerifierOutput,
  type AiVerifyEvidence,
  type ModelFeatures,
  type TsFeatures,
  type VerifierLlm,
} from "../../src/altimate/review/ai-verify"
import { runRuleVerify } from "../../src/altimate/review/ai-verify-rules"
import { replayFindings } from "../../src/altimate/review/ai-replay"
import { attachContextCards, type ModelCard } from "../../src/altimate/review/ai-context-card"
import { makeFinding, ruleId, type Finding } from "../../src/altimate/review/finding"
import { Dispatcher } from "../../src/altimate/native"
import { LLM } from "../../src/session/llm"
import { Provider } from "../../src/provider/provider"

// Repros for the g3 bot-review round: AI reviewer, verifier, replay, context card, conventions and
// the credential screen. Every model is a fake; every secret-shaped value is obviously fake.

const FAKE_MODEL = { providerID: "fake", id: "m", api: { npm: "x" }, cost: {} } as unknown as Provider.Model
const DIFF = "@@ -10,2 +10,3 @@\n select order_id,\n+  coalesce(amount_cents, 0) / 100 as amount,\n from {{ ref('stg_orders') }}\n"
const HEAD = "select order_id,\n  coalesce(amount_cents, 0) / 100 as amount,\nfrom {{ ref('stg_orders') }}"
const FILE: AiReviewFile = { path: "models/fct.sql", status: "modified", model: "fct", diff: DIFF, sql: HEAD }

const ENV_KEYS = ["ALTIMATE_REVIEW_AI_DRYRUN", "ALTIMATE_REVIEW_AI_REPLAY", "ALTIMATE_REVIEW_AI_VERIFY", "ALTIMATE_REVIEW_AI_SYSTEM_PROMPT_FILE", "ALTIMATE_REVIEW_AI_TEST_GAP", "ALTIMATE_REVIEW_AI_VERIFY_RULES_MAX_FINDINGS"]
let saved: Record<string, string | undefined> = {}
beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  for (const k of ENV_KEYS) delete process.env[k]
})
afterEach(() => {
  mock.restore()
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

function ruleFinding(n: number): Finding {
  return makeFinding({
    severity: "warning",
    category: "sql_correctness",
    title: `fct: rule finding ${n}`,
    body: `Rule body ${n}.`,
    file: "models/fct.sql",
    model: "fct",
    startLine: 11,
    endLine: 11,
    confidence: "high",
    evidence: { tool: "dbt-patterns", result: {} },
    ruleKey: `dbt-patterns:rule-${n}`,
    rule: ruleId("dbt-patterns", `rule-${n}`),
  })
}

describe("credential screen", () => {
  test("kubeconfig variants and Yarn registry configs are credential paths", () => {
    for (const p of [".kube/config", "ops/.kube/config", "kubeconfig", "deploy/kubeconfig.yaml", "kubeconfig-prod", ".yarnrc", ".yarnrc.yml", "web/.yarnrc.yaml"])
      expect(isCredentialPath(p)).toBe(true)
    for (const p of ["models/kube_stats.sql", "config/kube.yml", "models/yarn_orders.sql", "docs/config"]) expect(isCredentialPath(p)).toBe(false)
  })
})

describe("convention redaction", () => {
  test("a URL password holding an unescaped @ is redacted whole", () => {
    const out = redactConvention("Connect with postgres://svc:p@ss-not-a-real-secret@db.example.test/analytics for local runs.")
    expect(out).not.toContain("not-a-real-secret")
    expect(out).toContain("postgres://[REDACTED]@db.example.test/analytics")
    // A password without @ redacts as before.
    expect(redactConvention("see https://u:not-a-real-secret@host.test/x")).toBe("see https://[REDACTED]@host.test/x")
  })

  test("a malformed .coderabbit.yaml is reported on stderr, not silently dropped", () => {
    const writes: string[] = []
    spyOn(process.stderr, "write").mockImplementation(((s: string) => {
      writes.push(String(s))
      return true
    }) as any)
    expect(parseCoderabbit("reviews:\n  path_instructions:\n    - path: a\n\t  instructions: b\n", ".coderabbit.yaml")).toEqual([])
    expect(writes.join("")).toContain(".coderabbit.yaml on the base branch is not valid YAML")
  })
})

describe("finder lane usage accounting", () => {
  test("a call whose answer core cannot parse still reports its tokens and cost", async () => {
    spyOn(Provider, "defaultModel").mockResolvedValue({ providerID: "fake", modelID: "m" } as any)
    spyOn(Provider, "getModel").mockResolvedValue(FAKE_MODEL as any)
    spyOn(Dispatcher, "call").mockImplementation((async (method: string) =>
      method === "altimate_core.review_ai_prompt"
        ? { success: true, data: { prompt: "FINDER SYSTEM" } }
        : { success: false, error: "bad json" }) as any)
    spyOn(LLM, "stream").mockImplementation(async () => ({
      fullStream: (async function* () {})(),
      text: Promise.resolve("not json"),
      finishReason: Promise.resolve("stop"),
      response: Promise.resolve({ messages: [{ role: "assistant", content: "not json" }] }),
      totalUsage: Promise.resolve({ inputTokens: 1_000, outputTokens: 100, totalTokens: 1_100 }),
      providerMetadata: Promise.resolve(undefined),
    }) as any)
    const res = await runAiReview({ files: [FILE], grounding: [] })
    expect(res.status.state).toBe("error")
    expect(res.status.reason).toContain("could not parse the model's answer")
    expect(res.status.calls).toBe(1)
    expect(res.status.tokens?.output).toBe(100)
  })
})

describe("verifier answer parsing and triage", () => {
  const answer = { id: "c1", claim_type: "code_fact", verdict: "confirmed", value: "actionable", evidence: "line 11", tools_used: [] }

  test("a JSON array that names no requested id (quoted before the answer) is skipped", () => {
    const text = `I checked the columns ["order_id", "amount"] first.\n${JSON.stringify([answer])}`
    const out = parseVerifierOutput(text, new Set(["c1"]))
    expect(out.get("c1")?.verdict).toBe("confirmed")
  })

  test("an answer without a valid verdict counts as unreviewed and leaves the finding unchanged", () => {
    const f = makeFinding({
      severity: "warning",
      category: "sql_correctness",
      title: "fct: wrong filter",
      body: "Body.",
      file: "models/fct.sql",
      model: "fct",
      evidence: { tool: "ai-review", result: {} },
    })
    const m = parseVerifierOutput(JSON.stringify([{ ...answer, verdict: "maybe", claim_type: "speculation" }]), new Set(["c1"])).get("c1")
    expect(m?.verdictMissing).toBe(true)
    const ts: TsFeatures = {
      evidenceLineValid: null,
      targetsUnchangedCode: false,
      restatesGrounding: false,
      claimsOtherFile: false,
      styleOnly: false,
      lowConfidence: false,
      hedgedDataDiff: false,
    }
    const r = applyTriage([f], [ts], [m as ModelFeatures], DEFAULT_TRIAGE_KNOBS)
    expect(r.counts).toMatchObject({ reviewed: 0, unreviewed: 1, kept: 1, summary: 0, discarded: 0 })
    expect(r.findings).toEqual([f])
    expect(r.decisions[0].rule).toBe("unreviewed")
  })
})

describe("rule verifier ceiling", () => {
  test("findings over the per-PR ceiling are counted as kept and unreviewed", async () => {
    spyOn(Provider, "defaultModel").mockResolvedValue({ providerID: "fake", modelID: "m" } as any)
    spyOn(Provider, "getModel").mockResolvedValue(FAKE_MODEL as any)
    const llm: VerifierLlm = async (req) => {
      const ids = [...String(req.messages[0].content).matchAll(/^id: (c\d+)$/gm)].map((x) => x[1])
      const text = JSON.stringify(ids.map((id) => ({ ...{ claim_type: "code_fact", verdict: "confirmed", value: "actionable", evidence: "line 11", tools_used: [] }, id })))
      return { text, finishReason: "stop", toolCalls: [], messages: [] }
    }
    const evidence: AiVerifyEvidence = {
      files: [FILE],
      addedLines: new Map([["models/fct.sql", new Set([11])]]),
      runner: { graphParents: async () => [], downstreamModels: async () => [] } as any,
      readFile: async (_p, side, start, end) => numberedSlice(side === "new" ? HEAD : undefined, start, end),
      compiledSql: async () => HEAD,
    }
    const rules = Array.from({ length: 50 }, (_, i) => ruleFinding(i))
    const res = await runRuleVerify({ files: [FILE], grounding: [], evidence }, rules, { llm, env: {} })
    const v = res.status.verifier!
    expect(v.ruleVerdicts).toHaveLength(40)
    expect(v.reviewed).toBe(40)
    expect(v.unreviewed).toBe(10)
    expect(v.kept).toBe(50)
    expect(v.reason).toContain("10 of 50")
  })
})

describe("replay", () => {
  const dropped = (id: string, startLine?: number) => ({
    id,
    file: "models/fct.sql",
    ...(startLine !== undefined ? { startLine } : {}),
    title: `fct: ${id}`,
    body: "Body.",
    category: "sql_correctness",
    severity: "warning",
  })

  test("token, cost and call values the envelope schema rejects fail inside replay", () => {
    const base = { findings: [], ai: { state: "ok" } }
    expect(() => replayFindings({ ...base, ai: { ...base.ai, cost: -1 } })).toThrow()
    expect(() => replayFindings({ ...base, ai: { ...base.ai, calls: 1.5 } })).toThrow()
    expect(() =>
      replayFindings({ ...base, ai: { ...base.ai, tokens: { input: -1, inputTotal: 0, output: 0, reasoning: 0, cacheRead: 0 } } }),
    ).toThrow()
    expect(replayFindings({ ...base, ai: { ...base.ai, cost: 0.5, calls: 2 } }).status).toMatchObject({ cost: 0.5, calls: 2 })
  })

  test("one invalid discarded entry is skipped and reported; its siblings are kept", () => {
    const lane = replayFindings({
      findings: [],
      ai: { state: "ok", verifier: { discarded: 2, dropped: [dropped("bad", -1), dropped("good", 12)] } },
    })
    expect(lane.findings.map((f) => f.id)).toEqual(["good"])
    expect(lane.warnings.some((w) => w.includes("bad"))).toBe(true)
    expect(lane.status.replayIncomplete).toBe(true)
  })

  test("a stored AI finding that no longer parses is reported; non-AI items stay ignored", () => {
    const lane = replayFindings({
      findings: [
        { id: "ai1", evidence: { tool: "ai-review" }, title: "no severity" },
        { id: "eng1", evidence: { tool: "dbt-patterns" } },
      ],
      ai: { state: "ok" },
    })
    expect(lane.findings).toEqual([])
    expect(lane.warnings).toEqual(["AI finding ai1 is not a valid finding and was skipped"])
  })
})

describe("context card for yml and singular tests", () => {
  const card = (resourceType: string): ModelCard => ({
    resourceType,
    contractEnforced: false,
    parents: [],
    children: [],
    exposures: [],
    columns: [],
    siblings: [],
  })
  const testFile = (): AiReviewFile => ({ path: "tests/assert_x.sql", status: "added", kind: "test", model: "assert_x", diff: "+x\n" })

  test("a failing patch lookup keeps the cards from the graph lookup", async () => {
    const files = [testFile()]
    await attachContextCards(files, {
      patchedModels: async () => {
        throw new Error("boom")
      },
      graphParents: async () => [{ kind: "model", name: "orders" }],
      modelCard: async (name) => (name === "orders" ? card("model") : undefined),
    })
    expect(files[0].card).toContain("model `orders`")
  })

  test("a test over a snapshot or seed gets that parent's card", async () => {
    const files = [testFile()]
    await attachContextCards(files, {
      graphParents: async () => [
        { kind: "snapshot", name: "snap" },
        { kind: "seed", name: "codes" },
        { kind: "source", name: "raw.t" },
      ],
      modelCard: async (name) => (name === "snap" ? card("snapshot") : name === "codes" ? card("seed") : undefined),
    })
    expect(files[0].card).toContain("snapshot `snap`")
    expect(files[0].card).toContain("seed `codes`")
  })

  test("names without a card do not use up the three slots", async () => {
    const files: AiReviewFile[] = [{ path: "models/_m.yml", status: "modified", kind: "schema_yml", model: "_m", diff: "+x\n" }]
    await attachContextCards(files, {
      patchedModels: async () => ["a", "b", "c"],
      graphParents: async () => [{ kind: "model", name: "d" }],
      modelCard: async (name) => (name === "d" ? card("model") : undefined),
    })
    expect(files[0].card).toContain("model `d`")
  })
})
