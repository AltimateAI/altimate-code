import { Hosted } from "@opencode-ai/core/flag/hosted"
import { execFile } from "node:child_process"
import { lstatSync } from "node:fs"
import path from "node:path"
import { promisify } from "node:util"
import { reportFailure } from "./failure"
import type { FailureCategory } from "./verdict"

/**
 * Opt-in: explicit column lists outside dbt (loaders, exports, reverse-ETL
 * configs) that must stay in step with a model's columns. A project names the
 * files and a regex whose first capture group holds the list in
 * `.altimate/review.yml`; the review then reports model columns a list is
 * missing, and list entries the model no longer selects. Off unless configured,
 * since no such convention is universal.
 */

export interface ConsumerColumnListConfig {
  /** Repository-relative glob of the files holding the lists. */
  files: string
  /** Regex whose first capture group is the column list. */
  pattern: string
  /** The model the lists mirror; omitted = files that mention the model by name. */
  model?: string
}

export interface ConsumerColumnList {
  path: string
  model?: string
  columns: string[]
  /** File text: a model it names away from the match leaves the list undecided. */
  content: string
  /** The match's own lines and one line either side. A model named only
   *  here, not on the match's own lines, leaves the list undecided. */
  context?: string
  /** The match's own lines (whole lines, so a dict key or call before it
   *  counts) without the captured list: a model named here owns the list. */
  own?: string
  /** 1-based line the match starts on. */
  line?: number
  /** The identifier the list is assigned to (`ORDERS_COLUMNS = [...]`), when one precedes it. */
  name?: string
}

const exec = promisify(execFile)
const IDENT = /^[A-Za-z_][A-Za-z0-9_$]*$/
/** The identifier a match is assigned to: the last `name =` / `name:` before it on its line. */
const ASSIGNED = /([A-Za-z_][A-Za-z0-9_.$-]*)["']?\s*(?::=|=|:)\s*$/

/** Whether a directory entry exists at `p`, itself (a symlink whose target is missing counts). */
function pathEntryExists(p: string): boolean {
  try {
    lstatSync(p)
    return true
  } catch {
    return false
  }
}

/** One column list per match of `pattern` in `content` (each lowercased and
 *  de-duplicated, with where it is), so two lists in one file are checked separately. */
export function findColumnLists(
  content: string,
  pattern: RegExp,
  /** The config entry names the model: an empty list there is a list. */
  opts: { model?: string } = {},
): Array<{ columns: string[]; line: number; name?: string; context: string; own: string }> {
  // `d` gives the capture's own offsets: an empty capture cannot be found by text.
  const flags = [...new Set(pattern.flags + "gd")].join("")
  const re = new RegExp(pattern.source, flags)
  const lines = content.split("\n")
  const out: Array<{ columns: string[]; line: number; name?: string; context: string; own: string }> = []
  for (const m of content.matchAll(re)) {
    const cols = new Set<string>()
    for (const token of (m[1] ?? "").split(/[,\s]+/)) {
      const name = token.replace(/^["'`]+|["'`]+$/g, "")
      if (IDENT.test(name)) cols.add(name.toLowerCase())
    }
    // A capture that holds something other than column names is skipped.
    if (!cols.size && (m[1] === undefined || m[1].replace(/[\s,]/g, "") !== "")) continue
    const start = m.index ?? 0
    // A match that ends with a line break (a YAML list form) ends on the line
    // before it: the next line is not the list's own.
    const matched = m[0].replace(/\r?\n+$/, "")
    const first = content.slice(0, start).split("\n").length
    const last = first + matched.split("\n").length - 1
    // The text before the capture group: `NAME = [` (the pattern's own prefix, or the line's).
    // `m[1]` is defined past the check above, and the `d` flag gives its offset.
    const capture = m[1]!
    const group = m.indices![1]![0]
    const lead = content.slice(content.lastIndexOf("\n", start - 1) + 1, group)
    const name = ASSIGNED.exec(lead.replace(/[\s\[({]+$/, ""))?.[1]
    // An empty list (`[]`) is a column list only when the entry names its model
    // or its identifier says so (`ORDERS_COLUMNS = []`); a broad pattern also
    // matches empty arrays that hold no columns (`orders = []`).
    if (!cols.size && !opts.model && !(name && LIST_SUFFIXES.has(words(name).at(-1) ?? ""))) continue
    const context = lines.slice(Math.max(0, first - 2), last + 1).join("\n")
    const lineStart = content.lastIndexOf("\n", start - 1) + 1
    const lineEndAt = content.indexOf("\n", start + matched.length)
    const lineEnd = lineEndAt < 0 ? content.length : lineEndAt
    const own = content.slice(lineStart, group) + content.slice(Math.min(group + capture.length, lineEnd), lineEnd)
    out.push({ columns: [...cols], line: first, name, context, own })
  }
  return out
}

/** The column lists `pattern` matches in `content`. */
export function extractColumnLists(content: string, pattern: RegExp): string[][] {
  return findColumnLists(content, pattern).map((l) => l.columns)
}

/** Lowercased words of an identifier, split at `_` and at case changes
 *  (`FctOrdersCols` → fct, orders, cols). */
const words = (text: string) =>
  text
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)

/** The one word an identifier may add after a model's name and still name it. */
const LIST_SUFFIXES = new Set(["columns", "cols", "column", "fields", "field", "names", "list", "keys", "schema", "select"])

/** Whether identifier `name` names `model`: exactly the model's words, plus at
 *  most one suffix from a closed set (`ORDERS_COLUMNS`, `fctOrdersCols`,
 *  `FCT_ORDERS`; not `STG_ORDERS_COLUMNS` or `FCT_ORDERS_DAILY_COLUMNS`). */
export function identifierNamesModel(name: string | undefined, model: string): boolean {
  if (!name) return false
  const want = words(model)
  const have = words(name)
  if (!want.length || have.length < want.length || have.length > want.length + 1) return false
  if (!want.every((w, j) => have[j] === w)) return false
  return have.length === want.length || LIST_SUFFIXES.has(have[want.length])
}

/** Whether `text` holds `model` as a whole identifier (`_`, letters and digits
 *  are word characters, so `stg_orders` does not name `orders`). */
export function mentionsModel(text: string | undefined, model: string): boolean {
  if (!text) return false
  return new RegExp(`(?<![A-Za-z0-9_$])${model.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9_$])`, "i").test(text)
}

/**
 * Whether a list belongs to `model`. An explicit `model` decides. Otherwise
 * the list is the model's when its identifier names it (`identifierNamesModel`)
 * or its own lines hold the model as a whole identifier (a dict key or call
 * argument); when another list in the same file (`sameFile`) is the one that
 * names it, this list is not. A model mentioned only on a neighbouring line or
 * elsewhere in the file leaves the list undecided (`undefined`: the caller
 * abstains); a file that never mentions it means no.
 */
export function listMirrorsModel(list: ConsumerColumnList, model: string, sameFile: ConsumerColumnList[] = []): boolean | undefined {
  if (list.model) return list.model.toLowerCase() === model.toLowerCase()
  const owns = (l: ConsumerColumnList) => !l.model && (identifierNamesModel(l.name, model) || mentionsModel(l.own, model))
  if (owns(list)) return true
  if (sameFile.some((l) => l !== list && l.path === list.path && owns(l))) return false
  return mentionsModel(list.context, model) || mentionsModel(list.content, model) ? undefined : false
}

/** How a list is named in a comment: its identifier, else its line; with the
 *  line too when another list in `sameFile` has the same identifier. */
export function listLabel(list: ConsumerColumnList, sameFile: ConsumerColumnList[] = []): string | undefined {
  if (!list.name) return list.line ? `line ${list.line}` : undefined
  const repeated = sameFile.some((l) => l !== list && l.path === list.path && l.name === list.name)
  return repeated && list.line ? `${list.name} (line ${list.line})` : list.name
}

/** A stable id for a list within its file, for a finding's fingerprint: its
 *  identifier, with its position among same-named lists in the file when the
 *  identifier repeats or is missing. No line number, so an edit above it does
 *  not change the id. */
export function listKey(list: ConsumerColumnList, sameFile: ConsumerColumnList[] = []): string {
  const peers = sameFile.filter((l) => l.path === list.path && l.name === list.name)
  const at = peers.indexOf(list)
  return peers.length > 1 || !list.name ? `${list.name ?? ""}#${at < 0 ? 0 : at}` : list.name
}

/**
 * Lists the base had that the head no longer yields (the file removed, or
 * edited so the pattern stops matching): a PR could otherwise switch a list
 * off unnoticed. A base list is kept by, in this order: a list in the same
 * file under the same identifier (the same columns first; an edited one is
 * checked by the lanes), then a list in the same file with the same columns
 * (`load([...])` rewritten as `COLS = [...]`), then one in another file with
 * the same columns (a moved file). Each head list is used once.
 */
export function droppedLists(base: ConsumerColumnList[], head: ConsumerColumnList[]): Array<{ path: string; reason: string }> {
  const left = [...head]
  const key = (l: ConsumerColumnList) => [...l.columns].sort().join(",")
  const take = (match: (h: ConsumerColumnList) => boolean) => {
    const i = left.findIndex(match)
    if (i < 0) return false
    left.splice(i, 1)
    return true
  }
  // An unnamed list (`load("orders", [...])`) is known by the text of its own
  // lines around the list, never by its file alone.
  const same = (l: ConsumerColumnList, h: ConsumerColumnList) =>
    h.path === l.path && (l.name ? h.name === l.name : !h.name && h.own !== undefined && h.own === l.own)
  // Lists of different models never stand in for each other: the configured model, and the
  // identifiers when both lists have one, must agree (a moved file keeps both).
  const owner = (l: ConsumerColumnList, h: ConsumerColumnList) =>
    (l.model ?? "").toLowerCase() === (h.model ?? "").toLowerCase() &&
    (!l.name || !h.name || l.name.toLowerCase() === h.name.toLowerCase())
  const passes: Array<(l: ConsumerColumnList) => (h: ConsumerColumnList) => boolean> = [
    (l) => (h) => same(l, h) && key(h) === key(l),
    (l) => (h) => same(l, h),
    (l) => (h) => h.path === l.path && key(h) === key(l) && owner(l, h),
    (l) => (h) => key(h) === key(l) && owner(l, h),
  ]
  let remaining = base
  for (const pass of passes) remaining = remaining.filter((l) => !take(pass(l)))
  return remaining.map((l) => ({
    path: l.path,
    reason: `consumerColumnLists: column list ${listLabel(l, base) ?? "in this file"} is no longer found at the head, so it is not checked`,
  }))
}

/** The configured lists, and what kept some of them from being checked. */
export interface ConsumerListLoad {
  lists: ConsumerColumnList[]
  /** Lookups that failed (listing files, reading a list file), one per kind
   *  with the first reason: the lists they would have found were not checked.
   *  The reason is a fixed sentence; the error itself is in the job log. */
  errors: Array<{ method: string; reason: string; count: number; category: FailureCategory }>
  /** Configured entries whose pattern selects no list (invalid regex, or no
   *  capture group): a policy mistake to report, never a failed run. The policy
   *  comes from the base branch, so a failed run could not approve the PR that
   *  fixes the pattern. */
  invalid: string[]
  /** Lists the base had that the head no longer yields, or why that could not
   *  be checked: listed, never blocking. */
  dropped?: Array<{ path: string; reason: string }>
}

/** A configured glob as git's pathspec read it: a leading `./` is dropped, and
 *  a value with no glob characters names a file or a directory. */
function globMatcher(files: string): (path: string) => boolean {
  const spec = files.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "")
  // `.` (or an empty spec) is the repository root to git: every path.
  if (spec === "." || spec === "") return () => true
  if (!/[*?[\]{}]/.test(spec)) return (p) => p === spec || p.startsWith(`${spec}/`)
  const glob = new Bun.Glob(spec)
  return (p) => glob.match(p)
}

/** Regular files at `head` (or in the index): a submodule (gitlink, mode
 *  160000) is not a file of this repository and cannot be read as one. */
async function listBlobs(gitRoot: string, head?: string): Promise<string[]> {
  const args = head ? ["ls-tree", "-r", "-z", head] : ["ls-files", "-z", "-s"]
  const { stdout } = await exec("git", args, { cwd: gitRoot, maxBuffer: 64 * 1024 * 1024, env: Hosted.toolEnv() })
  const out: string[] = []
  for (const entry of stdout.split("\0")) {
    const tab = entry.indexOf("\t")
    if (tab < 0) continue
    // ls-tree: `<mode> <type> <object>\t<path>`; ls-files -s: `<mode> <object> <stage>\t<path>`.
    const mode = entry.slice(0, entry.indexOf(" "))
    if (mode !== "160000") out.push(entry.slice(tab + 1))
  }
  return out
}

/**
 * Read the configured lists at the head (`head` ref, or the working tree).
 * Nothing is skipped silently: a failed lookup is returned in `errors`, an
 * unusable pattern in `invalid`. Reasons are fixed sentences: a git or file
 * system error goes to the job log through `reportFailure`, never into them.
 */
/** A list file larger than this is not scanned: a configured pattern can take time that grows
 *  with the square of the text it scans. */
export const CONSUMER_LIST_FILE_MAX_CHARS = 128_000
/** All list files of one side are scanned within this time; the rest are not scanned. */
export const CONSUMER_LIST_SCAN_MS = 20_000

export async function loadConsumerLists(opts: {
  configs: ConsumerColumnListConfig[]
  gitRoot: string
  head?: string
  read: (repoRelPath: string) => Promise<string | undefined>
  /** Which side of the PR is read, for the job log. */
  side?: "head" | "base"
  /** Overrides for tests. */
  maxChars?: number
  scanMs?: number
}): Promise<ConsumerListLoad> {
  const maxChars = opts.maxChars ?? CONSUMER_LIST_FILE_MAX_CHARS
  const deadline = Date.now() + (opts.scanMs ?? CONSUMER_LIST_SCAN_MS)
  const lists: ConsumerColumnList[] = []
  const invalid: string[] = []
  const side = opts.side ?? "head"
  const failures = new Map<string, { reason: string; count: number }>()
  /** Log the error with its facts; keep a fixed reason (the first per method). */
  const fail = (method: string, reason: string, err: unknown, path?: string) => {
    reportFailure("file_unreadable", { check: method, side, ...(path ? { path } : {}) }, err)
    // The base's failures are their own entries: both sides hold back approval.
    const key = side === "base" ? method.replace("consumerColumnLists.", "consumerColumnLists.base.") : method
    const prev = failures.get(key)
    failures.set(key, { reason: prev?.reason ?? (side === "base" ? `${reason} (base)` : reason), count: (prev?.count ?? 0) + 1 })
  }
  // Every entry lists the same files: run git once. `git ls-tree` rejects
  // `:(glob)` pathspec magic, so the glob is matched here, the same way for the
  // head ref and the working tree.
  let listed: Promise<string[]> | undefined
  const listFiles = () => (listed ??= listBlobs(opts.gitRoot, opts.head))
  // Entries are named by position: a pattern or glob is not quoted in public output.
  for (const [i, cfg] of opts.configs.entries()) {
    const entry = `entry ${i + 1}`
    let re: RegExp
    try {
      re = new RegExp(cfg.pattern, "g")
    } catch {
      invalid.push(`${entry}: the pattern is not a valid regular expression`)
      continue
    }
    // The compiled pattern's own group count (`x|` matches the empty string, one slot per
    // group): a `(` in a character class or escaped is not a group, a named group is.
    if (new RegExp(`${cfg.pattern}|`).exec("")!.length < 2) {
      invalid.push(`${entry}: the pattern has no capture group, so it selects no list`)
      continue
    }
    const matches = globMatcher(cfg.files)
    let files: string[]
    try {
      files = (await listFiles()).filter(matches)
    } catch (e) {
      fail("consumerColumnLists.listFiles", "the repository's files could not be listed, so no list was checked; see the job log", e)
      continue
    }
    if (!files.length) invalid.push(`${entry}: the files pattern matches no file`)
    // Files over the size cap or past the scan budget: the check abstains on them (listed).
    let oversized = 0
    let late = 0
    for (const file of files) {
      if (Date.now() > deadline) {
        late++
        continue
      }
      let content: string | undefined
      let readError: unknown
      try {
        content = await opts.read(file)
      } catch (e) {
        readError = e
      }
      // The working tree is listed from the index: a tracked file deleted on
      // disk is not at the head, not unreadable.
      if (content === undefined && !opts.head && readError === undefined && !pathEntryExists(path.join(opts.gitRoot, file))) continue
      if (content === undefined) {
        // The path is the PR author's: a fixed sentence here, the path in the job log only.
        fail("consumerColumnLists.read", "a list file could not be read, so its lists were not checked; see the job log", readError, file)
        continue
      }
      if (content.length > maxChars) {
        oversized++
        continue
      }
      for (const l of findColumnLists(content, re, { model: cfg.model })) lists.push({ path: file, model: cfg.model, content, ...l })
    }
    if (oversized)
      invalid.push(`${entry}: ${oversized} matched file(s) over ${Math.round(maxChars / 1000)} KB were not scanned, so their lists were not checked`)
    if (late) invalid.push(`${entry}: ${late} matched file(s) were not scanned within the time budget, so their lists were not checked`)
  }
  const errors = [...failures].map(([method, f]) => ({ method, ...f, category: "file_unreadable" as const }))
  return { lists, errors, invalid }
}
