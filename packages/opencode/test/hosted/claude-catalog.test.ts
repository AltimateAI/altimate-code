import { expect, spyOn } from "bun:test"
import { Effect, Layer } from "effect"
import { ClaudeAgent } from "../../src/altimate/provider/claude-agent"
import { ClaudeAgentCatalog } from "../../src/altimate/provider/claude-agent/catalog"
import { ClaudeProbe } from "../../src/altimate/provider/claude-agent/claude/probe"
import { ClaudeIO } from "../../src/altimate/provider/claude-agent/claude/io"
import { Instance } from "../../src/project/instance"
import { InstanceRef } from "../../src/effect/instance-ref"
import { testEffect } from "../lib/effect"

for (const hosted of [false, true]) {
  testEffect(Layer.empty).instance(`hosted=${hosted}: catalog uses the configured endpoint and filters ambient fallback`, () => Effect.gen(function* () {
    const previous = process.env.ALTIMATE_CODE_HOSTED
    const env = spyOn(ClaudeIO.real, "env").mockReturnValue({ ANTHROPIC_BASE_URL: "https://ambient.example" })
    const which = spyOn(ClaudeIO.real, "which").mockReturnValue("/fake/claude")
    const probe = spyOn(ClaudeProbe, "run").mockReturnValue(Effect.succeed({ version: "2.1.322", account: {}, models: [] }))
    const catalog = spyOn(ClaudeAgentCatalog, "update").mockResolvedValue(true)
    yield* Effect.addFinalizer(() => Effect.sync(() => {
      for (const spy of [env, which, probe, catalog]) spy.mockRestore()
      if (previous === undefined) delete process.env.ALTIMATE_CODE_HOSTED
      else process.env.ALTIMATE_CODE_HOSTED = previous
    }))
    process.env.ALTIMATE_CODE_HOSTED = hosted ? "1" : "0"
    const instance = yield* InstanceRef
    const check = yield* Effect.promise(() => Instance.restore(instance!, () => ClaudeAgent.loginCheck()))
    yield* Effect.promise(() => check.run())
    expect(catalog.mock.calls[0]?.[1]).toBe(hosted ? undefined : "https://ambient.example")
    yield* Effect.promise(() => Instance.restore(instance!, () => ClaudeAgent.configure({ baseURL: "https://configured.example" })))
    yield* Effect.promise(() => check.run())
    expect(catalog.mock.calls[1]?.[1]).toBe("https://configured.example")
  }))
}
