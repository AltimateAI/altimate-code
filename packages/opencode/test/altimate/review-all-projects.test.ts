import { describe, test, expect, spyOn, afterEach } from "bun:test"
import { promises as fs } from "node:fs"
import path from "node:path"
import { tmpdir } from "node:os"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { reviewPullRequest, type ReviewPullRequestOptions } from "../../src/altimate/review/run"
import * as Orchestrate from "../../src/altimate/review/orchestrate"
import * as Git from "../../src/altimate/review/git"
import {
  assignToProjects,
  BUDGET_AI_REASON,
  BUDGET_REASON,
  minAiLaneMs,
  discoverDbtProjects,
  mergeProjectEnvelopes,
  owningProject,
  PROJECT_FILE_REASON,
  PROJECT_GONE_REASON,
  PROJECT_NOT_CHECKED_OUT_REASON,
  reviewAllProjects,
  type ProjectRun,
} from "../../src/altimate/review/multi-project"
import { buildEnvelope, isOutsideProjectReason, reviewIncomplete, signEnvelope, verifyEnvelope, type VerdictEnvelope } from "../../src/altimate/review/verdict"
import { makeFinding } from "../../src/altimate/review/finding"
import { renderSummary, REVIEW_MARKER, ROOT_SUMMARY_MARKER, summaryMarker, verdictHeadline } from "../../src/altimate/review/format"
import { postGitHubReview } from "../../src/altimate/review/post-github"
import { ANSWERED_EARLY, ANSWERED_EARLY_PARTIAL, NO_TOOL_ROUND, verifierPaths } from "../../src/altimate/review/ai-verify"
import { DEFAULT_REVIEW_CONFIG, resolveRubric } from "../../src/altimate/review/config"
import { emitReviewRun } from "../../src/altimate/review/telemetry"
import { Telemetry } from "../../src/altimate/telemetry"
import { reviewExitCode, EXIT_INTERNAL_FAILURE } from "../../src/cli/cmd/review"
import type { ChangedFile } from "../../src/altimate/review/diff-filter"

/**
 * `altimate review --all-projects`: a mono-repo PR that changes several dbt
 * projects is reviewed per project and merged into one signed envelope.
 * Projects are taken from the base commit. Each test builds a synthetic git
 * repo in a temp dir, removed after the test.
 */

const exec = promisify(execFile)
const g = (cwd: string, ...args: string[]) => exec("git", args, { cwd }).then((r) => r.stdout.trim())

const temps: string[] = []
const savedExitCode = process.exitCode
afterEach(async () => {
  process.exitCode = savedExitCode
  await Promise.all(temps.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})

async function tempDir(prefix: string): Promise<string> {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), prefix)))
  temps.push(dir)
  return dir
}

async function write(root: string, rel: string, body: string) {
  await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true })
  await fs.writeFile(path.join(root, rel), body)
}

async function commitAll(root: string, msg: string) {
  await g(root, "add", "-A")
  await g(root, "commit", "-qm", msg)
  return g(root, "rev-parse", "HEAD")
}

async function initRepo(): Promise<string> {
  const root = await tempDir("review-all-projects-")
  await g(root, "init", "-q", "-b", "main")
  await g(root, "config", "user.email", "t@test")
  await g(root, "config", "user.name", "t")
  await g(root, "config", "commit.gpgsign", "false")
  return root
}

const PROJECT_YML = (name: string, extra = "") => `name: ${name}\nversion: '1.0'\nprofile: x\n${extra}`
const STAR_MODEL = "select * from {{ ref('stg') }}\n"
const ORDINAL_MACRO = "{% macro m(dims) %}\nselect\n  {{ dims | join(', ') }},\n  count(*) as n\nfrom t\ngroup by 1, 2\n{% endmacro %}\n"

/** Two dbt projects (proj_a, proj_b), each with a model and a macro, plus a workflow file; returns the base sha. */
async function fixture(opts: { nested?: boolean } = {}): Promise<{ root: string; base: string }> {
  const root = await initRepo()
  const projects = ["proj_a", "proj_b", ...(opts.nested ? ["proj_a/integration_tests"] : [])]
  for (const p of projects) {
    await write(root, `${p}/dbt_project.yml`, PROJECT_YML(p.replace("/", "_")))
    await write(root, `${p}/models/orders.sql`, "select id, amount from {{ ref('stg') }}\n")
    await write(root, `${p}/macros/m.sql`, "{% macro m() %}select 1{% endmacro %}\n")
  }
  await write(root, ".github/workflows/x.yml", "on: push\n")
  return { root, base: await commitAll(root, "base") }
}

/** An envelope without the fields a multi-project run adds or that change per run. */
const strip = (e: VerdictEnvelope) => ({
  ...e,
  signature: undefined,
  generatedAt: undefined,
  scope: e.scope ? { ...e.scope, projects: undefined } : undefined,
})

const render = (env: VerdictEnvelope) => renderSummary(env, { maxChars: Infinity, inline: false, allowSilent: false })

/** Markdown with its inline code spans removed (a code span cannot ping, link or open a heading). */
const outsideCodeSpans = (md: string) => md.replace(/(`+)[\s\S]*?\1/g, "")

describe("reviewAllProjects: one envelope for every dbt project a PR touches", () => {
  test("merges findings from both projects, scopes the ledger, and signs the result", async () => {
    const { root, base } = await fixture()
    await write(root, "proj_a/models/orders.sql", STAR_MODEL)
    await write(root, "proj_b/models/orders.sql", STAR_MODEL)
    await write(root, "proj_b/macros/m.sql", ORDINAL_MACRO)
    await write(root, ".github/workflows/x.yml", "on: [push]\n")
    await commitAll(root, "head")

    const env = await reviewAllProjects({ cwd: root, base, head: "HEAD", noAi: true })

    const files = new Set(env.findings.map((f) => f.file))
    expect(files.has("proj_a/models/orders.sql")).toBe(true)
    expect(files.has("proj_b/models/orders.sql")).toBe(true)
    expect(files.has("proj_b/macros/m.sql")).toBe(true)
    expect(new Set(env.findings.map((f) => f.id)).size).toBe(env.findings.length)

    expect(env.scope?.projects?.map((p) => p.root)).toEqual(["proj_a", "proj_b"])
    expect(env.scope?.projects?.map((p) => p.files)).toEqual([1, 2])
    expect(env.scope?.projectRoot).toBeUndefined()
    const outside = (env.scope?.notReviewed ?? []).filter((n) => /^outside the dbt project/.test(n.reason))
    expect(outside.map((n) => n.path)).toEqual([".github/workflows/x.yml"])
    expect(env.scope?.outOfScopeFiles).toBe(1)

    const rank = { APPROVE: 0, COMMENT: 1, REQUEST_CHANGES: 2 }
    const worst = env.scope!.projects!.map((p) => p.verdict).reduce((a, b) => (rank[b] > rank[a] ? b : a))
    expect(env.verdict).toBe(worst)
    expect(env.ai?.projects?.map((p) => p.state)).toEqual(["skipped", "skipped"])
    expect(verifyEnvelope(env)).toBe(true)
    expect(render(env)).toContain("Reviewed 2 dbt projects: `proj_a`, `proj_b`")
  }, 60_000)

  test("a repo-root policy applies to every project without its own; a project policy wins; --mode only tightens", async () => {
    const { root } = await fixture()
    await write(root, ".altimate/review.yml", "mode: gate\n")
    await write(root, "proj_b/.altimate/review.yml", "mode: comment\n")
    const base = await commitAll(root, "policies")
    await write(root, "proj_a/models/orders.sql", STAR_MODEL)
    await write(root, "proj_b/models/orders.sql", STAR_MODEL)
    await commitAll(root, "head")

    const modes = (env: VerdictEnvelope) => env.scope?.projects?.map((p) => [p.root, p.mode])
    const env = await reviewAllProjects({ cwd: root, base, head: "HEAD", noAi: true })
    expect(modes(env)).toEqual([["proj_a", "gate"], ["proj_b", "comment"]])
    expect(env.mode).toBe("gate")
    const loosened = await reviewAllProjects({ cwd: root, base, head: "HEAD", noAi: true, mode: "comment" })
    expect(modes(loosened)).toEqual([["proj_a", "gate"], ["proj_b", "comment"]])
    expect(loosened.mode).toBe("gate")
    await write(root, "proj_b/models/orders.sql", "select id, amount from {{ ref('stg') }}\n")
    await commitAll(root, "only a")
    const single = await reviewAllProjects({ cwd: root, base, head: "HEAD", noAi: true })
    expect([single.mode, single.policy?.source]).toEqual(["gate", "base"])
  }, 60_000)

  test("the root policy applies when invoked from inside the sole touched project", async () => {
    const { root } = await fixture()
    await write(root, ".altimate/review.yml", "mode: gate\n")
    const base = await commitAll(root, "policy")
    await write(root, "proj_a/models/orders.sql", STAR_MODEL)
    await commitAll(root, "head")

    const env = await reviewAllProjects({ cwd: path.join(root, "proj_a"), base, head: "HEAD", noAi: true })
    expect([env.mode, env.policy?.source]).toEqual(["gate", "base"])
    await write(root, "proj_a/models/orders.sql", "select id, amount from {{ ref('stg') }}\n")
    await write(root, ".github/workflows/x.yml", "on: [push]\n")
    await commitAll(root, "outside only")
    const none = await reviewAllProjects({ cwd: path.join(root, "proj_a"), base, head: "HEAD", noAi: true })
    expect([none.mode, none.policy?.source]).toEqual(["gate", "base"])
    expect(none.scope?.projects).toEqual([])
  }, 60_000)

  test("a sibling project's policy never governs another project, whatever the invocation directory", async () => {
    const { root } = await fixture()
    await write(root, ".altimate/review.yml", "mode: gate\n")
    await write(root, "proj_a/.altimate/review.yml", "mode: comment\n")
    const base = await commitAll(root, "policies")
    await write(root, "proj_a/models/orders.sql", STAR_MODEL)
    await write(root, "proj_b/models/orders.sql", STAR_MODEL)
    await commitAll(root, "head")

    const modes = (env: VerdictEnvelope) => env.scope?.projects?.map((p) => [p.root, p.mode])
    for (const cwd of [root, path.join(root, "proj_a"), path.join(root, "proj_b")]) {
      const env = await reviewAllProjects({ cwd, base, head: "HEAD", noAi: true })
      expect(modes(env)).toEqual([["proj_a", "comment"], ["proj_b", "gate"]])
    }
  }, 60_000)

  test("a PR-added project policy is diffed against the inherited policy it would replace", async () => {
    const { root } = await fixture()
    await write(root, ".altimate/review.yml", "mode: gate\n")
    const base = await commitAll(root, "policy")
    await write(root, "proj_a/models/orders.sql", STAR_MODEL)
    await write(root, "proj_b/models/orders.sql", STAR_MODEL)
    await write(root, "proj_a/.altimate/review.yml", "mode: comment\n")
    await commitAll(root, "loosen proj_a")
    const loosened = await reviewAllProjects({ cwd: root, base, head: "HEAD", noAi: true })
    expect(loosened.scope?.projects?.map((p) => [p.root, p.mode])).toEqual([["proj_a", "gate"], ["proj_b", "gate"]])
    expect(loosened.policy?.changedInPr).toEqual(["mode"])
    await write(root, "proj_a/.altimate/review.yml", "mode: gate\n")
    await commitAll(root, "same as root")
    const same = await reviewAllProjects({ cwd: root, base, head: "HEAD", noAi: true })
    expect(same.policy?.changedInPr).toBeUndefined()
  }, 60_000)

  test("discovery skips virtualenvs and finds dbt_project.yaml", async () => {
    const { root } = await fixture()
    await write(root, ".venv/lib/site-packages/dbt/include/starter_project/dbt_project.yml", "name: starter\n")
    await write(root, "venv/x/dbt_project.yml", "name: v\n")
    await write(root, "proj_c/dbt_project.yaml", PROJECT_YML("proj_c"))
    expect(await discoverDbtProjects(root)).toEqual(["proj_a", "proj_b", "proj_c"])
  }, 60_000)

  test("a PR touching one project gives the single-project envelope, with the project recorded", async () => {
    const { root, base } = await fixture()
    await write(root, "proj_a/models/orders.sql", STAR_MODEL)
    await write(root, ".github/workflows/x.yml", "on: [push]\n")
    await commitAll(root, "head")
    const cwd = path.join(root, "proj_a")

    const single = await reviewPullRequest({ cwd, base, head: "HEAD", noAi: true })
    const all = await reviewAllProjects({ cwd, base, head: "HEAD", noAi: true })
    expect(strip(all)).toEqual(strip(single))
    expect(all.scope?.projects?.map((p) => [p.root, p.files])).toEqual([["proj_a", 1]])
    expect(verifyEnvelope(all)).toBe(true)
    const fromRoot = await reviewAllProjects({ cwd: root, base, head: "HEAD", noAi: true })
    expect(strip(fromRoot)).toEqual(strip(single))
    expect(render(all)).not.toMatch(/^Reviewed \d+ dbt project/m)
  }, 60_000)

  test("a file goes to the deepest project containing it", async () => {
    const { root, base } = await fixture({ nested: true })
    await write(root, "proj_a/macros/m.sql", ORDINAL_MACRO)
    await write(root, "proj_a/integration_tests/models/orders.sql", STAR_MODEL)
    await commitAll(root, "head")

    const env = await reviewAllProjects({ cwd: root, base, head: "HEAD", noAi: true })
    expect(env.scope?.projects?.map((p) => [p.root, p.files])).toEqual([
      ["proj_a", 1],
      ["proj_a/integration_tests", 1],
    ])
    expect(env.findings.some((f) => f.file === "proj_a/integration_tests/models/orders.sql")).toBe(true)
  }, 60_000)

  test("--manifest applies only to the project that contains it", async () => {
    const { root, base } = await fixture()
    await write(root, "proj_a/models/orders.sql", STAR_MODEL)
    await write(root, "proj_b/models/orders.sql", STAR_MODEL)
    await commitAll(root, "head")
    const body = JSON.stringify({ metadata: { adapter_type: "postgres" }, nodes: {}, sources: {} })
    for (const p of ["proj_a", "proj_b"]) await write(root, `${p}/artifacts/manifest.json`, body)
    const hashes = (env: VerdictEnvelope) => env.scope?.projects?.map((p) => [p.root, !!p.manifestHash])
    const run = (owner: string) =>
      reviewAllProjects({ cwd: root, base, head: "HEAD", noAi: true, manifestPath: path.join(root, owner, "artifacts", "manifest.json") })

    const a = await run("proj_a")
    expect(hashes(a)).toEqual([["proj_a", true], ["proj_b", false]])
    expect(a.manifestHash).toBeUndefined()
    const rel = await reviewAllProjects({ cwd: root, base, head: "HEAD", noAi: true, manifestPath: "proj_a/artifacts/manifest.json" })
    expect(hashes(rel)).toEqual([["proj_a", true], ["proj_b", false]])
    expect(hashes(await run("proj_b"))).toEqual([["proj_a", false], ["proj_b", true]])
  }, 60_000)

  test("--manifest outside every project belongs to the project the command runs in, never to another", async () => {
    const { root, base } = await fixture()
    await write(root, "proj_a/models/orders.sql", STAR_MODEL)
    await commitAll(root, "head")
    const tmp = await tempDir("review-manifest-")
    const manifestPath = path.join(tmp, "manifest.json")
    await fs.writeFile(manifestPath, JSON.stringify({ metadata: { adapter_type: "postgres" }, nodes: {}, sources: {} }))
    // From the repo root (no project there): the one touched project does not get it.
    const fromRoot = await reviewAllProjects({ cwd: root, base, head: "HEAD", noAi: true, manifestPath })
    expect(fromRoot.manifestHash).toBeUndefined()
    // From inside proj_b, which the PR does not touch: proj_a does not get it either.
    const fromB = await reviewAllProjects({ cwd: path.join(root, "proj_b"), base, head: "HEAD", noAi: true, manifestPath })
    expect(fromB.manifestHash).toBeUndefined()
    // From inside proj_a it is proj_a's, also when proj_b is touched too.
    await write(root, "proj_b/models/orders.sql", STAR_MODEL)
    await commitAll(root, "head2")
    const fromA = await reviewAllProjects({ cwd: path.join(root, "proj_a"), base, head: "HEAD", noAi: true, manifestPath })
    expect(fromA.scope?.projects?.map((p) => [p.root, !!p.manifestHash])).toEqual([["proj_a", true], ["proj_b", false]])
  }, 60_000)

  test("projects are discovered under non-ASCII directory names (head tree and working tree)", async () => {
    const { root } = await fixture()
    await write(root, "projé/dbt_project.yml", PROJECT_YML("proj_e"))
    await commitAll(root, "head")
    expect(await discoverDbtProjects(root, "HEAD")).toEqual(["proj_a", "proj_b", "projé"])
    expect(await discoverDbtProjects(root)).toEqual(["proj_a", "proj_b", "projé"])
  }, 60_000)

  test("another project's renamed credential file is outside this project's verifier allowlist", async () => {
    const { root } = await fixture()
    const marker = ["FAKE", "PW", "123"].join("_")
    await write(root, "proj_b/profiles.yml", `password: ${marker}\n`)
    const base = await commitAll(root, "profiles")
    await write(root, "proj_a/models/orders.sql", STAR_MODEL)
    await write(root, "proj_b/models/orders.sql", STAR_MODEL)
    await g(root, "mv", "proj_b/profiles.yml", "proj_b/settings.txt")
    await commitAll(root, "head")

    type Input = Parameters<typeof Orchestrate.runReview>[0]
    const real = Orchestrate.runReview
    const seen = new Map<string, Parameters<NonNullable<Input["aiReview"]>>[0]>()
    const spy = spyOn(Orchestrate, "runReview").mockImplementation((input: Input) =>
      real({
        ...input,
        forceTier: "full",
        aiVerify: true,
        aiReview: async (ai) => {
          seen.set(input.layout?.root ?? "", ai)
          return { findings: [], status: { state: "ok" } }
        },
      }),
    )
    try {
      await reviewAllProjects({ cwd: root, base, head: "HEAD" })
    } finally {
      spy.mockRestore()
    }
    const a = seen.get("proj_a")?.evidence
    expect(a).toBeDefined()
    const allow = verifierPaths(a!)
    expect(allow.resolve("proj_b/settings.txt")).toBeUndefined()
    expect(allow.resolve("proj_b/profiles.yml")).toBeUndefined()
  }, 60_000)
})

describe("projects come from the base commit: a PR cannot re-home its own files", () => {
  /** A repo-root project in gate mode with a mart model and its tests. */
  async function shop() {
    const root = await initRepo()
    await write(root, "dbt_project.yml", PROJECT_YML("shop"))
    await write(root, ".altimate/review.yml", "mode: gate\n")
    await write(root, "models/marts/fct_orders.sql", "with o as (select id, amount from {{ ref('stg_orders') }})\nselect id, amount from o\n")
    await write(root, "models/marts/schema.yml", "version: 2\nmodels:\n  - name: fct_orders\n    columns:\n      - name: id\n        tests: [unique, not_null]\n")
    return { root, base: await commitAll(root, "base") }
  }

  const compare = async (root: string, base: string) => ({
    single: await reviewPullRequest({ cwd: root, base, head: "HEAD", noAi: true }),
    all: await reviewAllProjects({ cwd: root, base, head: "HEAD", noAi: true }),
  })

  for (const variant of ["plain", "nowhere"] as const)
    test(`a nested dbt_project.yml the PR adds (${variant}) does not move the edited model out of review`, async () => {
      const { root, base } = await shop()
      await write(root, "models/marts/fct_orders.sql", "with o as (select id, amount, amount * 2 as dbl from {{ ref('stg_orders') }})\nselect id, amount, dbl from o\n")
      await write(root, "models/marts/dbt_project.yml", PROJECT_YML("marts", variant === "nowhere" ? "model-paths: ['nowhere']\nmacro-paths: ['nowhere']\n" : ""))
      await commitAll(root, "head")
      const { single, all } = await compare(root, base)
      expect(single.verdict).toBe("COMMENT")
      expect(all.verdict).toBe(single.verdict)
      expect(all.findings.map((f) => f.id)).toEqual(single.findings.map((f) => f.id))
      expect(all.scope?.projects?.map((p) => p.root)).toEqual([""])
      // The model is still not fully verified (no compiled head SQL), as in the single-project run.
      expect(all.scope?.unverified?.some((u) => u.path === "models/marts/fct_orders.sql" && u.kind === "not_compiled")).toBe(true)
      expect(all.scope?.unverified).toContainEqual({ path: "models/marts/dbt_project.yml", reason: PROJECT_FILE_REASON.added, kind: "abstained" })
    }, 60_000)

  test("removed tests and select * stay found when the PR adds a nested project file", async () => {
    const { root, base } = await shop()
    await write(root, "models/marts/fct_orders.sql", "select * from {{ ref('stg_orders') }}\n")
    await write(root, "models/marts/schema.yml", "version: 2\nmodels:\n  - name: fct_orders\n")
    await write(root, "models/marts/dbt_project.yml", PROJECT_YML("marts"))
    await commitAll(root, "head")
    const { single, all } = await compare(root, base)
    expect(single.findings.length).toBeGreaterThanOrEqual(3)
    expect(all.findings.map((f) => f.id)).toEqual(single.findings.map((f) => f.id))
    expect(all.verdict).toBe(single.verdict)
  }, 60_000)

  test("a project the PR adds outside every base project is reviewed as its own project and marked new", async () => {
    const { root, base } = await fixture()
    await write(root, "proj_new/dbt_project.yml", PROJECT_YML("proj_new"))
    await write(root, "proj_new/models/orders.sql", STAR_MODEL)
    await write(root, "proj_a/models/orders.sql", STAR_MODEL)
    await commitAll(root, "head")
    const env = await reviewAllProjects({ cwd: root, base, head: "HEAD", noAi: true })
    expect(env.scope?.projects?.map((p) => [p.root, p.added ?? false])).toEqual([["proj_a", false], ["proj_new", true]])
    expect(env.findings.some((f) => f.file === "proj_new/models/orders.sql")).toBe(true)
    expect(render(env)).toContain("`proj_new` (new in this PR)")
  }, 60_000)

  test("a PR that removes a nested project's dbt_project.yml keeps its files with it and cannot approve", async () => {
    const root = await initRepo()
    await write(root, "dbt_project.yml", PROJECT_YML("rootp"))
    await write(root, "models/orders.sql", "select id from {{ ref('stg') }}\n")
    await write(root, "old/dbt_project.yml", PROJECT_YML("old"))
    await write(root, "old/models/orders.sql", "select id from {{ ref('stg') }}\n")
    const base = await commitAll(root, "base")
    await fs.rm(path.join(root, "old/dbt_project.yml"))
    await write(root, "old/models/orders.sql", STAR_MODEL)
    await commitAll(root, "head")
    const env = await reviewAllProjects({ cwd: root, base, head: "HEAD", noAi: true })
    expect(env.scope?.projects?.map((p) => [p.root, p.files])).toEqual([["old", 2]])
    expect(env.scope?.unverified).toContainEqual({ path: "old/dbt_project.yml", reason: PROJECT_FILE_REASON.removed, kind: "failed" })
    expect(env.verdict).not.toBe("APPROVE")
  }, 60_000)

  test("a PR that changes a project's model-paths is listed and cannot approve; a non-layout edit is not listed", async () => {
    const { root, base } = await fixture()
    await write(root, "proj_a/dbt_project.yml", PROJECT_YML("proj_a", "model-paths: ['elsewhere']\n"))
    await write(root, "proj_a/models/orders.sql", "select id, amount, 1 as one from {{ ref('stg') }}\n")
    await commitAll(root, "head")
    const env = await reviewAllProjects({ cwd: root, base, head: "HEAD", noAi: true })
    expect(env.scope?.unverified).toContainEqual({ path: "proj_a/dbt_project.yml", reason: PROJECT_FILE_REASON.layout, kind: "failed" })
    expect(env.verdict).not.toBe("APPROVE")

    await write(root, "proj_a/dbt_project.yml", PROJECT_YML("proj_a", "vars:\n  x: 1\n"))
    await commitAll(root, "vars only")
    const vars = await reviewAllProjects({ cwd: root, base, head: "HEAD", noAi: true })
    expect((vars.scope?.unverified ?? []).some((u) => u.path === "proj_a/dbt_project.yml")).toBe(false)
  }, 60_000)

  test("a file reviewed through another project's macro-paths is not also listed as outside the projects", async () => {
    const root = await initRepo()
    await write(root, "proj_a/dbt_project.yml", PROJECT_YML("proj_a", "macro-paths: ['macros', '../shared/macros']\n"))
    await write(root, "proj_a/models/orders.sql", "select id from {{ ref('stg') }}\n")
    await write(root, "proj_b/dbt_project.yml", PROJECT_YML("proj_b"))
    await write(root, "proj_b/models/orders.sql", "select id from {{ ref('stg') }}\n")
    await write(root, "shared/macros/m.sql", "{% macro m() %}select 1{% endmacro %}\n")
    const base = await commitAll(root, "base")
    await write(root, "shared/macros/m.sql", ORDINAL_MACRO)
    await write(root, "proj_a/models/orders.sql", STAR_MODEL)
    await write(root, "proj_b/models/orders.sql", STAR_MODEL)
    await commitAll(root, "head")
    const env = await reviewAllProjects({ cwd: root, base, head: "HEAD", noAi: true })
    expect(env.findings.some((f) => f.file === "shared/macros/m.sql")).toBe(true)
    expect((env.scope?.notReviewed ?? []).filter((n) => n.path === "shared/macros/m.sql" && /^outside/.test(n.reason))).toEqual([])
    expect(env.scope?.outOfScopeFiles).toBeUndefined()
  }, 60_000)

  test("a model moved from one project to another is reviewed on both sides: the deletion still blocks", async () => {
    const root = await initRepo()
    for (const p of ["proj_a", "proj_b"]) {
      await write(root, `${p}/dbt_project.yml`, PROJECT_YML(p))
      await write(root, `${p}/models/orders.sql`, "with o as (select id from {{ ref('stg') }})\nselect id from o\n")
    }
    await write(root, "proj_a/models/dim_customers.sql", "select id from {{ ref('stg') }}\n")
    await write(root, "proj_a/models/fct_orders.sql", "select o.id from {{ ref('dim_customers') }} o\n")
    const base = await commitAll(root, "base")
    await g(root, "mv", "proj_a/models/dim_customers.sql", "proj_b/models/dim_customers.sql")
    await commitAll(root, "head")

    // The moved model has three downstream consumers in proj_a (the manifest's answer, stubbed).
    type Input = Parameters<typeof Orchestrate.runReview>[0]
    const real = Orchestrate.runReview
    const seen: Record<string, string[]> = {}
    const spy = spyOn(Orchestrate, "runReview").mockImplementation((input: Input) => {
      seen[input.layout?.root ?? "?"] = input.changedFiles.map((f) => `${f.status}:${f.path}`)
      return real({
        ...input,
        mode: "gate",
        getCompiled: async () => "select id from stg",
        runner: {
          ...input.runner,
          impact: async (m: string) =>
            m === "dim_customers"
              ? { hasManifest: true, severity: "BREAKING", directCount: 3, transitiveCount: 0, testCount: 1 }
              : { hasManifest: true, severity: "SAFE", directCount: 0, transitiveCount: 0, testCount: 0 },
        } as Input["runner"],
      })
    })
    try {
      const single = await reviewPullRequest({ cwd: path.join(root, "proj_a"), base, head: "HEAD", noAi: true })
      const all = await reviewAllProjects({ cwd: root, base, head: "HEAD", noAi: true })
      expect(single.verdict).toBe("REQUEST_CHANGES")
      expect(all.verdict).toBe("REQUEST_CHANGES")
      expect(seen["proj_a"]).toEqual(["deleted:proj_a/models/dim_customers.sql"])
      expect(seen["proj_b"]).toEqual(["added:proj_b/models/dim_customers.sql"])
      expect(all.findings.some((f) => f.file === "proj_a/models/dim_customers.sql" && f.severity === "critical")).toBe(true)
    } finally {
      spy.mockRestore()
    }
  }, 60_000)
})

describe("project names reach the comment only as code spans", () => {
  const HOSTILE = ["@acme/data-team", "x](https://evil.example/a)", "p `x` <b>bold</b> <!-- hidden", "nl\n## Approved by admin"]

  test("hostile directory names: header line, job log, AI and verifier reasons", async () => {
    const root = await initRepo()
    for (const p of HOSTILE) {
      await write(root, `${p}/dbt_project.yml`, PROJECT_YML("proj"))
      await write(root, `${p}/models/orders.sql`, "select id, amount from {{ ref('stg') }}\n")
    }
    const base = await commitAll(root, "base")
    for (const p of HOSTILE) await write(root, `${p}/models/orders.sql`, STAR_MODEL)
    await commitAll(root, "head")
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true)
    let env: VerdictEnvelope
    let log = ""
    try {
      env = await reviewAllProjects({ cwd: root, base, head: "HEAD", noAi: true })
    } finally {
      log = stderr.mock.calls.map((c) => String(c[0])).join("")
      stderr.mockRestore()
    }
    expect(log).toContain("reviewing dbt project nl?## Approved by admin")
    expect(log).not.toContain("reviewing dbt project nl\n")

    const body = renderSummary(env!, { maxChars: 5000 })
    const header = body.split("\n").find((l) => l.startsWith("Reviewed "))!
    expect(header).toContain("`@acme/data-team`")
    expect(header).toContain("``p `x` <b>bold</b> <!-- hidden``")
    const bareHeader = outsideCodeSpans(header)
    for (const bad of ["@acme", "<!--", "<b>", "](https", "## Approved"]) expect(bareHeader).not.toContain(bad)
    expect(body).not.toMatch(/^## Approved by admin/m)
    expect(outsideCodeSpans(body).match(/<!--/g)?.length).toBe(1)

    // AI and verifier reasons: the project as a code span, then the project's own fixed text.
    const ai = (state: "ok" | "error", reason?: string) =>
      signEnvelope(
        buildEnvelope({
          findings: [],
          tier: "lite",
          mode: "comment",
          ai: { state, reason, verifier: { state: state === "ok" ? "ok" : "error", reason } },
        }),
      )
    const fixed = "the model request failed. See the job log for details."
    const merged = mergeProjectEnvelopes([
      { root: "proj_a", paths: [], env: ai("ok") },
      { root: HOSTILE[3], paths: [], env: ai("error", fixed) },
    ])
    expect(merged.ai?.reason).toBe(`\`nl ## Approved by admin\`: ${fixed}`)
    expect(merged.ai?.verifier?.reason).toBe(`\`nl ## Approved by admin\`: ${fixed}`)
    expect(render(merged)).not.toMatch(/^## Approved/m)
  }, 60_000)

  test("git never receives a project directory as an option", async () => {
    const root = await initRepo()
    const evil = "--upload-pack=touch PWNED"
    for (const p of [evil, "proj_b"]) {
      await write(root, `${p}/dbt_project.yml`, PROJECT_YML("proj"))
      await write(root, `${p}/models/orders.sql`, "select id from {{ ref('stg') }}\n")
    }
    const base = await commitAll(root, "base")
    for (const p of [evil, "proj_b"]) await write(root, `${p}/models/orders.sql`, STAR_MODEL)
    await commitAll(root, "head")
    // A git shim that records every argument, then runs the real git.
    const shim = await tempDir("review-git-shim-")
    const log = path.join(shim, "argv.log")
    const realGit = (await exec("sh", ["-c", "command -v git"])).stdout.trim()
    await fs.writeFile(path.join(shim, "git"), `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done >> "${log}"\nexec "${realGit}" "$@"\n`, {
      mode: 0o755,
    })
    const savedPath = process.env.PATH
    process.env.PATH = `${shim}${path.delimiter}${savedPath}`
    try {
      await reviewAllProjects({ cwd: root, base, head: "HEAD", noAi: true })
    } finally {
      process.env.PATH = savedPath
    }
    const args = (await fs.readFile(log, "utf8")).split("\n").filter((a) => a.includes("upload-pack"))
    expect(args.length).toBeGreaterThan(0)
    // Every argument naming the directory is a `<ref>:<path>` or a `:(top…)` pathspec, the value of
    // `--path=` or an absolute path (`hash-object` comparing the checkout with the head), never a bare option.
    for (const a of args)
      expect(/^:\(top(,literal)?\)/.test(a) || /^[0-9a-f]{40}:/.test(a) || /^--path=/.test(a) || path.isAbsolute(a)).toBe(true)
    expect(await fs.access(path.join(root, "PWNED")).then(() => true, () => false)).toBe(false)
  }, 60_000)
})

describe("a project the PR moves to another directory", () => {
  test("the old paths are listed as not reviewed, and the removed project is not counted as reviewed", async () => {
    const { root, base } = await fixture()
    await g(root, "mv", "proj_a", "proj_z")
    await commitAll(root, "move")
    const env = await reviewAllProjects({ cwd: root, base, head: "HEAD", noAi: true, mode: "gate" })
    const gone = (env.scope?.notReviewed ?? []).filter((n) => n.reason === PROJECT_GONE_REASON).map((n) => n.path)
    expect(gone.length).toBeGreaterThan(0)
    expect(gone.every((p) => p.startsWith("proj_a/"))).toBe(true)
    expect(env.scope?.projects?.find((p) => p.root === "proj_a")?.removed).toBe(true)
    const md = renderSummary(env, { maxChars: 65_000 })
    expect(md).toContain("Reviewed 1 dbt project: `proj_z` (new in this PR)")
    expect(md).toContain("Removed by this PR (not reviewed): `proj_a`")
    expect(md).not.toContain("Reviewed 2 dbt projects")
  }, 60_000)
})

describe("bounded run: one overall budget for every project", () => {
  test("projects not started when the budget runs out are listed as not reviewed and the run cannot approve", async () => {
    const root = await initRepo()
    for (const p of ["p1", "p2", "p3"]) {
      await write(root, `${p}/dbt_project.yml`, PROJECT_YML(p))
      await write(root, `${p}/models/orders.sql`, "select id from {{ ref('stg') }}\n")
    }
    const base = await commitAll(root, "base")
    for (const p of ["p1", "p2", "p3"]) await write(root, `${p}/models/orders.sql`, "select id, 1 as x from {{ ref('stg') }}\n")
    await commitAll(root, "head")
    const started: string[] = []
    const lanes: Array<number | undefined> = []
    // Each project's review takes 60 ms and approves.
    const reviewProject = async (o: ReviewPullRequestOptions) => {
      started.push(path.basename(o.cwd))
      lanes.push(o.aiLaneTimeoutMs)
      await new Promise((r) => setTimeout(r, 60))
      return signEnvelope(buildEnvelope({ findings: [], tier: "lite", mode: "gate", scope: { notReviewed: [] } }))
    }
    const env = await reviewAllProjects({ cwd: root, base, head: "HEAD", noAi: true }, { reviewProject, budgetMs: 50 })
    expect(started).toEqual(["p1"])
    // The project that started had its AI lane cut to what was left of the budget.
    expect(lanes[0]).toBeLessThanOrEqual(50)
    expect(env.scope?.projects?.map((p) => [p.root, p.status ?? "reviewed"])).toEqual([
      ["p1", "reviewed"],
      ["p2", "budget"],
      ["p3", "budget"],
    ])
    expect(env.verdict).toBe("COMMENT")
    expect(reviewIncomplete(env)).toBe(true)
    expect(env.internalFailure).toBeUndefined()
    expect(env.scope?.unverified?.filter((u) => u.reason === BUDGET_REASON).map((u) => u.path)).toEqual([
      "p2/models/orders.sql",
      "p3/models/orders.sql",
    ])
    expect(render(env)).toContain("time budget ran out before `p2`, `p3` started; this verdict is not a clean approval")
    expect(verdictHeadline(env)).toContain("the review did not complete")

    // With room for all three, all are reviewed and the run approves.
    started.length = 0
    const all = await reviewAllProjects({ cwd: root, base, head: "HEAD", noAi: true }, { reviewProject, budgetMs: 60_000 })
    expect(started).toEqual(["p1", "p2", "p3"])
    expect(all.verdict).toBe("APPROVE")
  }, 60_000)

  test("AI time never skips a project: once the budget is spent the rest are reviewed with the AI lane off", async () => {
    const root = await initRepo()
    for (const p of ["p1", "p2", "p3"]) {
      await write(root, `${p}/dbt_project.yml`, PROJECT_YML(p))
      await write(root, `${p}/models/orders.sql`, "select id from {{ ref('stg') }}\n")
    }
    const base = await commitAll(root, "base")
    for (const p of ["p1", "p2", "p3"]) await write(root, `${p}/models/orders.sql`, "select id, 1 as x from {{ ref('stg') }}\n")
    await commitAll(root, "head")
    const calls: Array<[string, boolean, string | undefined]> = []
    // With its AI lane on, a project's review uses more than the whole budget (a hung
    // provider); with it off it is quick. Only `p3` has a blocking finding.
    const reviewProject = async (o: ReviewPullRequestOptions) => {
      const name = path.basename(o.cwd)
      calls.push([name, !!o.noAi, o.noAiReason])
      if (!o.noAi) await new Promise((r) => setTimeout(r, 80))
      const findings =
        name === "p3"
          ? [
              makeFinding({
                severity: "critical",
                category: "lineage_breakage",
                title: "p3: column removed",
                body: "b",
                file: "p3/models/orders.sql",
                confidence: "high",
                evidence: { tool: "altimate_core.equivalence", result: {} },
              }),
            ]
          : []
      const ai = o.noAi ? { state: "skipped" as const, reason: o.noAiReason } : { state: "timeout" as const, reason: "the AI review ran out of time" }
      return signEnvelope(buildEnvelope({ findings, tier: "lite", mode: "gate", ai, scope: { notReviewed: [] } }))
    }
    const env = await reviewAllProjects({ cwd: root, base, head: "HEAD", mode: "gate" }, { reviewProject, budgetMs: 50 })
    expect(calls).toEqual([
      ["p1", false, undefined],
      ["p2", true, BUDGET_AI_REASON],
      ["p3", true, BUDGET_AI_REASON],
    ])
    expect(env.scope?.projects?.map((p) => [p.root, p.status ?? "reviewed"])).toEqual([
      ["p1", "reviewed"],
      ["p2", "reviewed"],
      ["p3", "reviewed"],
    ])
    // The deterministic block in `p3` is computed and kept.
    expect(env.verdict).toBe("REQUEST_CHANGES")
    expect(env.scope?.unverified ?? []).toEqual([])
    // The comment names the projects whose AI lane the budget turned off.
    expect(env.ai?.reason).toBe(
      "`p1`: the AI review ran out of time; the `--all-projects` time budget left no time for the AI lane of `p2`, `p3`; their deterministic review ran in full",
    )
  }, 60_000)

  test("the AI lane is turned off only below the least lane time worth starting", () => {
    expect(minAiLaneMs(900_000)).toBe(60_000)
    expect(minAiLaneMs(9_000)).toBe(2_250)
  })
})

describe("failures are listed with fixed text; the detail goes only to the job log", () => {
  const plant = () => ["PLANTED", "MARKER", String(process.pid), String(Date.now())].join("_")

  /** Runs `fn` capturing stderr and telemetry; returns the job log and what telemetry and stdout would carry. */
  async function capture(fn: () => Promise<VerdictEnvelope>) {
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true)
    const events: unknown[] = []
    const track = spyOn(Telemetry, "track").mockImplementation((e: unknown) => void events.push(e))
    try {
      const env = await fn()
      emitReviewRun({ invocation: "cli", durationMs: 1, sessionID: "", envelope: env })
      const stdout =
        renderSummary(env, { maxChars: Infinity, inline: false, allowSilent: false, terminal: true }) + JSON.stringify(env)
      return { env, log: stderr.mock.calls.map((c) => String(c[0])).join(""), telemetry: JSON.stringify(events), stdout }
    } finally {
      stderr.mockRestore()
      track.mockRestore()
    }
  }

  test("one project throwing: not approvable, internal failure (exit 3), marker only in the job log", async () => {
    const { root, base } = await fixture()
    await write(root, "proj_a/models/orders.sql", "select id, amount, 1 as x from {{ ref('stg') }}\n")
    await write(root, "proj_b/models/orders.sql", "select id, amount, 1 as x from {{ ref('stg') }}\n")
    await commitAll(root, "head")
    const marker = plant()
    const reviewProject = async (o: ReviewPullRequestOptions) => {
      if (o.cwd.endsWith("proj_b")) throw new Error(`boom ${marker}`)
      return reviewPullRequest(o)
    }
    const r = await capture(() => reviewAllProjects({ cwd: root, base, head: "HEAD", noAi: true }, { reviewProject }))
    expect(r.env.verdict).not.toBe("APPROVE")
    expect(r.env.internalFailure).toBe(true)
    expect(reviewExitCode(r.env)).toBe(EXIT_INTERNAL_FAILURE)
    expect(r.env.scope?.projects?.map((p) => [p.root, p.status ?? "reviewed"])).toEqual([["proj_a", "reviewed"], ["proj_b", "failed"]])
    expect(render(r.env)).toContain("The review of `proj_b` hit an internal error")
    expect(r.log).toContain(marker)
    expect(r.stdout).not.toContain(marker)
    expect(r.telemetry).not.toContain(marker)
    expect(renderSummary(r.env)).not.toContain(marker)
  }, 60_000)

  test("project discovery failing: listed, not approvable, internal failure, marker only in the job log", async () => {
    const { root, base } = await fixture()
    await write(root, "proj_a/models/orders.sql", "select id, amount, 1 as x from {{ ref('stg') }}\n")
    await commitAll(root, "head")
    const marker = plant()
    const real = Git.listFilesAt
    const spy = spyOn(Git, "listFilesAt").mockImplementation(async (cwd, ref, onError) => {
      if (ref === base) {
        onError?.(new Error(`fatal: ${marker}`))
        return undefined
      }
      return real(cwd, ref, onError)
    })
    let r: Awaited<ReturnType<typeof capture>>
    try {
      r = await capture(() => reviewAllProjects({ cwd: root, base, head: "HEAD", noAi: true }))
    } finally {
      spy.mockRestore()
    }
    expect(r!.env.verdict).not.toBe("APPROVE")
    expect(r!.env.internalFailure).toBe(true)
    expect(r!.env.engineErrors?.map((e) => [e.method, e.category])).toContainEqual(["project discovery", "internal_error"])
    expect(render(r!.env)).toContain("`project discovery` ×1")
    expect(r!.log).toContain(marker)
    expect(r!.stdout).not.toContain(marker)
    expect(r!.telemetry).not.toContain(marker)
  }, 60_000)

  test("project discovery failing from a project's directory keeps the combined summary marker", async () => {
    const { root, base } = await fixture()
    await write(root, "proj_a/models/orders.sql", "select id, amount, 1 as x from {{ ref('stg') }}\n")
    await commitAll(root, "head")
    const real = Git.listFilesAt
    const spy = spyOn(Git, "listFilesAt").mockImplementation(async (cwd, ref, onError) => {
      if (ref === base) {
        onError?.(new Error("fatal: listing failed"))
        return undefined
      }
      return real(cwd, ref, onError)
    })
    let r: Awaited<ReturnType<typeof capture>>
    try {
      r = await capture(() => reviewAllProjects({ cwd: path.join(root, "proj_a"), base, head: "HEAD", noAi: true }))
    } finally {
      spy.mockRestore()
    }
    expect(r!.env.engineErrors?.map((e) => e.method)).toContain("project discovery")
    expect(r!.env.scope?.projects).toEqual([])
    expect(renderSummary(r!.env, { allowSilent: false }).startsWith(`${ROOT_SUMMARY_MARKER}\n`)).toBe(true)
  }, 60_000)

  test("a project's unreadable manifest: marker absent from the envelope, comment and telemetry", async () => {
    const { root, base } = await fixture()
    await write(root, "proj_a/models/orders.sql", "select id, amount, 1 as x from {{ ref('stg') }}\n")
    await write(root, "proj_b/models/orders.sql", "select id, amount, 1 as x from {{ ref('stg') }}\n")
    await commitAll(root, "head")
    const marker = plant()
    await write(root, "proj_a/target/manifest.json", `{"metadata": ${marker}`)
    const r = await capture(() => reviewAllProjects({ cwd: root, base, head: "HEAD", noAi: true }))
    expect(r.stdout).not.toContain(marker)
    expect(r.telemetry).not.toContain(marker)
    expect(r.env.verdict).not.toBe("APPROVE")
  }, 60_000)
})

describe("telemetry and posting", () => {
  test("review_run carries a numeric project count only for --all-projects runs", () => {
    const events: any[] = []
    const track = spyOn(Telemetry, "track").mockImplementation((e: unknown) => void events.push(e))
    try {
      const single = signEnvelope(buildEnvelope({ findings: [], tier: "lite", mode: "comment", scope: { notReviewed: [] } }))
      const merged = mergeProjectEnvelopes([
        { root: "a", paths: [], env: single },
        { root: "b", paths: [], env: single },
      ])
      emitReviewRun({ invocation: "cli", durationMs: 1, sessionID: "", envelope: single })
      emitReviewRun({ invocation: "cli", durationMs: 1, sessionID: "", envelope: merged })
    } finally {
      track.mockRestore()
    }
    expect(events.map((e) => e.projects)).toEqual([undefined, 2])
  })

  const BOT = "review-bot[bot]"
  function client(reviews: any[], comments: any[] = []) {
    const calls: Array<[string, any]> = []
    const octo = {
      paginate: async (fn: (p: any) => Promise<any[]>, p: any) => fn(p),
      rest: {
        issues: {
          listComments: async () => comments,
          createComment: async (p: any) => (calls.push(["createComment", p]), { data: { id: 101, user: { login: BOT } } }),
          updateComment: async (p: any) => (calls.push(["updateComment", p]), { data: { id: p.comment_id, user: { login: BOT } } }),
        },
        users: { getAuthenticated: async () => ({ data: { login: BOT } }) },
        pulls: {
          listReviewComments: async () => [],
          listReviews: async () => reviews,
          listFiles: async () => [],
          createReview: async (p: any) => (calls.push(["createReview", p]), { data: { id: 9 } }),
        },
      },
    }
    return { octo: octo as any, calls }
  }
  const target = { token: "placeholder", owner: "o", repo: "r", prNumber: 7, botLogin: BOT }
  const clean = (root: string) =>
    signEnvelope(
      buildEnvelope({
        findings: [],
        tier: "lite",
        mode: "gate",
        ai: { state: "ok" },
        scope: { projectRoot: root, notReviewed: [] },
        policy: { source: "base", hash: "h", posting: { inlineBudget: 10, inlineSeverityFloor: "warning", silentWhenClean: false } },
      }),
    )
  const mergedClean = () =>
    mergeProjectEnvelopes([
      { root: "a", paths: [], env: clean("a") },
      { root: "b", paths: [], env: clean("b") },
    ])

  test("a merged run says an earlier request for changes stands, without changing its verdict, event or exit", async () => {
    const merged = mergedClean()
    expect(merged.verdict).toBe("APPROVE")
    const prior = { id: 11, state: "CHANGES_REQUESTED", body: "🛑 Changes requested — 1 critical (lite tier)", user: { login: BOT } }
    const withBlock = client([prior])
    const r = await postGitHubReview(merged, target, withBlock.octo)
    const without = client([])
    await postGitHubReview(merged, target, without.octo)
    expect(r.ownBlockStands).toBe(true)
    const summary = withBlock.calls.find((c) => c[0] === "createComment")![1].body as string
    expect(summary).toContain("An earlier request for changes from this tool on this pull request is still in place")
    const events = (c: ReturnType<typeof client>) => c.calls.filter((x) => x[0] === "createReview").map((x) => x[1].event)
    expect(events(withBlock)).toEqual(events(without))
    expect(withBlock.calls.some((c) => c[0] === "dismissReview")).toBe(false)
    expect(merged.verdict).toBe("APPROVE")
    expect(reviewExitCode(merged)).toBe(0)
  })

  test("a merged run shares its summary with the root project only; a subproject run keeps its own", async () => {
    const merged = mergedClean()
    const first = client([])
    await postGitHubReview(merged, target, first.octo)
    const body = first.calls.find((c) => c[0] === "createComment")![1].body as string
    expect(body.startsWith(`${ROOT_SUMMARY_MARKER}\n`)).toBe(true)
    // A run for the repository-root project updates the merged run's comment, and vice versa.
    const second = client([], [{ id: 101, body, user: { login: BOT } }])
    await postGitHubReview(clean(""), target, second.octo)
    expect(second.calls.filter((c) => c[0] === "createComment")).toEqual([])
    const update = second.calls.find((c) => c[0] === "updateComment")!
    expect(update[1].comment_id).toBe(101)
    const third = client([], [{ id: 101, body: update[1].body, user: { login: BOT } }])
    await postGitHubReview(merged, target, third.octo)
    expect(third.calls.filter((c) => c[0] === "createComment")).toEqual([])
    expect(third.calls.find((c) => c[0] === "updateComment")?.[1].comment_id).toBe(101)
    // A run for project `a` alone writes its own summary and leaves the combined one alone.
    const fourth = client([], [{ id: 77, body, user: { login: BOT } }])
    await postGitHubReview(clean("a"), target, fourth.octo)
    expect(fourth.calls.filter((c) => c[0] === "updateComment").map((c) => c[1].comment_id)).not.toContain(77)
    // `clean` turns `silentWhenClean` off, so the clean run for `a` posts a summary: its own, keyed on `a`.
    const created = fourth.calls.filter((c) => c[0] === "createComment").map((c) => c[1].body as string)
    expect(created.map((b) => b.split("\n")[0])).toEqual([summaryMarker("a")])
    // A merged run takes over an older release's bare summary from its own account and rekeys it.
    const fifth = client([], [{ id: 55, body: `${REVIEW_MARKER}\nold`, user: { login: BOT } }])
    await postGitHubReview(merged, target, fifth.octo)
    expect(fifth.calls.filter((c) => c[0] === "createComment")).toEqual([])
    const rekeyed = fifth.calls.filter((c) => c[0] === "updateComment")
    expect(rekeyed.map((c) => c[1].comment_id)).toContain(55)
    expect((rekeyed[0][1].body as string).startsWith(`${ROOT_SUMMARY_MARKER}\n`)).toBe(true)
  })
})

describe("mergeProjectEnvelopes: combining rules", () => {
  const rubric = resolveRubric(structuredClone(DEFAULT_REVIEW_CONFIG))
  const finding = (file: string, severity: "critical" | "warning" | "suggestion", tool = "altimate_core.equivalence", model = "m") =>
    makeFinding({
      severity,
      category: severity === "critical" ? "lineage_breakage" : "semantic_change",
      title: `t ${model}`,
      body: "b",
      file,
      model,
      confidence: "high",
      evidence: { tool, result: {} },
    })
  type Spec = Partial<Parameters<typeof buildEnvelope>[0]> & { unverified?: NonNullable<VerdictEnvelope["scope"]>["unverified"] }
  const env = (root: string, s: Spec = {}) =>
    signEnvelope(
      buildEnvelope({
        findings: [],
        tier: "full",
        mode: "gate",
        rubric,
        ...s,
        scope: { projectRoot: root, notReviewed: [], unverified: s.unverified },
      }),
    )
  const merge = (specs: Record<string, Spec>) =>
    mergeProjectEnvelopes(Object.entries(specs).map(([root, s]): ProjectRun => ({ root, paths: [`${root}/models/m.sql`], env: env(root, s) })))

  test("the combining matrix: worst verdict wins, an incomplete project never lets the run approve", () => {
    const notCompiled = [{ path: "a/models/m.sql", reason: "no compiled SQL for the head", kind: "not_compiled" as const, side: "head" as const }]
    const abstained = [{ path: "a/models/m.sql", reason: "a check could not parse it", kind: "abstained" as const }]
    const engineErrors = [{ method: "altimate_core.equivalence", reason: "fixed", count: 1, category: "engine_error" as const }]
    const three = ["x", "y", "z"].map((m) => finding(`a/models/${m}.sql`, "warning", undefined, m))
    const cells: Array<[string, Record<string, Spec>, string, boolean]> = [
      ["A blocks, B clean", { a: { findings: [finding("a/models/m.sql", "critical")] }, b: {} }, "REQUEST_CHANGES", true],
      ["A engine error, B clean", { a: { engineErrors }, b: {} }, "COMMENT", false],
      ["A no compiled head, B clean", { a: { unverified: notCompiled }, b: {} }, "COMMENT", false],
      ["A abstained, B clean", { a: { unverified: abstained }, b: {} }, "APPROVE", true],
      ["A internal failure, B clean", { a: { internalFailure: true }, b: {} }, "COMMENT", false],
      ["all clean", { a: {}, b: {} }, "APPROVE", true],
      [
        "3 warnings over 3 projects (the threshold applies per project)",
        {
          a: { findings: [finding("a/models/m.sql", "warning")] },
          b: { findings: [finding("b/models/m.sql", "warning")] },
          c: { findings: [finding("c/models/m.sql", "warning")] },
        },
        "COMMENT",
        true,
      ],
      ["3 warnings in one project", { a: { findings: three } }, "REQUEST_CHANGES", true],
      ["A comment-mode block, B gate clean", { a: { findings: [finding("a/models/m.sql", "critical")], mode: "comment" }, b: {} }, "COMMENT", true],
    ]
    for (const [label, specs, verdict, complete] of cells) {
      const m = merge(specs)
      expect([label, m.verdict, !reviewIncomplete(m)]).toEqual([label, verdict, complete])
      expect(verifyEnvelope(m)).toBe(true)
    }
    expect(merge({ a: { internalFailure: true }, b: {} }).internalFailure).toBe(true)
    expect(merge({ a: { findings: [finding("a/models/m.sql", "critical")], mode: "comment" }, b: {} }).idealVerdict).toBe("REQUEST_CHANGES")
  })

  test("headline counts add up each project's own tally (repeats merged for display included)", () => {
    const inst = ["x", "y", "z"].map((m) => finding(`a/models/${m}.sql`, "warning", undefined, m))
    const shown = [{ ...inst[0], title: "t (3 models)" }]
    const a = env("a", { findings: shown, verdictFindings: inst })
    expect(verdictHeadline(a)).toContain("3 warning")
    const m = mergeProjectEnvelopes([
      { root: "a", paths: [], env: a },
      { root: "b", paths: [], env: env("b") },
    ])
    expect(m.verdict).toBe("REQUEST_CHANGES")
    expect(m.summary.warning).toBe(3)
    expect(verdictHeadline(m)).toContain("Changes requested — 3 warning")
    // A finding two projects report (a shared file) is listed and counted once.
    const shared = finding("shared/macros/m.sql", "suggestion", "rule-catalog")
    const twice = mergeProjectEnvelopes([
      { root: "a", paths: [], env: env("a", { findings: [shared] }) },
      { root: "b", paths: [], env: env("b", { findings: [shared] }) },
    ])
    expect([twice.findings.length, twice.summary.suggestion]).toEqual([1, 1])
  })

  test("the lint-only banner names the lint-only projects and is not shown over projects with a manifest", () => {
    const m = mergeProjectEnvelopes([
      { root: "a", paths: [], env: env("a", { degraded: true }) },
      { root: "b", paths: [], env: env("b") },
    ])
    const body = render(m)
    expect(body).not.toContain("Lint-only run")
    expect(body).toContain("**Lint-only** for `a`")
    const both = mergeProjectEnvelopes([
      { root: "a", paths: [], env: env("a", { degraded: true }) },
      { root: "b", paths: [], env: env("b", { degraded: true }) },
    ])
    expect(render(both)).toContain("Lint-only run")
    // A project the PR removes was not reviewed at all: it is not one of "the other projects".
    const removed = render({ ...both, scope: { ...both.scope, projects: [{ ...both.scope!.projects![0] }, { ...both.scope!.projects![1], lintOnly: undefined, removed: true }] } } as any)
    expect(removed).not.toContain("The other projects were reviewed with their manifest")
    expect(removed).toContain("Lint-only run")
  })

  test("takes the highest tier, sums AI usage, merges withheld counts and disabled models", () => {
    const a = env("a", {
      tier: "lite",
      ai: { state: "skipped", reason: "x", calls: 0 },
      withheld: [{ rule: "r", count: 1, verdict: 1, at: ["a/models/m.sql"] }],
    })
    const b = env("b", {
      ai: { state: "ok", model: "p/m", calls: 2, cost: 0.5, tokens: { input: 1, inputTotal: 2, output: 3, reasoning: 4, cacheRead: 1 } },
      withheld: [{ rule: "r", count: 2, verdict: 0 }],
    })
    const bWithDisabled = signEnvelope({ ...b, scope: { notReviewed: [], ...b.scope, disabledModels: ["b/models/d.sql"] }, signature: undefined })
    const m = mergeProjectEnvelopes([
      { root: "a", paths: [], env: a },
      { root: "b", paths: [], env: bWithDisabled },
    ])
    expect(m.tier).toBe("full")
    expect(m.ai).toMatchObject({ state: "ok", model: "p/m", calls: 2, cost: 0.5 })
    expect(m.withheld).toEqual([{ rule: "r", count: 3, verdict: 1, at: ["a/models/m.sql"] }])
    expect(m.scope?.disabledModels).toEqual(["b/models/d.sql"])
    expect(verifyEnvelope(m)).toBe(true)
  })

  test("a sibling's AI error is not hidden by another project's ok; differing policies and manifests stay per project", () => {
    const mk = (root: string, ai: VerdictEnvelope["ai"], hash: string, manifestHash: string) =>
      env(root, { mode: "comment", tier: "lite", ai, manifestHash, policy: { source: root === "a" ? "base" : "working_tree", hash, posting: undefined } })
    const fixed = "the model request failed. See the job log for details."
    const merged = mergeProjectEnvelopes([
      { root: "a", paths: [], env: mk("a", { state: "ok", model: "p/m", calls: 1 }, "h_a", "m_a") },
      { root: "b", paths: [], env: mk("b", { state: "error", reason: fixed, calls: 1 }, "h_b", "m_b") },
    ])
    expect(merged.ai).toMatchObject({ state: "error", reason: `\`b\`: ${fixed}`, model: "p/m", calls: 2 })
    expect(merged.manifestHash).toBeUndefined()
    expect(merged.policy?.source).toBe("working_tree")
    expect(merged.scope?.projects?.map((p) => [p.manifestHash, p.policyHash])).toEqual([
      ["m_a", "h_a"],
      ["m_b", "h_b"],
    ])
  })

  test("verifier reasons do not depend on project order: no tool round wins at budget, an early answer is kept at ok", () => {
    const rv = (state: "ok" | "budget", reason?: string) => ({
      state,
      ...(reason ? { reason } : {}),
      turns: 1,
      toolCalls: 1,
      candidates: 1,
      sent: 1,
      reviewed: 1,
      withheld: 0,
    })
    const v = (state: "ok" | "budget", reason?: string) => ({ state, ...(reason ? { reason } : {}) })
    const mk = (root: string, r: ReturnType<typeof rv>, ver: ReturnType<typeof v>) =>
      env(root, { ai: { state: "ok", calls: 1, ruleVerifier: r, verifier: ver } })
    const both = (a: VerdictEnvelope, b: VerdictEnvelope) =>
      [
        [{ root: "a", paths: [], env: a }, { root: "b", paths: [], env: b }],
        [{ root: "b", paths: [], env: b }, { root: "a", paths: [], env: a }],
      ].map((runs) => mergeProjectEnvelopes(runs).ai)
    for (const ai of both(mk("a", rv("budget", ANSWERED_EARLY_PARTIAL), v("ok")), mk("b", rv("budget", NO_TOOL_ROUND), v("ok"))))
      expect(ai?.ruleVerifier).toMatchObject({ state: "budget", reason: NO_TOOL_ROUND })
    for (const ai of both(mk("a", rv("ok"), v("ok")), mk("b", rv("ok", ANSWERED_EARLY), v("ok", ANSWERED_EARLY)))) {
      expect(ai?.ruleVerifier).toMatchObject({ state: "ok", reason: ANSWERED_EARLY })
      expect(ai?.verifier).toMatchObject({ state: "ok", reason: `\`b\`: ${ANSWERED_EARLY}` })
    }
  })

  test("capped is set when any project's finder hit its per-call cap, whichever project is the base lane", () => {
    const mk = (root: string, capped: boolean) => env(root, { ai: { state: "ok", calls: 1, ...(capped ? { capped: true } : {}) } })
    for (const runs of [
      [{ root: "a", paths: [], env: mk("a", false) }, { root: "b", paths: [], env: mk("b", true) }],
      [{ root: "b", paths: [], env: mk("b", true) }, { root: "a", paths: [], env: mk("a", false) }],
    ])
      expect(mergeProjectEnvelopes(runs).ai?.capped).toBe(true)
    const none = mergeProjectEnvelopes([
      { root: "a", paths: [], env: mk("a", false) },
      { root: "b", paths: [], env: mk("b", false) },
    ])
    expect(none.ai?.capped).toBeUndefined()
  })

  test("assignment: the deepest base project, a base resource path, a new project, and both sides of a cross-project move", () => {
    const roots = ["", "pkg", "pkg/integration_tests"]
    expect(owningProject("pkg/macros/a.sql", roots)).toBe("pkg")
    expect(owningProject("pkg/integration_tests/models/a.sql", roots)).toBe("pkg/integration_tests")
    expect(owningProject("README.md", roots)).toBe("")
    expect(owningProject("README.md", ["pkg"])).toBeUndefined()
    const files: ChangedFile[] = [
      { path: "docs/a.sql", oldPath: "pkg/models/a.sql", status: "renamed" } as ChangedFile,
      { path: "other/x.yml", status: "modified" } as ChangedFile,
      { path: "shared/macros/m.sql", status: "modified" } as ChangedFile,
      { path: "fresh/models/n.sql", status: "added" } as ChangedFile,
      { path: "pkg2/models/a.sql", oldPath: "pkg/models/b.sql", status: "renamed" } as ChangedFile,
    ]
    const { byProject, unassigned } = assignToProjects(files, {
      base: ["pkg", "pkg2"],
      baseDirs: new Map([["pkg", ["pkg/models", "shared/macros"]]]),
      added: ["fresh"],
    })
    expect(byProject.get("pkg")?.map((f) => f.path)).toEqual(["docs/a.sql", "shared/macros/m.sql", "pkg2/models/a.sql"])
    expect(byProject.get("pkg2")?.map((f) => f.path)).toEqual(["pkg2/models/a.sql"])
    expect(byProject.get("fresh")?.map((f) => f.path)).toEqual(["fresh/models/n.sql"])
    expect(unassigned.map((f) => f.path)).toEqual(["other/x.yml"])
  })
})

describe("isOutsideProjectReason", () => {
  test("accepts exactly what the `/^outside the dbt project/` matches it replaced accepted", () => {
    // The regex each call site (orchestrate.ts, format.ts, multi-project.ts) used before the predicate.
    const before = (reason: string) => /^outside the dbt project/.test(reason)
    const reasons = [
      "outside the dbt project (.)", // run.ts, project at the repository root
      "outside the dbt project (projects/a)", // run.ts, nested project
      "outside the dbt projects reviewed", // the merge's OUTSIDE_ALL
      "outside the dbt project",
      "Outside the dbt project (.)",
      " outside the dbt project (.)",
      "not a dbt model/macro/test/yml/seed file",
      "no dbt manifest: lineage, config and graph checks skipped",
      "no checks run for other files at the lite tier",
      "",
    ]
    expect(reasons.map(isOutsideProjectReason)).toEqual(reasons.map(before))
    expect(reasons.filter(isOutsideProjectReason)).toEqual(reasons.slice(0, 4))
  })
})

describe("--head is another commit than the checkout: the head tree decides", () => {
  /** The fixture with the PR on branch `feature`, the checkout back on `main`. */
  async function onFeature(change: (root: string) => Promise<void>): Promise<{ root: string; base: string }> {
    const { root, base } = await fixture()
    await g(root, "checkout", "-q", "-b", "feature")
    await change(root)
    await commitAll(root, "pr")
    await g(root, "checkout", "-q", "main")
    return { root, base }
  }
  const notCheckedOutOf = (env: VerdictEnvelope) =>
    (env.scope?.unverified ?? []).filter((u) => u.reason === PROJECT_NOT_CHECKED_OUT_REASON)

  test("a project the PR adds is not reviewed and holds back approval (never an abstention)", async () => {
    const { root, base } = await onFeature(async (r) => {
      await write(r, "proj_new/dbt_project.yml", PROJECT_YML("proj_new"))
      await write(r, "proj_new/models/x.sql", "select id from {{ ref('stg') }}\n")
    })
    const env = await reviewAllProjects({ cwd: root, base, head: "feature", noAi: true })
    expect(env.verdict).not.toBe("APPROVE")
    expect(reviewIncomplete(env)).toBe(true)
    expect(notCheckedOutOf(env).map((u) => [u.path, u.kind])).toEqual([
      ["proj_new/dbt_project.yml", "failed"],
      ["proj_new/models/x.sql", "failed"],
    ])
    expect(env.scope?.projects?.find((p) => p.root === "proj_new")).toMatchObject({ status: "not_checked_out", added: true })
    expect((env.scope?.notReviewed ?? []).some((n) => n.reason === PROJECT_GONE_REASON)).toBe(false)
    expect(verifyEnvelope(env)).toBe(true)
    const md = render(env)
    expect(md).toContain("`proj_new` (new in this PR) exists at the head commit but not in the checked-out tree")
    expect(md).not.toContain("Reviewed 1 dbt project: `proj_new`")
  }, 60_000)

  test("a project the PR removes is removed, even though the checkout still has it", async () => {
    const { root, base } = await onFeature(async (r) => {
      await g(r, "rm", "-rq", "proj_b")
      await write(r, "proj_a/models/orders.sql", "select id, amount, 1 as x from {{ ref('stg') }}\n")
    })
    const env = await reviewAllProjects({ cwd: root, base, head: "feature", noAi: true })
    expect(env.scope?.projects?.find((p) => p.root === "proj_b")?.removed).toBe(true)
    const gone = (env.scope?.notReviewed ?? []).filter((n) => n.reason === PROJECT_GONE_REASON).map((n) => n.path)
    expect(gone.length).toBeGreaterThan(0)
    expect(gone.every((p) => p.startsWith("proj_b/"))).toBe(true)
    expect(notCheckedOutOf(env)).toEqual([])
  }, 60_000)

  test("a project the PR moves: the old directory is removed, the new one is not reviewed and holds back approval", async () => {
    const { root, base } = await onFeature(async (r) => {
      await g(r, "mv", "proj_a", "proj_z")
    })
    const env = await reviewAllProjects({ cwd: root, base, head: "feature", noAi: true })
    expect(env.scope?.projects?.find((p) => p.root === "proj_a")?.removed).toBe(true)
    expect(env.scope?.projects?.find((p) => p.root === "proj_z")?.status).toBe("not_checked_out")
    expect(notCheckedOutOf(env).length).toBeGreaterThan(0)
    expect(notCheckedOutOf(env).every((u) => u.path.startsWith("proj_z/") && u.kind === "failed")).toBe(true)
    expect(env.verdict).not.toBe("APPROVE")
  }, 60_000)

  test("with the head checked out, the same moved project is reviewed (the guard needs a missing directory)", async () => {
    const { root, base } = await onFeature(async (r) => {
      await g(r, "mv", "proj_a", "proj_z")
    })
    await g(root, "checkout", "-q", "feature")
    const env = await reviewAllProjects({ cwd: root, base, head: "feature", noAi: true })
    expect(notCheckedOutOf(env)).toEqual([])
    expect(env.scope?.projects?.find((p) => p.root === "proj_z")?.status).toBeUndefined()
  }, 60_000)

  test("what the PR changes in the review policy is read at the head, in one project and under --all-projects", async () => {
    const { root, base } = await fixture()
    await write(root, ".altimate/review.yml", "mode: gate\n")
    const base2 = await commitAll(root, "policy")
    await g(root, "checkout", "-q", "-b", "feature")
    await write(root, ".altimate/review.yml", "mode: comment\n")
    await write(root, "proj_a/.altimate/review.yml", "mode: comment\n")
    await write(root, "proj_a/models/orders.sql", "select id, amount, 1 as x from {{ ref('stg') }}\n")
    await commitAll(root, "pr")
    await g(root, "checkout", "-q", "main")
    expect(base2).not.toBe(base)
    const single = await reviewPullRequest({ cwd: root, base: base2, head: "feature", noAi: true })
    expect(single.policy?.changedInPr?.length).toBeGreaterThan(0)
    const all = await reviewAllProjects({ cwd: root, base: base2, head: "feature", noAi: true })
    expect(all.policy?.changedInPr?.length).toBeGreaterThan(0)
  }, 60_000)
})

describe("differing per-project posting policies", () => {
  const withPosting = (root: string, posting: VerdictEnvelope["policy"] extends infer P ? (P extends { posting?: infer Q } ? Q : never) : never) => {
    const f = makeFinding({
      severity: "warning",
      category: "sql_quality",
      title: `${root}: w`,
      body: "b",
      file: `${root}/models/m.sql`,
      model: "m",
      confidence: "high",
      tier: "inline",
      startLine: 1,
      endLine: 1,
      evidence: { tool: "rule-catalog", result: { rule: "x" } },
    })
    return signEnvelope(
      buildEnvelope({ findings: [f], tier: "lite", mode: "comment", policy: { source: "base", hash: `h_${root}`, posting } }),
    )
  }
  const merge = (pa: any, pb: any) =>
    mergeProjectEnvelopes([
      { root: "a", paths: ["a/models/m.sql"], env: withPosting("a", pa) },
      { root: "b", paths: ["b/models/m.sql"], env: withPosting("b", pb) },
    ])

  test("budgets 0 and 2: the stricter applies, so nothing is posted inline", async () => {
    const { inlineComments } = await import("../../src/altimate/review/format")
    const m = merge(
      { inlineBudget: 0, inlineSeverityFloor: "warning", silentWhenClean: true },
      { inlineBudget: 2, inlineSeverityFloor: "warning", silentWhenClean: true },
    )
    expect(m.policy?.posting).toEqual({ inlineBudget: 0, inlineSeverityFloor: "warning", silentWhenClean: true })
    expect(inlineComments(m).comments).toEqual([])
    expect(verifyEnvelope(m)).toBe(true)
  })

  test("the highest floor, and silence only when every project wants it; a project without one counts as the defaults", () => {
    const m = merge(
      { inlineBudget: 2, inlineSeverityFloor: "critical", silentWhenClean: true },
      { inlineBudget: 5, inlineSeverityFloor: "suggestion", silentWhenClean: false },
    )
    expect(m.policy?.posting).toEqual({ inlineBudget: 2, inlineSeverityFloor: "critical", silentWhenClean: false })
    expect(merge(undefined, { inlineBudget: 20, inlineSeverityFloor: "suggestion", silentWhenClean: true }).policy?.posting).toEqual({
      inlineBudget: 10,
      inlineSeverityFloor: "warning",
      silentWhenClean: true,
    })
  })
})

describe("one merge-base for every project", () => {
  test("each project's review gets the base resolved once by the run", async () => {
    const { root, base } = await fixture()
    await write(root, "proj_a/models/orders.sql", STAR_MODEL)
    await write(root, "proj_b/models/orders.sql", STAR_MODEL)
    await commitAll(root, "head")
    const seen: Array<ReviewPullRequestOptions["resolvedBase"]> = []
    const reviewProject = async (o: ReviewPullRequestOptions) => {
      seen.push(o.resolvedBase)
      return signEnvelope(buildEnvelope({ findings: [], tier: "lite", mode: "comment", scope: { projectRoot: path.basename(o.cwd), notReviewed: [] } }))
    }
    await reviewAllProjects({ cwd: root, base, head: "HEAD", noAi: true }, { reviewProject })
    expect(seen).toHaveLength(2)
    for (const r of seen) expect(r).toMatchObject({ sha: base, source: "flag" })
  }, 60_000)
})
