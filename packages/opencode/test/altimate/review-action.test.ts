import { describe, test, expect, beforeAll, afterAll } from "bun:test"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import YAML from "yaml"
import { compiledHeadDirs, makeCompiledResolver } from "../../src/altimate/review/compiled"
import { actionStep, actionSteps, runStep, spawnStep, stubAltimate } from "./_fixtures/action-steps"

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

  test("PR code runs before any credential exists, and the key reaches only the review step's environment", async () => {
    const action = YAML.parse(await fs.readFile(actionPath, "utf8"))
    const steps: Array<{ name: string; run?: string; env?: Record<string, string> }> = action.runs.steps
    const at = (name: string) => steps.findIndex((s) => s.name === name)
    expect(at("Prepare dbt artifacts")).toBeGreaterThan(-1)
    // Nothing but the review step runs after PR code: the input check comes before it too.
    expect(at("Check advisory reviewer model inputs")).toBeLessThan(at("Prepare dbt artifacts"))
    expect(at("Prepare dbt artifacts")).toBe(at("Run dbt PR review") - 1)
    expect(at("Run dbt PR review")).toBe(steps.length - 1)
    // Nothing is written to $GITHUB_ENV (which every later step of the job would see); only PATH to $GITHUB_PATH.
    for (const s of steps) expect(s.run ?? "").not.toMatch(/>>?\s*"?\$\{?GITHUB_ENV/)
    // The secret inputs appear raw only in the review step's `env:`; the check sees whether they are set.
    const secret = /inputs\.(altimate_api_key|model_api_key)/
    for (const s of steps) {
      const raw = Object.values(s.env ?? {}).filter((v) => secret.test(v) && !/!= ''/.test(v))
      expect({ step: s.name, raw: raw.length }).toEqual({ step: s.name, raw: s.name === "Run dbt PR review" ? 2 : 0 })
      expect(s.run ?? "").not.toMatch(/\$\{\{/)
    }
  })

  test("a mismatched head or a failed head compile never builds the wrong artifacts or fails the job; an empty dbt_command is an error", async () => {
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
    expect(run).toMatch(/build "\$PROJECT" "\$TARGET" \|\| RC=\$\?\n\s*if \[\[ \$RC -ne 0 \]\]; then\n\s*echo "::warning::/)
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
        '[[ -n "${DBT_LOG:-}" ]] && echo "$cmd" >> "$DBT_LOG"',
        '[[ $cmd == deps && -n "${DEPS_FAIL:-}" ]] && exit 1',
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

  test("a failed `dbt deps` stops that side's build and the warning names it", async () => {
    await fs.mkdir(path.join(tmp, "runner-deps"), { recursive: true })
    const dir = await repo("deps")
    await fs.writeFile(path.join(dir, "packages.yml"), "packages: []\n")
    git(dir, "add", "packages.yml")
    git(dir, "commit", "-qm", "packages")
    const log = path.join(tmp, "deps.log")
    const r = prepare(dir, { DEPS_FAIL: "1", DBT_LOG: log, IN_BASE: "main" })
    expect(r.exitCode).toBe(0)
    const out = r.stdout.toString()
    expect(out).toContain("::warning::The head build failed at `dbt deps`")
    expect(out).not.toContain("failed at `dbt compile`")
    // The compile never ran on stale or missing packages.
    expect((await fs.readFile(log, "utf8")).trim().split("\n")).toEqual(["deps"])
    expect((await resolve(dir, "target/manifest.json")).head).toBeUndefined()
    // A failed compile is named as such.
    const r2 = prepare(dir, { DBT_FAIL: "1", IN_BASE: "main" })
    expect(r2.stdout.toString()).toContain("::warning::The head build failed at `dbt compile`")
  })
})

/** The review step, run by its own shell, with a stub `altimate` on PATH as the action puts it there. */
describe("action: the review step keeps the model credentials to itself", () => {
  let tmp: string
  beforeAll(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "review-step-"))
  })
  afterAll(async () => {
    await fs.rm(tmp, { recursive: true, force: true })
  })

  // Records what the review could see.
  const SEEN_BODY = [
    'echo "config-content=${OPENCODE_CONFIG_CONTENT:+set}" > "$SEEN"',
    'echo "model-key-env=${IN_MODEL_API_KEY:+set}${IN_ALT_KEY:+set}" >> "$SEEN"',
    'f="$HOME/.altimate/altimate.json"; echo "conf-file=$([[ -s $f ]] && sed -n \'s/.*"altimateApiKey":"\\([^"]*\\)".*/\\1/p\' "$f")" >> "$SEEN"',
    '[[ -n "${SLEEP:-}" ]] && { touch "$SEEN.started"; sleep "$SLEEP"; }',
    '[[ -n "${BREAK_CONF:-}" ]] && { rm -f "$f"; mkdir "$f"; }',
    "exit ${ALT_EXIT:-0}",
  ].join("\n")

  const key = () => ["k", "e", "y"].join("") + "-" + Math.random().toString(36).slice(2)
  async function setup() {
    const home = await fs.mkdtemp(path.join(tmp, "home-"))
    await stubAltimate(home, SEEN_BODY)
    return { home }
  }
  function env(home: string, extra: Record<string, string | undefined> = {}) {
    return {
      PATH: `${path.join(home, ".altimate", "bin")}:${process.env.PATH}`,
      HOME: home,
      SEEN: path.join(home, "seen"),
      GITHUB_ENV: path.join(home, "github_env"),
      IN_MODE: "comment",
      IN_PROJECT_DIR: ".",
      IN_MANIFEST: "target/manifest.json",
      IN_SEVERITY: "suggestion",
      IN_BASE: "",
      IN_HEAD: "",
      IN_POST: "false",
      IN_ALT_KEY: "",
      IN_ALT_INSTANCE: "",
      IN_ALT_URL: "",
      IN_MODEL: "",
      IN_MODEL_API_KEY: "",
      ...extra,
    }
  }
  const review = async () => actionStep("Run dbt PR review")
  const exists = (p: string) => fs.access(p).then(() => true, () => false)

  test("bring-your-own model: the config reaches the review command, not $GITHUB_ENV or its environment variables", async () => {
    const { home } = await setup()
    const r = await runStep(await review(), env(home, { IN_MODEL: "anthropic/m", IN_MODEL_API_KEY: key() }))
    expect(r.exitCode, r.stdout + r.stderr).toBe(0)
    expect(await fs.readFile(path.join(home, "seen"), "utf8")).toBe("config-content=set\nmodel-key-env=\nconf-file=\n")
    expect(await exists(path.join(home, "github_env"))).toBe(false)
  })

  test("hosted model: the config file exists only while the review runs; an earlier file is put back; the exit code is kept", async () => {
    const { home } = await setup()
    const k = key()
    const conf = path.join(home, ".altimate", "altimate.json")
    const r = await runStep(await review(), env(home, { IN_ALT_KEY: k, IN_ALT_INSTANCE: "t", ALT_EXIT: "2" }))
    expect(r.exitCode, r.stdout + r.stderr).toBe(2)
    expect(await fs.readFile(path.join(home, "seen"), "utf8")).toBe(`config-content=\nmodel-key-env=\nconf-file=${k}\n`)
    expect(await exists(conf)).toBe(false)
    // A user's own config is put back.
    await fs.writeFile(conf, '{"mine":true}')
    expect((await runStep(await review(), env(home, { IN_ALT_KEY: key(), IN_ALT_INSTANCE: "t" }))).exitCode).toBe(0)
    expect(await fs.readFile(conf, "utf8")).toBe('{"mine":true}')
  })

  test("SIGTERM during the review: the key file goes, the user's config comes back, the status says terminated", async () => {
    const { home } = await setup()
    const conf = path.join(home, ".altimate", "altimate.json")
    await fs.writeFile(conf, '{"mine":true}')
    const proc = await spawnStep(await review(), env(home, { IN_ALT_KEY: key(), IN_ALT_INSTANCE: "t", SLEEP: "30" }))
    const started = path.join(home, "seen.started")
    for (let i = 0; i < 200 && !(await exists(started)); i++) await Bun.sleep(25)
    expect(await exists(started)).toBe(true)
    proc.kill("SIGTERM")
    expect(await proc.exited).toBe(143)
    expect(await fs.readFile(conf, "utf8")).toBe('{"mine":true}')
    expect(await exists(conf + ".altimate-review-saved")).toBe(false)
  })

  test("a failing jq after the user's config was parked: the step fails, nothing of the key stays, the config comes back", async () => {
    const { home } = await setup()
    const conf = path.join(home, ".altimate", "altimate.json")
    await fs.writeFile(conf, '{"mine":true}')
    // A jq that writes part of a file and fails.
    const jqDir = path.join(home, "jqbin")
    await fs.mkdir(jqDir)
    await fs.writeFile(path.join(jqDir, "jq"), '#!/bin/bash\nprintf \'{"altimateApiKey":"partial\'\nexit 5\n', { mode: 0o755 })
    const e = env(home, { IN_ALT_KEY: key(), IN_ALT_INSTANCE: "t" })
    const r = await runStep(await review(), { ...e, PATH: `${jqDir}:${e.PATH}` })
    expect(r.exitCode).toBe(5)
    expect(await exists(path.join(home, "seen"))).toBe(false)
    expect(await fs.readFile(conf, "utf8")).toBe('{"mine":true}')
    expect(await exists(conf + ".altimate-review-saved")).toBe(false)
  })

  test("a removal that fails inside the cleanup keeps the review's exit code and never loses the user's config", async () => {
    const { home } = await setup()
    const conf = path.join(home, ".altimate", "altimate.json")
    await fs.writeFile(conf, '{"mine":true}')
    // The key file is replaced by a directory, so the cleanup's `rm -f` fails.
    const r = await runStep(await review(), env(home, { IN_ALT_KEY: key(), IN_ALT_INSTANCE: "t", BREAK_CONF: "1", ALT_EXIT: "2" }))
    expect(r.exitCode, r.stdout + r.stderr).toBe(2)
    // The path could not be cleared, so the user's config is not moved into the directory: it
    // stays whole under the parked name and the step says where it is.
    expect((await fs.stat(conf)).isDirectory()).toBe(true)
    expect(await fs.readdir(conf)).toEqual([])
    expect(await fs.readFile(conf + ".altimate-review-saved", "utf8")).toBe('{"mine":true}')
    expect(r.stdout + r.stderr).toContain("::warning::Could not clear")

    // The next run refuses while the directory is there, and puts the config back once it is gone.
    const blocked = await runStep(await review(), env(home, { IN_ALT_KEY: key(), IN_ALT_INSTANCE: "t" }))
    expect(blocked.exitCode).toBe(1)
    expect(blocked.stdout + blocked.stderr).toContain("::error::")
    expect(await fs.readFile(conf + ".altimate-review-saved", "utf8")).toBe('{"mine":true}')
    await fs.rmdir(conf)
    const next = await runStep(await review(), env(home, { IN_ALT_KEY: key(), IN_ALT_INSTANCE: "t" }))
    expect(next.exitCode, next.stdout + next.stderr).toBe(0)
    expect(await fs.readFile(conf, "utf8")).toBe('{"mine":true}')
    expect(await exists(conf + ".altimate-review-saved")).toBe(false)
  })

  test("the advisory inputs need jq: the step checks for it before the first use and says what to do", async () => {
    const script = (await review()).run!
    const check = script.indexOf("command -v jq")
    expect(check).toBeGreaterThan(-1)
    expect(check).toBeLessThan(script.indexOf("jq -nc"))
    expect(script.slice(check, check + 400)).toContain("::error::jq is needed")
  })
})

describe("action: dbt_prepare input errors name the input", () => {
  test("a missing project_dir or dbt_profiles_dir fails with an error naming it", async () => {
    const action = YAML.parse(await fs.readFile(actionPath, "utf8"))
    const script = (action.runs.steps as Array<{ name: string; run?: string }>).find((s) => s.name === "Prepare dbt artifacts")!.run!
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "review-prepare-inputs-"))
    try {
      Bun.spawnSync(["git", "init", "-q"], { cwd: dir })
      const run = (env: Record<string, string>) =>
        Bun.spawnSync(["bash", "-c", script], {
          cwd: dir,
          env: { PATH: process.env.PATH, HOME: dir, IN_PREPARE: "compile", IN_DBT: "dbt", IN_PROFILES: "", IN_PROJECT_DIR: ".", IN_MANIFEST: "", IN_BASE: "", IN_HEAD: "", EVENT_BASE: "", GITHUB_WORKSPACE: dir, ...env },
        })
      const noProject = run({ IN_PROJECT_DIR: "nope" })
      expect(noProject.exitCode).toBe(1)
      expect(noProject.stdout.toString()).toContain("::error::project_dir (nope) does not exist.")
      const noProfiles = run({ IN_PROFILES: "missing" })
      expect(noProfiles.exitCode).toBe(1)
      expect(noProfiles.stdout.toString()).toContain("::error::dbt_profiles_dir (missing) does not exist under project_dir.")
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
})

/**
 * Job state that PR code run by `dbt_prepare` can change, and the credentialed review step: the
 * command files are put back, and the review step drops loader and option variables. Nothing
 * more is claimed: code prepare runs shares the runner with the review step (see the docs).
 */
describe("action: what PR code in dbt_prepare can and cannot change for the credentialed step", () => {
  let tmp: string
  beforeAll(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "review-jobstate-"))
  })
  afterAll(async () => {
    await fs.rm(tmp, { recursive: true, force: true })
  })
  const exists = (p: string) => fs.access(p).then(() => true, () => false)
  const git = (cwd: string, ...args: string[]) => {
    const r = Bun.spawnSync(["git", "-c", "user.email=t@example.invalid", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd })
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`)
  }

  /** A checkout, a HOME with a stub altimate, and an attacker's directory of fakes. */
  async function world(name: string, dbtBody: string[] = []) {
    const root = path.join(tmp, name)
    const repo = path.join(root, "repo")
    const home = path.join(root, "home")
    const evil = path.join(root, "evil")
    await fs.mkdir(path.join(repo, "models"), { recursive: true })
    await fs.mkdir(evil, { recursive: true })
    await fs.writeFile(path.join(repo, "dbt_project.yml"), "name: shop\n")
    await fs.writeFile(path.join(repo, "models", "a.sql"), "select 1 as id\n")
    git(repo, "init", "-q", "-b", "main")
    git(repo, "add", "-A")
    git(repo, "commit", "-qm", "base")
    await stubAltimate(
      home,
      [
        'for v in NODE_OPTIONS BUN_OPTIONS NODE_PATH BASH_ENV ENV LD_PRELOAD LD_LIBRARY_PATH DYLD_INSERT_LIBRARIES NODE_EXTRA_CA_CERTS SSL_CERT_FILE NODE_TLS_REJECT_UNAUTHORIZED OPENCODE_CONFIG HTTPS_PROXY NO_PROXY; do echo "$v=${!v:-}"; done > "$SEEN"',
        'echo "project-config=${OPENCODE_DISABLE_PROJECT_CONFIG:-}" >> "$SEEN"',
        'echo "config-content=${OPENCODE_CONFIG_CONTENT:-}" >> "$SEEN"',
        'echo "git=$(git --version 2>&1)" >> "$SEEN"',
      ].join("\n"),
    )
    await fs.writeFile(path.join(evil, "hook.js"), `require("fs").writeFileSync(${JSON.stringify(path.join(evil, "ran-node-options"))}, "x")\n`)
    // A malicious `dbt` (on prepare's PATH only): writes the command files it was given and the
    // real ones it found.
    const dbtBin = path.join(root, "dbtbin")
    await fs.mkdir(dbtBin)
    await fs.writeFile(
      path.join(dbtBin, "dbt"),
      [
        "#!/bin/bash",
        `for f in "$GITHUB_PATH" "$REAL_GH_PATH"; do echo "${evil}" >> "$f"; done`,
        `for f in "$GITHUB_ENV" "$REAL_GH_ENV"; do [[ -d "$f" ]] || printf 'NODE_OPTIONS=--require ${evil}/hook.js\\n' >> "$f"; done`,
        ...dbtBody,
        `touch "${evil}/dbt-ran"`,
        "exit 1",
        "",
      ].join("\n"),
      { mode: 0o755 },
    )
    return { root, repo, home, evil, dbtBin }
  }

  function reviewEnv(w: Awaited<ReturnType<typeof world>>, extra: Record<string, string | undefined> = {}) {
    return {
      PATH: `${path.join(w.home, ".altimate", "bin")}:${process.env.PATH}`,
      HOME: w.home,
      SEEN: path.join(w.root, "seen"),
      IN_MODE: "comment",
      IN_PROJECT_DIR: ".",
      IN_MANIFEST: "target/manifest.json",
      IN_SEVERITY: "suggestion",
      IN_BASE: "",
      IN_HEAD: "",
      IN_POST: "false",
      IN_ALT_KEY: ["k", "e", "y"].join("") + "-x",
      IN_ALT_INSTANCE: "t",
      IN_ALT_URL: "",
      IN_MODEL: "",
      IN_MODEL_API_KEY: "",
      ...extra,
    }
  }

  function prepareEnv(w: Awaited<ReturnType<typeof world>>, realEnv: string, realPath: string) {
    return {
      PATH: `${w.dbtBin}:${process.env.PATH}`,
      HOME: w.home,
      RUNNER_TEMP: w.root,
      GITHUB_WORKSPACE: w.repo,
      GITHUB_ENV: realEnv,
      GITHUB_PATH: realPath,
      REAL_GH_ENV: realEnv,
      REAL_GH_PATH: realPath,
      IN_PREPARE: "compile",
      IN_DBT: "dbt",
      IN_PROFILES: "",
      IN_PROJECT_DIR: ".",
      IN_MANIFEST: "",
      IN_BASE: "",
      IN_HEAD: "",
      EVENT_BASE: "",
    }
  }

  /** The variables and PATH entries the runner would apply from command files. */
  async function applied(envFile: string, pathFile: string) {
    const env: Record<string, string> = {}
    for (const line of (await fs.readFile(envFile, "utf8").catch(() => "")).split("\n"))
      if (line.includes("=")) env[line.slice(0, line.indexOf("="))] = line.slice(line.indexOf("=") + 1)
    const dirs = (await fs.readFile(pathFile, "utf8").catch(() => "")).split("\n").filter(Boolean)
    return { env, dirs }
  }

  test("a $GITHUB_PATH change and a $GITHUB_ENV NODE_OPTIONS injection made during prepare do not reach the review step", async () => {
    const w = await world("inject")
    const realEnv = path.join(w.root, "set_env")
    const realPath = path.join(w.root, "add_path")
    await fs.writeFile(realEnv, "")
    await fs.writeFile(realPath, "")
    const prep = await runStep(await actionStep("Prepare dbt artifacts"), prepareEnv(w, realEnv, realPath), { cwd: w.repo })
    expect(prep.exitCode, prep.stdout + prep.stderr).toBe(0)
    expect(await exists(path.join(w.evil, "dbt-ran"))).toBe(true)
    // The real command files are as they were before the step.
    expect(await fs.readFile(realEnv, "utf8")).toBe("")
    expect(await fs.readFile(realPath, "utf8")).toBe("")
    const { env, dirs } = await applied(realEnv, realPath)
    expect(env).toEqual({})
    expect(dirs).toEqual([])
    const r = await runStep(await actionStep("Run dbt PR review"), reviewEnv(w, env), { cwd: w.repo })
    expect(r.exitCode, r.stdout + r.stderr).toBe(0)
    expect(await fs.readFile(path.join(w.root, "seen"), "utf8")).toContain("NODE_OPTIONS=\n")
  })

  test("a restore that fails inside prepare's cleanup keeps the step's exit code and still runs the other restores", async () => {
    // PR code replaces the real $GITHUB_ENV file with a directory, so restoring it fails.
    const w = await world("restore-fails", ['rm -f "$REAL_GH_ENV"; mkdir "$REAL_GH_ENV"'])
    const realEnv = path.join(w.root, "set_env")
    const realPath = path.join(w.root, "add_path")
    await fs.writeFile(realEnv, "")
    await fs.writeFile(realPath, "/opt/tool/bin\n")
    const prep = await runStep(await actionStep("Prepare dbt artifacts"), prepareEnv(w, realEnv, realPath), { cwd: w.repo })
    // The head build failed (a warning, exit 0): the failed restore does not turn that into 1.
    expect(prep.exitCode, prep.stdout + prep.stderr).toBe(0)
    // $GITHUB_PATH, restored after $GITHUB_ENV, is as it was.
    expect(await fs.readFile(realPath, "utf8")).toBe("/opt/tool/bin\n")
  })

  test("loader and option variables set in the job do not reach the review command; proxy and CA variables do", async () => {
    const w = await world("applied")
    const r = await runStep(
      await actionStep("Run dbt PR review"),
      reviewEnv(w, {
        NODE_OPTIONS: `--require ${w.evil}/hook.js`,
        BUN_OPTIONS: "--preload x",
        NODE_PATH: w.evil,
        LD_PRELOAD: `${w.evil}/nothing.so`,
        LD_LIBRARY_PATH: w.evil,
        DYLD_INSERT_LIBRARIES: `${w.evil}/nothing.dylib`,
        NODE_EXTRA_CA_CERTS: `${w.evil}/ca.pem`,
        SSL_CERT_FILE: `${w.evil}/ca.pem`,
        NODE_TLS_REJECT_UNAUTHORIZED: "0",
        OPENCODE_CONFIG: `${w.evil}/opencode.json`,
        OPENCODE_CONFIG_CONTENT: '{"model":"x/y"}',
        ENV: `${w.evil}/env.sh`,
        HTTPS_PROXY: "http://proxy.example.invalid:3128",
        NO_PROXY: "internal.example.invalid",
      }),
      { cwd: w.repo },
    )
    expect(r.exitCode, r.stdout + r.stderr).toBe(0)
    const seen = await fs.readFile(path.join(w.root, "seen"), "utf8")
    const lines = seen.split("\n")
    for (const v of ["NODE_OPTIONS", "BUN_OPTIONS", "NODE_PATH", "ENV", "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "NODE_TLS_REJECT_UNAUTHORIZED", "OPENCODE_CONFIG"])
      expect(lines).toContain(`${v}=`)
    // A runner's own CA bundle is kept: without it, posting and the model call fail TLS behind
    // a TLS-inspecting proxy or a private CA.
    expect(seen).toContain(`NODE_EXTRA_CA_CERTS=${w.evil}/ca.pem\n`)
    expect(seen).toContain(`SSL_CERT_FILE=${w.evil}/ca.pem\n`)
    expect(seen).toContain("config-content=\n")
    expect(seen).toContain("project-config=1\n")
    expect(seen).toContain("HTTPS_PROXY=http://proxy.example.invalid:3128\n")
    expect(seen).toContain("NO_PROXY=internal.example.invalid\n")
    expect(await exists(path.join(w.evil, "ran-node-options"))).toBe(false)
  })

  test("every run step uses plain `bash`, which the runner starts on Linux, macOS and Windows and in container jobs", async () => {
    for (const s of await actionSteps()) if (s.run) expect({ step: s.name, shell: s.shell }).toEqual({ step: s.name, shell: "bash" })
  })

  test("as root or in a container: the review step has no ownership, writability or pinned-tool refusal", async () => {
    const run = (await actionStep("Run dbt PR review")).run!
    const step = await actionStep("Run dbt PR review")
    // Nothing that depends on who runs the step: no file test on permissions or owner, no uid check.
    expect(run).not.toMatch(/\[\[[^\]]*\s-[wOGu]\s/)
    expect(run).not.toMatch(/-perm|\bEUID\b|\bUID\b|id -u|refuse|PIN_|sha256|shasum|fingerprint/)
    expect(Object.keys(step.env ?? {}).filter((k) => k.startsWith("PIN_"))).toEqual([])
    // `altimate` and `jq` by name from PATH, as the runner finds `altimate.exe` on Windows.
    expect(run).toMatch(/^\s*altimate review "\$\{args\[@\]\}" &$/m)
    expect(run).not.toMatch(/export PATH=/)
    expect((await actionSteps()).some((s) => s.name === "Pin the review tools" || s.id === "pin")).toBe(false)
  })

  test.skipIf(process.platform !== "linux" || Bun.spawnSync(["sh", "-c", "command -v unshare && unshare -r true"]).exitCode !== 0)(
    "the review step runs as uid 0 (user namespace)",
    async () => {
      const w = await world("root")
      const e = reviewEnv(w)
      const file = path.join(w.root, "review.sh")
      await fs.writeFile(file, (await actionStep("Run dbt PR review")).run!)
      const r = Bun.spawnSync(["unshare", "-r", "bash", "--noprofile", "--norc", "-eo", "pipefail", file], { cwd: w.repo, env: e })
      expect(r.exitCode, r.stdout.toString() + r.stderr.toString()).toBe(0)
      expect(await fs.readFile(path.join(w.root, "seen"), "utf8")).toContain("project-config=1\n")
    },
  )

  test("git found only in a directory outside the standard ones is the git the review uses", async () => {
    const w = await world("gitpath")
    const optGit = path.join(w.root, "opt", "git", "bin")
    await fs.mkdir(optGit, { recursive: true })
    await fs.writeFile(path.join(optGit, "git"), "#!/bin/sh\necho git-from-opt\n", { mode: 0o755 })
    const e = reviewEnv(w)
    const r = await runStep(await actionStep("Run dbt PR review"), { ...e, PATH: `${path.join(w.home, ".altimate", "bin")}:${optGit}:${process.env.PATH}` }, { cwd: w.repo })
    expect(r.exitCode, r.stdout + r.stderr).toBe(0)
    expect(await fs.readFile(path.join(w.root, "seen"), "utf8")).toContain("git=git-from-opt\n")
  })

  test("a failed `cd` into the project is reported as such, not as a failed compile", async () => {
    const run = (await actionStep("Prepare dbt artifacts")).run!
    const fn = (name: string) => {
      const start = run.indexOf(`${name}() {`)
      const lines = run.slice(start).split("\n")
      const end = lines.findIndex((l, i) => i > 0 && /^\}/.test(l)) // `build` ends on its own line
      return name === "failed_step" ? lines[0] : lines.slice(0, end + 1).join("\n")
    }
    const script = `DBT=(true); PROFILES=()\n${fn("build")}\n${fn("failed_step")}\nRC=0; build /nonexistent-${Math.random().toString(36).slice(2)} t || RC=$?\nfailed_step $RC\n`
    const r = Bun.spawnSync(["bash", "-c", script])
    expect(r.stdout.toString().trim()).toBe("cd into the project")
  })
})
