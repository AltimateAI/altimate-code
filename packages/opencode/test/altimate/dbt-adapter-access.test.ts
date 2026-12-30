// The tools the dbt Power User features call: their allow-list entries and placeholder answers, the
// one gate the new dbt-adapter-backed tools go through, and the API helper for new endpoint files. The
// dbt adapter is replaced through `dbtAdapterInternals`, so these tests need no Python or dbt.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import type { Tool } from "@/tool/tool"
import { SessionID, MessageID } from "@/session/schema"
import { DBT_TOOL_TARGET_DIR, dbtAdapterInternals, dbtToolTargetPath, resetDbtAdapter } from "@/altimate/native/connections/register"
import { dbtAdapterAccessInternals, dbtAdapterFor, fusionMissingReason } from "@/altimate/tools/dbt-adapter-access"
import { resultFailed } from "@/altimate/mcp-server/adapter"
import { EXPOSED, MCP_OPEN_WRITE_TOOLS, WRITE_TOOLS } from "@/altimate/tool-cli/allow-list"
import { AltimateApi } from "@/altimate/api/client"
import { Instance } from "@/project/instance"
import { disposeInstance } from "@/effect/instance-registry"
import { initTool } from "./tool-fixture"

/** Each tool with the smallest arguments its parameters accept. */
const MINIMAL_ARGS: Record<string, Record<string, unknown>> = {
  dbt_run_results: {},
  dbt_defer_state: { project_dir: "." },
  dbt_map_relations: { sql: "select 1" },
  docs_share_comments: { action: "list" },
  dbt_cost_estimate: {},
  dbt_health: {},
  dbt_sql_graph: { model: "customers" },
  dbt_docs_coverage: { model: "customers" },
  dbt_cte_profile: { model: "customers" },
}
const FEATURE_TOOLS = Object.keys(MINIMAL_ARGS)

/** The sentence every stub's answer carries; a real tool replaces the whole file, so it no longer has it. */
const PLACEHOLDER_MARKER = "is not implemented in this build of altimate-code yet."
const toolSource = (id: string) => path.join(import.meta.dir, "../../src/altimate/tools", `${id.replaceAll("_", "-")}.ts`)
// Read when a test runs, so a missing source file fails the test that checks for it rather than the import.
const isPlaceholder = (id: string) => readFileSync(toolSource(id), "utf8").includes(PLACEHOLDER_MARKER)

const ctx: Tool.Context = {
  sessionID: SessionID.make("ses_dbt_adapter_access"),
  messageID: MessageID.make("msg_dbt_adapter_access"),
  agent: "analyst",
  abort: new AbortController().signal,
  messages: [],
  metadata: () => Effect.void,
  ask: () => Effect.void,
}

let project: string

function useConfig() {
  dbtAdapterInternals.readConfig = async () => ({
    projectRoot: project,
    pythonPath: "python3",
    dbtIntegration: "corecommand",
    queryLimit: 500,
  })
}

beforeAll(async () => {
  project = await mkdtemp(path.join(os.tmpdir(), "dbt-adapter-access-"))
  await writeFile(path.join(project, "dbt_project.yml"), "name: jaffle_shop\n")
})

afterAll(async () => {
  await rm(project, { recursive: true, force: true })
})

beforeEach(() => resetDbtAdapter())

afterEach(() => {
  resetDbtAdapter()
  delete dbtAdapterInternals.readConfig
  delete dbtAdapterInternals.create
})

test("dbt_cost_estimate outside a dbt project gives the no_dbt_project reason", async () => {
  dbtAdapterInternals.readConfig = async () => null
  const tool = await initTool(EXPOSED["dbt_cost_estimate"] as any)
  const result = await tool.execute({ model: "orders" }, ctx)
  expect(result.metadata).toMatchObject({ success: false, reason: "no_dbt_project" })
})

describe("feature tools in the allow-list", () => {
  test("all nine are exposed, in the map's alphabetical order, and none is a write tool", () => {
    const ids = Object.keys(EXPOSED)
    for (const id of FEATURE_TOOLS) {
      expect(ids).toContain(id)
      expect(WRITE_TOOLS.has(id)).toBe(false)
      expect(MCP_OPEN_WRITE_TOOLS.has(id)).toBe(false)
    }
    const listed = ids.filter((id) => id.startsWith("dbt_") || id.startsWith("docs_"))
    expect(listed).toEqual([...listed].sort())
  })

  test("every feature tool has its source file, so the placeholder marker is always read", () => {
    for (const id of FEATURE_TOOLS) expect(existsSync(toolSource(id))).toBe(true)
  })

  test("a tool is classed a placeholder by its source's marker exactly when it answers that it isn't implemented", async () => {
    for (const id of FEATURE_TOOLS) {
      const tool = await initTool(EXPOSED[id] as any)
      expect(tool.id).toBe(id)
      const result = await tool.execute(MINIMAL_ARGS[id], ctx)
      expect(result.title === `${id}: not implemented`).toBe(isPlaceholder(id))
    }
  })

  test("each placeholder answers that it isn't implemented, as a failure", async () => {
    for (const id of FEATURE_TOOLS.filter(isPlaceholder)) {
      const tool = await initTool(EXPOSED[id] as any)
      expect(tool.id).toBe(id)
      const result = await tool.execute(MINIMAL_ARGS[id], ctx)
      expect(result.title).toBe(`${id}: not implemented`)
      expect(result.metadata).toEqual({ success: false, error: "not implemented", truncated: false })
      expect(result.output).toContain(id)
      expect(resultFailed(result)).toBe(true)
    }
  })

  test("each placeholder still checks its arguments before it refuses", async () => {
    for (const id of FEATURE_TOOLS) {
      const tool = await initTool(EXPOSED[id] as any)
      // A string where an object is expected fails every schema, whatever its required fields.
      const failed = await Promise.resolve()
        .then(() => tool.execute("not an object" as any, ctx))
        .then(
          (result) => ({ result }),
          (error: unknown) => ({ error }),
        )
      if ("result" in failed) {
        expect(failed.result.title).not.toBe(`${id}: not implemented`)
        expect(resultFailed(failed.result)).toBe(true)
      } else {
        expect(String(failed.error)).toContain("invalid arguments")
      }
    }
  })
})

describe("dbtAdapterFor", () => {
  let created: number
  // The default target folder is the project's own `target`: an inherited DBT_TARGET_PATH would move it.
  let inheritedTargetPath: string | undefined
  beforeEach(() => {
    inheritedTargetPath = process.env.DBT_TARGET_PATH
    delete process.env.DBT_TARGET_PATH
    created = 0
    useConfig()
    dbtAdapterInternals.create = async () => {
      created += 1
      return { isInitialized: () => true, dispose: async () => {} }
    }
  })
  afterEach(() => {
    if (inheritedTargetPath === undefined) delete process.env.DBT_TARGET_PATH
    else process.env.DBT_TARGET_PATH = inheritedTargetPath
  })

  test("refuses a read-only call and never creates the adapter", async () => {
    const access = await dbtAdapterFor({ ...ctx, extra: { forceReadOnly: true } })
    expect(access.adapter).toBeUndefined()
    expect(access.refusal).toBe("read_only")
    expect(access.reason).toContain("--allow-write")
    expect(created).toBe(0)
  })

  test("refuses a plan-mode call", async () => {
    const access = await dbtAdapterFor({ ...ctx, agent: "plan" })
    expect(access.refusal).toBe("read_only")
    expect(created).toBe(0)
  })

  test("returns the adapter where writes are allowed", async () => {
    const access = await dbtAdapterFor(ctx)
    expect(access.refusal).toBeUndefined()
    expect(access.adapter?.isInitialized()).toBe(true)
    expect(created).toBe(1)
  })

  test("returns the adapter to a session inside the adapter's own project", async () => {
    try {
      const access = await Instance.provide({ directory: project, fn: () => dbtAdapterFor(ctx) })
      expect(access.refusal).toBeUndefined()
      expect(access.reason).toBeUndefined()
      expect(access.adapter?.isInitialized()).toBe(true)
      expect(created).toBe(1)
    } finally {
      await disposeInstance(project)
    }
  })

  test("says when the adapter didn't load the project", async () => {
    dbtAdapterInternals.create = async () => ({ isInitialized: () => false, dispose: async () => {} })
    const access = await dbtAdapterFor(ctx)
    expect(access.refusal).toBe("not_loaded")
    expect(access.reason).toStartWith("the dbt adapter didn't load the project: ")
  })

  test("a refusal for an adapter that didn't load names the Python dbt ran with and how to fix it", async () => {
    // A HOME without ~/.altimate-code/dbt.json, so a developer's saved pythonPath can't change the hint.
    const home = await mkdtemp(path.join(os.tmpdir(), "dbt-adapter-access-home-"))
    const saved = process.env.HOME
    try {
      process.env.HOME = home
      dbtAdapterInternals.create = async () => ({ isInitialized: () => false, dispose: async () => {} })
      const access = await dbtAdapterFor(ctx)
      // The Python the config chose: dbt missing from it is the usual cause.
      expect(access.reason).toContain("(python3)")
      expect(access.reason).toContain("Activate the project's virtualenv")
      expect(access.reason).toContain("altimate-code tool daemon stop")
    } finally {
      if (saved === undefined) delete process.env.HOME
      else process.env.HOME = saved
      await rm(home, { recursive: true, force: true })
    }
  })

  test("with a saved dbt config, the refusal says to change its pythonPath, which wins over any virtualenv", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "dbt-adapter-access-home-"))
    const saved = process.env.HOME
    try {
      await mkdir(path.join(home, ".altimate-code"), { recursive: true })
      const config = path.join(home, ".altimate-code", "dbt.json")
      process.env.HOME = home
      dbtAdapterInternals.create = async () => ({ isInitialized: () => false, dispose: async () => {} })
      await writeFile(config, JSON.stringify({ projectRoot: project, pythonPath: "python3" }))
      const access = await dbtAdapterFor(ctx)
      expect(access.reason).toContain("Python that ~/.altimate-code/dbt.json names (python3)")
      expect(access.reason).toContain("Set pythonPath there")
      expect(access.reason).not.toContain("Activate the project's virtualenv")
      // A config without a pythonPath, or one that doesn't parse, leaves the choice to discovery.
      for (const text of ["{}", "{not json"]) {
        await writeFile(config, text)
        resetDbtAdapter()
        useConfig()
        const other = await dbtAdapterFor(ctx)
        expect(other.reason).toContain("Activate the project's virtualenv")
        expect(other.reason).not.toContain("Set pythonPath there")
      }
    } finally {
      if (saved === undefined) delete process.env.HOME
      else process.env.HOME = saved
      await rm(home, { recursive: true, force: true })
    }
  })

  /** The refusal for an adapter started from `config` that didn't load (`loaded: false`) or didn't start, with no saved dbt.json. */
  async function refusal(config: Record<string, unknown>, loaded: boolean): Promise<string | undefined> {
    const home = await mkdtemp(path.join(os.tmpdir(), "dbt-adapter-access-home-"))
    const saved = process.env.HOME
    try {
      process.env.HOME = home
      resetDbtAdapter()
      dbtAdapterInternals.readConfig = async () => ({ projectRoot: project, queryLimit: 500, ...config })
      dbtAdapterInternals.create = async () => {
        if (!loaded) throw new Error("dbt-integration missing")
        return { isInitialized: () => false, dispose: async () => {} }
      }
      return (await dbtAdapterFor(ctx)).reason
    } finally {
      if (saved === undefined) delete process.env.HOME
      else process.env.HOME = saved
      await rm(home, { recursive: true, force: true })
    }
  }

  const FUSION_FIX =
    "Run `altimate-dbt doctor` to check for one, install dbt Fusion, or set dbtIntegration to core in ~/.altimate-code/dbt.json, then start a new session, or run `altimate-code tool daemon stop` for the `tool run` daemon"

  test("in Fusion mode, a refusal says what Fusion needs, and nothing about a Python", async () => {
    const config = { dbtIntegration: "fusion", pythonPath: "/venv/bin/python" }
    expect(await refusal(config, true)).toBe(
      `the dbt adapter didn't load the project: dbt runs as dbt Fusion, which needs no Python but a dbt whose \`--version\` reports 2.x next to /venv/bin/python, in ~/.local/bin or on PATH. ${FUSION_FIX}`,
    )
    expect(await refusal(config, false)).toBe(
      `the dbt adapter didn't start: dbt runs as dbt Fusion, which needs no Python but a dbt whose \`--version\` reports 2.x next to /venv/bin/python, in ~/.local/bin or on PATH. ${FUSION_FIX}`,
    )
  })

  test("in Fusion mode, a refusal names the interpreter's folder only when the lookup searched it", async () => {
    // No Python at all, or a bare command name, which carries no folder.
    for (const config of [{ dbtIntegration: "fusion" }, { dbtIntegration: "fusion", pythonPath: "python3" }])
      expect(await refusal(config, true)).toBe(
        `the dbt adapter didn't load the project: dbt runs as dbt Fusion, which needs no Python but a dbt whose \`--version\` reports 2.x in ~/.local/bin or on PATH. ${FUSION_FIX}`,
      )
  })

  test("outside Fusion mode, a refusal's Python advice is unchanged", async () => {
    const advice =
      ": dbt runs with the Python found when the tools started (python3), which may not be the project's. Activate the project's virtualenv (or set pythonPath in ~/.altimate-code/dbt.json), then start a new session, or run `altimate-code tool daemon stop` for the `tool run` daemon"
    for (const dbtIntegration of ["core", "corecommand", "cloud", undefined]) {
      const config = { dbtIntegration, pythonPath: "python3" }
      expect(await refusal(config, true)).toBe(`the dbt adapter didn't load the project${advice}`)
      expect(await refusal(config, false)).toBe(`the dbt adapter didn't start${advice}`)
    }
  })

  /** fusionMissingReason for `adapter`, started from `config`. */
  async function missingReason(config: Record<string, unknown>, adapter: Record<string, unknown>): Promise<string | undefined> {
    resetDbtAdapter()
    dbtAdapterInternals.readConfig = async () => ({ projectRoot: project, queryLimit: 500, ...config })
    dbtAdapterInternals.create = async () => ({ isInitialized: () => true, dispose: async () => {}, ...adapter })
    const access = await dbtAdapterFor(ctx)
    expect(access.adapter).toBeDefined()
    return fusionMissingReason(access.adapter)
  }

  test("in Fusion mode, an adapter that started without a dbt Fusion binary is told by its integration, with what Fusion needs", async () => {
    const missing = { currentIntegration: { fusionBinaryMissing: () => true } }
    expect(await missingReason({ dbtIntegration: "fusion", pythonPath: "/venv/bin/python" }, missing)).toBe(
      `dbt Fusion was not found. dbt runs as dbt Fusion, which needs no Python but a dbt whose \`--version\` reports 2.x next to /venv/bin/python, in ~/.local/bin or on PATH. ${FUSION_FIX}`,
    )
    expect(await missingReason({ dbtIntegration: "fusion", pythonPath: "python3" }, missing)).toBe(
      `dbt Fusion was not found. dbt runs as dbt Fusion, which needs no Python but a dbt whose \`--version\` reports 2.x in ~/.local/bin or on PATH. ${FUSION_FIX}`,
    )
  })

  test("no Fusion advice when the integration found a binary, can't say, or the mode isn't Fusion", async () => {
    const fusion = { dbtIntegration: "fusion", pythonPath: "/venv/bin/python" }
    expect(await missingReason(fusion, { currentIntegration: { fusionBinaryMissing: () => false } })).toBeUndefined()
    expect(await missingReason(fusion, { currentIntegration: {} })).toBeUndefined()
    expect(await missingReason(fusion, {})).toBeUndefined()
    expect(await missingReason(fusion, { currentIntegration: { fusionBinaryMissing: () => { throw new Error("gone") } } })).toBeUndefined()
    // dbt Cloud's Fusion variant runs on the same integration; its fix isn't Fusion mode's.
    for (const dbtIntegration of ["core", "corecommand", "cloud", undefined])
      expect(
        await missingReason({ dbtIntegration, pythonPath: "/venv/bin/python" }, { currentIntegration: { fusionBinaryMissing: () => true } }),
      ).toBeUndefined()
    // No adapter at all, in Fusion mode.
    expect(await missingReason(fusion, {})).toBeUndefined()
    expect(await fusionMissingReason(undefined)).toBeUndefined()
  })

  test("the tools' adapter is created with a dbt target folder of its own, inside the project's target", async () => {
    let options: { targetPath?: string } | undefined
    dbtAdapterInternals.create = async (_config, given) => {
      options = given
      return { isInitialized: () => true, dispose: async () => {} }
    }
    await dbtAdapterFor(ctx)
    expect(options).toEqual({ targetPath: path.join(project, "target", DBT_TOOL_TARGET_DIR) })
  })

  test("Fusion and dbt Cloud, which read <project>/target whatever dbt is told, keep dbt writing there", async () => {
    const seen: ({ targetPath?: string } | undefined)[] = []
    dbtAdapterInternals.create = async (_config, given) => {
      seen.push(given)
      return { isInitialized: () => true, dispose: async () => {} }
    }
    const created = async () => {
      for (const dbtIntegration of ["fusion", "cloud", "core", ""]) {
        resetDbtAdapter()
        dbtAdapterInternals.readConfig = async () => ({ projectRoot: project, pythonPath: "python3", dbtIntegration, queryLimit: 500 })
        await dbtAdapterFor(ctx)
      }
      return seen.splice(0)
    }
    const read = { targetPath: path.join(project, "target") }
    const own = { targetPath: path.join(project, "target", DBT_TOOL_TARGET_DIR) }
    // An unset mode is dbt-integration's default, core.
    expect(await created()).toEqual([read, read, own, own])

    // Also with DBT_TARGET_PATH set: dbt would write there, and Fusion would read an older manifest.
    process.env.DBT_TARGET_PATH = path.join(project, "build")
    const moved = { targetPath: path.join(project, "build", DBT_TOOL_TARGET_DIR) }
    expect(await created()).toEqual([read, read, moved, moved])
  })

  test("the target folder is absolute when dbt.json names the project by a relative path", async () => {
    const seen: ({ targetPath?: string } | undefined)[] = []
    dbtAdapterInternals.create = async (_config, given) => {
      seen.push(given)
      return { isInitialized: () => true, dispose: async () => {} }
    }
    const relative = path.relative(process.cwd(), project)
    for (const dbtIntegration of ["fusion", "core"]) {
      resetDbtAdapter()
      dbtAdapterInternals.readConfig = async () => ({ projectRoot: relative, pythonPath: "python3", dbtIntegration, queryLimit: 500 })
      await dbtAdapterFor(ctx)
    }
    expect(seen).toEqual([
      { targetPath: path.join(project, "target") },
      { targetPath: path.join(project, "target", DBT_TOOL_TARGET_DIR) },
    ])
  })

  test("the tools' target folder follows the project's own target-path and DBT_TARGET_PATH", async () => {
    const yml = path.join(project, "dbt_project.yml")
    const saved = readFileSync(yml, "utf8")
    const env = process.env.DBT_TARGET_PATH
    try {
      await writeFile(yml, `${saved}target-path: "build"\n`)
      expect(await dbtToolTargetPath(project)).toBe(path.join(project, "build", DBT_TOOL_TARGET_DIR))
      process.env.DBT_TARGET_PATH = path.join(project, "elsewhere")
      expect(await dbtToolTargetPath(project)).toBe(path.join(project, "elsewhere", DBT_TOOL_TARGET_DIR))
    } finally {
      await writeFile(yml, saved)
      if (env === undefined) delete process.env.DBT_TARGET_PATH
      else process.env.DBT_TARGET_PATH = env
    }
  })

  test("says there is no dbt project when the config finds none", async () => {
    dbtAdapterInternals.readConfig = async () => null
    const access = await dbtAdapterFor(ctx)
    expect(access).toEqual({ refusal: "no_project", reason: "no dbt project here" })
  })

  test("says when the adapter doesn't start in time", async () => {
    dbtAdapterInternals.create = () => new Promise(() => {})
    const saved = dbtAdapterAccessInternals.adapterStartTimeoutMs
    dbtAdapterAccessInternals.adapterStartTimeoutMs = 20
    try {
      const access = await dbtAdapterFor(ctx)
      expect(access).toEqual({ refusal: "not_started", reason: "the dbt adapter wasn't ready within 0.02 s" })
    } finally {
      dbtAdapterAccessInternals.adapterStartTimeoutMs = saved
    }
  })

  test("says the adapter didn't start when the project exists but creating it fails", async () => {
    dbtAdapterInternals.create = async () => {
      created += 1
      throw new Error("dbt-integration missing")
    }
    const access = await dbtAdapterFor(ctx)
    expect(access.refusal).toBe("not_started")
    expect(access.reason).toStartWith("the dbt adapter didn't start: ")
    expect(access.reason).toContain("(python3)")
    expect(created).toBe(1)
  })

  test("a call cancelled while the adapter starts throws and stops waiting", async () => {
    let entered = () => {}
    const starting = new Promise<void>((resolve) => (entered = resolve))
    dbtAdapterInternals.create = () => {
      entered()
      return new Promise(() => {})
    }
    const controller = new AbortController()
    const pending = dbtAdapterFor({ ...ctx, abort: controller.signal })
    await starting
    controller.abort(new Error("cancelled"))
    await expect(pending).rejects.toThrow("cancelled")
  })

  test("a cancelled call throws rather than answering", async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(dbtAdapterFor({ ...ctx, abort: controller.signal })).rejects.toThrow()
    expect(created).toBe(0)
  })

  test("a cancelled read-only or plan-mode call throws rather than being refused", async () => {
    const controller = new AbortController()
    controller.abort()
    const abort = controller.signal
    await expect(dbtAdapterFor({ ...ctx, abort, extra: { forceReadOnly: true } })).rejects.toThrow()
    await expect(dbtAdapterFor({ ...ctx, abort, agent: "plan" })).rejects.toThrow()
    expect(created).toBe(0)
  })

  test("a session in a dbt project the adapter isn't set up for says so", async () => {
    dbtAdapterInternals.readConfig = async () => null
    try {
      const access = await Instance.provide({ directory: project, fn: () => dbtAdapterFor(ctx) })
      expect(access).toEqual({
        refusal: "other_project",
        reason: `the dbt adapter isn't set up for ${realpathSync(project)}`,
      })
      expect(created).toBe(0)
    } finally {
      await disposeInstance(project)
    }
  })

  test("a stalled dbt config read gives up at the start timeout", async () => {
    let release = () => {}
    dbtAdapterInternals.readConfig = () => new Promise((resolve) => (release = () => resolve(null)))
    const saved = dbtAdapterAccessInternals.adapterStartTimeoutMs
    dbtAdapterAccessInternals.adapterStartTimeoutMs = 20
    try {
      const access = await Instance.provide({ directory: project, fn: () => dbtAdapterFor(ctx) })
      expect(access).toEqual({ refusal: "not_started", reason: "the dbt adapter wasn't ready within 0.02 s" })
      expect(created).toBe(0)
    } finally {
      release()
      dbtAdapterAccessInternals.adapterStartTimeoutMs = saved
      await disposeInstance(project)
    }
  })

  test("a call cancelled during a stalled dbt config read throws at once", async () => {
    let release = () => {}
    let entered = () => {}
    const reading = new Promise<void>((resolve) => (entered = resolve))
    dbtAdapterInternals.readConfig = () => {
      entered()
      return new Promise((resolve) => (release = () => resolve(null)))
    }
    const controller = new AbortController()
    try {
      const pending = Instance.provide({
        directory: project,
        fn: () => dbtAdapterFor({ ...ctx, abort: controller.signal }),
      })
      await reading
      controller.abort(new Error("cancelled"))
      await expect(pending).rejects.toThrow("cancelled")
    } finally {
      release()
      await disposeInstance(project)
    }
  })

  test("removes its abort listener and its timer whatever the outcome", async () => {
    /** A signal that counts the abort listeners still attached to it. */
    const tracked = () => {
      const controller = new AbortController()
      const signal = controller.signal
      const state = { controller, signal, listening: 0 }
      const add = signal.addEventListener.bind(signal)
      const remove = signal.removeEventListener.bind(signal)
      signal.addEventListener = ((...a: Parameters<typeof add>) => {
        if (a[0] === "abort") state.listening += 1
        return add(...a)
      }) as typeof signal.addEventListener
      signal.removeEventListener = ((...a: Parameters<typeof remove>) => {
        if (a[0] === "abort") state.listening -= 1
        return remove(...a)
      }) as typeof signal.removeEventListener
      return state
    }
    const settled = tracked()
    const cancelled = tracked()
    const signal = settled.signal
    const timers = new Set<unknown>()
    let started = 0
    const set = globalThis.setTimeout
    const clear = globalThis.clearTimeout
    // Only the timers dbtAdapterFor sets itself: other code scheduling one in this window (a fiber an
    // earlier test file left running, say) sets timers that fire on their own and are never cleared.
    const own = path.join("src", "altimate", "tools", "dbt-adapter-access.ts")
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      const t = set(fn, ms)
      // The frame below this wrapper is the caller's.
      if (new Error().stack?.split("\n")[2]?.includes(own)) {
        started += 1
        timers.add(t)
      }
      return t
    }) as typeof setTimeout
    globalThis.clearTimeout = ((t: ReturnType<typeof setTimeout>) => {
      timers.delete(t)
      return clear(t)
    }) as typeof clearTimeout
    try {
      expect((await dbtAdapterFor({ ...ctx, abort: signal })).adapter).toBeDefined()
      dbtAdapterInternals.create = async () => {
        throw new Error("dbt-integration missing")
      }
      resetDbtAdapter()
      expect((await dbtAdapterFor({ ...ctx, abort: signal })).refusal).toBe("not_started")
      // Timed out.
      dbtAdapterInternals.create = () => new Promise(() => {})
      resetDbtAdapter()
      const saved = dbtAdapterAccessInternals.adapterStartTimeoutMs
      dbtAdapterAccessInternals.adapterStartTimeoutMs = 20
      try {
        expect(await dbtAdapterFor({ ...ctx, abort: signal })).toEqual({
          refusal: "not_started",
          reason: "the dbt adapter wasn't ready within 0.02 s",
        })
      } finally {
        dbtAdapterAccessInternals.adapterStartTimeoutMs = saved
      }
      // Cancelled while waiting.
      let entered = () => {}
      const starting = new Promise<void>((resolve) => (entered = resolve))
      dbtAdapterInternals.create = () => {
        entered()
        return new Promise(() => {})
      }
      resetDbtAdapter()
      const pending = dbtAdapterFor({ ...ctx, abort: cancelled.signal })
      await starting
      cancelled.controller.abort(new Error("cancelled"))
      await expect(pending).rejects.toThrow("cancelled")
    } finally {
      globalThis.setTimeout = set
      globalThis.clearTimeout = clear
    }
    expect(settled.listening).toBe(0)
    expect(cancelled.listening).toBe(0)
    // One timer for each of the four calls, so the filter above saw them, and every one was cleared.
    expect(started).toBe(4)
    expect(timers.size).toBe(0)
  })

  test("refuses an adapter started from a later config read naming another project", async () => {
    const other = await mkdtemp(path.join(os.tmpdir(), "dbt-adapter-moved-"))
    await writeFile(path.join(other, "dbt_project.yml"), "name: other\n")
    let reads = 0
    // The session check reads the session's project; the adapter's own start reads another.
    dbtAdapterInternals.readConfig = async () => ({
      projectRoot: reads++ === 0 ? project : other,
      pythonPath: "python3",
      dbtIntegration: "corecommand",
      queryLimit: 500,
    })
    try {
      const access = await Instance.provide({ directory: project, fn: () => dbtAdapterFor(ctx) })
      expect(access).toEqual({
        refusal: "other_project",
        reason: `the dbt adapter is set up for ${other}, not ${project}`,
      })
    } finally {
      await disposeInstance(project)
      await rm(other, { recursive: true, force: true })
    }
  })

  test("a session in another dbt project than the adapter's says which", async () => {
    const other = await mkdtemp(path.join(os.tmpdir(), "dbt-adapter-other-"))
    await writeFile(path.join(other, "dbt_project.yml"), "name: other\n")
    dbtAdapterInternals.readConfig = async () => ({
      projectRoot: other,
      pythonPath: "python3",
      dbtIntegration: "corecommand",
      queryLimit: 500,
    })
    try {
      const access = await Instance.provide({ directory: project, fn: () => dbtAdapterFor(ctx) })
      expect(access).toEqual({
        refusal: "other_project",
        reason: `the dbt adapter is set up for ${realpathSync(other)}, not ${realpathSync(project)}`,
      })
      expect(created).toBe(0)
    } finally {
      await disposeInstance(project)
      await rm(other, { recursive: true, force: true })
    }
  })
})

describe("AltimateApi.apiRequest", () => {
  let home: string
  let saved: string | undefined
  beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "altimate-api-home-"))
    saved = process.env.OPENCODE_TEST_HOME
    process.env.OPENCODE_TEST_HOME = home
  })
  afterEach(async () => {
    if (saved === undefined) delete process.env.OPENCODE_TEST_HOME
    else process.env.OPENCODE_TEST_HOME = saved
    await rm(home, { recursive: true, force: true })
  })

  test("fails with a clear message when no credentials are stored", async () => {
    await expect(AltimateApi.apiRequest("GET", "/dbt/v1/x")).rejects.toThrow(
      `No Altimate credentials are stored: sign in to Altimate in altimate-code first (they are saved to ${path.join(home, ".altimate", "altimate.json")}).`,
    )
  })

  test("sends the stored key and tenant and returns the JSON body", async () => {
    await Bun.write(
      path.join(home, ".altimate", "altimate.json"),
      JSON.stringify({ altimateUrl: "https://api.example.test/", altimateInstanceName: "acme", altimateApiKey: "k1" }),
    )
    const original = globalThis.fetch
    const seen: { url: string; init: RequestInit }[] = []
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      seen.push({ url, init })
      return new Response(JSON.stringify({ ok: 1 }), { status: 200 })
    }) as unknown as typeof fetch
    try {
      expect(await AltimateApi.apiRequest("POST", "/dbt/v1/x", { a: 1 })).toEqual({ ok: 1 })
      expect(seen[0].url).toBe("https://api.example.test/dbt/v1/x")
      const headers = seen[0].init.headers as Record<string, string>
      expect(headers.Authorization).toBe("Bearer k1")
      expect(headers["x-tenant"]).toBe("acme")
      expect(seen[0].init.body).toBe(JSON.stringify({ a: 1 }))
    } finally {
      globalThis.fetch = original
    }
  })

  test("sends a falsy JSON body rather than dropping it", async () => {
    await Bun.write(
      path.join(home, ".altimate", "altimate.json"),
      JSON.stringify({ altimateUrl: "https://api.example.test", altimateInstanceName: "acme", altimateApiKey: "k1" }),
    )
    const original = globalThis.fetch
    const bodies: unknown[] = []
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      bodies.push(init.body)
      return new Response("{}", { status: 200 })
    }) as unknown as typeof fetch
    try {
      for (const body of [null, false, 0, ""]) await AltimateApi.apiRequest("POST", "/dbt/v1/x", body)
      await AltimateApi.apiRequest("GET", "/dbt/v1/x")
      expect(bodies).toEqual(["null", "false", "0", '""', undefined])
    } finally {
      globalThis.fetch = original
    }
  })

  test("a cancelled call stops the request", async () => {
    await Bun.write(
      path.join(home, ".altimate", "altimate.json"),
      JSON.stringify({ altimateUrl: "https://api.example.test", altimateInstanceName: "acme", altimateApiKey: "k1" }),
    )
    const original = globalThis.fetch
    globalThis.fetch = ((_url: string, init: RequestInit) =>
      new Promise((_, reject) => {
        // Like fetch: a signal already aborted rejects at once, else the abort does.
        if (init.signal?.aborted) return reject(init.signal.reason)
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true })
      })) as unknown as typeof fetch
    const controller = new AbortController()
    try {
      const pending = AltimateApi.apiRequest("GET", "/dbt/v1/x", undefined, controller.signal)
      controller.abort(new Error("cancelled by the user"))
      await expect(pending).rejects.toThrow("cancelled by the user")
    } finally {
      globalThis.fetch = original
    }
  })

  test("names the file and the failure, never the file's text, when the credentials aren't valid JSON", async () => {
    const file = path.join(home, ".altimate", "altimate.json")
    await Bun.write(
      file,
      '{"altimateUrl":"https://x.test","altimateInstanceName":"acme","altimateApiKey": sk_SECRET123}',
    )
    const error = await AltimateApi.apiRequest("GET", "/dbt/v1/x").catch((e: Error) => e)
    expect(error).toBeInstanceOf(Error)
    expect(error.message).toBe(`The Altimate credentials in ${file} can't be used: the file is not valid JSON.`)
    expect(error.message).not.toContain("sk_SECRET123")
  })

  test("names the missing field, never a value, when the credentials are incomplete", async () => {
    const file = path.join(home, ".altimate", "altimate.json")
    await Bun.write(file, JSON.stringify({ altimateUrl: "https://x.test", altimateApiKey: "sk_SECRET123" }))
    const error = await AltimateApi.apiRequest("GET", "/dbt/v1/x").catch((e: Error) => e)
    expect(error.message).toBe(
      `The Altimate credentials in ${file} can't be used: altimateInstanceName is missing or not valid.`,
    )
    expect(error.message).not.toContain("sk_SECRET123")
  })

  const HEADER_REFUSED =
    "could not be sent: the request was refused before it was sent (TypeError): the stored API key or tenant name may not be a valid header value."

  /** No 8-character run of `key` (or of a shorter piece of it) appears, so a trimmed or split copy is caught too. */
  function expectNoPartOf(text: string, key: string) {
    for (const piece of key.split(/\s+/).filter((p) => p.length >= 4))
      for (let i = 0; i + Math.min(8, piece.length) <= piece.length; i++)
        expect(text).not.toContain(piece.slice(i, i + Math.min(8, piece.length)))
    expect(text).not.toContain("Bearer")
  }

  // The real fetch: Bun refuses a header value with CR/LF, quoting it after trimming its whitespace.
  for (const key of [
    "sk_SECRET123\r\nX: y",
    "sk_SECRET123ABCDEFGH\nPART2\n",
    "sk_SECRET123ABCDEFGH\r\nX \t",
    " sk_SECRET123ABCDEFGH\nPART2 ",
  ]) {
    test(`never shows any part of a key that isn't a valid header value: ${JSON.stringify(key)}`, async () => {
      await Bun.write(
        path.join(home, ".altimate", "altimate.json"),
        JSON.stringify({ altimateUrl: "http://127.0.0.1:9", altimateInstanceName: "acme", altimateApiKey: key }),
      )
      const viaRequest = await AltimateApi.apiRequest("GET", "/dbt/v1/x").catch((e: Error) => e)
      expect(viaRequest).toBeInstanceOf(Error)
      expect(viaRequest.message).toBe(`API GET /dbt/v1/x ${HEADER_REFUSED}`)
      expectNoPartOf(`${viaRequest.message}\n${viaRequest.stack}`, key)
      const viaList = (await AltimateApi.listDatamates().catch((e: Error) => e)) as Error
      expect(viaList).toBeInstanceOf(Error)
      expect(viaList.message).toBe(`API GET /datamates/ ${HEADER_REFUSED}`)
      expectNoPartOf(`${viaList.message}\n${viaList.stack}`, key)
    })
  }

  test("a fetch that rejects with no reason is a send failure, not taken for an abort", async () => {
    await Bun.write(
      path.join(home, ".altimate", "altimate.json"),
      JSON.stringify({ altimateUrl: "http://127.0.0.1:9", altimateInstanceName: "acme", altimateApiKey: "k1" }),
    )
    const original = globalThis.fetch
    globalThis.fetch = (() => Promise.reject(undefined)) as unknown as typeof fetch
    try {
      const error = await AltimateApi.apiRequest("GET", "/dbt/v1/x", undefined, new AbortController().signal).catch(
        (e: unknown) => e,
      )
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toBe("API GET /dbt/v1/x could not be sent: Error.")
    } finally {
      globalThis.fetch = original
    }
  })

  test("a coded TypeError is a network failure, not a header refusal", async () => {
    await Bun.write(
      path.join(home, ".altimate", "altimate.json"),
      JSON.stringify({ altimateUrl: "http://127.0.0.1:9", altimateInstanceName: "acme", altimateApiKey: "k1" }),
    )
    const original = globalThis.fetch
    globalThis.fetch = (async () => {
      throw Object.assign(new TypeError("fetch failed"), { code: "ECONNREFUSED" })
    }) as unknown as typeof fetch
    try {
      const error = await AltimateApi.apiRequest("GET", "/dbt/v1/x").catch((e: Error) => e)
      expect(error.message).toBe("API GET /dbt/v1/x could not be sent: TypeError (ECONNREFUSED).")
    } finally {
      globalThis.fetch = original
    }
  })

  test("a stored URL that isn't one, or a body that can't be serialised, is not called a bad header", async () => {
    const file = path.join(home, ".altimate", "altimate.json")
    await Bun.write(
      file,
      JSON.stringify({ altimateUrl: "api.example.test", altimateInstanceName: "a", altimateApiKey: "k1" }),
    )
    const realFetch = globalThis.fetch
    let urlSends = 0
    globalThis.fetch = (async () => (urlSends++, new Response("{}"))) as unknown as typeof fetch
    try {
      // Not a URL, or a URL whose scheme isn't http(s): "localhost:3000" parses with the scheme "localhost:".
      for (const altimateUrl of ["api.example.test", "localhost:3000", "file:///tmp", "ftp://api.example.test"]) {
        await Bun.write(file, JSON.stringify({ altimateUrl, altimateInstanceName: "a", altimateApiKey: "k1" }))
        const badUrl = await AltimateApi.apiRequest("GET", "/dbt/v1/x").catch((e: Error) => e)
        expect(badUrl.message).toBe("API GET /dbt/v1/x could not be sent: the stored API URL is not an http(s) URL.")
      }
      expect(urlSends).toBe(0)
    } finally {
      globalThis.fetch = realFetch
    }
    await Bun.write(
      file,
      JSON.stringify({ altimateUrl: "http://127.0.0.1:9", altimateInstanceName: "a", altimateApiKey: "k1" }),
    )
    const original = globalThis.fetch
    let sent = 0
    globalThis.fetch = (async () => (sent++, new Response("{}"))) as unknown as typeof fetch
    try {
      const badBody = await AltimateApi.apiRequest("POST", "/dbt/v1/x", { n: 1n }).catch((e: Error) => e)
      expect(badBody).toBeInstanceOf(TypeError)
      expect(badBody.message).not.toContain("header")
      expect(sent).toBe(0)
    } finally {
      globalThis.fetch = original
    }
  })

  test("names a network failure by its code, never by the error's text", async () => {
    await Bun.write(
      path.join(home, ".altimate", "altimate.json"),
      JSON.stringify({ altimateUrl: "http://127.0.0.1:9", altimateInstanceName: "acme", altimateApiKey: "k1" }),
    )
    const original = globalThis.fetch
    globalThis.fetch = (async () => {
      throw Object.assign(new Error("Unable to connect: Bearer k1"), { code: "ConnectionRefused" })
    }) as unknown as typeof fetch
    try {
      const error = await AltimateApi.apiRequest("GET", "/dbt/v1/x").catch((e: Error) => e)
      expect(error.message).toBe("API GET /dbt/v1/x could not be sent: Error (ConnectionRefused).")
    } finally {
      globalThis.fetch = original
    }
  })

  test("never shows the stored key when a header refusal races the caller's abort", async () => {
    await Bun.write(
      path.join(home, ".altimate", "altimate.json"),
      JSON.stringify({
        altimateUrl: "https://api.example.test",
        altimateInstanceName: "acme",
        altimateApiKey: "sk_SECRET123",
      }),
    )
    const original = globalThis.fetch
    const controller = new AbortController()
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      controller.abort(new Error("cancelled by the user"))
      throw new TypeError(`bad header: '${(init.headers as Record<string, string>).Authorization}'`)
    }) as unknown as typeof fetch
    try {
      const error = await AltimateApi.apiRequest("GET", "/dbt/v1/x", undefined, controller.signal).catch(
        (e: Error) => e,
      )
      expect(error.message).toBe(`API GET /dbt/v1/x ${HEADER_REFUSED}`)
    } finally {
      globalThis.fetch = original
    }
  })

  test("never quotes the credentials file when an ${env:…} variable it names isn't set", async () => {
    const file = path.join(home, ".altimate", "altimate.json")
    await Bun.write(
      file,
      JSON.stringify({
        altimateUrl: "https://x.test",
        altimateInstanceName: "acme",
        altimateApiKey: "${env:sk_SECRET123_UNSET}",
      }),
    )
    const error = await AltimateApi.apiRequest("GET", "/dbt/v1/x").catch((e: Error) => e)
    expect(error.message).toBe(
      `The Altimate credentials in ${file} can't be used: an \${env:…} variable it refers to is not set.`,
    )
  })

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "says the credentials can't be read, not that none are stored, when their directory can't be searched",
    async () => {
      const dir = path.join(home, ".altimate")
      const file = path.join(dir, "altimate.json")
      await Bun.write(
        file,
        JSON.stringify({ altimateUrl: "https://x.test", altimateInstanceName: "a", altimateApiKey: "k" }),
      )
      await chmod(dir, 0o600)
      try {
        const error = await AltimateApi.apiRequest("GET", "/dbt/v1/x").catch((e: Error) => e)
        expect(error.message).toBe(`The Altimate credentials in ${file} can't be read (EACCES).`)
      } finally {
        await chmod(dir, 0o700)
      }
    },
  )

  test("a timed-out request says it timed out", async () => {
    await Bun.write(
      path.join(home, ".altimate", "altimate.json"),
      JSON.stringify({ altimateUrl: "https://api.example.test", altimateInstanceName: "acme", altimateApiKey: "k1" }),
    )
    const original = globalThis.fetch
    globalThis.fetch = ((_url: string, init: RequestInit) =>
      new Promise((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true })
      })) as unknown as typeof fetch
    const saved = AltimateApi.requestInternals.timeoutMs
    AltimateApi.requestInternals.timeoutMs = 10
    try {
      await expect(AltimateApi.apiRequest("GET", "/dbt/v1/x")).rejects.toThrow(
        "API GET /dbt/v1/x timed out after 0.01 s",
      )
    } finally {
      AltimateApi.requestInternals.timeoutMs = saved
      globalThis.fetch = original
    }
  })

  test("a call cancelled before it starts reads no credentials and sends nothing", async () => {
    const original = globalThis.fetch
    let sent = 0
    globalThis.fetch = (async () => {
      sent += 1
      return new Response("{}")
    }) as unknown as typeof fetch
    const controller = new AbortController()
    controller.abort(new Error("cancelled by the user"))
    try {
      // No credentials are stored: reading them would fail with another message.
      await expect(AltimateApi.apiRequest("GET", "/dbt/v1/x", undefined, controller.signal)).rejects.toThrow(
        "cancelled by the user",
      )
      expect(sent).toBe(0)
    } finally {
      globalThis.fetch = original
    }
  })
})
