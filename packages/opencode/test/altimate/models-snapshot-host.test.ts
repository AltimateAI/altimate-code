// altimate_change - new file
//
// The entry points import `models-snapshot-host` so core's models loader serves the catalogue the fork already
// ships (src/provider/models-snapshot.ts). This checks the wiring: with no cache and no fetch, core's `get()`
// returns that module's catalogue.
import { afterAll, beforeAll, expect, test } from "bun:test"
import { readFile, rm } from "fs/promises"
import path from "path"
import { Effect, Layer } from "effect"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Global } from "@opencode-ai/core/global"
import { ModelsDev } from "@opencode-ai/core/models-dev"
import { testEffect } from "../lib/effect"

const ORIGINAL_MODELS_PATH = Flag.OPENCODE_MODELS_PATH
const ORIGINAL_DISABLE_FETCH = Flag.OPENCODE_DISABLE_MODELS_FETCH
beforeAll(async () => {
  // preload.ts points the loader at a fixture file; this test needs the path where no cache exists.
  Flag.OPENCODE_MODELS_PATH = undefined
  Flag.OPENCODE_DISABLE_MODELS_FETCH = true
  await rm(path.join(Global.Path.cache, "models.json"), { force: true })
})
afterAll(() => {
  Flag.OPENCODE_MODELS_PATH = ORIGINAL_MODELS_PATH
  Flag.OPENCODE_DISABLE_MODELS_FETCH = ORIGINAL_DISABLE_FETCH
  ModelsDev.provideSnapshot(undefined)
})

const it = testEffect(Layer.fresh(ModelsDev.defaultLayer))

it.live("with no models cache, core's loader serves the catalogue the build ships", () =>
  Effect.gen(function* () {
    yield* Effect.promise(() => import("../../src/altimate/models-snapshot-host"))
    const { snapshot } = yield* Effect.promise(
      // @ts-ignore — the generated module's literal type is too large to check
      () => import("../../src/provider/models-snapshot.js") as Promise<{ snapshot: Record<string, unknown> }>,
    )
    const catalogue = yield* ModelsDev.Service.use((s) => s.get())
    expect(Object.keys(catalogue).length).toBeGreaterThan(50)
    expect(Object.keys(catalogue).sort()).toEqual(Object.keys(snapshot).sort())
  }),
)

test("both entry points that run the server import the host module", async () => {
  // The test above imports the module itself, so it can't notice an entry point dropping the import.
  const src = path.join(import.meta.dir, "..", "..", "src")
  for (const entry of ["index.ts", path.join("cli", "tui", "worker.ts")]) {
    const text = await readFile(path.join(src, entry), "utf8")
    expect(text).toMatch(/^import "(\.\/|@\/)altimate\/models-snapshot-host"$/m)
  }
})
