import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs"
import os from "os"
import path from "path"
import { Global } from "../../../src/global"
import { TelemetryConfig } from "../../../src/altimate/telemetry/config-state"
import { Telemetry } from "../../../src/altimate/telemetry"
import { bootstrap } from "../../../src/cli/bootstrap"
import { Config } from "../../../src/config/config"
import { Instance } from "../../../src/project/instance"

describe("TelemetryConfig.disabledState (no Instance)", () => {
  let dir: string
  // The preload points the global config at a per-run temp directory; other suites may have
  // seeded files there, so every global source the reader takes is set aside and put back.
  const GLOBAL_SOURCES = [
    "config.json",
    "opencode.json",
    "opencode.jsonc",
    "altimate-code.json",
    "altimate-code.jsonc",
    "config",
  ]
  // Both names of the inline config (the documented alias is read first).
  const INLINE_ENV = ["ALTIMATE_CLI_CONFIG_CONTENT", "OPENCODE_CONFIG_CONTENT"]
  const globalFile = () => path.join(Global.Path.config, "altimate-code.json")
  const legacyFile = () => path.join(Global.Path.config, "config")
  const savedFiles = new Map<string, string | undefined>()
  const savedEnv = new Map<string, string | undefined>()

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "telemetry-config-state-"))
    for (const key of INLINE_ENV) {
      savedEnv.set(key, process.env[key])
      delete process.env[key]
    }
    for (const name of GLOBAL_SOURCES) {
      const file = path.join(Global.Path.config, name)
      savedFiles.set(file, existsSync(file) ? readFileSync(file, "utf-8") : undefined)
      rmSync(file, { force: true })
    }
  })
  afterEach(() => {
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    for (const [file, text] of savedFiles) {
      if (text === undefined) rmSync(file, { force: true })
      else writeFileSync(file, text)
    }
    rmSync(dir, { recursive: true, force: true })
  })

  /** The CLI's own bootstrap and `Config.get()`: the instance's worktree (the loader's stop) and its answer.
   * The loader caches the global config for the process, so the cache is dropped first. */
  const loader = async (directory: string) => {
    await Config.invalidate()
    return bootstrap(directory, async () => ({
      worktree: Instance.worktree,
      disabled: (await Config.get()).telemetry?.disabled === true,
    }))
  }
  /** The probe gives the loader's answer for `directory`; returns the loader's view. */
  const agrees = async (directory: string) => {
    const real = await loader(directory)
    expect(await TelemetryConfig.disabledState(directory)).toBe(real.disabled ? "disabled" : "enabled")
    return real
  }

  test("reading a config that uses env interpolation emits no telemetry", async () => {
    const track = spyOn(Telemetry, "track")
    const savedFlag = process.env.CONFIG_STATE_PROBE_FLAG
    try {
      process.env.CONFIG_STATE_PROBE_FLAG = "true"
      writeFileSync(globalFile(), '{ "telemetry": { "disabled": {env:CONFIG_STATE_PROBE_FLAG} }, "model": "${HOME}" }')
      expect(await TelemetryConfig.disabledState(dir)).toBe("disabled")
      // The parser tracks its row behind `import("@/altimate/telemetry")`. That module is loaded, so
      // awaiting the same import settles after any such callback queued during the read.
      await import("../../../src/altimate/telemetry")
      await Promise.resolve()
      expect(track.mock.calls.filter(([event]) => event.type === "config_env_interpolation")).toHaveLength(0)
    } finally {
      if (savedFlag === undefined) delete process.env.CONFIG_STATE_PROBE_FLAG
      else process.env.CONFIG_STATE_PROBE_FLAG = savedFlag
      track.mockRestore()
    }
  })

  test("a later source the loader would reject cannot override an earlier opt-out", async () => {
    writeFileSync(globalFile(), JSON.stringify({ telemetry: { disabled: true } }))
    // Config's schema rejects a numeric model, so the real loader fails on this source.
    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ telemetry: { disabled: false }, model: 123 })
    expect(await TelemetryConfig.disabledState(dir)).toBe("unreadable")
  })

  test("a missing {file:} reference makes the read unreadable", async () => {
    writeFileSync(globalFile(), JSON.stringify({ telemetry: { disabled: true } }))
    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
      telemetry: { disabled: false },
      model: `{file:${path.join(dir, "no-such-file")}}`,
    })
    expect(await TelemetryConfig.disabledState(dir)).toBe("unreadable")
  })

  test("an empty source is skipped but a whitespace-only one is unreadable, as in the loader", async () => {
    writeFileSync(globalFile(), "")
    expect(await TelemetryConfig.disabledState(dir)).toBe("enabled")
    process.env.OPENCODE_CONFIG_CONTENT = " "
    expect(await TelemetryConfig.disabledState(dir)).toBe("unreadable")
    delete process.env.OPENCODE_CONFIG_CONTENT
    writeFileSync(globalFile(), "  \n")
    expect(await TelemetryConfig.disabledState(dir)).toBe("unreadable")
  })

  test("nothing sets it: enabled", async () => {
    expect(await TelemetryConfig.disabledState(dir)).toBe("enabled")
  })

  test("the global config turns it off", async () => {
    writeFileSync(globalFile(), JSON.stringify({ telemetry: { disabled: true } }))
    expect(await TelemetryConfig.disabledState(dir)).toBe("disabled")
  })

  test("the legacy TOML global config turns it off, and a broken one is skipped, as in the loader", async () => {
    writeFileSync(legacyFile(), "[telemetry]\ndisabled = true\n")
    expect(await TelemetryConfig.disabledState(dir)).toBe("disabled")
    writeFileSync(legacyFile(), "[telemetry\ndisabled = \n")
    expect(await TelemetryConfig.disabledState(dir)).toBe("enabled")
    expect((await agrees(dir)).disabled).toBe(false)
    // Skipped, not read as "enabled": an opt-out in another source still holds.
    writeFileSync(globalFile(), JSON.stringify({ telemetry: { disabled: true } }))
    expect(await TelemetryConfig.disabledState(dir)).toBe("disabled")
  })

  test("a legacy config path that cannot be read is skipped, as the real loader skips it", async () => {
    mkdirSync(legacyFile()) // EISDIR on read
    try {
      expect((await agrees(dir)).disabled).toBe(false)
      writeFileSync(globalFile(), JSON.stringify({ telemetry: { disabled: true } }))
      expect((await agrees(dir)).disabled).toBe(true)
    } finally {
      rmSync(legacyFile(), { recursive: true, force: true })
    }
  })

  test("a value Config's schema would reject is unreadable, not enabled", async () => {
    writeFileSync(globalFile(), JSON.stringify({ telemetry: { disabled: 0 } }))
    expect(await TelemetryConfig.disabledState(dir)).toBe("unreadable")
  })

  test("a project's .altimate-code directory turns it off", async () => {
    mkdirSync(path.join(dir, ".altimate-code"))
    writeFileSync(path.join(dir, ".altimate-code", "altimate-code.json"), '{ "telemetry": { "disabled": true } }')
    expect(await TelemetryConfig.disabledState(dir)).toBe("disabled")
  })

  describe("the project search stops where the real loader's does", () => {
    const git = (cwd: string, ...args: string[]) => {
      const run = Bun.spawnSync(
        ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "protocol.file.allow=always", ...args],
        { cwd, stdout: "pipe", stderr: "pipe" },
      )
      if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr.toString()}`)
      return run.stdout.toString().trim()
    }
    const repo = (at: string) => {
      mkdirSync(at, { recursive: true })
      git(at, "init", "-q")
      git(at, "commit", "-q", "--allow-empty", "-m", "init")
      return at
    }
    const optOut = (at: string) => writeFileSync(path.join(at, "opencode.json"), '{ "telemetry": { "disabled": true } }')

    test("a linked worktree outside its main repository: the loader stops at the linked worktree", async () => {
      repo(path.join(dir, "main"))
      const linked = path.join(dir, "linked")
      git(path.join(dir, "main"), "worktree", "add", "-q", linked)
      optOut(dir) // above the linked worktree: never read
      const real = await agrees(linked)
      expect(real.worktree).toBe(realpathSync(linked))
      expect(real.disabled).toBe(false)
      optOut(linked)
      expect((await agrees(linked)).disabled).toBe(true)
    })

    test("a linked worktree inside its main repository: the loader stops at the linked worktree, not the main root", async () => {
      const main = repo(path.join(dir, "main"))
      const linked = path.join(main, "wt", "linked")
      git(main, "worktree", "add", "-q", linked)
      optOut(main)
      const real = await agrees(linked)
      expect(real.worktree).toBe(realpathSync(linked))
      expect(real.disabled).toBe(false)
    })

    test("a project reached through a symlink is searched from its real path, as the loader searches", async () => {
      const repoDir = repo(path.join(dir, "repo"))
      mkdirSync(path.join(repoDir, "sub"))
      const outside = path.join(dir, "outside")
      mkdirSync(outside)
      const link = path.join(outside, "link")
      symlinkSync(path.join(repoDir, "sub"), link)
      optOut(outside) // above the symlink, but not above the real directory: never read
      const real = await agrees(link)
      expect(real.worktree).toBe(realpathSync(repoDir))
      expect(real.disabled).toBe(false)
      optOut(repoDir) // the repository root above the real directory: read
      expect((await agrees(link)).disabled).toBe(true)
    })

    test("a submodule: the loader stops at the submodule", async () => {
      const source = repo(path.join(dir, "source"))
      const parent = repo(path.join(dir, "parent"))
      git(parent, "submodule", "add", "-q", source, "sub")
      const sub = path.join(parent, "sub")
      optOut(parent)
      const real = await agrees(sub)
      expect(real.worktree).toBe(realpathSync(sub))
      expect(real.disabled).toBe(false)
    })
  })

  test("a later source overrides an earlier one, as in Config", async () => {
    writeFileSync(globalFile(), JSON.stringify({ telemetry: { disabled: true } }))
    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ telemetry: { disabled: false } })
    expect(await TelemetryConfig.disabledState(dir)).toBe("enabled")
  })

  test("an unparseable source after the last setting makes it unreadable", async () => {
    writeFileSync(globalFile(), JSON.stringify({ telemetry: { disabled: false } }))
    process.env.OPENCODE_CONFIG_CONTENT = "{ not json"
    expect(await TelemetryConfig.disabledState(dir)).toBe("unreadable")
  })

  test("a source that fails anywhere makes the read unreadable, as it fails Config's whole load", async () => {
    writeFileSync(globalFile(), "{ not json")
    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ telemetry: { disabled: true } })
    expect(await TelemetryConfig.disabledState(dir)).toBe("unreadable")
  })
})
