import path from "node:path"
import { readFile, realpath, stat, access, readdir } from "node:fs/promises"
import YAML from "yaml"
import { Installation } from "../../installation"
import { aiLaneEnabled, CANDIDATE_FILES, headPolicyChanges, loadReviewPolicy, policyHash, resolveRubric } from "./config"
import { SEVERITY_ORDER, type Severity } from "./finding"
import {
  collectChangedFiles,
  makeContentResolver,
  resolveReviewBase,
  type ResolvedBase,
  gitRepoRoot,
  listFilesAt,
  lsTreePaths,
  listWorkingTreeFiles,
  grepMatchesAt,
  grepFixedInFiles,
  isSymlinkInside,
  symlinkAtRef,
  manifestHash,
  resolveHeadRef,
  showAtRef,
  workingTreeMatchesCommit,
} from "./git"
import { makeCompiledResolver, dbtProjectName, dbtProjectLayout, compiledHeadDirs, disabledModelPaths, projectCompiledDir } from "./compiled"
import { type DbtProjectLayout, resolvedLayoutDirs, scopeToProject } from "./diff-filter"
import { buildCatalogSchemaContext } from "./schema-context"
import { createDispatcherRunner } from "./runner"
import { runReview } from "./orchestrate"
import { ADAPTERS } from "./dbt-patterns"
import { runAiReview } from "./ai-review"
import { knownReviewers, TIER_LANES } from "./risk-tier"
import { droppedLists, loadConsumerLists } from "./consumer-lists"
import { envFlag, resolveAiSwitches } from "./ai-switches"
import { resolveRulesOff } from "./rules-off"
import { runRuleVerify } from "./ai-verify-rules"
import { isAiPythonFile } from "./ai-python-files"
import { type LoadConventionsInput, type LoadedConventions, conventionLogLines, loadConventions } from "./conventions"
import { reportFailure, workflowInert } from "./failure"
import type { ReviewMode, VerdictEnvelope } from "./verdict"
import type { ChangedFile } from "./diff-filter"
import { codeSpan } from "./format"

/** How long past a shortened AI lane deadline the review waits for the lane (as orchestrate does by default). */
const AI_LANE_GUARD_MS = 60_000

/**
 * End-to-end review entry point: load `.altimate/review.yml`, collect the diff,
 * run the deterministic recipe against the Rust core, and return a signed
 * verdict envelope. Used by both the `dbt_pr_review` tool and the
 * `altimate review` CLI command so they can never diverge.
 */

export interface ReviewPullRequestOptions {
  cwd: string
  /** Base ref; defaults to the PR target branch from CI (else the remote default branch), reduced to the merge-base. */
  base?: string
  /** Head ref; omit to diff against the working tree. */
  head?: string
  /** The base already resolved for this run (`--all-projects` resolves it once, so every
   *  project compares against the same merge-base even if the target branch moves mid-run). */
  resolvedBase?: ResolvedBase
  /** Override the manifest path from config. */
  manifestPath?: string
  /** Directories whose `.altimate/review` policy applies, in order, when `cwd` has none
   *  (`--all-projects`: the ancestors of `cwd` up to the repository root, nearest first). */
  policyFallbackDirs?: string[]
  /** Override the review mode from config. */
  mode?: ReviewMode
  /** Override the minimum severity to surface. */
  severityThreshold?: Severity
  /** Pre-collected changed files (skips git; used by CI providers). */
  changedFiles?: ChangedFile[]
  /** Resolver for file contents (used when changedFiles is pre-supplied). */
  getContent?: (file: string, side: "old" | "new") => Promise<string | undefined>
  /** Model identifier recorded in the envelope. */
  modelVersion?: string
  coreVersion?: string
  /** altimate-code CLI release recorded in engine.cliVersion for audit reconstruction. */
  cliVersion?: string
  /** Disable the LLM reviewer lane (default: enabled; self-degrades if no model). */
  noAi?: boolean
  /** Fixed reason recorded when `noAi` is set by the caller rather than by `--no-ai` (default "disabled by --no-ai"). */
  noAiReason?: string
  /** PR metadata for the AI reviewer's intent check. */
  prTitle?: string
  prBody?: string
  /** Explicit `provider/model` for the advisory AI lane. */
  aiModel?: string
  /** G1 — surface the tier classifier's reasons on the verdict envelope. */
  explainTier?: boolean
  /** G2 — [EXPERIMENTAL] bypass the tier classifier with the supplied tier.
   *  Envelope carries `tierForced: true` when used. Debug / bench only. */
  forceTier?: "trivial" | "lite" | "full"
  /** Every file the PR changes, when `changedFiles` is a subset of it (multi-project review). */
  prFiles?: string[]
  /** A shorter AI lane deadline than the default (multi-project review: what is left of its time budget). */
  aiLaneTimeoutMs?: number
  /** The changed Python files outside the dbt project this review's AI lane may take
   *  (`pythonFiles` switch). Default all of them; `--all-projects` passes those no earlier
   *  project's lane took. */
  aiOutsidePaths?: string[]
}

/** dbt adapter_type → core SQL dialect. Mostly identity; a few aliases. */
const ADAPTER_DIALECT: Record<string, string> = {
  bigquery: "bigquery",
  snowflake: "snowflake",
  redshift: "redshift",
  postgres: "postgres",
  databricks: "databricks",
  spark: "databricks",
  duckdb: "duckdb",
  trino: "trino",
  athena: "athena",
  mysql: "mysql",
  oracle: "oracle",
  sqlserver: "tsql",
  synapse: "tsql",
  fabric: "fabric",
  clickhouse: "clickhouse",
}

/** Read the dbt manifest's `metadata.adapter_type` and map it to a dialect. */
export async function detectDialect(manifestAbs: string): Promise<string | undefined> {
  try {
    const raw = await readFile(manifestAbs, "utf8")
    const adapter = String(JSON.parse(raw)?.metadata?.adapter_type ?? "").toLowerCase()
    return ADAPTER_DIALECT[adapter] ?? (adapter || undefined)
  } catch {
    return undefined
  }
}

/**
 * G3 (Round 18) — walk upward from `cwd` looking for the nearest
 * `dbt_project.yml`; if found, return the adjacent `target/manifest.json`
 * (when it exists). Anchored on `dbt_project.yml` so we never pick up a
 * `target/` from an unrelated tool (e.g. an Airflow project) that happens
 * to live above us on the filesystem.
 *
 * We DO NOT re-run `dbt compile` here — that could touch a real warehouse or
 * consume credentials. The customer is still responsible for compiling; we
 * just find the existing artifact when they didn't pass `--manifest`.
 *
 * Returns undefined when no dbt project is found upward, or when the found
 * project has no compiled manifest.
 */
async function autoDiscoverManifest(cwd: string): Promise<{ path: string; projectRoot: string } | undefined> {
  // Walk up looking for dbt_project.yml so the manifest we auto-discover is
  // demonstrably tied to a dbt project (never `target/manifest.json` from an
  // unrelated cwd, e.g. Airflow's `target/`). `path.dirname(root) === root`
  // on every platform, so once we reach the filesystem root the next step
  // is a fixed point — exit at that point (NIT #6 tidy from consensus review).
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    for (const fn of ["dbt_project.yml", "dbt_project.yaml"]) {
      try {
        await access(path.join(dir, fn))
        const candidate = path.join(dir, "target", "manifest.json")
        try {
          await access(candidate)
          return { path: candidate, projectRoot: dir }
        } catch {
          // dbt project found at this dir but no compiled artifact. Do
          // NOT walk further — a grandparent's `target/manifest.json`
          // belongs to that grandparent's project, not to this one, and
          // reviewing against it would compile the wrong DAG. Deliberate:
          // "found a project, it just hasn't been compiled" — silent
          // fallback to a sibling project would surprise the caller.
          return undefined
        }
      } catch {
        /* keep walking */
      }
    }
    if (path.dirname(dir) === dir) return undefined
  }
}

/** Whether a repo-relative path is one whose modification could invalidate
 *  the compiled manifest — dbt source (SQL, YAML, Python models, seed CSV,
 *  docs markdown blocks) or top-level dbt config. `README.md` at repo root,
 *  `.github/`, `package.json`, etc. are excluded so their mtimes don't
 *  trigger a stale warning. Exported for tests — see review-run-stale.test.ts.
 *  Referenced by `detectStaleManifest`. */
export function isManifestAffecting(rel: string): boolean {
  // Code / schema / seed CSV live under any dbt source directory.
  if (/(^|\/)(models|seeds|snapshots|macros|tests|analyses)\/.*\.(sql|py|yml|yaml|csv)$/i.test(rel)) return true
  // dbt docs blocks (`.md`) are only manifest-affecting under `models/` and
  // `analyses/` — where `{% docs %}` blocks are canonically parsed. A
  // `macros/README.md` / `tests/README.md` / `seeds/README.md` is package
  // documentation, not manifest input.
  if (/(^|\/)(models|analyses)\/.*\.md$/i.test(rel)) return true
  // Top-level dbt project config files.
  if (/(^|\/)(dbt_project|packages|profiles|dependencies)\.ya?ml$/i.test(rel)) return true
  return false
}

/** Detect a stale manifest and warn to stderr. Returns `true` when a
 *  change-affecting file was modified after the manifest — signalling the
 *  verdict may have been computed against out-of-date metadata. Non-fatal;
 *  the review proceeds against the (possibly stale) manifest and the
 *  caller mirrors the flag onto the signed envelope so a downstream
 *  auditor can distinguish stale-manifest verdicts from clean ones
 *  (stderr alone is easy for CI to swallow).
 *
 *  A deleted or renamed manifest-affecting file is treated as unconditionally
 *  stale: the file's mtime cannot be checked (the path is gone) but the
 *  manifest still references it, so the metadata is by definition out of date
 *  (a path-only check silently reported clean for deletions and could
 *  false-certify verdicts against ghost models). */
async function detectStaleManifest(
  manifestAbs: string,
  changed: ChangedFile[],
  fsRoot: string,
  differsFromHead?: (file: string) => Promise<boolean>,
): Promise<boolean> {
  try {
    const manifestMtime = (await stat(manifestAbs)).mtimeMs
    for (const f of changed) {
      const why = await staleFor(manifestMtime, f, fsRoot, differsFromHead)
      if (why) {
        process.stderr.write(
          `⚠️  manifest ${manifestAbs} appears stale — ${why}. ` +
            `Re-run \`dbt compile\` (or \`dbt build\`) to refresh before reviewing.\n`,
        )
        return true
      }
    }
  } catch {
    /* manifest unreadable → detectDialect will have already returned undefined */
  }
  return false
}

/** A PR path for a job-log line: one line, no control characters, no workflow command. */
const logPath = (p: string) => workflowInert(codeSpan(p))

/** Why the manifest predates changed file `f`, or undefined when it does not. */
async function staleFor(
  manifestMtime: number,
  f: ChangedFile,
  fsRoot: string,
  differsFromHead?: (file: string) => Promise<boolean>,
): Promise<string | undefined> {
  // For renamed files, the OLD path is what the manifest still knows about;
  // check both sides so both a rename-away and a rename-to a
  // manifest-affecting shape trigger the signal.
  const paths: string[] = [f.path]
  if (f.status === "renamed" && f.oldPath) paths.push(f.oldPath)
  if (!paths.some(isManifestAffecting)) return undefined

  // Deleted / renamed files no longer exist at their old path on disk, so
  // stat would fail. The manifest still references them though, so the
  // metadata is stale by definition — fire immediately.
  if (f.status === "deleted" || f.status === "renamed") return `${f.status} ${logPath(f.path)} is a manifest-affecting path`

  // `changed` paths are repo-root relative (from `git diff --name-status`),
  // so root at the git top-level rather than the caller's cwd. When the
  // CLI is invoked from a subdir the naive path.join(cwd, rel) points at
  // a non-existent path and the stale check silently no-ops.
  if (differsFromHead && (await differsFromHead(f.path))) return `${logPath(f.path)} in the checkout is not the --head version`
  const abs = path.isAbsolute(f.path) ? f.path : path.join(fsRoot, f.path)
  try {
    if ((await stat(abs)).mtimeMs > manifestMtime) return `${logPath(f.path)} was modified after the manifest was written`
  } catch {
    /* file not on disk for an added/modified entry — skip (rare race) */
  }
  return undefined
}

/** Changed files the manifest may not describe: written after it, or not
 *  readable on disk. Judged by mtime alone, whatever the directory (a project's
 *  `model-paths` can be anything) and whether renamed or added (a manifest
 *  compiled after a move knows the new path). */
async function filesNewerThanManifest(
  manifestAbs: string,
  changed: ChangedFile[],
  fsRoot: string,
  differsFromHead?: (file: string) => Promise<boolean>,
): Promise<Set<string>> {
  const out = new Set<string>()
  let manifestMtime: number
  try {
    manifestMtime = (await stat(manifestAbs)).mtimeMs
  } catch {
    return out // no manifest: it lists no model as disabled, so nothing is exempted
  }
  for (const f of changed) {
    if (f.status === "deleted") continue
    if (differsFromHead && (await differsFromHead(f.path))) {
      out.add(f.path)
      continue
    }
    const abs = path.isAbsolute(f.path) ? f.path : path.join(fsRoot, f.path)
    try {
      if ((await stat(abs)).mtimeMs > manifestMtime) out.add(f.path)
    } catch {
      out.add(f.path)
    }
  }
  return out
}

/** `fn` called at most once per path for the run; a rejected answer is not kept. */
export function memoizeByPath<T>(fn: (path: string) => Promise<T>): (path: string) => Promise<T> {
  const seen = new Map<string, Promise<T>>()
  return (path) => {
    let hit = seen.get(path)
    if (!hit) {
      hit = fn(path)
      seen.set(path, hit)
      hit.catch(() => seen.delete(path))
    }
    return hit
  }
}

export async function reviewPullRequest(opts: ReviewPullRequestOptions): Promise<VerdictEnvelope> {
  // Resolve the repo top-level once; used to root working-tree FS reads, the
  // stale-manifest existence check, and the compiled-SQL resolver's path
  // mapping. Falls back to opts.cwd when we couldn't resolve it (non-git or
  // bare-repo contexts) — safe for the repo-root-invoked case but not helpful
  // in the subdir-invocation case that this addresses.
  const gitRoot = (await gitRepoRoot(opts.cwd)) ?? opts.cwd

  // Only resolve a base ref if we actually need git (to collect changed files
  // or to read old/new content). A caller that supplies BOTH `changedFiles` and
  // `getContent` (e.g. a non-git CI integration) must not be forced through a
  // git lookup that can fail when there's no usable history.
  //
  // The base is always the MERGE-BASE of the PR's target branch and the head:
  // the diff, and every "old" file version, come from the commit the PR
  // branched from, so commits the target gained since never leak in as changes.
  const needGit = !opts.changedFiles || !opts.getContent
  // `--head` is resolved to a commit once and every later read uses that SHA:
  // a branch that advances mid-run must not mix two commits' content into one
  // review. A ref the checkout lacks (a shallow CI clone) is fetched; one that
  // cannot be is reported as such.
  const head = needGit && opts.head ? await resolveHeadRef(opts.head, opts.cwd) : opts.head
  const resolved: ResolvedBase | undefined = needGit
    ? (opts.resolvedBase ?? (await resolveReviewBase({ cwd: opts.cwd, base: opts.base, head })))
    : undefined

  // The policy (.altimate/review.yml) comes from the BASE commit, so the PR
  // under review cannot relax its own rules; what it would change is listed.
  // The first of cwd and `policyFallbackDirs` that has a policy file wins.
  const policyAt = async (dir: string) => {
    const dirRel = await repoRelative(gitRoot, dir, true)
    return loadReviewPolicy({
      cwd: dir,
      readBase:
        resolved && dirRel !== undefined ? (rel) => showAtRef(opts.cwd, resolved.sha, path.posix.join(dirRel, rel)) : undefined,
      readHead: readHeadIn(dirRel),
    })
  }
  // Under `--head` the PR's own files are read from that commit, never from the checkout,
  // which may be another commit.
  const readHeadIn = (dirRel: string | undefined) =>
    needGit && head && dirRel !== undefined ? (rel: string) => showAtRef(opts.cwd, head, path.posix.join(dirRel, rel)) : undefined
  const policyHere = await policyAt(opts.cwd)
  let policy = policyHere
  for (const dir of opts.policyFallbackDirs ?? []) {
    if (policy.source !== "default") break
    policy = await policyAt(dir)
  }
  if (policy !== policyHere) {
    // A policy file the PR adds in cwd replaces the inherited one once merged: list
    // what it changes relative to the policy applied (relative to the defaults when
    // no directory has one on the base branch).
    const addedHere =
      policy.source === "base"
        ? await headPolicyChanges(opts.cwd, policy.config, undefined, readHeadIn(await repoRelative(gitRoot, opts.cwd, true)))
        : policyHere.changedInPr
    policy.changedInPr = [...new Set([...policy.changedInPr, ...addedHere])]
  }
  const config = policy.config
  const cwdRel = await repoRelative(gitRoot, opts.cwd, true)
  if (resolved && cwdRel !== undefined && policy.source === "default" && !policy.changedInPr.length) {
    // A PR branched before the target branch gained its policy is reviewed under the defaults.
    for (const rel of CANDIDATE_FILES) {
      const atTip = await showAtRef(opts.cwd, resolved.ref, path.posix.join(cwdRel, rel)).catch(() => undefined)
      if (atTip === undefined) continue
      process.stderr.write(
        `ℹ️  ${resolved.ref} has a ${rel} that the merge-base (${resolved.sha.slice(0, 10)}) lacks, ` +
          `so the default policy was applied. Rebase onto ${resolved.ref} to be reviewed under its policy.\n`,
      )
      break
    }
  }
  if (policy.changedInPr.length) {
    process.stderr.write(
      `ℹ️  this PR changes .altimate/review (${policy.changedInPr.join(", ")}); ` +
        (policy.source === "default"
          ? `the merge-base has no policy, so the default policy was applied.\n`
          : `the base branch's policy was applied.\n`),
    )
  }
  if (opts.forceTier && config.allowForceTier === false) {
    throw new Error("--force-tier is disabled by `allowForceTier: false` in the base branch's .altimate/review.yml")
  }
  if (opts.manifestPath) config.manifestPath = opts.manifestPath
  const reviewers = knownReviewers(config.reviewers)
  if (reviewers.unknown.length) {
    process.stderr.write(
      `⚠️  reviewers ignored, they select no review lane: ${reviewers.unknown.join(", ")} ` +
        `(lanes: ${TIER_LANES.full.join(", ")}).\n`,
    )
    config.reviewers = reviewers.lanes
  }
  // `--mode` / `--severity` come from the PR-editable workflow. Against a base
  // policy they may only tighten it: they cannot turn `gate` into `comment`
  // or hide severities the base policy surfaces.
  const fromBase = policy.source === "base"
  if (opts.mode) {
    if (fromBase && config.mode === "gate" && opts.mode !== "gate") {
      process.stderr.write(`ℹ️  --mode ${opts.mode} ignored: the base branch's policy sets \`mode: gate\`.\n`)
    } else config.mode = opts.mode
  }
  if (opts.severityThreshold) {
    if (fromBase && SEVERITY_ORDER[opts.severityThreshold] > SEVERITY_ORDER[config.severityThreshold]) {
      process.stderr.write(
        `ℹ️  --severity ${opts.severityThreshold} ignored: the base branch's policy surfaces ${config.severityThreshold} and above.\n`,
      )
    } else config.severityThreshold = opts.severityThreshold
  }
  // The signed hash describes the policy actually applied, after the flags.
  policy.hash = policyHash(config)
  const rubric = resolveRubric(config)

  // Resolve the manifest against the PROJECT being reviewed (cwd), not the
  // binary's process.cwd() — otherwise a relative path silently misses when the
  // CLI is invoked from elsewhere, degrading every review to lint-only.
  let manifestAbs = path.isAbsolute(config.manifestPath)
    ? config.manifestPath
    : path.join(opts.cwd, config.manifestPath)
  // The "effective dbt project root" for downstream lookups (dbtProjectName,
  // compiled-SQL resolver, scope). The nearest dbt_project.yml at or above cwd
  // (inside the repo); G3 auto-discovery below may refine it.
  const project = await findDbtProject(opts.cwd, gitRoot, manifestAbs, needGit ? head : undefined)
  let dbtRoot = project ?? opts.cwd
  // G3 (Round 18) — auto-discovery when the caller didn't pass `--manifest` and
  // the config-relative resolve above doesn't point at an existing file. Walk
  // upward for the dbt project root and use its `target/manifest.json`. Explicit
  // `--manifest` always wins (see run.ts opts.manifestPath override at the top).
  if (!opts.manifestPath) {
    let manifestExists = false
    try {
      await access(manifestAbs)
      manifestExists = true
    } catch {
      /* fall through to auto-discovery */
    }
    if (!manifestExists) {
      const discovered = await autoDiscoverManifest(opts.cwd)
      if (discovered) {
        manifestAbs = discovered.path
        dbtRoot = discovered.projectRoot
        process.stderr.write(
          `ℹ️  auto-discovered dbt manifest at ${discovered.path} ` +
            `(dbt project root: ${discovered.projectRoot}). Pass --manifest to override.\n`,
        )
      }
    }
  }
  // The dbt project's location inside the repo ("" = repo root). Undefined
  // when no dbt_project.yml was found or it lies outside the repo: then
  // nothing is scoped out and conventional directory names classify files.
  const projectRootRel = await repoRelative(gitRoot, dbtRoot, project !== undefined || dbtRoot !== opts.cwd)
  const layout = projectRootRel !== undefined ? await dbtProjectLayout(dbtRoot, projectRootRel, readHeadIn(projectRootRel)) : undefined

  if (resolved && resolved.source !== "flag") {
    process.stderr.write(`ℹ️  review base: ${resolved.ref} (${resolved.source}), merge-base ${resolved.sha.slice(0, 12)}\n`)
  }
  const base = resolved?.sha ?? opts.base ?? ""
  const collected = opts.changedFiles ?? (await collectChangedFiles({ base, head, cwd: opts.cwd }))
  const scoped = scopeToProject(collected, projectRootRel, layout)
  const changedFiles = scoped.inScope
  let aiDisabledReason: string | undefined
  if (opts.noAi) aiDisabledReason = opts.noAiReason ?? "disabled by --no-ai"
  else if (!aiLaneEnabled(config))
    aiDisabledReason =
      config.ai === false ? "disabled by `ai: false` in .altimate/review.yml" : "disabled by `ai.enabled` in .altimate/review.yml"
  const aiOn = !aiDisabledReason
  const aiSwitches = resolveAiSwitches(config, process.env, { warn: aiOn })
  // Rule types not posted on files the AI lane reviews; a list file that cannot be used hides none.
  const rulesOff = aiOn ? resolveRulesOff(config, aiSwitches, process.env, gitRoot) : undefined
  // `pythonFiles`: .py files outside the dbt project skip every lane but the AI lane. A file
  // renamed out of this project belongs to it (`--all-projects` assigns it here), so it is offered
  // at its new path whatever other projects took.
  const outside = new Set(scoped.outOfScopePaths)
  const movedOut = new Set(scoped.movedOutPaths)
  const offered = opts.aiOutsidePaths && new Set(opts.aiOutsidePaths)
  const aiOutsideFiles =
    aiOn && aiSwitches.pythonFiles
      ? collected.filter(
          (f) => isAiPythonFile(f) && ((outside.has(f.path) && (!offered || offered.has(f.path))) || movedOut.has(f.path)),
        )
      : []
  const notReviewedOutside = scoped.outOfScope - aiOutsideFiles.filter((f) => outside.has(f.path)).length
  if (notReviewedOutside > 0) {
    process.stderr.write(
      `ℹ️  ${notReviewedOutside} changed file(s) outside the dbt project (${projectRootRel || "."}) were not reviewed.\n`,
    )
  }
  // An upper bound: the lane's tier, Python quota, exclusions and credential screen decide
  // what it sends, and the result's coverage ledger lists any it did not review.
  if (aiOutsideFiles.length > 0) {
    process.stderr.write(
      `ℹ️  ${aiOutsideFiles.length} changed Python file(s) outside the dbt project (${projectRootRel || "."}) are offered to the AI review only, when that lane runs; the result lists any it did not review.\n`,
    )
  }
  // Map renamed files → their old path so getContent resolves the "old" side
  // from where the file lived at `base`.
  const renames = new Map(
    changedFiles.filter((f) => f.status === "renamed" && f.oldPath).map((f) => [f.path, f.oldPath as string]),
  )
  const getContent =
    opts.getContent ?? makeContentResolver({ base, head, cwd: opts.cwd, renames, gitRoot })

  // Freshness check: detect (and warn — non-fatal) when the manifest predates
  // change-affecting files. Runs for both the pinned-head CI shape AND the
  // working-tree local shape — the local scenario "dbt compile once, edit for
  // an hour, then altimate review" is where staleness actually bites in
  // practice, so gating this behind `--head` (the prior behavior) silently
  // under-warned the most common developer workflow. mtime granularity on
  // the working tree can be noisy during a live edit session, but the check
  // is limited to files that would materially change the manifest
  // (`isManifestAffecting`), so noise is bounded. Return value is stamped
  // into the signed envelope so downstream auditors see it too.
  // Under `--head` the manifest and compiled SQL describe the checkout: a changed file whose
  // checkout content is not the head's is treated as newer than the manifest.
  // Asked up to three times per file (stale-manifest check, files newer than the manifest,
  // compiled SQL): one answer per path for the run.
  const differsFromHead = needGit && head ? memoizeByPath(async (file: string) => !(await workingTreeMatchesCommit(gitRoot, head, file))) : undefined
  const staleManifest = await detectStaleManifest(manifestAbs, changedFiles, gitRoot, differsFromHead)

  // Resolve the SQL dialect: explicit config wins; otherwise auto-detect from
  // the dbt manifest's `adapter_type` (so a BigQuery/Redshift project isn't
  // analyzed as the snowflake default — wrong-dialect portability suppression).
  const detectedDialect = config.dialect ? undefined : await detectDialect(manifestAbs)
  // Known = set in config or read from the manifest. An adapter without a
  // capability entry (a community adapter) keeps the generic engine-dependent
  // advice: the catalog's capability gate finds nothing for it.
  const dialectKnown = !!config.dialect || !!detectedDialect
  if (!config.dialect) config.dialect = detectedDialect ?? "snowflake"

  // Prefer dbt's catalog.json (real warehouse columns from `dbt docs generate`)
  // for the schema context — complete columns are what make column-lineage
  // breakage and proven equivalence actually fire (the manifest only has
  // documented columns). Falls back to manifest-derived schema when absent.
  const catalogAbs = path.join(path.dirname(manifestAbs), "catalog.json")
  const catalogSchema = await buildCatalogSchemaContext(catalogAbs)
  const runner = createDispatcherRunner({ manifestPath: manifestAbs, schemaContext: catalogSchema })
  const mhash = await manifestHash(manifestAbs, opts.cwd)

  // Prefer dbt's COMPILED SQL (target/compiled) for the engine lanes — the clean
  // approach (Datafold/Recce/Fusion all render-then-analyze rather than parse Jinja).
  // Use `dbtRoot` (the discovered project root when G3 auto-discovery fired,
  // else opts.cwd) so a subdir invocation still finds `target/compiled/…`
  // next to the discovered manifest instead of falling back to raw Jinja.
  const projectName = await dbtProjectName(dbtRoot)
  // Repo-relative file paths need the git-root → dbt-root prefix stripped
  // so `packages/dbt/models/foo.sql` resolves to `models/foo.sql` inside the
  // dbt project. `path.relative` returns "" when dbtRoot === gitRoot (the
  // repo-root-invoked case) — makeCompiledResolver's `pathPrefix` treats
  // that as a no-op.
  //
  // Canonicalise both roots via `fs.realpath` before computing the relative
  // path. `gitRoot` from `git rev-parse --show-toplevel` is already
  // symlink-resolved; `dbtRoot` is not, so on macOS (`/var` → `/private/var`)
  // or any other symlinked-parent layout the `path.relative` result was a
  // meaningless climb path (`../../var/...`) that never matched incoming
  // repo-relative paths, and compiled SQL was silently missed
  // Falls back gracefully when the
  // realpath call fails (e.g. path deleted mid-run).
  let gitRootReal = gitRoot
  let dbtRootReal = dbtRoot
  try {
    gitRootReal = await realpath(gitRoot)
    dbtRootReal = await realpath(dbtRoot)
  } catch {
    /* keep original values on realpath failure */
  }
  const pathPrefix = path.relative(gitRootReal, dbtRootReal)
  const compiledResolver = opts.getContent
    ? undefined
    : makeCompiledResolver({
        cwd: dbtRootReal,
        projectName,
        pathPrefix,
        headDirs: await compiledHeadDirs(dbtRootReal, manifestAbs),
        projectDir: await projectCompiledDir(dbtRootReal),
      })
  // dbt compiled the working tree. When `--head` names another commit, a model
  // whose working-tree file differs from that commit's version has compiled SQL
  // of the wrong version: it is not used, so the model reads as having no
  // compiled head SQL instead of being analysed against another commit's SQL.
  // The same holds when `--head` is the checked-out commit but the file has uncommitted edits.
  const getCompiled =
    compiledResolver && differsFromHead
      ? async (file: string, side: "old" | "new") => {
          if (side === "new" && (await differsFromHead(file))) return undefined
          return compiledResolver(file, side)
        }
      : compiledResolver
  // Manifest paths are dbt-root relative; changed-file paths are repo relative.
  // A manifest older than the file may predate the PR enabling the model, so
  // only a current manifest exempts it.
  const disabled = disabledModelPaths(manifestAbs)
  const newerThanManifest = disabled.size
    ? await filesNewerThanManifest(manifestAbs, changedFiles, gitRoot, differsFromHead)
    : new Set<string>()
  const modelPrefix = pathPrefix ? pathPrefix.replace(/\\/g, "/") + "/" : ""
  const isDisabledModel = (file: string) =>
    !newerThanManifest.has(file) &&
    disabled.has(modelPrefix && file.startsWith(modelPrefix) ? file.slice(modelPrefix.length) : file)

  // Repo review instructions come from the base commit, like the policy, so a PR cannot
  // change the conventions it is reviewed under; only when the AI lane runs. Scoped files are
  // searched above the files this review covers (its project's files and the outside Python
  // files its AI lane may take). Advisory: a failure to load them is logged and the review
  // runs without them.
  const conventions: LoadedConventions =
    aiOn && aiSwitches.conventions && resolved
      ? await loadTeamConventions(gitRoot, resolved.sha, [...changedFiles, ...aiOutsideFiles].map((f) => f.path))
      : { conventions: [], records: [] }

  const consumerLists = config.consumerColumnLists.length
    ? await loadConsumerLists({
        configs: config.consumerColumnLists,
        gitRoot,
        // The resolved head SHA, as every other read in this run.
        head,
        read: (p) => getContent(p, "new"),
      })
    : undefined
  // The lists at the base too: a PR that removes a list file, or edits it so
  // the pattern stops matching, would otherwise switch the check off unnoticed.
  if (consumerLists && resolved) {
    const atBase = await loadConsumerLists({
      configs: config.consumerColumnLists,
      gitRoot,
      head: resolved.sha,
      read: (p) => showAtRef(gitRoot, resolved.sha, p),
      side: "base",
    })
    // A failed base read holds back approval like a head one: the comparison
    // that would show a list this PR removes did not run.
    consumerLists.errors.push(...atBase.errors)
    consumerLists.dropped = atBase.errors.length
      ? [{ path: ".altimate/review.yml", reason: "consumerColumnLists: the base's lists could not be read, so a list this PR removes would go unnoticed" }]
      : droppedLists(atBase.lists, consumerLists.lists)
  } else if (consumerLists) {
    // No base to read (a CI provider supplied the files): the comparison did not run. Listed,
    // never read as "no list dropped".
    consumerLists.dropped = [
      { path: ".altimate/review.yml", reason: "consumerColumnLists: no base to compare with, so a list this PR removes would go unnoticed" },
    ]
  }

  return runReview({
    resourceNames: () => projectResourceNames(opts.cwd, head, projectRootRel, dbtRoot, layout),
    changedFiles,
    config,
    rubric,
    mode: config.mode,
    runner,
    getContent,
    getCompiled,
    isDisabledModel,
    generatedAt: new Date().toISOString(),
    manifestHash: mhash,
    modelVersion: opts.modelVersion,
    coreVersion: opts.coreVersion,
    // Default cliVersion so agent-invoked callers (dbt_pr_review tool) that
    // don't thread the version get the audit-trail field populated too.
    // Only the CLI command explicitly forwards Installation.VERSION today,
    // so a missing default silently regresses envelope provenance for tool-
    // path verdicts.
    cliVersion: opts.cliVersion ?? Installation.VERSION,
    aiReview: !aiOn
      ? undefined
      : opts.aiLaneTimeoutMs
        ? (input) => runAiReview(input, { laneTimeoutMs: opts.aiLaneTimeoutMs })
        : runAiReview,
    aiLaneTimeoutMs: opts.aiLaneTimeoutMs ? opts.aiLaneTimeoutMs + AI_LANE_GUARD_MS : undefined,
    ...(rulesOff ? { rulesOff } : {}),
    ...(aiOn && aiSwitches.verifyRules ? { aiRuleVerify: (input, deps) => runRuleVerify(input, deps) } : {}),
    aiDisabledReason,
    aiModel: opts.aiModel,
    aiGraphContext: envFlag("ALTIMATE_REVIEW_AI_GRAPH", { fallback: false }),
    aiContextCard: aiSwitches.contextCard,
    aiVerify: aiSwitches.verify,
    aiSwitches,
    ...(aiOutsideFiles.length ? { aiOutsideFiles } : {}),
    reviewDir: gitRoot,
    ...(conventions.conventions.length ? { conventions: conventions.conventions } : {}),
    ...(conventions.records.length ? { conventionRecords: conventions.records } : {}),
    // The verifier's project search: the files are listed here and filtered by
    // its allowlist (`verifierPaths`), then searched by literal path.
    projectFiles: () => (head ? listFilesAt(gitRoot, head) : listWorkingTreeFiles(gitRoot)),
    grepFiles: (pattern, files) => grepFixedInFiles(gitRoot, head, pattern, files),
    // A symlink in the working tree (followed by a read, and by dbt when it compiled the model),
    // or one recorded in the head commit's tree (mode 120000): its content is never sent to the AI.
    // Content from the caller's own resolver (no git) is checked against the checkout as well: the
    // AI screen refuses every path when no checker is given.
    isSymlink: head && needGit ? symlinkAtRef(gitRoot, head) : (p) => isSymlinkInside(gitRoot, p),
    // Every changed path (filtered by the orchestrator): the AI's test-gap list and the verifier's test files.
    prFiles: opts.prFiles ?? collected.map((f) => f.path),
    prTitle: opts.prTitle,
    prBody: opts.prBody,
    explainTier: opts.explainTier,
    forceTier: opts.forceTier,
    staleManifest,
    layout,
    suppressPortability: shouldSuppressPortability(config.portability, dialectKnown),
    portabilityTargets: await projectAdapters(opts.cwd, head, projectRootRel),
    dialectKnown,
    consumerLists,
    policy: {
      source: policy.source,
      hash: policy.hash,
      changedInPr: policy.changedInPr.length ? policy.changedInPr : undefined,
      posting: config.posting,
    },
    scope: {
      baseRef: resolved?.ref ?? opts.base,
      baseSha: resolved?.sha,
      baseSource: resolved?.source,
      projectRoot: projectRootRel,
      outOfScopeFiles: scoped.outOfScope || undefined,
      movedUnchangedFiles: scoped.movedUnchanged || undefined,
      notReviewed: [
        ...scoped.outOfScopePaths.map((path) => ({ path, reason: `outside the dbt project (${projectRootRel || "."})` })),
        ...scoped.movedUnchangedPaths.map((path) => ({ path, reason: "moved without edits; not re-reviewed" })),
      ],
    },
  })
}

/** Drop cross-engine portability advice? An explicit `portability` setting
 *  wins (even when the engine is unknown); unset, drop it once the engine is
 *  known (configured or detected from the manifest). */
export function shouldSuppressPortability(portability: boolean | undefined, dialectKnown: boolean): boolean {
  return portability === undefined ? dialectKnown : !portability
}

/**
 * The pull/merge request's title and description from the CI environment, so
 * the AI lane can check the change against its stated intent. GitHub: the
 * `pull_request` object in GITHUB_EVENT_PATH. GitLab: CI_MERGE_REQUEST_TITLE /
 * CI_MERGE_REQUEST_DESCRIPTION. Empty outside a PR/MR run.
 */
export async function prContextFromEnv(env: NodeJS.ProcessEnv = process.env): Promise<{ prTitle?: string; prBody?: string }> {
  if (env.GITHUB_EVENT_PATH) {
    try {
      const pr = JSON.parse(await readFile(env.GITHUB_EVENT_PATH, "utf8"))?.pull_request
      if (pr) {
        return {
          prTitle: typeof pr.title === "string" && pr.title ? pr.title : undefined,
          prBody: typeof pr.body === "string" && pr.body ? pr.body : undefined,
        }
      }
    } catch {
      /* unreadable event file: try GitLab */
    }
  }
  return {
    prTitle: env.CI_MERGE_REQUEST_TITLE || undefined,
    prBody: env.CI_MERGE_REQUEST_DESCRIPTION || undefined,
  }
}

/**
 * The dbt project being reviewed: the nearest directory at or above `cwd`
 * (not above the repo root) holding dbt_project.yml; else the project that
 * owns the configured manifest (`<project>/target/manifest.json`).
 */
async function findDbtProject(
  cwd: string,
  gitRoot: string,
  manifestAbs: string,
  head?: string,
): Promise<string | undefined> {
  const hasProjectFile = async (dir: string) => {
    // Under `--head`, a directory inside the repository has a project file when the head commit does.
    const rel = head ? await repoRelative(gitRoot, dir, true) : undefined
    for (const fn of ["dbt_project.yml", "dbt_project.yaml"]) {
      if (rel !== undefined) {
        if ((await showAtRef(gitRoot, head!, rel ? `${rel}/${fn}` : fn)) !== undefined) return true
        continue
      }
      try {
        await access(path.join(dir, fn))
        return true
      } catch {
        /* try next */
      }
    }
    return false
  }
  let stop = path.resolve(gitRoot)
  try {
    stop = await realpath(stop)
  } catch {
    /* keep unresolved */
  }
  let dir = path.resolve(cwd)
  try {
    dir = await realpath(dir)
  } catch {
    /* keep unresolved */
  }
  for (;;) {
    if (await hasProjectFile(dir)) return dir
    if (dir === stop || path.dirname(dir) === dir) break
    dir = path.dirname(dir)
  }
  const owner = path.dirname(path.dirname(manifestAbs))
  return (await hasProjectFile(owner)) ? owner : undefined
}

/** `dir` relative to the repo root in POSIX form, or undefined when unknown
 *  or outside the repo. */
async function repoRelative(gitRoot: string, dir: string, known: boolean): Promise<string | undefined> {
  if (!known) return undefined
  let a = gitRoot
  let b = dir
  try {
    a = await realpath(gitRoot)
    b = await realpath(dir)
  } catch {
    /* compare unresolved */
  }
  const rel = path.relative(a, b).replace(/\\/g, "/")
  if (rel.startsWith("..") || path.isAbsolute(rel)) return undefined
  return rel
}

const RESOURCE_FILE = /\.(sql|py|csv)$/i
const resourceName = (f: string) => path.basename(f).replace(RESOURCE_FILE, "").toLowerCase()

/**
 * Adapters the project's own macros carry variants for (`postgres__x`,
 * `snowflake__x`, ...). A project with variants for several adapters is meant
 * to run on all of them, so portability advice is judged against each one,
 * not just the adapter this checkout is configured for.
 */
export async function projectAdapters(
  cwd: string,
  head: string | undefined,
  projectRootRel: string | undefined,
): Promise<string[]> {
  if (projectRootRel === undefined) return []
  const prefix = projectRootRel ? projectRootRel + "/" : ""
  const lines = await grepMatchesAt(cwd, head, `macro[[:space:]]+(${ADAPTERS.join("|")})__`, `${prefix}*.sql`)
  const seen = new Set<string>()
  for (const line of lines ?? []) {
    if (line.includes("/dbt_packages/")) continue
    const m = /macro\s+(\w+?)__$/.exec(line)
    if (m) seen.add(m[1] === "presto" ? "trino" : m[1])
  }
  return [...seen].sort()
}

/**
 * Names `ref()` can resolve to: model/seed/snapshot files in the repo at head,
 * `{% snapshot name %}` blocks, snapshots defined in YAML, and the resources of
 * installed packages (`dbt_packages/`, following `local:` package symlinks).
 * Undefined when that can't be known: no project root, git can't list the tree
 * or search it, a snapshot YAML can't be read or parsed, or packages are
 * declared but `dbt_packages` can't be read in full.
 */
export async function projectResourceNames(
  cwd: string,
  head: string | undefined,
  projectRootRel: string | undefined,
  dbtRoot: string,
  /** The project's layout: resource directories outside the project root (`model-paths:
   *  ["../shared/models"]`) hold refable resources too. */
  layout?: DbtProjectLayout,
): Promise<Set<string> | undefined> {
  if (projectRootRel === undefined) return undefined
  const files = await listFilesAt(cwd, head)
  if (!files) return undefined
  // Working-tree review: models added but not yet committed are refable too.
  if (head === undefined) files.push(...((await listWorkingTreeFiles(cwd)) ?? []))
  const prefix = projectRootRel ? projectRootRel + "/" : ""
  const outside = prefix
    ? [...new Set((layout ? resolvedLayoutDirs(layout) : []).map((d) => d.dir + "/"))].filter((d) => !d.startsWith(prefix))
    : []
  const roots = [prefix, ...outside]
  const names = new Set<string>()
  for (const f of files) if (roots.some((r) => f.startsWith(r)) && RESOURCE_FILE.test(f)) names.add(resourceName(f))
  /** Matches of `pattern` under every root; undefined when any search failed. */
  const grepRoots = async (pattern: string, glob: string) => {
    const all: string[] = []
    for (const r of roots) {
      const lines = await grepMatchesAt(cwd, head, pattern, `${r}${glob}`)
      if (!lines) return undefined
      all.push(...lines)
    }
    return all
  }
  // A snapshot is refed by its block name, which need not match its file name.
  const blocks = await grepRoots(SNAPSHOT_BLOCK_GREP, "*.sql")
  if (!blocks) return undefined
  for (const line of blocks) for (const n of snapshotBlockNames(line)) names.add(n)
  // Working-tree review reads the files on disk, from the repository root.
  const repoRoot = head ? undefined : await gitRepoRoot(cwd)
  // dbt 1.9+ snapshots can be YAML-only (`snapshots: - name: x  relation: ...`), with no .sql file.
  const yamlSnapshots = await grepRoots("^snapshots:", "*.yml")
  if (!yamlSnapshots) return undefined
  for (const line of yamlSnapshots) {
    const rel = line.slice(line.indexOf(":") + 1, line.lastIndexOf(":snapshots:"))
    if (rel.includes("/dbt_packages/")) continue
    let doc: { snapshots?: { name?: unknown }[] } | null = null
    try {
      const text = head ? await showAtRef(cwd, head, rel) : await readFile(path.join(repoRoot ?? cwd, rel), "utf8")
      doc = YAML.parse(text ?? "")
    } catch {
      // Its snapshot names are unknown, so a ref to one cannot be called missing.
      return undefined
    }
    for (const snap of Array.isArray(doc?.snapshots) ? doc.snapshots : []) if (typeof snap?.name === "string") names.add(snap.name.toLowerCase())
  }
  if (files.includes(prefix + "packages.yml") || files.includes(prefix + "dependencies.yml")) {
    if (!(await addPackageResources(path.join(dbtRoot, "dbt_packages"), names))) return undefined
  }
  return names
}

const SNAPSHOT_BLOCK_GREP = "\\{%-?[[:space:]]*snapshot[[:space:]]+[A-Za-z0-9_]+"
const snapshotBlockNames = (text: string) =>
  [...text.matchAll(/\{%-?\s*snapshot\s+(\w+)/g)].map((m) => m[1].toLowerCase())

/**
 * Resource names under an installed-packages directory, added to `names`. dbt
 * installs a `local:` package as a symlink, which is followed. False when any
 * directory or link in it cannot be read: the listing would be incomplete.
 */
async function addPackageResources(pkgDir: string, names: Set<string>): Promise<boolean> {
  const seen = new Set<string>()
  const walk = async (dir: string, depth: number): Promise<boolean> => {
    let real: string
    let entries
    try {
      real = await realpath(dir)
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return false
    }
    // A link back into a directory already walked (a cycle, or two links to one package).
    if (seen.has(real)) return true
    seen.add(real)
    for (const e of entries) {
      const full = path.join(dir, e.name)
      let isDir = e.isDirectory()
      let isFile = e.isFile()
      if (e.isSymbolicLink()) {
        const target = await stat(full).catch(() => undefined)
        if (!target) return false
        isDir = target.isDirectory()
        isFile = target.isFile()
      }
      if (isDir && e.name !== ".git") {
        if (depth >= 12 || !(await walk(full, depth + 1))) return false
      } else if (isFile && RESOURCE_FILE.test(e.name)) {
        names.add(resourceName(e.name))
        // A package's snapshots are refed by block name too.
        if (/\.sql$/i.test(e.name) && /(^|\/)snapshots\//.test(full)) {
          const text = await readFile(full, "utf8").catch(() => undefined)
          if (text === undefined) return false
          for (const n of snapshotBlockNames(text)) names.add(n)
        }
      }
    }
    return true
  }
  return walk(pkgDir, 0)
}

/** Time the team-conventions loader may take; past it the review runs without conventions. */
export const CONVENTIONS_LOAD_MS = 20_000

/** The git reads behind the team conventions (replaceable in tests). */
export const conventionsGit = {
  probe: (gitRoot: string, sha: string, paths: string[]) => lsTreePaths(gitRoot, sha, paths),
  read: (gitRoot: string, sha: string, rel: string) => showAtRef(gitRoot, sha, rel),
  load: (input: LoadConventionsInput) => loadConventions(input),
}

/**
 * The team conventions at the base commit `sha`, probing only the candidate paths. Never
 * throws: a failure (git, a timeout, anything else) writes a fixed-text note and the masked
 * detail to the job log (`reportFailure`) and returns no conventions, so the review, its
 * verdict and its exit code are those of a run without them. Skipped and cut files get a
 * fixed-text job-log line each; their records go on the envelope.
 */
export async function loadTeamConventions(gitRoot: string, sha: string, changedPaths: string[]): Promise<LoadedConventions> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const loaded = await Promise.race([
      conventionsGit.load({
        readBase: (rel) => conventionsGit.read(gitRoot, sha, rel),
        probeBase: (files, dirs) => conventionsGit.probe(gitRoot, sha, [...files, ...dirs]),
        changedPaths,
        onError: (rel, err) => reportFailure("ai_error", { check: "conventions", path: rel, side: "base" }, err),
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("the team conventions did not load in time")), CONVENTIONS_LOAD_MS)
      }),
    ])
    for (const line of conventionLogLines(loaded.records)) process.stderr.write(line + "\n")
    return loaded
  } catch (err) {
    process.stderr.write(`⚠️  ${reportFailure("ai_error", { check: "conventions" }, err).message}\n`)
    return { conventions: [], records: [] }
  } finally {
    clearTimeout(timer)
  }
}
