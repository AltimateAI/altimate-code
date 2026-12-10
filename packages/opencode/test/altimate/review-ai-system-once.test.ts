import { describe, expect, spyOn, test, afterEach } from "bun:test"
import { MockLanguageModelV3 } from "ai/test"
import { simulateReadableStream } from "ai"
import { Auth } from "../../src/auth"
import { Config } from "../../src/config/config"
import { Plugin } from "../../src/plugin"
import { Instance } from "../../src/project/instance"
import { ProjectID } from "../../src/project/schema"
import { Provider } from "../../src/provider/provider"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { Dispatcher } from "../../src/altimate/native"
import { runAiReview } from "../../src/altimate/review/ai-review"
import { harnessVerifierLlm } from "../../src/altimate/review/ai-verify"
import { tmpdir } from "../fixture/fixture"

// The finder and verifier requests go through the real `LLM.stream` down to a mock language model,
// so the test sees the prompt the provider would receive.

const PROMPT = "You review dbt changes. Marker sentence for the system-prompt-once test."

const model: Provider.Model = {
  id: ModelID.make("plain-test"),
  providerID: ProviderID.make("openai"),
  api: { id: "plain-test", url: "https://example.invalid", npm: "@ai-sdk/openai" },
  name: "Test model",
  capabilities: {
    temperature: true,
    reasoning: false,
    attachment: false,
    toolcall: true,
    input: { text: true, audio: false, image: false, video: false, pdf: false },
    output: { text: true, audio: false, image: false, video: false, pdf: false },
    interleaved: false,
  },
  cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
  limit: { context: 200_000, output: 4096 },
  status: "active",
  options: {},
  headers: {},
  release_date: "2026-01-01",
}

function mockLanguage() {
  return new MockLanguageModelV3({
    provider: "openai",
    modelId: model.api.id,
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: "text-start" as const, id: "t" },
          { type: "text-delta" as const, id: "t", delta: "[]" },
          { type: "text-end" as const, id: "t" },
          {
            type: "finish" as const,
            finishReason: { unified: "stop" as const, raw: "stop" },
            usage: {
              inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 1, text: 1, reasoning: 0 },
            },
          },
        ],
        initialDelayInMs: null,
        chunkDelayInMs: null,
      }),
    }),
  })
}

/** Occurrences of the prompt across the system messages of one outgoing request. */
function systemCount(language: MockLanguageModelV3, call = 0): number {
  const prompt = language.doStreamCalls[call].prompt
  const text = prompt
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n")
  return text.split(PROMPT).length - 1
}

async function inInstance<T>(fn: () => Promise<T>): Promise<T> {
  await using dir = await tmpdir()
  return Instance.restore(
    {
      directory: dir.path,
      worktree: dir.path,
      project: { id: ProjectID.global, worktree: dir.path, time: { created: 0, updated: 0 }, sandboxes: [] },
    },
    fn,
  )
}

describe("AI review requests carry the system prompt once", () => {
  const spies: { mockRestore(): void }[] = []
  afterEach(() => {
    while (spies.length) spies.pop()!.mockRestore()
  })
  function harness(language: MockLanguageModelV3) {
    spies.push(
      spyOn(Provider, "getLanguage").mockResolvedValue(language),
      spyOn(Provider, "getProvider").mockResolvedValue({
        id: model.providerID,
        name: "Test provider",
        source: "config",
        env: [],
        options: {},
        models: {},
      }),
      spyOn(Config, "get").mockResolvedValue({}),
      spyOn(Auth, "get").mockResolvedValue(undefined),
      spyOn(Plugin, "trigger").mockImplementation(async (_name, _input, output) => output),
    )
  }

  test("finder", async () => {
    const language = mockLanguage()
    harness(language)
    spies.push(
      spyOn(Provider, "defaultModel").mockResolvedValue({ providerID: model.providerID, modelID: model.id }),
      spyOn(Provider, "getModel").mockResolvedValue(model),
    )
    const call = Dispatcher.call.bind(Dispatcher)
    spies.push(
      spyOn(Dispatcher, "call").mockImplementation((async (method: string, params: unknown) =>
        method === "altimate_core.review_ai_prompt"
          ? { success: true, data: { prompt: PROMPT } }
          : (call as any)(method, params)) as any),
    )
    // An operator prompt file would replace the mocked PROMPT, so both overrides are cleared.
    const prev = process.env.ALTIMATE_REVIEW_AI_VERIFY
    const prevPromptFile = process.env.ALTIMATE_REVIEW_AI_SYSTEM_PROMPT_FILE
    delete process.env.ALTIMATE_REVIEW_AI_VERIFY
    delete process.env.ALTIMATE_REVIEW_AI_SYSTEM_PROMPT_FILE
    try {
      await inInstance(() =>
        runAiReview({
          files: [{ path: "models/a.sql", status: "modified", model: "a", diff: "@@ -1 +1 @@\n+select 1\n" }],
          grounding: [],
        }),
      )
    } finally {
      if (prev !== undefined) process.env.ALTIMATE_REVIEW_AI_VERIFY = prev
      if (prevPromptFile !== undefined) process.env.ALTIMATE_REVIEW_AI_SYSTEM_PROMPT_FILE = prevPromptFile
    }
    expect(language.doStreamCalls.length).toBeGreaterThan(0)
    for (let i = 0; i < language.doStreamCalls.length; i++) expect(systemCount(language, i)).toBe(1)
  })

  test("verifier", async () => {
    const language = mockLanguage()
    harness(language)
    await inInstance(() =>
      harnessVerifierLlm(model)({
        system: PROMPT,
        messages: [{ role: "user", content: "Verify these findings." }],
        tools: {},
        toolChoice: "none",
        abort: new AbortController().signal,
      }),
    )
    expect(language.doStreamCalls).toHaveLength(1)
    expect(systemCount(language)).toBe(1)
  })
})
