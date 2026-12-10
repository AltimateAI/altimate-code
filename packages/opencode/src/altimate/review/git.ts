import { Hosted } from "@opencode-ai/core/flag/hosted"
import { execFile, spawn } from "node:child_process"
import { promisify } from "node:util"
import { promises as fs } from "node:fs"
import path from "node:path"
import type { ChangedFile } from "./diff-filter"
import { reportFailure } from "./failure"

/**
 * Git helpers for the review pipeline. Produces the ChangedFile[] for a PR
 * (base..head) and a content resolver for old/new file versions, used by both
 * the dbt_pr_review tool and the `altimate review` CLI command.
 */

const exec = promisify(execFile)

/** The environment git runs with here: its messages in English (`LC_ALL=C`), since some are
 *  matched (`showAtRef`), and the rest of the caller's environment as it is now. */
export const gitEnv = (): NodeJS.ProcessEnv => Hosted.toolEnv({ ...process.env, LC_ALL: "C" })

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await exec("git", args, { cwd, maxBuffer: 64 * 1024 * 1024, env: gitEnv() })
  return stdout
}

/** Bound on one network `git fetch`: a stalled remote fails over to the
 *  "target branch not available" error instead of hanging the review. */
const FETCH_TIMEOUT_MS = 60_000

/** The tail of a fetch's stderr that is kept for its error. */
const STDERR_TAIL = 4096

/** Message of a fetch that ran out of time; kept in the "not available" error. */
const FETCH_TIMED_OUT = "git fetch timed out"
const timedOut = (e: unknown) => e instanceof Error && e.message.startsWith(FETCH_TIMED_OUT)

/** A fetch stopped by SIGINT or SIGTERM: the run is being cancelled, so no
 *  caller may retry or carry on with another fetch. */
export class FetchInterrupted extends Error {
  constructor(readonly signal: NodeJS.Signals) {
    super(`git fetch interrupted by ${signal}`)
    this.name = "FetchInterrupted"
  }
}

/** A failed fetch for the "not available locally" error: a category and its
 *  fixed text (`git fetch timed out after N s`, `git fetch failed (exit code
 *  N)`). The detail goes to the job log: git's `fatal:` line (`fatal: …
 *  Permission denied`), else its last complete line (the kept stderr is a
 *  tail, so its first line can be cut). */
function fetchFailure(e: unknown): Error {
  if (timedOut(e)) {
    const seconds = Number(/after ([\d.]+) s/.exec((e as Error).message)?.[1])
    return new Error(reportFailure("git_fetch_timeout", Number.isFinite(seconds) ? { seconds } : {}).message)
  }
  const stderr = String((e as { stderr?: unknown })?.stderr ?? "")
  const lines = stderr.split("\n").map((l) => l.trim())
  const complete = (stderr.length >= STDERR_TAIL ? lines.slice(1) : lines).filter(Boolean)
  const line =
    complete.find((l) => l.startsWith("fatal:")) ?? complete.at(-1) ?? (e instanceof Error ? e.message : String(e))
  const exitCode = (e as { exitCode?: unknown })?.exitCode
  const code = typeof exitCode === "number" ? String(exitCode) : undefined
  return new Error(reportFailure("git_fetch_failed", code ? { code } : {}, line).message)
}
const WINDOWS = process.platform === "win32"

/** A network `git fetch` that never prompts for credentials (a credential
 *  helper on a self-hosted runner would wait forever) and gives up after
 *  `timeoutMs`. On POSIX git runs in its own process group, killed whole on
 *  timeout: killing git alone leaves its remote helper running. Windows has no
 *  process groups here (and `detached` would open a console), so git alone is
 *  killed. Settling on the timer rather than on `close` covers a helper that
 *  still holds the output pipe. */
function gitFetch(args: string[], cwd: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd,
      detached: !WINDOWS,
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
      env: Hosted.toolEnv({ ...gitEnv(), GIT_TERMINAL_PROMPT: "0" }),
    })
    const killGroup = () => {
      try {
        if (WINDOWS) throw new Error("no process groups")
        process.kill(-child.pid!, "SIGKILL")
      } catch {
        child.kill("SIGKILL")
      }
    }
    // The fetch runs in its own process group, which a Ctrl-C to this process
    // does not reach: kill it when this process exits or is told to stop. A
    // signal is then re-raised when no other handler is left, so this process
    // still ends as it would have.
    const onExit = () => killGroup()
    const onSignal = (signal: NodeJS.Signals) => {
      killGroup()
      settle()
      // Settle now: with another handler keeping this process alive, the
      // caller must not wait on a child that may never report closing.
      reject(new FetchInterrupted(signal))
      if (process.listenerCount(signal) === 0) process.kill(process.pid, signal)
    }
    process.once("exit", onExit)
    process.once("SIGINT", onSignal)
    process.once("SIGTERM", onSignal)
    let settled = false
    function settle() {
      if (settled) return
      settled = true
      clearTimeout(timer)
      process.removeListener("exit", onExit)
      process.removeListener("SIGINT", onSignal)
      process.removeListener("SIGTERM", onSignal)
    }
    let stderr = ""
    child.stderr.on("data", (chunk) => (stderr = (stderr + chunk).slice(-STDERR_TAIL)))
    const timer = setTimeout(() => {
      killGroup()
      settle()
      reject(new Error(`${FETCH_TIMED_OUT} after ${timeoutMs / 1000} s`))
    }, timeoutMs)
    child.on("error", (err) => {
      settle()
      reject(err)
    })
    child.on("close", (code) => {
      settle()
      if (code === 0) resolve()
      else reject(Object.assign(new Error(`git ${args.join(" ")} failed: ${stderr.trim()}`), { stderr, exitCode: code }))
    })
  })
}

function parseStatus(code: string): ChangedFile["status"] {
  if (code.startsWith("A")) return "added"
  if (code.startsWith("D")) return "deleted"
  if (code.startsWith("R")) return "renamed"
  return "modified"
}

/** Rename similarity from a `--name-status` code such as `R087`; undefined otherwise. */
function parseSimilarity(code: string): number | undefined {
  const m = /^R(\d{1,3})$/.exec(code)
  return m ? Number(m[1]) : undefined
}

export interface CollectOptions {
  base: string
  /** Omit to diff against the working tree. */
  head?: string
  cwd: string
}

/** Collect changed files between base and head (or working tree).
 *
 *  `base` should be the merge-base SHA (see `resolveReviewBase`), so the
 *  two-dot working-tree diff and the three-dot `base...head` diff mean the same
 *  thing: only what the PR changed, never commits the target branch gained
 *  after the PR branched. */
export async function collectChangedFiles(opts: CollectOptions): Promise<ChangedFile[]> {
  const range = opts.head ? [`${opts.base}...${opts.head}`] : [opts.base]
  // `-z`: NUL-separated fields with raw paths. Without it git C-quotes paths
  // holding non-ASCII bytes, tabs or quotes ("models/caf\303\251/x.sql"),
  // and the quoted form matches no file or project root.
  const nameStatus = await git(["diff", "--name-status", "-z", "-M", ...range], opts.cwd)

  // Parse the name-status records first, then fetch per-file hunk diffs
  // concurrently — a large PR must not spawn N serial git processes.
  const entries: Array<{ status: ChangedFile["status"]; newPath: string; oldPath?: string; similarity?: number }> = []
  const fields = nameStatus.split("\0")
  for (let i = 0; i < fields.length; ) {
    const code = fields[i++]
    if (!code) continue
    const status = parseStatus(code)
    // Renames and copies carry two paths (old, new); every other status one.
    const twoPaths = code.startsWith("R") || code.startsWith("C")
    const oldPath = twoPaths ? fields[i++] : undefined
    const newPath = fields[i++]
    if (!newPath) continue
    entries.push({
      status,
      newPath,
      oldPath: status === "renamed" ? oldPath : undefined,
      similarity: status === "renamed" ? parseSimilarity(code) : undefined,
    })
  }

  return Promise.all(
    entries.map(async ({ status, newPath, oldPath, similarity }) => {
      // A rename's hunk diff must name BOTH paths: limiting the pathspec to the
      // new path hides the old one from git, so it cannot pair the rename and
      // reports every line as added.
      // `--name-status` paths are repo-root relative while git resolves a
      // pathspec against the cwd (the dbt project, often a subdirectory), so
      // anchor them at the top or the hunk diff comes back empty.
      const pathspec = (oldPath ? [oldPath, newPath] : [newPath]).map((p) => `:(top,literal)${p}`)
      let diff = ""
      try {
        diff = await git(["diff", "-M", ...range, "--", ...pathspec], opts.cwd)
      } catch {
        diff = ""
      }
      return { path: newPath, status, diff, oldPath, similarity } satisfies ChangedFile
    }),
  )
}

/** Read the given file only when its realpath sits inside the resolved root.
 *  Blocks the "tracked symlink escapes the root" class of attack — e.g. a
 *  `models/evil.sql → /etc/passwd` symlink that would otherwise leak external
 *  files into the review pipeline.
 *  Returns undefined when the target escapes, is missing, or realpath fails.
 *
 *  Exported for the compiled-SQL resolver in compiled.ts so both content
 *  paths go through the same containment check: one shared helper, so a
 *  future security tweak (Windows
 *  case-sensitivity, trailing separator) can't leave one call site
 *  behind. */
export async function safeReadInside(root: string, rel: string): Promise<string | undefined> {
  try {
    // Realpath both sides so a symlink IN the repo, or a repo checked out
    // under a symlinked path (`/var` → `/private/var` on macOS), still
    // compares apples to apples. Missing realpath calls on the target fail
    // fast into the catch (no read attempted).
    const rootReal = await fs.realpath(root)
    const targetReal = await fs.realpath(path.join(root, rel))
    // Ensure `targetReal` is inside `rootReal` using a separator-aware
    // startsWith check so `/repo-backup` doesn't count as inside `/repo`.
    const sep = path.sep
    if (targetReal !== rootReal && !targetReal.startsWith(rootReal + sep)) return undefined
    return await fs.readFile(targetReal, "utf8")
  } catch {
    return undefined
  }
}

/** Build a getContent(path, side) resolver over git refs / the working tree.
 *  `renames` maps a new path → its old path so the "old" side of a renamed file
 *  resolves from where it actually lived at `base` (not the post-rename path).
 *  `gitRoot` is the repository top-level (from `git rev-parse --show-toplevel`).
 *  When omitted, working-tree reads fall back to `opts.cwd`, which is only
 *  correct when the CLI is invoked from the repo root. */
export function makeContentResolver(opts: CollectOptions & { renames?: Map<string, string>; gitRoot?: string }) {
  return async (file: string, side: "old" | "new"): Promise<string | undefined> => {
    try {
      if (side === "old") {
        const oldFile = opts.renames?.get(file) ?? file
        return await git(["show", `${opts.base}:${oldFile}`], opts.cwd)
      }
      if (opts.head) {
        return await git(["show", `${opts.head}:${file}`], opts.cwd)
      }
      // File paths from `git diff --name-status` are repo-root relative,
      // NOT `opts.cwd` relative. When the CLI is invoked from a subdirectory
      // the naive `path.join(opts.cwd, file)` double-joins and fails ENOENT,
      // returning undefined and silently demoting downstream detectors to
      // the diff-only fallback. Root at the resolved git top-level when
      // supplied by the caller; fall back to `opts.cwd` when we couldn't
      // resolve it (non-git or bare-repo contexts). Reads are containment-
      // checked (symlink-safe) — see safeReadInside.
      const root = opts.gitRoot ?? opts.cwd
      return await safeReadInside(root, file)
    } catch {
      return undefined
    }
  }
}

/** Resolve the repository top-level (`git rev-parse --show-toplevel`).
 *  Used to root working-tree FS reads and existence checks at the repo root
 *  regardless of the caller's cwd. Returns undefined outside a git repo.
 *  Strips only the git-emitted terminator (`\r\n` or `\n`) rather than
 *  `trim()` — a path with legitimate leading/trailing whitespace stays
 *  intact. */
export async function gitRepoRoot(cwd: string): Promise<string | undefined> {
  try {
    const out = await git(["rev-parse", "--show-toplevel"], cwd)
    const root = out.replace(/[\r\n]+$/, "")
    return root || undefined
  } catch {
    return undefined
  }
}

/** Every tracked file at `ref` (default HEAD), repo-root relative; undefined when git can't list it
 *  (`onError` receives the error). */
export async function listFilesAt(cwd: string, ref?: string, onError?: (err: unknown) => void): Promise<string[] | undefined> {
  try {
    // -z: paths verbatim (no C-quoting of non-ASCII or special characters).
    const out = await git(["ls-tree", "-r", "-z", "--full-tree", "--name-only", ref || "HEAD"], cwd)
    return out.split("\0").filter(Boolean)
  } catch (err) {
    onError?.(err)
    return undefined
  }
}

/** The entries at `ref` among `paths` (exact repo-relative files, or directories listed
 *  recursively), with whether each is a symlink (mode 120000). `git ls-tree` matches paths
 *  literally (no globs), after `--`; asked `chunk` paths at a time, so it never lists the
 *  whole tree. Throws when git fails. */
export async function lsTreePaths(
  cwd: string,
  ref: string,
  paths: string[],
  chunk = 500,
): Promise<Array<{ path: string; symlink: boolean }>> {
  const out: Array<{ path: string; symlink: boolean }> = []
  for (let i = 0; i < paths.length; i += chunk) {
    // Literal pathspecs: a path from the PR named like pathspec magic (`:(icase)x/…`) is a path, not an option.
    const entries = (await git(["--literal-pathspecs", "ls-tree", "-r", "-z", "--full-tree", ref, "--", ...paths.slice(i, i + chunk)], cwd))
      .split("\0")
      .filter(Boolean)
    for (const e of entries) out.push({ path: e.slice(e.indexOf("\t") + 1), symlink: e.startsWith("120000 ") })
  }
  return out
}

/** Files in the index plus untracked, non-ignored files (the working tree), repo-root relative; undefined when git fails
 *  (`onError` receives the error). */
export async function listWorkingTreeFiles(cwd: string, onError?: (err: unknown) => void): Promise<string[] | undefined> {
  try {
    const out = await git(["ls-files", "-z", "--full-name", "--cached", "--others", "--exclude-standard", "--", ":(top)"], cwd)
    return out.split("\0").filter(Boolean)
  } catch (err) {
    onError?.(err)
    return undefined
  }
}

/** Matches of `pattern` (extended regex) under the repo-root-relative `pathspec`, as `ref:path:match` lines;
 *  undefined when git fails. With no `ref` it searches the working tree (tracked and untracked, non-ignored
 *  files) and the ref part of each line is empty (`:path:match`). */
export async function grepMatchesAt(cwd: string, ref: string | undefined, pattern: string, pathspec: string): Promise<string[] | undefined> {
  try {
    const where = ref ? [ref] : ["--untracked"]
    const out = await git(["grep", "--full-name", "-o", "-E", "-e", pattern, ...where, "--", `:(top)${pathspec}`], cwd)
    const lines = out.split("\n").filter(Boolean)
    return ref ? lines : lines.map((l) => ":" + l)
  } catch (e) {
    // git grep exits 1 when nothing matches
    return (e as { code?: number }).code === 1 ? [] : undefined
  }
}

/**
 * Fixed-string matches of `pattern` in tracked text files at `ref` (the working
 * tree when omitted) under the repo-root-relative `pathspecs`, at most
 * `maxHits`, bounded by a timeout. Never throws: no match returns `[]`; a git
 * failure or a timeout returns undefined, even with some hits, so a search that
 * did not finish never reads as complete.
 */
export async function grepFixedAt(
  gitRoot: string,
  ref: string | undefined,
  pattern: string,
  pathspecs: string[],
  opts: { maxHits?: number; timeoutMs?: number; literal?: boolean } = {},
): Promise<Array<{ path: string; line: number; text: string }> | undefined> {
  // No pathspec would search the whole repository.
  if (!pathspecs.length) return undefined
  const maxHits = opts.maxHits ?? 50
  // -z: NUL after the path and line number, and paths unquoted (git otherwise
  // C-quotes non-ASCII names, `"models/caf\303\251/x.yml"`), so callers see canonical paths.
  const args = ["grep", "-z", "-n", "-I", "-F", "--full-name", "-m", String(maxHits), "-e", pattern, ...(ref ? [ref] : []), "--"]
  args.push(...pathspecs.map((p) => `:(${opts.literal ? "top,literal" : "top"})${p}`))
  let out: string
  let failed = false
  try {
    out = (await exec("git", args, { cwd: gitRoot, timeout: opts.timeoutMs ?? 5_000, maxBuffer: 4 * 1024 * 1024, env: gitEnv() })).stdout
  } catch (e) {
    // git grep exits 1 when nothing matches; anything else (timeout, bad ref) is a failed search.
    const err = e as { stdout?: string; code?: number | string }
    out = err.stdout ?? ""
    failed = err.code !== 1
  }
  const hits: Array<{ path: string; line: number; text: string }> = []
  for (const row of out.split("\n")) {
    const rest = ref && row.startsWith(ref + ":") ? row.slice(ref.length + 1) : row
    const m = /^([^\0]+)\0(\d+)\0(.*)$/.exec(rest)
    if (!m) continue
    hits.push({ path: m[1], line: Number(m[2]), text: m[3].slice(0, 300) })
    if (hits.length >= maxHits) break
  }
  return failed ? undefined : hits
}

/**
 * `grepFixedAt` over exactly these repo-relative files (literal pathspecs, in
 * chunks so a large project stays under the argument limit), at most
 * `maxHits` in all. Undefined when any chunk failed.
 */
export async function grepFixedInFiles(
  gitRoot: string,
  ref: string | undefined,
  pattern: string,
  files: string[],
  opts: { maxHits?: number; timeoutMs?: number } = {},
): Promise<Array<{ path: string; line: number; text: string }> | undefined> {
  const maxHits = opts.maxHits ?? 50
  const hits: Array<{ path: string; line: number; text: string }> = []
  let failed = false
  for (let i = 0; i < files.length && hits.length < maxHits; i += 400) {
    const chunk = await grepFixedAt(gitRoot, ref, pattern, files.slice(i, i + 400), { ...opts, maxHits, literal: true })
    if (!chunk) failed = true
    else hits.push(...chunk.slice(0, maxHits - hits.length))
  }
  return failed ? undefined : hits
}

/** Whether a repo-relative path is a symlink or resolves through one (working tree). Names are
 *  compared in Unicode NFC: macOS can return a decomposed (NFD) name for a file git records composed. */
export async function isSymlinkInside(root: string, rel: string): Promise<boolean> {
  try {
    const rootReal = await fs.realpath(root)
    const real = await fs.realpath(path.join(root, rel))
    return real.normalize("NFC") !== path.join(rootReal, rel).normalize("NFC")
  } catch (err) {
    // A path that does not exist (a deleted file) is not a link unless one of its existing
    // parts is one (a dangling link); any other failure counts as a link, so nothing is sent.
    const code = (err as NodeJS.ErrnoException | undefined)?.code
    if (code !== "ENOENT" && code !== "ENOTDIR") return true
    const parts = rel.split("/").filter(Boolean)
    for (let i = 1; i <= parts.length; i++) {
      const st = await fs.lstat(path.join(root, ...parts.slice(0, i))).catch((e: NodeJS.ErrnoException) => e)
      if (st instanceof Error) return st.code !== "ENOENT" && st.code !== "ENOTDIR"
      if (st.isSymbolicLink()) return true
    }
    return true
  }
}

/** Whether a repo-relative path is a symlink, or sits under one, in the tree of `ref` (mode
 *  120000 on the path or any parent directory). A git failure counts as a symlink: the caller
 *  then withholds the file. */
export function symlinkAtRef(gitRoot: string, ref: string): (rel: string) => Promise<boolean> {
  const cache = new Map<string, Promise<boolean>>()
  return (rel) => {
    let hit = cache.get(rel)
    if (!hit) {
      const parts = rel.split("/").filter(Boolean)
      const prefixes = parts.map((_, i) => parts.slice(0, i + 1).join("/"))
      hit = git(["--literal-pathspecs", "ls-tree", "-z", "--full-tree", ref, "--", ...prefixes], gitRoot).then(
        (out) =>
          out
            .split("\0")
            .filter(Boolean)
            .some((e) => e.startsWith("120000 ") && prefixes.includes(e.slice(e.indexOf("\t") + 1))),
        () => true,
      )
      cache.set(rel, hit)
    }
    return hit
  }
}

/** Where the review's base came from, recorded on the verdict envelope. */
export type BaseSource =
  | "flag" // --base
  | "github_event" // pull_request.base.ref in GITHUB_EVENT_PATH
  | "github_env" // GITHUB_BASE_REF
  | "gitlab_env" // CI_MERGE_REQUEST_TARGET_BRANCH_NAME
  | "remote_default" // refs/remotes/origin/HEAD
  | "default_branch" // origin/main, origin/master, main, master
  | "parent" // <head>~1, nothing else resolved

export interface ResolvedBase {
  /** The ref the base was resolved from (e.g. `origin/deployment`). */
  ref: string
  /** Merge-base of `ref` and the head: the commit the diff and the old side use. */
  sha: string
  source: BaseSource
}

export interface ResolveBaseOptions {
  cwd: string
  /** Explicit `--base`. */
  base?: string
  /** Head ref; omit for the working tree (merge-base uses HEAD). */
  head?: string
  /** Defaults to process.env; injected by tests. */
  env?: NodeJS.ProcessEnv
  /** Bound on each network fetch of the target branch; injected by tests. */
  fetchTimeoutMs?: number
}

async function mergeBase(a: string, b: string, cwd: string): Promise<string | undefined> {
  try {
    const out = (await git(["merge-base", a, b], cwd)).trim()
    return out || undefined
  } catch {
    return undefined
  }
}

/**
 * A default CI checkout is shallow (`actions/checkout` fetches one commit) and
 * lacks the target branch. Fetch the branch, then deepen the history until a
 * merge-base exists, so the review works without `fetch-depth: 0`. Returns
 * true once `found` resolves, false when the history is complete and it still
 * does not. A fetch that failed throws (`fetchFailure`), so the caller can say why.
 */
async function fetchTargetHistory(
  branch: string,
  head: string,
  cwd: string,
  found: () => Promise<unknown>,
  timeoutMs = FETCH_TIMEOUT_MS,
): Promise<boolean> {
  // The branch comes from the CI environment and is built into a refspec.
  if (/^[-+]|:/.test(branch) || !(await validRefName(`refs/heads/${branch}`, cwd))) return false
  const shallow = async () => (await git(["rev-parse", "--is-shallow-repository"], cwd)).trim() === "true"
  // A fetch right after another one that rewrote `.git/shallow` can stop with
  // "shallow file has changed since we read it" (git cannot tell the two
  // writes apart within the file's timestamp resolution): wait and retry once.
  const deepen = async (args: string[]) => {
    try {
      await gitFetch(args, cwd, timeoutMs)
    } catch (e) {
      if (!/shallow file has changed/.test(String((e as { stderr?: unknown })?.stderr ?? e))) throw e
      await new Promise((resolve) => setTimeout(resolve, 1100))
      await gitFetch(args, cwd, timeoutMs)
    }
  }
  try {
    // In a shallow checkout, fetch only recent target history; the loop below
    // deepens it. A full fetch would pull the target branch's whole history.
    const depth = (await shallow()) ? ["--depth=50"] : []
    await gitFetch(
      ["fetch", "--no-tags", ...depth, "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`],
      cwd,
      timeoutMs,
    )
  } catch (e) {
    if (e instanceof FetchInterrupted) throw e
    throw fetchFailure(e)
  }
  if (await found()) return true
  for (const depth of [50, 200, 1000]) {
    try {
      if (!(await shallow())) return false
      // Deepen the target branch, then the head being reviewed, which may
      // differ from the checkout (`--head <ref>`). They are two fetches: asked
      // for with the head, git deepens only the head and leaves the branch as
      // it was.
      const headSha = (await git(["rev-parse", "--verify", `${head}^{commit}`], cwd)).trim()
      const target = `+refs/heads/${branch}:refs/remotes/origin/${branch}`
      await deepen(["fetch", "--no-tags", `--deepen=${depth}`, "origin", target])
      if (await found()) return true
      // A head the remote does not serve (a local commit, a fork's head) is not
      // fatal: git exits non-zero and the target's own deepening may still
      // reach the merge-base. Anything else is: a timeout (the remote is
      // stalled, and the next deepen would stall too), an interruption, or a
      // fetch that could not start.
      await deepen(["fetch", "--no-tags", `--deepen=${depth}`, "origin", target, headSha]).catch((e) => {
        if (timedOut(e) || e instanceof FetchInterrupted || typeof (e as { exitCode?: unknown })?.exitCode !== "number")
          throw e
      })
    } catch (e) {
      if (e instanceof FetchInterrupted) throw e
      throw fetchFailure(e)
    }
    if (await found()) return true
  }
  return false
}

/** The PR's target branch from the CI provider, when the run is for a PR/MR. */
async function ciTargetBranch(env: NodeJS.ProcessEnv): Promise<{ branch: string; source: BaseSource } | undefined> {
  if (env.GITHUB_EVENT_PATH) {
    try {
      const event = JSON.parse(await fs.readFile(env.GITHUB_EVENT_PATH, "utf8"))
      const ref = event?.pull_request?.base?.ref
      if (typeof ref === "string" && ref) return { branch: ref, source: "github_event" }
    } catch {
      // Unreadable event file: fall through to the plain env vars.
    }
  }
  if (env.GITHUB_BASE_REF) return { branch: env.GITHUB_BASE_REF, source: "github_env" }
  if (env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME)
    return { branch: env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME, source: "gitlab_env" }
  return undefined
}

/**
 * Resolve the review base: the PR's real target branch, reduced to the
 * merge-base with the head so the diff contains only the PR's own changes.
 *
 * Order: explicit `--base`; the CI provider's PR/MR target branch; the
 * remote's default branch; main/master; the head's parent. When CI names a
 * target branch that cannot be resolved locally (usually a shallow checkout),
 * this throws instead of silently diffing against another branch — that guess
 * is what made PRs into a non-default branch review hundreds of unrelated files.
 */
export async function resolveReviewBase(opts: ResolveBaseOptions): Promise<ResolvedBase> {
  // `merge-base` takes these as bare argv entries, where a leading `-` would be read as a git option.
  for (const [flag, ref] of [["--base", opts.base], ["--head", opts.head]] as const) if (ref) assertRefArgument(flag, ref)
  const head = opts.head ?? "HEAD"
  const env = opts.env ?? process.env

  if (opts.base) {
    const sha = await mergeBase(opts.base, head, opts.cwd)
    if (!sha) throw new Error(`--base ${opts.base}: no merge-base with ${head}. Fetch the base branch (fetch-depth: 0).`)
    return { ref: opts.base, sha, source: "flag" }
  }

  const target = await ciTargetBranch(env)
  if (target) {
    const find = async () => {
      for (const ref of [`origin/${target.branch}`, target.branch]) {
        const sha = await mergeBase(ref, head, opts.cwd)
        if (sha) return { ref, sha, source: target.source }
      }
      return undefined
    }
    let why = ""
    const fetched = async () =>
      fetchTargetHistory(target.branch, head, opts.cwd, find, opts.fetchTimeoutMs).catch((e: Error) => {
        if (e instanceof FetchInterrupted) throw e
        why = ` (${e.message})`
        return false
      })
    const found = (await find()) ?? ((await fetched()) ? await find() : undefined)
    if (found) return found
    throw new Error(
      `PR target branch '${target.branch}' (${target.source}) is not available locally${why}. ` +
        `Fetch it (actions/checkout with fetch-depth: 0, or git fetch origin ${target.branch}) or pass --base.`,
    )
  }

  try {
    const remoteHead = (await git(["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], opts.cwd)).trim()
    const ref = remoteHead.replace(/^refs\/remotes\//, "")
    const sha = ref ? await mergeBase(ref, head, opts.cwd) : undefined
    if (sha) return { ref, sha, source: "remote_default" }
  } catch {
    // origin/HEAD not set (common in CI clones): try the conventional names.
  }

  for (const ref of ["origin/main", "origin/master", "main", "master"]) {
    const sha = await mergeBase(ref, head, opts.cwd)
    if (sha) return { ref, sha, source: "default_branch" }
  }

  // The head's parent, so a custom --head is never compared against an
  // unrelated checkout commit.
  const parent = `${head}~1`
  const sha = (await git(["rev-parse", "--verify", "--quiet", `${parent}^{commit}`], opts.cwd).catch(() => "")).trim()
  if (!sha) {
    throw new Error(
      `No review base could be resolved for ${head}: no PR target branch, no main/master, and ${head} has no parent ` +
        `(root commit or shallow clone). Fetch history (fetch-depth: 0) or pass --base.`,
    )
  }
  return { ref: parent, sha, source: "parent" }
}

/** File content at a commit (`git show <ref>:<path>`), or undefined when the
 *  path does not exist there. `rel` is repository-relative, POSIX. */
export async function showAtRef(cwd: string, ref: string, rel: string): Promise<string | undefined> {
  try {
    return await git(["show", `${ref}:${rel}`], cwd)
  } catch (err) {
    // Only "the path is not in that commit" means absent. Any other failure
    // (bad ref, corrupt object, git missing) must surface: callers such as the
    // base-policy loader would otherwise fall back to the permissive default.
    const msg = err instanceof Error ? err.message : String(err)
    if (/does not exist in|exists on disk, but not in/i.test(msg)) return undefined
    throw err
  }
}

/** The commit `--head` names. A ref the checkout lacks (a shallow CI clone has
 *  only the commit it checked out: not the PR head behind GitHub's test merge,
 *  not `origin/<branch>`) is fetched from `origin`, by SHA or branch, within the
 *  same time bound as the target branch. When that fails, the error says so,
 *  rather than blaming the target branch later. */
export async function resolveHeadRef(ref: string, cwd: string, timeoutMs = FETCH_TIMEOUT_MS): Promise<string> {
  assertRefArgument("--head", ref)
  const local = await resolveCommit(ref, cwd)
  if (local) return local
  const remoteRef = ref.replace(/^origin\//, "")
  // Checked again after the prefix is stripped (`origin/--upload-pack=…`), and
  // as a ref name before it reaches `git fetch`.
  assertRefArgument("--head", remoteRef)
  // A revision expression (`HEAD~1` beyond the shallow history) is not a
  // name `origin` can serve: it is reported as missing, without a fetch.
  if (!(await validRefName(remoteRef, cwd)))
    throw new Error(`--head ${ref} is not available locally. Pass a commit the checkout has, or fetch more history.`)
  let why = ""
  try {
    const shallow = (await git(["rev-parse", "--is-shallow-repository"], cwd)).trim() === "true"
    // `<ref>:` stores the fetched commit nowhere but FETCH_HEAD.
    await gitFetch(
      ["fetch", "--no-tags", ...(shallow ? ["--depth=50"] : []), "origin", `${remoteRef}:`],
      cwd,
      timeoutMs,
    )
    const fetched = await resolveCommit("FETCH_HEAD", cwd)
    if (fetched) return fetched
  } catch (e) {
    why = ` (${fetchFailure(e).message})`
  }
  throw new Error(
    `--head ${ref} is not available locally${why}. Fetch it (git fetch origin ${remoteRef}) or pass a commit the checkout has.`,
  )
}

/** True when the working-tree file has the same content as `file` at
 *  `commit`. Blob ids are compared, so git's clean filters apply (with
 *  `core.autocrlf` or an eol attribute, CRLF bytes in the working tree still
 *  match the LF blob). When git cannot hash the file, the bytes are compared
 *  with CRLF normalised. */
export async function workingTreeMatchesCommit(gitRoot: string, commit: string, file: string): Promise<boolean> {
  try {
    const [onDisk, atCommit] = await Promise.all([
      git(["hash-object", `--path=${file}`, "--", path.join(gitRoot, file)], gitRoot),
      git(["rev-parse", "--verify", "--quiet", `${commit}:${file}`], gitRoot),
    ])
    return onDisk.trim() !== "" && onDisk.trim() === atCommit.trim()
  } catch {
    try {
      const [onDisk, atCommit] = await Promise.all([
        fs.readFile(path.join(gitRoot, file), "utf8"),
        git(["show", `${commit}:${file}`], gitRoot),
      ])
      const lf = (t: string) => t.replace(/\r\n/g, "\n")
      return lf(onDisk) === lf(atCommit)
    } catch {
      return false
    }
  }
}

/** Reject a ref argument git would read as something else: an option (`-x`),
 *  a forced refspec (`+a`), or a refspec with a destination (`a:refs/heads/b`),
 *  which `git fetch` would use to move or rewrite local refs. */
export function assertRefArgument(flag: string, ref: string): void {
  if (ref.startsWith("-")) throw new Error(`${flag} ${ref}: a git ref cannot start with "-".`)
  if (ref.startsWith("+") || ref.includes(":"))
    throw new Error(`${flag} ${ref}: a git ref cannot start with "+" or contain ":".`)
}

/** True when `name` is a well-formed ref name (`git check-ref-format`). */
async function validRefName(name: string, cwd: string): Promise<boolean> {
  try {
    await git(["check-ref-format", "--allow-onelevel", name], cwd)
    return true
  } catch {
    return false
  }
}

/** The commit SHA a ref names, or undefined when it does not resolve. */
async function resolveCommit(ref: string, cwd: string): Promise<string | undefined> {
  try {
    return (await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], cwd)).trim() || undefined
  } catch {
    return undefined
  }
}

/** Compute a short hash of the manifest file for the verdict envelope. */
export async function manifestHash(manifestPath: string, cwd: string): Promise<string | undefined> {
  try {
    const { createHash } = await import("node:crypto")
    const buf = await fs.readFile(path.isAbsolute(manifestPath) ? manifestPath : path.join(cwd, manifestPath))
    return createHash("sha256").update(buf).digest("hex").slice(0, 16)
  } catch {
    return undefined
  }
}
