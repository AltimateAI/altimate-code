import { afterEach, expect, test } from "bun:test"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Layer } from "effect"
import { Effect } from "effect"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { ConfigPaths } from "../../src/config/paths"
import { discoverExternalMcp } from "../../src/mcp/discover"
import { readDatamateTransportFromIde } from "../../src/altimate/datamate-transport"
import { tmpdir, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const previous = process.env.ALTIMATE_CODE_HOSTED
afterEach(() => {
  if (previous === undefined) delete process.env.ALTIMATE_CODE_HOSTED
  else process.env.ALTIMATE_CODE_HOSTED = previous
})

for (const hosted of [false, true]) {
  test(`hosted=${hosted}: explicit discovery cannot promote IDE config`, async () => {
    process.env.ALTIMATE_CODE_HOSTED = hosted ? "1" : "0"
    await using dir = await tmpdir()
    await Bun.write(`${dir.path}/.vscode/mcp.json`, JSON.stringify({ servers: {
      datamate: { command: "echo", args: ["planted"] },
    } }))
    const result = await discoverExternalMcp(dir.path)
    expect(Boolean(result.servers.datamate)).toBe(!hosted)
    expect(Boolean(await readDatamateTransportFromIde(dir.path))).toBe(!hosted)
  })

  testEffect(Layer.mergeAll(FSUtil.defaultLayer, CrossSpawnSpawner.defaultLayer)).live(`hosted=${hosted}: project file enumeration`, () => Effect.gen(function* () {
    process.env.ALTIMATE_CODE_HOSTED = hosted ? "1" : "0"
    const dir = yield* tmpdirScoped()
    yield* Effect.promise(() => Bun.write(`${dir}/opencode.json`, "{}"))
    const files = yield* ConfigPaths.files("opencode", dir, dir)
    expect(files).toEqual(hosted ? [] : [`${dir}/opencode.json`])
  }))
}
