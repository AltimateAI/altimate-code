// altimate_change - new file
//
// The entry points import `models-snapshot-host` so core's models loader serves the catalogue the fork already
// ships (src/provider/models-snapshot.ts). This checks the wiring: with no cache and no fetch, core's `get()`
// returns that module's catalogue.
import { afterAll, beforeAll, expect, test } from "bun:test"
import { rm } from "fs/promises"
import path from "path"
import { Effect, Layer } from "effect"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Global } from "@opencode-ai/core/global"
import { ModelsDev } from "@opencode-ai/core/models-dev"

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

test("with no models cache, core's loader serves the catalogue the build ships", async () => {
  await import("../../src/altimate/models-snapshot-host")
  // @ts-ignore — the generated module's literal type is too large to check
  const { snapshot } = await import("../../src/provider/models-snapshot.js")
  const catalogue = await Effect.runPromise(
    ModelsDev.Service.use((s) => s.get()).pipe(Effect.provide(Layer.fresh(ModelsDev.defaultLayer))),
  )
  expect(Object.keys(catalogue).length).toBeGreaterThan(50)
  expect(Object.keys(catalogue).sort()).toEqual(Object.keys(snapshot).sort())
})
