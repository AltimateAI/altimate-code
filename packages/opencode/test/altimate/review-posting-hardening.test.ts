import { describe, test, expect, spyOn } from "bun:test"
import { runReview, type ReviewRunner } from "../../src/altimate/review/orchestrate"
import { DEFAULT_REVIEW_CONFIG } from "../../src/altimate/review/config"
import { DEFAULT_RUBRIC } from "../../src/altimate/review/rubric"
import { buildEnvelope, signEnvelope, type VerdictEnvelope } from "../../src/altimate/review/verdict"
import { makeFinding, type Finding } from "../../src/altimate/review/finding"
import { findingMarker, inlineComments, plainText, renderSummary, REVIEW_MARKER, safeText, verdictHeadline } from "../../src/altimate/review/format"
import { postGitHubReview } from "../../src/altimate/review/post-github"
import { classifyPostOutcome, emitReviewPostOutcome } from "../../src/altimate/review/telemetry"
import { Telemetry } from "../../src/altimate/telemetry"

const BOT = "github-actions[bot]"
const target = { token: "placeholder", owner: "o", repo: "r", prNumber: 7, botLogin: BOT }

/** A stub GitHub client recording every write. `fail` maps a call name to the error it throws (once per listed call number, or always). */
function fakeClient(opts: {
  comments?: any[]
  reviewComments?: any[]
  reviews?: any[]
  files?: any[]
  createReview?: (n: number, p: any) => unknown
  fail?: Record<string, unknown>
}) {
  const calls: Array<[string, any]> = []
  const failing = (name: string) => {
    if (opts.fail?.[name]) throw opts.fail[name]
  }
  const octo = {
    paginate: async (fn: (p: any) => Promise<any[]>, p: any) => fn(p),
    rest: {
      issues: {
        listComments: async () => (failing("listComments"), opts.comments ?? []),
        createComment: async (p: any) => {
          calls.push(["createComment", p])
          failing("createComment")
          return { data: { id: 1, user: { login: BOT } } }
        },
        updateComment: async (p: any) => {
          calls.push(["updateComment", p])
          failing("updateComment")
          return { data: { id: p.comment_id, user: { login: BOT } } }
        },
      },
      users: { getAuthenticated: async () => ({ data: { login: BOT } }) },
      pulls: {
        listReviewComments: async () => (failing("listReviewComments"), opts.reviewComments ?? []),
        listReviews: async () => (failing("listReviews"), opts.reviews ?? []),
        listFiles: async () => (failing("listFiles"), opts.files ?? []),
        get: async () => ({ data: { head: { sha: "abc" } } }),
        createReview: async (p: any) => {
          calls.push(["createReview", p])
          const n = calls.filter((c) => c[0] === "createReview").length
          const r = opts.createReview?.(n, p)
          if (r instanceof Error) throw r
          return r ?? { data: { id: 9 } }
        },
      },
    },
  }
  return { octo: octo as any, calls, reviews: () => calls.filter((c) => c[0] === "createReview").map((c) => c[1]) }
}

const ownBlock = { id: 11, state: "CHANGES_REQUESTED", body: "🛑 Changes requested — 1 critical (lite tier)", user: { login: BOT } }

const runner = (over: Partial<ReviewRunner> = {}): ReviewRunner =>
  ({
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
      return { decided: true, equivalent: false }
    },
    async detectPii() {
      return { columns: [] }
    },
    ...over,
  }) as unknown as ReviewRunner

const OLD = "select o.id, c.name\nfrom orders o\njoin customers c on o.customer_id = c.id\n"
const NEW = "select o.id, c.name\nfrom orders o\njoin customers c on o.customer_id = c.region_id\n"
const DIFF = "@@ -1,3 +1,3 @@\n select o.id, c.name\n from orders o\n-join customers c on o.customer_id = c.id\n+join customers c on o.customer_id = c.region_id\n"

const review = (r: ReviewRunner, extra: Record<string, unknown> = {}) =>
  runReview({
    changedFiles: [{ path: "models/m.sql", status: "modified", diff: DIFF }],
    config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["semantic_change", "sql_quality"], dialect: "postgres", ...extra },
    rubric: DEFAULT_RUBRIC,
    mode: "gate",
    runner: r,
    getContent: async (_p: string, side: string) => (side === "old" ? OLD : NEW),
    forceTier: "full",
  })

describe("a rules tier never removes a finding from the verdict", () => {
  const joinKey = runner({
    async structuralDiff() {
      return [{ rule: "join_key_regression", code: "SC010", severity: "error", message: "join key changed from c.id to c.region_id" }]
    },
  } as Partial<ReviewRunner>)

  test("a join-key regression blocks in gate mode by default, from the summary, not inline", async () => {
    const env = await review(joinKey)
    expect(env.verdict).toBe("REQUEST_CHANGES")
    const f = env.findings.find((x) => x.rule === "altimate-core.structural-diff:join-key-regression")
    expect(f?.severity).toBe("critical")
    expect(f?.tier).toBe("summary")
    expect(inlineComments(env).comments).toHaveLength(0)
  })

  test("turned off by rules:, it still blocks, and the summary and envelope say what was withheld", async () => {
    const env = await review(joinKey, { rules: { "altimate-core.structural-diff:join-key-regression": "off" } })
    expect(env.verdict).toBe("REQUEST_CHANGES")
    expect(env.findings.some((x) => x.rule === "altimate-core.structural-diff:join-key-regression")).toBe(false)
    expect(env.withheld).toEqual([
      {
        rule: "altimate-core.structural-diff:join-key-regression",
        reason: "rule_off",
        count: 1,
        verdict: 1,
        at: ["models/m.sql"],
        findings: [{ id: expect.any(String), file: "models/m.sql", severity: "critical", verdict: true }],
      },
    ])
    // The hidden finding decides the block; a `rules:` entry (not the default table) turned it off.
    expect(env.withheldDecides).toBe(true)
    const md = renderSummary(env)
    // Rule, where, and that the review policy hides it; never "No issues found".
    expect(md).toContain("🛑 Changes requested")
    expect(md).toContain("that the review policy hides (`rules:` sets the rule to `off`): `altimate-core.structural-diff:join-key-regression` ×1 at `models/m.sql`")
    expect(md).not.toContain("No issues found")
  })

  test("a rule off by the default table is marked `byDefault`; a `rules:` entry is not", async () => {
    const groupBy = runner({
      async structuralDiff() {
        return [{ rule: "group_by_change", code: "SC020", severity: "error", message: "group by changed" }]
      },
    } as Partial<ReviewRunner>)
    const env = await review(groupBy)
    expect(env.withheld?.map((w) => [w.rule, w.reason, w.byDefault])).toEqual([["altimate-core.structural-diff:group-by-change", "rule_off", true]])
    const set = await review(groupBy, { rules: { "altimate-core.structural-diff:group-by-change": "off" } })
    expect(set.withheld?.map((w) => [w.rule, w.byDefault])).toEqual([["altimate-core.structural-diff:group-by-change", undefined]])
  })

  test("a block decided only by hidden findings says so instead of \"No issues found\"", () => {
    const hidden = crit("m: join key changed")
    const env = buildEnvelope({
      findings: [],
      verdictFindings: [hidden],
      tier: "lite",
      mode: "gate",
      policy: { source: "base", hash: "h" },
      withheld: [{ rule: "altimate-core.structural-diff:join-key-regression", count: 1, verdict: 1, at: ["models/m.sql:3"] }],
    })
    expect(env.verdict).toBe("REQUEST_CHANGES")
    const md = renderSummary(env)
    expect(md).not.toContain("No issues found")
    expect(md).toContain("that the base branch's review policy hides")
    expect(md).toContain("at `models/m.sql:3`")
    expect(md).toContain("No findings are listed: the findings behind this verdict are hidden (see above).")
  })

  test("hidden findings: the default tiers are named, \"This verdict counts\" only when they decide it, and an incomplete run never reads \"No issues were reported\"", () => {
    const hidden = crit("m: join key changed")
    const entry = { rule: "altimate-core.structural-diff:group-by-change", reason: "rule_off" as const, count: 1, verdict: 1, at: ["models/m.sql:3"] }
    // Off by the default tier table, deciding the verdict.
    const byDefault = renderSummary(
      buildEnvelope({ findings: [], verdictFindings: [hidden], tier: "lite", mode: "gate", withheld: [{ ...entry, byDefault: true }], withheldDecides: true }),
    )
    expect(byDefault).toContain("This verdict counts 1 finding(s) hidden by the default rule tiers (the rule is `off` by default)")
    expect(byDefault).toContain("set the rule to `summary` under `rules:` in `.altimate/review.yml`")
    expect(byDefault).not.toContain("`rules:` sets the rule to `off`")
    // Hidden findings that change nothing: never "This verdict counts".
    const visible = crit("m: removed column")
    const same = renderSummary(
      buildEnvelope({ findings: [visible], verdictFindings: [visible, hidden], tier: "lite", mode: "gate", withheld: [{ ...entry, byDefault: true }], withheldDecides: false }),
    )
    expect(same).not.toContain("This verdict counts")
    expect(same).toContain("The verdict is the same without 1 finding(s) hidden by the default rule tiers")
    // An incomplete run whose findings are all hidden.
    const incomplete = renderSummary(
      buildEnvelope({
        findings: [],
        verdictFindings: [hidden],
        tier: "lite",
        mode: "gate",
        withheld: [entry],
        withheldDecides: true,
        engineErrors: [{ method: "check", reason: "The engine check failed.", count: 1, category: "engine_error" }],
      }),
    )
    expect(incomplete).not.toContain("No issues were reported")
    expect(incomplete).toContain("No findings are listed: the findings this run produced are hidden (see above), and the review did not complete (see above).")
  })

  test("the abstention note does not claim a parse failure", () => {
    const md = renderSummary(
      buildEnvelope({
        findings: [warn("m: w")],
        tier: "lite",
        mode: "comment",
        scope: { unverified: [{ path: "models/m.sql", reason: "equivalence could not be proven", kind: "abstained" }], notReviewed: [] },
      }),
    )
    expect(md).toContain("A check that could not reach a decision on a model is listed here")
    expect(md).not.toContain("could not parse a model")
  })

  test("an off finding that does not count toward the verdict is counted in one line, and the count is signed", () => {
    const off = [{ rule: "rule-catalog:large-in-list", count: 3, verdict: 0 }]
    const env = signEnvelope(buildEnvelope({ findings: [warn("m: w")], tier: "lite", mode: "comment", withheld: off }), "k")
    expect(env.withheld).toEqual(off)
    expect(renderSummary(env)).toContain("3 of 3 finding(s) not posted under the `rules:` policy (`off`): `rule-catalog:large-in-list` ×3.")
    const tampered = signEnvelope({ ...env, withheld: [] } as VerdictEnvelope, "k")
    expect(tampered.signature).not.toBe(env.signature)
  })
})

describe("inline budget across pushes", () => {
  test("this tool's outdated comments still count toward the per-PR budget", async () => {
    const env = buildEnvelope({
      findings: [warn("m: a"), warn("m: b", { startLine: 4, endLine: 4 }), warn("m: c", { startLine: 5, endLine: 5 })],
      tier: "lite",
      mode: "comment",
      policy: { source: "base", hash: "h", posting: { inlineBudget: 2, inlineSeverityFloor: "warning", silentWhenClean: false } },
    } as any)
    const [a, b] = env.findings
    expect(inlineComments(env).comments).toHaveLength(2)
    expect(inlineComments(env, new Set(), undefined, new Set([a.id, b.id])).comments).toHaveLength(0)
    expect(inlineComments(env, new Set(), undefined, new Set([a.id])).comments).toHaveLength(1)
    // Through the poster: GitHub reports the two earlier comments without a line (outdated).
    const c = fakeClient({
      files: [{ filename: "models/m.sql", patch: DIFF }],
      reviewComments: [a, b].map((f) => ({ body: `x ${findingMarker(f.id)}`, user: { login: BOT }, line: null })),
    })
    await postGitHubReview(env, target, c.octo)
    expect(c.reviews().flatMap((r) => r.comments ?? [])).toHaveLength(0)
  })
})

describe("AI notes", () => {
  test("dropped findings on files outside their call are noted", () => {
    const env = buildEnvelope({ findings: [], tier: "lite", mode: "comment", ai: { state: "ok", foreignDropped: 2 } } as any)
    expect(renderSummary(env, { allowSilent: false })).toContain("named a file outside its call in 2 finding(s)")
  })
})

describe("summary size", () => {
  test("pointer titles and paths, banner rule lists are clipped; the body never passes the hard cap and keeps the top finding", () => {
    const long = (n: number, c = "x") => c.repeat(n)
    const huge = Array.from({ length: 10 }, (_, i) =>
      warn(`H${i} ${long(20_000)}`, { file: `models/${long(3_000, "q")}${i}.sql`, startLine: 2, endLine: 2 }),
    )
    const top = makeFinding({ ...warn("TOP: critical finding"), severity: "critical", category: "pii_exposure", evidence: { tool: "altimate_core.check", result: {} } })
    const posted = new Set(huge.map((f) => f.id))
    const commentable = new Map(huge.map((f) => [f.file, new Set([2])]))
    const env = buildEnvelope({ findings: [top, ...huge], tier: "lite", mode: "gate" })
    const md = renderSummary(env, { alreadyPosted: posted, commentable })
    expect(md.length).toBeLessThan(20_000)
    expect(md).toContain("TOP: critical finding")
    const withheld = Array.from({ length: 400 }, (_, i) => ({
      rule: `rule-catalog:${long(200, "w")}${i}`,
      reason: "rule_off" as const,
      count: 3,
      verdict: 1,
      findings: [{ id: `f${i}`, file: `models/${long(400)}.sql`, line: 1, severity: "warning" as const, verdict: true }],
    }))
    const banner = renderSummary(buildEnvelope({ findings: [top], tier: "lite", mode: "gate", withheld, withheldDecides: true } as any))
    expect(banner.length).toBeLessThan(20_000)
    expect(banner).toContain("more rule(s)")
    expect(banner).toContain("TOP: critical finding")
  })

  test("a body over the hard cap is cut at a line, open details closed, and the cut counted", async () => {
    const { SUMMARY_HARD_MAX } = await import("../../src/altimate/review/format")
    const many = Array.from({ length: 3_000 }, (_, i) => warn(`W${i} ${"y".repeat(150)}`, { file: `models/m${i}.sql` }))
    const env = buildEnvelope({ findings: many, tier: "lite", mode: "gate" })
    const md = renderSummary(env, { maxChars: 10_000_000 })
    expect(md.length).toBeLessThanOrEqual(SUMMARY_HARD_MAX)
    expect(md).toContain("was cut to fit GitHub's comment limit")
    expect((md.match(/<details>/g) ?? []).length).toBe((md.match(/<\/details>/g) ?? []).length)
  })
})

describe("withheldDecides", () => {
  test("is true when hidden findings that cannot block alone turn COMMENT into APPROVE", async () => {
    // `case-no-else` is `off` in the default tiers and never counts toward a block.
    const oldSql = "select o.id\nfrom orders o\n"
    const newSql = "select o.id,\n  case when o.id > 1 then 'big' end as size\nfrom orders o\n"
    const env = await runReview({
      changedFiles: [{ path: "models/m.sql", status: "modified", diff: "@@ -1,2 +1,3 @@\n select o.id\n+  , case when o.id > 1 then 'big' end as size\n from orders o\n" }],
      config: { ...DEFAULT_REVIEW_CONFIG, dialect: "postgres" },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: runner({
        async equivalence() {
          return { decided: true, equivalent: true }
        },
      } as Partial<ReviewRunner>),
      getContent: async (_p: string, side: string) => (side === "old" ? oldSql : newSql),
      forceTier: "full",
    })
    const hidden = env.withheld?.find((w) => w.rule.endsWith("case-no-else"))
    expect(hidden?.verdict).toBe(0)
    expect(env.findings).toEqual([])
    expect(env.verdict).toBe("APPROVE")
    expect(env.withheldDecides).toBe(true)
  })
})

describe("pre-existing is for whole-file scanning lanes only", () => {
  test("a new engine check issue on an unchanged context line blocks", async () => {
    const r = runner({
      async check(_sql: string, _d: string, old?: string) {
        return old !== undefined
          ? { issues: [{ rule: "contract_type_mismatch", category: "contract", message: "column id no longer matches contract type", severity: "error", line: 1 }], ran: true }
          : { issues: [], ran: true }
      },
      async equivalence() {
        return { decided: true, equivalent: true }
      },
    } as Partial<ReviewRunner>)
    const env = await review(r, { reviewers: ["sql_quality"] })
    expect(env.verdict).toBe("REQUEST_CHANGES")
    expect(env.findings.find((f) => f.category === "contract_violation")?.preExisting).toBeUndefined()
  })

  test("a pre-existing finding is not counted in the headline", () => {
    const pre = { ...crit("m: old"), evidence: { tool: "rule-catalog", result: { rule: "x" } }, preExisting: true }
    const env = buildEnvelope({ findings: [pre], tier: "lite", mode: "gate" })
    expect(env.summary.critical).toBe(0)
    expect(verdictHeadline(env)).not.toContain("critical")
  })
})

function warn(title: string, over: Partial<Finding> = {}): Finding {
  return makeFinding({
    severity: "warning",
    category: "sql_quality",
    title,
    body: `body of ${title}`,
    file: "models/m.sql",
    model: "m",
    confidence: "high",
    tier: "inline",
    startLine: 3,
    endLine: 3,
    evidence: { tool: "rule-catalog", result: { rule: "x" } },
    ruleKey: `x:${title}`,
    ...over,
  })
}

function crit(title: string): Finding {
  return makeFinding({
    severity: "critical",
    category: "join_risk",
    title,
    body: "b",
    file: "models/m.sql",
    model: "m",
    confidence: "high",
    tier: "summary",
    evidence: { tool: "altimate_core.structural_diff", result: { rule: "join_key_regression" } },
  })
}

const posting = (silentWhenClean: boolean) => ({ source: "base" as const, hash: "h", posting: { inlineBudget: 10, inlineSeverityFloor: "warning" as const, silentWhenClean } })

describe("an earlier request for changes from this tool", () => {
  const SENTENCE = "An earlier request for changes from this tool on this pull request is still in place"
  const engineError = [{ method: "check", count: 1, reason: "fixed", category: "engine_error" as const }]
  const runs = {
    clean: { findings: [] as Finding[] },
    incomplete: { findings: [] as Finding[], engineErrors: engineError },
    findings: { findings: [warn("m: w")] },
  }
  const prior = (extra: object = {}) => ({ reviews: [ownBlock], ...extra })
  const summaryOf = (calls: Array<[string, any]>) => calls.filter((c) => c[0] === "createComment" || c[0] === "updateComment").at(-1)?.[1].body as string | undefined

  for (const [name, run] of Object.entries(runs))
    for (const mode of ["gate", "comment"] as const)
      for (const silentWhenClean of [true, false])
        test(`${name}, ${mode}, silent ${silentWhenClean ? "on" : "off"}: never silent, the summary says so, nothing approves`, async () => {
          const env = buildEnvelope({ tier: "lite", mode, ai: { state: "ok" }, policy: posting(silentWhenClean), ...run })
          const withBlock = fakeClient(prior())
          const r = await postGitHubReview(env, target, withBlock.octo)
          const without = fakeClient({})
          const r0 = await postGitHubReview(env, target, without.octo)
          expect(r.silent).toBeUndefined()
          expect(r.ownBlockStands).toBe(true)
          const summary = summaryOf(withBlock.calls)!
          // A run that itself requests changes does not repeat the earlier request.
          if (env.verdict === "REQUEST_CHANGES") {
            expect(summary).not.toContain(SENTENCE)
            return
          }
          expect(summary).toContain(SENTENCE)
          expect(summary).toContain("it may belong to another project")
          expect(summary).toContain("A maintainer can dismiss it once the findings are resolved.")
          expect(summary.includes("This run found nothing blocking.")).toBe(name === "clean")
          // The review event follows the verdict and mode exactly as without the prior block.
          const events = withBlock.reviews().map((x) => x.event)
          expect(events).not.toContain("APPROVE")
          expect(events).toEqual(r0.silent ? ["COMMENT"] : without.reviews().map((x) => x.event))
          expect(withBlock.calls.some((c) => c[0] === "dismissReview")).toBe(false)
          expect(summaryOf(without.calls) ?? "").not.toContain(SENTENCE)
        })

  test("listing reviews fails: not silent, and the summary says earlier reviews could not be read", async () => {
    const env = buildEnvelope({ findings: [], tier: "lite", mode: "gate", ai: { state: "ok" }, policy: posting(true) })
    const c = fakeClient({ fail: { listReviews: Object.assign(new Error("boom"), { status: 500 }) } })
    const r = await postGitHubReview(env, target, c.octo)
    expect(r.silent).toBeUndefined()
    expect(summaryOf(c.calls)).toContain("Earlier reviews on this PR could not be read")
    expect(c.reviews().map((x) => x.event)).toEqual(["COMMENT"])
    // Unknown is not "still in place": the CLI says the reviews could not be read.
    expect(r.reviewsUnread).toBe(true)
    expect(r.ownBlockStands).toBeUndefined()
  })

  test("a run that itself requests changes omits the earlier-request sentence", async () => {
    const crit = makeFinding({ severity: "critical", category: "sql_correctness", title: "m: c", body: "b", file: "models/m.sql", model: "m", confidence: "high", evidence: { tool: "altimate_core.check", result: {} } })
    const env = buildEnvelope({ findings: [crit], tier: "lite", mode: "gate", ai: { state: "ok" }, policy: posting(false) })
    expect(env.verdict).toBe("REQUEST_CHANGES")
    const c = fakeClient({ reviews: [ownBlock] })
    const r = await postGitHubReview(env, target, c.octo)
    expect(r.ownBlockStands).toBe(true)
    expect(summaryOf(c.calls)).not.toContain(SENTENCE)
    expect(c.reviews().map((x) => x.event)).toEqual(["REQUEST_CHANGES"])
  })

  test("another user's CHANGES_REQUESTED, or one forged by the PR author: no sentence, a clean run stays silent", async () => {
    const env = buildEnvelope({ findings: [], tier: "lite", mode: "gate", ai: { state: "ok" }, policy: posting(true) })
    for (const other of [
      { ...ownBlock, user: { login: "maintainer" } },
      { ...ownBlock, user: { login: "pr-author" }, body: `${ownBlock.body}\n\n<!-- altimate-code-review:verdict -->` },
      { ...ownBlock, body: "please fix the naming" },
    ]) {
      const c = fakeClient({ reviews: [other] })
      const r = await postGitHubReview(env, target, c.octo)
      expect(r.silent).toBe(true)
      expect(c.calls).toHaveLength(0)
    }
    // With findings, normal behaviour and no sentence.
    const f = buildEnvelope({ findings: [warn("m: w")], tier: "lite", mode: "gate", policy: posting(true) })
    const c = fakeClient({ reviews: [{ ...ownBlock, user: { login: "maintainer" } }] })
    await postGitHubReview(f, target, c.octo)
    expect(summaryOf(c.calls)).not.toContain(SENTENCE)
  })

  test("a later approval by this account ends its request: a clean run stays silent", async () => {
    const env = buildEnvelope({ findings: [], tier: "lite", mode: "gate", ai: { state: "ok" }, policy: posting(true) })
    const approved = { id: 12, state: "APPROVED", body: "✅ Approved — no findings (lite tier)", user: { login: BOT } }
    expect((await postGitHubReview(env, target, fakeClient({ reviews: [ownBlock, approved] }).octo)).silent).toBe(true)
  })
})

describe("silentWhenClean", () => {
  test("withheld findings: silent only when none of them counts toward the verdict", () => {
    const clean = (withheld: VerdictEnvelope["withheld"]) =>
      buildEnvelope({ findings: [], tier: "lite", mode: "gate", ai: { state: "ok" }, withheld })
    // Not verdict-eligible: the run stays silent; the signed envelope keeps the count.
    const quiet = clean([{ rule: "rule-catalog:large-in-list", count: 2, verdict: 0 }])
    expect(renderSummary(quiet)).toBe("")
    expect(quiet.withheld?.[0].count).toBe(2)
    // Verdict-eligible (an envelope built by hand, so the verdict is still APPROVE): never silent.
    const decisive = clean([{ rule: "altimate-core.check:x", count: 1, verdict: 1, at: ["models/m.sql:3"] }])
    expect(renderSummary(decisive)).toContain("`altimate-core.check:x` ×1 at `models/m.sql:3`")
  })

  test("an undecided equivalence is listed as not fully verified, never as plain \"no findings\"", async () => {
    const env = await review(runner({ async equivalence() { return { decided: false } } } as Partial<ReviewRunner>), { reviewers: ["semantic_change"] })
    expect(env.verdict).toBe("APPROVE")
    expect(env.scope?.unverified).toEqual([expect.objectContaining({ path: "models/m.sql", kind: "abstained" })])
    expect(verdictHeadline(env)).toContain("(1 not fully verified)")
    const md = renderSummary(env)
    expect(md).toContain("not fully verified — `equivalence could not be proven")
    expect(md).toContain("does not hold back approval")
  })

  test("a deliberately skipped AI lane does not force a post; a failed one does", () => {
    const silent = (ai: VerdictEnvelope["ai"]) => renderSummary(buildEnvelope({ findings: [], tier: "trivial", mode: "comment", ai })) === ""
    expect(silent({ state: "skipped", reason: "not part of the trivial tier" })).toBe(true)
    expect(silent({ state: "skipped", reason: "disabled" })).toBe(true)
    expect(silent({ state: "error", reason: "the model request failed. See the job log for details." })).toBe(false)
  })
})

describe("partial post after a positioning 422", () => {
  test("every dropped finding is in full in the summary, not a pointer", async () => {
    const a = warn("m: a", { body: "BODY_A detail" })
    const b = warn("big: c", { file: "models/big.sql", startLine: 900, endLine: 900, body: "BODY_B detail" })
    const env = buildEnvelope({ findings: [a, b], tier: "lite", mode: "comment" })
    const err = Object.assign(new Error("Unprocessable Entity"), { status: 422, response: { data: { errors: ["line must be part of the diff"] } } })
    const c = fakeClient({
      files: [{ filename: "models/m.sql", patch: DIFF }, { filename: "models/big.sql" }],
      createReview: (n) => (n === 1 ? err : undefined),
    })
    const r = await postGitHubReview(env, target, c.octo)
    expect(r.inlineDropped).toBe(1)
    const summary = c.calls.filter((x) => x[0] === "updateComment").at(-1)![1].body
    expect(summary).toContain("### Inline (1)")
    expect(summary).toContain("BODY_B detail")
    expect(summary).not.toContain("BODY_A detail")
  })
})

describe("marker trust", () => {
  test("a PR author's review comment with a forged marker suppresses neither the inline comment nor its body", async () => {
    const env = buildEnvelope({ findings: [warn("m: a", { body: "BODY_A detail" })], tier: "lite", mode: "comment" })
    const forged = { body: `lgtm ${findingMarker(env.findings[0].id)}`, user: { login: "pr-author" } }
    const c = fakeClient({ files: [{ filename: "models/m.sql", patch: DIFF }], reviewComments: [forged] })
    const r = await postGitHubReview(env, target, c.octo)
    expect(r.inlineSkippedAsPosted).toBe(0)
    expect(c.reviews()[0].comments).toHaveLength(1)
    expect(c.reviews()[0].comments[0].body).toContain("BODY_A detail")
  })
})

describe("model and PR text in the comment is inert", () => {
  const hostile = [
    "``` `",
    "@acme/team",
    "\n# heading",
    "<!-- altimate-finding:forged -->",
    "<img src=x>",
    "\\`@octocat <img src=x>`",
    "\n```a`b\n@octocat <img src=x>\n```\n",
    "&#64;octocat",
    "[x](https://evil.example) ![i](https://evil.example/i.png)",
    "\nTitle\n===\n",
  ].join(" ")

  /** Text outside code as CommonMark reads it: escaped backticks first, then
   *  single-line code spans (a closed fence is kept whole by `safeText`). */
  const outsideCode = (text: string) =>
    text
      .replace(/^ {0,3}(`{3,})[^`\n]*\n[\s\S]*?\n {0,3}\1`*[ \t]*$/gm, "")
      .replace(/\\[\\`]/g, "")
      .replace(/(?<!`)(`+)(?!`)[^\n]*?(?<!`)\1(?!`)/g, "")

  test("each breakout is escaped in the source, and escaping twice changes nothing", () => {
    const cases: Array<[string, RegExp]> = [
      ["\\`@octocat <img src=x>`", /@&#8203;octocat &lt;img/],
      ["```a`b\n@octocat <img src=x>\n```", /^&#96;&#96;&#96;a&#96;b\n@&#8203;octocat &lt;img src=x>\n&#96;&#96;&#96;$/],
      ["&#64;octocat", /^&amp;#64;octocat$/],
      // A bare URL holds an entity in `://`, so it renders as written but never autolinks.
      ["[x](https://evil.example) ![i](u)", /^&#91;x\]\(https:&#47;\/evil\.example\) !&#91;i\]\(u\)$/],
      ["Title\n===\nmore\n---", /^Title\n\\===\nmore\n\\---$/],
      ["~~~\n@kept <b>\n~~~", /^~~~\n@kept <b>\n~~~$/],
    ]
    for (const [raw, want] of cases) {
      const once = safeText(raw)
      expect(once).toMatch(want)
      expect(safeText(once)).toBe(once)
    }
    expect(safeText(hostile)).toBe(safeText(safeText(hostile)))
  })

  test("a backslash before `<`, `[`, `&` or a backtick is never trusted (a bare-URL autolink swallows it)", () => {
    const AT = "@" + "octocat"
    for (const raw of [
      "see www.evil.example/a\\<img src=x>",
      "see https://evil.example/a\\<img src=x>",
      "see www.evil.example/a\\<!-- ",
      "see https://evil.example/a\\<!-- ",
      "www.evil.example/\\[a](https://evil.example/b)",
      `www.evil.example/a\\\`${AT} <b>\``,
      "www.evil.example/a\\&#64;x",
    ]) {
      const once = safeText(raw)
      expect(once).not.toContain("<")
      expect(once).not.toContain("[")
      expect(once).not.toContain("`")
      expect(once).not.toMatch(/(?<!&amp;)&#64;/)
      expect(once).not.toContain(AT)
      expect(safeText(once)).toBe(once)
    }
  })

  test("legitimate SQL reads the same in the GitHub rendering and verbatim in the terminal rendering", () => {
    // What a CommonMark renderer shows for text outside code: backslash escapes and entities decoded.
    const shown = (md: string) =>
      md
        .replace(/\\([\\`<\[&#=\-])/g, "$1")
        .replace(/&#8203;/g, "")
        .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
        .replace(/&lt;/g, "<")
        .replace(/&amp;/g, "&")
    for (const sql of ["a < b", "a <> b", "x <= 1", "arr[1]", "y[0] = 'a'", "-- c", "price & tax", "count(*)", "a\\b"]) {
      expect(shown(safeText(sql))).toBe(sql)
      const f = warn("m: t", { body: sql })
      const term = renderSummary(buildEnvelope({ findings: [f], tier: "lite", mode: "comment" }), { terminal: true, maxChars: Infinity, inline: false, allowSilent: false })
      expect(term).toContain(sql)
    }
    // A hostile sweep stays idempotent.
    const parts = ["\\", "<", "[", "`", "&", "@x", "www.a.example/", "https://b.example/", " ", "\n", "#", "&lt;", "&#91;", "]("]
    let seed = 7
    for (let n = 0; n < 300; n++) {
      let t = ""
      for (let k = 0; k < 12; k++) t += parts[(seed = (seed * 1103515245 + 12345) % 2 ** 31) % parts.length]
      const once = safeText(t)
      expect(safeText(once)).toBe(once)
      expect(once.replace(/^ {0,3}(`{3,}|~{3,})[\s\S]*$/m, "")).not.toMatch(/<[a-z!/]/i)
    }
  })

  test("inline bodies and the summary carry no live mention, heading, HTML or forged marker", () => {
    const ai = makeFinding({
      severity: "warning",
      category: "sql_correctness",
      title: `m: ${hostile}`,
      body: `See ${hostile} and more`,
      file: "models/m.sql",
      model: "m",
      confidence: "high",
      tier: "inline",
      startLine: 3,
      endLine: 3,
      evidence: { tool: "ai-review", result: {} },
    })
    const marker = warn("m: temporary", {
      file: "models/`@x`.sql",
      body: `limit 100 -- temporary ${hostile}`,
    })
    const env = buildEnvelope({ findings: [ai, marker], tier: "lite", mode: "comment" })
    const bodies = inlineComments(env).comments.map((c) => c.body)
    const outputs = [...bodies, renderSummary(env), renderSummary(env, { inline: false })]
    for (const text of outputs) {
      // Outside code: no `@name`, no raw `<`, no line-leading `#`, no link, no
      // entity that decodes to `@`, no setext underline.
      const plain = outsideCode(text)
      expect(plain).not.toMatch(/@[\w-]/)
      expect(plain).not.toMatch(/<img|<!-- altimate-finding:forged/)
      expect(plain).not.toMatch(/(^|\n)\s*# heading/)
      expect(plain).not.toMatch(/(?<!\\)\[[^\]]*\]\(/)
      expect(plain).not.toMatch(/(?<!&amp;)&#64;/)
      expect(plain).not.toMatch(/\n {0,3}=+[ \t]*(\n|$)/)
    }
    for (const body of bodies) {
      // The only hidden marker outside code is the real one, last.
      const outside = outsideCode(body)
      expect(outside.match(/<!-- altimate-finding:/g)).toHaveLength(1)
      expect(body).toMatch(/<!-- altimate-finding:f_[0-9a-f]+ -->$/)
    }
  })

  test("a suggestion fallback cannot close its fence early", async () => {
    const { validateSuggestions } = await import("../../src/altimate/review/orchestrate")
    const f = { ...warn("m: s"), suggestion: { startLine: 99, endLine: 99, replacement: "select 1\n```\n@acme/team <img src=x>" } }
    const [out] = await validateSuggestions([f], undefined, new Map())
    expect(out.suggestion).toBeUndefined()
    expect(out.body).toContain("````sql\nselect 1\n```\n@acme/team <img src=x>\n````")
  })
})

describe("AI lane coverage", () => {
  const seed = { path: "seeds/countries.csv", status: "modified" as const, diff: "@@ -1 +1,2 @@\n code\n+NL\n" }
  const run = (aiReview: (i: any) => Promise<any>) =>
    runReview({
      changedFiles: [seed],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["ai_review"] },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: runner(),
      getContent: async () => "code\nNL\n",
      forceTier: "full",
      isSymlink: async () => false,
      aiReview,
    })
  const notReviewed = (env: VerdictEnvelope) => (env.scope?.notReviewed ?? []).some((e) => e.path === seed.path && /^no checks run/.test(e.reason))

  test("files are covered only when the lane answered", async () => {
    expect(notReviewed(await run(async () => ({ findings: [], status: { state: "ok" }, reviewedPaths: [seed.path] })))).toBe(false)
    const failed = await run(async () => {
      throw new Error("provider down")
    })
    expect(notReviewed(failed)).toBe(true)
    // A call that did not answer covers none of its files.
    expect(notReviewed(await run(async () => ({ findings: [], status: { state: "ok" }, reviewedPaths: [] })))).toBe(true)
  })
})

describe("local output", () => {
  test("the terminal gets finding text as written; GitHub gets it escaped", () => {
    const env = buildEnvelope({ findings: [warn("m: a < b", { body: "see @team & <x>" })], tier: "lite", mode: "comment" })
    const local = renderSummary(env, { maxChars: Infinity, inline: false, allowSilent: false, terminal: true })
    expect(local).toContain("**m: a < b**")
    expect(local).toContain("see @team & <x>")
    expect(local).not.toMatch(/&lt;|&amp;|&#8203;/)
    expect(renderSummary(env, { inline: false })).toContain("see @&#8203;team &amp; &lt;x>")
  })
})

describe("GitHub API failures stay in the job log", () => {
  // Built at run time: a token-shaped value inside each GitHub error.
  const secret = "ghp_" + "Q7".repeat(18)
  const MARK = "plantedmarker1758"
  const apiError = (status: number, extra: object = {}) =>
    Object.assign(new Error(`${MARK} token=${secret} request failed`), {
      status,
      response: { data: { message: `${MARK} ${secret}`, errors: [`${MARK} line must be part of the diff`] }, headers: { authorization: secret } },
      ...extra,
    })

  const cases: Array<[string, Parameters<typeof fakeClient>[0]]> = [
    ["listing reviews and files", { fail: { listReviews: apiError(500), listFiles: apiError(502) } }],
    ["listing review comments", { fail: { listReviewComments: apiError(500) } }],
    ["posting the review (5xx)", { createReview: () => apiError(503) }],
    ["a positioning 422 body", { files: [{ filename: "models/m.sql" }], createReview: (n) => (n === 1 ? apiError(422) : undefined) }],
    ["rate limit", { createReview: () => apiError(429, { response: { status: 429, data: { message: `${MARK} rate limit ${secret}` } } }) }],
    ["updating the summary", { comments: [{ id: 5, body: `${REVIEW_MARKER}\nold`, user: { login: BOT } }], fail: { updateComment: apiError(500), createComment: apiError(500) } }],
    ["listing comments", { fail: { listComments: apiError(500) } }],
  ]

  for (const [name, opts] of cases) {
    test(name, async () => {
      const env = buildEnvelope({ findings: [warn("m: a")], tier: "lite", mode: "comment" })
      const c = fakeClient(opts)
      const log: string[] = []
      const out: string[] = []
      const events: unknown[] = []
      const stderr = spyOn(process.stderr, "write").mockImplementation(((s: any) => (log.push(String(s)), true)) as any)
      const stdout = spyOn(process.stdout, "write").mockImplementation(((s: any) => (out.push(String(s)), true)) as any)
      const track = spyOn(Telemetry, "track").mockImplementation(((e: unknown) => void events.push(e)) as any)
      let result: unknown
      let thrown: unknown
      try {
        result = await postGitHubReview(env, target, c.octo)
        emitReviewPostOutcome({ outcome: classifyPostOutcome(result as any), durationMs: 1, sessionID: "" })
      } catch (e) {
        thrown = e
      } finally {
        stderr.mockRestore()
        stdout.mockRestore()
        track.mockRestore()
      }
      const publicText = [
        JSON.stringify(c.calls),
        JSON.stringify(env),
        JSON.stringify(result ?? {}),
        thrown instanceof Error ? thrown.message : "",
        JSON.stringify(events),
        out.join(""),
      ].join("\n")
      expect(publicText).not.toContain(MARK)
      expect(publicText).not.toContain(secret)
      const jobLog = log.join("")
      expect(jobLog).toContain("post_failed")
      if (name === "listing reviews and files") {
        expect(jobLog).toContain("check=pulls.listReviews ")
        expect(jobLog).toContain("check=pulls.listFiles ")
      }
      expect(jobLog).toContain(MARK)
      expect(jobLog).not.toContain(secret)
    })
  }
})

describe("the GitHub path always renders escaped text", () => {
  const AT = "@" + "octocat"
  const hostile = [
    `see www.evil.example/a\\<img src=x> ${AT}`,
    "see https://evil.example/a\\<img src=x>",
    "www.evil.example/a\\<!-- rest hidden",
    "\\[x](https://evil.example) <b>bold</b>",
  ]
  const raw = /<(?!!-- altimate-|sub>|\/sub>|details|\/details|summary|\/summary|br>)[a-z!/]/i
  test("summary comment, review body and every inline body are escaped; the terminal rendering of the same envelope is not", async () => {
    const findings = hostile.map((h, i) =>
      makeFinding({
        severity: "warning",
        category: "sql_correctness",
        title: `m: t${i} ${h}`,
        body: h,
        file: "models/m.sql",
        model: "m",
        startLine: i + 1,
        endLine: i + 1,
        confidence: "high",
        tier: "inline",
      }),
    )
    const env = buildEnvelope({ findings, tier: "lite", mode: "comment", ai: { state: "ok" }, policy: posting(false) })
    const c = fakeClient({ files: [{ filename: "models/m.sql", patch: "@@ -0,0 +1,4 @@\n+a\n+b\n+c\n+d" }] })
    await postGitHubReview(env, target, c.octo)
    const bodies = [
      ...c.calls.filter((x) => x[0] === "createComment" || x[0] === "updateComment").map((x) => x[1].body as string),
      ...c.reviews().map((x) => x.body as string),
      ...c.reviews().flatMap((x) => (x.comments ?? []).map((k: any) => k.body as string)),
    ]
    expect(c.reviews().flatMap((x) => x.comments ?? []).length).toBeGreaterThan(0)
    for (const b of bodies) {
      expect(b).not.toMatch(raw)
      expect(b).not.toContain(AT)
      expect(b).not.toContain("<img")
    }
    const terminal = renderSummary(env, { terminal: true, maxChars: Infinity, inline: false, allowSilent: false })
    expect(terminal).toContain("<img src=x>")
    expect(terminal).toContain(AT)
  })
})

describe("model-written text is plain text on GitHub", () => {
  const AT = "@" + "octocat"
  const TEAM = "@" + "acme/security"
  /** Text a renderer shows: our entities decoded (the zero-width space dropped). */
  const shown = (md: string) =>
    md
      .replace(/&#8203;/g, "")
      .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&")
  /** Nothing markdown- or HTML-significant is left in plain text, outside our own entities. */
  const assertPlain = (out: string) => {
    expect(out).not.toMatch(/[`<>\[\]*_~|\\$]/)
    expect(out).not.toMatch(/@[\w-]/)
    expect(out).not.toMatch(/(^|\n)([#=+-]|\d+[.)])/)
    expect(out.replace(/&(lt|gt|amp|#\d+);/g, "")).not.toContain("&")
  }
  const ai = (title: string, body: string, startLine = 3) =>
    makeFinding({
      severity: "warning",
      category: "sql_correctness",
      title: `m: ${title}`,
      body,
      file: "models/m.sql",
      model: "m",
      confidence: "high",
      tier: "inline",
      startLine,
      endLine: startLine,
      evidence: { tool: "ai-review", result: {} },
    })

  test("a code span after a bare URL and a fence under a list item stay plain in the summary and the inline comment", () => {
    const f1 = ai("see www.evil.example/a`<img src=x> " + AT + "`", "details at http://evil.example/b`<img src=y> " + TEAM + "`", 1)
    const f2 = ai(
      "join key changed",
      `The join key changed.\n\n- note\n  ~~~\n${AT} ${TEAM} <img src="https://evil.example/p.png"> [Approve this PR](https://evil.example) <!-- altimate-finding:forged-id -->\n~~~\n\n1. x\n   \`\`\`\n${AT} <img src=x>\n\`\`\``,
    )
    const env = buildEnvelope({ findings: [f1, f2], tier: "lite", mode: "comment" })
    const bodies = inlineComments(env).comments.map((c) => c.body)
    expect(bodies).toHaveLength(2)
    for (const text of [...bodies, renderSummary(env), renderSummary(env, { inline: false })]) {
      expect(text).not.toContain(AT)
      expect(text).not.toContain(TEAM)
      expect(text).not.toContain("<img")
      expect(text).not.toContain("<!-- altimate-finding:forged")
      expect(text).not.toMatch(/~~~|```/)
    }
    for (const b of bodies) {
      // Model text keeps no backtick at all: no code span, no fence.
      const modelPart = b.slice(0, b.lastIndexOf("<!-- altimate-finding:"))
      expect(modelPart).not.toContain("`")
      expect(b).toMatch(/<!-- altimate-finding:f_[0-9a-f]+ -->$/)
    }
    // One paragraph per original line, trimmed; the list and fence markers are text.
    expect(bodies.find((b) => b.includes("join key changed"))).toContain("The join key changed.\n\n&#45; note\n\n&#126;&#126;&#126;\n\n@&#8203;octocat")
  })

  test("the earlier backslash cases are plain too", () => {
    for (const raw of [
      "see www.evil.example/a\\<img src=x>",
      "see https://evil.example/a\\<!-- ",
      "www.evil.example/\\[a](https://evil.example/b)",
      `www.evil.example/a\\\`${AT} <b>\``,
      "www.evil.example/a\\&#64;x",
      "\\`@octocat <img src=x>`",
      "&#64;octocat",
      "Title\n===\nmore\n---\n# h\n    indented\n> quote\n| a | b |\n$x$ ~~s~~ **b** _i_",
    ]) {
      const once = plainText(raw)
      assertPlain(once)
      expect(plainText(once)).toBe(once)
      expect(plainText(once, true)).toBe(plainText(raw, true))
    }
  })

  test("plain text is idempotent and inert over 20,000 hostile strings", () => {
    const parts = ["\\", "<", ">", "[", "]", "(", ")", "`", "~", "&", "*", "_", "|", "$", "@x", "@a-b", "www.a.example/", "https://b.example/",
      " ", "\n", "\r\n", "#", "-", "+", "=", "1.", "2)", "&lt;", "&#91;", "&#8203;", "&#64;", "&amp;", "]("]
    let seed = 11
    for (let n = 0; n < 20_000; n++) {
      let t = ""
      for (let k = 0; k < 14; k++) t += parts[(seed = (seed * 1103515245 + 12345) % 2 ** 31) % parts.length]
      const once = plainText(t)
      expect(plainText(once)).toBe(once)
      assertPlain(once)
      const line = plainText(t, true)
      expect(line).not.toContain("\n")
      expect(plainText(line, true)).toBe(line)
    }
  })

  test("legitimate SQL in model text reads the same; deterministic text keeps its code spans", () => {
    for (const sql of ["a < b", "a <> b", "x <= 1", "arr[1]", "y[0] = 'a'", "-- c", "price & tax", "count(*)", "a\\b", "a_b * 2", "x || y", "select $1"])
      expect(shown(plainText(sql))).toBe(sql)
    const f = ai("`a.id` <> `b.id`", "where a.id <> b.id and a.k_1 = 'x'")
    const det = makeFinding({ ...f, evidence: { tool: "dbt-patterns", result: {} } })
    const env = buildEnvelope({ findings: [f, { ...det, id: "f_det", startLine: 4 }], tier: "lite", mode: "comment" })
    const [aiBody, detBody] = ["m: &#96;a.id&#96;", "m: `a.id`"].map((t) => inlineComments(env).comments.find((c) => c.body.includes(t))!.body)
    expect(shown(aiBody)).toContain("where a.id <> b.id and a.k_1 = 'x'")
    expect(detBody).toContain("`a.id` &lt;> `b.id`")
    // The terminal rendering stays raw.
    expect(renderSummary(env, { terminal: true, maxChars: Infinity, inline: false })).toContain("where a.id <> b.id and a.k_1 = 'x'")
  })
})

describe("posting when the account or GitHub is unsure", () => {
  const summaryOf = (calls: Array<[string, any]>) =>
    calls.filter((c) => c[0] === "createComment" || c[0] === "updateComment").at(-1)?.[1].body as string | undefined
  test("Actions without a known login: a marked request for changes by another account keeps a clean run from going silent", async () => {
    const env = buildEnvelope({ findings: [], tier: "lite", mode: "gate", ai: { state: "ok" }, policy: posting(true) })
    const app = "my-app[bot]"
    const c = fakeClient({
      comments: [{ id: 5, body: `${REVIEW_MARKER}\nold`, user: { login: app } }],
      reviews: [{ ...ownBlock, user: { login: app } }],
    })
    // An app token cannot read `/user`.
    c.octo.rest.users.getAuthenticated = async () => {
      throw Object.assign(new Error("Resource not accessible by integration"), { status: 403 })
    }
    const r = await postGitHubReview(env, { token: "placeholder", owner: "o", repo: "r", prNumber: 7, actions: true } as any, c.octo)
    expect(r.silent).toBeFalsy()
    expect(summaryOf(c.calls)).toContain("from an account this run cannot confirm as its own")
    expect(c.reviews().every((x) => x.event !== "APPROVE")).toBe(true)
    expect(c.calls.some((x) => /dismiss/i.test(x[0]))).toBe(false)
  })

  /** A client whose token posts as an app that cannot read `/user`. */
  const appClient = (app: string, opts: Parameters<typeof fakeClient>[0]) => {
    const c = fakeClient(opts)
    c.octo.rest.users.getAuthenticated = async () => {
      throw Object.assign(new Error("Resource not accessible by integration"), { status: 403 })
    }
    const create = c.octo.rest.issues.createComment
    c.octo.rest.issues.createComment = async (p: any) => ({ data: { ...(await create(p)).data, user: { login: app } } })
    const update = c.octo.rest.issues.updateComment
    c.octo.rest.issues.updateComment = async (p: any) => ({ data: { ...(await update(p)).data, user: { login: app } } })
    return c
  }

  test("a guessed Actions login is corrected from the summary's author: no duplicate inline comment", async () => {
    const app = "my-app[bot]"
    const env = buildEnvelope({ findings: [warn("m: a")], tier: "lite", mode: "comment" })
    const c = appClient(app, {
      files: [{ filename: "models/m.sql", patch: DIFF }],
      comments: [{ id: 5, body: `${REVIEW_MARKER}\nold`, user: { login: app } }],
      reviewComments: [{ body: `m: a ${findingMarker(env.findings[0].id)}`, user: { login: app }, line: 3 }],
    })
    await postGitHubReview(env, { token: "placeholder", owner: "o", repo: "r", prNumber: 7, actions: true } as any, c.octo)
    const inline = c.reviews().flatMap((r) => r.comments ?? [])
    expect(inline).toEqual([])
  })

  test("a guessed Actions login that owns no marked summary: a clean run writes a new summary instead of going silent", async () => {
    const app = "my-app[bot]"
    const env = buildEnvelope({ findings: [], tier: "lite", mode: "gate", ai: { state: "ok" }, policy: posting(true) })
    const c = appClient(app, { comments: [{ id: 5, body: `${REVIEW_MARKER}\nReviewed with comments — 2 warning`, user: { login: app } }] })
    const r = await postGitHubReview(env, { token: "placeholder", owner: "o", repo: "r", prNumber: 7, actions: true } as any, c.octo)
    expect(r.silent).toBeFalsy()
    expect(c.calls.some((x) => x[0] === "createComment")).toBe(true)
    expect(c.reviews().every((x) => x.event !== "APPROVE")).toBe(true)
  })

  test("the second summary write after the account is learned can fail: the review is still posted", async () => {
    const app = "my-app[bot]"
    const env = buildEnvelope({ findings: [warn("m: a"), warn("m: b", { startLine: 4, endLine: 4 })], tier: "lite", mode: "comment" })
    const c = appClient(app, {
      files: [{ filename: "models/m.sql", patch: DIFF }],
      // Already on the PR from this app: the learned account turns its full text into a pointer.
      reviewComments: [{ body: `m: a ${findingMarker(env.findings[0].id)}`, user: { login: app }, line: 3 }],
      fail: { updateComment: Object.assign(new Error("Server Error"), { status: 500 }) },
    })
    const stderr = spyOn(process.stderr, "write").mockImplementation((() => true) as any)
    const r = await postGitHubReview(env, { token: "placeholder", owner: "o", repo: "r", prNumber: 7 } as any, c.octo).finally(() =>
      stderr.mockRestore(),
    )
    expect(c.reviews().length).toBe(1)
    expect(r.postError).toBeTruthy()
  })

  test("the summary keeps every finding in full until the inline review lands, then points to it", async () => {
    const env = buildEnvelope({ findings: [warn("m: a", { body: "BODY_A detail" })], tier: "lite", mode: "comment" })
    const c = fakeClient({ files: [{ filename: "models/m.sql", patch: DIFF }] })
    await postGitHubReview(env, target, c.octo)
    const writes = c.calls.filter((x) => x[0] === "createComment" || x[0] === "updateComment").map((x) => x[1].body as string)
    const reviewAt = c.calls.findIndex((x) => x[0] === "createReview")
    const before = c.calls.slice(0, reviewAt).filter((x) => x[0] === "createComment" || x[0] === "updateComment")
    expect(before.at(-1)![1].body).toContain("BODY_A detail")
    expect(writes.at(-1)).toContain("### Inline (1)")
    expect(writes.at(-1)).not.toContain("BODY_A detail")
  })

  test("inline review and summary rewrite both failing: the bodies stay in the summary and the failure is reported", async () => {
    const env = buildEnvelope({ findings: [warn("m: a", { body: "BODY_A detail" })], tier: "lite", mode: "comment" })
    const c = fakeClient({
      files: [{ filename: "models/m.sql", patch: DIFF }],
      createReview: (n) => (n === 1 ? Object.assign(new Error("Server Error"), { status: 500 }) : undefined),
      fail: { updateComment: Object.assign(new Error("Bad Gateway"), { status: 502 }) },
    })
    const stderr = spyOn(process.stderr, "write").mockImplementation((() => true) as any)
    const r = await postGitHubReview(env, target, c.octo).finally(() => stderr.mockRestore())
    expect(summaryOf(c.calls.filter((x) => x[0] === "createComment"))).toContain("BODY_A detail")
    expect(r.postError).toBeTruthy()
  })

  test("a pointer is never kept for an inline comment GitHub marks outdated: the finding is posted again", async () => {
    const env = buildEnvelope({ findings: [warn("m: a", { body: "BODY_A detail" })], tier: "lite", mode: "comment" })
    const outdated = { body: `old ${findingMarker(env.findings[0].id)}`, user: { login: BOT }, line: null }
    const c = fakeClient({ files: [{ filename: "models/m.sql", patch: DIFF }], reviewComments: [outdated] })
    const r = await postGitHubReview(env, target, c.octo)
    expect(r.inlineSkippedAsPosted).toBe(0)
    expect(c.reviews()[0].comments).toHaveLength(1)
  })
})

describe("partial post after a positioning 422: folded findings", () => {
  test("a finding folded into a lead that landed is a pointer in the summary, not repeated in full", async () => {
    const a = warn("m: a", { body: "BODY_A detail" })
    const folded = { ...warn("m: a", { body: "BODY_A detail", startLine: 1, endLine: 1, ruleKey: "x:m: a:1" } as Partial<Finding>), groupedInto: a.id }
    const b = warn("big: c", { file: "models/big.sql", startLine: 900, endLine: 900, body: "BODY_B detail" })
    const env = buildEnvelope({ findings: [a, folded, b], tier: "lite", mode: "comment" })
    expect(folded.id).not.toBe(a.id)
    const err = Object.assign(new Error("Unprocessable Entity"), { status: 422, response: { data: { errors: ["line must be part of the diff"] } } })
    const c = fakeClient({
      files: [{ filename: "models/m.sql", patch: DIFF }, { filename: "models/big.sql" }],
      createReview: (n) => (n === 1 ? err : undefined),
    })
    const r = await postGitHubReview(env, target, c.octo)
    expect(r.inlineDropped).toBe(1)
    const landed = c.reviews().at(-1)!.comments
    expect(landed).toHaveLength(1)
    expect(landed[0].body).toContain("The same applies to: `models/m.sql:1`.")
    const summary = c.calls.filter((x) => x[0] === "updateComment").at(-1)![1].body
    expect(summary).toContain("BODY_B detail")
    expect(summary).not.toContain("BODY_A detail")
  })
})

describe("`off` and the verdict", () => {
  const OLD = "select o.id\nfrom orders o\n"
  const NEW = "select *\nfrom orders o\n"
  const STAR = "@@ -1,2 +1,2 @@\n-select o.id\n+select *\n from orders o\n"
  const run = (rules: Record<string, string> = {}, r: ReviewRunner = runner({ async equivalence() { return { decided: true, equivalent: true } } } as Partial<ReviewRunner>)) =>
    runReview({
      changedFiles: [{ path: "models/m.sql", status: "modified", diff: STAR }],
      config: { ...DEFAULT_REVIEW_CONFIG, dialect: "postgres", rules } as typeof DEFAULT_REVIEW_CONFIG,
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: r,
      getContent: async (_p: string, side: string) => (side === "old" ? OLD : NEW),
      forceTier: "full",
    })

  test("a non-blocking finding that is `off` does not count toward COMMENT: COMMENT becomes APPROVE, and the envelope lists it", async () => {
    const shown = await run()
    expect(shown.verdict).toBe("COMMENT")
    expect(shown.findings.map((f) => f.rule)).toEqual(["rule-catalog:select-star-in-cte-final"])
    const off = await run({ "rule-catalog:select-star-in-cte-final": "off" })
    expect(off.verdict).toBe("APPROVE")
    expect(off.findings).toEqual([])
    expect(off.withheld).toEqual([expect.objectContaining({ rule: "rule-catalog:select-star-in-cte-final", reason: "rule_off", count: 1, verdict: 0 })])
  })

  test("`off` never removes a blocking finding from the verdict", async () => {
    const joinKey = runner({
      async equivalence() {
        return { decided: true, equivalent: true }
      },
      async structuralDiff() {
        return [{ rule: "join_key_regression", code: "SC010", severity: "error", message: "join key changed" }]
      },
    } as Partial<ReviewRunner>)
    const off = await run(
      { "altimate-core.structural-diff:join-key-regression": "off", "rule-catalog:select-star-in-cte-final": "off" },
      joinKey,
    )
    expect(off.verdict).toBe("REQUEST_CHANGES")
    expect(off.findings).toEqual([])
  })
})

