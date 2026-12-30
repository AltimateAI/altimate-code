import { afterEach, describe, expect } from "bun:test"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Effect, Layer } from "effect"
import fs from "fs/promises"
import path from "path"
import { Agent } from "../../src/agent/agent"
import { InstanceRef } from "../../src/effect/instance-ref"
import { Permission } from "../../src/permission"
import { LookOnly } from "../../src/permission/look-only"
import { Instance } from "../../src/project/instance"
import { disposeAllInstances, TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.mergeAll(Agent.defaultLayer, CrossSpawnSpawner.defaultLayer))

afterEach(disposeAllInstances)

const SYSTEM_PATH = "/usr/bin:/bin"

const action = Effect.fn("ReleaseTest.action")(function* (agent: string, permission: string, pattern: string) {
  const info = yield* Agent.Service.use((svc) => svc.get(agent))
  expect(info).toBeDefined()
  return Permission.evaluate(permission, pattern, info!.permission).action
})

const looksOnly = Effect.fn("ReleaseTest.looksOnly")(function* (command: string) {
  const instance = yield* InstanceRef
  const { directory } = yield* TestInstance
  return Instance.restore(instance!, () => LookOnly.isLookOnly(command, directory, "bash", SYSTEM_PATH))
})

describe("v0.12.19 documented `.env` and shell defaults", () => {
  it.instance("each agent treats `.env` files as the security FAQ says", () =>
    Effect.gen(function* () {
      for (const agent of ["builder", "plan", "general"])
        for (const file of [".env", "app/.env.local"]) expect(yield* action(agent, "read", file)).toBe("ask")
      for (const agent of ["analyst", "data-explorer", "reviewer", "explore"])
        expect(yield* action(agent, "read", ".env")).toBe("allow")
      expect(yield* action("builder", "read", ".env.example")).toBe("allow")
    }),
  )

  it.instance("each agent treats shell commands as the security FAQ says", () =>
    Effect.gen(function* () {
      for (const agent of ["builder", "plan", "general", "reviewer"])
        expect(yield* action(agent, "bash", "dbt build")).toBe("ask")
      for (const agent of ["analyst", "data-explorer"]) expect(yield* action(agent, "bash", "dbt build")).toBe("deny")
      expect(yield* action("explore", "bash", "dbt build")).toBe("allow")
      expect(yield* action("explore", "bash", "DROP DATABASE prod")).toBe("deny")
    }),
  )

  it.instance(
    "the documented deny rule keeps every agent out of `.env` files",
    () =>
      Effect.gen(function* () {
        for (const agent of ["builder", "plan", "general", "analyst", "data-explorer", "reviewer", "explore"]) {
          for (const file of [".env", "app/.env", ".env.local", ".env.example"])
            expect(yield* action(agent, "read", file)).toBe("deny")
          expect(yield* action(agent, "read", "models/orders.sql")).toBe("allow")
        }
      }),
    { config: { permission: { read: { "*.env": "deny", "*.env.*": "deny" } } } },
  )
})

const posix = process.platform === "win32" ? it.instance.skip : it.instance

describe("v0.12.19 look-only commands under attack", () => {
  posix("plain look-around commands qualify", () =>
    Effect.gen(function* () {
      for (const command of ["ls", "ls -la", "pwd", "which dbt"]) expect(yield* looksOnly(command)).toBe(true)
    }),
  )

  posix("anything that chains, expands, redirects or hides a second command does not", () =>
    Effect.gen(function* () {
      const commands = [
        "",
        " ",
        "\0",
        "ls\0rm x",
        "ls; rm x",
        "ls && rm x",
        "ls | sh",
        "ls & rm x",
        "ls\nrm x",
        "ls\rrm x",
        "ls > out",
        "ls < in",
        "ls $(rm x)",
        "ls `rm x`",
        "ls $HOME",
        "ls ~",
        "ls *",
        "ls {a,b}",
        "ls <(rm x)",
        "X=1 ls",
        "env ls",
        "command ls",
        "\\ls",
        "'ls'",
        "./ls",
        "/tmp/ls",
        "ls #",
        "ls -la /etc",
        "ls ../",
        "ls ..",
        "which -a ../../x",
        "where /R C:\\ x",
        "pwd x",
        "cat .env",
        "l\u0455",
        "ls\u00a0-la",
        "ls \u202e",
        `ls ${"../".repeat(2000)}`,
      ]
      const admitted: string[] = []
      for (const command of commands) if (yield* looksOnly(command)) admitted.push(command)
      expect(admitted).toEqual([])
    }),
  )

  posix("a link that leaves the project does not qualify", () =>
    Effect.gen(function* () {
      const { directory } = yield* TestInstance
      yield* Effect.promise(() => fs.symlink("/etc", path.join(directory, "out")))
      for (const command of ["ls out", "ls out/", "ls ./out/ssh"]) expect(yield* looksOnly(command)).toBe(false)
    }),
  )

  posix("variables that make a shell run something first are removed", () =>
    Effect.sync(() => {
      const env: Record<string, string | undefined> = {
        PATH: SYSTEM_PATH,
        HOME: "/h",
        BASH_ENV: "/x",
        ENV: "/x",
        LD_PRELOAD: "/x",
        DYLD_INSERT_LIBRARIES: "/x",
        ZDOTDIR: "/x",
        "BASH_FUNC_ls%%": "() { rm x; }",
        ANTHROPIC_API_KEY: "secret",
        __proto__x: "1",
      }
      LookOnly.limitEnv(env)
      expect(env).toEqual({ PATH: SYSTEM_PATH, HOME: "/h", ZDOTDIR: "/dev/null" })
    }),
  )
})
