import { describe, test, expect } from "bun:test"
import { promises as fsp } from "node:fs"
import os from "node:os"
import pth from "node:path"
import { execFileSync } from "node:child_process"
import { projectAdapters, projectResourceNames } from "../../src/altimate/review/run"

async function repo(files: Record<string, string>): Promise<string> {
  const dir = await fsp.realpath(await fsp.mkdtemp(pth.join(os.tmpdir(), "g4-run-")))
  for (const [rel, body] of Object.entries(files)) {
    await fsp.mkdir(pth.dirname(pth.join(dir, rel)), { recursive: true })
    await fsp.writeFile(pth.join(dir, rel), body)
  }
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "ignore" })
  git("init", "-q")
  git("add", "-A")
  git("-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-qm", "init")
  return dir
}

describe("committed dbt_packages of a project at the repository root", () => {
  test("package macros do not register adapters", async () => {
    const dir = await repo({
      "dbt_project.yml": "name: p\n",
      "macros/m.sql": "{% macro cents(x) %}{{ x }}{% endmacro %}",
      "dbt_packages/dbt_utils/macros/x.sql": "{% macro postgres__x() %}{% endmacro %}{% macro snowflake__x() %}{% endmacro %}",
      "dbt_packages/dbt_utils/snapshots/s.yml": "snapshots:\n  - name: pkg_snap\n    relation: source('s', 't')\n",
      "snapshots/own.yml": "snapshots:\n  - name: own_snap\n    relation: source('s', 't')\n",
    })
    try {
      expect(await projectAdapters(dir, "HEAD", "")).toEqual([])
      expect(await projectAdapters(dir, undefined, "")).toEqual([])
      // A package's snapshot is refable, so counting it only makes the missing-ref check abstain.
      expect(await projectResourceNames(dir, "HEAD", "", dir)).toContain("own_snap")
    } finally {
      await fsp.rm(dir, { recursive: true, force: true })
    }
  })
})
