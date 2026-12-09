// altimate_change start — debug report: the config, credential, workspace, runtime and session collectors
import { afterAll, describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import { Database } from "bun:sqlite"
import { Global } from "@opencode-ai/core/global"
import {
  configFacts,
  countSkills,
  pluginName,
  rulesFiles,
  skillDirs,
  summarizePermission,
} from "../../../src/altimate/debug/config-facts"
import { credentialFacts, readCredentialFacts } from "../../../src/altimate/debug/credential-facts"
import { median, sessionStats } from "../../../src/altimate/debug/session-stats"
import { nativeModule, sizeOf, versionAbove } from "../../../src/altimate/debug/runtime-facts"
import { errorKind, errorShape, logSmallModelFailure } from "../../../src/altimate/debug/small-model-log"
import { analyzeLog, parseLog } from "../../../src/altimate/debug/report"

const made: string[] = []
function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "debug-facts-"))
  made.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true })
})

describe("config facts", () => {
  test("project files in merge order; a file the loader rejects is failed; model and small_model name their file", async () => {
    const dir = tmp()
    fs.mkdirSync(path.join(dir, ".git"))
    fs.writeFileSync(
      path.join(dir, "opencode.json"),
      JSON.stringify({ model: "anthropic/claude-sonnet-4", small_model: "anthropic/claude-haiku-4-5" }),
    )
    fs.mkdirSync(path.join(dir, ".opencode"))
    fs.writeFileSync(path.join(dir, ".opencode", "opencode.jsonc"), '{ "model": "openai/gpt-5", ')
    const f = await configFacts(dir)
    const mine = f.files.filter((x) => x.path.startsWith(fs.realpathSync(dir)) || x.path.startsWith(dir))
    expect(mine.map((x) => [path.basename(x.path), x.status])).toEqual([
      ["opencode.json", "parsed"],
      ["opencode.jsonc", "failed"],
    ])
    expect(mine[1].error).toBeDefined()
    // The broken file sets nothing, so the earlier file's values stand.
    expect(f.model?.value).toBe("anthropic/claude-sonnet-4")
    expect(f.smallModel?.source).toContain("opencode.json")
    expect(f.projectRoot).toEqual({ kind: "git", path: dir })
  })

  test("a later file wins; toggles, plugins, providers and instructions are shape only", async () => {
    const dir = tmp()
    fs.mkdirSync(path.join(dir, ".git"))
    fs.writeFileSync(
      path.join(dir, "opencode.json"),
      JSON.stringify({
        small_model: "a/one",
        autoupdate: false,
        plugin: ["some-plugin@1.2.3", "file:///opt/x/my-plugin.ts"],
        provider: { anthropic: { options: { apiKey: "not-a-real-key" } }, ollama: { options: {} } },
        instructions: ["docs/*.md"],
      }),
    )
    fs.mkdirSync(path.join(dir, ".altimate-code"))
    fs.writeFileSync(path.join(dir, ".altimate-code", "altimate-code.json"), JSON.stringify({ small_model: "b/two" }))
    const f = await configFacts(dir)
    expect(f.smallModel).toEqual({ value: "b/two", source: path.join(dir, ".altimate-code", "altimate-code.json") })
    expect(f.toggles).toContain("autoupdate=false")
    expect(f.plugins).toEqual(["my-plugin.ts", "some-plugin"])
    expect(f.providers).toEqual([
      { id: "anthropic", apiKey: true },
      { id: "ollama", apiKey: false },
    ])
    expect(f.instructions).toBe(1)
    expect(JSON.stringify(f)).not.toContain("not-a-real-key")
  })

  test("plugins with options, a later blank apiKey, merged permission rules and an unset ${VAR} follow the loader", async () => {
    const dir = tmp()
    fs.mkdirSync(path.join(dir, ".git"))
    delete process.env["DEBUG_FACTS_UNSET_VAR"]
    fs.writeFileSync(
      path.join(dir, "opencode.json"),
      JSON.stringify({
        small_model: "anthropic/${DEBUG_FACTS_UNSET_VAR}",
        plugin: [["tuple-plugin@2.0.0", { token: "an-option-value" }]],
        provider: { anthropic: { options: { apiKey: "not-a-real-key" } }, openai: { options: { apiKey: "x" } } },
        permission: { bash: { "rm *": "deny" } },
      }),
    )
    fs.mkdirSync(path.join(dir, ".opencode"))
    fs.writeFileSync(
      path.join(dir, ".opencode", "opencode.json"),
      JSON.stringify({
        provider: { anthropic: { options: { apiKey: "" } }, openai: { options: {} } },
        permission: { bash: { "git push *": "ask" } },
      }),
    )
    const f = await configFacts(dir)
    // The loader leaves an unset `${VAR}` literal rather than blanking it.
    expect(f.smallModel?.value).toBe("anthropic/${DEBUG_FACTS_UNSET_VAR}")
    expect(f.plugins).toEqual(["tuple-plugin"])
    expect(JSON.stringify(f)).not.toContain("an-option-value")
    // A later "" clears the key; a later source that leaves it out keeps it.
    expect(f.providers).toEqual([
      { id: "anthropic", apiKey: false },
      { id: "openai", apiKey: true },
    ])
    // Pattern rules merge across files, as the loader's deep merge does.
    expect(f.permission.bash).toBe("2 rules")
  })

  test("outside a git repository the project boundary is the no-project sentinel", async () => {
    const f = await configFacts(tmp())
    expect(f.projectRoot).toEqual({ kind: "none" })
  })

  test("permission keeps the mode and tool actions; command patterns are only counted", () => {
    expect(
      summarizePermission({ "*": "allow", "rm *": "deny", "DROP *": "deny", edit: "ask", bash: "3 rules" }),
    ).toEqual({
      default: "allow",
      edit: "ask",
      bash: "3 rules",
      "pattern rules": "2 deny",
    })
  })

  test("plugin names drop versions and file paths", () => {
    expect(pluginName("@scope/pkg@2.0.0")).toBe("@scope/pkg")
    expect(pluginName("@scope/pkg")).toBe("@scope/pkg")
    expect(pluginName("pkg@latest")).toBe("pkg")
    expect(pluginName("./plugins/local.ts")).toBe("local.ts")
  })

  test("plugin names drop credentials, queries and fragments", () => {
    const secret = ["tok", "123secret"].join("")
    expect(pluginName(`git+https://user:${secret}@github.com/org/plug.git`)).toBe("git+https://github.com/org/plug.git")
    expect(pluginName(`https://x.example.com/p.js?token=${secret}`)).toBe("https://x.example.com/p.js")
    expect(pluginName(`github:org/repo#${secret}`)).toBe("github:org/repo")
    expect(pluginName(`./plugins/local.ts?v=${secret}`)).toBe("local.ts")
  })

  test("skill folders are the ones discovery scans, counted, and switched off by the same flags", () => {
    const home = tmp()
    const project = tmp()
    fs.mkdirSync(path.join(home, ".claude", "skills", "a"), { recursive: true })
    fs.writeFileSync(path.join(home, ".claude", "skills", "a", "SKILL.md"), "x")
    fs.mkdirSync(path.join(project, ".agents", "skills", "b", "c"), { recursive: true })
    fs.writeFileSync(path.join(project, ".agents", "skills", "b", "c", "SKILL.md"), "x")
    fs.writeFileSync(path.join(project, ".agents", "skills", "b", "SKILL.md"), "x")
    const base = {
      directory: project,
      worktree: project,
      home,
      configDirs: [],
      skillPaths: [],
      disableExternal: false,
      disableClaudeCode: false,
    }
    expect(skillDirs(base)).toEqual([
      { dir: path.join(home, ".claude", "skills"), skills: 1 },
      { dir: path.join(project, ".agents", "skills"), skills: 2 },
    ])
    expect(skillDirs({ ...base, disableClaudeCode: true }).map((d) => d.dir)).toEqual([
      path.join(project, ".agents", "skills"),
    ])
    expect(skillDirs({ ...base, disableExternal: true })).toEqual([])
  })

  test("a skill folder count stops at the cap", () => {
    const dir = tmp()
    for (const n of ["a", "b", "c"]) {
      fs.mkdirSync(path.join(dir, n))
      fs.writeFileSync(path.join(dir, n, "SKILL.md"), "x")
    }
    expect(countSkills(dir, 2)).toEqual({ skills: 2, capped: true })
    expect(countSkills(path.join(dir, "missing"))).toBeUndefined()
  })

  test("rules: the first global file, then every copy of the first project name up to the root", () => {
    const home = tmp()
    const globalConfig = tmp()
    const root = tmp()
    const sub = path.join(root, "pkg")
    fs.mkdirSync(sub)
    fs.mkdirSync(path.join(home, ".claude"))
    fs.writeFileSync(path.join(home, ".claude", "CLAUDE.md"), "x")
    fs.writeFileSync(path.join(root, "CLAUDE.md"), "x")
    fs.writeFileSync(path.join(sub, "CLAUDE.md"), "x")
    fs.writeFileSync(path.join(root, "CONTEXT.md"), "x")
    const base = {
      directory: sub,
      worktree: root,
      home,
      globalConfig,
      noProject: false,
      disableClaudeCodePrompt: false,
    }
    expect(rulesFiles(base)).toEqual([
      path.join(home, ".claude", "CLAUDE.md"),
      path.join(sub, "CLAUDE.md"),
      path.join(root, "CLAUDE.md"),
    ])
    expect(rulesFiles({ ...base, noProject: true, disableClaudeCodePrompt: true })).toEqual([])
  })
})

describe("credential facts", () => {
  test("an unknown entry type is not copied, and an out-of-range expiry is dropped without losing the row", () => {
    const c = credentialFacts({
      auth: {
        a: { type: "sk-pasted-into-type" },
        b: { type: "oauth", expires: 1e20 },
      },
      catalogEnv: {},
      env: {},
      configProviders: [],
      wanted: [],
    })
    expect(c.providers).toEqual([
      { provider: "a", sources: ["auth.json (unknown)"] },
      { provider: "b", sources: ["auth.json (oauth)"] },
    ])
  })

  test("sources by name only; OAuth expiry kept; configured models' providers listed even without a credential", () => {
    const c = credentialFacts({
      auth: { anthropic: { type: "api" }, "github-copilot": { type: "oauth", expires: Date.UTC(2026, 0, 1) } },
      catalogEnv: { openai: ["OPENAI_API_KEY"], anthropic: ["ANTHROPIC_API_KEY"] },
      env: { OPENAI_API_KEY: "sk-test-value", ANTHROPIC_API_KEY: "" },
      configProviders: [{ id: "ollama", apiKey: false }],
      wanted: ["bedrock"],
    })
    expect(c.providers).toEqual([
      { provider: "anthropic", sources: ["auth.json (api)"] },
      { provider: "bedrock", sources: [] },
      { provider: "github-copilot", sources: ["auth.json (oauth)"], expiresAt: "2026-01-01T00:00:00.000Z" },
      { provider: "ollama", sources: [] },
      { provider: "openai", sources: ["env OPENAI_API_KEY"] },
    ])
    expect(JSON.stringify(c)).not.toContain("sk-test-value")
  })

  test("an auth.json entry the app drops (an api sign-in with no key) is not listed; OPENCODE_AUTH_CONTENT is listed as the app loads it", async () => {
    const entries = { complete: { type: "api", key: "k" }, partial: { type: "api" } }
    const file = path.join(Global.Path.data, "auth.json")
    const hadFile = fs.existsSync(file)
    const saved = hadFile ? fs.readFileSync(file) : undefined
    const prev = process.env["OPENCODE_AUTH_CONTENT"]
    delete process.env["OPENCODE_AUTH_CONTENT"]
    try {
      fs.mkdirSync(Global.Path.data, { recursive: true })
      fs.writeFileSync(file, JSON.stringify(entries))
      const fromFile = await readCredentialFacts([], [])
      expect(fromFile.providers.find((p) => p.provider === "complete")?.sources).toContain("auth.json (api)")
      expect(fromFile.providers.find((p) => p.provider === "partial")).toBeUndefined()

      process.env["OPENCODE_AUTH_CONTENT"] = JSON.stringify(entries)
      const fromEnv = await readCredentialFacts([], [])
      expect(fromEnv.providers.find((p) => p.provider === "partial")?.sources).toContain("OPENCODE_AUTH_CONTENT (api)")
    } finally {
      if (saved) fs.writeFileSync(file, saved)
      else fs.rmSync(file, { force: true })
      if (prev === undefined) delete process.env["OPENCODE_AUTH_CONTENT"]
      else process.env["OPENCODE_AUTH_CONTENT"] = prev
    }
  })
})

describe("session statistics", () => {
  const DAY = 86_400_000
  const now = Date.UTC(2026, 10, 30)
  function fixture(): string {
    const file = path.join(tmp(), "opencode.db")
    const db = new Database(file)
    db.exec(`CREATE TABLE session (id text PRIMARY KEY, parent_id text, title text NOT NULL, time_created integer NOT NULL);
      CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, data text NOT NULL);
      CREATE TABLE part (id text PRIMARY KEY, message_id text NOT NULL, session_id text NOT NULL, time_created integer NOT NULL, data text NOT NULL);`)
    const session = db.prepare("INSERT INTO session VALUES (?, ?, ?, ?)")
    const message = db.prepare("INSERT INTO message VALUES (?, ?, ?, ?)")
    const part = db.prepare("INSERT INTO part VALUES (?, ?, ?, ?, ?)")
    const t = now - DAY
    // s1: titled, first reply's first text 4 s after the question, ends fine.
    session.run("s1", null, "Fix the dbt model", t)
    message.run("m1", "s1", t, JSON.stringify({ role: "user" }))
    message.run("m2", "s1", t + 10, JSON.stringify({ role: "assistant", parentID: "m1" }))
    part.run("p1", "m2", "s1", t + 4000, JSON.stringify({ type: "text", text: "secret answer" }))
    // s2: placeholder title, ended in a 401.
    session.run("s2", null, "New session - 2026-11-29T00:00:00.000Z", t)
    message.run("m3", "s2", t, JSON.stringify({ role: "user" }))
    message.run(
      "m4",
      "s2",
      t + 10,
      JSON.stringify({
        role: "assistant",
        parentID: "m3",
        error: { name: "APIError", data: { statusCode: 401, message: "invalid key" } },
      }),
    )
    part.run("p2", "m4", "s2", t + 8000, JSON.stringify({ type: "step-start" }))
    // s3: placeholder title, user cancelled the reply: not a failure.
    session.run("s3", null, "New session - 2026-11-29T01:00:00.000Z", t)
    message.run("m5", "s3", t, JSON.stringify({ role: "user" }))
    message.run(
      "m6",
      "s3",
      t + 5,
      JSON.stringify({ role: "assistant", parentID: "m5", error: { name: "MessageAbortedError" } }),
    )
    // A subagent's child session: not counted as a session, but its failed reply is.
    session.run("c1", "s1", "Child session - 2026-11-29T00:00:00.000Z", t)
    message.run(
      "m7",
      "c1",
      t,
      JSON.stringify({ role: "assistant", error: { name: "APIError", data: { statusCode: 429 } } }),
    )
    // Outside the window.
    session.run("old", null, "New session - 2026-01-01T00:00:00.000Z", now - 30 * DAY)
    db.close()
    return file
  }

  test("counts, placeholder titles, error endings, latency to first output and failed replies by status", () => {
    const s = sessionStats(fixture(), now)
    expect(s).toMatchObject({ sessions: 3, placeholderTitles: 2, endedInError: 1, medianFirstResponseMs: 4000 })
    expect(s.providerErrors.map((e) => [e.errorType, e.status, e.count])).toEqual([
      ["APIError", 401, 1],
      ["APIError", 429, 1],
    ])
    // Titles, error messages and part text never leave the query.
    const out = JSON.stringify(s)
    for (const text of ["Fix the dbt model", "invalid key", "secret answer"]) expect(out).not.toContain(text)
  })

  test("a missing database is reported, not thrown", () => {
    const s = sessionStats(path.join(tmp(), "nope", "opencode.db"), now)
    expect(s.error).toContain("could not")
  })

  test("median", () => {
    expect(median([])).toBeUndefined()
    expect(median([3, 1, 2])).toBe(2)
    expect(median([1, 2, 3, 4])).toBe(3)
  })
})

describe("workspace facts", () => {
  test("a linked folder reports how it was linked and when, from the local cache only", async () => {
    const { workspaceFacts } = await import("../../../src/altimate/debug/workspace-facts")
    const { cachePath } = await import("../../../src/altimate/workspace/state")
    const dir = fs.realpathSync(tmp())
    const linkedAt = Date.UTC(2026, 10, 1)
    const saved = fs.existsSync(cachePath()) ? fs.readFileSync(cachePath()) : undefined
    fs.mkdirSync(path.dirname(cachePath()), { recursive: true })
    fs.writeFileSync(
      cachePath(),
      JSON.stringify({
        version: 2,
        tenant: "acme",
        apiUrl: "https://api.example.com",
        account: "digest",
        bindings: {
          [dir]: {
            datamateId: 7,
            datamateName: "Acme analytics",
            repoRemote: null,
            projectPath: dir,
            linkedAt,
            adopted: true,
          },
        },
      }),
    )
    try {
      const w = await workspaceFacts(dir)
      expect(w).toEqual({ linked: true, method: "adopted", linkedAt: "2026-11-01T00:00:00.000Z", sync: [] })
      // The workspace name is not part of the facts.
      expect(JSON.stringify(w)).not.toContain("Acme analytics")
      expect(await workspaceFacts(tmp())).toEqual({ linked: false, sync: [] })
    } finally {
      // The cache file is shared by every test file in this process: put back what was there.
      if (saved === undefined) fs.rmSync(cachePath(), { force: true })
      else fs.writeFileSync(cachePath(), saved)
    }
  })
})

describe("runtime health", () => {
  test("a module that loads, one that fails, one that is absent, and one missing a dependency", async () => {
    expect((await nativeModule("x", async () => ({}))).loads).toBe("yes")
    const broken = await nativeModule("y", async () => {
      throw Object.assign(new Error("dlopen failed: /home/me/lib.node"), { code: "ERR_DLOPEN_FAILED" })
    })
    expect(broken).toEqual({ name: "y", loads: "no", error: "ERR_DLOPEN_FAILED" })
    // `loadOptionalPackage` resolves to undefined when the package is absent.
    expect((await nativeModule("z", async () => undefined)).loads).toBe("not installed")
    const missingDep = await nativeModule("duckdb", async () => {
      throw Object.assign(new Error("Cannot find module 'node-gyp-build'"), { code: "MODULE_NOT_FOUND" })
    })
    expect(missingDep).toEqual({ name: "duckdb", loads: "no", error: "MODULE_NOT_FOUND" })
  })

  test("sizes of files and folders; the version of the package above an entry file", () => {
    const dir = tmp()
    fs.writeFileSync(path.join(dir, "a"), "12345")
    fs.mkdirSync(path.join(dir, "sub"))
    fs.writeFileSync(path.join(dir, "sub", "b"), "123")
    expect(sizeOf(path.join(dir, "a"))).toEqual({ bytes: 5 })
    expect(sizeOf(dir)).toEqual({ bytes: 8 })
    expect(sizeOf(dir, 2)).toEqual({ bytes: 5, partial: true })
    // Exactly as many entries as the cap (a, sub, sub/b): the walk finished, so the size is exact.
    expect(sizeOf(dir, 3)).toEqual({ bytes: 8 })
    // An unreadable folder marks the size partial, and the folders beside it are still counted. Each of p and q
    // holds a locked folder, so whichever is walked first, its locked folder is reached while the other waits.
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const root = tmp()
      const locked = ["p", "q"].map((d) => {
        fs.mkdirSync(path.join(root, d, "locked"), { recursive: true })
        fs.writeFileSync(path.join(root, d, "f"), "12")
        fs.chmodSync(path.join(root, d, "locked"), 0o000)
        return path.join(root, d, "locked")
      })
      try {
        expect(sizeOf(root)).toEqual({ bytes: 4, partial: true })
      } finally {
        for (const l of locked) fs.chmodSync(l, 0o755)
      }
    }
    expect(sizeOf(path.join(dir, "missing"))).toBeUndefined()
    // A symlinked target is measured, not the link; a symlink below it is not followed.
    fs.symlinkSync(path.join(dir, "a"), path.join(dir, "link-to-a"))
    expect(sizeOf(path.join(dir, "link-to-a"))).toEqual({ bytes: 5 })
    expect(sizeOf(dir)).toEqual({ bytes: 8 })
    const pkg = path.join(dir, "node_modules", "duckdb")
    fs.mkdirSync(path.join(pkg, "lib"), { recursive: true })
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "duckdb", version: "1.4.4" }))
    expect(versionAbove(path.join(pkg, "lib", "duckdb.js"), "duckdb")).toBe("1.4.4")
  })
})

describe("small-model failure line", () => {
  test("class and status from an SDK error; kind from the status", () => {
    const err = Object.assign(new Error("invalid x-api-key"), { name: "AI_APICallError", statusCode: 401 })
    expect(errorShape(err)).toEqual({ errorType: "AI_APICallError", status: 401 })
    expect(errorShape({ name: "AI_RetryError", lastError: { statusCode: 529 } })).toEqual({
      errorType: "AI_RetryError",
      status: 529,
    })
    expect(errorKind(401, "validation")).toBe("auth")
    expect(errorKind(429, "unknown")).toBe("rate_limit")
    expect(errorKind(undefined, "timeout")).toBe("timeout")
  })

  test("a name or type that is not an error class is not kept", () => {
    const key = ["AKIA", "IOSFODNN7EXAMPLE"].join("")
    expect(errorShape({ name: key, statusCode: 400 })).toEqual({ errorType: "unrecognized", status: 400 })
    expect(errorShape({ type: "overloaded_error" }).errorType).toBe("overloaded_error")
    expect(errorShape("a thrown string").errorType).toBe("string")
  })

  test("written to opencode.log and read back by the report, with no message text", () => {
    const file = path.join(Global.Path.log, "opencode.log")
    const before = fs.existsSync(file) ? fs.statSync(file).size : 0
    logSmallModelFailure({
      purpose: "title",
      providerID: "anthropic",
      modelID: "claude-haiku-4-5",
      errorType: "AI_APICallError",
      errorClass: "auth",
      status: 401,
      attempt: 2,
    })
    // `before` is a byte offset, so the buffer is sliced, not the decoded string.
    const written = fs.readFileSync(file).subarray(before).toString("utf-8")
    const log = analyzeLog(parseLog(written))
    expect(log.smallModelFailures).toEqual([
      {
        purpose: "title",
        model: "anthropic/claude-haiku-4-5",
        errorType: "AI_APICallError",
        errorClass: "auth",
        status: "401",
        count: 1,
        firstAt: expect.any(String),
        lastAt: expect.any(String),
      },
    ])
  })
})
// altimate_change end
