import { describe, test, expect } from "bun:test"
import { promises as fs } from "node:fs"
import path from "node:path"
import { tmpdir } from "node:os"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { reviewAllProjects } from "../../src/altimate/review/multi-project"

const exec = promisify(execFile)
const g = (cwd: string, ...args: string[]) => exec("git", args, { cwd }).then((r) => r.stdout.trim())

async function write(root: string, rel: string, body: string) {
  await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true })
  await fs.writeFile(path.join(root, rel), body)
}

async function commitAll(root: string, msg: string) {
  await g(root, "add", "-A")
  await g(root, "commit", "-qm", msg)
  return g(root, "rev-parse", "HEAD")
}

describe("--all-projects run from inside the one touched project", () => {
  test("an explicit --manifest of an untouched sibling project is not used", async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "g4-multi-")))
    try {
      await g(root, "init", "-q", "-b", "main")
      await g(root, "config", "user.email", "t@test")
      await g(root, "config", "user.name", "t")
      await g(root, "config", "commit.gpgsign", "false")
      for (const p of ["proj_a", "proj_b"]) {
        await write(root, `${p}/dbt_project.yml`, `name: ${p}\nversion: '1.0'\nprofile: x\n`)
        await write(root, `${p}/models/orders.sql`, "select id, amount from {{ ref('stg') }}\n")
      }
      const base = await commitAll(root, "base")
      await write(root, "proj_a/models/orders.sql", "select * from {{ ref('stg') }}\n")
      await commitAll(root, "head")
      const manifestPath = path.join(root, "proj_b", "artifacts", "manifest.json")
      await write(root, "proj_b/artifacts/manifest.json", JSON.stringify({ metadata: { adapter_type: "postgres" }, nodes: {}, sources: {} }))
      const run = (cwd: string) => reviewAllProjects({ cwd, base, head: "HEAD", noAi: true, manifestPath })
      // From the repo root, proj_b's manifest is not applied to proj_a.
      expect((await run(root)).manifestHash).toBeUndefined()
      // From inside proj_a, the same.
      expect((await run(path.join(root, "proj_a"))).manifestHash).toBeUndefined()
      // proj_a's own manifest is still used from inside it.
      await write(root, "proj_a/artifacts/manifest.json", JSON.stringify({ metadata: { adapter_type: "postgres" }, nodes: {}, sources: {} }))
      const own = await reviewAllProjects({ cwd: path.join(root, "proj_a"), base, head: "HEAD", noAi: true, manifestPath: "artifacts/manifest.json" })
      expect(own.manifestHash).toBeDefined()
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  }, 60_000)
})

describe("a rename that crosses projects", () => {
  test("is assigned to both the old and the new project", async () => {
    const { assignToProjects } = await import("../../src/altimate/review/multi-project")
    const moved = { path: "proj_b/models/x.sql", oldPath: "proj_a/models/x.sql", status: "renamed" } as const
    const { byProject } = assignToProjects([moved], ["proj_a", "proj_b"])
    expect(byProject.get("proj_a")?.map((f) => f.path)).toEqual(["proj_b/models/x.sql"])
    expect(byProject.get("proj_b")?.map((f) => f.path)).toEqual(["proj_b/models/x.sql"])
    // Within one project, or out to no project: one owner, as before.
    const inside = assignToProjects([{ path: "proj_a/models/y.sql", oldPath: "proj_a/models/x.sql", status: "renamed" }], ["proj_a", "proj_b"])
    expect([...inside.byProject.keys()]).toEqual(["proj_a"])
    const out = assignToProjects([{ path: "docs/x.sql", oldPath: "proj_a/models/x.sql", status: "renamed" }], ["proj_a", "proj_b"])
    expect([...out.byProject.keys()]).toEqual(["proj_a"])
  })

  test("the old project reviews the deletion and the new one the addition", async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "g4-move-")))
    try {
      await g(root, "init", "-q", "-b", "main")
      await g(root, "config", "user.email", "t@test")
      await g(root, "config", "user.name", "t")
      await g(root, "config", "commit.gpgsign", "false")
      for (const p of ["proj_a", "proj_b"]) await write(root, `${p}/dbt_project.yml`, `name: ${p}\nversion: '1.0'\nprofile: x\n`)
      await write(root, "proj_a/models/orders.sql", "select id, amount from {{ ref('stg') }}\n")
      const base = await commitAll(root, "base")
      await fs.mkdir(path.join(root, "proj_b/models"), { recursive: true })
      await g(root, "mv", "proj_a/models/orders.sql", "proj_b/models/orders.sql")
      await commitAll(root, "move")
      const env = await reviewAllProjects({ cwd: root, base, head: "HEAD", noAi: true })
      expect(env.scope?.projects?.map((p) => p.root)).toEqual(["proj_a", "proj_b"])
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  }, 60_000)
})

describe("merging projects whose posting policies differ", () => {
  test("the merged policy keeps the most restrictive inline settings and posts when any project wants a comment", async () => {
    const { mergeProjectEnvelopes } = await import("../../src/altimate/review/multi-project")
    const { buildEnvelope, signEnvelope } = await import("../../src/altimate/review/verdict")
    const env = (root: string, posting: { inlineBudget: number; inlineSeverityFloor: "warning" | "critical" | "suggestion"; silentWhenClean: boolean }) =>
      signEnvelope(
        buildEnvelope({
          findings: [],
          tier: "lite",
          mode: "comment",
          policy: { source: "base", hash: `h_${root}`, posting },
          scope: { projectRoot: root, notReviewed: [] },
        }),
      )
    const merged = mergeProjectEnvelopes([
      { root: "a", paths: [], env: env("a", { inlineBudget: 0, inlineSeverityFloor: "warning", silentWhenClean: true }) },
      { root: "b", paths: [], env: env("b", { inlineBudget: 10, inlineSeverityFloor: "critical", silentWhenClean: false }) },
    ])
    expect(merged.policy?.posting).toEqual({ inlineBudget: 0, inlineSeverityFloor: "critical", silentWhenClean: false })
  })
})
