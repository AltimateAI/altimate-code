import { describe, test, expect, beforeAll, afterAll } from "bun:test"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import YAML from "yaml"
import { compiledHeadDirs, makeCompiledResolver } from "../../src/altimate/review/compiled"

/** The GitHub Action's optional artifact preparation stays opt-in and injection-safe. */
const actionPath = path.join(import.meta.dir, "../../../../github/review/action.yml")

describe("action: dbt_prepare", () => {
  test("is opt-in, and its script reads inputs only from env", async () => {
    const action = YAML.parse(await fs.readFile(actionPath, "utf8"))
    expect(action.inputs.dbt_prepare.default).toBe("none")
    expect(action.inputs.dbt_command.default).toBe("dbt")
    const steps: Array<{ name: string; if?: string; run?: string; env?: Record<string, string> }> = action.runs.steps
    const prep = steps.find((s) => s.name === "Prepare dbt artifacts")!
    const review = steps.findIndex((s) => s.name === "Run dbt PR review")
    expect(steps.indexOf(prep)).toBeLessThan(review)
    expect(prep.if).toBe("inputs.dbt_prepare != 'none'")
    expect(prep.run).not.toContain("${{")
    expect(prep.env?.IN_DBT).toBe("${{ inputs.dbt_command }}")
    // The base is compiled into target-base/, where the compiled-SQL resolver looks.
    expect(prep.run).toContain('"$PROJECT/target-base"')
  })

  test("a failed docs generate or base checkout warns and lets the review run", async () => {
    const action = YAML.parse(await fs.readFile(actionPath, "utf8"))
    const prep = (action.runs.steps as Array<{ name: string; run?: string }>).find((s) => s.name === "Prepare dbt artifacts")!
    const run = prep.run!
    expect(run).toMatch(/docs generate[^\n]*\) \|\|\n\s*echo "::warning::/)
    expect(run).toMatch(/git worktree add[^\n]*\|\| \{ echo "::warning::/)
  })

  test("a mismatched head, an empty dbt_command or a failed head compile never builds the wrong artifacts or fails the job", async () => {
    const action = YAML.parse(await fs.readFile(actionPath, "utf8"))
    const prep = (action.runs.steps as Array<{ name: string; run?: string; env?: Record<string, string> }>).find(
      (s) => s.name === "Prepare dbt artifacts",
    )!
    const run = prep.run!
    expect(prep.env?.IN_HEAD).toBe("${{ inputs.head }}")
    expect(prep.env?.IN_MANIFEST).toBe("${{ inputs.manifest_path }}")
    expect(run).toMatch(/\$\{#DBT\[@\]\} -eq 0 \]\]; then echo "::error::/)
    // The head check runs before anything is compiled.
    expect(run.indexOf('"$IN_HEAD^{commit}"')).toBeLessThan(run.indexOf('build "$PROJECT"'))
    expect(run).toMatch(/if ! build "\$PROJECT" "\$TARGET"; then\n\s*echo "::warning::/)
    expect(run).toContain('cp "$PROJECT/profiles.yml" "$WT/$REL/profiles.yml"')
    expect(action.inputs.dbt_prepare.description).not.toContain("usually works offline")
  })
})

/**
 * The prepare script itself, run against a throwaway git repo with a stub
 * `dbt` that writes the model's SQL into `--target-path`. The review's
 * compiled-SQL resolver (as `run.ts` builds it) must then find what was built.
 */
describe("action: dbt_prepare, run with a stub dbt", () => {
  let tmp: string
  let script: string
  const git = (cwd: string, ...args: string[]) => {
    const r = Bun.spawnSync(["git", "-c", "user.email=t@example.invalid", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd })
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`)
  }

  beforeAll(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "review-prepare-"))
    const action = YAML.parse(await fs.readFile(actionPath, "utf8"))
    script = (action.runs.steps as Array<{ name: string; run?: string }>).find((s) => s.name === "Prepare dbt artifacts")!.run!
    await fs.mkdir(path.join(tmp, "bin"))
    // Stub dbt: `compile` copies each model into <target>/compiled/shop/, or fails when DBT_FAIL is set.
    await fs.writeFile(
      path.join(tmp, "bin", "dbt"),
      [
        "#!/usr/bin/env bash",
        "cmd=$1; shift; tp=target",
        'while [[ $# -gt 0 ]]; do [[ $1 == --target-path ]] && { tp=$2; shift; }; shift; done',
        '[[ $cmd == compile ]] || exit 0',
        '[[ -n "${DBT_FAIL:-}" ]] && exit 1',
        'mkdir -p "$tp/compiled/shop/models" && cp models/a.sql "$tp/compiled/shop/models/a.sql" && echo "{}" > "$tp/manifest.json"',
        "",
      ].join("\n"),
      { mode: 0o755 },
    )
  })
  afterAll(async () => {
    await fs.rm(tmp, { recursive: true, force: true })
  })

  /** A repo whose `main` has `select 1 as id` and whose checked-out PR branch changes it. */
  async function repo(name: string): Promise<string> {
    const dir = path.join(tmp, name)
    await fs.mkdir(path.join(dir, "models"), { recursive: true })
    await fs.writeFile(path.join(dir, "dbt_project.yml"), "name: shop\n")
    await fs.writeFile(path.join(dir, "models", "a.sql"), "select 1 as id\n")
    git(dir, "init", "-q", "-b", "main")
    git(dir, "add", "-A")
    git(dir, "commit", "-qm", "base")
    git(dir, "checkout", "-qb", "pr")
    await fs.writeFile(path.join(dir, "models", "a.sql"), "select 1 as id, 2 as b\n")
    git(dir, "commit", "-qam", "pr")
    // A target-base/ left behind by an earlier run.
    await fs.mkdir(path.join(dir, "target-base", "compiled", "shop", "models"), { recursive: true })
    await fs.writeFile(path.join(dir, "target-base", "compiled", "shop", "models", "a.sql"), "STALE\n")
    return dir
  }

  function prepare(dir: string, env: Record<string, string>) {
    const runner = path.join(tmp, `runner-${path.basename(dir)}`)
    return Bun.spawnSync(["bash", "-c", script], {
      cwd: dir,
      env: {
        PATH: `${path.join(tmp, "bin")}:${process.env.PATH}`,
        HOME: tmp,
        RUNNER_TEMP: runner,
        IN_PREPARE: "compile",
        IN_DBT: "dbt",
        IN_PROFILES: "",
        IN_PROJECT_DIR: ".",
        IN_MANIFEST: "",
        IN_BASE: "",
        IN_HEAD: "",
        EVENT_BASE: "",
        ...env,
      },
    })
  }

  async function resolve(dir: string, manifest: string) {
    const r = makeCompiledResolver({ cwd: dir, projectName: "shop", headDirs: await compiledHeadDirs(dir, manifest) })
    return { head: await r("models/a.sql", "new"), base: await r("models/a.sql", "old") }
  }

  test("with a non-default manifest_path the review finds the compiled head, and the merge-base lands in target-base/", async () => {
    await fs.mkdir(path.join(tmp, "runner-custom"), { recursive: true })
    const dir = await repo("custom")
    const r = prepare(dir, { IN_MANIFEST: "build/manifest.json", IN_BASE: "main" })
    expect(r.exitCode).toBe(0)
    expect(await fs.readFile(path.join(dir, "build", "manifest.json"), "utf8")).toBe("{}\n")
    expect(await resolve(dir, "build/manifest.json")).toEqual({ head: "select 1 as id, 2 as b\n", base: "select 1 as id\n" })
  })

  test("a project_dir outside the checkout is skipped, and nothing outside it is removed", async () => {
    const dir = await repo("outside")
    // `..` from the checkout is `tmp`, which holds a target-base/ of its own.
    await fs.mkdir(path.join(tmp, "target-base"), { recursive: true })
    await fs.writeFile(path.join(tmp, "target-base", "keep"), "keep\n")
    const r = prepare(dir, { IN_PROJECT_DIR: "..", IN_BASE: "main" })
    expect(r.exitCode).toBe(0)
    expect(r.stdout.toString()).toContain("::warning::project_dir (..) is not inside the checked-out repository")
    expect(await fs.readFile(path.join(tmp, "target-base", "keep"), "utf8")).toBe("keep\n")
    // Another git repository next to the checkout is outside it too.
    const other = await repo("other")
    const r2 = prepare(dir, { IN_PROJECT_DIR: "../other", IN_BASE: "main" })
    expect(r2.exitCode).toBe(0)
    expect(r2.stdout.toString()).toContain("is not inside the checked-out repository")
    expect(await fs.readFile(path.join(other, "target-base", "compiled", "shop", "models", "a.sql"), "utf8")).toBe("STALE\n")
    // A folder inside the workspace that is not a git checkout is skipped as well.
    const plain = path.join(tmp, "plain")
    await fs.mkdir(path.join(plain, "target-base"), { recursive: true })
    await fs.writeFile(path.join(plain, "target-base", "keep"), "keep\n")
    const r3 = prepare(dir, { IN_PROJECT_DIR: "../plain", GITHUB_WORKSPACE: tmp })
    expect(r3.exitCode).toBe(0)
    expect(r3.stdout.toString()).toContain("is not inside the checked-out repository")
    expect(await fs.readFile(path.join(plain, "target-base", "keep"), "utf8")).toBe("keep\n")
  })

  test("a project the PR adds has no base to compile: nothing lands in its target-base/", async () => {
    await fs.mkdir(path.join(tmp, "runner-added"), { recursive: true })
    const dir = await repo("added")
    await fs.mkdir(path.join(dir, "newproj", "models"), { recursive: true })
    await fs.writeFile(path.join(dir, "newproj", "dbt_project.yml"), "name: shop\n")
    await fs.writeFile(path.join(dir, "newproj", "models", "a.sql"), "select 9 as z\n")
    git(dir, "add", "newproj")
    git(dir, "commit", "-qm", "add project")
    const r = prepare(dir, { IN_PROJECT_DIR: "newproj", IN_BASE: "main" })
    expect(r.exitCode).toBe(0)
    expect(r.stdout.toString()).toContain("no dbt project at this path")
    // The root project's base SQL is not written into the new project's base side.
    expect(await fs.readdir(path.join(dir, "newproj")).then((e) => e.includes("target-base"))).toBe(false)
  })

  test("a base or head that git would read as an option or a refspec skips preparing", async () => {
    const dir = await repo("badref")
    const envs: Array<Record<string, string>> = [{ IN_BASE: "main:refs/heads/x" }, { IN_BASE: "+main" }, { IN_HEAD: "--output=x" }]
    for (const env of envs) {
      const r = prepare(dir, env)
      expect(r.exitCode).toBe(0)
      expect(r.stdout.toString()).toContain("::warning::base and head must be plain git refs")
      expect(await fs.readdir(dir).then((e) => e.includes("target") || e.includes("target-base"))).toBe(false)
    }
  })

  test("a base that becomes an option once `origin/` is stripped skips the base compile", async () => {
    const dir = await repo("striporigin")
    const envs: Array<Record<string, string>> = [{ IN_BASE: "origin/--output=x" }, { EVENT_BASE: "origin/-x" }]
    for (const env of envs) {
      const r = prepare(dir, env)
      expect(r.exitCode).toBe(0)
      expect(r.stdout.toString()).toContain("::warning::base must be a plain git ref")
      expect(await fs.readdir(dir).then((e) => e.includes("target-base"))).toBe(false)
    }
  })

  test("compiled SQL the PR committed is removed before the head compile, so a failed compile leaves none", async () => {
    const dir = await repo("committed")
    await fs.mkdir(path.join(dir, "target", "compiled", "shop", "models"), { recursive: true })
    await fs.writeFile(path.join(dir, "target", "compiled", "shop", "models", "a.sql"), "COMMITTED\n")
    await fs.writeFile(path.join(dir, "target", "manifest.json"), "{}")
    expect(prepare(dir, { DBT_FAIL: "1", IN_BASE: "main" }).exitCode).toBe(0)
    expect((await resolve(dir, "target/manifest.json")).head).toBeUndefined()
    // A manifest_path outside the project: nothing there is touched.
    const outside = path.join(tmp, "outside-target")
    await fs.mkdir(path.join(outside, "compiled"), { recursive: true })
    await fs.writeFile(path.join(outside, "compiled", "keep"), "keep\n")
    const other = await repo("committed-outside")
    expect(prepare(other, { DBT_FAIL: "1", IN_MANIFEST: path.join(outside, "manifest.json") }).exitCode).toBe(0)
    expect(await fs.readFile(path.join(outside, "compiled", "keep"), "utf8")).toBe("keep\n")
  })

  test("a stale target-base/ is removed even when the step exits early", async () => {
    // No base branch known: the base compile is skipped.
    const noBase = await repo("nobase")
    expect(prepare(noBase, {}).exitCode).toBe(0)
    expect((await resolve(noBase, "target/manifest.json")).base).toBeUndefined()
    // The head compile fails: the step stops before anything else.
    const failed = await repo("failed")
    expect(prepare(failed, { DBT_FAIL: "1", IN_BASE: "main" }).exitCode).toBe(0)
    expect(await resolve(failed, "target/manifest.json")).toEqual({ head: undefined, base: undefined })
  })
})
