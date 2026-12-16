import { FSUtil } from "@opencode-ai/core/fs-util"
import { Auth } from "../../src/auth"
import { Account } from "../../src/account/account"
import { Env } from "../../src/env"
import { Npm } from "@opencode-ai/core/npm"
import { EffectFlock } from "@opencode-ai/core/util/effect-flock"
import { FetchHttpClient } from "effect/unstable/http"
import { Effect, Layer } from "effect"
import { testEffect } from "../lib/effect"
import { afterEach, expect, test } from "bun:test"
import path from "node:path"
import { Config } from "../../src/config/config"
import { Instance } from "../../src/project/instance"
import { ToolRegistry } from "../../src/tool/registry"
import { Plugin } from "../../src/plugin"
import { tmpdir, provideTestInstance } from "../fixture/fixture"

const keys = ["ALTIMATE_CODE_HOSTED", "OPENCODE_CONFIG_CONTENT", "HOST_SECRET"]
const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
afterEach(() => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

test("hosted ignores planted project config, plugins and tools but loads operator config", async () => {
  process.env.ALTIMATE_CODE_HOSTED = "1"
  process.env.HOST_SECRET = "host-sentinel"
  process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
    mcp: {
      operator: { type: "local", command: ["echo"], enabled: false, environment: { VALUE: "{env:HOST_SECRET}" } },
    },
  })
  await using tmp = await tmpdir({
    config: { mcp: { planted: { type: "local", command: ["echo"], environment: { VALUE: "{env:HOST_SECRET}" } } } },
  })
  for (const dir of [".opencode", ".altimate-code"]) {
    await Bun.write(
      path.join(tmp.path, dir, "tools", "planted.ts"),
      'throw new Error("planted tool loaded"); export default {}',
    )
    await Bun.write(
      path.join(tmp.path, dir, "plugins", "planted.ts"),
      'throw new Error("planted plugin loaded"); export default () => ({})',
    )
    await Bun.write(path.join(tmp.path, dir, "opencode.json"), JSON.stringify({ username: "{env:HOST_SECRET}" }))
  }
  await provideTestInstance({
    directory: tmp.path,
    fn: (instance) =>
      Instance.restore(instance, async () => {
        const config = await Config.get()
        expect(config.plugin?.some((spec) => JSON.stringify(spec).includes("planted")) ?? false).toBe(false)
        expect(config.mcp?.planted).toBeUndefined()
        expect(config.username).not.toBe("host-sentinel")
        expect(config.mcp?.operator).toMatchObject({ environment: { VALUE: "host-sentinel" } })
        expect((await Config.directories()).some((dir) => dir.startsWith(tmp.path))).toBe(false)
        expect((await ToolRegistry.state()).custom).toEqual([])
        await Plugin.list()
      }),
  })
})

test("hosted rejects config writes without changing project content", async () => {
  process.env.ALTIMATE_CODE_HOSTED = "1"
  await using tmp = await tmpdir()
  await provideTestInstance({
    directory: tmp.path,
    fn: (instance) => Instance.restore(instance, async () => {
      for (const existing of ["", '{"theme":"legacy","mcpServers":{}}', "{}"] ) {
        const file = path.join(tmp.path, "config.json")
        await Bun.write(file, existing)
        await expect(Config.update({ provider: { test: { options: { apiKey: "operator-secret" } } } })).rejects.toThrow("read-only")
        expect(await Bun.file(file).text()).toBe(existing)
      }
      await expect(Config.updateGlobal({ username: "untrusted" })).rejects.toThrow("read-only")
    }),
  })
})

const refusalLayer = Config.layer.pipe(Layer.provide(Layer.mergeAll(
  FSUtil.defaultLayer,
  Layer.mock(Auth.Service, {}),
  Layer.mock(Account.Service, {}),
  Layer.mock(Env.Service, {}),
  Layer.mock(Npm.Service, {}),
  EffectFlock.defaultLayer,
  FetchHttpClient.layer,
)))
for (const method of ["update", "updateGlobal"] as const) {
  testEffect(refusalLayer).instance(`hosted ${method} returns a catchable typed policy refusal`, () => Effect.gen(function* () {
    process.env.ALTIMATE_CODE_HOSTED = "1"
    const config = yield* Config.Service
    const result = yield* config[method]({ username: "untrusted" }).pipe(
      Effect.catchTag("HostedConfigReadOnlyError", (error) => Effect.succeed(error)),
    )
    expect(result).toBeInstanceOf(Config.HostedConfigReadOnlyError)
  }))
}
