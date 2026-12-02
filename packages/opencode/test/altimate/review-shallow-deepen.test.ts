import { describe, test, expect } from "bun:test"
import { promises as fsp } from "node:fs"
import os from "node:os"
import pth from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { resolveReviewBase } from "../../src/altimate/review/git"

const exec = promisify(execFile)
const g = (cwd: string, ...a: string[]) => exec("git", a, { cwd }).then((r) => r.stdout.trim())

describe("deepening a shallow checkout when the remote cannot serve the head", () => {
  test("a head commit the remote does not have still lets the target branch be deepened", async () => {
    const dirs: string[] = []
    try {
      const origin = await fsp.realpath(await fsp.mkdtemp(pth.join(os.tmpdir(), "shallow-deepen-origin-")))
      dirs.push(origin)
      await g(origin, "init", "-q", "-b", "main")
      await g(origin, "config", "user.email", "t@t")
      await g(origin, "config", "user.name", "t")
      await g(origin, "config", "commit.gpgsign", "false")
      const commit = async (cwd: string, file: string, msg: string) => {
        await fsp.writeFile(pth.join(cwd, file), `${msg}\n`)
        await g(cwd, "add", "-A")
        await g(cwd, "commit", "-qm", msg)
      }
      // Older history keeps a depth-10 clone shallow.
      for (let i = 0; i < 20; i++) await commit(origin, "seed.sql", `seed ${i}`)
      const branchPoint = await g(origin, "rev-parse", "HEAD")
      for (let i = 0; i < 160; i++) await commit(origin, "main.sql", `main ${i}`)
      await g(origin, "checkout", "-q", "-b", "pr", branchPoint)
      for (let i = 0; i < 3; i++) await commit(origin, "pr.sql", `pr ${i}`)
      const clone = await fsp.realpath(await fsp.mkdtemp(pth.join(os.tmpdir(), "shallow-deepen-clone-")))
      dirs.push(clone)
      // Deep enough for the head's own history; the target needs more than one deepening round.
      await exec("git", ["clone", "-q", "--depth", "10", "--branch", "pr", `file://${origin}`, clone])
      await g(clone, "config", "user.email", "t@t")
      await g(clone, "config", "user.name", "t")
      await g(clone, "config", "commit.gpgsign", "false")
      // A local commit the remote has never seen is the head under review.
      await commit(clone, "local.sql", "local")
      const resolved = await resolveReviewBase({ cwd: clone, env: { GITHUB_BASE_REF: "main" } })
      expect(resolved.sha).toBe(branchPoint)
    } finally {
      for (const d of dirs) await fsp.rm(d, { recursive: true, force: true })
    }
  }, 60_000)
})

describe("grepFixedAt with unusual file names", () => {
  test("a path containing a newline is reported whole, not truncated to its last line", async () => {
    const { grepFixedAt } = await import("../../src/altimate/review/git")
    const root = await fsp.realpath(await fsp.mkdtemp(pth.join(os.tmpdir(), "g4-grep-")))
    try {
      await g(root, "init", "-q", "-b", "main")
      await g(root, "config", "user.email", "t@t")
      await g(root, "config", "user.name", "t")
      await g(root, "config", "commit.gpgsign", "false")
      await fsp.mkdir(pth.join(root, "models"))
      await fsp.writeFile(pth.join(root, "models", "creds.env\nfoo.sql"), "select needle\n")
      await fsp.writeFile(pth.join(root, "models", "plain.sql"), "select needle\n")
      await g(root, "add", "-A")
      await g(root, "commit", "-qm", "x")
      for (const ref of [undefined, "HEAD"]) {
        const hits = await grepFixedAt(root, ref, "needle", ["models"])
        expect(hits?.map((h) => h.path).sort()).toEqual(["models/creds.env\nfoo.sql", "models/plain.sql"])
        expect(hits?.every((h) => h.line === 1 && h.text === "select needle")).toBe(true)
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true })
    }
  })
})

describe("showAtRef under a translated git", () => {
  test("a path absent from the commit is undefined whatever the locale", async () => {
    const { showAtRef } = await import("../../src/altimate/review/git")
    const root = await fsp.realpath(await fsp.mkdtemp(pth.join(os.tmpdir(), "g4-show-")))
    const saved = { LC_ALL: process.env.LC_ALL, LANG: process.env.LANG }
    try {
      await g(root, "init", "-q", "-b", "main")
      await fsp.writeFile(pth.join(root, "a.sql"), "select 1\n")
      await g(root, "add", "-A")
      await exec("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-qm", "x"], { cwd: root })
      process.env.LC_ALL = "de_DE.UTF-8"
      process.env.LANG = "de_DE.UTF-8"
      expect(await showAtRef(root, "HEAD", ".altimate/review.yml")).toBeUndefined()
      expect(await showAtRef(root, "HEAD", "a.sql")).toBe("select 1\n")
      await expect(showAtRef(root, "no-such-ref", "a.sql")).rejects.toThrow()
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]
      else process.env[k] = v
      await fsp.rm(root, { recursive: true, force: true })
    }
  })
})
