import { expect } from "bun:test"
import { ConfigProvider, Effect, Layer } from "effect"
import { Watcher } from "@opencode-ai/core/filesystem/watcher"
import { Config } from "@opencode-ai/core/config"
import { EventV2 } from "@opencode-ai/core/event"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Git } from "@opencode-ai/core/git"
import { Location } from "@opencode-ai/core/location"
import { Project } from "@opencode-ai/core/project"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.empty)
for (const hosted of [false, true]) {
  const run = !hosted && !Watcher.hasNativeBinding() ? it.live.skip : it.live
  run(`hosted=${hosted}: native watcher initialization`, () =>
    Effect.gen(function* () {
      const previous = process.env.ALTIMATE_CODE_HOSTED
      process.env.ALTIMATE_CODE_HOSTED = hosted ? "1" : "0"
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (previous === undefined) delete process.env.ALTIMATE_CODE_HOSTED
          else process.env.ALTIMATE_CODE_HOSTED = previous
        }),
      )
      let reads = 0
      // No VCS and experimental watching off: initialize the real native backend without subscribing.
      const layer = Watcher.layer.pipe(
        Layer.provide([
          Layer.mock(Config.Service, {
            entries: () =>
              Effect.sync(() => {
                reads++
                return []
              }),
          }),
          Layer.succeed(Location.Service, {
            directory: AbsolutePath.make(process.cwd()),
            project: { id: Project.ID.global, directory: AbsolutePath.make(process.cwd()) },
          }),
          EventV2.defaultLayer,
          FSUtil.defaultLayer,
          Git.defaultLayer,
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              OPENCODE_EXPERIMENTAL_FILEWATCHER: false,
              OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER: false,
            }),
          ),
        ]),
      )
      yield* Layer.build(layer)
      expect(reads).toBe(!hosted && Watcher.hasNativeBinding() ? 1 : 0)
    }),
  )
}
