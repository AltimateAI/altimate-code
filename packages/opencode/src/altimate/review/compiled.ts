import { promises as fs } from "node:fs"
import path from "node:path"
import YAML from "yaml"
import { safeReadInside } from "./git"
import { DEFAULT_DBT_DIRS, type DbtProjectLayout } from "./diff-filter"
import { resolveDbtTargetPath } from "../validators/validator-utils"
import { loadRawManifest } from "../native/dbt/helpers"

/**
 * Resolve dbt's COMPILED SQL for static analysis.
 *
 * dbt models are Jinja templates; the SQL-AST engine (equivalence/check/grade)
 * needs rendered SQL. Re-implementing Jinja (regex or even minijinja) is the
 * wrong layer — dbt already renders correctly. So, exactly like Datafold and
 * Recce, and mirroring dbt-Fusion's render-then-analyze split, we consume dbt's
 * own compiled output:
 *
 *   - HEAD side → `<target>/compiled/<project>/<model path>` (written by `dbt compile`;
 *     `<target>` is the manifest's directory, else the project's target path)
 *   - BASE side → `target-base/compiled/<project>/<model path>` (Recce's convention:
 *     the base ref compiled into a sibling target dir)
 *
 * When no compiled artifact exists (no `dbt compile` ran, or a raw single-file
 * diff), raw Jinja is never sent to the engine: a templated model skips the
 * engine lanes and is recorded in `scope.unverified`. A proper offline renderer
 * (minijinja + dbt builtin stubs, à la dbt-Fusion) is the documented future
 * fallback; it is intentionally NOT a regex strip.
 */

/** Read the dbt project name from dbt_project.yml (needed for the compiled path). */
export async function dbtProjectName(cwd: string): Promise<string | undefined> {
  for (const f of ["dbt_project.yml", "dbt_project.yaml"]) {
    try {
      const doc = YAML.parse(await fs.readFile(path.join(cwd, f), "utf8"))
      if (doc?.name) return String(doc.name)
    } catch {
      /* try next */
    }
  }
  return undefined
}

const LAYOUT_KEYS: Record<keyof DbtProjectLayout["dirs"], string> = {
  model: "model-paths",
  snapshot: "snapshot-paths",
  seed: "seed-paths",
  macro: "macro-paths",
  test: "test-paths",
  analysis: "analysis-paths",
}

/**
 * Read the project's directory layout (`model-paths`, `snapshot-paths`, …)
 * from dbt_project.yml, falling back to dbt's defaults per key. `root` is the
 * project directory relative to the repository root. Undefined when there is
 * no readable dbt_project.yml in `projectDir` (or at the head commit, with `read`).
 */
export async function dbtProjectLayout(
  projectDir: string,
  root: string,
  /** Reader of a file in the project at the head commit (`--head`); default the working tree. */
  read?: (file: string) => Promise<string | undefined>,
): Promise<DbtProjectLayout | undefined> {
  for (const f of ["dbt_project.yml", "dbt_project.yaml"]) {
    // A failed read at the head ref throws: the review must not run on a guessed layout.
    const text = read ? await read(f) : await fs.readFile(path.join(projectDir, f), "utf8").catch(() => undefined)
    if (text === undefined) continue
    const layout = parseDbtProjectLayout(text, root)
    if (layout) return layout
  }
  return undefined
}

/** The layout a dbt_project.yml text declares (see dbtProjectLayout); undefined when it does not parse. */
export function parseDbtProjectLayout(text: string, root: string): DbtProjectLayout | undefined {
  let doc: any
  try {
    doc = YAML.parse(text)
  } catch {
    return undefined
  }
  const dirs = { ...DEFAULT_DBT_DIRS }
  for (const [role, key] of Object.entries(LAYOUT_KEYS) as Array<[keyof typeof dirs, string]>) {
    const v = doc?.[key]
    if (Array.isArray(v) && v.length && v.every((x) => typeof x === "string")) dirs[role] = v
  }
  return { root: root.replace(/\\/g, "/"), dirs }
}

export interface CompiledResolverOptions {
  /** dbt project root (the dir containing `dbt_project.yml`). */
  cwd: string
  projectName?: string
  /** Directory holding HEAD-side compiled SQL (relative to cwd). */
  headDir?: string
  /** HEAD-side compiled directories (absolute or relative to cwd), tried in
   *  order; overrides `headDir`. */
  headDirs?: string[]
  /** The project's own compiled directory (its target path). Reading the head
   *  from any other folder is announced once on stderr, so a stale or
   *  unexpected folder is visible. */
  projectDir?: string
  /** Directory holding BASE-side compiled SQL (relative to cwd). */
  baseDir?: string
  /** Prefix within the repo-relative file path that maps to `cwd`.
   *  For a monorepo where the dbt project lives at `packages/dbt/`, callers
   *  pass `pathPrefix: "packages/dbt"` so a repo-relative path like
   *  `packages/dbt/models/foo.sql` resolves inside the dbt project root as
   *  `models/foo.sql` before joining with `target/compiled/<project>/`.
   *  Omit when `cwd` IS the repo root. */
  pathPrefix?: string
}

/**
 * Build a resolver that returns dbt-compiled SQL for a model file + side, or
 * undefined when no compiled artifact is present.
 */
export function makeCompiledResolver(opts: CompiledResolverOptions) {
  const project = opts.projectName
  const headDirs = opts.headDirs?.length ? opts.headDirs : [opts.headDir ?? "target/compiled"]
  const baseDir = opts.baseDir ?? "target-base/compiled"
  const projectDir = opts.projectDir ? path.resolve(opts.cwd, opts.projectDir) : undefined
  let announced = false
  // Normalise the prefix so both "" and "." mean "no prefix". Match against
  // git-style forward slashes because `git diff --name-status` always emits
  // POSIX separators regardless of platform. `path.relative()` on Windows
  // returns backslashes, so callers passing that verbatim would produce a
  // prefix that never matches — normalise here.
  const prefix =
    opts.pathPrefix && opts.pathPrefix !== "."
      ? opts.pathPrefix.replace(/\\/g, "/").replace(/\/+$/, "")
      : ""

  return async (file: string, side: "old" | "new"): Promise<string | undefined> => {
    if (!project) return undefined
    // When the dbt project sits inside a subdir of the repo, `file` (from
    // `git diff --name-status`) is repo-root relative and always uses
    // POSIX separators. Strip the mapped prefix so it becomes dbt-root
    // relative before joining with `cwd` (which IS the dbt root). Without
    // this the compiled resolver silently misses in monorepo layouts.
    const rel = prefix && (file === prefix || file.startsWith(prefix + "/")) ? file.slice(prefix.length + 1) : file
    const roots = side === "new" ? headDirs : [baseDir]
    for (const root of roots) {
      const compiledRoot = path.resolve(opts.cwd, root, project)
      // Shared realpath containment check — matches makeContentResolver's
      // symlink-safe read so a future tweak to the containment logic can't
      // leave one call site behind.
      const sql = await safeReadInside(compiledRoot, rel)
      if (sql === undefined) continue
      if (side === "new" && projectDir && !announced) {
        // Real paths: a checkout reached through a symlink (`/var` →
        // `/private/var`) names the same folder two ways.
        const dir = path.resolve(opts.cwd, root)
        if ((await realOrSelf(dir)) !== (await realOrSelf(projectDir)) && !announced) {
          announced = true
          process.stderr.write(`ℹ️  reading compiled head SQL from ${dir} (project target: ${projectDir}).\n`)
        }
      }
      return sql
    }
    return undefined
  }
}

async function realOrSelf(p: string): Promise<string> {
  return fs.realpath(p).catch(() => p)
}

/**
 * HEAD-side compiled directories, most specific first: the manifest's own
 * directory (the run that produced the manifest wrote its compiled SQL beside
 * it), then the project's target path (`DBT_TARGET_PATH`, `target-path:`),
 * then dbt's default. A project compiled into `ci_target/` otherwise reads as
 * never compiled and can never be approved.
 */
export async function compiledHeadDirs(dbtRoot: string, manifestPath?: string): Promise<string[]> {
  const dirs = [
    ...(manifestPath ? [path.join(path.dirname(path.resolve(dbtRoot, manifestPath)), "compiled")] : []),
    await projectCompiledDir(dbtRoot),
    path.join(dbtRoot, "target", "compiled"),
  ]
  return [...new Set(dirs.map((d) => path.resolve(d)))]
}

/** The compiled folder of the project's target path (`DBT_TARGET_PATH`, `target-path:`, else `target`). */
export async function projectCompiledDir(dbtRoot: string): Promise<string> {
  return path.resolve(await resolveDbtTargetPath(dbtRoot), "compiled")
}

/**
 * dbt-root-relative paths of models the manifest marks disabled
 * (`config.enabled: false` in `nodes`, or listed only under `disabled`). dbt
 * does not compile them, so a missing compiled file is expected, not a gap.
 * Empty when the manifest is missing or unreadable.
 */
export function disabledModelPaths(manifestPath: string): Set<string> {
  let manifest: any
  try {
    manifest = loadRawManifest(manifestPath)
  } catch {
    return new Set()
  }
  const enabled = new Set<string>()
  const disabled = new Set<string>()
  const filePath = (n: any) =>
    typeof n?.original_file_path === "string" ? n.original_file_path.replace(/\\/g, "/") : undefined
  for (const n of Object.values<any>(manifest?.nodes ?? {})) {
    const p = n?.resource_type === "model" ? filePath(n) : undefined
    if (p) (n.config?.enabled === false ? disabled : enabled).add(p)
  }
  // `disabled` maps a unique_id to a list of nodes (dbt >= 1.0), or to one node.
  for (const entry of Object.values<any>(manifest?.disabled ?? {})) {
    for (const n of Array.isArray(entry) ? entry : [entry]) {
      const p = n?.resource_type === "model" ? filePath(n) : undefined
      if (p) disabled.add(p)
    }
  }
  // A path with an enabled node (another version of the model) is compiled.
  for (const p of enabled) disabled.delete(p)
  return disabled
}
