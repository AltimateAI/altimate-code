import { describe, test, expect } from "bun:test"
import { makeFinding, type Finding } from "../../src/altimate/review/finding"
import { buildEnvelope } from "../../src/altimate/review/verdict"
import { postGitHubReview, type GitHubClient } from "../../src/altimate/review/post-github"

// Posting runs against an in-memory fake; nothing reaches the GitHub API.
const BOT = "github-actions[bot]"
const target = { token: "t", owner: "o", repo: "r", prNumber: 7 }
const PATCH = "@@ -1,2 +1,3 @@\n select\n   id\n+  , new_col"

function finding(over: Partial<Parameters<typeof makeFinding>[0]>): Finding {
  return makeFinding({
    severity: "warning",
    category: "test_coverage",
    title: "m: a",
    body: "body",
    file: "models/m.sql",
    model: "m",
    confidence: "high",
    tier: "inline",
    evidence: { tool: "test-coverage", result: {} },
    ...over,
  })
}

function fake(createReview: (call: number) => void) {
  const summaries: string[] = []
  const reviewCalls: any[] = []
  const octo = {
    paginate: async (fn: (p: unknown) => Promise<unknown[]>, p: unknown) => fn(p),
    rest: {
      issues: {
        listComments: async () => [],
        createComment: async (p: { body: string }) => {
          summaries.push(p.body)
          return { data: { id: 1, user: { login: BOT } } }
        },
        updateComment: async (p: { comment_id: number; body: string }) => {
          summaries.push(p.body)
          return { data: { id: p.comment_id, user: { login: BOT } } }
        },
      },
      pulls: {
        listReviewComments: async () => [],
        listReviews: async () => [],
        listFiles: async () => [{ filename: "models/known.sql", patch: PATCH }, { filename: "models/big.sql" }],
        get: async () => ({ data: { head: { sha: "abc" } } }),
        createReview: async (p: any) => {
          reviewCalls.push(p)
          createReview(reviewCalls.length)
          return { data: { id: 9 } }
        },
        dismissReview: async () => ({}),
      },
    },
  }
  return { octo: octo as unknown as GitHubClient, summaries, reviewCalls }
}

describe("a partial inline retry keeps every finding's detail on the PR", () => {
  test("a finding dropped from the retried batch is shown in full in the summary", async () => {
    const env = buildEnvelope({
      findings: [
        finding({ file: "models/known.sql", model: "known", startLine: 3, title: "known: a", body: "known detail" }),
        finding({ file: "models/big.sql", model: "big", startLine: 900, title: "big: b", body: "big detail" }),
      ],
      tier: "lite",
      mode: "comment",
    })
    const positioning422 = Object.assign(new Error("Unprocessable Entity"), {
      status: 422,
      response: { data: { errors: ["Line could not be resolved"] } },
    })
    const { octo, summaries, reviewCalls } = fake((call) => {
      if (call === 1) throw positioning422
    })
    const r = await postGitHubReview(env, target, octo)
    expect(reviewCalls).toHaveLength(2)
    expect(reviewCalls[1].comments.map((c: { path: string }) => c.path)).toEqual(["models/known.sql"])
    expect(r.inlineDropped).toBe(1)
    // The dropped comment's body must appear somewhere: in the final summary.
    expect(summaries.at(-1)).toContain("big detail")
  })
})

describe("dismissing an earlier blocking review", () => {
  const blocking = {
    id: 5,
    state: "CHANGES_REQUESTED",
    body: "🛑 Changes requested — 1 critical (lite tier)\n\n<!-- altimate-code-review:verdict -->",
    user: { login: BOT, type: "Bot" },
  }
  const run = async (heads: string[]) => {
    const env = buildEnvelope({ findings: [], tier: "lite", mode: "gate", scope: { headSha: "abc", baseSource: "github_event", notReviewed: [] } })
    const dismissed: number[] = []
    let gets = 0
    const octo = {
      paginate: async (fn: (p: unknown) => Promise<unknown[]>, p: unknown) => fn(p),
      rest: {
        issues: {
          listComments: async () => [{ id: 1, body: "<!-- altimate-code-review -->\nold", user: { login: BOT } }],
          createComment: async () => ({ data: { id: 1, user: { login: BOT } } }),
          updateComment: async (p: { comment_id: number }) => ({ data: { id: p.comment_id, user: { login: BOT } } }),
        },
        pulls: {
          listReviewComments: async () => [],
          listReviews: async () => [blocking],
          listFiles: async () => [],
          get: async () => ({ data: { head: { sha: heads[Math.min(gets++, heads.length - 1)] } } }),
          createReview: async () => ({ data: { id: 9 } }),
          dismissReview: async (p: { review_id: number }) => {
            dismissed.push(p.review_id)
            return {}
          },
        },
      },
    }
    await postGitHubReview(env, { ...target, botLogin: BOT }, octo as unknown as GitHubClient)
    return dismissed
  }

  test("a head that moved while the review was being posted keeps the earlier block", async () => {
    expect(await run(["abc"])).toEqual([5])
    expect(await run(["abc", "def"])).toEqual([])
  })
})
