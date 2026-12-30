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

// altimate_change start — not a manifest, and a manifest written between the two reads
test("dbt_manifest reports a JSON file that is not a manifest, not an empty project", async () => {
  const cases = [
    "[]",
    JSON.stringify({ name: "pkg", version: "1.0.0" }),
    JSON.stringify({ nodes: [] }),
    // Something the parser can count, still not a manifest.
    JSON.stringify({ sources: { "source.p.orders": { name: "orders", resource_type: "source" } } }),
    JSON.stringify({ nodes: [{ resource_type: "model", name: "orders" }] }),
  ]
  for (const content of cases) {
    await using tmp = await tmpdir()
    await Bun.write(path.join(tmp.path, "target", "manifest.json"), content)
    const result = await run(tmp.path, "target/manifest.json")
    expect(result.title).toBe("Manifest: ERROR")
    expect(result.output).not.toContain("Models: 0")
  }
})

test("dbt_manifest reports a valid empty manifest as an empty project", async () => {
  await using tmp = await tmpdir()
  await Bun.write(path.join(tmp.path, "target", "manifest.json"), JSON.stringify({ metadata: {}, nodes: {}, sources: {} }))
  const result = await run(tmp.path, "target/manifest.json")
  expect(result.output).toContain("Models: 0")
})

test("dbt_manifest parses again when dbt wrote the manifest between its two reads", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "target", "manifest.json")
  const { Dispatcher } = await import("../../src/altimate/native")
  const { parseManifest } = await import("../../src/altimate/native/dbt/manifest")
  let calls = 0
  Dispatcher.register("dbt.manifest", async (params: any) => {
    calls++
    const parsed = await parseManifest(params)
    // The first parse sees no file; dbt then finishes writing it before the tool looks again.
    if (calls === 1) await Bun.write(file, JSON.stringify(MANIFEST))
    return parsed
  })
  const result = await run(tmp.path, "target/manifest.json")
  expect(result.output).toContain("Models: 1")
  expect(calls).toBe(2)
})
// altimate_change end
