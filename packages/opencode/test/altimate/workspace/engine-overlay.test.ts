// altimate_change - new file
//
// The workspace engine overlay, end to end through its seams: what the config
// loader gets, what a turn boundary does, what the session is told. No
// instance is booted, no process spawned, no MCP state touched.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import {
  FAILED_PROBE_TTL_MS,
  INSTALL_COMMAND,
  MAX_TRACKED_SESSIONS,
  MIN_ENGINE_VERSION,
  atTurnStart,
  beforeTurn,
  invalidateProbe,
  pinTurnTools,
  managedWorkspace,
  overlay,
  overlayForTests,
  pinnedWorkspace,
  resetForTests,
  settledOutcome,
  syncInternals,
  UNFULFILLED_META_KEY,
  trackedSessionsForTests,
  type Declared,
  type LocalMcpConfig,
  type McpEntry,
  type Toast,
} from "../../../src/altimate/workspace/engine-overlay"
import type { ScopedBinding } from "../../../src/altimate/workspace/engine-seams"
import type { AttachSnapshot } from "../../../src/altimate/workspace/attach-snapshot"
import { Telemetry } from "../../../src/altimate/telemetry"
import { log } from "../../../src/altimate/workspace/engine-seams"
import { DATAMATE_KEY } from "../../../src/altimate/datamate-transport"
import { AltimateApi } from "../../../src/altimate/api/client"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"

const DIR = "/tmp/analytics"
const ORIGINAL_FLAG = process.env.ALTIMATE_DISABLE_WORKSPACE

const bound = (id: number, name = "analytics", scope = "acme|https://api.acme.example"): ScopedBinding =>
  ({ datamateId: id, datamateName: name, repoRemote: null, projectPath: DIR, linkedAt: 0, scope }) as ScopedBinding

type Harness = {
  config: { mcp?: Record<string, unknown> }
  binding: ScopedBinding | null
  which: string | null
  version: string | null
  status: string
  statusError?: string
  onAdd?: () => void
  tools: Record<string, unknown>
  meta: Record<string, unknown> | null
  added: Array<LocalMcpConfig | McpEntry>
  removes: number
  gets: number
  invalidates: number
  probes: number
  toasts: Toast[]
  persisted: AttachSnapshot[]
  lines: string[]
  clock: number
  /** Whether MCP holds a client under the key — set when MCP "bootstraps" from
   * the first config load, then tracked through add/remove, as in the runtime. */
  live?: boolean
  fingerprint: string | null
}

function install(opts: {
  flag?: boolean
  serve?: boolean
  headless?: boolean
  binding?: ScopedBinding | null
  which?: string | null
  version?: string | null
  declared?: Declared | null
  status?: string
  statusError?: string
  onAdd?: () => void
  tools?: Record<string, unknown>
  /** The engine's tools/list `_meta`; `null` models an engine that sends none. */
  meta?: Record<string, unknown> | null
  mcp?: Record<string, unknown>
  noMcpKey?: boolean
  managed?: boolean
}): Harness {
  const h: Harness = {
    config: opts.noMcpKey ? {} : { mcp: opts.mcp ?? {} },
    binding: opts.binding === undefined ? bound(42) : opts.binding,
    which: opts.which === undefined ? "/usr/local/bin/datamate" : opts.which,
    version: opts.version === undefined ? "0.7.3" : opts.version,
    status: opts.status ?? "connected",
    statusError: opts.statusError,
    onAdd: opts.onAdd,
    tools: opts.tools ?? { datamate_dbt_build_model: {}, datamate_dbt_compile_model: {} },
    // No report by default: the default fixture serves 2 of 3 declared keys, which a
    // real engine would report, so an empty report here would be a state that cannot
    // occur. Tests about the report pass one explicitly. (bot review)
    meta: opts.meta === undefined ? null : opts.meta,
    added: [],
    removes: 0,
    gets: 0,
    invalidates: 0,
    probes: 0,
    toasts: [],
    persisted: [],
    lines: [],
    clock: 1_000_000,
    fingerprint: "bin-1",
  }
  if (opts.flag === false) process.env.ALTIMATE_DISABLE_WORKSPACE = "1"
  else delete process.env.ALTIMATE_DISABLE_WORKSPACE
  syncInternals.serve = () => opts.serve === true
  syncInternals.headless = () => opts.headless === true
  syncInternals.instanceDirectory = () => DIR
  syncInternals.resolveBinding = async () => h.binding
  syncInternals.which = () => h.which
  syncInternals.versionOf = async () => {
    h.probes += 1
    return h.version
  }
  syncInternals.declared = async () =>
    opts.declared === undefined
      ? { keys: ["dbt_build_model", "dbt_compile_model", "dbt_execute_sql"], extensionKeys: [] }
      : opts.declared
  syncInternals.persistSnapshot = (_dir, snap) => {
    h.persisted.push(snap)
  }
  syncInternals.notify = async (toast) => {
    h.toasts.push(toast)
  }
  syncInternals.printLine = (line) => {
    h.lines.push(line)
  }
  syncInternals.now = () => h.clock
  syncInternals.fingerprint = () => h.fingerprint
  // No TUI bus in this harness, so a refusal that would raise the install
  // offer falls back to the toast, which is what these tests observe.
  syncInternals.publishOffer = async () => false
  syncInternals.mcp = {
    status: async () =>
      h.live ? { datamate: { status: h.status, ...(h.statusError ? { error: h.statusError } : {}) } } : {},
    add: async (_name, cfg) => {
      h.live = true
      h.added.push(cfg)
      h.onAdd?.()
    },
    remove: async () => {
      h.live = false
      h.removes += 1
    },
    tools: async () => h.tools,
    listMeta: async () => h.meta ?? undefined,
    snapshot: async () => ({ tools: h.tools, meta: h.meta ?? undefined }),
  }
  // Models the real Config cache: `get` loads once and is then served from
  // cache until `invalidate`; a load rebuilds the config from its sources (so
  // nothing the overlay injected earlier survives a reload) and runs the overlay.
  const initialMcp = opts.mcp ? structuredClone(opts.mcp) : undefined
  let loaded = false
  syncInternals.config = {
    invalidate: async () => {
      h.invalidates += 1
      loaded = false
    },
    get: async () => {
      h.gets += 1
      if (loaded) return h.config
      h.config = opts.noMcpKey ? {} : { mcp: structuredClone(initialMcp ?? {}) }
      await overlay(DIR, h.config, { managed: opts.managed === true })
      // MCP bootstraps from the config as first loaded — after the overlay had
      // its say — and keeps whatever client that started until told otherwise.
      if (h.live === undefined) h.live = DATAMATE_KEY in (h.config.mcp ?? {})
      loaded = true
      return h.config
    },
  }
  return h
}

beforeEach(() => resetForTests())
afterEach(() => {
  resetForTests()
  for (const key of Object.keys(syncInternals)) delete (syncInternals as Record<string, unknown>)[key]
  if (ORIGINAL_FLAG === undefined) delete process.env.ALTIMATE_DISABLE_WORKSPACE
  else process.env.ALTIMATE_DISABLE_WORKSPACE = ORIGINAL_FLAG
})

const IDE_ENTRY = { type: "local", command: ["datamate", "start-stdio"] }
const HOSTED_ENTRY = { type: "remote", url: "https://mcpserver.example.invalid/sse" }

describe("overlay — what the config loader gets", () => {
  test("flag off leaves config.mcp untouched and nothing is managed", async () => {
    const h = install({ flag: false, mcp: { datamate: IDE_ENTRY, github: { type: "remote", url: "x" } } })
    await overlay(DIR, h.config)
    expect(h.config.mcp).toEqual({ datamate: IDE_ENTRY, github: { type: "remote", url: "x" } })
    expect(managedWorkspace()).toBeNull()
    expect(h.probes).toBe(0)
  })

  test("under serve the overlay is inert even when bound", async () => {
    const h = install({ serve: true, mcp: { datamate: IDE_ENTRY } })
    await overlay(DIR, h.config)
    expect(h.config.mcp).toEqual({ datamate: IDE_ENTRY })
    expect(managedWorkspace()).toBeNull()
  })

  test("an unbound directory leaves config.mcp untouched, including a hosted entry", async () => {
    const h = install({ binding: null, mcp: { datamate: HOSTED_ENTRY } })
    await overlay(DIR, h.config)
    expect(h.config.mcp).toEqual({ datamate: HOSTED_ENTRY })
    expect(managedWorkspace()).toBeNull()
    expect(h.probes).toBe(0)
  })

  test("an unbound directory with no mcp block gets none", async () => {
    const h = install({ binding: null, noMcpKey: true })
    await overlay(DIR, h.config)
    expect("mcp" in h.config).toBe(false)
  })

  test("a bound directory with a usable engine injects the pinned entry over an IDE entry", async () => {
    const h = install({ mcp: { datamate: IDE_ENTRY, github: { type: "remote", url: "x" } } })
    await overlay(DIR, h.config)
    const entry = h.config.mcp!.datamate as LocalMcpConfig
    expect(entry).toEqual({ type: "local", command: ["datamate", "start-stdio", "--datamate", "42"], enabled: true })
    expect(pinnedWorkspace(entry)).toBe("42")
    expect(h.config.mcp!.github).toEqual({ type: "remote", url: "x" })
    expect(managedWorkspace()).toEqual({ id: "42", name: "analytics" })
  })

  test("a bound directory with a usable engine replaces a hosted entry", async () => {
    const h = install({ mcp: { datamate: HOSTED_ENTRY } })
    await overlay(DIR, h.config)
    expect((h.config.mcp!.datamate as LocalMcpConfig).command).toContain("--datamate")
  })

  test("a bound directory with a usable engine creates the mcp block when there was none", async () => {
    const h = install({ noMcpKey: true })
    await overlay(DIR, h.config)
    expect(pinnedWorkspace(h.config.mcp!.datamate as LocalMcpConfig)).toBe("42")
  })

  test("a bound directory without an engine removes the key rather than falling back", async () => {
    const h = install({ which: null, mcp: { datamate: HOSTED_ENTRY, github: { type: "remote", url: "x" } } })
    await overlay(DIR, h.config)
    expect(h.config.mcp).toEqual({ github: { type: "remote", url: "x" } })
    expect(overlayForTests()?.refusal).toEqual({ kind: "engine-missing" })
    expect(managedWorkspace()).toEqual({ id: "42", name: "analytics" })
  })

  test("an engine below the floor is refused with its version; one that prints nothing is refused as broken", async () => {
    const old = install({ version: "0.6.3", mcp: { datamate: IDE_ENTRY } })
    await overlay(DIR, old.config)
    expect(old.config.mcp).toEqual({})
    expect(overlayForTests()?.refusal).toEqual({ kind: "engine-too-old", found: "0.6.3" })

    resetForTests()
    const broken = install({ version: null })
    await overlay(DIR, broken.config)
    expect(overlayForTests()?.refusal).toEqual({ kind: "engine-too-old", found: null })
  })

  test("a pre-release of the floor version does not clear it", async () => {
    const h = install({ version: `${MIN_ENGINE_VERSION}-beta.1` })
    await overlay(DIR, h.config)
    expect(overlayForTests()?.entry).toBeNull()
  })

  test("a usable engine is probed once per process; a failed probe is asked again only after the TTL", async () => {
    const h = install({})
    await overlay(DIR, h.config)
    await overlay(DIR, h.config)
    expect(h.probes).toBe(1)

    resetForTests()
    const old = install({ version: "0.6.3" })
    await overlay(DIR, old.config)
    await overlay(DIR, old.config)
    expect(old.probes).toBe(1)
    old.clock += FAILED_PROBE_TTL_MS
    await overlay(DIR, old.config)
    expect(old.probes).toBe(2)
  })

  test("a binding read that throws leaves the config as loaded", async () => {
    const h = install({ mcp: { datamate: IDE_ENTRY } })
    syncInternals.resolveBinding = async () => {
      throw new Error("cache unreadable")
    }
    await overlay(DIR, h.config)
    expect(h.config.mcp).toEqual({ datamate: IDE_ENTRY })
    expect(managedWorkspace()).toBeNull()
  })
})

describe("beforeTurn — what a turn boundary does", () => {
  test("flag off settles disabled and touches nothing", async () => {
    const h = install({ flag: false })
    await beforeTurn("s1")
    expect(settledOutcome("s1")).toEqual({ kind: "disabled" })
    expect(h.gets).toBe(0)
    expect(h.added).toEqual([])
  })

  test("settledOutcome is undefined before the first turn boundary", async () => {
    install({})
    expect(settledOutcome("never")).toBeUndefined()
  })

  test("unbound settles unbound without touching MCP", async () => {
    const h = install({ binding: null })
    await beforeTurn("s1")
    expect(settledOutcome("s1")).toEqual({ kind: "unbound" })
    expect(h.added).toEqual([])
    expect(h.removes).toBe(0)
    expect(h.toasts).toEqual([])
  })

  test("a binding read that fails at the turn boundary keeps the running engine and the key", async () => {
    const h = install({})
    await beforeTurn("s1")
    expect(settledOutcome("s1")?.kind).toBe("attached")
    syncInternals.resolveBinding = async () => {
      throw new Error("EBUSY")
    }
    await beforeTurn("s1")
    // Not an unlink: nothing is released, the key stays owned, and the
    // session hears why it is no longer attested.
    expect(settledOutcome("s1")).toEqual({ kind: "connect-failed", error: "the workspace link could not be read" })
    expect(h.removes).toBe(0)
    expect(managedWorkspace()).toEqual({ id: "42", name: "analytics" })
    expect(h.toasts.map((t) => t.title)).toContain('Workspace "analytics": link could not be read')
    // The next readable boundary attests again without restarting the engine
    // MCP bootstrapped from the first config load.
    syncInternals.resolveBinding = async () => h.binding
    await beforeTurn("s1")
    expect(settledOutcome("s1")?.kind).toBe("attached")
    expect(h.added).toEqual([])
    expect(h.removes).toBe(0)
  })

  test("a binding read that fails before anything was attached drops a foreign entry rather than serving it", async () => {
    const h = install({ mcp: { datamate: IDE_ENTRY } })
    syncInternals.resolveBinding = async () => {
      throw new Error("EBUSY")
    }
    // Instance start: the config loads with the overlay unable to derive, so
    // MCP bootstraps the IDE entry the config carries.
    await syncInternals.config!.get()
    expect(h.config.mcp).toEqual({ datamate: IDE_ENTRY })
    await beforeTurn("s1")
    expect(settledOutcome("s1")?.kind).toBe("connect-failed")
    expect(h.removes).toBe(1)
    expect(h.added).toEqual([])
    expect(managedWorkspace()).toBeNull()
    expect(h.toasts.map((t) => t.title)).toEqual(["Workspace link could not be read"])
  })

  test("a binding read that fails at instance start attaches at the first readable boundary", async () => {
    const h = install({})
    let calls = 0
    syncInternals.resolveBinding = async () => {
      calls += 1
      if (calls === 1) throw new Error("EBUSY")
      return h.binding
    }
    await syncInternals.config!.get()
    expect(overlayForTests()).toBeNull()
    // Not a probe failure: no TTL stands between a readable boundary and the attach.
    await beforeTurn("s1")
    expect(settledOutcome("s1")?.kind).toBe("attached")
    expect(h.added).toHaveLength(1)
    expect(h.probes).toBe(1)
  })

  test("a foreign entry dropped over an unreadable link is handed back once the directory reads as unbound", async () => {
    const h = install({ binding: null, mcp: { datamate: HOSTED_ENTRY } })
    let unreadable = true
    syncInternals.resolveBinding = async () => {
      if (unreadable) throw new Error("EBUSY")
      return null
    }
    await syncInternals.config!.get()
    await beforeTurn("s1")
    expect(h.removes).toBe(1)
    expect(settledOutcome("s1")?.kind).toBe("connect-failed")
    unreadable = false
    await beforeTurn("s1")
    expect(settledOutcome("s1")).toEqual({ kind: "unbound" })
    expect(h.added).toEqual([HOSTED_ENTRY])
  })

  test("the key stays owned through the unlink teardown", async () => {
    const h = install({})
    await beforeTurn("s1")
    expect(managedWorkspace()).toEqual({ id: "42", name: "analytics" })
    h.binding = null
    const seen: Array<{ id: string; name: string } | null> = []
    const remove = syncInternals.mcp!.remove
    syncInternals.mcp!.remove = async (name) => {
      seen.push(managedWorkspace())
      return remove(name)
    }
    await beforeTurn("s1")
    expect(settledOutcome("s1")).toEqual({ kind: "unbound" })
    // A writer asking while the engine is being released is still refused;
    // the key is free only once the release is done.
    expect(seen).toEqual([{ id: "42", name: "analytics" }])
    expect(managedWorkspace()).toBeNull()
  })

  test("a connected engine settles attached with the inventory and announces it once", async () => {
    const report = [{ key: "dbt_execute_sql", integrationId: "dbt", reason: "invalid-connection" }]
    const h = install({ meta: { [UNFULFILLED_META_KEY]: report } })
    await beforeTurn("s1")
    expect(settledOutcome("s1")).toEqual({
      kind: "attached",
      available: 2,
      declared: 3,
      missing: ["dbt_execute_sql"],
      unfulfilled: report,
    })
    expect(h.toasts).toHaveLength(1)
    expect(h.toasts[0].message).toBe("2 of 3 integration tools available · 1 needs attention. Details: /integrations")
    expect(h.toasts[0].variant).toBe("warning")
    // Persisted for the TUI process, which cannot see this one's memory.
    expect(h.persisted).toHaveLength(1)
    const snap = h.persisted[0]!
    // Keyed on the credential scope too: the same id under another tenant is another workspace.
    expect(snap.workspace.id).toBe(String(h.binding!.datamateId))
    expect(snap.workspace.name).toBe(h.binding!.datamateName)
    expect(snap.workspace.key).toBe(`${h.binding!.scope}|${h.binding!.datamateId}`)
    expect([...snap.present].sort()).toEqual(["dbt_build_model", "dbt_compile_model"])
    expect(snap.unfulfilled).toEqual(report)
    expect(snap.declared?.keys).toEqual(["dbt_build_model", "dbt_compile_model", "dbt_execute_sql"])
    // The engine was started by MCP bootstrap from the injected entry, not by the hook.
    expect(h.added).toEqual([])
    await beforeTurn("s1")
    expect(h.toasts).toHaveLength(1)
    expect(settledOutcome("s1")?.kind).toBe("attached")
  })

  test("the inventory counts declared tools that are present, not every tool the engine serves", async () => {
    const h = install({
      tools: { datamate_dbt_build_model: {}, datamate_dbt_compile_model: {}, datamate_altimate_knowledge_search: {} },
      declared: { keys: ["dbt_build_model", "dbt_compile_model"], extensionKeys: [] },
      meta: { [UNFULFILLED_META_KEY]: [] },
    })
    await beforeTurn("s1")
    expect(settledOutcome("s1")).toEqual({ kind: "attached", available: 3, declared: 2, missing: [], unfulfilled: [] })
    expect(h.toasts[0].message).toBe("2 of 2 integration tools available. Details: /integrations")
  })

  test("attached without an allowlist reports only what is available", async () => {
    const h = install({ declared: null, meta: { [UNFULFILLED_META_KEY]: [] } })
    await beforeTurn("s1")
    expect(settledOutcome("s1")).toEqual({ kind: "attached", available: 2, missing: [], unfulfilled: [] })
    expect(h.toasts[0].message).toBe("2 integration tools available. Details: /integrations")
  })

  test("extension tools a live bridge serves are announced; absent ones are expected, not missing", async () => {
    const h = install({
      tools: { datamate_dbt_build_model: {}, datamate_dbt_compile_model: {}, datamate_get_projects: {} },
      declared: { keys: ["dbt_build_model", "dbt_compile_model"], extensionKeys: ["get_projects", "run_model"] },
      meta: { [UNFULFILLED_META_KEY]: [] },
    })
    await beforeTurn("s1")
    // `run_model` is declared extension-type but no bridge serves it: that is
    // the normal no-IDE case, so the outcome stays clean and unwarned.
    expect(settledOutcome("s1")).toEqual({ kind: "attached", available: 3, declared: 2, missing: [], unfulfilled: [] })
    expect(h.toasts[0].message).toBe("2 of 2 integration tools available · 1 more via VS Code. Details: /integrations")
    expect(h.toasts[0].variant).toBe("info")
  })

  test("gaps come from the engine's report, with reasons — not from a client-side diff", async () => {
    // The report names a key the allowlist lookup never saw (`gh_list_prs`):
    // it is still a gap, because the engine says so.
    const report = [
      { key: "dbt_execute_sql", integrationId: "dbt", reason: "invalid-connection" },
      { key: "gh_list_prs", integrationId: "github-mcp", reason: "spawn-failed", detail: "spawn docker ENOENT" },
      { key: "gh_create_pr", integrationId: "github-mcp", reason: "spawn-failed", detail: "spawn docker ENOENT" },
    ]
    const h = install({ meta: { [UNFULFILLED_META_KEY]: report } })
    await beforeTurn("s1")
    expect(settledOutcome("s1")).toMatchObject({ missing: ["dbt_execute_sql", "gh_list_prs", "gh_create_pr"] })
    expect(h.toasts[0].message).toBe("2 of 3 integration tools available · 3 need attention. Details: /integrations")
    expect(h.toasts[0].variant).toBe("warning")
  })

  test("the headline counts in the catalog's key space, and never a key the report names", async () => {
    // `foo.bar` and `foo_bar` both sanitise to the served `datamate_foo_bar`;
    // the report says which of them the tool stands for. Counting both would
    // print "2 of 2" over a gap line naming `foo.bar`. (multi-model review; codex)
    const report = [{ key: "foo.bar", integrationId: "i", reason: "unknown-key" }]
    const h = install({
      declared: { keys: ["foo.bar", "foo_bar"], extensionKeys: [] },
      tools: { datamate_foo_bar: {} },
      meta: { [UNFULFILLED_META_KEY]: report },
    })
    await beforeTurn("s1")
    // This branch's toast is one line; the reason for `foo.bar` lives under /workspace → Status.
    expect(h.toasts[0].message).toBe("1 of 2 integration tools available · 1 needs attention. Details: /integrations")
  })

  test("two declarations that sanitise to one catalog entry count once, even with nothing reported", async () => {
    // The engine listed both `foo.bar` and `foo_bar`, so it reports neither; the
    // MCP catalog keeps one `datamate_foo_bar`, so one tool is callable. (codex)
    const h = install({
      declared: { keys: ["foo.bar", "foo_bar"], extensionKeys: [] },
      tools: { datamate_foo_bar: {} },
      meta: { [UNFULFILLED_META_KEY]: [] },
    })
    await beforeTurn("s1")
    expect(h.toasts[0].message).toBe("1 of 2 integration tools available. Details: /integrations")
    // Fewer callable than declared is a shortfall the user should notice even
    // though the engine reported nothing. (multi-model review)
    expect(h.toasts[0].variant).toBe("warning")
  })

  test("a collision across the ordinary and extension groups is one entry, counted once", async () => {
    // `foo.bar` declared as an ordinary key and `foo_bar` as an extension key
    // are one `datamate_foo_bar`; it counts with the ordinary keys and not
    // again as an extension tool. (codex)
    const h = install({
      declared: { keys: ["foo.bar"], extensionKeys: ["foo_bar"] },
      tools: { datamate_foo_bar: {} },
      meta: { [UNFULFILLED_META_KEY]: [] },
    })
    await beforeTurn("s1")
    expect(h.toasts[0].message).toBe("1 of 1 integration tools available. Details: /integrations")
  })

  test("no-bridge entries in the report are expected, never missing", async () => {
    const report = [
      { key: "get_projects", integrationId: "vscode-power-user", reason: "no-bridge" },
      { key: "run_model", integrationId: "vscode-power-user", reason: "no-bridge" },
    ]
    // Only the served keys are declared, so nothing but the no-bridge entries
    // could make this warn.
    const h = install({
      declared: { keys: ["dbt_build_model", "dbt_compile_model"], extensionKeys: ["get_projects", "run_model"] },
      meta: { [UNFULFILLED_META_KEY]: report },
    })
    await beforeTurn("s1")
    expect(settledOutcome("s1")).toEqual({
      kind: "attached",
      available: 2,
      declared: 2,
      missing: [],
      unfulfilled: report,
    })
    expect(h.toasts[0].message).toBe("2 of 2 integration tools available. Details: /integrations")
    expect(h.toasts[0].variant).toBe("info")
  })

  test("an engine that sends no report is not read as having no gaps", async () => {
    const h = install({ meta: null })
    await beforeTurn("s1")
    // Two of three declared keys are present; without the engine's report
    // the third is neither claimed missing nor claimed served.
    expect(settledOutcome("s1")).toEqual({ kind: "attached", available: 2, declared: 3 })
    expect(h.toasts[0].message).toBe("2 of 3 integration tools available. Details: /integrations")
    expect(h.toasts[0].variant).toBe("info")
  })

  test("the report names gaps even when the allowlist lookup failed", async () => {
    const report = [{ key: "jira_search_issues", integrationId: "jira", reason: "invalid-connection" }]
    const h = install({ declared: null, meta: { [UNFULFILLED_META_KEY]: report } })
    await beforeTurn("s1")
    expect(settledOutcome("s1")).toEqual({
      kind: "attached",
      available: 2,
      missing: ["jira_search_issues"],
      unfulfilled: report,
    })
    expect(h.toasts[0].message).toBe("2 integration tools available · 1 needs attention. Details: /integrations")
    expect(h.toasts[0].variant).toBe("warning")
  })

  test("a gap whose reason changed is announced again", async () => {
    const h = install({
      meta: { [UNFULFILLED_META_KEY]: [{ key: "gh_list_prs", integrationId: "github-mcp", reason: "spawn-failed" }] },
    })
    await beforeTurn("s1")
    await beforeTurn("s1")
    expect(h.toasts).toHaveLength(1)
    h.meta = {
      [UNFULFILLED_META_KEY]: [{ key: "gh_list_prs", integrationId: "github-mcp", reason: "invalid-connection" }],
    }
    await beforeTurn("s1")
    expect(h.toasts).toHaveLength(2)
    // The toast carries numbers only; the changed reason is in the snapshot the
    // status view reads.
    expect(h.toasts[1].message).toBe("2 of 3 integration tools available · 1 needs attention. Details: /integrations")
    expect(h.persisted.at(-1)?.unfulfilled?.map((u) => u.reason)).toEqual(["invalid-connection"])
  })

  test("a report that turns malformed is logged once per transition and announced once per verdict", async () => {
    // A malformed report can share its gaps with an earlier empty one, so the warning
    // cannot sit behind the announcement dedupe. (codex) An absent report and an
    // empty one are different verdicts, so the change is announced, once. (bot review)
    const warn = spyOn(log, "warn")
    try {
      const h = install({ meta: { [UNFULFILLED_META_KEY]: [] } })
      const malformedWarnings = () =>
        warn.mock.calls.filter(([message]) => String(message).includes("report was malformed")).length
      await beforeTurn("s1")
      expect(malformedWarnings()).toBe(0)
      expect(h.toasts).toHaveLength(1)
      h.meta = { [UNFULFILLED_META_KEY]: "not a report" }
      await beforeTurn("s1")
      await beforeTurn("s1")
      expect(malformedWarnings()).toBe(1)
      expect(h.toasts).toHaveLength(2)
      h.meta = { [UNFULFILLED_META_KEY]: [] }
      await beforeTurn("s1")
      h.meta = { [UNFULFILLED_META_KEY]: "still not a report" }
      await beforeTurn("s1")
      expect(malformedWarnings()).toBe(2)
      expect(h.toasts).toHaveLength(4)
    } finally {
      warn.mockRestore()
    }
  })

  test("an empty report after no report is a new verdict, announced with its own severity", async () => {
    // Two declarations that sanitise to one tool: with no report nothing is claimed
    // (info); an empty report makes the shortfall a warning. (bot review)
    const h = install({
      declared: { keys: ["foo.bar", "foo_bar"], extensionKeys: [] },
      tools: { datamate_foo_bar: {} },
      meta: null,
    })
    await beforeTurn("s1")
    expect(h.toasts).toHaveLength(1)
    expect(h.toasts[0].variant).toBe("info")
    h.meta = { [UNFULFILLED_META_KEY]: [] }
    await beforeTurn("s1")
    expect(h.toasts).toHaveLength(2)
    expect(h.toasts[1].variant).toBe("warning")
  })

  test("a change in which declared tools are served is announced even at an equal total", async () => {
    // `available` stays 2 while the declared share goes from 1 to 2. (bot review)
    const h = install({
      declared: { keys: ["dbt_build_model", "dbt_compile_model"], extensionKeys: [] },
      tools: { datamate_dbt_build_model: {}, datamate_altimate_knowledge_search: {} },
      meta: null,
    })
    await beforeTurn("s1")
    expect(h.toasts[0].message).toBe("1 of 2 integration tools available. Details: /integrations")
    h.tools = { datamate_dbt_build_model: {}, datamate_dbt_compile_model: {} }
    await beforeTurn("s1")
    expect(h.toasts).toHaveLength(2)
    expect(h.toasts[1].message).toBe("2 of 2 integration tools available. Details: /integrations")
  })

  test("a swap of which declared tool is served is announced even at an equal count", async () => {
    // Same total, same declared share, a different callable tool. (codex)
    const h = install({
      declared: { keys: ["dbt_build_model", "dbt_compile_model"], extensionKeys: [] },
      tools: { datamate_dbt_build_model: {}, datamate_altimate_knowledge_search: {} },
      meta: { [UNFULFILLED_META_KEY]: [] },
    })
    await beforeTurn("s1")
    await beforeTurn("s1")
    expect(h.toasts).toHaveLength(1)
    h.tools = { datamate_dbt_compile_model: {}, datamate_altimate_knowledge_search: {} }
    await beforeTurn("s1")
    expect(h.toasts).toHaveLength(2)
    expect(h.toasts.map((t) => t.message)).toEqual([
      "1 of 2 integration tools available. Details: /integrations",
      "1 of 2 integration tools available. Details: /integrations",
    ])
  })

  test("a gap whose error text changed under the same reason is announced again", async () => {
    // The remediation is the detail; a stale one sends the user after the
    // wrong fix. (multi-model review)
    const gap = (detail: string) => ({
      [UNFULFILLED_META_KEY]: [{ key: "gh_list_prs", integrationId: "github-mcp", reason: "spawn-failed", detail }],
    })
    const h = install({ meta: gap("spawn docker ENOENT") })
    await beforeTurn("s1")
    await beforeTurn("s1")
    expect(h.toasts).toHaveLength(1)
    h.meta = gap("spawn failed (EACCES)")
    await beforeTurn("s1")
    expect(h.toasts).toHaveLength(2)
    // The toast carries numbers only; the new error text is in the snapshot
    // the status view reads.
    expect(h.toasts[1].message).toBe("2 of 3 integration tools available · 1 needs attention. Details: /integrations")
    expect(h.persisted.at(-1)?.unfulfilled?.map((u) => u.detail)).toEqual(["spawn failed (EACCES)"])
  })

  test("the outcome carries the declared extension groups, and only when the allowlist names any", async () => {
    // The awareness section names extension tools under their integration; the
    // groups ride the attach outcome so precedence never makes a second lookup.
    const extensions = [{ id: "power-user-for-dbt", name: "Power User for dbt", keys: ["get_projects", "run_model"] }]
    install({
      tools: { datamate_dbt_build_model: {}, datamate_dbt_compile_model: {}, datamate_get_projects: {} },
      // An empty report, so `missing` is the engine's answer and not a client-side diff.
      meta: { [UNFULFILLED_META_KEY]: [] },
      declared: { keys: ["dbt_build_model", "dbt_compile_model"], extensionKeys: ["get_projects", "run_model"], extensions },
    })
    await beforeTurn("s1")
    expect(settledOutcome("s1")).toEqual({
      kind: "attached",
      available: 3,
      declared: 2,
      missing: [],
      unfulfilled: [],
      extensions,
    })
  })

  test("the inventory is announced per session, not per process", async () => {
    const h = install({})
    await beforeTurn("s1")
    await beforeTurn("s2")
    expect(h.toasts).toHaveLength(2)
  })

  test("a missing engine settles engine-missing with the declared count and announces the install command once", async () => {
    const h = install({ which: null })
    await beforeTurn("s1")
    expect(settledOutcome("s1")).toEqual({ kind: "engine-missing", declared: 3 })
    expect(h.toasts).toHaveLength(1)
    expect(h.toasts[0].message).toContain("declares 3 integration tools")
    expect(h.toasts[0].message).toContain(INSTALL_COMMAND)
    expect(h.added).toEqual([])
    await beforeTurn("s1")
    expect(h.toasts).toHaveLength(1)
  })

  test("a missing engine with no reachable allowlist still names the install command", async () => {
    const h = install({ which: null, declared: null })
    await beforeTurn("s1")
    expect(settledOutcome("s1")).toEqual({ kind: "engine-missing" })
    expect(h.toasts[0].message).toContain(INSTALL_COMMAND)
  })

  test("an engine below the floor settles engine-too-old and says which version was found", async () => {
    const h = install({ version: "0.6.3" })
    await beforeTurn("s1")
    expect(settledOutcome("s1")).toEqual({ kind: "engine-too-old", found: "0.6.3" })
    expect(h.toasts[0].message).toContain("Found datamate 0.6.3")
  })

  test("headless run prints exactly one stderr line for a refusal and no toast", async () => {
    const h = install({ which: null, headless: true })
    await beforeTurn("s1")
    await beforeTurn("s1")
    expect(h.lines).toHaveLength(1)
    expect(h.lines[0]).toContain(INSTALL_COMMAND)
    expect(h.toasts).toEqual([])
  })

  test("headless run stays silent on the happy path", async () => {
    const h = install({ headless: true })
    await beforeTurn("s1")
    expect(h.lines).toEqual([])
    expect(h.toasts).toEqual([])
    expect(settledOutcome("s1")?.kind).toBe("attached")
  })

  test("a failed handshake is retried once per session, then settles connect-failed and is announced once", async () => {
    const h = install({ status: "failed", statusError: "Connection closed" })
    await beforeTurn("s1")
    expect(h.added).toHaveLength(1)
    expect(settledOutcome("s1")).toEqual({ kind: "connect-failed", error: "Connection closed" })
    expect(h.toasts).toHaveLength(1)
    expect(h.toasts[0].message).toContain("Connection closed")
    expect(h.toasts[0].message).toContain("Start a new session")
    await beforeTurn("s1")
    expect(h.added).toHaveLength(1)
    // The toast says a new session will try again, so a new session does.
    await beforeTurn("s2")
    expect(h.added).toHaveLength(2)
    expect(h.toasts).toHaveLength(2)
    await beforeTurn("s2")
    expect(h.added).toHaveLength(2)
  })

  test("overlay state is kept per directory, so one process can host two bound projects", async () => {
    const DIR_B = "/tmp/growth"
    const h = install({})
    const bindings: Record<string, ScopedBinding> = { [DIR]: bound(42), [DIR_B]: bound(7, "growth") }
    syncInternals.resolveBinding = async (directory) => bindings[directory] ?? null
    const configA: { mcp?: Record<string, unknown> } = { mcp: {} }
    const configB: { mcp?: Record<string, unknown> } = { mcp: {} }
    await overlay(DIR, configA)
    await overlay(DIR_B, configB)
    expect(pinnedWorkspace(configA.mcp!.datamate as LocalMcpConfig)).toBe("42")
    expect(pinnedWorkspace(configB.mcp!.datamate as LocalMcpConfig)).toBe("7")
    expect(overlayForTests(DIR)?.workspace.id).toBe("42")
    expect(overlayForTests(DIR_B)?.workspace.id).toBe("7")
    // The writers ask for the current instance's directory.
    syncInternals.instanceDirectory = () => DIR_B
    expect(managedWorkspace()).toEqual({ id: "7", name: "growth" })
    syncInternals.instanceDirectory = () => DIR
    expect(managedWorkspace()).toEqual({ id: "42", name: "analytics" })
    // An Effect-side caller passes the instance directory explicitly.
    expect(managedWorkspace(DIR_B)).toEqual({ id: "7", name: "growth" })
    expect(managedWorkspace("/tmp/elsewhere")).toBeNull()
    // A's turn boundary sees A's overlay: nothing to reapply, no engine started for B.
    await beforeTurn("s1")
    expect(h.added).toEqual([])
    expect(settledOutcome("s1")?.kind).toBe("attached")
  })

  test("a retry that succeeds settles attached", async () => {
    const h = install({ status: "failed" })
    h.onAdd = () => {
      h.status = "connected"
    }
    await beforeTurn("s1")
    expect(h.added).toHaveLength(1)
    expect(settledOutcome("s1")?.kind).toBe("attached")
  })

  test("a re-link reloads the overlay and replaces the engine for the new workspace", async () => {
    const h = install({})
    await beforeTurn("s1")
    expect(managedWorkspace()?.id).toBe("42")
    h.binding = bound(7, "growth")
    await beforeTurn("s1")
    expect(h.invalidates).toBe(1)
    expect(h.added).toHaveLength(1)
    expect(pinnedWorkspace(h.added[0] as LocalMcpConfig)).toBe("7")
    expect(pinnedWorkspace(h.config.mcp!.datamate as LocalMcpConfig)).toBe("7")
    expect(managedWorkspace()).toEqual({ id: "7", name: "growth" })
    expect(settledOutcome("s1")?.kind).toBe("attached")
    expect(h.toasts.at(-1)?.title).toContain("growth")
  })

  test("an unlink mid-session removes the engine and settles unbound", async () => {
    const h = install({})
    await beforeTurn("s1")
    h.binding = null
    await beforeTurn("s1")
    expect(h.removes).toBe(1)
    expect(h.added).toEqual([])
    expect(h.config.mcp!.datamate).toBeUndefined()
    expect(managedWorkspace()).toBeNull()
    expect(settledOutcome("s1")).toEqual({ kind: "unbound" })
  })

  test("a client that predates a mid-session link is removed when the overlay refuses", async () => {
    // Unbound at boot with an IDE entry, so MCP bootstrapped that client. The
    // directory is then linked with no engine on PATH: the overlay refuses, and
    // the pre-link client must not go on serving the workspace under the key.
    const h = install({ binding: null, mcp: { datamate: IDE_ENTRY }, which: null })
    await beforeTurn("s1")
    expect(settledOutcome("s1")).toEqual({ kind: "unbound" })
    expect(h.removes).toBe(0)
    h.binding = bound(42)
    await beforeTurn("s1")
    expect(settledOutcome("s1")?.kind).toBe("engine-missing")
    expect(h.removes).toBe(1)
    expect(h.config.mcp!.datamate).toBeUndefined()
    await beforeTurn("s1")
    expect(h.removes).toBe(1)
  })

  test("an overlay that threw is retried at the probe TTL, not on every turn", async () => {
    // Each retry invalidates the whole config cache; a persistent fault must
    // not turn every turn boundary into a full config reload.
    const h = install({})
    syncInternals.which = () => {
      throw new Error("PATH unreadable")
    }
    await beforeTurn("s1")
    await beforeTurn("s1")
    await beforeTurn("s1")
    expect(h.invalidates).toBe(0)
    h.clock += FAILED_PROBE_TTL_MS
    await beforeTurn("s1")
    expect(h.invalidates).toBe(1)
    await beforeTurn("s1")
    expect(h.invalidates).toBe(1)
  })

  test("a datamate key set by managed preferences is left alone and is not managed here", async () => {
    const h = install({ mcp: { datamate: IDE_ENTRY }, managed: true })
    await beforeTurn("s1")
    await beforeTurn("s1")
    expect(h.config.mcp).toEqual({ datamate: IDE_ENTRY })
    expect(managedWorkspace()).toBeNull()
    expect(h.probes).toBe(0)
    // The feature is off here: no per-turn reload, no toast, nothing removed.
    expect(h.invalidates).toBe(0)
    expect(h.removes).toBe(0)
    expect(h.toasts).toEqual([])
    expect(settledOutcome("s1")).toEqual({ kind: "disabled" })
  })

  test("a transient overlay failure after attach keeps the running engine", async () => {
    const h = install({})
    // MCP bootstrapped the engine from the config as loaded; the hook adds nothing.
    await beforeTurn("s1")
    expect(h.added).toHaveLength(0)
    expect(settledOutcome("s1")?.kind).toBe("attached")
    // Something else invalidates config, and the overlay's probe now throws.
    // The usable-engine memo would mask the throw; forget it so the fault fires.
    syncInternals.which = () => {
      throw new Error("PATH unreadable")
    }
    invalidateProbe()
    await syncInternals.config!.invalidate()
    await beforeTurn("s1")
    expect(h.removes).toBe(0)
    expect(h.added).toHaveLength(0)
    expect(settledOutcome("s1")?.kind).toBe("attached")
    // The fault was real: the overlay is gone until its retry, the engine is not
    // — and the key stays owned while that engine is still the one in use.
    expect(overlayForTests()).toBeNull()
    expect(managedWorkspace()).toEqual({ id: "42", name: "analytics" })
    // The fault clears and the TTL passes: still the same engine, not a second one.
    h.which = "/usr/local/bin/datamate"
    syncInternals.which = () => h.which
    h.clock += FAILED_PROBE_TTL_MS
    await beforeTurn("s1")
    expect(h.added).toHaveLength(0)
    expect(h.removes).toBe(0)
    expect(settledOutcome("s1")?.kind).toBe("attached")
  })

  test("the same workspace id under another account is another workspace: engine and inventory replaced", async () => {
    // Ids are tenant-local. After an account switch the directory may be bound
    // to "workspace 42" of the new tenant; the engine started under the old
    // credentials and the old allowlist must not be kept.
    const h = install({})
    let lookups = 0
    const inner = syncInternals.declared!
    syncInternals.declared = async (id) => {
      lookups += 1
      return inner(id)
    }
    await beforeTurn("s1")
    expect(settledOutcome("s1")?.kind).toBe("attached")
    expect(h.added).toHaveLength(0)
    expect(lookups).toBe(1)
    const toastsBefore = h.toasts.length
    h.binding = bound(42, "analytics", "globex|https://api.globex.example")
    await beforeTurn("s1")
    expect(settledOutcome("s1")?.kind).toBe("attached")
    expect(h.added).toHaveLength(1)
    expect(lookups).toBe(2)
    // A new workspace's attachment is announced even with identical counts.
    expect(h.toasts.length).toBe(toastsBefore + 1)
    // Same account, same workspace: nothing is replaced.
    await beforeTurn("s1")
    expect(h.added).toHaveLength(1)
    expect(lookups).toBe(2)
  })

  test("a relink whose overlay then fails releases the old workspace's engine and says so", async () => {
    // Workspace A's engine may not go on serving a directory now bound to B —
    // and neither may the IDE entry the reloaded config still carries.
    const h = install({ mcp: { datamate: IDE_ENTRY } })
    await beforeTurn("s1")
    expect(settledOutcome("s1")?.kind).toBe("attached")
    h.binding = bound(43, "ops")
    syncInternals.which = () => {
      throw new Error("PATH unreadable")
    }
    invalidateProbe()
    await beforeTurn("s1")
    expect(h.removes).toBe(1)
    expect(h.added).toHaveLength(0)
    expect(settledOutcome("s1")?.kind).toBe("connect-failed")
    // The attach toast, then the failure's — naming the workspace now bound.
    expect(h.toasts).toHaveLength(2)
    expect(h.toasts[1].title).toContain("ops")
    expect(h.toasts[1].title).toContain("unavailable")
  })

  test("an unlink hands the key back to the entry the reloaded config restores", async () => {
    // The overlay had shadowed the user's own hosted entry; once unbound, config
    // reloads with that entry and MCP must be told to start it, because MCP only
    // enumerates live clients.
    const h = install({ mcp: { datamate: HOSTED_ENTRY } })
    await beforeTurn("s1")
    expect(pinnedWorkspace(h.config.mcp!.datamate as LocalMcpConfig)).toBe("42")
    h.binding = null
    await beforeTurn("s1")
    expect(h.removes).toBe(1)
    expect(h.added).toEqual([HOSTED_ENTRY])
    expect(h.config.mcp!.datamate).toEqual(HOSTED_ENTRY)
    expect(settledOutcome("s1")).toEqual({ kind: "unbound" })
  })

  test("an unlink after a refused overlay still hands the key back to the restored entry", async () => {
    // The overlay had removed the user's hosted entry (no engine, no fallback);
    // once unbound there is nothing to remove but the restored entry must start.
    const h = install({ which: null, mcp: { datamate: HOSTED_ENTRY } })
    await beforeTurn("s1")
    expect(settledOutcome("s1")?.kind).toBe("engine-missing")
    expect(h.config.mcp!.datamate).toBeUndefined()
    h.binding = null
    await beforeTurn("s1")
    expect(h.removes).toBe(0)
    expect(h.added).toEqual([HOSTED_ENTRY])
    expect(h.config.mcp!.datamate).toEqual(HOSTED_ENTRY)
    expect(settledOutcome("s1")).toEqual({ kind: "unbound" })
  })

  test("an unlink does not start an entry the user had disabled", async () => {
    const h = install({ mcp: { datamate: { ...HOSTED_ENTRY, enabled: false } } })
    await beforeTurn("s1")
    h.binding = null
    await beforeTurn("s1")
    expect(h.removes).toBe(1)
    expect(h.added).toEqual([])
  })

  test("an engine installed after a refusal is picked up at the next turn boundary", async () => {
    // The install dialog runs in another module realm and cannot reach the
    // probe memo, so a missing engine is looked for on PATH every turn.
    const h = install({ which: null })
    await beforeTurn("s1")
    expect(settledOutcome("s1")?.kind).toBe("engine-missing")
    h.which = "/usr/local/bin/datamate"
    await beforeTurn("s1")
    expect(h.added).toHaveLength(1)
    expect(pinnedWorkspace(h.added[0] as LocalMcpConfig)).toBe("42")
    expect(settledOutcome("s1")?.kind).toBe("attached")
  })

  test("a too-old engine is re-probed only after the TTL, or when the probe is invalidated", async () => {
    const h = install({ version: "0.6.3" })
    await beforeTurn("s1")
    expect(h.probes).toBe(1)
    h.version = MIN_ENGINE_VERSION
    await beforeTurn("s1")
    expect(h.probes).toBe(1)
    expect(settledOutcome("s1")?.kind).toBe("engine-too-old")
    invalidateProbe()
    await beforeTurn("s1")
    expect(h.probes).toBe(2)
    expect(settledOutcome("s1")?.kind).toBe("attached")
  })

  test("a too-old engine updated in place is re-probed on the next turn, inside the TTL", async () => {
    // The offer's install writes the new engine over the old one at the same
    // PATH entry, from another module realm that cannot invalidate this memo.
    // The file's fingerprint changing is what ends the memo, not the clock.
    const h = install({ version: "0.6.3" })
    await beforeTurn("s1")
    expect(h.probes).toBe(1)
    expect(settledOutcome("s1")?.kind).toBe("engine-too-old")
    h.version = MIN_ENGINE_VERSION
    h.fingerprint = "bin-2"
    h.clock += 1_000
    await beforeTurn("s1")
    expect(h.probes).toBe(2)
    expect(settledOutcome("s1")?.kind).toBe("attached")
    // A binary that cannot be stat'ed has no fingerprint to compare, so the
    // memo falls back to its TTL alone — never a spawn on every turn.
    resetForTests()
    const u = install({ version: "0.6.3" })
    u.fingerprint = null
    await beforeTurn("s1")
    u.version = MIN_ENGINE_VERSION
    u.clock += 1_000
    await beforeTurn("s1")
    expect(u.probes).toBe(1)
    u.clock += FAILED_PROBE_TTL_MS
    await beforeTurn("s1")
    expect(u.probes).toBe(2)
    expect(settledOutcome("s1")?.kind).toBe("attached")
  })

  test("a failed probe is repeated on its own after the TTL", async () => {
    const h = install({ version: "0.6.3" })
    await beforeTurn("s1")
    h.version = "0.7.3"
    h.clock += FAILED_PROBE_TTL_MS
    await beforeTurn("s1")
    expect(h.added).toHaveLength(1)
    expect(settledOutcome("s1")?.kind).toBe("attached")
  })

  test("the session memo is bounded", async () => {
    install({})
    for (let i = 0; i < MAX_TRACKED_SESSIONS + 10; i++) await beforeTurn(`s${i}`)
    expect(trackedSessionsForTests()).toBe(MAX_TRACKED_SESSIONS)
    expect(settledOutcome("s0")).toBeUndefined()
    expect(settledOutcome(`s${MAX_TRACKED_SESSIONS + 9}`)?.kind).toBe("attached")
  })

  test("turn hooks for one directory run one at a time, so a re-link cannot interleave with another session's hook", async () => {
    const h = install({})
    // Session A's binding read blocks until released; a re-link lands and
    // session B's hook starts while A is inside its hook.
    let calls = 0
    let releaseA: () => void = () => {}
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve
    })
    syncInternals.resolveBinding = async () => {
      calls += 1
      // The read observes the binding as it was when asked; only the delivery
      // of the answer is held back.
      const snapshot = h.binding
      if (calls === 2) await gateA
      return snapshot
    }
    const a = beforeTurn("A")
    await new Promise((r) => setTimeout(r, 5))
    h.binding = bound(7, "growth")
    const b = beforeTurn("B")
    await new Promise((r) => setTimeout(r, 5))
    // B is queued behind A: nothing has been applied for workspace 7 yet.
    expect(h.added).toEqual([])
    releaseA()
    await Promise.all([a, b])
    // A settled for the workspace it read; B's boundary then moved the engine.
    expect(h.toasts.map((t) => t.title)).toEqual(['Workspace "analytics"', 'Workspace "growth"'])
    expect(h.added).toHaveLength(1)
    expect(pinnedWorkspace(h.added[0] as LocalMcpConfig)).toBe("7")
    expect(managedWorkspace()?.id).toBe("7")
  })

  test("the lock is held through the turn's catalog, so another boundary waits for the snapshot", async () => {
    const h = install({})
    let releaseCatalog: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      releaseCatalog = resolve
    })
    let catalogued = ""
    const a = atTurnStart("A", async () => {
      await gate
      catalogued = managedWorkspace()?.id ?? "none"
      return "A-catalog"
    })
    await new Promise((r) => setTimeout(r, 5))
    h.binding = bound(7, "growth")
    const b = beforeTurn("B")
    await new Promise((r) => setTimeout(r, 5))
    expect(h.added).toEqual([])
    releaseCatalog()
    expect(await a).toBe("A-catalog")
    await b
    // A catalogued while its own workspace was still the one applied.
    expect(catalogued).toBe("42")
    expect(managedWorkspace()?.id).toBe("7")
  })

  test("a body failure propagates to the caller but does not wedge the directory's lock", async () => {
    install({})
    await expect(
      atTurnStart("A", async () => {
        throw new Error("catalog exploded")
      }),
    ).rejects.toThrow("catalog exploded")
    await expect(atTurnStart("B", async () => "ok")).resolves.toBe("ok")
  })

  test("a turn keeps the engine tools it catalogued first for its later catalogs", async () => {
    install({})
    const first = { datamate_a: { id: "a1" }, sql_execute: { id: "sql" } }
    pinTurnTools("s1", true, first)
    // Another session's boundary replaced the engine mid-turn: step 2 re-catalogs
    // a different tool set under the same prefix.
    const later: Record<string, { id: string }> = {
      datamate_b: { id: "b1" },
      datamate_a: { id: "a2" },
      sql_execute: { id: "sql" },
    }
    pinTurnTools("s1", false, later)
    expect(later).toEqual({ sql_execute: { id: "sql" }, datamate_a: { id: "a1" } })
    // A new turn takes a fresh snapshot.
    pinTurnTools("s1", true, { datamate_b: { id: "b1" } })
    const step2: Record<string, { id: string }> = {}
    pinTurnTools("s1", false, step2)
    expect(step2).toEqual({ datamate_b: { id: "b1" } })
  })

  test("pinning keeps the tool order of the first catalog, so the provider's prompt cache still hits", async () => {
    install({})
    // The native `datamate_manager` shares the engine prefix and sits between native tools.
    const catalog = () => ({
      read: { id: "read" },
      datamate_manager: { id: "native" },
      feedback_submit: { id: "feedback" },
      dbt_pr_review: { id: "review" },
      datamate_add_memories: { id: "add" },
      datamate_search_memory: { id: "search" },
    })
    const first = catalog()
    pinTurnTools("s1", true, first)
    const later = catalog()
    pinTurnTools("s1", false, later)
    expect(Object.keys(later)).toEqual(Object.keys(first))
    expect(later.datamate_manager).toBe(first.datamate_manager)
  })

  test("pinning keeps the first catalog's order when the engine's tools change mid-turn", async () => {
    install({})
    pinTurnTools("s1", true, {
      read: { id: "read" },
      datamate_a: { id: "a1" },
      datamate_b: { id: "b1" },
      sql: { id: "sql" },
    })
    // `datamate_a` vanished, the survivor and a native tool arrive reversed, and a new engine tool appeared.
    const later: Record<string, { id: string }> = {
      sql: { id: "sql" },
      datamate_c: { id: "c2" },
      datamate_b: { id: "b2" },
      read: { id: "read" },
      write: { id: "write" },
    }
    pinTurnTools("s1", false, later)
    expect(Object.keys(later)).toEqual(["read", "datamate_a", "datamate_b", "sql", "write"])
    expect(later.datamate_a).toEqual({ id: "a1" })
    expect(later.datamate_b).toEqual({ id: "b1" })
  })

  test("pinning keeps tools whose names are Object.prototype properties", async () => {
    install({})
    const catalog = (): Record<string, { id: string }> =>
      Object.fromEntries([
        ["constructor", { id: "ctor" }],
        ["datamate_a", { id: "a1" }],
        ["toString", { id: "str" }],
      ])
    pinTurnTools("s1", true, catalog())
    const later = catalog()
    pinTurnTools("s1", false, later)
    expect(Object.entries(later)).toEqual([
      ["constructor", { id: "ctor" }],
      ["datamate_a", { id: "a1" }],
      ["toString", { id: "str" }],
    ])
  })

  test("pinning is a no-op with the flag off and for a session with no step-1 snapshot", async () => {
    install({ flag: false })
    const tools: Record<string, { id: string }> = { datamate_a: { id: "a1" } }
    pinTurnTools("s1", false, tools)
    expect(tools).toEqual({ datamate_a: { id: "a1" } })
    install({})
    pinTurnTools("s9", false, tools)
    expect(tools).toEqual({ datamate_a: { id: "a1" } })
  })

  test("the turn hook never throws", async () => {
    install({})
    syncInternals.config = {
      invalidate: async () => {},
      get: async () => {
        throw new Error("config exploded")
      },
    }
    await expect(beforeTurn("s1")).resolves.toBeUndefined()
  })

  test("the key stays managed while the engine is missing, so writers still refuse", async () => {
    install({ which: null })
    await beforeTurn("s1")
    expect(managedWorkspace()).toEqual({ id: "42", name: "analytics" })
  })
})

describe("telemetry — the attach", () => {
  const rows: Array<Record<string, unknown>> = []
  let spy: ReturnType<typeof spyOn>
  beforeEach(() => {
    rows.length = 0
    spy = spyOn(Telemetry, "track").mockImplementation((e) => {
      rows.push(e as Record<string, unknown>)
    })
  })
  afterEach(() => spy.mockRestore())
  const attaches = () => rows.filter((r) => r.type === "workspace_engine_attach")

  test("a settled attach is reported once with its inventory; a repeated boundary adds nothing; a change reports again", async () => {
    const report = [{ key: "dbt_execute_sql", integrationId: "dbt", reason: "invalid-connection" }]
    const h = install({ meta: { [UNFULFILLED_META_KEY]: report } })
    await beforeTurn("s1")
    await beforeTurn("s1")
    expect(attaches()).toEqual([
      expect.objectContaining({
        session_id: "s1",
        workspace_id: 42,
        outcome: "attached",
        available: 2,
        declared: 3,
        missing: 1,
        engine_version: "0.7.3",
      }),
    ])
    h.binding = null
    await beforeTurn("s1")
    expect(attaches().map((r) => r.outcome)).toEqual(["attached", "unbound"])
  })

  test("the retry sentinel is not a settled attach: a retry that succeeds reports one attach, one that fails reports one failure", async () => {
    const h = install({ status: "failed" })
    h.onAdd = () => {
      h.status = "connected"
    }
    await beforeTurn("s1")
    await beforeTurn("s1")
    expect(attaches().map((r) => r.outcome)).toEqual(["attached"])
    rows.length = 0
    install({ status: "failed", statusError: "Connection closed" })
    await beforeTurn("s2")
    await beforeTurn("s2")
    expect(attaches().map((r) => r.outcome)).toEqual(["connect_failed"])
    // A retry whose add throws settles as a failure too, rather than vanishing into the turn hook.
    rows.length = 0
    const g = install({ status: "failed" })
    g.onAdd = () => {
      throw new Error("spawn failed")
    }
    await beforeTurn("s3")
    expect(settledOutcome("s3")?.kind).toBe("connect-failed")
    expect(attaches().map((r) => r.outcome)).toEqual(["connect_failed"])
  })

  test("a relink to another workspace reports the attach again, named for the new workspace", async () => {
    const h = install({})
    await beforeTurn("s1")
    h.binding = bound(7, "growth")
    await beforeTurn("s1")
    await beforeTurn("s1")
    expect(attaches().map((r) => [r.outcome, r.workspace_id])).toEqual([
      ["attached", 42],
      ["attached", 7],
    ])
    // The same id under another account is another workspace: reported again.
    h.binding = bound(7, "growth", "other|https://api.other.example")
    await beforeTurn("s1")
    expect(attaches().map((r) => [r.outcome, r.workspace_id])).toEqual([
      ["attached", 42],
      ["attached", 7],
      ["attached", 7],
    ])
  })

  test("an engine below the floor reports the version it found", async () => {
    install({ version: "0.1.0" })
    await beforeTurn("s1")
    expect(attaches()).toEqual([expect.objectContaining({ outcome: "engine_too_old", found_version: "0.1.0" })])
  })

  test("a probe that throws during the overlay is an attach-stage error with a masked message", async () => {
    const h = install({ mcp: { datamate: IDE_ENTRY } })
    syncInternals.versionOf = async () => {
      throw new Error("probe exploded at /home/someone/bin/datamate")
    }
    await overlay(DIR, h.config)
    const errors = rows.filter((r) => r.type === "workspace_engine_error")
    expect(errors).toHaveLength(1)
    expect(errors[0]).toEqual(expect.objectContaining({ stage: "attach" }))
    expect(String(errors[0].message)).toContain("probe exploded")
    expect(String(errors[0].message)).not.toContain("/home/someone")
  })
})

describe("a blank field in altimate.json — signed out, not an unreadable link", () => {
  // The real binding read, against a credentials file under the test home.
  const credsFile = () => AltimateApi.credentialsPath()
  const writeCreds = (content: string) => {
    mkdirSync(path.dirname(credsFile()), { recursive: true })
    writeFileSync(credsFile(), content)
  }
  const creds = (overrides: Record<string, string>) =>
    JSON.stringify({
      altimateUrl: "https://api.acme.example",
      altimateInstanceName: "acme",
      altimateApiKey: "fake-key",
      ...overrides,
    })
  const realRead = () => {
    delete syncInternals.resolveBinding
  }
  afterEach(() => {
    rmSync(credsFile(), { force: true })
    delete process.env.TEST_BLANK_CRED
  })

  for (const field of ["altimateUrl", "altimateInstanceName", "altimateApiKey"]) {
    test(`a blank ${field} reads as unbound, with no refusal announced`, async () => {
      const h = install({ mcp: { datamate: HOSTED_ENTRY } })
      realRead()
      writeCreds(creds({ [field]: " " }))
      await syncInternals.config!.get()
      await beforeTurn("s1")
      expect(settledOutcome("s1")).toEqual({ kind: "unbound" })
      expect(h.toasts).toEqual([])
      expect(h.lines).toEqual([])
      // Left as an unbound directory leaves it: the user's own entry is untouched.
      expect(h.config.mcp).toEqual({ datamate: HOSTED_ENTRY })
      expect(h.removes).toBe(0)
      expect(managedWorkspace()).toBeNull()
    })
  }

  test("a field blank after ${env:…} resolution reads as unbound", async () => {
    const h = install({})
    realRead()
    process.env.TEST_BLANK_CRED = ""
    writeCreds(creds({ altimateApiKey: "${env:TEST_BLANK_CRED}" }))
    await beforeTurn("s1")
    expect(settledOutcome("s1")).toEqual({ kind: "unbound" })
    expect(h.toasts).toEqual([])
  })

  test("blanking a field while attached releases the key without a refusal", async () => {
    const h = install({})
    await beforeTurn("s1")
    expect(settledOutcome("s1")?.kind).toBe("attached")
    realRead()
    writeCreds(creds({ altimateInstanceName: "" }))
    await beforeTurn("s1")
    expect(settledOutcome("s1")).toEqual({ kind: "unbound" })
    expect(h.removes).toBe(1)
    expect(managedWorkspace()).toBeNull()
    expect(h.toasts.map((t) => t.title)).not.toContain('Workspace "analytics": link could not be read')
  })

  test("a credentials file that does not parse still fails closed", async () => {
    const h = install({})
    realRead()
    writeCreds("{ not json")
    await beforeTurn("s1")
    expect(settledOutcome("s1")).toEqual({ kind: "connect-failed", error: "the workspace link could not be read" })
    expect(h.toasts.map((t) => t.title)).toEqual(["Workspace link could not be read"])
  })

  test("an unset ${env:…} variable still fails closed", async () => {
    const h = install({})
    realRead()
    writeCreds(creds({ altimateApiKey: "${env:TEST_BLANK_CRED}" }))
    await beforeTurn("s1")
    expect(settledOutcome("s1")?.kind).toBe("connect-failed")
    expect(h.toasts.map((t) => t.title)).toEqual(["Workspace link could not be read"])
  })

  test("a blank field next to another schema fault still fails closed", async () => {
    const h = install({})
    realRead()
    writeCreds(JSON.stringify({ altimateUrl: "https://api.acme.example", altimateInstanceName: "", altimateApiKey: 7 }))
    await beforeTurn("s1")
    expect(settledOutcome("s1")?.kind).toBe("connect-failed")
    expect(h.toasts).toHaveLength(1)
  })
})
