import { describe, test, expect, afterAll, afterEach, spyOn } from "bun:test"
import { promises as fs } from "node:fs"
import path from "node:path"
import { tmpdir } from "node:os"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { makeFinding } from "../../src/altimate/review/finding"
import { buildEnvelope } from "../../src/altimate/review/verdict"
import { renderSummary, REVIEW_MARKER } from "../../src/altimate/review/format"
import { postGitHubReview } from "../../src/altimate/review/post-github"
import { reviewPullRequest } from "../../src/altimate/review/run"
import { resolveHeadRef, showAtRef } from "../../src/altimate/review/git"
import { clientMessage } from "../../src/altimate/server/error-response"
import { classifyAndCheck } from "../../src/altimate/tools/sql-classify"

/**
 * v0.12.13 release: the fixes made during the release review (the review's git
 * locale, the merge-base policy notice, the app-token summary hint, the
 * lint-only empty result) and adversarial inputs for the shipped changes.
 */

const exec = promisify(execFile)

/** A temporary folder, removed when the file's tests finish. */
const made: string[] = []
async function tmp(prefix: string) {
  const dir = await fs.mkdtemp(path.join(tmpdir(), prefix))
  made.push(dir)
  return dir
}
afterAll(() => Promise.all(made.map((d) => fs.rm(d, { recursive: true, force: true }))))
const g = (cwd: string, ...args: string[]) => exec("git", args, { cwd }).then((r) => r.stdout.trim())

/** Everything written to stderr while `fn` runs. */
async function stderrOf(fn: () => Promise<unknown>): Promise<string> {
  const out: string[] = []
  const spy = spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
    out.push(String(chunk))
    return true
  }) as typeof process.stderr.write)
  try {
    await fn()
  } finally {
    spy.mockRestore()
  }
  return out.join("")
}

describe("review: git runs in the C locale", () => {
  const saved = { LANG: process.env.LANG, LANGUAGE: process.env.LANGUAGE, LC_ALL: process.env.LC_ALL, PATH: process.env.PATH }
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  async function oneCommit() {
    const root = await fs.realpath(await tmp("rel-locale-"))
    await g(root, "init", "-q", "-b", "main")
    await g(root, "config", "user.email", "t@test")
    await g(root, "config", "user.name", "t")
    await g(root, "config", "commit.gpgsign", "false")
    await fs.writeFile(path.join(root, "a.txt"), "a\n")
    await g(root, "add", "-A")
    await g(root, "commit", "-qm", "c")
    return root
  }

  test("an absent path is absent under a translated locale", async () => {
    const root = await oneCommit()
    for (const [lang, language] of [
      ["de_DE.UTF-8", "de"],
      ["fr_FR.UTF-8", "fr"],
      ["ja_JP.UTF-8", "ja"],
    ]) {
      process.env.LANG = lang
      process.env.LANGUAGE = language
      process.env.LC_ALL = lang
      expect(await showAtRef(root, "HEAD", ".altimate/review.yml")).toBeUndefined()
      expect(await showAtRef(root, "HEAD", "a.txt")).toBe("a\n")
    }
  }, 30_000)

  // The runner may not have a translated locale installed, in which case git prints English
  // whatever the env says. A `git` on PATH that records `LC_ALL` checks what git is given.
  test.skipIf(process.platform === "win32")("every git call, the fetch included, gets LC_ALL=C", async () => {
    const realGit = Bun.which("git")!
    const origin = await oneCommit()
    await g(origin, "branch", "other")
    const otherSha = await g(origin, "rev-parse", "other")
    const clone = await fs.realpath(await tmp("rel-locale-clone-"))
    await g(clone, "clone", "-q", "--single-branch", "-b", "main", origin, ".")
    const bin = await tmp("rel-locale-bin-")
    const log = path.join(bin, "calls.log")
    await fs.writeFile(
      path.join(bin, "git"),
      `#!/bin/sh\nprintf '%s %s\\n' "\${LC_ALL-unset}" "$1" >> '${log}'\nexec '${realGit}' "$@"\n`,
      { mode: 0o755 },
    )
    process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`
    process.env.LC_ALL = "de_DE.UTF-8"
    process.env.LANGUAGE = "de"
    expect(await showAtRef(clone, "HEAD", ".altimate/review.yml")).toBeUndefined()
    // `other` exists only on origin, so this fetches.
    expect(await resolveHeadRef("other", clone)).toBe(otherSha)
    const calls = (await fs.readFile(log, "utf8")).trim().split("\n")
    expect(calls.some((c) => c.endsWith(" show"))).toBe(true)
    expect(calls.some((c) => c.endsWith(" fetch"))).toBe(true)
    expect(calls.filter((c) => !c.startsWith("C "))).toEqual([])
  }, 30_000)

  test("a bad ref still fails closed, whatever the locale", async () => {
    const root = await oneCommit()
    process.env.LANGUAGE = "de"
    await expect(showAtRef(root, "no-such-ref", ".altimate/review.yml")).rejects.toThrow()
    await expect(showAtRef(root, "HEAD~5", "a.txt")).rejects.toThrow()
  }, 30_000)

  test("a path that tries to leave the repository is never read", async () => {
    const root = await oneCommit()
    for (const rel of ["../../etc/passwd", "/etc/passwd", "a.txt\0x"]) {
      const got = await showAtRef(root, "HEAD", rel).catch(() => "threw")
      expect(got === undefined || got === "threw").toBe(true)
    }
  }, 30_000)
})

describe("review: a PR branched before the target gained its policy", () => {
  const saved = { ...process.env }
  afterEach(() => {
    for (const k of ["GITHUB_EVENT_PATH", "GITHUB_BASE_REF", "CI_MERGE_REQUEST_TARGET_BRANCH_NAME"]) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  })

  /** main → feature; then main gains `policyFile` (unless undefined) after feature branched. */
  async function repo(policyFile: string | undefined, prAdds?: string) {
    const root = await fs.realpath(await tmp("rel-policy-"))
    await g(root, "init", "-q", "-b", "main")
    await g(root, "config", "user.email", "t@test")
    await g(root, "config", "user.name", "t")
    await g(root, "config", "commit.gpgsign", "false")
    await fs.mkdir(path.join(root, "models"), { recursive: true })
    await fs.writeFile(path.join(root, "dbt_project.yml"), "name: p\n")
    await fs.writeFile(path.join(root, "models", "a.sql"), "select 1 as id\n")
    await g(root, "add", "-A")
    await g(root, "commit", "-qm", "base")
    await g(root, "checkout", "-q", "-b", "feature")
    await fs.writeFile(path.join(root, "models", "a.sql"), "select 2 as id\n")
    if (prAdds) {
      await fs.mkdir(path.join(root, ".altimate"), { recursive: true })
      await fs.writeFile(path.join(root, prAdds), "mode: gate\n")
    }
    await g(root, "add", "-A")
    await g(root, "commit", "-qm", "pr")
    if (policyFile) {
      await g(root, "checkout", "-q", "main")
      await fs.mkdir(path.join(root, ".altimate"), { recursive: true })
      await fs.writeFile(path.join(root, policyFile), "mode: gate\n")
      await g(root, "add", "-A")
      await g(root, "commit", "-qm", "policy")
      await g(root, "checkout", "-q", "feature")
    }
    delete process.env.GITHUB_EVENT_PATH
    delete process.env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME
    process.env.GITHUB_BASE_REF = "main"
    return root
  }

  for (const file of [".altimate/review.yml", ".altimate/review.yaml", ".altimate/review.json"]) {
    test(`names the target's ${path.basename(file)} the merge-base lacks`, async () => {
      const root = await repo(file)
      let env: Awaited<ReturnType<typeof reviewPullRequest>> | undefined
      const err = await stderrOf(async () => {
        env = await reviewPullRequest({ cwd: root, head: "HEAD", noAi: true })
      })
      // Still the merge-base policy: the PR is not judged by a policy it never branched from.
      expect(env?.policy?.source).toBe("default")
      expect(env?.mode).toBe("comment")
      expect(err).toContain(`has a ${file} that the merge-base`)
      expect(err).toContain("Rebase onto")
    }, 60_000)
  }

  test("a repo with no policy anywhere says nothing about it", async () => {
    const root = await repo(undefined)
    const err = await stderrOf(() => reviewPullRequest({ cwd: root, head: "HEAD", noAi: true }))
    expect(err).not.toContain("the default policy was applied")
  }, 60_000)

  test("a PR that adds the policy itself is not told to rebase", async () => {
    const root = await repo(undefined, ".altimate/review.yml")
    const err = await stderrOf(() => reviewPullRequest({ cwd: root, head: "HEAD", noAi: true }))
    expect(err).not.toContain("Rebase onto")
    expect(err).toContain("this PR changes .altimate/review")
    expect(err).toContain("the merge-base has no policy, so the default policy was applied")
    expect(err).not.toContain("the base branch's policy was applied")
  }, 60_000)
})

describe("review: the summary comment under an app token", () => {
  const target = { token: "t", owner: "o", repo: "r", prNumber: 7 }
  const env = buildEnvelope({ findings: [], tier: "lite", mode: "comment" })

  /** `/user` refuses (an app installation token); comments are posted as `poster`. */
  function octo(poster: string, comments: Array<{ id: number; body: string; user?: { login: string } }>) {
    const calls: string[] = []
    const o = {
      paginate: async (fn: (p: unknown) => Promise<unknown[]>, p: Record<string, unknown>) => fn(p),
      rest: {
        issues: {
          listComments: async () => comments,
          createComment: async () => {
            calls.push("create")
            return { data: { id: 99, user: { login: poster } } }
          },
          updateComment: async (p: { comment_id: number }) => {
            calls.push(`update ${p.comment_id}`)
            return { data: { id: p.comment_id, user: { login: poster } } }
          },
        },
        users: {
          getAuthenticated: async () => {
            throw Object.assign(new Error("Resource not accessible by integration"), { status: 403 })
          },
        },
        pulls: {
          listReviewComments: async () => [],
          listReviews: async () => [],
          listFiles: async () => [],
          get: async () => ({ data: { head: { sha: "abc" } } }),
          createReview: async () => ({ data: { id: 9 } }),
        },
      },
    }
    return { octo: o as any, calls }
  }

  test("an earlier summary by the app is named, with the override to set", async () => {
    const { octo: o, calls } = octo("myapp[bot]", [{ id: 5, body: `${REVIEW_MARKER}\nold`, user: { login: "myapp[bot]" } }])
    const err = await stderrOf(() => postGitHubReview(env, { ...target, actions: true }, o))
    // Not adopted: the account was guessed as github-actions[bot].
    expect(calls).toEqual(["create"])
    expect(err).toContain("ALTIMATE_REVIEW_BOT_LOGIN=myapp[bot]")
  })

  test("with the override set, the earlier summary is updated in place and nothing is said", async () => {
    const { octo: o, calls } = octo("myapp[bot]", [{ id: 5, body: `${REVIEW_MARKER}\nold`, user: { login: "myapp[bot]" } }])
    const err = await stderrOf(() => postGitHubReview(env, { ...target, actions: true, botLogin: "myapp[bot]" }, o))
    expect(calls).toEqual(["update 5"])
    expect(err).not.toContain("ALTIMATE_REVIEW_BOT_LOGIN")
  })

  test("an override that names another account is named, with the value to set", async () => {
    const { octo: o, calls } = octo("myapp[bot]", [{ id: 5, body: `${REVIEW_MARKER}\nold`, user: { login: "myapp[bot]" } }])
    const err = await stderrOf(() => postGitHubReview(env, { ...target, actions: true, botLogin: "MyApp[bot]" }, o))
    expect(calls).toEqual(["create"])
    expect(err).toContain("ALTIMATE_REVIEW_BOT_LOGIN is MyApp[bot], not myapp[bot]")
    expect(err).toContain("ALTIMATE_REVIEW_BOT_LOGIN=myapp[bot]")
  })

  test("a marker planted by another account is neither adopted nor named", async () => {
    const { octo: o, calls } = octo("myapp[bot]", [{ id: 5, body: `${REVIEW_MARKER}\nplanted`, user: { login: "mallory" } }])
    const err = await stderrOf(() => postGitHubReview(env, { ...target, actions: true }, o))
    expect(calls).toEqual(["create"])
    expect(err).not.toContain("ALTIMATE_REVIEW_BOT_LOGIN")
  })

  test("a first run with no earlier summary says nothing", async () => {
    const { octo: o } = octo("myapp[bot]", [])
    const err = await stderrOf(() => postGitHubReview(env, { ...target, actions: true }, o))
    expect(err).not.toContain("ALTIMATE_REVIEW_BOT_LOGIN")
  })

  test("a login with shell or markdown characters is printed as data, not run", async () => {
    const odd = "x`$(touch /tmp/pwn)`[bot]"
    const { octo: o } = octo(odd, [{ id: 5, body: REVIEW_MARKER, user: { login: odd } }])
    const err = await stderrOf(() => postGitHubReview(env, { ...target, actions: true }, o))
    expect(err).toContain(`ALTIMATE_REVIEW_BOT_LOGIN=${odd}`)
  })
})

describe("review: an empty lint-only run is not an all-clear", () => {
  const finding = () =>
    makeFinding({
      severity: "suggestion",
      category: "test_coverage",
      title: "m: t",
      body: "b",
      file: "models/m.sql",
      model: "m",
      confidence: "high",
      evidence: { tool: "test-coverage", result: {} },
    })

  test("lint-only with no findings", () => {
    const env = buildEnvelope({ findings: [], tier: "lite", mode: "comment" })
    env.summary.degraded = true
    const md = renderSummary(env)
    expect(md).toContain("Lint-only run")
    expect(md).toContain("No lint findings in the changed dbt models.")
    expect(md).not.toContain("🎉")
  })

  test("a full run with no findings keeps the all-clear", () => {
    const env = buildEnvelope({ findings: [], tier: "lite", mode: "comment" })
    env.summary.degraded = false
    expect(renderSummary(env)).toContain("No issues found in the changed dbt models. 🎉")
  })

  test("lint-only with findings lists them and says neither line", () => {
    const env = buildEnvelope({ findings: [finding()], tier: "lite", mode: "comment" })
    env.summary.degraded = true
    const md = renderSummary(env)
    expect(md).not.toContain("No lint findings")
    expect(md).not.toContain("No issues found")
  })
})

describe("server errors: the client message (#1848)", () => {
  test("a message made only of stack frames falls back to the fixed text", () => {
    const err = new Error("x")
    err.message = "    at a (/srv/app.js:1:1)\n    at b (/srv/app.js:2:2)"
    expect(clientMessage(err)).not.toContain("/srv/app.js")
  })

  test("non-Error throws do not crash it", () => {
    for (const v of [undefined, null, 0, "", {}, [], Symbol("s"), () => 1]) {
      expect(typeof clientMessage(v)).toBe("string")
      expect(clientMessage(v).length).toBeGreaterThan(0)
    }
  })

  test("a huge message is returned without throwing", () => {
    const big = new Error("e".repeat(1_000_000))
    expect(() => clientMessage(big)).not.toThrow()
  })
})

describe("read-only guard: EXPLAIN options (#1778)", () => {
  const reads = (sql: string, dialect: string) => classifyAndCheck(sql, dialect).queryType === "read"

  test("an EXPLAIN option list never hides a write or a hard-denied statement", () => {
    for (const [sql, dialect] of [
      ["EXPLAIN (ANALYZE) DELETE FROM t", "postgres"],
      ["EXPLAIN (ANALYZE, BUFFERS) DROP TABLE t", "postgres"],
      ["EXPLAIN (FORMAT JSON) SELECT 1; DROP SCHEMA s", "postgres"],
      ["EXPLAIN USING JSON TRUNCATE TABLE t", "snowflake"],
      ["EXPLAIN FORMATTED INSERT INTO t SELECT 1", "databricks"],
      ["EXPLAIN (ANALYZE) /* SELECT */ UPDATE t SET a = 1", "postgres"],
    ] as const) {
      expect(reads(sql, dialect)).toBe(false)
    }
  })

  test("a DROP DATABASE behind EXPLAIN options is still blocked", () => {
    expect(classifyAndCheck("EXPLAIN (ANALYZE) DROP DATABASE prod", "postgres").blocked).toBe(true)
  })

  test("unbalanced or empty option lists are not reads", () => {
    for (const sql of ["EXPLAIN ( SELECT 1", "EXPLAIN () ", "EXPLAIN (ANALYZE", "EXPLAIN ((((((((((SELECT 1"]) {
      expect(reads(sql, "postgres")).toBe(false)
    }
  })
})
