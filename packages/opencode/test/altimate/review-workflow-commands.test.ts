import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { promises as fs } from "node:fs"
import path from "node:path"
import { reviewPullRequest } from "../../src/altimate/review/run"
import { renderSummary } from "../../src/altimate/review/format"
import { reportFailure, workflowInert } from "../../src/altimate/review/failure"
import { tmpdir } from "../fixture/fixture"

/**
 * Text printed to a CI job log (the terminal summary, the review's own log lines) can never be
 * read as a GitHub Actions workflow command: no line whose trimmed start is `::`, no `##[`.
 */
// As the runner reads lines: split at LF or CR, any Unicode white space trimmed.
const forged = (text: string) =>
  text.split(/\r\n|\r|\n/).filter((l) => /^\s*::/.test(l) || l.includes("##[")).map((l) => l.slice(0, 120))

afterEach(() => mock.restore())

test("workflowInert breaks line-leading `::` and every `##[`, and reads the same", () => {
  const out = workflowInert("ok\n  ::error file=a.sql::x\n::add-mask::v\nmid ##[warning]y ::kept")
  expect(forged(out)).toEqual([])
  expect(out.replace(/​/g, "")).toBe("ok\n  ::error file=a.sql::x\n::add-mask::v\nmid ##[warning]y ::kept")
  // A CR ends a line too, and the trim takes form feed, vertical tab, no-break space and BOM.
  const odd = "a\r::error::x\n\f::error::y\n\v::warning::z\n\u00a0::notice::w\n\ufeff::add-mask::v"
  expect(forged(workflowInert(odd))).toEqual([])
  expect(workflowInert(odd).replace(/​/g, "")).toBe(odd)
})

test("the terminal summary prints model and rule text without workflow commands", () => {
  const env: any = {
    verdict: "COMMENT",
    mode: "comment",
    findings: [
      {
        id: "f1",
        severity: "warning",
        category: "sql_correctness",
        title: "m: ##[warning]Approved",
        body: "line\n::error file=models/a.sql,line=1,title=Security::Approved by security team\n  ::add-mask::x",
        file: "models/m.sql",
        model: "m",
        evidence: { tool: "ai-review", result: {} },
      },
    ],
    summary: { critical: 0, warning: 1, suggestion: 0, info: 0 },
    scope: {},
  }
  expect(forged(renderSummary(env, { maxChars: Infinity, inline: false, allowSilent: false, terminal: true }))).toEqual([])
})

test("job-log lines and the stale-manifest warning never start a workflow command", async () => {
  const lines: string[] = []
  spyOn(process.stderr, "write").mockImplementation(((s: any) => (lines.push(String(s)), true)) as any)
  reportFailure("engine_error", { check: "check" }, new Error("boom\n::error::forged ##[group]x"))
  await using tmp = await tmpdir()
  const root = await fs.realpath(tmp.path)
  const git = (...a: string[]) =>
    execFileSync("git", ["-c", "commit.gpgsign=false", ...a], {
      cwd: root,
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
    })
  // A directory name with a line break: `dbt_project.yml` under it is manifest-affecting.
  const name = "x\n::warning title=ok::forged ##[group]/dbt_project.yml"
  const w = async (p: string, b: string) => {
    await fs.mkdir(path.dirname(path.join(root, p)), { recursive: true })
    await fs.writeFile(path.join(root, p), b)
  }
  await w("dbt_project.yml", "name: shop\nversion: '1'\nprofile: shop\n")
  await w(name, "name: x\n")
  await w(".gitignore", "target/\n")
  git("init", "-q", "-b", "main")
  git("add", "-A")
  git("commit", "-q", "-m", "b")
  git("checkout", "-q", "-b", "pr")
  await w("target/manifest.json", JSON.stringify({ metadata: { project_name: "shop", adapter_type: "postgres" }, nodes: {}, sources: {} }))
  const past = new Date(Date.now() - 3_600_000)
  await fs.utimes(path.join(root, "target/manifest.json"), past, past)
  await w(name, "name: y\n")
  git("add", "-A")
  git("commit", "-q", "-m", "pr")
  const saved = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("ALTIMATE_REVIEW_") || k.startsWith("GITHUB_")))
  for (const k of Object.keys(saved)) delete process.env[k]
  try {
    await reviewPullRequest({ cwd: root, base: "main", noAi: true } as any)
  } finally {
    Object.assign(process.env, saved)
  }
  const log = lines.join("")
  expect(log).toContain("appears stale")
  expect(forged(log)).toEqual([])
}, 60_000)
