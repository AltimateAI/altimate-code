import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { writeFileSync, mkdirSync } from "node:fs"
import { execFileSync } from "node:child_process"
import path from "node:path"
import { createDispatcherRunner } from "../../src/altimate/review/runner"
import { Dispatcher } from "../../src/altimate/native"
import { buildEnvelope, errorReason, signEnvelope } from "../../src/altimate/review/verdict"
import { renderSummary } from "../../src/altimate/review/format"
import { postGitHubReview, type GitHubClient } from "../../src/altimate/review/post-github"
import { reviewPullRequest } from "../../src/altimate/review/run"
import { tmpdir } from "../fixture/fixture"

/**
 * What lets a run clear an earlier blocking review, and what a public engine
 * error reason may say: an error never quotes credentials, a working-tree run
 * claims no commit, only GitHub's own test merge counts as the PR head, and an
 * unmarked (pre-marker) review is never cleared automatically.
 */

let spy: ReturnType<typeof spyOn> | undefined
afterEach(() => {
  spy?.mockRestore()
  spy = undefined
})

const BLOCK = "🛑 Changes requested — 1 critical (full tier)"
const MARKED_BLOCK = `${BLOCK}\n\n<!-- altimate-code-review:verdict -->`
const target = { token: "t", owner: "o", repo: "r", prNumber: 7 }

function fakeClient(state: { reviews: any[]; head?: string; mergeSha?: string | null; base?: string }) {
  const calls: Record<string, any[]> = { createReview: [], dismissReview: [] }
  const client: any = {
    async paginate(fn: any) {
      return fn === client.rest.pulls.listReviews ? state.reviews : []
    },
    rest: {
      issues: {
        listComments() {},
        async createComment() {
          return { data: { id: 1 } }
        },
        async updateComment() {
          return { data: { id: 1 } }
        },
      },
      pulls: {
        listReviewComments() {},
        listReviews() {},
        listFiles() {},
        async get() {
          return {
            data: { head: { sha: state.head ?? "abc" }, base: { sha: state.base ?? "base0" }, merge_commit_sha: state.mergeSha ?? null },
          }
        },
        async createReview(a: any) {
          calls.createReview.push(a)
          return { data: { id: 99 } }
        },
        async dismissReview(a: any) {
          calls.dismissReview.push(a)
          return { data: {} }
        },
      },
    },
  }
  return { client: client as GitHubClient, calls }
}

const blocking = (id: number, body = MARKED_BLOCK) => ({ id, body, state: "CHANGES_REQUESTED", user: { type: "Bot" } })
// The standard Action run's base comes from the PR event unless the scope says otherwise.
const clean = (scope: Record<string, unknown>) =>
  buildEnvelope({ findings: [], tier: "lite", mode: "gate", scope: { baseSource: "github_event", ...scope } })

describe("engine error reasons carry no credentials", () => {
  test("a failed data.diff quoting a connection string is masked in the envelope and the comment", async () => {
    await using tmp = await tmpdir()
    const manifestPath = path.join(tmp.path, "manifest.json")
    writeFileSync(manifestPath, JSON.stringify({ metadata: { adapter_type: "duckdb" }, nodes: {}, sources: {} }))
    const msg =
      "SQL execution failed: dsn=postgresql://fake-user:fake-pass@db.example:5432/x password=fake-pass Authorization: Bearer fake-token"
    spy = spyOn(Dispatcher, "call").mockImplementation((async (method: string) =>
      method === "data.diff" ? { success: false, error: msg } : { success: true, data: {} }) as any)
    const runner = createDispatcherRunner({ manifestPath })
    await runner.dataDiff!("select 1 as id", "select 2 as id", ["id"])
    const env = signEnvelope(
      buildEnvelope({ findings: [], tier: "full", mode: "gate", engineErrors: runner.failures!() }),
    )
    const serialized = JSON.stringify(env)
    const summary = renderSummary(env)
    for (const secret of ["fake-pass", "fake-token", "fake-user"]) {
      expect(serialized).not.toContain(secret)
      expect(summary).not.toContain(secret)
    }
    // The reason is fixed: the method and an error class, never the driver's text.
    expect(env.engineErrors?.[0]?.method).toBe("dataDiff")
    expect(env.engineErrors?.[0]?.reason).toBe("data.diff failed (connection error)")
  })

  test("errorReason masks URL userinfo of any scheme before truncating", () => {
    const r = errorReason(new Error("connect snowflake://fake-user:fake-pass@acct/db failed"))
    expect(r).not.toContain("fake-pass")
    expect(r).toContain("snowflake://[REDACTED]@acct/db")
    // A cut that lands inside the secret must not leave a recognisable prefix of it.
    const long = "word ".repeat(30) + "password=not-a-real-secret-" + "y".repeat(100)
    const cut = errorReason(long, 175)
    expect(cut.length).toBeLessThanOrEqual(175)
    expect(cut).not.toContain("not-a-real")
    expect(cut).toContain("password=[REDACTED]")
  })

  test("errorReason masks a URL password that holds `@` or `/`, and an ODBC value with an escaped `}`", () => {
    // Placeholder values: a driver prints the password as given, not percent-encoded.
    for (const password of ["fake@pass", "fake/pass", "fa@ke/pa@ss"]) {
      const r = errorReason(new Error(`connect postgresql://fake-user:${password}@host/db failed`))
      expect({ password, r }).toEqual({ password, r: "connect postgresql://[REDACTED]@host/db failed" })
    }
    // In an ODBC braced value `}}` is a literal `}`: the value ends at the single one.
    expect(errorReason("odbc: PWD={fake}}tail};Server=db")).toBe("odbc: PWD=[REDACTED];Server=db")
    expect(errorReason("odbc: PWD={fake};Server=db")).toBe("odbc: PWD=[REDACTED];Server=db")
  })
})

describe("a working-tree review claims no commit", () => {
  async function repo() {
    const tmp = await tmpdir({ git: true })
    const dir = tmp.path
    const g = (...a: string[]) => execFileSync("git", a, { cwd: dir }).toString().trim()
    const base = g("rev-parse", "--abbrev-ref", "HEAD")
    writeFileSync(path.join(dir, "dbt_project.yml"), "name: demo\nversion: '1'\nprofile: demo\n")
    mkdirSync(path.join(dir, "models"))
    writeFileSync(path.join(dir, "models/m.sql"), "select 1 as id\n")
    g("add", "-A")
    g("commit", "-qm", "base")
    g("checkout", "-q", "-b", "pr")
    writeFileSync(path.join(dir, "models/m.sql"), "select 2 as id\n")
    g("add", "-A")
    g("commit", "-qm", "pr")
    return { tmp, dir, base, head: g("rev-parse", "HEAD") }
  }

  test("an uncommitted edit leaves headSha unset, so a posting run dismisses nothing", async () => {
    const r = await repo()
    await using _ = r.tmp
    writeFileSync(path.join(r.dir, "models/m.sql"), "select 3 as id -- uncommitted\n")
    spy = spyOn(Dispatcher, "call").mockImplementation((async () => ({ success: true, data: {} })) as any)
    const env = await reviewPullRequest({ cwd: r.dir, base: r.base, noAi: true })
    expect(env.scope?.headSha).toBeUndefined()
    expect(env.scope?.headParents).toBeUndefined()
    const { client, calls } = fakeClient({ reviews: [blocking(61)], head: r.head })
    await postGitHubReview(clean({ ...env.scope }), target, client)
    expect(calls.dismissReview).toHaveLength(0)
  }, 60000)

  test("a clean tree records HEAD as before, and --head records its commit even with local edits", async () => {
    const r = await repo()
    await using _ = r.tmp
    spy = spyOn(Dispatcher, "call").mockImplementation((async () => ({ success: true, data: {} })) as any)
    const env = await reviewPullRequest({ cwd: r.dir, base: r.base, noAi: true })
    expect(env.scope?.headSha).toBe(r.head)
    // `--base` names the PR's target: its merge-base is the target's tip.
    const { client, calls } = fakeClient({ reviews: [blocking(62)], head: r.head, base: env.scope?.baseSha })
    await postGitHubReview(clean({ ...env.scope }), target, client)
    expect(calls.dismissReview.map((c) => c.review_id)).toEqual([62])

    writeFileSync(path.join(r.dir, "models/m.sql"), "select 3 as id -- uncommitted\n")
    const pinned = await reviewPullRequest({ cwd: r.dir, base: r.base, head: "pr", noAi: true })
    expect(pinned.scope?.headSha).toBe(r.head)
  }, 60000)

  test("only edits inside the dbt project count: a root README edit still records the commit", async () => {
    await using tmp = await tmpdir({ git: true })
    const dir = tmp.path
    const g = (...a: string[]) => execFileSync("git", a, { cwd: dir }).toString().trim()
    const base = g("rev-parse", "--abbrev-ref", "HEAD")
    mkdirSync(path.join(dir, "dbt/models"), { recursive: true })
    writeFileSync(path.join(dir, "dbt/dbt_project.yml"), "name: demo\nversion: '1'\nprofile: demo\n")
    writeFileSync(path.join(dir, "dbt/models/m.sql"), "select 1 as id\n")
    writeFileSync(path.join(dir, "README.md"), "demo\n")
    g("add", "-A")
    g("commit", "-qm", "base")
    g("checkout", "-q", "-b", "pr")
    writeFileSync(path.join(dir, "dbt/models/m.sql"), "select 2 as id\n")
    g("add", "-A")
    g("commit", "-qm", "pr")
    const head = g("rev-parse", "HEAD")
    spy = spyOn(Dispatcher, "call").mockImplementation((async () => ({ success: true, data: {} })) as any)
    const review = () => reviewPullRequest({ cwd: path.join(dir, "dbt"), base, noAi: true })

    writeFileSync(path.join(dir, "README.md"), "demo, edited outside the project\n")
    expect((await review()).scope?.headSha).toBe(head)
    writeFileSync(path.join(dir, "dbt/models/m.sql"), "select 3 as id -- uncommitted\n")
    expect((await review()).scope?.headSha).toBeUndefined()
  }, 60000)
})

describe("only GitHub's test merge counts as the PR head", () => {
  test("a local merge with the PR head as second parent keeps the block", async () => {
    const env = clean({ headSha: "localmerge", headParents: ["otherbase", "abc"] })
    const { client, calls } = fakeClient({ reviews: [blocking(71)], mergeSha: "ghtestmerge" })
    await postGitHubReview(env, target, client)
    expect(calls.dismissReview).toHaveLength(0)
  })

  test("GitHub's merge_commit_sha clears it", async () => {
    const env = clean({ headSha: "ghtestmerge", headParents: ["otherbase", "abc"] })
    const { client, calls } = fakeClient({ reviews: [blocking(72)], mergeSha: "ghtestmerge" })
    await postGitHubReview(env, target, client)
    expect(calls.dismissReview.map((c) => c.review_id)).toEqual([72])
  })

  test("without merge_commit_sha only the PR head itself clears it", async () => {
    const merge = fakeClient({ reviews: [blocking(73)], mergeSha: null })
    await postGitHubReview(clean({ headSha: "m", headParents: ["otherbase", "abc"] }), target, merge.client)
    expect(merge.calls.dismissReview).toHaveLength(0)

    const head = fakeClient({ reviews: [blocking(74)], mergeSha: null })
    await postGitHubReview(clean({ headSha: "abc" }), target, head.client)
    expect(head.calls.dismissReview.map((c) => c.review_id)).toEqual([74])
  })
})

describe("an unmarked blocking review is never cleared automatically", () => {
  test("a subdirectory project's clean run keeps it", async () => {
    const { client, calls } = fakeClient({ reviews: [blocking(81, BLOCK)] })
    await postGitHubReview(clean({ projectRoot: "projects/b", headSha: "abc" }), target, client)
    expect(calls.dismissReview).toHaveLength(0)
  })

  test("a repository-root run keeps it too (its project is unknown)", async () => {
    const { client, calls } = fakeClient({ reviews: [blocking(82, BLOCK)] })
    await postGitHubReview(clean({ headSha: "abc" }), target, client)
    expect(calls.dismissReview).toHaveLength(0)
  })

  test("a review marked for another project is still not the root run's", async () => {
    const marked = blocking(83, `${BLOCK}\n\n<!-- altimate-code-review:verdict project=projects/a -->`)
    const { client, calls } = fakeClient({ reviews: [marked] })
    await postGitHubReview(clean({ headSha: "abc" }), target, client)
    expect(calls.dismissReview).toHaveLength(0)
  })
})
