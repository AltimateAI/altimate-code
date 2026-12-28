import { afterAll, beforeEach, expect, test } from "bun:test"
import path from "path"
import * as Dispatcher from "../../src/altimate/native/dispatcher"
import { registerAll } from "../../src/altimate/native/connections/register"
import { DbtProfilesTool } from "../../src/altimate/tools/dbt-profiles"
import { Instance } from "../../src/project/instance"
import { tmpdir } from "../fixture/fixture"
import { initTool } from "./tool-fixture"

let asked: unknown
beforeEach(() => {
  Dispatcher.register("dbt.profiles", async (params) => {
    asked = params
    return { success: true, connections: [], connection_count: 0 }
  })
})
// Put the real handler back for the other test files in this process.
afterAll(() => registerAll())

test("dbt_profiles looks in the session's project unless told otherwise", async () => {
  await using tmp = await tmpdir()
  const run = (args: { projectDir?: string }) =>
    Instance.provide({
      directory: tmp.path,
      fn: async () => (await initTool(DbtProfilesTool)).execute(args, {} as never),
    })
  await run({})
  expect(asked).toMatchObject({ projectDir: tmp.path })
  await run({ projectDir: "analytics" })
  expect(asked).toMatchObject({ projectDir: path.join(tmp.path, "analytics") })
})
