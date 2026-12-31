/**
 * Release pipeline guarantees: publishing waits for the protected `release` environment, release
 * jobs share no cache, dependencies come from the lockfile without running install scripts, and a
 * stable tag must be a commit on main.
 */
import { describe, expect, test } from "bun:test"
import { readFileSync } from "fs"
import { join } from "path"
import { $ } from "bun"
import { tmpdir } from "../fixture/fixture"

const REPO_ROOT = join(import.meta.dir, "../../../..")
const RELEASE_YML = readFileSync(join(REPO_ROOT, ".github/workflows/release.yml"), "utf-8")
const BUILD_TS = readFileSync(join(REPO_ROOT, "packages/opencode/script/build.ts"), "utf-8")

type Step = { name?: string; uses?: string; run?: string; env?: Record<string, string> }
type Job = { needs?: string | string[]; environment?: string; permissions?: Record<string, string>; steps: Step[] }
const workflow = Bun.YAML.parse(RELEASE_YML) as { "cache-mode"?: string; jobs: Record<string, Job> }
const jobs = Object.entries(workflow.jobs)
const PUBLISHING_SECRETS = ["NPM_TOKEN", "HOMEBREW_TAP_TOKEN", "AUR_SSH_PRIVATE_KEY"]

describe("release approval", () => {
  test("every job that can publish waits for the release environment", () => {
    const publishers = jobs
      .filter(
        ([, job]) =>
          Object.values(job.permissions ?? {}).includes("write") ||
          PUBLISHING_SECRETS.some((name) => JSON.stringify(job).includes(`secrets.${name}`)),
      )
      .map(([name]) => name)
    expect(publishers.sort()).toEqual(["github-release", "publish-npm"])
    for (const name of publishers) expect(workflow.jobs[name].environment).toBe("release")
  })

  test("the source check finishes before approval is requested", () => {
    expect(workflow.jobs["publish-npm"].needs).toContain("verify-source")
    expect(workflow.jobs["github-release"].needs).toContain("publish-npm")
    expect(workflow.jobs["verify-source"].environment).toBeUndefined()
  })
})

describe.skipIf(process.platform === "win32")("release environment must ask for approval", () => {
  const script = workflow.jobs["verify-source"].steps.find((step) => step.run?.includes("environments/release"))!.run!

  // Stands in for `gh api --jq`: prints the rule types GitHub returned, or fails as it does on a 404.
  async function check(gh: string) {
    await using tmp = await tmpdir()
    await Bun.write(join(tmp.path, "gh"), `#!/bin/bash\n${gh}\n`)
    await $`chmod +x ${join(tmp.path, "gh")}`.quiet()
    const env = { ...process.env, PATH: `${tmp.path}:${process.env.PATH}`, GH_REPO: "owner/repo" }
    return (await $`bash -e -c ${script}`.env(env).quiet().nothrow()).exitCode
  }

  test("continues only when a reviewer is required", async () => {
    expect(await check("printf 'required_reviewers\\nbranch_policy\\n'")).toBe(0)
    expect(await check("printf 'branch_policy\\n'")).toBe(1)
    expect(await check("true")).toBe(1)
    expect(await check("echo 'gh: Not Found (HTTP 404)' >&2; exit 1")).toBe(1)
  })
})

describe("release dependencies", () => {
  test("no release job uses the shared cache", () => {
    expect(workflow["cache-mode"]).toBe("none")
    for (const [, job] of jobs) {
      expect(job).not.toHaveProperty("cache-mode")
      expect(job.steps.filter((step) => step.uses?.startsWith("actions/cache"))).toEqual([])
    }
  })

  test("every install follows the lockfile and skips install scripts", () => {
    const installs = jobs.flatMap(([, job]) =>
      job.steps.filter((step) => /\bbun (install|ci|add)\b/.test(step.run ?? "")),
    )
    expect(installs.length).toBeGreaterThan(0)
    for (const step of installs) expect(step.run?.trim()).toBe("bun install --frozen-lockfile --ignore-scripts")
  })

  test("installs made by the build skip install scripts, and the lockfile is checked afterwards", () => {
    const installs = BUILD_TS.match(/\$`bun install[^`]*`/g) ?? []
    expect(installs.length).toBeGreaterThan(0)
    for (const command of installs) expect(command).toContain("--ignore-scripts")

    const steps = workflow.jobs.build.steps
    const build = steps.findIndex((step) => step.run?.includes("script/build.ts"))
    const check = steps.findIndex((step) => step.run?.includes("git diff --exit-code -- bun.lock"))
    expect(build).toBeGreaterThan(-1)
    expect(check).toBeGreaterThan(build)
  })
})

describe.skipIf(process.platform === "win32")("tagged commit must be on main", () => {
  const script = workflow.jobs["verify-source"].steps.find((step) => step.run?.includes("merge-base"))!.run!

  async function check(tag: string, commit: "main" | "older-main" | "branch" | "no-main") {
    await using tmp = await tmpdir()
    const origin = join(tmp.path, "origin")
    const clone = join(tmp.path, "clone")
    const git = (...args: string[]) =>
      $`git -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false -C ${origin} ${args}`.quiet()
    await $`git init -q -b main ${origin}`.quiet()
    await git("commit", "-q", "--allow-empty", "-m", "first")
    await git("branch", "older")
    await git("commit", "-q", "--allow-empty", "-m", "second")
    await git("checkout", "-q", "-b", "side")
    await git("commit", "-q", "--allow-empty", "-m", "unreviewed")
    await $`git clone -q ${origin} ${clone}`.quiet()
    const ref = { main: "origin/main", "older-main": "origin/older", branch: "origin/side", "no-main": "origin/main" }[
      commit
    ]
    await $`git checkout -q --detach ${ref}`.cwd(clone).quiet()
    if (commit === "no-main") await git("branch", "-D", "main")
    // Same shell options as a GitHub Actions `run` step.
    const result = await $`bash -e -c ${script}`
      .cwd(clone)
      .env({ ...process.env, CURRENT_TAG: tag })
      .quiet()
      .nothrow()
    return { code: result.exitCode, output: result.stdout.toString() }
  }

  test("accepts a stable tag on main, including an older commit", async () => {
    expect((await check("v1.2.3", "main")).code).toBe(0)
    expect((await check("v1.2.3", "older-main")).code).toBe(0)
  })

  test("refuses a stable tag on a commit that is not on main", async () => {
    const result = await check("v1.2.3", "branch")
    expect(result.code).toBe(1)
    expect(result.output).toContain("::error::v1.2.3 is not on main")
  })

  test("lets a branch beta through with a warning for the approver", async () => {
    const result = await check("v1.2.3-beta.1", "branch")
    expect(result.code).toBe(0)
    expect(result.output).toContain("::warning::v1.2.3-beta.1 is a prerelease that is not on main")
  })

  test("refuses when main cannot be read", async () => {
    expect((await check("v1.2.3", "no-main")).code).not.toBe(0)
    expect((await check("v1.2.3-beta.1", "no-main")).code).not.toBe(0)
  })
})
