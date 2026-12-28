import { beforeEach, expect, test } from "bun:test"
import path from "path"
import { registerAll } from "../../src/altimate/native/dbt/register"
import { DbtManifestTool } from "../../src/altimate/tools/dbt-manifest"
import { Instance } from "../../src/project/instance"
import { tmpdir } from "../fixture/fixture"
import { initTool } from "./tool-fixture"

// Another test file in the same process may have called `Dispatcher.reset()`.
beforeEach(() => registerAll())

const MANIFEST = {
  metadata: {},
  nodes: { "model.p.orders": { resource_type: "model", name: "orders", config: {}, depends_on: { nodes: [] } } },
  sources: {},
}

async function run(directory: string, file: string) {
  return Instance.provide({
    directory,
    fn: async () => (await initTool(DbtManifestTool)).execute({ path: file }, {} as never),
  })
}

test("dbt_manifest says a missing manifest is missing, not that the project is empty", async () => {
  await using tmp = await tmpdir()
  const result = await run(tmp.path, "target/manifest.json")
  expect(result.title).toBe("Manifest: not found")
  expect(result.output).toContain(path.join(tmp.path, "target", "manifest.json"))
  expect(result.output).toContain("target-path")
  expect(result.output).not.toContain("Models: 0")
})

test("dbt_manifest reads a relative path from the session's project", async () => {
  await using tmp = await tmpdir()
  await Bun.write(path.join(tmp.path, "build_out", "manifest.json"), JSON.stringify(MANIFEST))
  const result = await run(tmp.path, "build_out/manifest.json")
  expect(result.output).toContain("Models: 1")
  expect(result.output).toContain("orders")
})

test("dbt_manifest reports a manifest it cannot read, not an empty project", async () => {
  await using tmp = await tmpdir()
  await Bun.write(path.join(tmp.path, "target", "manifest.json"), "hunter2secret=abc")
  const result = await run(tmp.path, "target/manifest.json")
  expect(result.title).toBe("Manifest: ERROR")
  expect(result.output).toContain("could not be read as a dbt manifest")
  // The runtime's JSON error quotes the text it stopped at.
  expect(JSON.stringify(result)).not.toContain("hunter2secret")
})
