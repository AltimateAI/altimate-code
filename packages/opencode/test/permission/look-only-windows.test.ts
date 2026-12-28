// altimate_change - new file
// Runs look-only commands in the real Windows shells. `look-only.test.ts` only simulates them.
import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import fs from "fs/promises"
import path from "path"
import { Agent } from "../../src/agent/agent"
import { PermissionEvaluate } from "../../src/permission/evaluate"
import { Instance } from "../../src/project/instance"
import { MessageID, SessionID } from "../../src/session/schema"
import { Shell } from "../../src/shell/shell"
import { BashTool } from "../../src/tool/bash"
import { InstanceRef } from "../../src/effect/instance-ref"
import { initTool } from "../altimate/tool-fixture"
import { disposeAllInstances, provideTestInstance, tmpdir } from "../fixture/fixture"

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

describe.skipIf(process.platform !== "win32")("look-only commands in real Windows shells", () => {
  for (const [name, file] of Object.entries(shells)) {
    /** Runs `command` in the real tool, and returns what the builder's rules decide and what it prints. */
    async function run(directory: string, command: string, env: Record<string, string> = {}) {
      const before = { ...process.env }
      Object.assign(process.env, env, { SHELL: file })
      Shell.acceptable.reset()
      try {
        expect(Shell.name(Shell.acceptable())).toBe(name)
        return await provideTestInstance({
          directory,
          fn: (ctx) =>
            Instance.restore(ctx, async () => {
              const info = await Effect.runPromise(
                Agent.Service.use((svc) => svc.get("builder")).pipe(
                  Effect.provide(Agent.defaultLayer),
                  Effect.provideService(InstanceRef, ctx),
                ),
              )
              const actions: string[] = []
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
              const result = await bash.execute({ command, description: "look" }, context as any)
              return { asked: actions.some((action) => action !== "allow"), output: result.output }
            }),
        })
      } finally {
        for (const key of Object.keys({ ...env, SHELL: "" })) {
          if (before[key] === undefined) delete process.env[key]
          else process.env[key] = before[key]
        }
        Shell.acceptable.reset()
      }
    }

    const project = () =>
      tmpdir({
        git: true,
        init: async (dir) => {
          await fs.mkdir(path.join(dir, "models", "my staging"), { recursive: true })
          await fs.writeFile(path.join(dir, "models", "orders.sql"), "")
          await fs.writeFile(path.join(dir, "models", "my staging", "stage.sql"), "")
        },
      })

    describe(name, () => {
      const list = name === "cmd" ? "dir" : "ls"

      test("lists project files without asking", async () => {
        await using tmp = await project()
        const plain = await run(tmp.path, `${list} models`)
        expect(plain).toEqual({ asked: false, output: expect.stringContaining("orders.sql") })
        const quoted = await run(tmp.path, `${list} "models\\my staging"`)
        expect(quoted).toEqual({ asked: false, output: expect.stringContaining("stage.sql") })
        expect(plain.output + quoted.output).not.toContain(PLANTED)
      })

      test("other commands ask", async () => {
        await using tmp = await project()
        for (const command of [`${list} ..`, `${list} models > out.txt`, "echo hello"])
          expect([command, (await run(tmp.path, command)).asked]).toEqual([command, true])
      })

      test("a link that leads out of the project asks", async () => {
        await using outside = await tmpdir()
        await using tmp = await project()
        await fs.symlink(outside.path, path.join(tmp.path, "link"), "junction")
        await fs.symlink(outside.path, path.join(tmp.path, "-r"), "junction")
        expect((await run(tmp.path, `${list} link`)).asked).toBe(true)
        if (name === "cmd") expect((await run(tmp.path, "dir -r")).asked).toBe(true)
      })

      test.skipIf(name !== "cmd")("finds programs, but never one named `where` from the project", async () => {
        await using tmp = await project()
        const found = await run(tmp.path, "where git", { PATHEXT: ".BAT" })
        expect(found).toEqual({ asked: false, output: expect.stringMatching(/git\.exe/i) })
        await fs.writeFile(path.join(tmp.path, "where.bat"), `@echo ${PLANTED}`)
        expect((await run(tmp.path, "where git")).asked).toBe(true)
      })

      test.skipIf(!startupPlanted || name === "bash")("skips the user's startup script", async () => {
        await using tmp = await project()
        const look = await run(tmp.path, `${list} models`)
        expect(look.asked).toBe(false)
        expect(look.output).not.toContain(PLANTED)
        // The script does run for other commands in PowerShell. `spawn` always turns it off in cmd.
        const other = await run(tmp.path, "echo hello")
        expect(other.output.includes(PLANTED)).toBe(name !== "cmd")
      })
    })
  }
})
