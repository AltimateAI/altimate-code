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
