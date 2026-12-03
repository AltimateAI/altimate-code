// altimate_change start — `debug probe`: model resolution and result shape, with the provider stubbed
import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { Agent } from "../../../src/agent/agent"
import { Config } from "../../../src/config/config"
import { Provider } from "../../../src/provider/provider"
import { LLM } from "../../../src/session/llm"
import { printProbe, probe, renderProbe } from "../../../src/altimate/debug/probe"

const model = (providerID: string, id: string) => ({ providerID, id }) as unknown as Provider.Model
const chat = model("openai", "gpt-5")
const haiku = model("anthropic", "claude-haiku-4-5")

function stream(parts: unknown[]) {
  return {
    fullStream: (async function* () {
      for (const p of parts) yield p
    })(),
  } as unknown as Awaited<ReturnType<typeof LLM.stream>>
}

const spies: { mockRestore(): void }[] = []
afterEach(() => spies.splice(0).forEach((s) => s.mockRestore()))

function setup(opts: {
  smallModel?: string
  small?: Provider.Model
  smallError?: Error
  agentModel?: { providerID: string; modelID: string }
  chatError?: Error
  titleModel?: { providerID: string; modelID: string }
  titleError?: Error
  fail?: (m: Provider.Model) => unknown
}) {
  spies.push(
    spyOn(Provider, "defaultModel").mockResolvedValue({ providerID: chat.providerID, modelID: chat.id } as never),
    spyOn(Provider, "getModel").mockImplementation(async (providerID, modelID) => {
      if (opts.chatError) throw opts.chatError
      if (opts.titleError && opts.titleModel && modelID === opts.titleModel.modelID) throw opts.titleError
      return providerID === chat.providerID && modelID === chat.id ? chat : model(providerID, modelID)
    }),
    opts.smallError
      ? spyOn(Provider, "getSmallModel").mockRejectedValue(opts.smallError)
      : spyOn(Provider, "getSmallModel").mockResolvedValue(opts.small as never),
    spyOn(Agent, "defaultAgent").mockResolvedValue("builder"),
    spyOn(Agent, "get").mockImplementation(async (name: string) =>
      name === "builder"
        ? ({
            name,
            mode: "primary",
            options: {},
            permission: [],
            ...(opts.agentModel ? { model: opts.agentModel } : {}),
          } as never)
        : ({
            name: "title",
            mode: "primary",
            options: {},
            permission: [],
            ...(opts.titleModel ? { model: opts.titleModel } : {}),
          } as never),
    ),
    spyOn(Config, "get").mockResolvedValue({ small_model: opts.smallModel } as never),
  )
  const calls: { model: Provider.Model; small: boolean; tools: unknown }[] = []
  spies.push(
    spyOn(LLM, "stream").mockImplementation(async (input) => {
      calls.push({ model: input.model, small: input.small ?? false, tools: input.tools })
      const err = opts.fail?.(input.model)
      if (err) return stream([{ type: "error", error: err }])
      return stream([{ type: "text-delta", text: "the reply text" }])
    }),
  )
  return calls
}

describe("debug probe", () => {
  test("sends one tool-less request to the chat model and to the small model the title request uses", async () => {
    const calls = setup({ smallModel: "anthropic/claude-haiku-4-5", small: haiku })
    const results = await probe()
    expect(results.map((r) => [r.role, r.model, r.source, r.ok])).toEqual([
      ["chat model", "openai/gpt-5", "default model", true],
      ["small model (titles)", "anthropic/claude-haiku-4-5", "small_model", true],
    ])
    expect(calls.map((c) => [c.model.id, c.small, c.tools])).toEqual([
      ["gpt-5", false, {}],
      ["claude-haiku-4-5", true, {}],
    ])
    expect(renderProbe(results)).not.toContain("the reply text")
  })

  test("a rejected small model reports status and class, never the provider's message", async () => {
    const err = Object.assign(new Error("invalid x-api-key: the provider's message"), {
      name: "AI_APICallError",
      statusCode: 401,
    })
    setup({ smallModel: "anthropic/claude-haiku-4-5", small: haiku, fail: (m) => (m === haiku ? err : undefined) })
    const results = await probe()
    expect(results[0].ok).toBe(true)
    expect(results[1]).toMatchObject({
      ok: false,
      failedAt: "request",
      status: 401,
      errorType: "AI_APICallError",
      errorClass: "auth",
    })
    const out = renderProbe(results)
    expect(out).toContain("request FAILED: AI_APICallError, HTTP 401, class auth")
    expect(out).not.toContain("the provider's message")
  })

  test("with no small model for the provider the chat model is used, and the source says so", async () => {
    setup({})
    const results = await probe()
    expect(results[1]).toMatchObject({
      model: "openai/gpt-5",
      source: "chat model (no small model found for the provider)",
      ok: true,
    })
  })

  test("the default agent's own model is the chat model a new session uses", async () => {
    const calls = setup({ agentModel: { providerID: "anthropic", modelID: "claude-opus-4" } })
    const results = await probe()
    expect(results[0]).toMatchObject({ model: "anthropic/claude-opus-4", source: "builder agent", ok: true })
    expect(String(calls[0].model.id)).toBe("claude-opus-4")
  })

  test("a chat model that cannot be resolved is named in the failure", async () => {
    setup({ chatError: Object.assign(new Error("model not found"), { name: "ModelNotFoundError" }) })
    const results = await probe()
    expect(results[0]).toMatchObject({
      model: "openai/gpt-5",
      ok: false,
      failedAt: "resolve",
      errorType: "ModelNotFoundError",
    })
  })

  test("a title agent model that cannot be resolved is only measured when it is not a model id", async () => {
    setup({
      titleModel: { providerID: "openai", modelID: "my secret phrase" },
      titleError: Object.assign(new Error("model not found"), { name: "ModelNotFoundError" }),
    })
    const results = await probe()
    expect(results[1]).toMatchObject({
      ok: false,
      failedAt: "resolve",
      source: "title agent",
      model: "<unusual value, 23 characters>",
    })
  })

  test("printed output goes through the bundle's redaction", () => {
    const key = ["sk-proj-", "Ab3dEf6hIj9kLm2nOp5q"].join("")
    const out = printProbe(
      [{ role: "chat model", model: `openai/${key}`, source: "/Users/jdoe/proj/opencode.json", ok: true, ms: 5 }],
      { home: "/Users/jdoe", username: "jdoe" },
    )
    expect(out).not.toContain(key)
    expect(out).not.toContain("jdoe")
    expect(out).toContain("ok in 5 ms")
  })

  test("a small_model that cannot be resolved is a resolve failure, and an unusual value is only measured by its length", async () => {
    setup({
      smallModel: "not a model id at all",
      smallError: Object.assign(new Error("model not found"), { name: "ModelNotFoundError" }),
    })
    const results = await probe()
    expect(results[1]).toMatchObject({
      ok: false,
      failedAt: "resolve",
      errorType: "ModelNotFoundError",
      model: "<unusual value, 21 characters>",
    })
  })
})
// altimate_change end
