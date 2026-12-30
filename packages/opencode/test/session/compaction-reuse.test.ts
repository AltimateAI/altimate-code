import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { jsonSchema, tool } from "ai"
import { ClaudeAgent } from "../../src/altimate/provider/claude-agent"
import { begin } from "../../src/altimate/session/run-budget-effort"
import type { Agent } from "../../src/agent/agent"
import type { Provider } from "../../src/provider/provider"
import { CompactionReuse } from "../../src/session/compaction-reuse"
import type { LLM } from "../../src/session/llm"
import type { MessageV2 } from "../../src/session/message-v2"
import { Session } from "../../src/session"
import { MessageID, PartID, SessionID } from "../../src/session/schema"

const sessionID = SessionID.make("ses_reuse")
const model = {
  id: "model",
  providerID: "provider",
  api: { id: "model", npm: "@ai-sdk/openai-compatible" },
  limit: { context: 130_000, output: 32_000 },
  capabilities: { input: {}, output: {} },
  options: {},
} as unknown as Provider.Model

const USER = MessageID.make("msg_1")
const REPLY = MessageID.make("msg_2")

const user = (id = USER, text = "Tidy the files.") =>
  ({
    info: { id, sessionID, role: "user", time: { created: 1 } },
    parts: [{ id: PartID.ascending(), messageID: id, sessionID, type: "text", text }],
  }) as unknown as MessageV2.WithParts

const assistant = (input: { cached?: number; uncached?: number; info?: object; text?: string; id?: MessageID } = {}) => {
  const id = input.id ?? REPLY
  return {
    info: {
      id,
      sessionID,
      role: "assistant",
      parentID: USER,
      providerID: "provider",
      modelID: "model",
      time: { created: 2 },
      tokens: {
        input: input.uncached ?? 5_000,
        output: 500,
        reasoning: 500,
        cache: { read: input.cached ?? 84_000, write: 0 },
      },
      ...input.info,
    },
    parts: [{ id: PartID.ascending(), messageID: id, sessionID, type: "text", text: input.text ?? "On it." }],
  } as unknown as MessageV2.WithParts
}

const chat = {
  messageID: REPLY,
  sessionID,
  model,
  user: { id: USER },
  agent: { name: "builder" },
  system: ["project rules"],
  environment: ["today"],
  abort: new AbortController().signal,
  tools: { bash: tool({ description: "run", inputSchema: jsonSchema({ type: "object" }), execute: async () => "ran" }) },
  messages: [{ role: "user", content: "Tidy the files." }],
} as unknown as LLM.StreamInput

const agent = { name: "compaction", mode: "primary", permission: [], options: {} } as unknown as Agent.Info

const build = (input: Partial<Parameters<typeof CompactionReuse.summaryRequest>[0]> = {}) =>
  CompactionReuse.summaryRequest({
    request: CompactionReuse.capture(chat, [user()]),
    history: [user(), assistant()],
    model,
    agent,
    messageID: MessageID.make("msg_summary"),
    instruction: "Summarize.",
    safetyFraction: 0.8,
    abort: new AbortController().signal,
    ...input,
  })

const retrieval = process.env.ALTIMATE_TOOL_RETRIEVAL
afterEach(() => {
  if (retrieval === undefined) delete process.env.ALTIMATE_TOOL_RETRIEVAL
  else process.env.ALTIMATE_TOOL_RETRIEVAL = retrieval
})

describe("CompactionReuse.summaryRequest", () => {
  test("keeps the chat's request and appends the reply and the instruction", async () => {
    const request = (await build())!
    expect(request.messages[0]).toBe(chat.messages[0]!)
    expect(request.messages.map((message) => message.role)).toEqual(["user", "assistant", "user"])
    expect(JSON.stringify(request.messages.at(-1))).toContain("Summarize.")
    for (const key of ["system", "environment", "agent", "user"] as const) expect(request[key]).toBe(chat[key] as any)
    expect(request.toolChoice).toBeUndefined()
  })

  test("declares the same tools without a way to run them", async () => {
    const request = (await build())!
    expect(Object.keys(request.tools)).toEqual(["bash"])
    expect(request.tools.bash!.description).toBe("run")
    expect(request.tools.bash!.execute).toBeUndefined()
    expect(chat.tools.bash!.execute).toBeDefined()
  })

  test("has nothing to reuse after a restart", async () => {
    expect(await build({ request: undefined })).toBeUndefined()
  })

  test("is not used for another model", async () => {
    expect(await build({ model: { ...model, id: "other" } as Provider.Model })).toBeUndefined()
    expect(await build({ model: { ...model, providerID: "other" } as Provider.Model })).toBeUndefined()
  })

  test("is not used when the compaction agent has its own request settings", async () => {
    for (const own of [
      { model: { providerID: "provider", modelID: "small" } },
      { temperature: 0 },
      { topP: 0.5 },
      { options: { reasoningEffort: "low" } },
    ])
      expect(await build({ agent: { ...agent, ...own } as Agent.Info })).toBeUndefined()
  })

  test("is not used once the cache may have expired", async () => {
    const request = CompactionReuse.capture(chat, [user()])
    expect(await build({ request: { ...request, sentAt: Date.now() - 4 * 60_000 } })).toBeDefined()
    expect(await build({ request: { ...request, sentAt: Date.now() - 5 * 60_000 } })).toBeUndefined()
  })

  test("is not used while the run this task belongs to is finishing without tools", async () => {
    const get = spyOn(Session, "get").mockImplementation((async () => ({ parentID: "ses_parent" })) as any)
    const end = begin("ses_parent", true)
    try {
      expect(await build()).toBeUndefined()
    } finally {
      end()
      get.mockRestore()
    }
  })

  test("is not used for a Claude Agent model, which would run it as a chat turn", async () => {
    const claude = { ...model, api: { ...model.api, npm: ClaudeAgent.PACKAGE } } as Provider.Model
    expect(await build({ model: claude })).toBeUndefined()
  })

  test("is not used when tools are picked per request, because the picks change the prefix", async () => {
    process.env.ALTIMATE_TOOL_RETRIEVAL = "1"
    expect(await build()).toBeUndefined()
  })

  test("needs most of the chat to have come from the cache", async () => {
    expect(await build({ history: [user(), assistant({ cached: 74_000, uncached: 26_000 })] })).toBeUndefined()
    expect(await build({ history: [user(), assistant({ cached: 76_000, uncached: 24_000 })] })).toBeDefined()
    expect(await build({ history: [user(), assistant({ cached: 0, uncached: 0 })] })).toBeUndefined()
  })

  test("needs room for the new messages and the summary", async () => {
    // 89k sent, 1k written, 16k reserved: about 24k of the 130k window is left for the reply and the instruction.
    expect(await build({ history: [user(), assistant({ text: "word ".repeat(40_000) })] })).toBeUndefined()
    expect(await build({ model: { ...model, limit: { context: 105_000, output: 32_000 } } as Provider.Model })).toBeUndefined()
    // Never more than the model can write.
    expect(await build({ model: { ...model, limit: { context: 105_000, output: 8_000 } } as Provider.Model })).toBeDefined()
  })

  test("checks a separate prompt limit without the summary's room", async () => {
    const limited = (input: number) =>
      build({ model: { ...model, limit: { context: 130_000, input, output: 32_000 } } as Provider.Model })
    // About 91k of prompt.
    expect(await limited(95_000)).toBeDefined()
    expect(await limited(90_000)).toBeUndefined()
  })

  test("needs the reply to the kept request as the next message", async () => {
    const other = MessageID.make("msg_0")
    expect(await build({ history: [user()] })).toBeUndefined()
    expect(await build({ history: [user(), assistant({ id: other })] })).toBeUndefined()
    expect(await build({ history: [user(other), user(), assistant()] })).toBeUndefined()
    expect(await build({ history: [user(), assistant({ info: { error: { name: "APIError" } } })] })).toBeUndefined()
  })
})
