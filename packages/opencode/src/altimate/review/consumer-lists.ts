import { execFile } from "node:child_process"
import { promisify } from "node:util"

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
  /** File text, to match lists to models by name when `model` is omitted. */
  content: string
}

const exec = promisify(execFile)
const IDENT = /^[A-Za-z_][A-Za-z0-9_$]*$/

/** One column list per match of `pattern` in `content` (each lowercased and
 *  de-duplicated), so two lists in one file are checked separately. */
export function extractColumnLists(content: string, pattern: RegExp): string[][] {
  const flags = pattern.flags.includes("g") ? pattern.flags : pattern.flags + "g"
  const re = new RegExp(pattern.source, flags)
  const lists: string[][] = []
  for (const m of content.matchAll(re)) {
    const out = new Set<string>()
    for (const token of (m[1] ?? "").split(/[,\s]+/)) {
      const name = token.replace(/^["'`]+|["'`]+$/g, "")
      if (IDENT.test(name)) out.add(name.toLowerCase())
    }
    // An explicitly empty list (`COLUMNS = []`) is a list too; a capture with no identifier in it is not.
    if (out.size || (m[1] !== undefined && !m[1].trim())) lists.push([...out])
  }
  return lists
}

/** Column names from every match of `pattern` in `content` (lowercased, de-duplicated). */
export function extractColumnList(content: string, pattern: RegExp): string[] {
  return [...new Set(extractColumnLists(content, pattern).flat())]
}

/** True when a list belongs to `model`: named explicitly, or the file mentions the model. */
export function listMirrorsModel(list: ConsumerColumnList, model: string): boolean {
  if (list.model) return list.model.toLowerCase() === model.toLowerCase()
  return new RegExp(`\\b${model.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(list.content)
}

/**
 * Read the configured lists at the head (`head` ref, or the working tree).
 * An invalid pattern is reported on stderr and skipped, never fatal.
 */
export async function loadConsumerLists(opts: {
  configs: ConsumerColumnListConfig[]
  gitRoot: string
  head?: string
  read: (repoRelPath: string) => Promise<string | undefined>
}): Promise<ConsumerColumnList[]> {
  const out: ConsumerColumnList[] = []
  for (const cfg of opts.configs) {
    let re: RegExp
    try {
      re = new RegExp(cfg.pattern, "g")
    } catch (e) {
      process.stderr.write(`⚠️  consumerColumnLists: invalid pattern ${JSON.stringify(cfg.pattern)} (${String(e)}); skipped.\n`)
      continue
    }
    // A plain `(` or a named `(?<name>` group captures; `(?:`, `(?=`, `(?<=` … do not.
    if (!/\((?!\?)|\(\?<(?![=!])/.test(cfg.pattern.replace(/\\./g, "")))
      process.stderr.write(
        `⚠️  consumerColumnLists: pattern ${JSON.stringify(cfg.pattern)} has no capture group; it matches no list.\n`,
      )
    // `git ls-tree` rejects `:(glob)` pathspec magic, so list every file and
    // match the glob here, the same way for the head ref and the working tree.
    // The working tree includes untracked, non-ignored files: a loader added but not yet staged.
    const args = opts.head
      ? ["ls-tree", "-r", "-z", "--name-only", opts.head]
      : ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]
    const glob = new Bun.Glob(cfg.files)
    let files: string[] = []
    try {
      files = (await exec("git", args, { cwd: opts.gitRoot, maxBuffer: 64 * 1024 * 1024 })).stdout
        .split("\0")
        .filter((f) => f && glob.match(f))
    } catch (e) {
      process.stderr.write(
        `⚠️  consumerColumnLists: could not list files for ${JSON.stringify(cfg.files)} (${String(e).split("\n")[0]}); skipped.\n`,
      )
      files = []
    }
    for (const file of files) {
      const content = await opts.read(file)
      if (!content) continue
      for (const columns of extractColumnLists(content, re)) out.push({ path: file, model: cfg.model, columns, content })
    }
  }
  return out
}
