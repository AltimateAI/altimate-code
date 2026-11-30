// altimate_change start — `debug probe`: model resolution and result shape, with the provider stubbed
import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { Agent } from "../../../src/agent/agent"
import { Config } from "../../../src/config/config"
import { Provider } from "../../../src/provider/provider"
import { LLM } from "../../../src/session/llm"
import { probe, renderProbe } from "../../../src/altimate/debug/probe"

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
  fail?: (m: Provider.Model) => unknown
}) {
  spies.push(
    spyOn(Provider, "defaultModel").mockResolvedValue({ providerID: chat.providerID, modelID: chat.id } as never),
    spyOn(Provider, "getModel").mockResolvedValue(chat),
    opts.smallError
      ? spyOn(Provider, "getSmallModel").mockRejectedValue(opts.smallError)
      : spyOn(Provider, "getSmallModel").mockResolvedValue(opts.small as never),
    spyOn(Agent, "get").mockResolvedValue({ name: "title", mode: "primary", options: {}, permission: [] } as never),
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

  test("a small_model that cannot be resolved is a resolve failure, and a pasted key is only measured", async () => {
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
