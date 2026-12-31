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
const workflow = Bun.YAML.parse(RELEASE_YML) as {
  "cache-mode"?: string
  concurrency: Record<string, unknown>
  jobs: Record<string, Job>
}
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

  test("a release waiting for approval does not cancel the ones queued behind it", () => {
    expect(workflow.concurrency).toEqual({ group: "release", "cancel-in-progress": false, queue: "max" })
  })

  test("the source check finishes before approval is requested", () => {
    expect(workflow.jobs["publish-npm"].needs).toContain("verify-source")
    expect(workflow.jobs["github-release"].needs).toContain("publish-npm")
    expect(workflow.jobs["verify-source"].environment).toBeUndefined()
  })
})

describe.skipIf(process.platform === "win32")("release environment must ask for approval", () => {
  const script = workflow.jobs["verify-source"].steps.find((step) => step.run?.includes("environments/release"))!.run!

  const approved = {
    can_admins_bypass: false,
    protection_rules: [
      { type: "branch_policy" },
      { type: "required_reviewers", prevent_self_review: true, reviewers: [{ type: "User" }] },
    ],
  }

  // A `gh` that applies the script's own --jq filter to the given API response, or fails like a 404.
  async function check(response: unknown) {
    await using tmp = await tmpdir()
    const body = join(tmp.path, "response.json")
    if (response) await Bun.write(body, JSON.stringify(response))
    await Bun.write(join(tmp.path, "gh"), `#!/bin/bash\n[ "$3" = "--jq" ] && exec jq -r "$4" ${body}\n`)
    await $`chmod +x ${join(tmp.path, "gh")}`.quiet()
    const env = { ...process.env, PATH: `${tmp.path}:${process.env.PATH}`, GH_REPO: "owner/repo" }
    return (await $`bash -e -c ${script}`.env(env).quiet().nothrow()).exitCode
  }
  const reviewers = (change: object) => ({
    ...approved,
    protection_rules: [{ ...approved.protection_rules[1], ...change }],
  })

  test("continues when someone else has to approve", async () => {
    expect(await check(approved)).toBe(0)
  })

  test("refuses every weaker setup", async () => {
    expect(await check(undefined)).toBe(1)
    expect(await check({ can_admins_bypass: true, protection_rules: [] })).toBe(1)
    expect(await check({ ...approved, protection_rules: [{ type: "branch_policy" }] })).toBe(1)
    expect(await check({ ...approved, can_admins_bypass: true })).toBe(1)
    expect(await check({ protection_rules: approved.protection_rules })).toBe(1)
    expect(await check(reviewers({ prevent_self_review: false }))).toBe(1)
    expect(await check(reviewers({ reviewers: [] }))).toBe(1)
  })
})

describe.skipIf(process.platform === "win32")("release tag", () => {
  const script = workflow.jobs["verify-source"].steps.find((step) => step.name === "Validate release tag")!.run!

  async function check(tag: string) {
    await using tmp = await tmpdir()
    await Bun.write(join(tmp.path, "CHANGELOG.md"), "## [1.2.3] - 2026-01-01\n## [1x2y5]\n")
    const env = { ...process.env, CURRENT_TAG: tag }
    return (await $`bash -e -c ${script}`.cwd(tmp.path).env(env).quiet().nothrow()).exitCode
  }

  test("is checked before anyone is asked to approve", async () => {
    expect(await check("v1.2.3")).toBe(0)
    expect(await check("v1.2.4-beta.1")).toBe(0)
    expect(await check("v1.2.4")).toBe(1) // no changelog entry
    expect(await check("v1.2.5")).toBe(1) // dots are not wildcards
    for (const tag of ["v01.2.3", "v1.2.3-01", "v1.2", "v1.2.3-a..b"]) expect(await check(tag)).toBe(1)
  })
})

describe.skipIf(process.platform === "win32")("moved release tag", () => {
  const script = join(REPO_ROOT, "script/check-release-tag.sh")

  test("both publishing jobs check it right after approval", () => {
    for (const name of ["publish-npm", "github-release"]) {
      const steps = workflow.jobs[name].steps
      expect(steps[0].uses).toStartWith("actions/checkout@")
      expect(steps[1].run).toBe("script/check-release-tag.sh")
      expect(steps[1].env).toEqual({ CURRENT_TAG: "${{ github.ref_name }}" })
    }
  })

  test("stops when the tag was moved or deleted while waiting", async () => {
    await using tmp = await tmpdir()
    const origin = join(tmp.path, "origin")
    const clone = join(tmp.path, "clone")
    const git = (...args: string[]) =>
      $`git -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false -c tag.gpgsign=false -C ${origin} ${args}`.quiet()
    const check = async (tag: string) =>
      (
        await $`${script}`
          .cwd(clone)
          .env({ ...process.env, CURRENT_TAG: tag })
          .quiet()
          .nothrow()
      ).exitCode

    await $`git init -q -b main ${origin}`.quiet()
    await git("commit", "-q", "--allow-empty", "-m", "approved")
    await git("tag", "v1.0.0")
    await git("tag", "-a", "v1.0.1", "-m", "annotated")
    await $`git clone -q ${origin} ${clone}`.quiet()
    expect(await check("v1.0.0")).toBe(0)
    expect(await check("v1.0.1")).toBe(0)

    await git("commit", "-q", "--allow-empty", "-m", "swapped")
    await git("tag", "-f", "v1.0.0")
    await git("tag", "-f", "-a", "v1.0.1", "-m", "annotated")
    expect(await check("v1.0.0")).toBe(1)
    expect(await check("v1.0.1")).toBe(1)

    await git("tag", "-d", "v1.0.0")
    expect(await check("v1.0.0")).toBe(1)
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
