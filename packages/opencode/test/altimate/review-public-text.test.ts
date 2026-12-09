import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import * as Orch from "../../src/altimate/review/orchestrate"
import { reviewPullRequest } from "../../src/altimate/review/run"
import { inlineComments, renderSummary } from "../../src/altimate/review/format"
import { detectSchemaYmlPatterns } from "../../src/altimate/review/dbt-patterns"
import { DEFAULT_RUBRIC } from "../../src/altimate/review/rubric"
import { Log } from "../../src/altimate/util/log"
import * as GitModule from "../../src/altimate/review/git"
import { stripControl } from "../../src/altimate/tools/dbt-pr-review"
import { tmpdir } from "../fixture/fixture"

/**
 * What a posted comment and the envelope may carry of the PR's source text: the location of a
 * flagged line and our own wording, never the line itself.
 */

const spies: Array<{ mockRestore(): void }> = []
afterEach(() => {
  while (spies.length) spies.pop()!.mockRestore()
})

/** Secret-shaped values, built at run time. */
const pick = (n: number, alphabet: string, s: number) => Array.from({ length: n }, (_, i) => alphabet[(i * 7 + s) % alphabet.length]).join("")
const KEY_ID = "AK" + "IA" + pick(16, "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567", 3)
const LIVE_KEY = "sk" + "_live_" + pick(24, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789", 5)
const PLAIN = "zq" + pick(14, "abcdefghijkmnpqrstuvwxyz23456789", 2) + "pw"

function git(cwd: string, ...args: string[]) {
  execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd,
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  })
}

describe("flagged source lines are located, never quoted", () => {
  test("a key id, a live key and a plain literal on flagged lines reach no summary, inline comment, envelope or --json", async () => {
    ;(await import("../../src/altimate/native/altimate-core")).registerAll()
    await using tmp = await tmpdir()
    const root = tmp.path
    const write = (p: string, body: string) => {
      mkdirSync(path.dirname(path.join(root, p)), { recursive: true })
      writeFileSync(path.join(root, p), body)
    }
    write("dbt_project.yml", "name: shop\nversion: '1'\nprofile: shop\n")
    write("models/orders.sql", "select o.id\nfrom {{ ref('stg') }} o\n")
    git(root, "init", "-q", "-b", "main")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "base")
    git(root, "checkout", "-q", "-b", "pr")
    write(
      "models/orders.sql",
      `select o.id, current_timestamp() as t, '${KEY_ID}' as aws_id -- password: ${PLAIN}\n` +
        `from {{ ref('stg') }} o\n` +
        `cross join {{ ref('people') }} p -- ${LIVE_KEY}\n` +
        `where o.id not in (select id from {{ ref('stg') }} where k = '${PLAIN}')\n`,
    )
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "pr")
    const realRun = Orch.runReview
    spies.push(
      spyOn(Orch, "runReview").mockImplementation((i: any) => realRun({ ...i, getCompiled: (p: string, s: any) => i.getContent(p, s) })),
      spyOn(process.stderr, "write").mockImplementation((() => true) as any),
    )
    const env = await reviewPullRequest({ cwd: root, base: "main", head: "HEAD", noAi: true })
    // The rules that used to quote these lines still fire, located by line.
    const rules = env.findings.map((f) => f.rule)
    expect(rules).toEqual(expect.arrayContaining(["dbt-patterns:cross-join", "dbt-patterns:not-in-nullable"]))
    expect(env.findings.find((f) => f.rule === "dbt-patterns:cross-join")?.startLine).toBe(3)
    const summary = renderSummary(env)
    const local = renderSummary(env, { maxChars: Infinity, inline: false })
    const inline = inlineComments({ ...env, findings: env.findings.map((f) => ({ ...f, tier: "inline" as const })) })
      .comments.map((c) => c.body)
      .join("\n")
    expect(inline.length).toBeGreaterThan(0)
    expect(summary).toContain("`models/orders.sql:3`")
    for (const text of [summary, local, inline, JSON.stringify(env), JSON.stringify(env, null, 2)])
      for (const value of [KEY_ID, LIVE_KEY, PLAIN]) expect(text).not.toContain(value)
  }, 120_000)
})

describe("the job log", () => {
  test("a YAML parse error is logged by code and position, never by its message (which quotes the line)", () => {
    const marker = "QZ" + pick(12, "ABCDEFGHJKLMNPQRSTUVWXYZ", 4) + "Kq"
    const logged: unknown[] = []
    const logger = { warn: (...a: unknown[]) => logged.push(a), info() {}, error() {}, debug() {} }
    spies.push(spyOn(Log, "create").mockImplementation((() => logger) as any))
    const yml = `version: 2\nmodels:\n  - name: m\n    description: "x" ${marker} "y"\n`
    detectSchemaYmlPatterns({ path: "models/schema.yml", status: "modified", diff: `@@ -1 +1,4 @@\n+${yml}` }, DEFAULT_RUBRIC, {
      newContent: yml,
      oldContent: yml,
    })
    expect(logged).toHaveLength(2)
    expect(JSON.stringify(logged)).not.toContain(marker)
    expect(JSON.stringify(logged)).toContain('"line":4')
  })
})

describe("--head is resolved once", () => {
  test("every later read uses the resolved commit, not the ref (a branch that moves mid-run)", async () => {
    ;(await import("../../src/altimate/native/altimate-core")).registerAll()
    await using tmp = await tmpdir()
    const root = tmp.path
    const write = (p: string, body: string) => {
      mkdirSync(path.dirname(path.join(root, p)), { recursive: true })
      writeFileSync(path.join(root, p), body)
    }
    const rev = () => execFileSync("git", ["rev-parse", "HEAD"], { cwd: root }).toString().trim()
    write("dbt_project.yml", "name: shop\nversion: '1'\nprofile: shop\n")
    write("models/stg.sql", "select 1 as id\n")
    write("models/a.sql", "select 1 as id\n")
    git(root, "init", "-q", "-b", "main")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "base")
    git(root, "checkout", "-q", "-b", "pr")
    write("models/a.sql", "select id from {{ ref('stg') }}\n")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "head")
    const reviewed = rev()
    // The branch moves on after the review resolved it: `stg` is gone at the tip.
    git(root, "rm", "-q", "models/stg.sql")
    git(root, "commit", "-q", "-m", "later")
    const realRun = Orch.runReview
    spies.push(
      spyOn(GitModule, "resolveHeadRef").mockImplementation((async () => reviewed) as any),
      spyOn(Orch, "runReview").mockImplementation((i: any) => realRun({ ...i, getCompiled: (p: string, s: any) => i.getContent(p, s) })),
      spyOn(process.stderr, "write").mockImplementation((() => true) as any),
    )
    const env = await reviewPullRequest({ cwd: root, base: "main", head: "pr", noAi: true })
    // `stg` exists at the reviewed commit: no "points at no model" finding from the branch tip.
    expect(env.findings.filter((f) => f.rule === "dbt-project-rules:ref-target-missing")).toEqual([])
  }, 120_000)
})

describe("the dbt_pr_review agent tool output", () => {
  test("is raw text without control characters (no terminal escape from file or model text)", () => {
    const esc = String.fromCharCode(27)
    const raw = `## Verdict\n- \`a.sql\` ${esc}[31mred${esc}[0m ${esc}]8;;http://x${String.fromCharCode(7)}link\tok${String.fromCharCode(0x9b)}2J <b>kept</b>`
    expect(stripControl(raw)).toBe("## Verdict\n- `a.sql` [31mred[0m ]8;;http://xlink\tok2J <b>kept</b>")
  })
})
