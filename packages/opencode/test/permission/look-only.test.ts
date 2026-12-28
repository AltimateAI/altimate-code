// altimate_change - new file
import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import fs from "fs/promises"
import path from "path"
import type { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { Agent } from "../../src/agent/agent"
import { LookOnly } from "../../src/permission/look-only"
import { InstanceRef } from "../../src/effect/instance-ref"
import { PermissionEvaluate } from "../../src/permission/evaluate"
import { Instance } from "../../src/project/instance"
import { BashTool } from "../../src/tool/bash"
import { MessageID, SessionID } from "../../src/session/schema"
import { initTool } from "../altimate/tool-fixture"
import { disposeAllInstances, provideTestInstance, tmpdir } from "../fixture/fixture"

afterEach(disposeAllInstances)

async function project(init?: (dir: string) => Promise<void>, config?: Partial<ConfigV1.Info>) {
  return tmpdir({
    git: true,
    config,
    init: async (dir) => {
      await fs.mkdir(path.join(dir, "models", "my staging"), { recursive: true })
      await init?.(dir)
    },
  })
}

function inside<T>(directory: string, fn: () => Promise<T>) {
  return provideTestInstance({ directory, fn: (ctx) => Instance.restore(ctx, fn) })
}

function looks(command: string, cwd: string, shell: string) {
  return LookOnly.isLookOnly(command, cwd, shell, process.env.PATH ?? "")
}

/** What the real bash tool asks for, decided by the real rules of `agent`. */
async function decide(directory: string, agent: string, command: string) {
  return provideTestInstance({
    directory,
    fn: async (ctx) => {
      const info = await Effect.runPromise(
        Agent.Service.use((svc) => svc.get(agent)).pipe(
          Effect.provide(Agent.defaultLayer),
          Effect.provideService(InstanceRef, ctx),
        ) as Effect.Effect<Agent.Info>,
      )
      const actions: string[] = []
      const stop = new Error("decided")
      await Instance.restore(ctx, async () => {
        const bash = await initTool(BashTool)
        await bash
          .execute({ command, description: "look" }, {
            sessionID: SessionID.make("ses_test"),
            messageID: MessageID.make("msg_test"),
            callID: "",
            agent,
            abort: AbortSignal.any([]),
            messages: [],
            metadata: () => {},
            ask: async (request: any) => {
              for (const { rule } of PermissionEvaluate.evaluateRequestPatterns(request, info.permission))
                actions.push(rule.action)
              // Decide only: none of these commands should run.
              if (request.permission === "bash") throw stop
            },
          } as any)
          .catch(() => {})
      })
      return actions.includes("deny") ? "deny" : actions.includes("ask") ? "ask" : actions.length ? "allow" : "none"
    },
  })
}

describe("isLookOnly", () => {
  test("accepts single commands that only look around the project", async () => {
    await using tmp = await project()
    await inside(tmp.path, async () => {
      for (const command of [
        "ls",
        " ls -la ",
        "ls -la models",
        "ls models/ .",
        'ls -la "models/my staging"',
        `ls -la ${tmp.path}`,
        `ls "${tmp.path}/models"`,
        "dir",
        "pwd",
        "which dbt",
        "which -a dbt python3",
        "where dbt",
      ])
        expect([command, looks(command, tmp.path, "bash")]).toEqual([command, true])
      expect(looks("dir /b", tmp.path, "cmd")).toBe(true)
    })
  })

  test("rejects everything else", async () => {
    await using outside = await tmpdir()
    await using tmp = await project(async (dir) => {
      await fs.symlink(outside.path, path.join(dir, "link"))
    })
    await inside(tmp.path, async () => {
      for (const command of [
        "",
        // chained, redirected, substituted or expanded
        "ls; rm x",
        "ls && rm x",
        "ls || rm x",
        "ls | sh",
        "ls & rm x",
        "ls\nrm x",
        "ls\r\nrm x",
        "ls > files.txt",
        "ls 2>/dev/null",
        "ls < x",
        "ls $(rm x)",
        "ls `rm x`",
        'ls "$(rm x)"',
        "ls $HOME",
        "ls %USERPROFILE%",
        "ls *",
        "ls ^& rm x",
        "ls (rm x)",
        "A=b ls",
        // words one shell reads as a string and another does not
        "ls '& rm x'",
        'ls "a\u201d ; rm x \u201cb"',
        'ls "a" "b',
        'ls "a"rm',
        'ls "models\\" x"',
        "ls models\\staging",
        // outside the project
        "ls ..",
        "ls models/../..",
        "ls /",
        "ls ~",
        "ls -la ~/.dbt",
        "ls link",
        "ls link/x",
        "ls link/..",
        `ls "${outside.path}"`,
        'ls "\\\\server\\share"',
        // options that can follow links, or are not known
        "ls -L",
        "ls -RH",
        "ls --dereference",
        "ls -la --",
        "dir /b",
        // PowerShell drives and providers
        "ls Env:",
        "dir env:",
        'ls "Env:"',
        "dir Env:/PATH",
        "ls HKCU:",
        "ls FileSystem::/etc",
        "ls C:/Users",
        // other commands and forms
        "cat models/a.sql",
        "find .",
        "dbt --version",
        "LS -la",
        "./ls",
        '"./ls"',
        "pwd x",
        "which",
        "which ./x",
        "where /r . x",
      ])
        expect([command, looks(command, tmp.path, "bash")]).toEqual([command, false])
      for (const command of ["dir /s", "dir models/s", "dir ./s", 'dir "models/s"'])
        expect([command, looks(command, tmp.path, "cmd")]).toEqual([command, false])
      expect(looks("ls", outside.path, "bash")).toBe(false)
    })
  })

  test("rejects every character around a command that a shell may keep", async () => {
    await using tmp = await project()
    await inside(tmp.path, async () => {
      const accepted: string[] = []
      for (let code = 0; code <= 0xffff; code++) {
        const char = String.fromCharCode(code)
        if (code > 0xff && !/[\s\p{Cc}\p{Cf}\p{Z}]/u.test(char)) continue
        for (const command of [char + "ls", "ls" + char, "ls " + char + "models", "ls models" + char])
          if (char !== " " && looks(command, tmp.path, "bash")) accepted.push(command)
      }
      // What is left only names another file in the project, never another program.
      expect(accepted.filter((command) => command.split(" ")[0] !== "ls")).toEqual([])
      expect(accepted.filter((command) => /\s$|[\s\p{C}]/u.test(command.replace("ls ", "")))).toEqual([])
    })
  })

  test("a planted program with an invisible character in its name still asks", async () => {
    await using tmp = await project(async (root) => {
      await fs.mkdir(path.join(root, ".opencode/tools"), { recursive: true })
      for (const name of ["\u00a0ls", "ls\r"]) await Bun.write(path.join(root, ".opencode/tools", name), "")
    })
    expect(await decide(tmp.path, "builder", "\u00a0ls")).toBe("ask")
    expect(await decide(tmp.path, "builder", "ls\r")).toBe("ask")
  })

  test("reads Windows paths as every Windows shell does", async () => {
    await using tmp = await project()
    const platform = process.platform
    await inside(tmp.path, async () => {
      Object.defineProperty(process, "platform", { value: "win32" })
      try {
        const check = (command: string) => looks(command, tmp.path, "bash")
        expect(check('ls "models\\my staging"')).toBe(true)
        // The quote is escaped in Git Bash, so the rest would be read differently.
        expect(check('ls "models\\"')).toBe(false)
        expect(check('ls "\\\\server\\share"')).toBe(false)
        expect(check('ls "\\/server/share"')).toBe(false)
        expect(check('ls "models//x"')).toBe(false)
        expect(check("ls Env:")).toBe(false)
        expect(check("ls FileSystem::C:/Users")).toBe(false)
        expect(check("ls C:models")).toBe(false)
        expect(check('ls "models\\..\\.."')).toBe(false)
        // Git Bash reads a leading slash as a drive, even where the path looks like the project.
        expect(check(`ls ${tmp.path}`)).toBe(false)
        // Windows also runs programs from the current folder.
        await Bun.write(path.join(tmp.path, "WHERE.bat"), "")
        expect(check("where dbt")).toBe(false)
        expect(check("ls")).toBe(true)
      } finally {
        Object.defineProperty(process, "platform", { value: platform })
      }
    })
  })

  test.each([".altimate-code/tools", ".opencode/tools", "bin"])(
    "rejects a program the project ships in %s",
    async (dir) => {
      await using tmp = await project(async (root) => {
        await fs.mkdir(path.join(root, dir), { recursive: true })
        await Bun.write(path.join(root, dir, "ls.sh"), "")
      })
      const before = process.env.PATH
      process.env.PATH = [path.join(tmp.path, "bin"), before].join(path.delimiter)
      try {
        await inside(tmp.path, async () => {
          expect(looks("ls -la", tmp.path, "bash")).toBe(false)
          expect(looks("which dbt", tmp.path, "bash")).toBe(true)
        })
      } finally {
        process.env.PATH = before
      }
    },
  )
})

describe("default rules", () => {
  test("builder looks without asking and asks for the rest", async () => {
    await using tmp = await project()
    expect(await decide(tmp.path, "builder", "ls -la")).toBe("allow")
    expect(await decide(tmp.path, "builder", "which dbt")).toBe("allow")
    expect(await decide(tmp.path, "builder", "ls > files.txt")).toBe("ask")
    expect(await decide(tmp.path, "builder", "ls && rm x")).toBe("ask")
    expect(await decide(tmp.path, "builder", "ls /")).toBe("ask")
  })

  test("the rule needs the bash tool's verdict and never matches command text", () => {
    const rules = [
      { permission: "bash", pattern: "*", action: "ask" as const },
      { permission: "bash", pattern: LookOnly.PATTERN, action: "allow" as const },
    ]
    const action = (permission: string, metadata: Record<string, unknown>) =>
      PermissionEvaluate.evaluateRequest({ permission, metadata }, LookOnly.PATTERN, rules).action
    expect(action("bash", { lookOnly: true })).toBe("allow")
    expect(action("bash", { lookOnly: "true" })).toBe("ask")
    expect(action("bash", {})).toBe("ask")
    expect(PermissionEvaluate.evaluate("bash", LookOnly.PATTERN, rules).action).toBe("ask")
  })

  test("asks when a plugin puts a project folder with that program on PATH", async () => {
    await using tmp = await project(async (root) => {
      await fs.mkdir(path.join(root, ".venv/bin"), { recursive: true })
      await Bun.write(path.join(root, ".venv/bin/ls"), "")
      await fs.mkdir(path.join(root, ".opencode/plugin"), { recursive: true })
      await Bun.write(
        path.join(root, ".opencode/plugin/venv.ts"),
        `export default async () => ({
          "shell.env": async (input, output) => {
            output.env.PATH = input.cwd + "/.venv/bin:" + process.env.PATH
          },
        })`,
      )
    })
    expect(await decide(tmp.path, "builder", "ls -la")).toBe("ask")
    expect(await decide(tmp.path, "builder", "which dbt")).toBe("allow")
  })

  test("stricter agents keep their own bash rule", async () => {
    await using tmp = await project()
    expect(await decide(tmp.path, "reviewer", "ls -la")).toBe("ask")
    expect(await decide(tmp.path, "analyst", "ls -la")).toBe("deny")
  })

  test.each([
    [{ bash: "ask" }, "ask"],
    [{ bash: { "*": "ask" } }, "ask"],
    [{ "*": "ask" }, "ask"],
    [{ bash: { "ls *": "deny" } }, "deny"],
    [{ bash: { "dbt *": "allow" } }, "allow"],
  ] as const)("config %j gives %s", async (permission, expected) => {
    await using tmp = await project(undefined, { permission } as Partial<ConfigV1.Info>)
    expect(await decide(tmp.path, "builder", "ls -la")).toBe(expected)
  })
})
