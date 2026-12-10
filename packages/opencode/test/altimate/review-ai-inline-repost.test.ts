import { describe, test, expect } from "bun:test"
import { buildEnvelope } from "../../src/altimate/review/verdict"
import { makeFinding, type Finding } from "../../src/altimate/review/finding"
import { FOLD_MAX, inlineComments, postedFindingIds, verdictHeadline } from "../../src/altimate/review/format"
import { MAX_THREAD_PAGES, postGitHubReview } from "../../src/altimate/review/post-github"
import { postOutcomeLine } from "../../src/cli/cmd/review"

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
/** The inline comments an earlier run left on the PR, as GitHub lists them (`line`: where GitHub
 *  shows it now; `start_line`: a multi-line comment's first line, else null). */
function onPr(findings: Finding[], line?: (f: Finding) => number | null) {
  return inlineComments(env(findings)).comments.map((c, i) => ({
    id: nextId++,
    path: c.path,
    line: line ? line(findings[i]) : c.line,
    start_line: line ? null : (c.start_line ?? null),
    body: c.body,
    user: { login: BOT },
  }))
}

/** A reply in `root`'s thread as GitHub lists it: it reports the thread's lines. */
const readBack = (root: { id: number; path: string; line: number | null; start_line: number | null }, body: string) => ({
  id: nextId++,
  in_reply_to_id: root.id,
  path: root.path,
  line: root.line,
  start_line: root.start_line,
  body,
  user: { login: BOT },
})

/** The review an earlier run of this tool left on the PR for `findings`, as GitHub lists it. */
const priorReview = (findings: Finding[]) => ({ id: 5, state: "COMMENTED", body: verdictHeadline(env(findings)), user: { login: BOT } })

/** A stub GitHub client recording every write. `replyFails`/`reviewFails` make every reply or
 *  review call throw; `reviews` are the reviews already on the PR; `files` the PR's files (no
 *  patch: every line may take a comment; `patches` gives some a patch); `resolved` the comment ids whose thread a maintainer
 *  resolved; `graphqlFails` makes the review-thread query throw. */
function fakeClient(
  reviewComments: any[],
  opts: {
    replyFails?: boolean
    reviewFails?: boolean
    reviews?: any[]
    files?: string[]
    patches?: Record<string, string>
    resolved?: number[]
    graphqlFails?: boolean
  } = {},
) {
  const calls: Array<[string, any]> = []
  const octo = {
    paginate: async (fn: (p: any) => Promise<any[]>, p: any) => fn(p),
    graphql: async (query: string, vars: any) => {
      calls.push(["graphql", { query, vars }])
      if (opts.graphqlFails) throw Object.assign(new Error("graphql error"), { status: 502 })
      const roots = reviewComments.filter((c) => !c.in_reply_to_id)
      return {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: roots.map((c) => ({
                isResolved: (opts.resolved ?? []).includes(c.id),
                comments: { nodes: [{ databaseId: c.id }] },
              })),
            },
          },
        },
      }
    },
    rest: {
      issues: {
        listComments: async () => [],
        createComment: async (p: any) => (calls.push(["createComment", p]), { data: { id: 1, user: { login: BOT } } }),
        updateComment: async (p: any) => (calls.push(["updateComment", p]), { data: { id: p.comment_id, user: { login: BOT } } }),
      },
      users: { getAuthenticated: async () => ({ data: { login: BOT } }) },
      pulls: {
        listReviewComments: async () => reviewComments,
        listReviews: async () => opts.reviews ?? [],
        listFiles: async () => (opts.files ?? [FILE]).map((filename) => ({ filename, patch: opts.patches?.[filename] })),
        get: async () => ({ data: { head: { sha: "abc" } } }),
        createReview: async (p: any) => {
          calls.push(["createReview", p])
          if (opts.reviewFails) throw Object.assign(new Error("server error"), { status: 500 })
          return { data: { id: 9 } }
        },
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

/** The summary's "Inline" section: one pointer per finding on the PR as a comment or reply. */
function inlineSection(summary: string): string {
  const m = /### Inline \(\d+\)\n\n([\s\S]*?)\n\n/.exec(summary)
  return m ? m[0] : ""
}

describe("an AI finding next to an earlier AI comment of its category is a reply in that thread", () => {
  test("a reworded finding on the same line becomes a reply, not a new thread", async () => {
    const existing = onPr([ai(BEFORE, 10)])
    const again = ai(AFTER, 10)
    // The earlier run's review carries the same headline: nothing new inline, so no new review.
    const c = fakeClient(existing, { reviews: [priorReview([again])] })
    const r = await postGitHubReview(env([again]), target, c.octo)
    expect(c.threads()).toHaveLength(0)
    expect(c.calls.some((x) => x[0] === "createReview")).toBe(false)
    expect(r.reviewSkipped).toBe(true)
    expect(c.replies()).toHaveLength(1)
    expect(c.replies()[0].comment_id).toBe(existing[0].id)
    expect(c.replies()[0].body).toContain(again.body)
    // The reply sits on the finding's own line: no line naming where it is.
    expect(c.replies()[0].body).not.toContain("Also at")
    expect(postedFindingIds([c.replies()[0].body])).toEqual(new Set([again.id]))
    expect(r.inlineReplied).toBe(1)
    // The summary lists the finding as a pointer to the thread, not in full: the reply carries the text.
    expect(inlineSection(c.summary())).toContain("- `models/m.sql:10` — ")
    expect(c.summary()).not.toContain("the full explanation of this problem")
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

describe("the summary points only at comments and replies that landed", () => {
  const OTHER_FILE = "models/o.sql"
  /** A lead AI finding on FILE with one finding folded into it from another file, same text. */
  function crossFile(leadLine: number, title = AFTER) {
    const lead = ai(title, leadLine)
    const folded = ai(`${title} (o)`, 40, { file: OTHER_FILE, model: "o", groupedInto: lead.id, body: lead.body })
    return [lead, folded]
  }

  test("a finding folded in from another file keeps its own location when its lead is a reply", async () => {
    const c = fakeClient(onPr([ai(BEFORE, 10)]), { files: [FILE, OTHER_FILE] })
    const [lead, folded] = crossFile(12)
    const r = await postGitHubReview(env([lead, folded]), target, c.octo)
    expect(r.inlineReplied).toBe(1)
    expect(postedFindingIds([c.replies()[0].body])).toEqual(new Set([lead.id, folded.id]))
    const inline = inlineSection(c.summary())
    expect(inline).toContain("- `models/m.sql:10` — ")
    expect(inline).toContain("- `models/o.sql:40` — ")
    expect(inline).not.toContain("models/o.sql:10")
  })

  test("on a later run a folded finding from another file keeps its own location, not its lead comment's line", async () => {
    const findings = crossFile(10)
    const existing = onPr(findings)
    expect(postedFindingIds([existing[0].body])).toEqual(new Set(findings.map((f) => f.id)))
    const c = fakeClient(existing, { files: [FILE, OTHER_FILE], reviews: [priorReview(findings)] })
    const r = await postGitHubReview(env(findings), target, c.octo)
    expect(r.reviewSkipped).toBe(true)
    expect(c.replies()).toHaveLength(0)
    const inline = inlineSection(c.summary())
    expect(inline).toContain("- `models/m.sql:10` — ")
    expect(inline).toContain("- `models/o.sql:40` — ")
    expect(inline).not.toContain("models/o.sql:10")
  })

  test("a reply that landed stays a pointer when the review then fails; the new comment's finding is listed in full", async () => {
    const c = fakeClient(onPr([ai(BEFORE, 10)]), { reviewFails: true })
    const again = ai(AFTER, 12)
    const far = ai(OTHER, 30)
    const r = await postGitHubReview(env([again, far]), target, c.octo)
    expect(c.replies()).toHaveLength(1)
    expect(r.inlineReplied).toBe(1)
    expect(r.postError).toBeDefined()
    expect(r.reviewId).toBeUndefined()
    const inline = inlineSection(c.summary())
    expect(inline).toContain("- `models/m.sql:10` — ")
    // The comment that never landed is not a pointer: its finding is in full.
    expect(inline).not.toContain("models/m.sql:30")
    expect(c.summary()).toContain("fans out orders: the full explanation of this problem.")
  })

  test("a reply that landed becomes a pointer even when the review with no comments fails", async () => {
    const c = fakeClient(onPr([ai(BEFORE, 10)]), { reviewFails: true })
    const r = await postGitHubReview(env([ai(AFTER, 12)]), target, c.octo)
    expect(r.inlineReplied).toBe(1)
    expect(r.postError).toBeDefined()
    expect(inlineSection(c.summary())).toContain("- `models/m.sql:10` — ")
    expect(c.summary()).not.toContain("the full explanation of this problem")
  })

  test("a finding folded past the cap, never posted, is not a pointer after its lead replied", async () => {
    // FOLD_MAX + 2 findings fold into one AI lead: the lead's comment lists FOLD_MAX of them, the
    // last two are deferred to the summary. The lead goes as a reply in an earlier thread.
    const lead = ai(AFTER, 10)
    const folded = Array.from({ length: FOLD_MAX + 2 }, (_, i) =>
      ai(`passthrough: repeat ${i}`, 100 + i, { groupedInto: lead.id, body: lead.body }),
    )
    const c = fakeClient(onPr([ai(BEFORE, 10)]))
    const r = await postGitHubReview(env([lead, ...folded]), target, c.octo)
    expect(r.inlineReplied).toBe(1)
    expect(postedFindingIds([c.replies()[0].body]).size).toBe(FOLD_MAX + 1)
    expect(c.threads()).toHaveLength(0)
    const inline = inlineSection(c.summary())
    expect(inline).toContain(`### Inline (${FOLD_MAX + 1})`)
    for (const f of folded.slice(FOLD_MAX)) expect(inline).not.toContain(`models/m.sql:${f.startLine}\``)
  })
})

describe("a thread a maintainer resolved never takes a reply", () => {
  test("a finding next to a resolved thread posts a new comment", async () => {
    const existing = onPr([ai(BEFORE, 10)])
    const c = fakeClient(existing, { resolved: [existing[0].id] })
    const r = await postGitHubReview(env([ai(AFTER, 11)]), target, c.octo)
    expect(c.replies()).toHaveLength(0)
    expect(c.threads().map((x) => x.line)).toEqual([11])
    expect(r.inlineReplied).toBeUndefined()
  })

  test("with a resolved thread and an unresolved one in reach, the unresolved one takes the reply", async () => {
    const existing = onPr([ai(BEFORE, 10), ai(OTHER, 14)])
    const c = fakeClient(existing, { resolved: [existing[0].id] })
    await postGitHubReview(env([ai(AFTER, 11)]), target, c.octo)
    expect(c.replies().map((x) => x.comment_id)).toEqual([existing[1].id])
  })

  test("when the thread state cannot be read, the finding posts a new comment", async () => {
    const c = fakeClient(onPr([ai(BEFORE, 10)]), { graphqlFails: true })
    const r = await postGitHubReview(env([ai(AFTER, 11)]), target, c.octo)
    expect(c.calls.some((x) => x[0] === "graphql")).toBe(true)
    expect(c.replies()).toHaveLength(0)
    expect(c.threads().map((x) => x.line)).toEqual([11])
    expect(r.inlineReplied).toBeUndefined()
  })

  test("an unresolved thread takes the reply; the thread state is read only when a reply is possible", async () => {
    const existing = onPr([ai(BEFORE, 10)])
    const c = fakeClient(existing)
    await postGitHubReview(env([ai(AFTER, 11)]), target, c.octo)
    expect(c.replies().map((x) => x.comment_id)).toEqual([existing[0].id])
    const q = c.calls.find((x) => x[0] === "graphql")![1]
    expect(q.vars).toMatchObject({ owner: "o", repo: "r", number: 7 })
    expect(q.query).toContain("isResolved")
    const far = fakeClient(onPr([ai(BEFORE, 10)]))
    await postGitHubReview(env([ai(AFTER, 30)]), target, far.octo)
    expect(far.calls.some((x) => x[0] === "graphql")).toBe(false)
  })

  test("thread pages are followed until the last one", async () => {
    const existing = onPr([ai(BEFORE, 10)])
    const c = fakeClient(existing)
    const pages = [
      { pageInfo: { hasNextPage: true, endCursor: "c1" }, nodes: [{ isResolved: false, comments: { nodes: [{ databaseId: 1 }] } }] },
      { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ isResolved: true, comments: { nodes: [{ databaseId: existing[0].id }] } }] },
    ]
    const cursors: any[] = []
    c.octo.graphql = async (_q: string, vars: any) => {
      cursors.push(vars.cursor)
      return { repository: { pullRequest: { reviewThreads: pages[cursors.length - 1] } } }
    }
    await postGitHubReview(env([ai(AFTER, 11)]), target, c.octo)
    expect(cursors).toEqual([null, "c1"])
    // The thread on the second page is resolved: no reply.
    expect(c.replies()).toHaveLength(0)
  })

  test("a page that repeats its cursor ends the reading", async () => {
    const existing = onPr([ai(BEFORE, 10)])
    const c = fakeClient(existing)
    const cursors: any[] = []
    c.octo.graphql = async (_q: string, vars: any) => {
      cursors.push(vars.cursor)
      const nodes = cursors.length === 1 ? [{ isResolved: false, comments: { nodes: [{ databaseId: existing[0].id }] } }] : []
      return { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: true, endCursor: "same" }, nodes } } } }
    }
    await postGitHubReview(env([ai(AFTER, 11)]), target, c.octo)
    expect(cursors).toEqual([null, "same"])
    // The thread read before the repeat is unresolved: it takes the reply.
    expect(c.replies().map((x) => x.comment_id)).toEqual([existing[0].id])
  })

  test(`reading stops after ${MAX_THREAD_PAGES} pages; a thread not read takes no reply`, async () => {
    const c = fakeClient(onPr([ai(BEFORE, 10)]))
    let calls = 0
    c.octo.graphql = async () => {
      calls++
      return { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: true, endCursor: `c${calls}` }, nodes: [] } } } }
    }
    await postGitHubReview(env([ai(AFTER, 11)]), target, c.octo)
    expect(calls).toBe(MAX_THREAD_PAGES)
    expect(c.replies()).toHaveLength(0)
    expect(c.threads().map((x) => x.line)).toEqual([11])
  })
})

describe("a finding folded into an earlier comment stays a pointer when its own line leaves the diff", () => {
  const B_FILE = "models/b.sql"
  /** A rule finding (deterministic, not AI) at `file:line`. */
  const rule = (title: string, file: string, line: number, over: Partial<Parameters<typeof makeFinding>[0]> = {}) =>
    makeFinding({
      severity: "warning",
      category: "sql_correctness",
      title,
      body: "the shared explanation of this rule finding.",
      file,
      startLine: line,
      endLine: line,
      tier: "inline",
      evidence: { tool: "regex", result: {} },
      ruleKey: `rule:${title}`,
      ...over,
    })

  test("rule findings: after a new comment lands, the folded finding on a file out of the diff is a pointer", async () => {
    const lead = rule("m: lead", FILE, 3)
    const folded = rule("b: folded", B_FILE, 40, { groupedInto: lead.id })
    // The earlier run posted the lead with the folded finding in its "same applies to" line.
    const existing = onPr([lead, folded])
    expect(postedFindingIds([existing[0].body])).toEqual(new Set([lead.id, folded.id]))
    const fresh = rule("m: new", FILE, 5, { body: "another explanation." })
    // b.sql is no longer in the PR's files: its line is not on the diff.
    const c = fakeClient(existing, { files: [FILE] })
    const r = await postGitHubReview(env([lead, folded, fresh]), target, c.octo)
    expect(r.reviewId).toBe(9)
    expect(c.threads().map((x) => x.line)).toEqual([5])
    const inline = inlineSection(c.summary())
    expect(inline).toContain("- `models/m.sql:5` — ")
    expect(inline).toContain("- `models/b.sql:40` — ")
  })

  test("after a reply, with the review skipped, the folded finding on a file out of the diff is a pointer", async () => {
    const lead = ai("passthrough: lead", 3, { category: "join_risk" })
    const folded = ai("passthrough: folded", 40, { category: "join_risk", file: B_FILE, model: "b", groupedInto: lead.id, body: lead.body })
    const existing = onPr([lead, folded, ai(BEFORE, 20)])
    const again = ai(AFTER, 20)
    const findings = [lead, folded, again]
    const c = fakeClient(existing, { files: [FILE], reviews: [priorReview(findings)] })
    const r = await postGitHubReview(env(findings), target, c.octo)
    expect(r.reviewSkipped).toBe(true)
    expect(r.inlineReplied).toBe(1)
    const inline = inlineSection(c.summary())
    expect(inline).toContain("- `models/m.sql:20` — ")
    expect(inline).toContain("- `models/b.sql:40` — ")
  })
})

describe("summary pointers keep their line across runs", () => {
  test("a rule finding with a multi-line suggestion points at its start line on every run", async () => {
    const r = makeFinding({
      severity: "warning",
      category: "sql_correctness",
      title: "m: NOT IN over a nullable column",
      body: "the rule explanation.",
      file: FILE,
      startLine: 10,
      endLine: 12,
      tier: "inline",
      evidence: { tool: "regex", result: {} },
      suggestion: { startLine: 10, endLine: 12, replacement: "select 1\nfrom t\nwhere x" },
    })
    const first = fakeClient([])
    await postGitHubReview(env([r]), target, first.octo)
    expect(first.threads().map((x) => x.line)).toEqual([12])
    expect(inlineSection(first.summary())).toContain("- `models/m.sql:10` — ")
    // GitHub lists the comment on the suggestion's last line.
    const listed = onPr([r])
    expect(listed[0].line).toBe(12)
    const second = fakeClient(listed)
    await postGitHubReview(env([r]), target, second.octo)
    expect(second.threads()).toHaveLength(0)
    expect(inlineSection(second.summary())).toContain("- `models/m.sql:10` — ")
    expect(second.summary()).not.toContain("models/m.sql:12")
  })

  // The reply sits on thread line 10; the finding's own line 13 is off the next run's patch (9-11).
  for (const fresh of [false, true]) {
    test(`a reply whose finding's own line left the diff stays a pointer${fresh ? " after a new comment lands" : ""}`, async () => {
      const existing = onPr([ai(BEFORE, 10)])
      const moved = ai(BEFORE, 13)
      const first = fakeClient(existing)
      await postGitHubReview(env([moved]), target, first.octo)
      const [reply] = first.replies()
      const listed = [...existing, { id: 903, in_reply_to_id: reply.comment_id, path: FILE, line: 10, body: reply.body, user: { login: BOT } }]
      const findings = [moved, ...(fresh ? [ai("passthrough: unrelated", 9, { category: "join_risk" })] : [])]
      const second = fakeClient(listed, { patches: { [FILE]: "@@ -9,3 +9,3 @@\n a\n b\n c" } })
      await postGitHubReview(env(findings), target, second.octo)
      expect(second.replies()).toHaveLength(0)
      expect(second.threads().map((x) => x.line)).toEqual(fresh ? [9] : [])
      expect(inlineSection(second.summary())).toContain("- `models/m.sql:10` — ")
      expect(second.summary()).not.toContain("the full explanation of this problem")
    })
  }

  test("when inline comments could not be posted, the outcome line does not claim every finding is listed in full", () => {
    const line = postOutcomeLine({ inlineFellBack: true, reviewId: 1 }, "o/r#1")
    expect(line).toContain("the summary lists their findings in full")
    expect(line).not.toContain("every finding")
  })
})

describe("a reply's prefix and pointer compare the finding's lines with the thread's", () => {
  /** An AI finding over `start..end` with a suggestion over the same lines. */
  const sug = (title: string, start: number, end: number) =>
    ai(title, start, { endLine: end, suggestion: { startLine: start, endLine: end, replacement: "select 1\nfrom t\nwhere x" } })

  /** Replies `found` next to the single earlier comment for `root`; returns the reply's body and
   *  the summary's Inline section on the reply run and on a later run that reads the reply back. */
  async function replyAndReadBack(root: Finding, found: Finding) {
    const existing = onPr([root])
    const first = fakeClient(existing)
    await postGitHubReview(env([found]), target, first.octo)
    expect(first.threads()).toHaveLength(0)
    expect(first.replies().map((x) => x.comment_id)).toEqual([existing[0].id])
    const body = first.replies()[0].body
    const later = fakeClient([...existing, readBack(existing[0], body)])
    await postGitHubReview(env([found]), target, later.octo)
    expect(later.replies()).toHaveLength(0)
    expect(later.threads()).toHaveLength(0)
    return { body, now: inlineSection(first.summary()), later: inlineSection(later.summary()) }
  }

  test("equal ranges (suggestions over 10-12): no prefix, pointer at the start line, also on read-back", async () => {
    const root = sug(BEFORE, 10, 12)
    expect(onPr([root])[0]).toMatchObject({ start_line: 10, line: 12 })
    const r = await replyAndReadBack(root, sug(AFTER, 10, 12))
    expect(r.body).not.toContain("Also at")
    for (const s of [r.now, r.later]) {
      expect(s).toContain("- `models/m.sql:10` — ")
      expect(s).not.toContain("models/m.sql:12")
    }
  })

  test("equal single lines: no prefix, pointer at that line", async () => {
    const r = await replyAndReadBack(ai(BEFORE, 10), ai(AFTER, 10))
    expect(r.body).not.toContain("Also at")
    for (const s of [r.now, r.later]) expect(s).toContain("- `models/m.sql:10` — ")
  })

  test("a single-line root at 10 and a finding over 10-12: the prefix names the range, the pointer the thread", async () => {
    const r = await replyAndReadBack(ai(BEFORE, 10), sug(AFTER, 10, 12))
    expect(r.body).toContain("Also at `models/m.sql:10–12`, next to this comment:")
    for (const s of [r.now, r.later]) expect(s).toContain("- `models/m.sql:10` — ")
  })

  test("a single-line root at 12 and a finding over 10-12: the prefix names the range, the pointer the thread's line", async () => {
    const r = await replyAndReadBack(ai(BEFORE, 12), sug(AFTER, 10, 12))
    expect(r.body).toContain("Also at `models/m.sql:10–12`, next to this comment:")
    for (const s of [r.now, r.later]) {
      expect(s).toContain("- `models/m.sql:12` — ")
      expect(s).not.toContain("models/m.sql:10")
    }
  })

  test("a root over 8-10 and a finding over 10-12: the prefix names the finding's range", async () => {
    const r = await replyAndReadBack(sug(BEFORE, 8, 10), sug(AFTER, 10, 12))
    expect(r.body).toContain("Also at `models/m.sql:10–12`, next to this comment:")
    for (const s of [r.now, r.later]) expect(s).toContain("- `models/m.sql:10` — ")
  })

  test("a single-line finding at the last line of a root over 10-12: prefixed, pointer at that line", async () => {
    const r = await replyAndReadBack(sug(BEFORE, 10, 12), ai(AFTER, 12))
    expect(r.body).toContain("Also at `models/m.sql:12`, next to this comment:")
    for (const s of [r.now, r.later]) expect(s).toContain("- `models/m.sql:12` — ")
  })

  test("a single-line finding moved to 14 next to a root at 12: prefix names 14, pointer the thread's 12", async () => {
    const r = await replyAndReadBack(ai(BEFORE, 12), ai(AFTER, 14))
    expect(r.body).toContain("Also at `models/m.sql:14`, next to this comment:")
    for (const s of [r.now, r.later]) {
      expect(s).toContain("- `models/m.sql:12` — ")
      expect(s).not.toContain("models/m.sql:14")
    }
  })

  /** A finding over 10-12 whose suggestion starts above it, over 8-12: its comment spans 8-12. */
  const above = (title: string) =>
    ai(title, 10, { endLine: 12, suggestion: { startLine: 8, endLine: 12, replacement: "select 1\nfrom t\nwhere x" } })

  test("a suggestion starting above its finding, replying into a root over the suggestion's lines: no prefix", async () => {
    const root = above(BEFORE)
    expect(onPr([root])[0]).toMatchObject({ start_line: 8, line: 12 })
    const r = await replyAndReadBack(root, above(AFTER))
    expect(r.body).not.toContain("Also at")
    for (const s of [r.now, r.later]) {
      expect(s).toContain("- `models/m.sql:10` — ")
      expect(s).not.toContain("models/m.sql:12")
    }
  })

  test("a suggestion starting above its finding, replying into a single-line root at 10: the prefix names the suggestion's lines", async () => {
    const r = await replyAndReadBack(ai(BEFORE, 10), above(AFTER))
    expect(r.body).toContain("Also at `models/m.sql:8–12`, next to this comment:")
    for (const s of [r.now, r.later]) expect(s).toContain("- `models/m.sql:10` — ")
  })
})
