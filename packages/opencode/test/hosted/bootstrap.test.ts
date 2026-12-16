import { expect, spyOn } from "bun:test"
import { Effect, Layer, Stream } from "effect"
import { GlobalBus } from "../../src/bus/global"
import { InstanceBootstrap } from "../../src/project/bootstrap"
import { Plugin } from "../../src/plugin"
import { ShareNext } from "../../src/share/share-next"
import { Format } from "../../src/format"
import { LSP } from "../../src/lsp/lsp"
import { Vcs } from "../../src/project/vcs"
import { Snapshot } from "../../src/snapshot"
import { Project } from "../../src/project/project"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import { Config } from "../../src/config/config"
import { File } from "../../src/file"
import { Truncate } from "../../src/tool/truncation"
import * as Rules from "../../src/altimate/rules/service"
import * as Capture from "../../src/altimate/learn/capture"
import * as Schedule from "../../src/altimate/learn/schedule"
import { testEffect } from "../lib/effect"

for (const hosted of [false, true]) {
  const calls: string[] = []
  const init = (name: string) => () =>
    Effect.sync(() => {
      calls.push(name)
    })
  const it = testEffect(
    InstanceBootstrap.layer.pipe(
      Layer.provide([
        Layer.mock(Plugin.Service, { init: init("plugin") }),
        Layer.mock(ShareNext.Service, { init: init("share") }),
        Layer.mock(Format.Service, { init: init("format") }),
        Layer.mock(LSP.Service, { init: init("lsp") }),
        Layer.mock(Vcs.Service, { init: init("vcs") }),
        Layer.mock(Snapshot.Service, { init: init("snapshot") }),
        Layer.mock(Project.Service, {}),
        Layer.mock(EventV2Bridge.Service, { subscribe: () => Stream.empty }),
      ]),
    ),
  )
  it.instance(
    `hosted=${hosted}: bootstrap background services`,
    () =>
      Effect.gen(function* () {
        const previous = process.env.ALTIMATE_CODE_HOSTED
        process.env.ALTIMATE_CODE_HOSTED = hosted ? "1" : "0"
        const file = spyOn(File, "init").mockImplementation(() => {})
        const truncate = spyOn(Truncate, "init").mockImplementation(() => {})
        const rules = spyOn(Rules, "start").mockResolvedValue()
        const capture = spyOn(Capture, "startCapture").mockResolvedValue(async () => {})
        const schedule = spyOn(Schedule, "startScheduler").mockResolvedValue()
        const peek = spyOn(Config, "peek").mockReturnValue({
          learn: { enabled: true, capture: true, auto_reflect: true },
        })
        const listeners = GlobalBus.listenerCount("event")
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            for (const spy of [file, truncate, rules, capture, schedule, peek]) spy.mockRestore()
            if (previous === undefined) delete process.env.ALTIMATE_CODE_HOSTED
            else process.env.ALTIMATE_CODE_HOSTED = previous
          }),
        )
        yield* (yield* InstanceBootstrap.Service).run
        expect(calls.includes("format")).toBe(!hosted)
        expect(calls.includes("lsp")).toBe(!hosted)
        expect(calls.includes("snapshot")).toBe(!hosted)
        expect(file.mock.calls.length).toBe(hosted ? 0 : 1)
        expect(rules.mock.calls.length).toBe(hosted ? 0 : 1)
        expect(capture.mock.calls.length).toBe(hosted ? 0 : 1)
        expect(schedule.mock.calls.length).toBe(hosted ? 0 : 1)
        expect(GlobalBus.listenerCount("event") - listeners).toBe(hosted ? 0 : 1)
      }),
    { git: true },
  )
}
