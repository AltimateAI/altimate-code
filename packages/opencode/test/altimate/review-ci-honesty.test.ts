import { describe, test, expect, spyOn } from "bun:test"
import { promises as fs } from "node:fs"
import path from "node:path"
import { tmpdir } from "node:os"
import { runReview, type ReviewRunner } from "../../src/altimate/review/orchestrate"
import { DEFAULT_REVIEW_CONFIG } from "../../src/altimate/review/config"
import { DEFAULT_RUBRIC } from "../../src/altimate/review/rubric"
import { makeFinding } from "../../src/altimate/review/finding"
import { aiTimeoutMs } from "../../src/altimate/review/ai-review"
import { coverageNotes, ledgerBlock, renderSummary } from "../../src/altimate/review/format"
import { prContextFromEnv } from "../../src/altimate/review/run"
import { buildEnvelope, signEnvelope, verifyEnvelope, VerdictEnvelope } from "../../src/altimate/review/verdict"

/**
 * The PR comment must be honest about what was checked: a manifest-backed run
 * is not "lint-only" because one finding was undecidable, the advisory AI lane
 * never fails silently, and the PR's title/description reach the intent check.
 */

const runner: ReviewRunner = {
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
    // Undecidable → the semantic lane emits a `degraded` finding.
    return { decided: false }
  },
  async detectPii() {
    return { columns: [] }
  },
} as ReviewRunner

const modified = [{ path: "models/marts/m.sql", status: "modified" as const, diff: "-select 1 as id\n+select 2 as id\n" }]
const content = async (_f: string, side: "old" | "new") => (side === "old" ? "select 1 as id" : "select 2 as id")

function review(extra: Partial<Parameters<typeof runReview>[0]> = {}) {
  return runReview({
    changedFiles: modified,
    config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["semantic_change", "ai_review"] },
    rubric: DEFAULT_RUBRIC,
    mode: "comment",
    runner,
    getContent: content,
    getCompiled: content,
    generatedAt: "2026-11-12T00:00:00Z",
    ...extra,
  })
}

describe("lint-only banner", () => {
  test("undecidable equivalence on a manifest-backed run goes to the ledger, not lint-only", async () => {
    const env = await review()
    expect(env.findings.some((f) => f.rule === "altimate-core.equivalence:undecided")).toBe(false)
    expect(env.summary.degraded).toBe(false)
    expect(env.scope?.notReviewed?.some((n) => n.reason.startsWith("equivalence could not be proven"))).toBe(true)
    expect(renderSummary(env)).not.toContain("Lint-only run")
  })

  test("no manifest for the changed models is still lint-only", async () => {
    const env = await review({
      runner: {
        ...runner,
        async impact() {
          return { hasManifest: false, severity: "UNKNOWN", directCount: 0, transitiveCount: 0, testCount: 0 }
        },
      } as ReviewRunner,
    })
    expect(env.summary.degraded).toBe(true)
    expect(renderSummary(env)).toContain("Lint-only run")
  })
})

describe("advisory AI lane status", () => {
  test("disabled lane is reported as skipped with the reason", async () => {
    const env = await review({ aiDisabledReason: "disabled by --no-ai" })
    expect(env.ai).toEqual({ state: "skipped", reason: "disabled by --no-ai" })
    expect(coverageNotes(env).join("\n")).toContain("Advisory AI review skipped: disabled by --no-ai")
  })

  test("lane outside the tier is reported as skipped", async () => {
    const env = await review({ config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["semantic_change"] } })
    expect(env.ai?.state).toBe("skipped")
    expect(env.ai?.reason).toContain("tier")
  })

  test("a timeout is surfaced, signed, and never blocks", async () => {
    const env = await review({
      isSymlink: async () => false,
      aiReview: async () => ({ findings: [], status: { state: "timeout", reason: "no answer within 75 s", durationMs: 75000 } }),
    })
    expect(env.ai?.state).toBe("timeout")
    expect(verifyEnvelope(env)).toBe(true)
    expect(renderSummary(env)).toContain("Advisory AI review timed out: no answer within 75 s")
  })

  test("a throwing lane becomes an error status instead of vanishing", async () => {
    const env = await review({
      isSymlink: async () => false,
      aiReview: async () => {
        throw new Error("provider exploded")
      },
    })
    // Fixed text: the provider's message is in the job log only.
    expect(env.ai).toEqual({ state: "error", reason: "the model request failed. See the job log for details." })
  })

  test("a successful lane is ok, its model goes in the footer, and the model selector is passed through", async () => {
    let sawModel: string | undefined
    const env = await review({
      aiModel: "anthropic/claude-sonnet-5-5",
      isSymlink: async () => false,
      aiReview: async (input) => {
        sawModel = input.model
        return {
          findings: [
            makeFinding({
              severity: "critical",
              category: "semantic_change",
              title: "m: intent mismatch",
              body: "x",
              file: "models/marts/m.sql",
              model: "m",
              confidence: "medium",
              evidence: { tool: "ai-review", result: {} },
              ruleKey: "ai:t",
            }),
          ],
          status: { state: "ok", model: "anthropic/claude-sonnet-5-5", durationMs: 1200 },
        }
      },
    })
    expect(sawModel).toBe("anthropic/claude-sonnet-5-5")
    expect(env.ai?.state).toBe("ok")
    // Clamped: the AI lane never blocks.
    expect(env.findings.find((f) => f.evidence?.tool === "ai-review")?.severity).toBe("warning")
    expect(renderSummary(env)).toContain("AI `anthropic/claude-sonnet-5-5`")
    expect(coverageNotes(env).join("\n")).not.toContain("Advisory AI review")
  })

  test("legacy lanes returning a bare findings array still work", async () => {
    const env = await review({ aiReview: async () => [], isSymlink: async () => false })
    expect(env.ai?.state).toBe("ok")
  })

  test("timeout scales with the prompt and is capped", () => {
    expect(aiTimeoutMs(0)).toBe(60_000)
    expect(aiTimeoutMs(30_000)).toBe(75_000)
    expect(aiTimeoutMs(10_000_000)).toBe(300_000)
  })
})

describe("PR title and description reach the intent check", () => {
  test("GitHub: read from the pull_request event", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "review-event-"))
    const ev = path.join(dir, "event.json")
    await fs.writeFile(ev, JSON.stringify({ pull_request: { title: "Add fct_orders", body: "## Spec\n- grain: order_id" } }))
    expect(await prContextFromEnv({ GITHUB_EVENT_PATH: ev })).toEqual({
      prTitle: "Add fct_orders",
      prBody: "## Spec\n- grain: order_id",
    })
  })

  test("GitLab: read from the merge-request variables", async () => {
    expect(
      await prContextFromEnv({ CI_MERGE_REQUEST_TITLE: "Fix grain", CI_MERGE_REQUEST_DESCRIPTION: "dedupe on id" }),
    ).toEqual({ prTitle: "Fix grain", prBody: "dedupe on id" })
  })

  test("outside a PR run there is no context", async () => {
    expect(await prContextFromEnv({})).toEqual({ prTitle: undefined, prBody: undefined })
  })

  test("the context is forwarded to the AI lane", async () => {
    let seen: { prTitle?: string; prBody?: string } = {}
    await review({
      prTitle: "Add fct_orders",
      prBody: "grain: order_id",
      isSymlink: async () => false,
      aiReview: async (input) => {
        seen = { prTitle: input.prTitle, prBody: input.prBody }
        return []
      },
    })
    expect(seen).toEqual({ prTitle: "Add fct_orders", prBody: "grain: order_id" })
  })
})

describe("an AI-lane error reaches the comment as fixed text, its message only the job log", () => {
  test("credentials in the provider's error are in neither the envelope nor the comment", async () => {
    // Fake credentials built at runtime so secret scanners don't flag the fixture.
    const pass = ["s3cret", "Pass"].join("")
    const marker = ["ai", "marker", String(Date.now())].join("-")
    // The marker comes first: nothing after a credential is logged.
    const err = new Error(`request failed (${marker}) for https://alice:${pass}@proxy.example.com/v1 and more`)
    const logged: string[] = []
    const stderr = spyOn(process.stderr, "write").mockImplementation(((chunk: any) => {
      logged.push(String(chunk))
      return true
    }) as any)
    let env
    try {
      env = await review({
        isSymlink: async () => false,
        aiReview: async () => {
          throw err
        },
      })
    } finally {
      stderr.mockRestore()
    }
    expect(env.ai).toEqual({ state: "error", reason: "the model request failed. See the job log for details." })
    const published = JSON.stringify(env) + renderSummary(env)
    expect(published).not.toContain(marker)
    expect(published).not.toContain(pass)
    // The job log carries the detail, masked.
    const line = logged.find((l) => l.startsWith("altimate review: ai_error check=request:"))
    expect(line).toContain(marker)
    expect(line).not.toContain(pass)
    expect(line).toContain("(rest withheld after a masked value)")
    expect(line).not.toContain("and more")
  })
})

describe("unverified models are listed per reason", () => {
  test("a model missing the head compile and one missing the base compile get their own lines", async () => {
    const env = await review()
    const notes = coverageNotes({
      ...env,
      scope: {
        ...env.scope,
        unverified: [
          { path: "models/a.sql", reason: "no compiled SQL for the base (compile the base into target-base)" },
          { path: "models/b.sql", reason: "no compiled SQL for the head (run dbt compile)" },
        ],
      },
    } as any)
    expect(notes.find((n) => n.includes("models/a.sql"))).toContain("for the base")
    expect(notes.find((n) => n.includes("models/b.sql"))).toContain("for the head")
    expect(notes.find((n) => n.includes("models/a.sql"))).not.toContain("models/b.sql")
  })
})

describe("silent clean runs", () => {
  const clean = (silentWhenClean?: boolean) =>
    buildEnvelope({
      findings: [],
      tier: "lite",
      mode: "comment",
      policy:
        silentWhenClean === undefined
          ? undefined
          : { source: "base", hash: "h", posting: { inlineBudget: 10, inlineSeverityFloor: "warning", silentWhenClean } },
    })

  test("a clean run renders nothing by default and under silentWhenClean", () => {
    expect(renderSummary(clean())).toBe("")
    expect(renderSummary(clean(true))).toBe("")
  })

  test("without silentWhenClean a clean run keeps the old text", () => {
    expect(renderSummary(clean(false))).toContain("No issues found in the changed dbt models.")
  })

  test("a clean run with something to report about coverage is not silent", () => {
    const env = buildEnvelope({
      findings: [],
      tier: "lite",
      mode: "comment",
      ai: { state: "timeout", reason: "no answer within 75 s" },
    })
    expect(renderSummary(env)).toContain("Advisory AI review timed out")
  })

  test("the posting policy is part of the signed envelope", () => {
    const quiet = signEnvelope(clean(true), "k")
    expect(quiet.policy?.posting?.silentWhenClean).toBe(true)
    expect(verifyEnvelope(quiet, "k")).toBe(true)
    const tampered = { ...quiet, policy: { ...quiet.policy!, posting: { ...quiet.policy!.posting!, inlineBudget: 50 } } }
    expect(verifyEnvelope(tampered, "k")).toBe(false)
  })

  test("rendering does not change the envelope", () => {
    const env = clean(true)
    const before = JSON.stringify(env)
    renderSummary(env)
    expect(JSON.stringify(env)).toBe(before)
  })
})

describe("coverage ledger: what the review did not look at", () => {
  const seedRunner = { ...runner, async manifestAvailable() { return true } } as ReviewRunner

  test("excluded, non-dbt, out-of-root and untouched files are listed with their reasons", async () => {
    const env = await runReview({
      changedFiles: [
        { path: "models/legacy/old.sql", status: "modified", diff: "+select 1\n" },
        { path: "README.md", status: "modified", diff: "+docs\n" },
        { path: "seeds/countries.csv", status: "modified", diff: "+fr,France\n" },
        { path: "analyses/explore.sql", status: "modified", diff: "+select 1\n" },
      ],
      config: DEFAULT_REVIEW_CONFIG,
      rubric: { ...DEFAULT_RUBRIC, exclusions: { ...DEFAULT_RUBRIC.exclusions, excludeGlobs: ["models/legacy/**"] } },
      mode: "comment",
      runner: seedRunner,
      getContent: content,
      forceTier: "trivial",
      scope: { notReviewed: [{ path: "other_project/models/x.sql", reason: "outside the dbt project (analytics)" }] },
    })
    const reasons = Object.fromEntries(env.scope!.notReviewed!.map((e) => [e.path, e.reason]))
    expect(reasons).toEqual({
      "other_project/models/x.sql": "outside the dbt project (analytics)",
      "models/legacy/old.sql": "excluded by glob models/legacy/**",
      "README.md": "not a dbt file (extension or generated path)",
      "analyses/explore.sql": "not a dbt model/macro/test/yml/seed file",
      "seeds/countries.csv": "no checks run for seed files at the trivial tier",
    })
    const md = renderSummary(env)
    expect(md).toContain("<details><summary>Not reviewed: 5 file(s)</summary>")
    expect(md).toContain("excluded by glob models/legacy/\\*\\* (1):")
    expect(md).toContain("- `README.md`")
  })

  test("a run without a manifest says so for each model", async () => {
    const env = await review({
      runner: {
        ...runner,
        async manifestAvailable() {
          return false
        },
        async impact() {
          return { hasManifest: false, severity: "SAFE", directCount: 0, transitiveCount: 0, testCount: 0 }
        },
      } as ReviewRunner,
    })
    expect(env.scope!.notReviewed).toContainEqual({
      path: "models/marts/m.sql",
      reason: "no dbt manifest: lineage, config and graph checks skipped",
    })
  })

  test("no manifest note when the runner cannot tell", async () => {
    const env = await review()
    expect((env.scope?.notReviewed ?? []).filter((n) => n.reason.includes("manifest"))).toEqual([])
  })

  test("the ledger replaces the count lines and caps the list", () => {
    const paths = Array.from({ length: 40 }, (_, i) => `other/f${i}.sql`)
    const env = {
      ...signEnvelope(buildEnvelope({ findings: [], tier: "lite", mode: "comment" })),
      scope: {
        outOfScopeFiles: 40,
        notReviewed: paths.map((path) => ({ path, reason: "outside the dbt project (.)" })),
      },
    }
    // The ledger is its own block, after the findings (`ledgerBlock`).
    const notes = [...coverageNotes(env), ...ledgerBlock(env)].join("\n")
    expect(notes).not.toContain("changed file(s) outside the dbt project were not reviewed")
    expect(notes).toContain("Not reviewed: 40 file(s)")
    expect(notes).toContain("- `other/f29.sql`")
    expect(notes).not.toContain("- `other/f30.sql`")
    expect(notes).toContain("… and 10 more")
  })

  test("moved files in the ledger keep the folder-level config hint", () => {
    const env = {
      ...signEnvelope(buildEnvelope({ findings: [], tier: "lite", mode: "comment" })),
      scope: {
        movedUnchangedFiles: 1,
        notReviewed: [{ path: "models/new_home/m.sql", reason: "moved without edits; not re-reviewed" }],
      },
    }
    const notes = [...coverageNotes(env), ...ledgerBlock(env)].join("\n")
    expect(notes).not.toContain("their SQL was not re-reviewed")
    expect(notes).toContain("moved without edits; not re-reviewed (1):\n- `models/new_home/m.sql`\n\nFolder-level config")
    expect(notes).toContain("`+schema`, `+materialized`")
  })

  test("envelopes from older releases without a ledger still parse and keep the count line", () => {
    const env = VerdictEnvelope.parse({
      ...buildEnvelope({ findings: [], tier: "lite", mode: "comment" }),
      scope: { outOfScopeFiles: 2 },
    })
    // No ledger is added by the parse (an added default would break the signature).
    expect(env.scope!.notReviewed).toBeUndefined()
    expect(coverageNotes(env).join("\n")).toContain("2 changed file(s) outside the dbt project were not reviewed")
  })
})

describe("the Not reviewed ledger and the summary budget", () => {
  const { makeFinding } = require("../../src/altimate/review/finding")
  const crit = makeFinding({
    severity: "critical",
    category: "lineage_breakage",
    title: "fct_orders: removed column `customer_id` still read downstream",
    body: "The column is read by 3 models.",
    file: "models/marts/fct_orders.sql",
    confidence: "high",
    tier: "summary",
    rule: "altimate-core.column-lineage:removed-columns",
  } as any)
  for (const repeat of [2, 3, 6])
    test(`a long ledger (${repeat}x directory) never pushes out the deciding finding; paths are clipped`, () => {
      const dir = "docs/" + "very-long-documentation-directory-name/".repeat(repeat)
      const notReviewed = Array.from({ length: 60 }, (_, i) => ({ path: `${dir}page-${i}-with-a-descriptive-file-name.md`, reason: "not a dbt file (extension or generated path)" }))
      const env = buildEnvelope({ findings: [crit], tier: "full", mode: "gate", ai: { state: "ok" }, scope: { notReviewed, outOfScopeFiles: 60 } } as any)
      const md = renderSummary(env, { maxChars: 5000 })
      expect(md).toContain("removed column")
      expect(md).not.toMatch(/more finding\(s\) not shown/)
      expect(md).toContain("<details><summary>Not reviewed: 60 file(s)</summary>")
      expect(md.indexOf("removed column")).toBeLessThan(md.indexOf("Not reviewed: 60"))
      expect(md.length).toBeLessThan(5200)
      for (const line of md.split("\n").filter((l) => l.startsWith("- `docs/"))) expect(line.length).toBeLessThan(110)
    })
})

describe("the envelope does not depend on the order of the changed files", () => {
  test("scope.notReviewed and tierReasons are the same for every order", async () => {
    const files = [
      { path: "README.md", status: "modified" as const, diff: "+x\n" },
      { path: "docs/z.md", status: "modified" as const, diff: "+x\n" },
      { path: "analyses/explore.sql", status: "modified" as const, diff: "+select 1\n" },
      { path: "models/legacy/old.sql", status: "modified" as const, diff: "+select 1\n" },
      { path: "models/marts/a.sql", status: "modified" as const, diff: "+select 2 as id\n" },
      { path: "models/marts/b.sql", status: "modified" as const, diff: "+select 2 as id\n" },
      { path: "models/schema.yml", status: "modified" as const, diff: "+version: 2\n" },
      { path: "seeds/countries.csv", status: "modified" as const, diff: "+a,b\n" },
    ]
    const run = (order: typeof files) =>
      runReview({
        changedFiles: order,
        config: DEFAULT_REVIEW_CONFIG,
        rubric: { ...DEFAULT_RUBRIC, exclusions: { ...DEFAULT_RUBRIC.exclusions, excludeGlobs: ["models/legacy/**"] } },
        mode: "comment",
        runner,
        getContent: content,
        explainTier: true,
        scope: {
          notReviewed: [
            { path: "other/y.sql", reason: "outside the dbt project (analytics)" },
            { path: "other/b.sql", reason: "outside the dbt project (analytics)" },
          ],
        },
      } as any)
    const seen = new Set<string>()
    for (const perm of [files, [...files].reverse(), [3, 0, 6, 1, 7, 2, 5, 4].map((i) => files[i])]) {
      const env = await run(perm)
      seen.add(JSON.stringify([env.scope?.notReviewed, env.tierReasons]))
    }
    expect(seen.size).toBe(1)
  })
})
