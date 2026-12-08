import { describe, test, expect } from "bun:test"
import { buildEnvelope } from "../../src/altimate/review/verdict"
import { makeFinding, type Finding } from "../../src/altimate/review/finding"
import { inlineComments, postedFindingIds } from "../../src/altimate/review/format"
import { postGitHubReview } from "../../src/altimate/review/post-github"

const BOT = "github-actions[bot]"
const target = { token: "placeholder", owner: "o", repo: "r", prNumber: 7, botLogin: BOT }
const FILE = "models/m.sql"

// A real rewording seen in CI, and a different problem of the same category.
const BEFORE = "passthrough: Passthrough now drops all non-default instances"
const AFTER = "passthrough: Passthrough model now filters to default instances only"
const OTHER = "passthrough: join on customer_id fans out orders"

/** An AI finding keyed the way the AI lane keys it: category, title and line. */
function ai(title: string, line: number, over: Partial<Parameters<typeof makeFinding>[0]> = {}): Finding {
  const category = over.category ?? "sql_correctness"
  return makeFinding({
    severity: "warning",
    category,
    title,
    body: `${title}: the full explanation of this problem.`,
    file: FILE,
    model: "passthrough",
    confidence: "high",
    tier: "inline",
    startLine: line,
    endLine: line,
    evidence: { tool: "ai-review", result: {} },
    ruleKey: `ai:${category}:${title.slice(0, 60)}:${line}`,
    ...over,
  })
}

const env = (findings: Finding[]) => buildEnvelope({ findings, tier: "lite", mode: "comment" })

let nextId = 100
/** The inline comments an earlier run left on the PR, as GitHub lists them (`line`: where GitHub shows it now). */
function onPr(findings: Finding[], line?: (f: Finding) => number | null) {
  return inlineComments(env(findings)).comments.map((c, i) => ({
    id: nextId++,
    path: c.path,
    line: line ? line(findings[i]) : c.line,
    body: c.body,
    user: { login: BOT },
  }))
}

/** A stub GitHub client recording every write; `replyFails` makes every reply call throw. */
function fakeClient(reviewComments: any[], opts: { replyFails?: boolean } = {}) {
  const calls: Array<[string, any]> = []
  const octo = {
    paginate: async (fn: (p: any) => Promise<any[]>, p: any) => fn(p),
    rest: {
      issues: {
        listComments: async () => [],
        createComment: async (p: any) => (calls.push(["createComment", p]), { data: { id: 1, user: { login: BOT } } }),
        updateComment: async (p: any) => (calls.push(["updateComment", p]), { data: { id: p.comment_id, user: { login: BOT } } }),
      },
      users: { getAuthenticated: async () => ({ data: { login: BOT } }) },
      pulls: {
        listReviewComments: async () => reviewComments,
        listReviews: async () => [],
        // No patch: every line of the file may take a comment.
        listFiles: async () => [{ filename: FILE }],
        get: async () => ({ data: { head: { sha: "abc" } } }),
        createReview: async (p: any) => (calls.push(["createReview", p]), { data: { id: 9 } }),
        createReplyForReviewComment: async (p: any) => {
          calls.push(["createReply", p])
          if (opts.replyFails) throw Object.assign(new Error("server error"), { status: 500 })
          return { data: { id: nextId++ } }
        },
      },
    },
  }
  const threads = () =>
    calls.filter((c) => c[0] === "createReview").flatMap((c) => (c[1].comments ?? []) as Array<{ path: string; line: number; body: string }>)
  const replies = () => calls.filter((c) => c[0] === "createReply").map((c) => c[1] as { comment_id: number; body: string })
  const summary = () => calls.filter((x) => x[0] === "createComment" || x[0] === "updateComment").at(-1)![1].body as string
  return { octo: octo as any, calls, threads, replies, summary }
}

describe("an AI finding next to an earlier AI comment of its category is a reply in that thread", () => {
  test("a reworded finding on the same line becomes a reply, not a new thread", async () => {
    const existing = onPr([ai(BEFORE, 10)])
    const again = ai(AFTER, 10)
    const c = fakeClient(existing)
    const r = await postGitHubReview(env([again]), target, c.octo)
    expect(c.threads()).toHaveLength(0)
    expect(c.replies()).toHaveLength(1)
    expect(c.replies()[0].comment_id).toBe(existing[0].id)
    expect(c.replies()[0].body).toContain(again.body)
    expect(postedFindingIds([c.replies()[0].body])).toEqual(new Set([again.id]))
    expect(r.inlineReplied).toBe(1)
    // The summary points at the thread's line.
    expect(c.summary()).toContain("`models/m.sql:10`")
  })

  test("a finding moved within the window becomes a reply that names its own line", async () => {
    const existing = onPr([ai(BEFORE, 10)])
    const c = fakeClient(existing)
    await postGitHubReview(env([ai(BEFORE, 13)]), target, c.octo)
    expect(c.threads()).toHaveLength(0)
    expect(c.replies().map((x) => x.comment_id)).toEqual([existing[0].id])
    expect(c.replies()[0].body).toContain("Also at `models/m.sql:13`, next to this comment:")
    // The summary never names a line with no comment.
    expect(c.summary()).not.toContain("models/m.sql:13")
  })

  test("on a later run the summary still points at the thread's line, not the finding's", async () => {
    const existing = onPr([ai(BEFORE, 10)])
    const findings = [ai(BEFORE, 13)]
    const first = fakeClient(existing)
    await postGitHubReview(env(findings), target, first.octo)
    const [reply] = first.replies()
    const listed = [...existing, { id: 902, in_reply_to_id: reply.comment_id, path: FILE, line: 10, body: reply.body, user: { login: BOT } }]
    const second = fakeClient(listed)
    await postGitHubReview(env(findings), target, second.octo)
    expect(second.replies()).toHaveLength(0)
    expect(second.threads()).toHaveLength(0)
    expect(second.summary()).toContain("`models/m.sql:10`")
    expect(second.summary()).not.toContain("models/m.sql:13")
  })

  test("a different problem of the same category nearby is also a reply, with its full body", async () => {
    const c = fakeClient(onPr([ai(BEFORE, 10)]))
    const other = ai(OTHER, 12)
    await postGitHubReview(env([other]), target, c.octo)
    expect(c.threads()).toHaveLength(0)
    expect(c.replies()).toHaveLength(1)
    // Model text is escaped (`_` as an entity); the whole explanation is there.
    expect(c.replies()[0].body).toContain("fans out orders: the full explanation of this problem.")
  })

  test("two findings near one comment both reply in its thread; the nearest comment takes each", async () => {
    const existing = onPr([ai(BEFORE, 10), ai(OTHER, 16)])
    const c = fakeClient(existing)
    await postGitHubReview(env([ai(AFTER, 11), ai("passthrough: another reading", 13), ai("passthrough: a third", 14)]), target, c.octo)
    expect(c.threads()).toHaveLength(0)
    expect(c.replies().map((x) => x.comment_id).sort()).toEqual([existing[0].id, existing[0].id, existing[1].id].sort())
  })

  test("a different category or a distant finding posts a new thread", async () => {
    const c = fakeClient(onPr([ai(BEFORE, 10)]))
    const join = ai("passthrough: the join key is not unique", 11, { category: "join_risk" })
    const far = ai(AFTER, 14)
    await postGitHubReview(env([join, far]), target, c.octo)
    expect(c.replies()).toHaveLength(0)
    expect(c.threads().map((x) => x.line).sort()).toEqual([11, 14])
  })

  test("a second run with the same ids posts nothing new", async () => {
    const existing = onPr([ai(BEFORE, 10)])
    const findings = [ai(AFTER, 10)]
    const first = fakeClient(existing)
    await postGitHubReview(env(findings), target, first.octo)
    const [reply] = first.replies()
    // GitHub lists the reply as a review comment of the thread, on the thread's line.
    const listed = [...existing, { id: 900, in_reply_to_id: reply.comment_id, path: FILE, line: 10, body: reply.body, user: { login: BOT } }]
    const second = fakeClient(listed)
    const r = await postGitHubReview(env(findings), target, second.octo)
    expect(second.replies()).toHaveLength(0)
    expect(second.threads()).toHaveLength(0)
    expect(r.inlineSkippedAsPosted).toBe(1)
  })

  test("a reply from another account does not count as posted", async () => {
    const existing = onPr([ai(BEFORE, 10)])
    const findings = [ai(AFTER, 10)]
    const first = fakeClient(existing)
    await postGitHubReview(env(findings), target, first.octo)
    const [reply] = first.replies()
    const listed = [...existing, { id: 901, in_reply_to_id: reply.comment_id, path: FILE, line: 10, body: reply.body, user: { login: "someone" } }]
    const second = fakeClient(listed)
    await postGitHubReview(env(findings), target, second.octo)
    expect(second.replies()).toHaveLength(1)
  })

  test("a failed reply falls back to a new inline comment without losing the finding", async () => {
    const c = fakeClient(onPr([ai(BEFORE, 10)]), { replyFails: true })
    const again = ai(AFTER, 12)
    const r = await postGitHubReview(env([again]), target, c.octo)
    expect(c.replies()).toHaveLength(1)
    expect(c.threads().map((x) => x.line)).toEqual([12])
    expect(c.threads()[0].body).toContain(again.body)
    expect(r.inlineReplied).toBeUndefined()
  })

  test("an outdated comment (no line) gets no reply", async () => {
    const c = fakeClient(onPr([ai(BEFORE, 10)], () => null))
    await postGitHubReview(env([ai(AFTER, 10)]), target, c.octo)
    expect(c.replies()).toHaveLength(0)
    expect(c.threads()).toHaveLength(1)
  })

  test("a finding that is not posted inline never replies", async () => {
    const c = fakeClient(onPr([ai(BEFORE, 10)]))
    await postGitHubReview(env([ai(AFTER, 10, { tier: "summary" }), ai(OTHER, 11, { preExisting: true })]), target, c.octo)
    expect(c.replies()).toHaveLength(0)
    expect(c.threads()).toHaveLength(0)
  })

  test("a comment whose own finding is still in the run takes no reply", async () => {
    const first = ai(BEFORE, 10)
    const c = fakeClient(onPr([first]))
    await postGitHubReview(env([first, ai(OTHER, 11)]), target, c.octo)
    expect(c.replies()).toHaveLength(0)
    expect(c.threads().map((x) => x.line)).toEqual([11])
  })

  test("rule findings and comments from earlier releases (no AI marker) post normally", async () => {
    const rule = makeFinding({
      severity: "warning",
      category: "sql_correctness",
      title: "m: NOT IN over a nullable column",
      body: "b",
      file: FILE,
      startLine: 11,
      endLine: 11,
      tier: "inline",
      evidence: { tool: "regex", result: {} },
    })
    const [old] = onPr([ai(BEFORE, 10)])
    const legacy = { ...old, body: old.body.replace(/<!-- altimate-ai:[^>]* -->\n/, "") }
    expect(legacy.body).not.toContain("altimate-ai:")
    expect(postedFindingIds([legacy.body]).size).toBe(1)
    const c = fakeClient([legacy])
    await postGitHubReview(env([rule, ai(AFTER, 10)]), target, c.octo)
    expect(c.replies()).toHaveLength(0)
    expect(c.threads().map((x) => x.line).sort()).toEqual([10, 11])
  })

  test("a suggestion in a reply is plain code, not a suggestion block", async () => {
    const c = fakeClient(onPr([ai(BEFORE, 10)]))
    const s = ai(AFTER, 12, { suggestion: { startLine: 12, endLine: 12, replacement: "select 1" } })
    await postGitHubReview(env([s]), target, c.octo)
    expect(c.replies()).toHaveLength(1)
    expect(c.replies()[0].body).toContain("select 1")
    expect(c.replies()[0].body).not.toContain("```suggestion")
  })
})
