import { describe, test, expect } from "bun:test"
import { buildEnvelope, type VerdictEnvelope } from "../../src/altimate/review/verdict"
import { markerProject, renderSummary, REVIEW_MARKER, summaryMarker } from "../../src/altimate/review/format"
import { OLDER_SUMMARY_NOTE, postGitHubReview } from "../../src/altimate/review/post-github"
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
  const reviews: unknown[] = []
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
        createReview: async (p: unknown) => (reviews.push(p), { data: { id: 9 } }),
      },
    },
  }
  return { octo: octo as any, comments, calls, reviews }
}

function envFor(projectRoot: string | undefined, title = "a finding", file = "models/m.sql"): VerdictEnvelope {
  const f = makeFinding({
    severity: "warning",
    category: "test_coverage",
    title,
    body: "Add a unique test.",
    file: `${projectRoot ? projectRoot + "/" : ""}${file}`,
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

/** A clean run: nothing to post under the default `silentWhenClean`. */
function cleanFor(projectRoot: string): VerdictEnvelope {
  return buildEnvelope({ findings: [], tier: "lite", mode: "comment", scope: { projectRoot, notReviewed: [] } })
}

/** A summary an older release posted for a subproject: bare marker, findings that may be stale. */
const LEGACY = `${REVIEW_MARKER}\n\n## Changes requested\n\nold findings`

/** The project a posted comment's leading marker names; read here, not through the code under test. */
const summaryOf = (c: { body: string }) => /^<!-- altimate-code-review(?: project=([^ ]+))? -->/.exec(c.body)?.[1] ?? (c.body.startsWith(REVIEW_MARKER) ? "" : undefined)

/** File names that carry a summary marker: a PR controls its file paths, and the summary shows them. */
const BARE_IN_PATH = "models/<!-- altimate-code-review -->.sql"
const B_IN_PATH = "models/<!-- altimate-code-review project=b -->.sql"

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
    expect(markerProject(`${marker}\nbody`)).toBe(evil)
  })

  test("only the exact marker summaryMarker writes is read: no `project=.` or other spelling of a root", () => {
    for (const v of [".", "./a", "a/", "a//b", "a/./b", "%2E", "%61"])
      expect([v, markerProject(`<!-- altimate-code-review project=${v} -->\nx`)]).toEqual([v, undefined])
    expect(markerProject(`${summaryMarker("a/b")}\nx`)).toBe("a/b")
  })

  test("markers are parsed defensively", () => {
    expect(markerProject(undefined)).toBeUndefined()
    expect(markerProject("no marker here")).toBeUndefined()
    expect(markerProject(`${REVIEW_MARKER}\nold`)).toBe("")
    expect(markerProject("<!-- altimate-code-review project=%E0%A4 -->")).toBeUndefined()
    expect(markerProject("<!-- altimate-code-review project=a b -->")).toBeUndefined()
    expect(markerProject("<!-- altimate-code-review:verdict -->")).toBeUndefined()
    expect(markerProject(`quoted:\n${REVIEW_MARKER}`)).toBeUndefined()
  })

  test("only the leading marker counts, not one in a file path the summary shows", () => {
    const body = renderSummary(envFor("a", "t", BARE_IN_PATH))
    expect(body).toContain(`a/${BARE_IN_PATH}`)
    expect(markerProject(body)).toBe("a")
    expect(markerProject(renderSummary(envFor("a", "t", B_IN_PATH)))).toBe("a")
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
    expect(pr.comments.map(summaryOf)).toEqual(["dbt/snowflake", "dbt/databricks"])
  })

  test("a second run for the same project updates its own summary", async () => {
    const pr = fakePr()
    await postGitHubReview(envFor("dbt/snowflake", "first"), target, pr.octo)
    await postGitHubReview(envFor("dbt/databricks"), target, pr.octo)
    const [snowId] = pr.comments.map((c) => c.id)
    pr.calls.length = 0
    await postGitHubReview(envFor("dbt/snowflake", "second"), target, pr.octo)
    expect(pr.comments).toHaveLength(2)
    // The run may write its summary more than once (in full, then with pointers once the inline
    // comments land); every write goes to the snowflake summary, and none creates a comment.
    expect([...new Set(pr.calls)]).toEqual([`update ${snowId}`])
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
    expect(summaryOf(pr.comments[1])).toBe("dbt/snowflake")
  })

  test("a clean subproject run next to an older bare summary posts its own summary once, then stays silent", async () => {
    const pr = fakePr([{ id: 5, body: LEGACY, user: { login: BOT } }])
    const first = await postGitHubReview(cleanFor("dbt/snowflake"), target, pr.octo)
    expect(first.silent).toBe(true)
    expect(first.summaryCreated).toBe(true)
    expect(pr.calls).toEqual(["create 100"])
    expect(pr.reviews).toEqual([])
    expect(pr.comments[0].body).toBe(LEGACY)
    expect(summaryOf(pr.comments[1])).toBe("dbt/snowflake")
    expect(pr.comments[1].body).toContain(OLDER_SUMMARY_NOTE)
    // Once the project has its own summary, a clean run keeps it current and adds nothing.
    pr.calls.length = 0
    const second = await postGitHubReview(cleanFor("dbt/snowflake"), target, pr.octo)
    expect(second.silent).toBe(true)
    expect(second.summaryCreated).toBeUndefined()
    expect([...new Set(pr.calls)]).toEqual(["update 100"])
    expect(pr.reviews).toEqual([])
    expect(pr.comments).toHaveLength(2)
    expect(pr.comments[0].body).toBe(LEGACY)
    // The note was for the first post only: the project's own summary now exists.
    expect(pr.comments[1].body).not.toContain(OLDER_SUMMARY_NOTE)
  })

  test("a clean root run adopts the older bare summary without the note; with none, a clean subproject run stays silent", async () => {
    const root = fakePr([{ id: 5, body: LEGACY, user: { login: BOT } }])
    await postGitHubReview(cleanFor(""), target, root.octo)
    expect(root.calls).toEqual(["update 5"])
    expect(root.comments[0].body).not.toContain("old findings")
    expect(root.comments[0].body).not.toContain(OLDER_SUMMARY_NOTE)
    const none = fakePr()
    expect((await postGitHubReview(cleanFor("dbt/snowflake"), target, none.octo)).silent).toBe(true)
    expect(none.calls).toEqual([])
    // Another account's bare summary is not this tool's older summary.
    const other = fakePr([{ id: 5, body: LEGACY, user: { login: "mallory" } }])
    await postGitHubReview(cleanFor("dbt/snowflake"), target, other.octo)
    expect(other.calls).toEqual([])
  })

  test("a subproject run with findings next to an older bare summary does not add the note", async () => {
    const pr = fakePr([{ id: 5, body: LEGACY, user: { login: BOT } }])
    await postGitHubReview(envFor("dbt/snowflake"), target, pr.octo)
    expect(pr.comments[1].body).not.toContain(OLDER_SUMMARY_NOTE)
  })

  test("another account's summary for the same project is not adopted", async () => {
    const pr = fakePr([{ id: 5, body: `${summaryMarker("dbt/snowflake")}\nplanted`, user: { login: "mallory" } }])
    await postGitHubReview(envFor("dbt/snowflake"), target, pr.octo)
    expect(pr.comments).toHaveLength(2)
    expect(pr.comments[0].body).toContain("planted")
  })

  test("a marker in a file path does not let another project's run adopt the summary", async () => {
    const root = fakePr()
    await postGitHubReview(envFor("a", "t", BARE_IN_PATH), target, root.octo)
    await postGitHubReview(envFor(""), target, root.octo)
    expect(root.comments.map(summaryOf)).toEqual(["a", ""])
    expect(root.comments[0].body).toContain(BARE_IN_PATH)
    const b = fakePr()
    await postGitHubReview(envFor("a", "t", B_IN_PATH), target, b.octo)
    await postGitHubReview(envFor("b"), target, b.octo)
    expect(b.comments.map(summaryOf)).toEqual(["a", "b"])
    expect(b.comments[0].body).toContain(B_IN_PATH)
  })
})
