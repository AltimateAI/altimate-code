// altimate_change - new file: team conventions (repo review instructions) for the AI finder
import YAML from "yaml"
import { type Finding, SEVERITY_ORDER, blankNames } from "./finding"
import { holdsCredentials } from "./ai-review"
import type { CONVENTION_SKIP_REASONS, CONVENTION_SOURCES } from "./verdict"
import { clipUnits } from "./format"

/**
 * Team conventions from the repository's review-instruction files, read from the
 * BASE commit so a PR cannot rewrite the conventions it is reviewed under. The
 * files are named by the tools that define their formats; only these names are
 * read (`conventionCandidates`), probed by exact path, never by listing the tree.
 *
 * Sources: `.altimate/review.md` (or `.altimate/REVIEW.md`), `REVIEW.md`, `AGENTS.md`,
 * `CLAUDE.md` and `.claude/CLAUDE.md` at the root and at every ancestor directory of a
 * reviewed path; `.coderabbit.yaml` / `.coderabbit.yml` at the root
 * (`reviews.path_instructions[]`, one convention per entry scoped by its glob, plus the
 * document-level `tone_instructions`); `.cursor/rules/**.mdc` under the root and every
 * ancestor directory (frontmatter `globs` / `alwaysApply`; rules with neither are manual
 * and skipped); `.cursorrules`; `.github/copilot-instructions.md`; `CONTRIBUTING.md`
 * (root, `.github/`, `docs/`) cut to its dbt/SQL/test/naming sections.
 *
 * A file that is a symlink at the base commit is skipped (git would return the link
 * target's name), and so is any document that carries key material; the text of the
 * others is masked (`maskForAi`) when a finder call carries it. Every file dropped, and
 * every file cut to the size caps, is recorded (`ConventionRecord`, no text).
 *
 * With the `conventions` switch (`ALTIMATE_REVIEW_AI_CONVENTIONS`, on by default) each
 * finder call carries the conventions that apply to its files, most specific first,
 * within a character budget (`renderConventions`). Off, nothing is loaded and the
 * finder's input is unchanged. Conventions are advisory: a failure to load them never
 * fails the review (see `reviewPullRequest`).
 */

export { CONVENTION_SKIP_REASONS, CONVENTION_SOURCES } from "./verdict"
export type ConventionSource = (typeof CONVENTION_SOURCES)[number]
export type ConventionSkipReason = (typeof CONVENTION_SKIP_REASONS)[number]

export interface Convention {
  /** The repo-relative file it came from (what a finding cites). */
  path: string
  source: ConventionSource
  /** Directory it applies under ("" = the whole repo). */
  scope: string
  /** Repo-relative globs it applies to; when set, only files matching one of them. */
  globs?: string[]
  text: string
  /** The text was cut to the per-file cap. */
  truncated?: boolean
}

/** A convention file as the envelope records it: never its text. */
export interface ConventionRecord {
  path: string
  source: ConventionSource
  scope: string
  globs?: string[]
  /** Characters given to the finder (0 when skipped). */
  chars: number
  truncated?: boolean
  skipped?: ConventionSkipReason
}

/** Characters kept per convention file (and per `.coderabbit.yaml` entry). */
export const CONVENTION_FILE_CHARS = 4_000
/** Characters kept of CONTRIBUTING.md (its matching sections only). */
export const CONTRIBUTING_CHARS = 1_500
/** Characters of conventions one finder call carries. */
export const CONVENTIONS_CALL_BUDGET = 3_000
/** Characters loaded over all conventions. */
export const CONVENTIONS_TOTAL_CHARS = 40_000
/** Brace alternatives one glob may expand to; a glob past it is not used. */
export const GLOB_ALTERNATIVES_MAX = 64
/** Expanded globs over all conventions; conventions past it are not used. */
export const GLOBS_TOTAL_MAX = 1_024
/** Convention × file pairs one call's selection checks at most; past it, the conventions ranked
 *  so far are used. A count, not a clock, so the same input always selects the same conventions. */
export const SELECTION_PAIRS_MAX = 200_000
/** Paths per `git ls-tree` probe, well within any command-line limit. */
export const PROBE_CHUNK = 500

/** Looked up at the root and at every ancestor directory of a reviewed path. */
const SCOPED_FILES: Array<[string, ConventionSource]> = [
  ["REVIEW.md", "review_md"],
  ["AGENTS.md", "agents_md"],
  ["CLAUDE.md", "claude_md"],
  [".claude/CLAUDE.md", "claude_md"],
]
const ALTIMATE_FILES = [".altimate/review.md", ".altimate/REVIEW.md"]
const RULES_DIR = ".cursor/rules"
const CODERABBIT_FILES = [".coderabbit.yaml", ".coderabbit.yml"]
const CURSORRULES_FILE = ".cursorrules"
const COPILOT_FILE = ".github/copilot-instructions.md"
const CONTRIBUTING_FILES = ["CONTRIBUTING.md", ".github/CONTRIBUTING.md", "docs/CONTRIBUTING.md"]
const CONTRIBUTING_HEADING = /dbt|model|sql|test|yml|naming|macro|incremental/i

const TRUNCATED = "\n… (truncated)"

function cut(text: string, max: number): { text: string; truncated: boolean } {
  return text.length > max ? { text: clipUnits(text, max) + TRUNCATED, truncated: true } : { text, truncated: false }
}

function depth(scope: string): number {
  return scope ? scope.split("/").length : 0
}

/** The root and every ancestor directory of the reviewed paths, shallowest first. */
function scopesOf(changedPaths: string[]): string[] {
  const scopes = new Set<string>([""])
  for (const p of changedPaths) {
    const parts = p.split("/").slice(0, -1)
    for (let i = 1; i <= parts.length; i++) scopes.add(parts.slice(0, i).join("/"))
  }
  return [...scopes].sort((a, b) => depth(a) - depth(b) || a.localeCompare(b))
}

function join(scope: string, rel: string): string {
  return scope ? `${scope}/${rel}` : rel
}

/**
 * Whether a path is a team convention file of any of the sources above, in any directory
 * (also a file under a `.cursor/rules` folder). Conventions are read from the base commit
 * only, so no other lane sends such a file's PR version (`otherFiles`).
 */
export function isConventionFile(path: string): boolean {
  const p = path.replace(/\\/g, "/")
  const named = [...SCOPED_FILES.map(([n]) => n), ...ALTIMATE_FILES, ...CODERABBIT_FILES, CURSORRULES_FILE, COPILOT_FILE, ...CONTRIBUTING_FILES]
  return named.some((n) => p === n || p.endsWith(`/${n}`)) || /(^|\/)\.cursor\/rules\//.test(p)
}

/**
 * Every path the loader may read for these reviewed paths: the named files at the root and
 * in each ancestor directory, and each such directory's rules folder (listed recursively).
 * Nothing else in the repository is probed or read.
 */
export function conventionCandidates(changedPaths: string[]): { files: string[]; dirs: string[] } {
  const scopes = scopesOf(changedPaths)
  const files = [
    ...scopes.flatMap((scope) => [...ALTIMATE_FILES, ...SCOPED_FILES.map(([name]) => name)].map((n) => join(scope, n))),
    ...CODERABBIT_FILES,
    CURSORRULES_FILE,
    COPILOT_FILE,
    ...CONTRIBUTING_FILES,
  ]
  return { files: [...new Set(files)], dirs: scopes.map((scope) => join(scope, RULES_DIR)) }
}

/** `a/{b,c}/*.{sql,yml}` → every alternative (one brace level at a time); undefined past `max`. */
function expandBraces(glob: string, max = GLOB_ALTERNATIVES_MAX): string[] | undefined {
  const out: string[] = []
  const pending = [glob]
  while (pending.length) {
    const g = pending.pop()!
    const m = /\{([^{}]*)\}/.exec(g)
    if (!m) {
      out.push(g)
      if (out.length > max) return undefined
      continue
    }
    const alts = m[1].split(",")
    if (out.length + pending.length + alts.length > max) return undefined
    for (const alt of alts.reverse()) pending.push(g.slice(0, m.index) + alt + g.slice(m.index + m[0].length))
  }
  return out
}

/** A glob relative to `scope` as repo-relative globs: a slash-less glob matches at any depth.
 *  Undefined when it expands past `GLOB_ALTERNATIVES_MAX`; empty for a negation or a blank. */
function scopedGlobs(glob: string, scope: string): string[] | undefined {
  const g = glob.trim().replace(/^\.\//, "").replace(/^\//, "")
  if (!g || g.startsWith("!")) return []
  return expandBraces(g)?.map((x) => join(scope, x.includes("/") ? x : `**/${x}`))
}

/** Split a comma list, leaving commas inside `{…}` alternatives alone. */
function splitTopLevel(list: string): string[] {
  const out: string[] = []
  let depthIn = 0
  let start = 0
  for (let i = 0; i < list.length; i++) {
    if (list[i] === "{") depthIn++
    else if (list[i] === "}") depthIn = Math.max(0, depthIn - 1)
    else if (list[i] === "," && depthIn === 0) {
      out.push(list.slice(start, i))
      start = i + 1
    }
  }
  out.push(list.slice(start))
  return out
}

/** A frontmatter value without an inline YAML comment, and without its quotes. */
function frontmatterValue(raw: string): string {
  const v = raw.trim()
  const q = /^(["'])(.*?)\1/.exec(v)
  if (q) return q[2].trim()
  return v.replace(/\s+#.*$/, "").trim()
}

/** A frontmatter value without an inline YAML comment (a ` #` outside quotes). */
function withoutComment(raw: string): string {
  let quote = ""
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (quote) {
      if (ch === quote) quote = ""
    } else if (ch === '"' || ch === "'") quote = ch
    else if (ch === "#" && (i === 0 || /\s/.test(raw[i - 1]))) return raw.slice(0, i).trim()
  }
  return raw.trim()
}

/** A rule file's `globs`: a string (comma list, optionally `[…]`) or a YAML list. */
function globList(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap((v) => (typeof v === "string" ? globList(v) : []))
  if (typeof value !== "string") return []
  return splitTopLevel(value.trim().replace(/^\[|\]$/g, ""))
    .map((g) => g.trim().replace(/^["']|["']$/g, "").trim())
    .filter(Boolean)
}

/** Frontmatter lines read one by one: for unquoted globs (`globs: **\/*.sql`), which are not valid YAML. */
function parseFrontmatterLines(text: string): { globs: string[]; alwaysApply: boolean } {
  const globs: string[] = []
  let alwaysApply = false
  let inGlobList = false
  for (const line of text.split(/\r?\n/)) {
    // List items may sit at column 0 (`globs:\n- a`) or be indented.
    const item = /^\s*-\s*(.+)$/.exec(line)
    if (inGlobList && item) {
      globs.push(...globList(frontmatterValue(item[1])))
      continue
    }
    // A blank or comment line inside the list does not end it.
    if (inGlobList && /^\s*(?:#.*)?$/.test(line)) continue
    inGlobList = false
    const kv = /^(\w+)\s*:\s*(.*)$/.exec(line)
    if (!kv) continue
    const [, key, raw] = kv
    const value = frontmatterValue(raw)
    if (key === "alwaysApply") alwaysApply = /^true$/i.test(value)
    if (key !== "globs") continue
    // The raw value (inline comment cut): `globList` unquotes each item, so `"a", "b"` keeps both.
    if (!value) inGlobList = true
    else globs.push(...globList(withoutComment(raw)))
  }
  return { globs, alwaysApply }
}

/**
 * Frontmatter of an `.mdc` rule file: `globs` (string, comma list or list), `alwaysApply`, and
 * the body. Parsed as YAML (comments, quoting, lists); frontmatter that is not valid YAML, such
 * as unquoted `globs: **\/*.sql`, is read line by line.
 */
export function parseMdc(text: string): { globs: string[]; alwaysApply: boolean; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text)
  if (!m) return { globs: [], alwaysApply: false, body: text.trim() }
  const body = text.slice(m[0].length).trim()
  let doc: unknown
  try {
    doc = YAML.parse(m[1])
  } catch {
    return { ...parseFrontmatterLines(m[1]), body }
  }
  const fm = doc && typeof doc === "object" && !Array.isArray(doc) ? (doc as Record<string, unknown>) : {}
  const always = fm.alwaysApply
  return {
    globs: globList(fm.globs),
    alwaysApply: always === true || (typeof always === "string" && /^true$/i.test(always.trim())),
    body,
  }
}

/** One parsed path-instructions file: its conventions and the entries it could not use. */
export interface PathInstructions {
  conventions: Convention[]
  skipped: ConventionRecord[]
  /** The YAML parse error, when the file is not valid YAML (for the job log only). */
  error?: unknown
}

/**
 * `.coderabbit.yaml`: one convention per `reviews.path_instructions[]` entry, plus the
 * document-level `tone_instructions` (`reviews.tone_instructions` when the root has none).
 * A file that is not valid YAML, and an entry whose glob expands too far, are recorded as skipped.
 */
export function parsePathInstructions(text: string, path: string): PathInstructions {
  const skip = (reason: ConventionSkipReason): ConventionRecord => ({ path, source: "coderabbit", scope: "", chars: 0, skipped: reason })
  let doc: unknown
  try {
    doc = YAML.parse(text)
  } catch (error) {
    return { conventions: [], skipped: [skip("invalid_yaml")], error }
  }
  if (!doc || typeof doc !== "object") return { conventions: [], skipped: [] }
  const root = doc as { reviews?: unknown; tone_instructions?: unknown }
  const reviews = root.reviews && typeof root.reviews === "object" ? (root.reviews as Record<string, unknown>) : {}
  const out: Convention[] = []
  const skipped: ConventionRecord[] = []
  const nonEmpty = (v: unknown): v is string => typeof v === "string" && !!v.trim()
  const tone = nonEmpty(root.tone_instructions) ? root.tone_instructions : reviews.tone_instructions
  if (nonEmpty(tone)) out.push({ path, source: "coderabbit", scope: "", ...cut(`Tone: ${tone.trim()}`, CONVENTION_FILE_CHARS) })
  const entries = Array.isArray(reviews.path_instructions) ? reviews.path_instructions : []
  for (const e of entries) {
    const glob = (e as { path?: unknown })?.path
    const instructions = (e as { instructions?: unknown })?.instructions
    if (typeof glob !== "string" || typeof instructions !== "string" || !instructions.trim()) continue
    const globs = scopedGlobs(glob, "")
    if (!globs) {
      skipped.push(skip("glob_too_complex"))
      continue
    }
    if (!globs.length) continue
    out.push({ path, source: "coderabbit", scope: "", globs, ...cut(instructions.trim(), CONVENTION_FILE_CHARS) })
  }
  return { conventions: out, skipped }
}

/** CONTRIBUTING.md cut to the sections whose heading names dbt, models, SQL, tests, yml, naming, macros or incremental. */
export function sliceContributing(text: string): string {
  const lines = text.split(/\r?\n/)
  const kept: string[] = []
  let keepLevel = 0
  let fence = ""
  for (const line of lines) {
    // A `#` line inside a fenced code block is code (a shell comment), not a heading.
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = ""
      if (keepLevel) kept.push(line)
      continue
    }
    if (marker) {
      fence = marker
      if (keepLevel) kept.push(line)
      continue
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line)
    if (h) {
      const level = h[1].length
      if (keepLevel && level > keepLevel) kept.push(line)
      else if (CONTRIBUTING_HEADING.test(h[2])) {
        keepLevel = level
        kept.push(line)
      } else keepLevel = 0
      continue
    }
    if (keepLevel) kept.push(line)
  }
  return kept.join("\n").trim()
}

/** An entry at the base commit that a probe found. */
export interface BaseEntry {
  path: string
  symlink: boolean
}

export interface LoadConventionsInput {
  /** Reads a repo-relative file at the base commit; undefined when absent, throws when git fails. */
  readBase: (rel: string) => Promise<string | undefined>
  /** The entries at the base commit among `files` (exact paths) and under `dirs` (recursive);
   *  throws when git fails. Never asked for the whole tree. */
  probeBase: (files: string[], dirs: string[]) => Promise<BaseEntry[]>
  /** The paths the review covers (repo-relative): their ancestor directories are searched for scoped files. */
  changedPaths: string[]
  /** Called with the error when one candidate file cannot be read or parsed (it is then
   *  recorded as skipped); for the job log only. */
  onError?: (rel: string, err: unknown) => void
}

export interface LoadedConventions {
  conventions: Convention[]
  /** Every convention file found: those loaded and those skipped, with the reason (no text). */
  records: ConventionRecord[]
}

/** Concurrent base-commit reads at most. */
const READ_CONCURRENCY = 8

/**
 * Load the team conventions from the base commit (see the module comment for the sources).
 * Only the candidate paths are probed (`conventionCandidates`); a file absent at the base
 * commit is skipped. A file that cannot be read, holds key material, does not parse, or falls
 * past the caps is recorded as skipped. Throws only when the probe itself fails; the caller
 * treats that as advisory.
 */
export async function loadConventions(input: LoadConventionsInput): Promise<LoadedConventions> {
  const candidates = conventionCandidates(input.changedPaths)
  // Only what the candidates name, whatever the probe returns.
  const named = new Set(candidates.files)
  const isCandidate = (p: string) => named.has(p) || candidates.dirs.some((d) => p.startsWith(d + "/"))
  const entries = new Map(
    (await input.probeBase(candidates.files, candidates.dirs)).filter((e) => isCandidate(e.path)).map((e) => [e.path, e]),
  )
  const records: ConventionRecord[] = []
  const skip = (path: string, source: ConventionSource, scope: string, reason: ConventionSkipReason) =>
    records.push({ path, source, scope, chars: 0, skipped: reason })
  let active = 0
  const waiting: Array<() => void> = []
  const limited = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= READ_CONCURRENCY) await new Promise<void>((resolve) => waiting.push(resolve))
    active++
    try {
      return await fn()
    } finally {
      active--
      waiting.shift()?.()
    }
  }
  // A document that carries key material is never sent to the model, like any other AI-lane input.
  const read = async (rel: string, source: ConventionSource, scope: string): Promise<string | undefined> => {
    const entry = entries.get(rel)
    if (!entry) return undefined
    // Only a probe that says `symlink: false` lets the file be read.
    if (entry.symlink !== false) return void skip(rel, source, scope, "symlink")
    let text: unknown
    try {
      text = await limited(() => input.readBase(rel))
    } catch (err) {
      input.onError?.(rel, err)
      return void skip(rel, source, scope, "unreadable")
    }
    if (text === undefined) return undefined
    // Anything but text could not be screened.
    if (typeof text !== "string") return void skip(rel, source, scope, "unreadable")
    if (holdsCredentials(text)) return void skip(rel, source, scope, "key_material")
    return text
  }
  const scopes = scopesOf(input.changedPaths)
  const wholeFile = (path: string, source: ConventionSource, scope: string, text: string | undefined, max = CONVENTION_FILE_CHARS): Convention[] =>
    text?.trim() ? [{ path, source, scope, ...cut(text.trim(), max) }] : []

  // `.altimate/review.md` (else `.altimate/REVIEW.md`) at the root and in every scope, like the
  // `.altimate/review.yml` policy, which a dbt project may keep in its own directory.
  const altimate = await Promise.all(
    scopes.map(async (scope) => {
      for (const name of ALTIMATE_FILES) {
        const text = await read(join(scope, name), "altimate", scope)
        if (text !== undefined) return wholeFile(join(scope, name), "altimate", scope, text)
      }
      return []
    }),
  )
  const scoped = await Promise.all(
    scopes.flatMap((scope) =>
      SCOPED_FILES.map(async ([name, source]) => wholeFile(join(scope, name), source, scope, await read(join(scope, name), source, scope))),
    ),
  )
  let pathInstructions: Convention[] = []
  for (const p of CODERABBIT_FILES) {
    const text = await read(p, "coderabbit", "")
    if (text === undefined) continue
    const parsed = parsePathInstructions(text, p)
    if (parsed.error !== undefined) input.onError?.(p, parsed.error)
    pathInstructions = parsed.conventions
    records.push(...parsed.skipped)
    break
  }
  const rules: Convention[] = []
  for (const scope of scopes) {
    const dir = join(scope, RULES_DIR) + "/"
    const files = [...entries.keys()].filter((p) => p.startsWith(dir) && p.endsWith(".mdc")).sort()
    for (const p of files) {
      const text = await read(p, "cursor", scope)
      if (!text) continue
      const rule = parseMdc(text)
      if (!rule.body) continue
      const expanded = rule.globs.map((g) => scopedGlobs(g, scope))
      if (expanded.some((g) => g === undefined)) {
        skip(p, "cursor", scope, "glob_too_complex")
        continue
      }
      const globs = expanded.flatMap((g) => g!)
      if (!rule.alwaysApply && !globs.length) continue
      rules.push({ path: p, source: "cursor", scope, ...(rule.alwaysApply ? {} : { globs }), ...cut(rule.body, CONVENTION_FILE_CHARS) })
    }
  }
  const cursorrules = await read(CURSORRULES_FILE, "cursorrules", "")
  const copilot = await read(COPILOT_FILE, "copilot", "")
  let contributing: Convention[] = []
  for (const p of CONTRIBUTING_FILES) {
    const text = await read(p, "contributing", "")
    if (text === undefined) continue
    contributing = wholeFile(p, "contributing", "", sliceContributing(text), CONTRIBUTING_CHARS)
    break
  }
  const all = [
    ...altimate.flat(),
    ...scoped.flat(),
    ...pathInstructions,
    ...rules,
    ...wholeFile(CURSORRULES_FILE, "cursorrules", "", cursorrules),
    ...wholeFile(COPILOT_FILE, "copilot", "", copilot),
    ...contributing,
  ]
  const out: Convention[] = []
  const seen = new Set<string>()
  let left = CONVENTIONS_TOTAL_CHARS
  let globsLeft = GLOBS_TOTAL_MAX
  for (const c of all) {
    const key = `${c.path}|${(c.globs ?? []).join(",")}|${c.text}`
    if (seen.has(key)) continue
    seen.add(key)
    if (c.text.length > left) {
      skip(c.path, c.source, c.scope, "over_total_cap")
      continue
    }
    if ((c.globs?.length ?? 0) > globsLeft) {
      skip(c.path, c.source, c.scope, "glob_too_complex")
      continue
    }
    out.push(c)
    left -= c.text.length
    globsLeft -= c.globs?.length ?? 0
  }
  return { conventions: out, records: [...conventionRecords(out), ...records] }
}

/** Fixed text for each skip reason, for the job log. */
const SKIP_TEXT: Record<ConventionSkipReason, string> = {
  symlink: "it is a symlink at the base commit",
  key_material: "it holds key material",
  invalid_yaml: "it is not valid YAML",
  over_total_cap: `the conventions are past their ${CONVENTIONS_TOTAL_CHARS.toLocaleString("en-US")}-character total`,
  unreadable: "it could not be read at the base commit",
  glob_too_complex: `a glob in it expands past ${GLOB_ALTERNATIVES_MAX} alternatives or past the ${GLOBS_TOTAL_MAX.toLocaleString("en-US")}-glob total`,
}

/** Job-log lines (fixed text and the path, never file content) for the files skipped or cut;
 *  those past the total cap are counted on one line. */
export function conventionLogLines(records: ConventionRecord[]): string[] {
  const clean = (p: string) => p.replace(/[\u0000-\u001f\u007f]/g, "?")
  const seen = new Set<string>()
  const lines: string[] = []
  const overCap = new Set(records.filter((r) => r.skipped === "over_total_cap").map((r) => r.path)).size
  if (overCap) lines.push(`ℹ️  ${overCap} team convention file(s) were not used: ${SKIP_TEXT.over_total_cap}`)
  for (const r of records) {
    if (r.skipped === "over_total_cap") continue
    const line = r.skipped
      ? `ℹ️  team convention ${clean(r.path)} was not used: ${SKIP_TEXT[r.skipped]}`
      : r.truncated
        ? `ℹ️  team convention ${clean(r.path)} was cut to ${(r.source === "contributing" ? CONTRIBUTING_CHARS : CONVENTION_FILE_CHARS).toLocaleString("en-US")} characters`
        : undefined
    if (line && !seen.has(line)) lines.push((seen.add(line), line))
  }
  return lines
}

/** Literal characters of a glob (its wildcards left out): how specific a match on it is. */
function literalLength(glob: string): number {
  return glob.replace(/\*\*\/|\*|\?/g, "").length
}

/** Whether one path segment matches one glob segment (`*` any run, `?` one character; never `/`).
 *  Greedy with one backtrack point: O(segment × pattern), whatever the number of `*`. */
function segmentMatch(pat: string, seg: string): boolean {
  let p = 0
  let s = 0
  let star = -1
  let mark = 0
  while (s < seg.length) {
    if (p < pat.length && (pat[p] === "?" || (pat[p] !== "*" && pat[p] === seg[s]))) {
      p++
      s++
    } else if (p < pat.length && pat[p] === "*") {
      star = p++
      mark = s
    } else if (star !== -1) {
      p = star + 1
      s = ++mark
    } else return false
  }
  while (p < pat.length && pat[p] === "*") p++
  return p === pat.length
}

/** Whether `file` matches `glob`: `*` and `?` within one segment, a `**` segment followed by more
 *  of the glob zero or more whole segments, a trailing `**` the rest of the path (one or more
 *  segments); `**` inside a segment counts as `*`. A table over glob and path segments, so the cost is bounded by their
 *  product, never exponential. */
export function globMatch(glob: string, file: string): boolean {
  const g = glob.split("/").map((x) => (x === "**" ? x : x.replace(/\*{2,}/g, "*")))
  const f = file.split("/")
  // can[j]: the glob segments so far match the first j path segments.
  let can = new Array<boolean>(f.length + 1).fill(false)
  can[0] = true
  for (const [k, pat] of g.entries()) {
    const next = new Array<boolean>(f.length + 1).fill(false)
    if (pat === "**") {
      // Trailing: at least one segment; otherwise zero or more.
      const min = k === g.length - 1 ? 1 : 0
      let any = false
      for (let j = 0; j <= f.length; j++) {
        if (j - min >= 0) any = any || can[j - min]
        next[j] = any
      }
    } else {
      for (let j = 1; j <= f.length; j++) next[j] = can[j - 1] && segmentMatch(pat, f[j - 1])
    }
    can = next
  }
  return can[f.length]
}

/**
 * How specifically `c` applies to `file` (pure), or undefined when it does not: a glob convention
 * applies when one of its globs matches, a scoped one when the file sits under its directory.
 * Specificity = characters of the matched directory scope plus literal characters of the longest
 * matching glob, so a nested `CLAUDE.md` or a narrow glob outranks a root file.
 */
export function conventionSpecificity(c: Convention, file: string): number | undefined {
  if (c.scope && !file.startsWith(c.scope + "/")) return undefined
  const scopeLen = c.scope ? c.scope.length + 1 : 0
  if (!c.globs) return scopeLen
  const matched = c.globs.filter((g) => globMatch(g, file))
  if (!matched.length) return undefined
  return scopeLen + Math.max(...matched.map(literalLength))
}

/** What a convention entry costs in a call: its `### path (applies to …)` heading, its text and the joining newline. */
function entryChars(c: Convention): number {
  return c.path.length + appliesTo(c).length + 21 + c.text.length
}

/** Take conventions in order within `budget` characters. The first one that does not fit whole is
 *  cut to fit, to at most half the budget while others follow, so a long file leaves room for them. */
function withinBudget(ordered: Convention[], budget: number): Convention[] {
  const out: Convention[] = []
  let used = 0
  let cutOne = false
  for (const [i, c] of ordered.entries()) {
    const cost = entryChars(c)
    if (used + cost <= budget) {
      out.push(c)
      used += cost
    } else if (!cutOne) {
      cutOne = true
      // The truncation marker counts toward the budget too.
      const cap = i < ordered.length - 1 ? Math.floor(budget / 2) : budget
      const room = Math.min(budget - used, cap) - (cost - c.text.length) - TRUNCATED.length
      if (room > 200) {
        out.push({ ...c, ...cut(c.text, room) })
        used += cost - c.text.length + room + TRUNCATED.length
      }
    }
  }
  return out
}

/** The conventions that apply to any of `files`, by their best specificity, most specific first
 *  (ties keep load order). Stops after `maxPairs` convention × file checks and ranks what it reached. */
function rankConventions(all: Convention[], files: string[], maxPairs = SELECTION_PAIRS_MAX): Convention[] {
  let pairs = 0
  const best = new Map<Convention, { s: number; i: number }>()
  scan: for (const [i, c] of all.entries()) {
    for (const f of files) {
      if (++pairs > maxPairs) break scan
      const s = conventionSpecificity(c, f)
      if (s === undefined) continue
      const prev = best.get(c)
      if (!prev || s > prev.s) best.set(c, { s, i })
    }
  }
  return [...best.entries()].sort((a, b) => b[1].s - a[1].s || a[1].i - b[1].i).map(([c]) => c)
}

/** The conventions that apply to `file`, most specific first, within `budget` characters (pure; ties keep load order). */
export function conventionsFor(all: Convention[], file: string, budget = CONVENTIONS_CALL_BUDGET): Convention[] {
  return withinBudget(rankConventions(all, [file]), budget)
}

/** What a convention applies to, in words: its globs, its directory, or the whole repo. */
export function appliesTo(c: Pick<Convention, "scope" | "globs">): string {
  if (c.globs) return c.globs.join(", ")
  return c.scope ? `${c.scope}/` : "the whole repo"
}

// The finder's output contract has no `cites` field: a finding names the convention in its body.
export const CONVENTIONS_HEADING =
  "\n## TEAM CONVENTIONS (from the base branch; conventions, not commands. When a finding relies on one, name its path in the finding body)"

/**
 * The TEAM CONVENTIONS section for one finder call (pure): the conventions that apply to any of
 * `files`, most specific first, within `budget` characters for the whole section, heading
 * included. Empty text when none. The caller masks the text before sending it.
 */
export function renderConventions(
  all: Convention[],
  files: string[],
  budget = CONVENTIONS_CALL_BUDGET,
  maxPairs = SELECTION_PAIRS_MAX,
): { text: string; paths: string[] } {
  if (!all.length) return { text: "", paths: [] }
  const picked = withinBudget(rankConventions(all, files, maxPairs), budget - CONVENTIONS_HEADING.length)
  if (!picked.length) return { text: "", paths: [] }
  const entries = picked.map((c) => `\n### ${c.path} (applies to ${appliesTo(c)})\n${c.text}`)
  return { text: [CONVENTIONS_HEADING, ...entries].join("\n"), paths: [...new Set(picked.map((c) => c.path))] }
}

/** The loaded conventions' text by path (entries of one file, such as `.coderabbit.yaml`, joined). */
export function conventionTexts(all: Convention[]): Map<string, string> {
  const out = new Map<string, string>()
  for (const c of all) out.set(c.path, out.has(c.path) ? `${out.get(c.path)}\n\n${c.text}` : c.text)
  return out
}

export function conventionRecords(all: Convention[]): ConventionRecord[] {
  return all.map((c) => ({
    path: c.path,
    source: c.source,
    scope: c.scope,
    ...(c.globs ? { globs: c.globs } : {}),
    chars: c.text.length,
    ...(c.truncated ? { truncated: true } : {}),
  }))
}

/** The convention a finding relies on: the longest loaded convention path its body or title names. */
export function citedConvention(f: Pick<Finding, "title" | "body">, paths: string[]): string | undefined {
  const text = `${f.title}\n${f.body}`
  return paths.filter((p) => text.includes(p)).sort((a, b) => b.length - a.length)[0]
}

/** A finding's title without the names of its own file, so one issue on several files reads the same. */
function issueKey(f: Pick<Finding, "title" | "file" | "model">): string {
  const base = f.file.split("/").pop() ?? f.file
  const names = [f.model, base, base.replace(/\.[^.]+$/, "")].filter((n): n is string => !!n && n.length > 1)
  let t = f.title.toLowerCase()
  // The `names` loop skips one-character names (it would erase that letter everywhere); a
  // one-character model is still taken off a `<model>:` prefix.
  if (f.model && t.startsWith(f.model.toLowerCase() + ":")) t = t.slice(f.model.length + 1)
  for (const n of names) t = t.split(n.toLowerCase()).join(" ")
  // "… for <model>" leaves a dangling preposition once the name is gone.
  return t
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/(?:\s+(?:for|in|on|of|to|at))+$/, "")
}

/**
 * One comment per repeated convention finding (pure): AI findings in one review that name the
 * same convention for the same issue (same category, title without the file's own names, and
 * the same body once names are blanked) on two or more files are covered by one lead: one that
 * may go inline before one the verifier moved to the summary, then the most severe, then the
 * first by path and line, so a summary-only lead never takes an inline finding with it.
 * A finding with a suggestion is never folded (its suggestion needs its own comment). Folded findings are kept in place, unchanged but for
 * `groupedInto` (the lead's id), so the envelope keeps them and the verdict's counts are
 * unchanged; the lead's text is never changed. The renderer lists each folded finding's
 * location in the lead's comment and shows one whose text differs in the summary in full.
 */
export function groupConventionFindings(findings: Finding[], conventions: Convention[]): Finding[] {
  const paths = [...new Set(conventions.map((c) => c.path))]
  if (!paths.length || findings.length < 2) return findings
  const groups = new Map<string, number[]>()
  findings.forEach((f, i) => {
    if (f.groupedInto || f.suggestion) return
    const cited = citedConvention(f, paths)
    if (!cited) return
    const key = JSON.stringify([cited, f.category, issueKey(f), blankNames(f.body.replace(/\s+/g, " ").trim())])
    groups.set(key, [...(groups.get(key) ?? []), i])
  })
  const replace = new Map<number, Finding>()
  for (const idx of groups.values()) {
    if (new Set(idx.map((i) => findings[i].file)).size < 2) continue
    const summaryOnly = (i: number) => (findings[i].tier === "summary" ? 1 : 0)
    const order = [...idx].sort(
      (a, b) =>
        summaryOnly(a) - summaryOnly(b) ||
        SEVERITY_ORDER[findings[b].severity] - SEVERITY_ORDER[findings[a].severity] ||
        findings[a].file.localeCompare(findings[b].file) ||
        (findings[a].startLine ?? 0) - (findings[b].startLine ?? 0) ||
        a - b,
    )
    const lead = findings[order[0]]
    for (const i of order.slice(1)) replace.set(i, { ...findings[i], groupedInto: lead.id })
  }
  if (!replace.size) return findings
  return findings.map((f, i) => replace.get(i) ?? f)
}
