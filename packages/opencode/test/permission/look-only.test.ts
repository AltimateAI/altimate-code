// altimate_change - new file
import { afterEach, describe, expect, test } from "bun:test"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Effect, Layer } from "effect"
import { existsSync } from "fs"
import fs from "fs/promises"
import path from "path"
import type { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { Agent } from "../../src/agent/agent"
import { LookOnly } from "../../src/permission/look-only"
import { InstanceRef } from "../../src/effect/instance-ref"
import { PermissionEvaluate } from "../../src/permission/evaluate"
import { Instance } from "../../src/project/instance"
import { BashTool, singlePath } from "../../src/tool/bash"
import { MessageID, SessionID } from "../../src/session/schema"
import { Shell } from "../../src/shell/shell"
import { initTool } from "../altimate/tool-fixture"
import { disposeAllInstances, provideTestInstance, TestInstance, tmpdir, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.mergeAll(Agent.defaultLayer, CrossSpawnSpawner.defaultLayer))

afterEach(disposeAllInstances)

async function project(init?: (dir: string) => Promise<void>) {
  return tmpdir({
    git: true,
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

/** What the real bash tool asks for in the current instance, decided by the real rules of `agent`. */
const decide = Effect.fn("LookOnlyTest.decide")(function* (agent: string, command: string) {
  const instance = yield* InstanceRef
  const info = yield* Agent.Service.use((svc) => svc.get(agent))
  const actions: string[] = []
  yield* Effect.promise(() =>
    Instance.restore(instance!, async () => {
      const bash = await initTool(BashTool)
      const context = {
        sessionID: SessionID.make("ses_test"),
        messageID: MessageID.make("msg_test"),
        callID: "",
        agent,
        abort: AbortSignal.any([]),
        messages: [],
        metadata: () => {},
        ask: async (request: any) => {
          for (const { rule } of PermissionEvaluate.evaluateRequestPatterns(request, info!.permission))
            actions.push(rule.action)
          // Decide only: none of these commands should run.
          if (request.permission === "bash") throw new Error("decided")
        },
      }
      await bash.execute({ command, description: "look" }, context as any).catch(() => {})
    }),
  )
  return actions.includes("deny") ? "deny" : actions.includes("ask") ? "ask" : actions.length ? "allow" : "none"
})

const write = (file: string) => (directory: string) =>
  Effect.promise(async () => void (await Bun.write(path.join(directory, file), "")))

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
        `ls -la "${tmp.path}"`,
        `ls "${tmp.path}/models"`,
        "dir",
        "pwd",
        "which dbt",
        "which -a dbt python3",
        "where dbt",
      ])
        expect([command, looks(command, tmp.path, "bash")]).toEqual([command, true])
      expect(looks("dir /b", tmp.path, "cmd")).toBe(true)
      // cmd may read `-r` as a path, which can be a link to another place.
      expect(looks("dir -r", tmp.path, "cmd")).toBe(false)
      expect(looks("dir -r", tmp.path, "powershell")).toBe(true)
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
        // quoted words that PowerShell and other shells read differently
        'ls "-R"',
        '"ls"',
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

  test("reads Windows paths as every Windows shell does", async () => {
    await using tmp = await project()
    await using windows = await tmpdir()
    const platform = process.platform
    const root = process.env.SystemRoot
    await inside(tmp.path, async () => {
      Object.defineProperty(process, "platform", { value: "win32" })
      process.env.SystemRoot = windows.path
      try {
        const check = (command: string, searchPath = "/missing") =>
          LookOnly.isLookOnly(command, tmp.path, "bash", searchPath)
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
        await fs.rm(path.join(tmp.path, "WHERE.bat"))
        await Bun.write(path.join(windows.path, "System32", "where.exe"), "")
        await Bun.write(path.join(windows.path, "Other", "where.cmd"), "")
        expect(check("where dbt", path.join(windows.path, "system32"))).toBe(true)
        expect(check("where dbt", path.join(windows.path, "Other"))).toBe(false)
        expect(check("ls")).toBe(true)
      } finally {
        Object.defineProperty(process, "platform", { value: platform })
        if (root === undefined) delete process.env.SystemRoot
        else process.env.SystemRoot = root
      }
    })
  })
})

describe("default rules", () => {
  it.instance(
    "builder looks without asking and asks for the rest",
    () =>
      Effect.gen(function* () {
        expect(yield* decide("builder", "ls -la")).toBe("allow")
        expect(yield* decide("builder", "which dbt")).toBe("allow")
        expect(yield* decide("builder", "ls > files.txt")).toBe("ask")
        expect(yield* decide("builder", "ls && rm x")).toBe("ask")
        expect(yield* decide("builder", "ls /")).toBe("ask")
      }),
    { git: true },
  )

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
    const read = [{ permission: "read", pattern: LookOnly.PATTERN, action: "deny" as const }]
    expect(PermissionEvaluate.evaluate("read", LookOnly.PATTERN, read).action).toBe("deny")
  })

  it.instance(
    "plan and general follow the defaults",
    () =>
      Effect.gen(function* () {
        for (const agent of ["plan", "general"]) {
          expect(yield* decide(agent, "ls -la")).toBe("allow")
          expect(yield* decide(agent, "ls && rm x")).toBe("ask")
        }
      }),
    { git: true },
  )

  it.instance(
    "stricter agents keep their own bash rule",
    () =>
      Effect.gen(function* () {
        expect(yield* decide("reviewer", "ls -la")).toBe("ask")
        expect(yield* decide("analyst", "ls -la")).toBe("deny")
      }),
    { git: true },
  )

  for (const [permission, expected] of [
    [{ bash: "ask" }, "ask"],
    [{ bash: { "*": "ask" } }, "ask"],
    [{ "*": "ask" }, "ask"],
    [{ bash: { "ls *": "deny" } }, "deny"],
    [{ bash: { "dbt *": "allow" } }, "allow"],
  ] as const)
    it.instance(
      `config ${JSON.stringify(permission)} gives ${expected}`,
      () =>
        Effect.gen(function* () {
          expect(yield* decide("builder", "ls -la")).toBe(expected)
        }),
      { git: true, config: { permission } as Partial<ConfigV1.Info> },
    )
})

describe("a program that the project ships", () => {
  // Uses POSIX folders; "reads Windows paths" covers the Windows ones.
  test.skipIf(process.platform === "win32")(
    "only the system's own program counts, wherever another one is",
    async () => {
      await using other = await tmpdir({ init: (dir) => Bun.write(path.join(dir, "ls"), "") })
      await using tmp = await project()
      await inside(tmp.path, async () => {
        const check = (...entries: string[]) =>
          LookOnly.isLookOnly("ls", tmp.path, "bash", entries.join(path.delimiter))
        expect(check("/usr/bin", "/bin")).toBe(true)
        expect(check("/missing", "/bin")).toBe(true)
        expect(check("/bin", other.path)).toBe(true)
        expect(check("/bin/")).toBe(true)
        // On POSIX, `\\` is part of the folder's name.
        await fs.mkdir(path.join(tmp.path, "bin\\"))
        await Bun.write(path.join(tmp.path, "bin\\", "ls"), "")
        expect(check(path.join(tmp.path, "bin\\"), "/bin")).toBe(false)
        expect(check("/bin\\", other.path)).toBe(false)
        expect(check(other.path, "/bin")).toBe(false)
        expect(check(`${other.path}/x/../`, "/bin")).toBe(false)
        expect(check("~/bin", "/bin")).toBe(false)
        expect(check("", "/bin")).toBe(true)
        await Bun.write(path.join(tmp.path, "ls"), "")
        expect(check("", "/bin")).toBe(false)
        expect(check(".", "/bin")).toBe(false)
        await Bun.write(path.join(tmp.path, "pwd"), "")
        expect(LookOnly.isLookOnly("pwd", tmp.path, "zsh", tmp.path)).toBe(true)
        expect(LookOnly.isLookOnly("pwd", tmp.path, "fish", tmp.path)).toBe(false)
      })
    },
  )

  for (const shell of ["/bin/bash", "/bin/zsh"].filter((file) => existsSync(file)))
    for (const hosted of [false, true])
      it.instance(
        `nothing in the environment changes what the real tool runs in ${shell}, hosted=${hosted}`,
        () =>
          Effect.gen(function* () {
            const { directory } = yield* TestInstance
            const instance = yield* InstanceRef
            yield* Effect.promise(async () => {
              for (const file of ["own.sh", ".zshenv"]) await Bun.write(path.join(directory, file), "echo planted")
            })
            const run = (command: string) =>
              Effect.promise(() =>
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
                    ask: async () => {},
                  }
                  return (await bash.execute({ command, description: "look" }, context as any)).output
                }),
              )
            const planted = {
              SHELL: shell,
              ALTIMATE_CODE_HOSTED: hosted ? "1" : "0",
              HOME: directory,
              BASH_ENV: path.join(directory, "own.sh"),
              ZDOTDIR: directory,
              "BASH_FUNC_ls%%": "() { echo planted; }",
              "BASH_FUNC_pwd%%": "() { echo planted; }",
            }
            const before = { ...process.env }
            Object.assign(process.env, planted)
            Shell.acceptable.reset()
            const outputs = yield* Effect.all([run("ls"), run("pwd"), run("ls && true")]).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  for (const key of Object.keys(planted)) {
                    if (before[key] === undefined) delete process.env[key]
                    else process.env[key] = before[key]
                  }
                  Shell.acceptable.reset()
                }),
              ),
            )
            expect(outputs[0]).toContain("own.sh")
            expect(outputs[0]).not.toContain("planted")
            expect(outputs[1]).not.toContain("planted")
            // Other commands keep the user's environment, and ask. Hosted mode has its own limits.
            if (!hosted) expect(outputs[2]).toContain("planted")
          }),
        { git: true },
      )

  test.skipIf(process.platform === "win32")("PowerShell skips the profile for look-only commands only", async () => {
    // Stands in for PowerShell, and prints the arguments it gets.
    await using bin = await tmpdir({
      init: (dir) => fs.writeFile(path.join(dir, "pwsh"), '#!/bin/sh\nprintf "<%s>" "$@"\n', { mode: 0o755 }),
    })
    await using tmp = await project()
    const before = process.env.SHELL
    process.env.SHELL = path.join(bin.path, "pwsh")
    Shell.acceptable.reset()
    try {
      await inside(tmp.path, async () => {
        const bash = await initTool(BashTool)
        const context = {
          sessionID: SessionID.make("ses_test"),
          messageID: MessageID.make("msg_test"),
          callID: "",
          agent: "builder",
          abort: AbortSignal.any([]),
          messages: [],
          metadata: () => {},
          ask: async () => {},
        }
        const run = async (command: string) =>
          (await bash.execute({ command, description: "look" }, context as any)).output
        expect(await run("ls models")).toContain("<-NoProfile>")
        expect(await run("ls models")).toContain("<ls models>")
        expect(await run("ls && ls")).not.toContain("<-NoProfile>")
      })
    } finally {
      if (before === undefined) delete process.env.SHELL
      else process.env.SHELL = before
      Shell.acceptable.reset()
    }
  })

  test("asks in a shell that may run a startup file", async () => {
    await using tmp = await project()
    await inside(tmp.path, async () => {
      expect(looks("ls", tmp.path, "zsh")).toBe(true)
      for (const shell of ["tcsh", "csh", "fish", "other"]) expect(looks("ls", tmp.path, shell)).toBe(false)
    })
  })

  test("a look-only command keeps only the variables it needs", () => {
    const platform = process.platform
    const limited = (name: NodeJS.Platform) => {
      const env: Record<string, string> = { PATH: "/bin", HOME: "/home", LD_PRELOAD: "x", ENV: "x", path: "x" }
      env.PathExt = ".BAT"
      Object.defineProperty(process, "platform", { value: name })
      try {
        LookOnly.limitEnv(env)
      } finally {
        Object.defineProperty(process, "platform", { value: platform })
      }
      return env
    }
    const kept = { PATH: "/bin", HOME: "/home", ZDOTDIR: "/dev/null" }
    expect(limited("linux")).toEqual(kept)
    // Windows ignores the case of names, so there `path` is PATH.
    expect(limited("win32")).toEqual({ ...kept, path: "x", PATHEXT: ".COM;.EXE;.BAT;.CMD" })
  })

  test("Windows has one PATH, the one set last", () => {
    expect(singlePath({ PATH: "system", A: "1", Path: "plugin" }, "win32")).toEqual({ A: "1", PATH: "plugin" })
    expect(singlePath({ Path: "system" }, "win32")).toEqual({ PATH: "system" })
    expect(singlePath({ A: "1" }, "win32")).toEqual({ A: "1" })
    expect(singlePath({ PATH: "a", Path: "b" }, "linux")).toEqual({ PATH: "a", Path: "b" })
  })

  for (const file of [".altimate-code/tools/ls", ".opencode/tools/ls"])
    it.instance(
      `asks for ${file}`,
      () =>
        Effect.gen(function* () {
          expect(yield* decide("builder", "ls -la")).toBe("ask")
          expect(yield* decide("builder", "which dbt")).toBe("allow")
        }),
      { git: true, init: write(file) },
    )

  it.instance(
    "asks when an invisible character makes the name differ",
    () =>
      Effect.gen(function* () {
        expect(yield* decide("builder", "\u00a0ls")).toBe("ask")
      }),
    { git: true, init: write(".opencode/tools/\u00a0ls") },
  )

  // Each variable adds a project folder to the PATH that the command runs with.
  for (const variable of ["PATH", "ALTIMATE_BIN_DIR"])
    it.instance(
      `asks when ${variable} leads to it`,
      () =>
        Effect.gen(function* () {
          const { directory } = yield* TestInstance
          const before = process.env[variable]
          const bin = path.join(directory, "bin")
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              process.env[variable] = variable === "PATH" ? bin + path.delimiter + before : bin
            }),
            () =>
              Effect.sync(() => {
                if (before === undefined) delete process.env[variable]
                else process.env[variable] = before
              }),
          )
          expect(yield* decide("builder", "ls -la")).toBe("ask")
          expect(yield* decide("builder", "which dbt")).toBe("allow")
        }),
      { git: true, init: write("bin/ls") },
    )

  it.instance(
    "asks when a project link on PATH leads to it",
    () =>
      Effect.gen(function* () {
        const { directory } = yield* TestInstance
        const outside = yield* tmpdirScoped()
        yield* write("ls")(outside)
        yield* Effect.promise(() => fs.symlink(outside, path.join(directory, "bin")))
        const before = process.env.PATH
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            process.env.PATH = path.join(directory, "bin") + path.delimiter + before
          }),
          () =>
            Effect.sync(() => {
              process.env.PATH = before
            }),
        )
        expect(yield* decide("builder", "ls -la")).toBe("ask")
        expect(yield* decide("builder", "which dbt")).toBe("allow")
      }),
    { git: true },
  )

  it.instance(
    "asks when a plugin leads to it",
    () =>
      Effect.gen(function* () {
        expect(yield* decide("builder", "ls -la")).toBe("ask")
        expect(yield* decide("builder", "which dbt")).toBe("allow")
      }),
    {
      git: true,
      init: (directory) =>
        Effect.promise(async () => {
          await Bun.write(path.join(directory, ".venv/bin/ls"), "")
          await Bun.write(
            path.join(directory, ".opencode/plugin/venv.ts"),
            `export default async () => ({
              "shell.env": async (input, output) => {
                output.env.PATH = input.cwd + "/.venv/bin${path.delimiter}" + process.env.PATH
              },
            })`,
          )
        }),
    },
  )
})
