import { describe, test, expect } from "bun:test"
import { buildEnvelope, type VerdictEnvelope } from "../../src/altimate/review/verdict"
import { markerProjects, renderSummary, REVIEW_MARKER, summaryMarker } from "../../src/altimate/review/format"
import { postGitHubReview } from "../../src/altimate/review/post-github"
import { makeFinding } from "../../src/altimate/review/finding"

// One summary per dbt project on a pull request: each project's review keeps its own summary,
// and the repository-root project keeps the bare marker earlier versions wrote.

const BOT = "github-actions[bot]"
const target = { token: "t", owner: "o", repo: "r", prNumber: 7, actions: true }

/** A pull request whose issue comments persist across runs. */
function fakePr(initial: Array<{ id: number; body: string; user: { login: string } }> = []) {
  const comments = initial.map((c) => ({ ...c }))
  let nextId = 100
  const calls: string[] = []
  const octo = {
    paginate: async (fn: (p: unknown) => Promise<unknown[]>, p: Record<string, unknown>) => fn(p),
    rest: {
      issues: {
        listComments: async () => comments.map((c) => ({ ...c })),
        createComment: async (p: { body: string }) => {
          const c = { id: nextId++, body: p.body, user: { login: BOT } }
          comments.push(c)
          calls.push(`create ${c.id}`)
          return { data: { ...c } }
        },
        updateComment: async (p: { comment_id: number; body: string }) => {
          const c = comments.find((x) => x.id === p.comment_id)
          if (!c) throw Object.assign(new Error("Not Found"), { status: 404 })
          c.body = p.body
          calls.push(`update ${c.id}`)
          return { data: { ...c } }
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
  return { octo: octo as any, comments, calls }
}

function envFor(projectRoot: string | undefined, title = "a finding"): VerdictEnvelope {
  const f = makeFinding({
    severity: "warning",
    category: "test_coverage",
    title,
    body: "Add a unique test.",
    file: `${projectRoot ? projectRoot + "/" : ""}models/m.sql`,
    model: "m",
    confidence: "high",
    evidence: { tool: "test-coverage", result: {} },
  })
  return buildEnvelope({
    findings: [f],
    tier: "lite",
    mode: "comment",
    scope: projectRoot === undefined ? undefined : { projectRoot, notReviewed: [] },
  })
}

const summaryOf = (c: { body: string }) => markerProjects(c.body)

describe("summary marker per project", () => {
  test("the repository root writes the bare marker; a subproject writes its own", () => {
    expect(summaryMarker("")).toBe(REVIEW_MARKER)
    expect(summaryMarker(".")).toBe(REVIEW_MARKER)
    expect(summaryMarker(undefined)).toBe(REVIEW_MARKER)
    expect(summaryMarker("./dbt/snowflake/")).toBe("<!-- altimate-code-review project=dbt/snowflake -->")
    expect(summaryMarker("dbt\\databricks")).toBe("<!-- altimate-code-review project=dbt/databricks -->")
    expect(renderSummary(envFor("")).startsWith(`${REVIEW_MARKER}\n`)).toBe(true)
    expect(renderSummary(envFor("analytics")).startsWith("<!-- altimate-code-review project=analytics -->\n")).toBe(true)
  })

  test("a project string cannot break out of the HTML comment, and round-trips", () => {
    const evil = "a-->b <script>x</script> --!> ünï"
    const marker = summaryMarker(evil)
    const inner = marker.slice("<!--".length, -"-->".length)
    expect(inner).not.toContain("--")
    expect(inner).not.toContain(">")
    expect(inner).not.toContain("<")
    expect(marker.match(/-->/g)).toHaveLength(1)
    expect(markerProjects(`${marker}\nbody`)).toEqual([evil])
  })

  test("markers are parsed defensively", () => {
    expect(markerProjects(undefined)).toEqual([])
    expect(markerProjects("no marker here")).toEqual([])
    expect(markerProjects(`${REVIEW_MARKER}\nold`)).toEqual([""])
    expect(markerProjects("<!-- altimate-code-review project=%E0%A4 -->")).toEqual([])
    expect(markerProjects("<!-- altimate-code-review project=a b -->")).toEqual([])
    expect(markerProjects("<!-- altimate-code-review:verdict -->")).toEqual([])
  })

  test("a multi-project run keeps one combined summary under the bare marker", () => {
    const env = envFor("dbt/snowflake")
    const merged = { ...env, scope: { ...env.scope!, projects: [] } } as VerdictEnvelope
    expect(renderSummary(merged).startsWith(`${REVIEW_MARKER}\n`)).toBe(true)
  })
})

describe("posting one summary per project", () => {
  test("two runs for different projects on one PR leave two summaries", async () => {
    const pr = fakePr()
    await postGitHubReview(envFor("dbt/snowflake"), target, pr.octo)
    await postGitHubReview(envFor("dbt/databricks"), target, pr.octo)
    expect(pr.comments.map(summaryOf)).toEqual([["dbt/snowflake"], ["dbt/databricks"]])
  })

  test("a second run for the same project updates its own summary", async () => {
    const pr = fakePr()
    await postGitHubReview(envFor("dbt/snowflake", "first"), target, pr.octo)
    await postGitHubReview(envFor("dbt/databricks"), target, pr.octo)
    const [snowId] = pr.comments.map((c) => c.id)
    pr.calls.length = 0
    await postGitHubReview(envFor("dbt/snowflake", "second"), target, pr.octo)
    expect(pr.comments).toHaveLength(2)
    expect(pr.calls.every((c) => c === `update ${snowId}`)).toBe(true)
    expect(pr.comments[0].body).toContain("second")
    expect(pr.comments[1].body).not.toContain("second")
  })

  test("the root project adopts an existing bare-marker summary", async () => {
    const pr = fakePr([{ id: 5, body: `${REVIEW_MARKER}\nold`, user: { login: BOT } }])
    await postGitHubReview(envFor(""), target, pr.octo)
    expect(pr.comments).toHaveLength(1)
    expect(pr.comments[0].body.startsWith(`${REVIEW_MARKER}\n`)).toBe(true)
    expect(pr.comments[0].body).not.toContain("old")
  })

  test("a subproject run leaves an old bare-marker summary alone", async () => {
    const pr = fakePr([{ id: 5, body: `${REVIEW_MARKER}\nold`, user: { login: BOT } }])
    await postGitHubReview(envFor("dbt/snowflake"), target, pr.octo)
    expect(pr.comments).toHaveLength(2)
    expect(pr.comments[0].body).toBe(`${REVIEW_MARKER}\nold`)
    expect(summaryOf(pr.comments[1])).toEqual(["dbt/snowflake"])
  })

  test("another account's summary for the same project is not adopted", async () => {
    const pr = fakePr([{ id: 5, body: `${summaryMarker("dbt/snowflake")}\nplanted`, user: { login: "mallory" } }])
    await postGitHubReview(envFor("dbt/snowflake"), target, pr.octo)
    expect(pr.comments).toHaveLength(2)
    expect(pr.comments[0].body).toContain("planted")
  })
})
