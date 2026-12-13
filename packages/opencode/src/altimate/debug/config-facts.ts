// altimate_change start — debug report: configuration facts, read without a project instance
/**
 * The config sources in the loader's merge order (the same walk as `telemetry/config-state.ts`),
 * each substituted, parsed and validated as `loadConfig` does (`ConfigVariable.substitute`, `ConfigParse.jsonc`,
 * `validateLoaded`), so a file reported as failed is one the loader would reject. Only shape leaves this file: which source set
 * `model` and `small_model`, boolean toggles, permission actions, plugin names, and where skills
 * and rules are found with their counts. Remote and account configs need the network and are
 * listed as not inspected.
 */
import fs from "fs"
import fsp from "fs/promises"
import path from "path"
import * as Effect from "effect/Effect"
import { Flag, env as flagEnv, truthy as flagTruthy } from "@opencode-ai/core/flag/flag"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Global } from "@opencode-ai/core/global"
import { ConfigPaths } from "@/config/paths"
import { ConfigParse } from "@/config/parse"
import { ConfigVariable } from "@/config/variable"
import { ConfigManaged } from "@/config/managed"
import { validateLoaded } from "@/config/config"
import type { ConfigFacts, ConfigFileFact, SourcedValue } from "./report"

const DIR_FILES = ["altimate-code.json", "altimate-code.jsonc", "opencode.json", "opencode.jsonc"]
const GLOBAL_FILES = ["config.json", "opencode.json", "opencode.jsonc", "altimate-code.json", "altimate-code.jsonc"]
/** A skill folder is counted up to this many files, so a huge tree cannot stall the report. */
const SKILL_COUNT_CAP = 2_000
const RULE_NAMES = ["AGENTS.md", "CLAUDE.md", "CONTEXT.md"]

/** The git root above `directory`, which the loader uses as the stop for its upward search. */
export function worktreeOf(directory: string): string | undefined {
  for (let dir = path.resolve(directory); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, ".git"))) return dir
    if (path.dirname(dir) === dir) return undefined
  }
}

/** Folders from `from` up to `to` (or the filesystem root), nearest first. */
function upwards(from: string, to: string | undefined): string[] {
  const out: string[] = []
  for (let dir = path.resolve(from); ; dir = path.dirname(dir)) {
    out.push(dir)
    if ((to && dir === path.resolve(to)) || path.dirname(dir) === dir) return out
  }
}

function errorName(err: unknown): string {
  const n = (err as { name?: unknown } | undefined)?.name
  return typeof n === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(n) ? n : "Error"
}

type Parsed = { source: string; data: Record<string, unknown> }

/**
 * Every source, read and validated as the loader does, in its merge order. Only sources that exist are
 * listed. Reads only: no file is written, unlike a full config load (`$schema`, `.gitignore`).
 */
export async function readSources(directory: string): Promise<{ files: ConfigFileFact[]; parsed: Parsed[] }> {
  const files: ConfigFileFact[] = []
  const parsed: Parsed[] = []
  const parse = async (text: string, input: string | { source: string; dir: string }) => {
    const source = typeof input === "string" ? input : input.source
    // The loader skips only an empty file; whitespace still goes to its parser.
    if (!text) return files.push({ path: source, status: "parsed" })
    try {
      // The loader's substitution, not `ConfigPaths.parseText`: it leaves an unset `${VAR}` literal.
      const expanded = await ConfigVariable.substitute(
        typeof input === "string" ? { text, type: "path", path: input } : { text, type: "virtual", ...input },
      )
      const data = validateLoaded(ConfigParse.jsonc(expanded, source), source)
      files.push({ path: source, status: "parsed" })
      parsed.push({ source, data: data as Record<string, unknown> })
    } catch (err) {
      files.push({ path: source, status: "failed", error: errorName(err) })
    }
  }
  const readFile = async (file: string) => {
    let text: string
    try {
      text = await fsp.readFile(file, "utf-8")
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT")
        files.push({ path: file, status: "unreadable", error: errorName(err) })
      return
    }
    await parse(text, file)
  }

  for (const file of GLOBAL_FILES) await readFile(path.join(Global.Path.config, file))
  // The legacy TOML file: the loader joins `provider` and `model` into one id, and skips the file when it fails.
  const legacy = path.join(Global.Path.config, "config")
  try {
    const { provider, model, ...rest } = Bun.TOML.parse(await fsp.readFile(legacy, "utf-8")) as Record<string, unknown>
    files.push({ path: legacy, status: "parsed" })
    parsed.push({ source: legacy, data: provider && model ? { ...rest, model: `${provider}/${model}` } : rest })
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT")
      files.push({ path: legacy, status: "failed", error: errorName(err), skippedOnError: true })
  }
  if (Flag.OPENCODE_CONFIG) await readFile(Flag.OPENCODE_CONFIG)

  const worktree = worktreeOf(directory)
  const [projectFiles, directories] = await Effect.runPromise(
    Effect.all([
      Flag.OPENCODE_DISABLE_PROJECT_CONFIG
        ? Effect.succeed([] as string[])
        : ConfigPaths.files("opencode", directory, worktree),
      ConfigPaths.directories(directory, worktree),
    ]).pipe(Effect.provide(FSUtil.defaultLayer)),
  )
  for (const file of projectFiles) await readFile(file)
  for (const dir of directories) {
    if (dir.endsWith(".altimate-code") || dir.endsWith(".opencode") || dir === Flag.OPENCODE_CONFIG_DIR) {
      for (const file of DIR_FILES) await readFile(path.join(dir, file))
    }
  }
  const inline = flagEnv("OPENCODE_CONFIG_CONTENT")
  if (inline) await parse(inline, { source: "OPENCODE_CONFIG_CONTENT", dir: directory })
  const managedDir = ConfigManaged.managedConfigDir()
  if (fs.existsSync(managedDir)) for (const file of DIR_FILES) await readFile(path.join(managedDir, file))
  try {
    const managed = await ConfigManaged.readManagedPreferences()
    if (managed) await parse(managed.text, { source: managed.source, dir: path.dirname(managed.source) })
  } catch (err) {
    files.push({ path: "managed preferences", status: "unreadable", error: errorName(err) })
  }
  return { files, parsed }
}

/** Boolean leaves up to two levels deep (`autoupdate`, `compaction.auto`, `experimental.batch_tool`). */
function booleanLeaves(data: Record<string, unknown>, out: Map<string, boolean>, prefix = "", depth = 0): void {
  for (const [k, v] of Object.entries(data)) {
    const key = prefix ? `${prefix}.${k}` : k
    if (typeof v === "boolean") out.set(key, v)
    else if (v && typeof v === "object" && !Array.isArray(v) && depth < 1 && k !== "permission") {
      booleanLeaves(v as Record<string, unknown>, out, key, depth + 1)
    }
  }
}

/** A tool name (`bash`, `edit`, `webfetch`), as opposed to a command or path pattern (`rm *`), which is content. */
const TOOL_KEY = /^[A-Za-z_][A-Za-z0-9_-]*$/

type Permission = Record<string, string | Record<string, unknown>>

/** Merges one source's `permission` as the loader's deep merge does: an action replaces, a tool's pattern rules
 * merge with the earlier ones by pattern. */
function mergePermission(into: Permission, perm: unknown): void {
  if (typeof perm === "string") into["*"] = perm
  else if (perm && typeof perm === "object" && !Array.isArray(perm)) {
    for (const [k, v] of Object.entries(perm)) {
      const prev = into[k]
      if (typeof v === "string") into[k] = v
      else if (v && typeof v === "object" && !Array.isArray(v))
        into[k] = { ...(prev && typeof prev === "object" ? prev : {}), ...(v as Record<string, unknown>) }
      else into[k] = "?"
    }
  }
}

/** The merged permission as the summary reads it: each tool's pattern rules as a count. */
function flattenPermission(merged: Permission): Record<string, string> {
  return Object.fromEntries(
    Object.entries(merged).map(([k, v]) => [k, typeof v === "string" ? v : `${Object.keys(v).length} rules`]),
  )
}

/** The permission mode: the default action, each tool's action, and pattern rules only as counts per action. */
export function summarizePermission(merged: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  const patterns = new Map<string, number>()
  for (const [k, v] of Object.entries(merged)) {
    if (k === "*") out["default"] = v
    else if (TOOL_KEY.test(k)) out[k] = v
    else patterns.set(v, (patterns.get(v) ?? 0) + 1)
  }
  if (patterns.size) out["pattern rules"] = [...patterns.entries()].map(([action, n]) => `${n} ${action}`).join(", ")
  return out
}

/** A plugin as a name: an npm spec without its version, a file plugin by its file name. */
export function pluginName(spec: string): string {
  // A query, a fragment (`github:org/repo#ref`) or `user:token@` in a git URL can carry a secret.
  const bare = spec.replace(/[?#].*$/, "").replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, "$1")
  if (/^(file:|\.|\/|~|[A-Za-z]:\\)/.test(bare)) return path.basename(bare.replace(/^file:\/\//, ""))
  return bare.replace(/(?<=.)@[^@/]*$/, "")
}

/** How many SKILL.md files sit under `dir` (following no symlinks), up to the cap. Entries are read one at a
 * time, so a very wide folder is not listed in full before the cap applies. */
export function countSkills(dir: string, cap = SKILL_COUNT_CAP): { skills: number; capped?: boolean } | undefined {
  if (!fs.existsSync(dir)) return undefined
  let skills = 0
  let seen = 0
  const stack = [dir]
  while (stack.length) {
    const d = stack.pop()!
    let handle: fs.Dir
    try {
      handle = fs.opendirSync(d)
    } catch {
      continue
    }
    try {
      for (let e = handle.readSync(); e; e = handle.readSync()) {
        if (++seen > cap * 20) return { skills, capped: true }
        if (e.isDirectory()) {
          if (e.name !== "node_modules" && e.name !== ".git") stack.push(path.join(d, e.name))
        } else if (e.isFile() && e.name === "SKILL.md" && ++skills >= cap) return { skills, capped: true }
      }
    } catch {
      // unreadable part way through: keep what was counted
    } finally {
      handle.closeSync()
    }
  }
  return { skills }
}

export interface SkillDirInputs {
  directory: string
  worktree?: string
  home: string
  configDirs: string[]
  skillPaths: string[]
  disableExternal: boolean
  disableClaudeCode: boolean
}

/** The folders skill discovery scans (see `skill/index.ts`), with the SKILL.md count of each that exists. */
export function skillDirs(i: SkillDirInputs): ConfigFacts["skillDirs"] {
  const dirs: string[] = []
  if (!i.disableExternal) {
    const external = [...(i.disableClaudeCode ? [] : [".claude"]), ".agents"]
    for (const e of external) dirs.push(path.join(i.home, e, "skills"))
    for (const d of upwards(i.directory, i.worktree)) for (const e of external) dirs.push(path.join(d, e, "skills"))
  }
  for (const d of i.configDirs) dirs.push(path.join(d, "skill"), path.join(d, "skills"))
  for (const item of i.skillPaths) {
    const expanded = item.startsWith("~/") ? path.join(i.home, item.slice(2)) : item
    dirs.push(path.isAbsolute(expanded) ? expanded : path.join(i.directory, expanded))
  }
  dirs.push(path.join(i.home, ".altimate", "builtin"))
  const out: ConfigFacts["skillDirs"] = []
  for (const dir of [...new Set(dirs)]) {
    const n = countSkills(dir)
    if (n) out.push({ dir, ...n })
  }
  return out
}

export interface RulesInputs {
  directory: string
  worktree?: string
  home: string
  globalConfig: string
  noProject: boolean
  disableClaudeCodePrompt: boolean
}

/** Rules files the instruction loader picks (see `session/instruction.ts`): the first global one, then every
 * copy of the first project rules name found from the folder up to the project root. */
export function rulesFiles(i: RulesInputs): string[] {
  const out: string[] = []
  const global = [
    path.join(i.globalConfig, "AGENTS.md"),
    ...(i.disableClaudeCodePrompt ? [] : [path.join(i.home, ".claude", "CLAUDE.md")]),
  ]
  const first = global.find((f) => fs.existsSync(f))
  if (first) out.push(first)
  if (i.noProject) return out
  const up = upwards(i.directory, i.worktree)
  for (const name of RULE_NAMES) {
    const found = up.map((d) => path.join(d, name)).filter((f) => fs.existsSync(f))
    if (found.length) {
      out.push(...found)
      break
    }
  }
  return out
}

/** The first `recent` model in `model.json` (the app's last pick), as `provider/model`. */
function lastPick(): string | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(Global.Path.state, "model.json"), "utf-8")) as {
      recent?: Array<{ providerID?: unknown; modelID?: unknown }>
    }
    const r = raw.recent?.[0]
    return typeof r?.providerID === "string" && typeof r.modelID === "string"
      ? `${r.providerID}/${r.modelID}`
      : undefined
  } catch {
    return undefined
  }
}

export async function configFacts(directory: string = process.cwd()): Promise<ConfigFacts> {
  const { files, parsed } = await readSources(directory)
  let model: SourcedValue | undefined
  let smallModel: SourcedValue | undefined
  let telemetryDisabled: SourcedValue<boolean> | undefined
  const toggles = new Map<string, boolean>()
  const permission: Permission = {}
  const plugins = new Set<string>()
  const skillPaths: string[] = []
  let skillUrls = 0
  let instructions = 0
  const providers = new Map<string, boolean>()
  for (const { source, data } of parsed) {
    if (typeof data.model === "string") model = { value: data.model, source }
    if (typeof data.small_model === "string") smallModel = { value: data.small_model, source }
    const disabled = (data.telemetry as { disabled?: unknown } | undefined)?.disabled
    if (typeof disabled === "boolean") telemetryDisabled = { value: disabled, source }
    booleanLeaves(data, toggles)
    mergePermission(permission, data.permission)
    // A plugin is a spec, or `[spec, options]`; the options are not read.
    for (const p of Array.isArray(data.plugin) ? data.plugin : []) {
      const spec = typeof p === "string" ? p : Array.isArray(p) && typeof p[0] === "string" ? p[0] : undefined
      if (spec) plugins.add(pluginName(spec))
    }
    const skills = data.skills as { paths?: unknown; urls?: unknown } | undefined
    if (Array.isArray(skills?.paths)) skillPaths.push(...skills.paths.filter((p): p is string => typeof p === "string"))
    if (Array.isArray(skills?.urls)) skillUrls += skills.urls.length
    if (Array.isArray(data.instructions)) instructions += data.instructions.length
    const prov = data.provider
    if (prov && typeof prov === "object") {
      for (const [id, v] of Object.entries(prov)) {
        const key = (v as { options?: { apiKey?: unknown } } | undefined)?.options?.apiKey
        // A later source that sets `apiKey`, even to "", replaces the earlier one; one that leaves it out keeps it.
        providers.set(id, typeof key === "string" ? key !== "" : providers.get(id) === true)
      }
    }
  }

  const worktree = worktreeOf(directory)
  const configDirs = await Effect.runPromise(
    ConfigPaths.directories(directory, worktree).pipe(Effect.provide(FSUtil.defaultLayer)),
  ).catch(() => [] as string[])
  const broad = flagTruthy("OPENCODE_DISABLE_CLAUDE_CODE")
  return {
    files,
    notInspected: ["remote config from a well-known provider sign-in", "Altimate account config"],
    model,
    smallModel,
    lastPick: lastPick(),
    toggles: [...toggles.entries()].map(([k, v]) => `${k}=${v}`).sort(),
    permission: summarizePermission(flattenPermission(permission)),
    telemetryDisabled,
    plugins: [...plugins].sort(),
    skillDirs: skillDirs({
      directory,
      worktree,
      home: Global.Path.home,
      configDirs,
      skillPaths,
      disableExternal:
        broad || flagTruthy("OPENCODE_DISABLE_CLAUDE_CODE_SKILLS") || flagTruthy("OPENCODE_DISABLE_EXTERNAL_SKILLS"),
      disableClaudeCode: broad || flagTruthy("OPENCODE_DISABLE_CLAUDE_CODE_SKILLS"),
    }),
    skillUrls,
    rulesFiles: rulesFiles({
      directory,
      worktree,
      home: Global.Path.home,
      globalConfig: Global.Path.config,
      noProject: Boolean(Flag.OPENCODE_DISABLE_PROJECT_CONFIG),
      disableClaudeCodePrompt: broad || flagTruthy("OPENCODE_DISABLE_CLAUDE_CODE_PROMPT"),
    }),
    instructions,
    providers: [...providers.entries()]
      .map(([id, apiKey]) => ({ id, apiKey }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    projectRoot: worktree ? { kind: "git", path: worktree } : { kind: "none" },
  }
}
// altimate_change end
