// The not-posted rule list (rules-off.ts): on files the AI lane reviewed, listed rule types are
// hidden like a rule set to `off`, never from the verdict, and every hidden finding is listed in
// the signed envelope. No network: the AI lane is a stub.
import { describe, test, expect, spyOn, afterEach, mock } from "bun:test"
import { writeFileSync } from "fs"
import path from "path"
import { tmpdir } from "../fixture/fixture"
import { NOISY_RULES_OFF, RULES_OFF_FILE_ENV, hiddenByRulesOff, resolveRulesOff } from "../../src/altimate/review/rules-off"
import { DEFAULT_RULE_TIERS } from "../../src/altimate/review/rule-tiers"
import { resolveAiSwitches } from "../../src/altimate/review/ai-switches"
import { makeFinding, normalizeRuleId, type Finding } from "../../src/altimate/review/finding"
import { runReview, type ReviewRunner } from "../../src/altimate/review/orchestrate"
import { DEFAULT_REVIEW_CONFIG, ReviewConfig } from "../../src/altimate/review/config"
import { DEFAULT_RUBRIC, type Rubric } from "../../src/altimate/review/rubric"
import { renderSummary } from "../../src/altimate/review/format"
import type { AiReviewInput, AiReviewResult } from "../../src/altimate/review/ai-review"

afterEach(() => mock.restore())

const ENGINE_PREFIXES = ["altimate-core.", "impact-analysis:", "dbt.manifest:", "data.diff:", "schema.detect-pii:"]

/** The ids taken off the list (decided with the product owner): engine ids, engine PII ids, and
 *  the summary tier's "kept for a real catch" ids. `rule-catalog:select-pii-columns` went back on
 *  after the folded-branch review (no true positive). */
const REMOVED = [
  "altimate-core.classify-pii:exposes",
  "altimate-core.lexical:op-json-arrow1",
  "altimate-core.lexical:op-pg-cast",
  "altimate-core.structural-diff:removed-predicate",
  "altimate-core.structural-diff:union-added",
  "dbt-patterns:hardcoded-date",
  "dbt-patterns:self-join",
  "rule-catalog:count-star-with-left-join",
  "rule-catalog:distinct-and-group-by",
  "rule-catalog:hardcoded-year-filter",
  "rule-catalog:join-on-cast",
  "rule-catalog:multiple-left-joins",
  "rule-catalog:select-now-column",
  "rule-catalog:union-not-all",
  "rule-catalog:union-select-star",
  "rule-catalog:unqualified-column-multi-table",
  "rule-catalog:where-1-eq-1",
]

describe("the not-posted list", () => {
  test("pins the exact ids: no engine rule, no engine PII rule, no summary-tier rule kept for a real catch", () => {
    expect([...NOISY_RULES_OFF]).toEqual([
      "dbt-patterns:leading-wildcard",
      "dbt-patterns:multi-count-distinct",
      "dbt-patterns:partition-function",
      "rule-catalog:adapter-call",
      "rule-catalog:bq-datetime-vs-timestamp",
      "rule-catalog:cast-chain",
      "rule-catalog:count-distinct-large",
      "rule-catalog:dateadd-from-now",
      "rule-catalog:datediff-arg-order",
      "rule-catalog:full-outer-join",
      "rule-catalog:lateral-join",
      "rule-catalog:nested-case",
      "rule-catalog:now-in-filter",
      "rule-catalog:ref-to-source-table",
      "rule-catalog:regexp-heavy",
      // The catalog's PII name match fired on nearly every input with no true positive;
      // engine PII findings are never on the list.
      "rule-catalog:select-pii-columns",
      "rule-catalog:select-star-in-cte-final",
      "rule-catalog:staging-as-table",
      "rule-catalog:where-cast-column",
    ])
    const summaryTier = Object.entries(DEFAULT_RULE_TIERS)
      .filter(([, t]) => t === "summary")
      .map(([r]) => r)
    for (const id of NOISY_RULES_OFF) {
      expect(ENGINE_PREFIXES.some((p) => id.startsWith(p))).toBe(false)
      if (id !== "rule-catalog:select-pii-columns") expect(id).not.toMatch(/pii/)
      expect(summaryTier).not.toContain(id)
      expect(normalizeRuleId(id)).toBe(id)
    }
    for (const id of REMOVED) expect(NOISY_RULES_OFF).not.toContain(id)
  })

  test("resolveRulesOff: the shipped list by default, none when the switch is off, `ai.rulesOn` takes ids back in either spelling", () => {
    const cfg = ReviewConfig.parse({ ai: { rulesOn: ["rule_catalog:full_outer_join"] } })
    const r = resolveRulesOff(cfg, { rulesOff: true }, {})!
    expect(r.source).toBe("default")
    expect(r.ids.has("rule-catalog:full-outer-join")).toBe(false)
    expect(r.ids.size).toBe(NOISY_RULES_OFF.length - 1)
    expect(resolveRulesOff(DEFAULT_REVIEW_CONFIG, { rulesOff: false }, {})).toBeUndefined()
  })

  test("the switch follows the base rule: an unrecognised env or config value is off, with a warning", () => {
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true)
    expect(resolveAiSwitches({ ai: true }, { ALTIMATE_REVIEW_RULES_OFF: "maybe" }).rulesOff).toBe(false)
    expect(resolveAiSwitches(ReviewConfig.parse({ ai: { rulesOff: "sometimes" } }), {}).rulesOff).toBe(false)
    expect(resolveAiSwitches({ ai: true }, { ALTIMATE_REVIEW_RULES_OFF: "0" }).rulesOff).toBe(false)
    expect(resolveAiSwitches({ ai: true }, {}).rulesOff).toBe(true)
    const log = stderr.mock.calls.map((c) => String(c[0])).join("")
    expect(log).toContain("ALTIMATE_REVIEW_RULES_OFF has an unrecognised value, so it is off")
    expect(log).not.toContain("maybe")
  })

  test("ALTIMATE_REVIEW_RULES_OFF_FILE replaces the list from a file outside the checkout; a file that cannot be used hides none", async () => {
    await using tmp = await tmpdir()
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true)
    const good = path.join(tmp.path, "off.json")
    writeFileSync(good, JSON.stringify(["rule-catalog:bq-select-star-replace"]))
    const r = resolveRulesOff(DEFAULT_REVIEW_CONFIG, { rulesOff: true }, { [RULES_OFF_FILE_ENV]: good })!
    expect(r).toEqual({ ids: new Set(["rule-catalog:bq-select-star-replace"]), source: "file" })
    const notList = path.join(tmp.path, "bad.json")
    writeFileSync(notList, JSON.stringify({ a: 1 }))
    for (const file of ["relative/off.json", path.join(tmp.path, "missing.json"), notList]) {
      const bad = resolveRulesOff(DEFAULT_REVIEW_CONFIG, { rulesOff: true }, { [RULES_OFF_FILE_ENV]: file })!
      expect(bad.ids.size).toBe(0)
      expect(bad.error).toBe("the not-posted rule list file could not be used; every rule finding is posted. See the job log for details.")
    }
    expect(stderr.mock.calls.map((c) => String(c[0])).join("")).toContain("check=rules_off_file")
  })

  test("hiddenByRulesOff never hides a critical, an AI finding or an unlisted rule", () => {
    const ids = new Set(["rule-catalog:now-in-filter"])
    const f = (over: Partial<Parameters<typeof makeFinding>[0]>): Finding =>
      makeFinding({
        severity: "warning",
        category: "sql_correctness",
        title: "m: now() in a filter",
        body: "b",
        file: "models/m.sql",
        evidence: { tool: "rule-catalog", result: { rule: "now-in-filter" } },
        ...over,
      })
    expect(hiddenByRulesOff(f({}), ids)).toBe(true)
    expect(hiddenByRulesOff(f({ severity: "critical" }), ids)).toBe(false)
    expect(hiddenByRulesOff(f({ evidence: { tool: "ai-review", result: {} }, rule: "rule-catalog:now-in-filter" }), ids)).toBe(false)
    expect(hiddenByRulesOff(f({ evidence: { tool: "rule-catalog", result: { rule: "union-not-all" } } }), ids)).toBe(false)
    expect(hiddenByRulesOff(f({}), undefined)).toBe(false)
  })
})

// --- orchestrator -----------------------------------------------------------------------------

const runner = (issues: unknown[] = []): ReviewRunner =>
  ({
    async impact() {
      return { hasManifest: true, severity: "SAFE", directCount: 0, transitiveCount: 0, testCount: 0 }
    },
    async grade() {
      return { grade: "B" }
    },
    async check() {
      return { issues, ran: true }
    },
    async equivalence() {
      return { decided: true, equivalent: true }
    },
    async detectPii() {
      return { columns: [] }
    },
  }) as unknown as ReviewRunner

/** Two listed suggestions (leading-wildcard, full-outer-join) and an unlisted one (bq-select-star-replace). */
const NOISY_SQL = [
  "with orders as (",
  "  select * from {{ ref('stg_orders') }}",
  "),",
  "final as (",
  "  select o.order_id, o.amount from orders o full outer join payments p on o.order_id = p.order_id where o.note like '%x'",
  ")",
  "select * from final",
].join("\n")
/** Two listed warnings (now-in-filter, dateadd-from-now) and an unlisted suggestion. */
const CLOCK_SQL = [
  "select id from {{ ref('a') }}",
  "where created_at >= dateadd(day, -7, current_date)",
  "and updated_at < current_timestamp",
].join("\n")

const file = (p: string, sql: string) => ({
  path: p,
  status: "modified" as const,
  diff: `@@ -1 +1,${sql.split("\n").length} @@\n-select 1\n+${sql.split("\n").join("\n+")}\n`,
})

type LaneStub = (input: AiReviewInput) => Promise<AiReviewResult>
const laneOk =
  (reviewed?: string[]): LaneStub =>
  async (input) => ({ findings: [], status: { state: "ok", model: "fake/m" }, reviewedPaths: reviewed ?? input.files.map((f) => f.path) })

async function review(
  files: Array<[string, string]>,
  opts: { lane?: LaneStub | null; rubric?: Rubric; issues?: unknown[]; mode?: "gate" | "comment"; rulesOff?: boolean } = {},
) {
  const content = new Map(files)
  return runReview({
    changedFiles: files.map(([p, sql]) => file(p, sql)),
    config: { ...DEFAULT_REVIEW_CONFIG },
    rubric: opts.rubric ?? DEFAULT_RUBRIC,
    mode: opts.mode ?? "comment",
    runner: runner(opts.issues),
    forceTier: "full",
    getContent: async (p, side) => (side === "old" ? "select 1" : content.get(p)),
    getCompiled: async (p, side) => (side === "old" ? "select 1" : content.get(p)),
    generatedAt: "2026-12-04T00:00:00Z",
    ...(opts.lane === null ? {} : { aiReview: opts.lane ?? laneOk(), isSymlink: async () => false }),
    ...(opts.rulesOff === false ? {} : { rulesOff: resolveRulesOff(DEFAULT_REVIEW_CONFIG, { rulesOff: true }, {}) }),
  })
}

const rules = (fs: Array<{ rule?: string }>) => fs.map((f) => f.rule).sort()

describe("orchestrator: listed rules behave like `off` on AI-reviewed files", () => {
  test("hidden from posting, listed in full in the envelope with reason `not_posted`, counted per rule in the comment", async () => {
    const env = await review([["models/marts/m.sql", NOISY_SQL]])
    expect(rules(env.findings)).toEqual(["rule-catalog:bq-select-star-replace"])
    const notPosted = (env.withheld ?? []).filter((w) => w.reason === "not_posted")
    expect(notPosted.map((w) => w.rule)).toEqual(["dbt-patterns:leading-wildcard", "rule-catalog:full-outer-join"])
    for (const w of notPosted) {
      expect(w.count).toBe(1)
      expect(w.verdict).toBe(0)
      expect(w.findings).toEqual([{ id: expect.any(String), file: "models/marts/m.sql", line: 5, severity: "suggestion", verdict: false }])
    }
    expect(env.ai?.notPosted).toEqual({ source: "default", rules: [...NOISY_RULES_OFF].sort() })
    // Never the verdict or the tally: both are those of a run without the list.
    const without = await review([["models/marts/m.sql", NOISY_SQL]], { rulesOff: false })
    expect([env.verdict, env.idealVerdict, env.summary]).toEqual([without.verdict, without.idealVerdict, without.summary])
    expect(env.summary.suggestion).toBe(3)
    const md = renderSummary(env)
    expect(md).toContain(
      "2 of 3 finding(s) not posted: on the not-posted rule list, on files the advisory AI review covered: `dbt-patterns:leading-wildcard` ×1, `rule-catalog:full-outer-join` ×1.",
    )
  })

  test("a file the model saw cut to fit: everything is posted there, and the note names it", async () => {
    const all = ["dbt-patterns:leading-wildcard", "rule-catalog:bq-select-star-replace", "rule-catalog:full-outer-join"]
    const env = await review([["models/marts/m.sql", NOISY_SQL]], {
      lane: async (input) => ({
        findings: [],
        status: { state: "ok", model: "fake/m", truncated: ["models/marts/m.sql"] },
        reviewedPaths: input.files.map((f) => f.path),
      }),
    })
    expect(rules(env.findings)).toEqual(all)
    expect(env.withheld?.some((w) => w.reason === "not_posted")).toBeFalsy()
    expect(renderSummary(env)).toContain("The advisory AI saw 1 file(s) cut to fit its input")
  })

  test("a file the lane did not review, a failed lane and a skipped lane: everything is posted", async () => {
    const all = ["dbt-patterns:leading-wildcard", "rule-catalog:bq-select-star-replace", "rule-catalog:full-outer-join"]
    expect(rules((await review([["models/marts/m.sql", NOISY_SQL]], { lane: laneOk([]) })).findings)).toEqual(all)
    const failed = await review([["models/marts/m.sql", NOISY_SQL]], {
      lane: async () => ({ findings: [], status: { state: "error", reason: "the model request failed. See the job log." } }),
    })
    expect(rules(failed.findings)).toEqual(all)
    expect(failed.withheld?.some((w) => w.reason === "not_posted")).toBeFalsy()
    expect(rules((await review([["models/marts/m.sql", NOISY_SQL]], { lane: null })).findings)).toEqual(all)
  })

  test("verdict and tally are those of a run without the list; verdict-eligible hidden findings are named next to a shown critical", async () => {
    // The two listed clock warnings block under this rubric (three warnings with the unlisted
    // engine one), and an engine critical is shown at the same time.
    const rubric: Rubric = { ...DEFAULT_RUBRIC, blockingRules: ["now-in-filter", "dateadd-from-now"] }
    const crit = { rule: "contract-column-dropped", severity: "error", category: "contract", message: "contract column dropped", line: 1 }
    const files: Array<[string, string]> = [
      ["models/marts/a.sql", CLOCK_SQL],
      ["models/marts/b.sql", CLOCK_SQL],
    ]
    const on = await review(files, { rubric, issues: [crit], mode: "gate" })
    const off = await review(files, { rubric, issues: [crit], mode: "gate", rulesOff: false })
    expect(on.verdict).toBe(off.verdict)
    expect(on.idealVerdict).toBe(off.idealVerdict)
    expect(on.summary).toEqual(off.summary)
    expect(on.verdict).toBe("REQUEST_CHANGES")
    expect(on.findings.some((f) => f.severity === "critical")).toBe(true)
    expect(on.findings.some((f) => f.rule === "rule-catalog:now-in-filter")).toBe(false)
    const md = renderSummary(on)
    // Every hidden verdict-eligible finding by rule and file:line, although a critical is posted.
    expect(md).toContain(
      // The shown criticals decide the block; the hidden warnings do not change it.
      "The verdict is the same without 4 finding(s) on the not-posted rule list, not posted on files the advisory AI review covered: " +
        "`rule-catalog:dateadd-from-now` ×2 at `models/marts/a.sql:2`, `models/marts/b.sql:2`; " +
        "`rule-catalog:now-in-filter` ×2 at `models/marts/a.sql:2`, `models/marts/b.sql:2`.",
    )
    expect(md).toContain("add the rule to `ai.rulesOn` to post it")
    // The headline counts what the reader can find: posted plus the named hidden ones.
    const named = (on.withheld ?? []).reduce((n, w) => n + w.verdict, 0)
    const postedWarnings = on.findings.filter((f) => f.severity === "warning").length
    expect(on.summary.warning).toBe(postedWarnings + named)
  })

  test("only hidden suggestions: COMMENT as without the list, and the comment never says no issues were found", async () => {
    const only = "select id from {{ ref('a') }} a full outer join {{ ref('b') }} b on a.id = b.id"
    const env = await review([["models/marts/m.sql", only]])
    const without = await review([["models/marts/m.sql", only]], { rulesOff: false })
    expect(env.findings).toHaveLength(0)
    expect(env.verdict).toBe(without.verdict)
    expect(env.verdict).toBe("COMMENT")
    const md = renderSummary(env)
    expect(md).not.toContain("No issues found")
    expect(md).toContain("No findings are listed")
  })

  test("a list file that cannot be used: every finding is posted and the comment says so in fixed text", async () => {
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true)
    const env = await runReview({
      changedFiles: [file("models/marts/m.sql", NOISY_SQL)],
      config: { ...DEFAULT_REVIEW_CONFIG },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: runner(),
      forceTier: "full",
      getContent: async (_p, side) => (side === "old" ? "select 1" : NOISY_SQL),
      getCompiled: async (_p, side) => (side === "old" ? "select 1" : NOISY_SQL),
      isSymlink: async () => false,
      aiReview: laneOk(),
      rulesOff: resolveRulesOff(DEFAULT_REVIEW_CONFIG, { rulesOff: true }, { [RULES_OFF_FILE_ENV]: "/nonexistent-dir-x/off.json" }),
    })
    expect(env.findings).toHaveLength(3)
    expect(env.ai?.notPosted?.error).toBeDefined()
    const md = renderSummary(env)
    expect(md).toContain("The not-posted rule list file could not be used; every rule finding is posted. See the job log for details.")
    expect(md).not.toContain("nonexistent-dir-x")
    expect(stderr.mock.calls.map((c) => String(c[0])).join("")).toContain("check=rules_off_file")
  })
})

describe("model-written text is masked before it is posted or signed", () => {
  test("a credential the model echoes in an AI finding reaches neither the comment nor the envelope", async () => {
    const bearer = "Bearer " + "eyJ" + "a".repeat(20) + "." + "b".repeat(24) + "." + "c".repeat(20)
    const url = "postgres://svc:" + "pw" + "9".repeat(12) + "@db.internal/prod"
    const { makeFinding } = await import("../../src/altimate/review/finding")
    const ai = makeFinding({
      severity: "warning",
      category: "sql_correctness",
      title: `m: hard-coded ${bearer}`,
      body: `The model connects with ${url} and sends ${bearer}.`,
      file: "models/marts/m.sql",
      startLine: 2,
      confidence: "medium",
      evidence: { tool: "ai-review", result: {} },
      suggestion: { startLine: 2, endLine: 2, replacement: `select '${bearer}' as t` },
    } as any)
    const env = await review([["models/marts/m.sql", "select 1 as id\nselect 2"]], {
      lane: async (input) => ({ findings: [ai], status: { state: "ok", model: "fake/m" }, reviewedPaths: input.files.map((f) => f.path) }),
    })
    const posted = env.findings.find((f) => f.evidence?.tool === "ai-review")!
    expect(posted).toBeDefined()
    expect(posted.suggestion).toBeUndefined()
    const all = JSON.stringify(env) + renderSummary(env, { maxChars: Infinity })
    expect(all).not.toContain("a".repeat(20))
    expect(all).not.toContain("9".repeat(12))
  })
})

describe("a context card that cannot be built", () => {
  test("is a fixed note in the AI status; the lane still runs", async () => {
    const stderr = spyOn(process.stderr, "write").mockImplementation((() => true) as any)
    const env = await runReview({
      changedFiles: [file("models/marts/m.sql", "select 1 as id")],
      config: { ...DEFAULT_REVIEW_CONFIG },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: { ...runner(), modelCard: async () => Promise.reject(new Error("card exploded")) } as ReviewRunner,
      forceTier: "full",
      getContent: async (_p: string, side: string) => (side === "old" ? "select 1" : "select 1 as id"),
      getCompiled: async (_p: string, side: string) => (side === "old" ? "select 1" : "select 1 as id"),
      isSymlink: async () => false,
      aiReview: laneOk(),
      aiContextCard: true,
    } as any).finally(() => stderr.mockRestore())
    expect(env.ai?.state).toBe("ok")
    expect(env.ai?.cardsFailed).toBe(1)
    expect(renderSummary(env, { allowSilent: false })).toContain("1 dbt context card(s) could not be built")
    expect(JSON.stringify(env)).not.toContain("card exploded")
  })
})
