import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { promises as fs } from "node:fs"
import path from "node:path"
import type { ChangedFile } from "./diff-filter"
import { isCredentialPath } from "./credentials"

/**
 * Git helpers for the review pipeline. Produces the ChangedFile[] for a PR
 * (base..head) and a content resolver for old/new file versions, used by both
 * the dbt_pr_review tool and the `altimate review` CLI command.
 */

const exec = promisify(execFile)

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await exec("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 })
  return stdout
}

/** Bound on one network `git fetch`: a stalled remote fails over to the
 *  "target branch not available" error instead of hanging the review. */
const FETCH_TIMEOUT_MS = 60_000

/** A network `git fetch` that never prompts for credentials (a credential
 *  helper on a self-hosted runner would wait forever) and gives up after
 *  `timeoutMs`. The race also covers a remote helper that outlives the killed
 *  git and keeps its output pipe open. */
async function gitFetch(args: string[], cwd: string, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      exec("git", args, {
        cwd,
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        timeout: timeoutMs,
        killSignal: "SIGKILL",
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`git fetch timed out after ${timeoutMs} ms`)), timeoutMs + 1000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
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
      const pathspec = (oldPath ? [oldPath, newPath] : [newPath]).map((p) => `:(top)${p}`)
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
 *  files into the review pipeline (coderabbit + cubic security review).
 *  Returns undefined when the target escapes, is a credential file (by its
 *  resolved name), is missing, or realpath fails.
 *
 *  Exported for the compiled-SQL resolver in compiled.ts so both content
 *  paths go through the same containment check — cubic + kilo suggested
 *  extracting the shared helper so a future security tweak (Windows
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
    // Judge the file actually read: an in-repo symlink (`docs/link.md -> ../profiles.yml`)
    // must not reach a credential file the requested name doesn't show.
    if (isCredentialPath(path.relative(rootReal, targetReal).split(sep).join("/"))) return undefined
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
 *  intact (cubic-review P3). */
export async function gitRepoRoot(cwd: string): Promise<string | undefined> {
  try {
    const out = await git(["rev-parse", "--show-toplevel"], cwd)
    const root = out.replace(/[\r\n]+$/, "")
    return root || undefined
  } catch {
    return undefined
  }
}

/** Every tracked file at `ref` (default HEAD), repo-root relative; undefined when git can't list it. */
export async function listFilesAt(cwd: string, ref?: string): Promise<string[] | undefined> {
  try {
    // -z: paths verbatim (no C-quoting of non-ASCII or special characters).
    const out = await git(["ls-tree", "-r", "-z", "--full-tree", "--name-only", ref || "HEAD"], cwd)
    return out.split("\0").filter(Boolean)
  } catch {
    return undefined
  }
}

/** Every entry at `ref` (repo-root relative) and the symlinks among them (mode 120000), from one
 *  `git ls-tree`; undefined when git can't list it. */
export async function listTreeAt(cwd: string, ref?: string): Promise<{ files: string[]; symlinks: string[] } | undefined> {
  try {
    const entries = (await git(["ls-tree", "-r", "-z", "--full-tree", ref || "HEAD"], cwd)).split("\0").filter(Boolean)
    const pathOf = (e: string) => e.slice(e.indexOf("\t") + 1)
    return { files: entries.map(pathOf), symlinks: entries.filter((e) => e.startsWith("120000 ")).map(pathOf) }
  } catch {
    return undefined
  }
}

/** Files in the index plus untracked, non-ignored files (the working tree), repo-root relative; undefined when git fails. */
export async function listWorkingTreeFiles(cwd: string): Promise<string[] | undefined> {
  try {
    const out = await git(["ls-files", "-z", "--full-name", "--cached", "--others", "--exclude-standard", "--", ":(top)"], cwd)
    return out.split("\0").filter(Boolean)
  } catch {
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
 * failure or a timeout returns what was found, or undefined when that is nothing,
 * so a failed search never reads as "no matches".
 */
export async function grepFixedAt(
  gitRoot: string,
  ref: string | undefined,
  pattern: string,
  pathspecs: string[],
  opts: { maxHits?: number; timeoutMs?: number } = {},
): Promise<Array<{ path: string; line: number; text: string }> | undefined> {
  // No pathspec would search the whole repository.
  if (!pathspecs.length) return undefined
  const maxHits = opts.maxHits ?? 50
  // -z: NUL after the path and line number, and paths unquoted (git otherwise
  // C-quotes non-ASCII names, `"models/caf\303\251/x.yml"`), so callers see canonical paths.
  const args = ["grep", "-z", "-n", "-I", "-F", "--full-name", "-m", String(maxHits), "-e", pattern, ...(ref ? [ref] : []), "--"]
  args.push(...pathspecs.map((p) => `:(top)${p}`))
  let out: string
  let failed = false
  try {
    out = (await exec("git", args, { cwd: gitRoot, timeout: opts.timeoutMs ?? 5_000, maxBuffer: 4 * 1024 * 1024 })).stdout
  } catch (e) {
    // git grep exits 1 when nothing matches; anything else (timeout, bad ref) is a failed search.
    const err = e as { stdout?: string; code?: number | string }
    out = err.stdout ?? ""
    failed = err.code !== 1
  }
  const hits: Array<{ path: string; line: number; text: string }> = []
  // A record is `path NUL line NUL text LF`. Only the text is LF-free: a path may hold a newline,
  // so records are matched whole rather than split on newlines.
  for (const m of out.matchAll(/([^\0]+)\0(\d+)\0([^\n]*)(?:\n|$)/g)) {
    const p = ref && m[1].startsWith(ref + ":") ? m[1].slice(ref.length + 1) : m[1]
    hits.push({ path: p, line: Number(m[2]), text: m[3].slice(0, 300) })
    if (hits.length >= maxHits) break
  }
  return failed && !hits.length ? undefined : hits
}

/**
 * Repo-relative pathspecs for a project search: the project's dbt `dirs`, or one
 * `glob` inside the project. A glob that already carries the project prefix (the
 * verifier sees repo-relative paths) is not prefixed again. Undefined for a glob
 * that would leave the project (`..` segments).
 */
export function projectGrepSpecs(rootRel: string | undefined, dirs: string[], glob?: string): string[] | undefined {
  const root = rootRel ? rootRel.replace(/\/+$/, "") + "/" : ""
  if (glob) {
    const g = glob.trim().replace(/^\.?\/+/, "")
    if (!g || g.split("/").includes("..")) return undefined
    return [root && !g.startsWith(root) ? root + g : g]
  }
  return dirs.map((d) => path.posix.normalize(root + d)).filter((d) => !d.startsWith(".."))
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
 * true once `found` resolves; false when it never does (no remote, no access).
 */
async function fetchTargetHistory(
  branch: string,
  head: string,
  cwd: string,
  found: () => Promise<unknown>,
  timeoutMs = FETCH_TIMEOUT_MS,
): Promise<boolean> {
  if (branch.startsWith("-")) return false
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
    await gitFetch(["fetch", "--no-tags", ...depth, "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], cwd, timeoutMs)
  } catch {
    return false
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
      // fatal: the target's own deepening may still reach the merge-base.
      await deepen(["fetch", "--no-tags", `--deepen=${depth}`, "origin", target, headSha]).catch(() => undefined)
    } catch {
      return false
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
  for (const [flag, ref] of [["--base", opts.base], ["--head", opts.head]] as const)
    if (ref?.startsWith("-")) throw new Error(`${flag} ${ref}: a git ref cannot start with "-".`)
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
    const found = (await find()) ?? ((await fetchTargetHistory(target.branch, head, opts.cwd, find, opts.fetchTimeoutMs)) ? await find() : undefined)
    if (found) return found
    throw new Error(
      `PR target branch '${target.branch}' (${target.source}) is not available locally. ` +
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
    // Untranslated messages: the absent-path check below matches git's English text.
    const { stdout } = await exec("git", ["show", `${ref}:${rel}`], {
      cwd,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, LC_ALL: "C" },
    })
    return stdout
  } catch (err) {
    // Only "the path is not in that commit" means absent. Any other failure
    // (bad ref, corrupt object, git missing) must surface: callers such as the
    // base-policy loader would otherwise fall back to the permissive default.
    const msg = err instanceof Error ? err.message : String(err)
    if (/does not exist in|exists on disk, but not in/i.test(msg)) return undefined
    throw err
  }
}

/** The commit SHA a ref names, or undefined when it does not resolve. */
export async function resolveCommit(ref: string, cwd: string): Promise<string | undefined> {
  try {
    return (await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], cwd)).trim() || undefined
  } catch {
    return undefined
  }
}

/** True when no tracked file differs from HEAD (nothing staged or unstaged).
 *  A git failure counts as "has changes": the caller then claims no commit. */
export async function workingTreeMatchesHead(cwd: string): Promise<boolean> {
  try {
    await git(["diff", "--quiet", "HEAD", "--"], cwd)
    return true
  } catch {
    return false
  }
}

/** Parents of a commit, read from the commit object itself so a shallow
 *  checkout (whose grafts hide them from rev-parse) still reports them. */
export async function commitParents(sha: string, cwd: string): Promise<string[]> {
  try {
    const raw = await git(["cat-file", "-p", sha], cwd)
    const header = raw.split("\n\n")[0] ?? ""
    return header
      .split("\n")
      .filter((l) => l.startsWith("parent "))
      .map((l) => l.slice("parent ".length).trim())
  } catch {
    return []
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
