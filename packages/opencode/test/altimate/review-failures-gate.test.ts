import { describe, test, expect } from "bun:test"
import { runReview, type ReviewRunner } from "../../src/altimate/review/orchestrate"
import { DEFAULT_REVIEW_CONFIG } from "../../src/altimate/review/config"
import { DEFAULT_RUBRIC } from "../../src/altimate/review/rubric"
import { makeFinding } from "../../src/altimate/review/finding"
import { buildEnvelope, signEnvelope, verifyEnvelope } from "../../src/altimate/review/verdict"
import { renderSummary, findingMarker } from "../../src/altimate/review/format"
import { postGitHubReview } from "../../src/altimate/review/post-github"

/**
 * A review must never look clean because something broke: engine failures and
 * PII abstentions are reported, and one file's crash degrades only that file.
 */

function runner(over: Partial<ReviewRunner> = {}): ReviewRunner {
  return {
    async impact() {
      return { hasManifest: true, severity: "SAFE", directCount: 0, transitiveCount: 0, testCount: 0 }
    },
    async grade() {
      return { grade: "B" }
    },
    async check() {
      return { issues: [], ran: true }
    },
    async equivalence() {
      return { decided: true, equivalent: true }
    },
    async detectPii() {
      return { columns: [] }
    },
    ...over,
  } as ReviewRunner
}

const two = [
  { path: "models/a.sql", status: "added" as const, diff: "+select 1 as id\n" },
  { path: "models/b.sql", status: "added" as const, diff: "+select 2 as id\n" },
]

describe("engine failures are never clean", () => {
  test("no findings plus an engine failure is COMMENT, not APPROVE, and the failure is shown", async () => {
    const env = await runReview({
      changedFiles: two,
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["sql_quality"] },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: runner({ failures: () => [{ method: "check", reason: "native core not loaded", count: 2 }] }),
      getContent: async (f) => (f.endsWith("a.sql") ? "select 1 as id" : "select 2 as id"),
    })
    expect(env.findings).toHaveLength(0)
    expect(env.idealVerdict).toBe("COMMENT")
    expect(env.engineErrors).toEqual([{ method: "check", reason: "native core not loaded", count: 2 }])
    expect(renderSummary(env)).toContain("1 engine check(s) failed; this verdict is not a clean approval.")
    expect(renderSummary(env)).toContain("Engine checks that failed and did not run: check ×2 (`native core not loaded`)")
  })

  test("engine errors are signed", () => {
    const env = signEnvelope(
      buildEnvelope({ findings: [], tier: "lite", mode: "comment", engineErrors: [{ method: "equivalence", reason: "x", count: 1 }] }),
    )
    expect(env.verdict).toBe("COMMENT")
    expect(verifyEnvelope(env)).toBe(true)
    expect(verifyEnvelope({ ...env, engineErrors: undefined })).toBe(false)
  })

  test("without failures an empty review still approves", () => {
    expect(buildEnvelope({ findings: [], tier: "lite", mode: "comment" }).verdict).toBe("APPROVE")
  })
})

describe("one file's failure degrades only that file", () => {
  test("unreadable content for one model: the other is still reviewed", async () => {
    let checked: string[] = []
    const env = await runReview({
      changedFiles: two,
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["sql_quality"] },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: runner({
        async check(sql: string) {
          checked.push(sql)
          return { issues: [], ran: true }
        },
      }),
      getContent: async (f) => {
        if (f.endsWith("a.sql")) throw new Error("EACCES: permission denied")
        return "select 2 as id"
      },
    })
    expect(checked).toContain("select 2 as id")
    expect(env.scope?.unverified).toEqual([
      { path: "models/a.sql", reason: "review failed for this file: EACCES: permission denied", kind: "failed" },
    ])
    // A file that was never reviewed is not a clean pass.
    expect(env.verdict).not.toBe("APPROVE")
    expect(env.idealVerdict).toBe("COMMENT")
  })

  test("a lane that throws on one file keeps the other file's findings", async () => {
    const env = await runReview({
      changedFiles: two,
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["sql_quality"] },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: runner({
        async check(sql: string) {
          if (sql.includes("1")) throw new Error("engine panic")
          return { issues: [{ rule: "select-star", message: "avoid", severity: "warning" }], ran: true }
        },
      }),
      getContent: async (f) => (f.endsWith("a.sql") ? "select 1 as id" : "select 2 as id"),
    })
    expect(env.findings.some((f) => f.file === "models/b.sql")).toBe(true)
    expect(env.scope?.unverified?.map((u) => u.path)).toEqual(["models/a.sql"])
  })
})

describe("a PR-level lane that throws is an engine error", () => {
  test("sibling_consistency: reported, not APPROVE", async () => {
    const env = await runReview({
      changedFiles: two,
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["semantic_change"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: runner({
        async sourceFilters() {
          throw new Error("placeholder sibling failure")
        },
      }),
      getContent: async (f) => (f.endsWith("a.sql") ? "select 1 as id" : "select 2 as id"),
    })
    expect(env.engineErrors).toEqual([{ method: "sibling_consistency", reason: "placeholder sibling failure", count: 1 }])
    expect(env.idealVerdict).toBe("COMMENT")
  })

  test("topology_equivalence: reported, not APPROVE", async () => {
    const files = [
      { path: "models/stg_orders_a.sql", status: "deleted" as const, diff: "-select 1 as id\n" },
      { path: "models/stg_orders_b.sql", status: "deleted" as const, diff: "-select 2 as id\n" },
      { path: "models/stg_orders.sql", status: "added" as const, diff: "+select 1 as id union all select 2 as id\n" },
    ]
    const env = await runReview({
      changedFiles: files,
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["semantic_change"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: runner({
        async equivalence() {
          throw new Error("placeholder topology failure")
        },
      }),
      getContent: async (f, side) => (side === "new" && f.endsWith("stg_orders.sql") ? "select 1 as id union all select 2 as id" : "select 1 as id"),
      getCompiled: async (f, side) => (side === "new" && f.endsWith("stg_orders.sql") ? "select 1 as id union all select 2 as id" : "select 1 as id"),
    })
    expect(env.engineErrors).toEqual([{ method: "topology_equivalence", reason: "placeholder topology failure", count: 1 }])
    expect(env.idealVerdict).not.toBe("APPROVE")
  })
})

describe("a file whose review failed is never approved", () => {
  test("a failed-file entry downgrades an otherwise clean verdict to COMMENT", () => {
    const env = buildEnvelope({
      findings: [],
      tier: "lite",
      mode: "comment",
      scope: { unverified: [{ path: "models/a.sql", reason: "review failed for this file: boom", kind: "failed" }] },
    })
    expect(env.idealVerdict).toBe("COMMENT")
  })

  test("a schema file whose content read throws degrades only that file", async () => {
    const env = await runReview({
      changedFiles: [{ path: "models/schema.yml", kind: "schema_yml", status: "modified" as const, diff: "-      - unique\n" }] as any,
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["sql_quality"] },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: runner(),
      getContent: async () => {
        throw new Error("git show failed")
      },
    })
    expect(env.scope?.unverified).toEqual([{ path: "models/schema.yml", reason: "review failed for this file: git show failed", kind: "failed" }])
    expect(env.idealVerdict).toBe("COMMENT")
  })
})

describe("a model without compiled SQL", () => {
  const notCompiled = (side: "head" | "base" | undefined) =>
    buildEnvelope({
      findings: [],
      tier: "lite",
      mode: "comment",
      scope: { unverified: [{ path: "models/m.sql", reason: `no compiled SQL for the ${side ?? "head"}`, kind: "not_compiled", side }] },
    })
  test("no compiled head SQL (engine and PII checks skipped) is never approved", () => {
    expect(notCompiled("head").idealVerdict).toBe("COMMENT")
    // Envelopes written before `side` existed are treated as head-side.
    expect(notCompiled(undefined).idealVerdict).toBe("COMMENT")
  })
  test("no compiled base SQL only weakens the base comparison: the run can still approve", () => {
    expect(notCompiled("base").idealVerdict).toBe("APPROVE")
  })
  test("orchestration records which side lacked compiled SQL", async () => {
    const env = await runReview({
      changedFiles: [{ path: "models/m.sql", status: "added" as const, diff: "+select {{ ref('a') }}\n" }],
      getContent: async () => "select * from {{ ref('a') }}",
      runner: runner(),
      config: DEFAULT_REVIEW_CONFIG,
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
    })
    const u = env.scope?.unverified?.find((x) => x.path === "models/m.sql")
    expect(u).toMatchObject({ kind: "not_compiled", side: "head" })
    expect(env.idealVerdict).not.toBe("APPROVE")
  })
})

describe("PII abstention", () => {
  test("an unanalysable base reports its head PII columns as undecided, not newly exposed and not dropped", async () => {
    const env = await runReview({
      changedFiles: [{ path: "models/a.sql", status: "modified" as const, diff: "-select 1 as id\n+select email from users\n" }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["pii_exposure"] },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: runner({
        async detectPii(sql: string) {
          return sql.includes("email") ? { columns: ["email"] } : { columns: [], abstained: true }
        },
      }),
      getContent: async (_f, side) => (side === "new" ? "select email from users" : "select 1 as id"),
    })
    const pii = env.findings.filter((f) => f.category === "pii_exposure")
    expect(pii).toHaveLength(1)
    expect(pii[0]).toMatchObject({ severity: "warning", confidence: "unknown" })
    expect(pii[0].title).toContain("email")
    expect(pii[0].body).toContain("The base model could not be analysed, so whether this column is new could not be decided.")
    expect(pii[0].body).not.toContain("could not be compiled")
    expect(renderSummary(env)).toContain(
      "it does not hold back approval by itself. A PII column whose newness it leaves undecided is shown as a warning.",
    )
    // A warning is reviewed with comments: not APPROVE, and (confidence unknown) never a block.
    expect(env.idealVerdict).toBe("COMMENT")
    expect(env.verdict).toBe("COMMENT")
    expect(env.scope?.unverified).toContainEqual({
      path: "models/a.sql",
      reason: "the PII check could not analyse the base model",
      kind: "abstained",
    })
  })

  test("a PII check that could not analyse the model is reported, not treated as clean", async () => {
    const env = await runReview({
      changedFiles: [two[0]],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["sql_quality"] },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: runner({
        async detectPii() {
          return { columns: [], abstained: true }
        },
      }),
      getContent: async () => "select 1 as id",
    })
    expect(env.scope?.unverified).toEqual([
      { path: "models/a.sql", reason: "the PII check could not analyse this model", kind: "abstained" },
    ])
    expect(renderSummary(env)).toContain("the PII check could not analyse this model")
    // Without an undecided PII warning the note stops at approval.
    expect(renderSummary(env)).toContain("it does not hold back approval by itself.")
    expect(renderSummary(env)).not.toContain("shown as a warning")
    // Listed, but it does not hold back approval.
    expect(env.idealVerdict).toBe("APPROVE")
  })
})

describe("posting: dedup and no repeat reviews", () => {
  function fakeClient(state: {
    reviewComments?: Array<{ body: string; user?: { login: string } }>
    reviews?: Array<{ id: number; body: string; state: string; user?: { type: string; login?: string } }>
    /** Author of the upserted summary comment (the token's login). */
    summaryLogin?: string
    files?: Array<{ filename: string; patch?: string }>
  }) {
    const summaryData = { id: 1, user: state.summaryLogin ? { login: state.summaryLogin } : undefined }
    const calls: Record<string, any[]> = { createReview: [], createComment: [], updateComment: [] }
    const client = {
      async paginate(fn: any) {
        if (fn === client.rest.issues.listComments) return []
        if (fn === client.rest.pulls.listReviewComments) return state.reviewComments ?? []
        if (fn === client.rest.pulls.listReviews) return state.reviews ?? []
        if (fn === client.rest.pulls.listFiles) return state.files ?? []
        return []
      },
      rest: {
        issues: {
          listComments: () => {},
          async createComment(a: any) {
            calls.createComment.push(a)
            return { data: summaryData }
          },
          async updateComment(a: any) {
            calls.updateComment.push(a)
            return { data: summaryData }
          },
        },
        pulls: {
          listReviewComments: () => {},
          listReviews: () => {},
          listFiles: () => {},
          async get() {
            return { data: { head: { sha: "abc" } } }
          },
          async createReview(a: any) {
            calls.createReview.push(a)
            return { data: { id: 99 } }
          },
        },
      },
    }
    return { client: client as any, calls }
  }
  const target = { token: "t", owner: "o", repo: "r", prNumber: 7 }
  const engineFinding = (line?: number) =>
    makeFinding({
      severity: "warning",
      category: "sql_quality",
      title: "m: select-star",
      body: "avoid",
      file: "models/m.sql",
      model: "m",
      startLine: line,
      evidence: { tool: "altimate_core.check", result: {} },
      ruleKey: "q:select-star",
    })

  test("findings already on the PR are not re-posted, and with nothing new no review is added", async () => {
    const f = engineFinding(3)
    const env = buildEnvelope({ findings: [f], tier: "lite", mode: "comment" })
    const { client, calls } = fakeClient({
      // Only this bot's own comments count as already posted.
      reviewComments: [{ body: `⚠️ old\n\n${findingMarker(f.id)}`, user: { login: "altimate[bot]" } }],
      reviews: [
        {
          id: 5,
          body: "💬 Reviewed with comments — 1 warning (lite tier)",
          state: "COMMENTED",
          user: { type: "Bot", login: "altimate[bot]" },
        },
      ],
      summaryLogin: "altimate[bot]",
      files: [{ filename: "models/m.sql", patch: "@@ -1,3 +1,4 @@\n a\n b\n+c\n d" }],
    })
    const r = await postGitHubReview(env, target, client)
    expect(r.inlineSkippedAsPosted).toBe(1)
    expect(r.reviewSkipped).toBe(true)
    expect(calls.createReview).toHaveLength(0)
    expect(calls.createComment.length + calls.updateComment.length).toBe(1)
  })
})
