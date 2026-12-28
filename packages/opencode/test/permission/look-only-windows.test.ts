// altimate_change - new file
// Runs look-only commands in the real Windows shells. `look-only.test.ts` only simulates them.
import { afterEach, describe, expect } from "bun:test"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Effect, Layer } from "effect"
import fs from "fs/promises"
import path from "path"
import { Agent } from "../../src/agent/agent"
import { InstanceRef } from "../../src/effect/instance-ref"
import { PermissionEvaluate } from "../../src/permission/evaluate"
import { Instance } from "../../src/project/instance"
import { MessageID, SessionID } from "../../src/session/schema"
import { Shell } from "../../src/shell/shell"
import { BashTool } from "../../src/tool/bash"
import { initTool } from "../altimate/tool-fixture"
import { disposeAllInstances, TestInstance, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.mergeAll(Agent.defaultLayer, CrossSpawnSpawner.defaultLayer))

afterEach(disposeAllInstances)

// CI plants a profile for both PowerShells and an `AutoRun` for cmd. Each prints this word.
const PLANTED = "planted"
const startupPlanted = process.env.LOOK_ONLY_STARTUP_PLANTED === "1"

const root = process.env.SystemRoot ?? "C:\\Windows"
const shells = {
  cmd: path.join(root, "System32", "cmd.exe"),
  powershell: path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
  pwsh: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
  bash: "C:\\Program Files\\Git\\bin\\bash.exe",
}

/** Sets variables until the test ends. */
const setEnv = (env: Record<string, string>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const before = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]))
      Object.assign(process.env, env)
      Shell.acceptable.reset()
      return before
    }),
    (before) =>
      Effect.sync(() => {
        for (const [key, value] of Object.entries(before)) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
        Shell.acceptable.reset()
      }),
  )

/** Runs `command` in the real tool, and returns what the builder's rules decide and what it prints. */
const run = Effect.fn("LookOnlyWindowsTest.run")(function* (command: string) {
  const instance = yield* InstanceRef
  const info = yield* Agent.Service.use((svc) => svc.get("builder"))
  const actions: string[] = []
  const result = yield* Effect.promise(() =>
    Instance.restore(instance!, async () => {
      const bash = await initTool(BashTool)
      const context = {
        sessionID: SessionID.make("ses_test"),
        messageID: MessageID.make("msg_test"),
        callID: "",
        agent: "builder",
        abort: AbortSignal.any([]),
        messages: [],
        metadata: () => {},
        ask: async (request: any) => {
          for (const { rule } of PermissionEvaluate.evaluateRequestPatterns(request, info!.permission))
            actions.push(rule.action)
        },
      }
      return bash.execute({ command, description: "look" }, context as any)
    }),
  )
  return { asked: actions.some((action) => action !== "allow"), output: result.output }
})

const project = {
  git: true,
  init: (directory: string) =>
    Effect.promise(async () => {
      await fs.mkdir(path.join(directory, "models", "my staging"), { recursive: true })
      await fs.writeFile(path.join(directory, "models", "orders.sql"), "")
      await fs.writeFile(path.join(directory, "models", "my staging", "stage.sql"), "")
    }),
}

describe.skipIf(process.platform !== "win32")("look-only commands in real Windows shells", () => {
  for (const [name, file] of Object.entries(shells)) {
    const list = name === "cmd" ? "dir" : "ls"
    const useShell = Effect.gen(function* () {
      yield* setEnv({ SHELL: file })
      expect(Shell.name(Shell.acceptable())).toBe(name)
    })

    it.instance(
      `${name} lists project files without asking`,
      () =>
        Effect.gen(function* () {
          yield* useShell
          const plain = yield* run(`${list} models`)
          expect(plain).toEqual({ asked: false, output: expect.stringContaining("orders.sql") })
          const quoted = yield* run(`${list} "models\\my staging"`)
          expect(quoted).toEqual({ asked: false, output: expect.stringContaining("stage.sql") })
        }),
      project,
    )

    it.instance(
      `${name} asks for other commands`,
      () =>
        Effect.gen(function* () {
          yield* useShell
          for (const command of [`${list} ..`, `${list} models > out.txt`, "echo hello"])
            expect([command, (yield* run(command)).asked]).toEqual([command, true])
        }),
      project,
    )

    it.instance(
      `${name} asks for a link that leads out of the project`,
      () =>
        Effect.gen(function* () {
          yield* useShell
          const { directory } = yield* TestInstance
          const outside = yield* tmpdirScoped()
          yield* Effect.promise(async () => {
            for (const link of ["link", "-r"]) await fs.symlink(outside, path.join(directory, link), "junction")
          })
          expect((yield* run(`${list} link`)).asked).toBe(true)
          if (name === "cmd") expect((yield* run("dir -r")).asked).toBe(true)
        }),
      project,
    )

    if (name === "cmd")
      it.instance(
        "cmd finds programs, but never runs a `where` from the project without asking",
        () =>
          Effect.gen(function* () {
            yield* useShell
            yield* setEnv({ PATHEXT: ".BAT" })
            const { directory } = yield* TestInstance
            const found = yield* run("where git")
            expect(found).toEqual({ asked: false, output: expect.stringMatching(/git\.exe/i) })
            yield* Effect.promise(() => fs.writeFile(path.join(directory, "where.bat"), `@echo ${PLANTED}`))
            expect((yield* run("where git")).asked).toBe(true)
          }),
        project,
      )

    if (startupPlanted && name !== "bash")
      it.instance(
        `${name} skips the user's startup script`,
        () =>
          Effect.gen(function* () {
            yield* useShell
            const look = yield* run(`${list} models`)
            expect(look.asked).toBe(false)
            expect(look.output).not.toContain(PLANTED)
            // The script does run for other commands in PowerShell. `spawn` always turns it off in cmd.
            const other = yield* run("echo hello")
            expect(other.output.includes(PLANTED)).toBe(name !== "cmd")
          }),
        project,
      )
  }
})
