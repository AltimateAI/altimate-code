import { describe, test, expect } from "bun:test"
import {
  anchorByEvidence,
  foldConsumerDuplicates,
  markPreExisting,
  scanDiffLines,
  walkDiffLines,
  isCatalogPortability,
  isSuppressiblePortability,
  runReview,
  validateSuggestions,
  type ReviewRunner,
} from "../../src/altimate/review/orchestrate"
import { DEFAULT_REVIEW_CONFIG } from "../../src/altimate/review/config"
import { DEFAULT_RUBRIC } from "../../src/altimate/review/rubric"
import { makeFinding, mergeRepeats, type Finding } from "../../src/altimate/review/finding"
import {
  BODY_MAX_CHARS,
  clampBody,
  commentableLines,
  findingMarker,
  inlineComments,
  postedFindingIds,
  renderSummary,
  REVIEW_MARKER,
  SUMMARY_BUDGET_CHARS,
} from "../../src/altimate/review/format"
import { buildEnvelope } from "../../src/altimate/review/verdict"
import { verdictHeadline } from "../../src/altimate/review/format"
import { evaluateCatalog } from "../../src/altimate/review/rule-catalog"
import { detectModelPatterns } from "../../src/altimate/review/dbt-patterns"
import { classifyPostOutcome } from "../../src/altimate/review/telemetry"
import { postGitHubReview } from "../../src/altimate/review/post-github"
import { shouldSuppressPortability } from "../../src/altimate/review/run"
import { scopeToProject } from "../../src/altimate/review/diff-filter"
import { DEFAULT_RULE_TIERS, ruleTier, type RuleTier } from "../../src/altimate/review/rule-tiers"

/**
 * The PR comment must stay readable: inline comments land on real lines of the
 * PR's file and are not re-posted on every push, a rule repeated across many
 * models is one bullet, the comment has a size budget, and cross-engine
 * portability advice is dropped for a single-engine project.
 */

/** An inline-eligible finding: inline-tier rule at the default severity floor. */
const inlineFinding = (over: Partial<Parameters<typeof makeFinding>[0]> = {}): Finding =>
  finding({ tier: "inline", severity: "warning", ...over })

function finding(over: Partial<Parameters<typeof makeFinding>[0]> = {}): Finding {
  return makeFinding({
    severity: "suggestion",
    category: "test_coverage",
    title: "m: new model has no uniqueness/grain test",
    body: "Add a unique or unique_combination_of_columns test.",
    file: "models/m.sql",
    model: "m",
    confidence: "high",
    evidence: { tool: "test-coverage", result: {} },
    ...over,
  })
}

const DIFF = [
  "diff --git a/models/m.sql b/models/m.sql",
  "--- a/models/m.sql",
  "+++ b/models/m.sql",
  "@@ -1,4 +1,5 @@",
  " select",
  "   id",
  "-  , old_col",
  "+  , new_col",
  "+  , other_col",
  "",
  " from src",
].join("\n")

describe("inline anchors", () => {
  test("commentable lines are the head-side added and context lines inside hunks", () => {
    // 1 select, 2 id, 3 new_col, 4 other_col, 5 blank context, 6 from src
    expect([...commentableLines(DIFF)].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6])
    expect(commentableLines(undefined).size).toBe(0)
  })

  test("an added SQL line starting with `++` still counts; headers outside hunks do not", () => {
    const d = "--- a/x.sql\n+++ b/x.sql\n@@ -0,0 +1,2 @@\n+select 1\n++ 1 as weird\n"
    expect([...commentableLines(d)].sort()).toEqual([1, 2])
  })

  test("a deleted file has no commentable line; a pure rename without a patch has none either", () => {
    const deleted = "diff --git a/models/old.sql b/models/old.sql\n--- a/models/old.sql\n+++ /dev/null\n@@ -1,3 +0,0 @@\n-select\n-  id\n-from src\n"
    expect(commentableLines(deleted).size).toBe(0)
    expect(commentableLines("@@ -1,3 +0,0 @@\n-select\n-  id\n-from src").size).toBe(0)
    // GitHub lists a pure rename with no `patch` field.
    expect(commentableLines(undefined).size).toBe(0)
  })

  test("a line outside the diff is not posted inline but keeps its location in the envelope", () => {
    const inDiff = inlineFinding({ startLine: 3, endLine: 3, title: "m: a" })
    const outside = inlineFinding({ startLine: 40, endLine: 40, title: "m: b" })
    const env = buildEnvelope({ findings: [inDiff, outside], tier: "lite", mode: "comment" })
    const commentable = new Map([["models/m.sql", commentableLines(DIFF)]])
    expect(inlineComments(env, new Set(), commentable).comments.map((c) => c.line)).toEqual([3])
    // Without diff information every line is attempted (the 422 fallback covers it).
    expect(inlineComments(env).comments.map((c) => c.line)).toEqual([3, 40])
    expect(env.findings.find((f) => f.title === "m: b")!.startLine).toBe(40)
    expect(renderSummary(env, { maxChars: Infinity })).toContain("`models/m.sql:40`")
  })

  test("engine lint on compiled SQL never anchors to the raw file", async () => {
    const runner = {
      async impact() {
        return { hasManifest: true, severity: "SAFE", directCount: 0, transitiveCount: 0, testCount: 0 }
      },
      async grade() {
        return { grade: "B" }
      },
      async check() {
        return { issues: [{ rule: "select-star", message: "avoid select *", severity: "warning", line: 2 }], ran: true }
      },
      async equivalence() {
        return { decided: true, equivalent: true }
      },
      async detectPii() {
        return { columns: [] }
      },
    } as ReviewRunner
    const env = await runReview({
      changedFiles: [{ path: "models/m.sql", status: "added", diff: "@@ -0,0 +1,3 @@\n+{{ config() }}\n+select *\n+from {{ ref('a') }}\n" }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["sql_quality"] },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner,
      getContent: async () => "{{ config() }}\nselect *\nfrom {{ ref('a') }}\n",
      getCompiled: async () => "\n\n\nselect *\nfrom db.a\n",
    })
    const f = env.findings.find((x) => x.evidence?.tool === "altimate_core.check")
    expect(f).toBeDefined()
    expect(f!.startLine).toBeUndefined()
  })
})

describe("inline dedup across pushes", () => {
  test("inline bodies carry the finding fingerprint, which ignores the line", () => {
    const a = finding({ startLine: 3, severity: "warning", tier: "inline" })
    const moved = finding({ startLine: 9, severity: "warning", tier: "inline" })
    expect(a.id).toBe(moved.id)
    const env = buildEnvelope({ findings: [a], tier: "lite", mode: "comment" })
    expect(inlineComments(env).comments[0].body).toContain(findingMarker(a.id))
  })

  test("findings already commented on the PR are not posted again", () => {
    const a = finding({ startLine: 3, title: "m: a", severity: "warning", tier: "inline" })
    const b = finding({ startLine: 4, title: "m: b", severity: "warning", tier: "inline" })
    const env = buildEnvelope({ findings: [a, b], tier: "lite", mode: "comment" })
    const posted = postedFindingIds(["🛑 old\n\n" + findingMarker(a.id), null, "human comment"])
    expect([...posted]).toEqual([a.id])
    expect(inlineComments(env, posted).comments.map((c) => c.line)).toEqual([4])
  })

  test("only the trailing marker of a bot comment counts, not one echoed inside its body", () => {
    const a = finding({ startLine: 3, title: "m: a" })
    const b = finding({ startLine: 4, title: "m: b" })
    // `b`'s body quotes PR text that carries `a`'s marker; only `b`'s trailing marker counts.
    const echoed = `🛑 **m: b**\n\nThe SQL reads \`${findingMarker(a.id)}\` here.\n\n${findingMarker(b.id)}\n`
    expect([...postedFindingIds([echoed])]).toEqual([b.id])
  })

  test("a skipped repeat review counts as a full post in telemetry", () => {
    expect(classifyPostOutcome({ inlineFellBack: false, reviewSkipped: true })).toBe("full")
    expect(classifyPostOutcome({ inlineFellBack: false })).toBe("partial")
  })
})

describe("summary grouping and budget", () => {
  test("the same rule on three or more models is one bullet listing the models", () => {
    const fs = ["a", "b", "c", "d"].map((m) =>
      finding({ model: m, file: `models/${m}.sql`, title: `${m}: new model has no uniqueness/grain test` }),
    )
    const md = renderSummary(buildEnvelope({ findings: fs, tier: "lite", mode: "comment" }))
    expect(md.match(/no uniqueness\/grain test/g)?.length).toBe(1)
    expect(md).toContain("4 findings across 4 model(s): `a`, `b`, `c`, `d`")
  })

  test("two occurrences group; a single one stays its own bullet", () => {
    const fs = ["a", "b"].map((m) => finding({ model: m, file: `models/${m}.sql`, title: `${m}: new model has no uniqueness/grain test` }))
    const md = renderSummary(buildEnvelope({ findings: fs, tier: "lite", mode: "comment" }))
    expect(md).toContain("2 findings across 2 model(s)")
    const one = renderSummary(buildEnvelope({ findings: fs.slice(0, 1), tier: "lite", mode: "comment" }))
    expect(one).toContain("a: new model has no uniqueness/grain test")
  })

  test("several findings of one rule on the same model are not collapsed", () => {
    const fs = ["a_id", "b_id", "c_id"].map((c) =>
      finding({ model: "m", file: "models/m.sql", title: `m: grain column \`${c}\` lacks not_null`, category: "test_coverage" }),
    )
    const md = renderSummary(buildEnvelope({ findings: fs, tier: "lite", mode: "comment" }))
    expect(md).not.toContain("findings across")
    for (const c of ["a_id", "b_id", "c_id"]) expect(md).toContain(c)
  })

  test("backticked column names do not split a group", () => {
    const fs = ["a", "b", "c"].map((m) =>
      finding({ model: m, file: `models/${m}.sql`, title: `${m}: grain column \`${m}_id\` lacks not_null`, category: "test_coverage" }),
    )
    const md = renderSummary(buildEnvelope({ findings: fs, tier: "lite", mode: "comment" }))
    expect(md).toContain("3 findings across 3 model(s)")
  })

  test("one rule with different messages per model is not merged into the first message", () => {
    const fs = [
      ["a", "ILIKE"],
      ["b", "QUALIFY"],
      ["c", "IFF"],
    ].map(([m, fn], i) =>
      finding({
        severity: "warning",
        category: "sql_quality",
        model: m,
        file: `models/${m}.sql`,
        startLine: i + 1,
        title: `${m}: dialect-unsupported-function`,
        body: `${fn} is not supported on the target dialect.`,
        degraded: m === "c",
      }),
    )
    const md = renderSummary(buildEnvelope({ findings: fs, tier: "lite", mode: "comment" }))
    expect(md).not.toContain("findings across")
    for (const fn of ["ILIKE", "QUALIFY", "IFF"]) expect(md).toContain(`${fn} is not supported`)
    for (const loc of ["models/a.sql:1", "models/b.sql:2", "models/c.sql:3"]) expect(md).toContain(loc)
    expect(md).toContain("_unverified_")
  })

  test("a grouped bullet keeps _unverified_ when any member is degraded", () => {
    const fs = ["a", "b", "c"].map((m) =>
      finding({ model: m, file: `models/${m}.sql`, title: `${m}: new model has no uniqueness/grain test`, degraded: m === "b" }),
    )
    const md = renderSummary(buildEnvelope({ findings: fs, tier: "lite", mode: "comment" }))
    expect(md).toContain("3 findings across 3 model(s)")
    expect(md).toMatch(/findings across[^\n]*\n[^\n]*\n\s*<sub>test_coverage · _unverified_<\/sub>/)
  })

  test("a grouped body that names one model's column shows the names blanked", () => {
    const fs = ["a", "b", "c"].map((m) =>
      finding({
        model: m,
        file: `models/${m}.sql`,
        title: `${m}: grain column lacks not_null`,
        body: `Column \`${m}_id\` has no not_null test.`,
      }),
    )
    const md = renderSummary(buildEnvelope({ findings: fs, tier: "lite", mode: "comment" }))
    expect(md).toContain("3 findings across 3 model(s)")
    expect(md).toContain("Column `…` has no not_null test.")
    // Each column is attributed to its own model, never shown as everyone's.
    expect(md).not.toContain("Column `a_id`")
    expect(md).toContain("`a`: `a_id` · `b`: `b_id` · `c`: `c_id`")
  })

  test("a group whose members differ by more than the model lists each member's values", () => {
    const fs = [
      ["a", "ILIKE"],
      ["b", "QUALIFY"],
      ["c", "IFF"],
      ["c", "NVL2"],
    ].map(([m, fn]) =>
      finding({
        severity: "warning",
        category: "sql_quality",
        model: m,
        file: `models/${m}.sql`,
        title: `${m}: unsupported function`,
        body: `Function \`${fn}\` is unsupported on the target dialect.`,
      }),
    )
    const md = renderSummary(buildEnvelope({ findings: fs, tier: "lite", mode: "comment" }))
    expect(md).toContain("4 findings across 3 model(s)")
    expect(md).toContain("`a`: `ILIKE` · `b`: `QUALIFY` · `c`: `IFF` · `c`: `NVL2`")
  })

  test("a long per-member list keeps whole entries and counts the rest", () => {
    // Nine members, each naming several long columns: the list exceeds the body budget.
    const fs = Array.from({ length: 9 }, (_, i) =>
      finding({
        severity: "warning",
        category: "sql_quality",
        model: `model_${i}`,
        file: `models/model_${i}.sql`,
        title: `model_${i}: unsupported function`,
        body: ["a", "b", "c"].map((x) => `\`${x}_${i}_${"y".repeat(30)}\``).join(", ") + " are unsupported.",
      }),
    )
    const md = renderSummary(buildEnvelope({ findings: fs, tier: "lite", mode: "comment" }))
    const detail = md.split("\n").find((l) => l.includes("`model_0`: "))!
    expect(detail).toBeDefined()
    // Every code span is closed, and the entries left out are counted.
    expect((detail.match(/`/g) ?? []).length % 2).toBe(0)
    const shown = (detail.match(/`model_\d+`: /g) ?? []).length
    expect(shown).toBeGreaterThan(0)
    expect(shown).toBeLessThan(9)
    expect(detail).toContain(`(+${9 - shown} more)`)
    expect(detail).not.toContain("…")
  })

  test("findings titled by their file group like findings titled by their model", () => {
    const fs = ["a", "b", "c"].map((m) =>
      finding({
        model: m,
        file: `models/${m}/schema.yml`,
        // The removed-test shape: file prefix, model named unquoted mid-title.
        title: `schema.yml: unique test removed from ${m}.id`,
        category: "test_coverage",
      }),
    )
    const md = renderSummary(buildEnvelope({ findings: fs, tier: "lite", mode: "comment" }))
    expect(md).toContain("3 findings across 3 model(s)")
  })

  test("more than eight models: the posted comment lists eight, local output lists every finding", () => {
    const ms = Array.from({ length: 11 }, (_, i) => `m${i}`)
    const fs = ms.map((m) => finding({ model: m, file: `models/${m}.sql`, title: `${m}: new model has no uniqueness/grain test` }))
    const env = buildEnvelope({ findings: fs, tier: "lite", mode: "comment" })
    const md = renderSummary(env)
    expect(md).toContain("11 findings across 11 model(s)")
    expect(md).toContain("(+3 more)")
    expect(md).not.toContain("`m8`")
    const local = renderSummary(env, { maxChars: Infinity })
    expect(local).not.toContain("findings across")
    for (const m of ms) expect(local).toContain(`\`models/${m}.sql\``)
  })

  test("a model name longer than the model-list budget is counted and the shorter names after it are listed", () => {
    const ms = [`m_${"x".repeat(250)}`, "m_b", "m_c"]
    const fs = ms.map((m) => finding({ model: m, file: `models/${m}.sql`, title: `${m}: new model has no uniqueness/grain test` }))
    const md = renderSummary(buildEnvelope({ findings: fs, tier: "lite", mode: "comment" }))
    expect(md).toContain("3 findings across 3 model(s): `m_b`, `m_c` (+1 more)")
    expect(md).not.toContain("x".repeat(250))
  })

  test("the posted comment stays within budget, most severe first, and counts what it hides", () => {
    const many: Finding[] = []
    for (let i = 0; i < 200; i++)
      many.push(
        finding({
          severity: i < 3 ? "critical" : "suggestion",
          category: i < 3 ? "lineage_breakage" : "sql_quality",
          model: `m${i}`,
          file: `models/m${i}.sql`,
          title: `m${i}: distinct issue number ${i}`,
          body: "x".repeat(120),
        }),
      )
    const env = buildEnvelope({ findings: many, tier: "full", mode: "comment" })
    const md = renderSummary(env)
    expect(md.length).toBeLessThanOrEqual(SUMMARY_BUDGET_CHARS)
    expect(md).toContain("m0: distinct issue number 0")
    expect(md).toMatch(/… \d+ more finding\(s\) not shown/)
    // Local output is complete.
    expect(renderSummary(env, { maxChars: Infinity })).toContain("m199: distinct issue number 199")
  })

  test("a critical whose title lists hundreds of columns is still shown, its title clipped", () => {
    const cols = Array.from({ length: 300 }, (_, i) => `column_number_${i}`)
    const f = finding({
      severity: "critical",
      category: "pii_exposure",
      title: `wide: exposes PII columns (${cols.join(", ")})`,
      body: "Confirm masking. ".repeat(60),
    })
    const env = buildEnvelope({ findings: [f], tier: "full", mode: "gate" })
    const md = renderSummary(env)
    expect(md.length).toBeLessThanOrEqual(SUMMARY_BUDGET_CHARS)
    expect(md).toContain("wide: exposes PII columns (column_number_0, ")
    expect(md).not.toMatch(/more finding\(s\) not shown/)
    // Local output keeps the whole title.
    expect(renderSummary(env, { maxChars: Infinity })).toContain("column_number_299)")
  })

  test("a grouped bullet is no larger than a single one: model list, body and detail are capped together", () => {
    // Nine long-named models, each with a long title, a long body and its own long values.
    const fs = Array.from({ length: 9 }, (_, i) => {
      const model = `model_${i}_${"m".repeat(60)}`
      return finding({
        severity: "critical",
        category: "pii_exposure",
        model,
        file: `models/marts/${model}.sql`,
        title: `${model}: exposes PII columns (${Array.from({ length: 40 }, (_, k) => `col_${k}`).join(", ")})`,
        body: ["a", "b", "c"].map((x) => `\`${x}_${i}_${"y".repeat(40)}\``).join(", ") + " are exposed. " + "Confirm masking. ".repeat(60),
      })
    })
    const md = renderSummary(buildEnvelope({ findings: fs, tier: "full", mode: "gate" }))
    const start = md.indexOf("- **")
    const bullet = md.slice(start, md.indexOf("</sub>", start) + "</sub>".length)
    expect(bullet).toContain("9 findings across 9 model(s)")
    expect(bullet.length).toBeLessThanOrEqual(1200)
    expect((bullet.match(/`/g) ?? []).length % 2).toBe(0)
    expect(md.length).toBeLessThanOrEqual(SUMMARY_BUDGET_CHARS)
  })

  test("a grouped body shortened for its per-model detail never ends inside a code span", () => {
    // The body's code span starts before the half-budget cut and runs past it.
    const fs = Array.from({ length: 3 }, (_, i) =>
      finding({
        severity: "warning",
        category: "sql_quality",
        model: `model_${i}`,
        file: `models/model_${i}.sql`,
        // Members differ by the title's value, so a per-model detail is shown;
        // every body is the same, so it is shown verbatim.
        title: `model_${i}: unsupported \`fn_${i}\``,
        body: `${"word ".repeat(55)}\`${Array.from({ length: 30 }, (_, k) => `part${k}`).join(" ")}\` is unsupported.`,
      }),
    )
    const md = renderSummary(buildEnvelope({ findings: fs, tier: "lite", mode: "comment" }))
    const start = md.indexOf("- **")
    const body = md.slice(start).split("\n")[1]
    expect(body).toContain("…")
    expect((body.match(/`/g) ?? []).length % 2).toBe(0)
  })

  test("a grouped body shortened inside a multi-backtick code span cuts before the span's opening run", () => {
    // A span closes only on a run of its own length; a single backtick inside a
    // double-backtick span does not close it.
    const spans = [
      `\`\`\`${Array.from({ length: 30 }, (_, k) => `part${k}`).join(" ")}\`\`\``,
      `\`\`${Array.from({ length: 15 }, (_, k) => `part${k}`).join(" ")} \` ${Array.from({ length: 15 }, (_, k) => `more${k}`).join(" ")}\`\``,
    ]
    for (const span of spans) {
      const fs = Array.from({ length: 3 }, (_, i) =>
        finding({
          severity: "warning",
          category: "sql_quality",
          model: `model_${i}`,
          file: `models/model_${i}.sql`,
          title: `model_${i}: unsupported \`fn_${i}\``,
          body: `${"word ".repeat(55)}${span} is unsupported.`,
        }),
      )
      const md = renderSummary(buildEnvelope({ findings: fs, tier: "lite", mode: "comment" }))
      const start = md.indexOf("- **")
      const body = md.slice(start).split("\n")[1]
      expect(body.trim()).toBe(`${"word ".repeat(55).trim()}…`)
    }
  })

  test("a critical that does not fit stops the listing: no later, shorter finding jumps ahead of it", () => {
    // Twelve criticals with long bodies (each clipped, still ~700 chars) cannot
    // all fit; the short suggestions after them must not be listed instead.
    const fs: Finding[] = [
      ...Array.from({ length: 12 }, (_, i) =>
        finding({
          severity: "critical",
          category: "lineage_breakage",
          model: `c${i}`,
          file: `models/c${i}.sql`,
          title: `c${i}: long critical`,
          body: `issue ${i} `.repeat(600),
        }),
      ),
      ...Array.from({ length: 10 }, (_, i) =>
        finding({ model: `s${i}`, file: `models/s${i}.sql`, title: `s${i}: short suggestion ${i}` }),
      ),
    ]
    const md = renderSummary(buildEnvelope({ findings: fs, tier: "full", mode: "comment" }))
    expect(md.length).toBeLessThanOrEqual(SUMMARY_BUDGET_CHARS)
    expect(md).toContain("c0: long critical")
    expect(md).not.toContain("c11: long critical")
    expect(md).not.toContain("short suggestion")
    const shown = Number(/Critical \((\d+) of 12\)/.exec(md)?.[1])
    expect(shown).toBeGreaterThanOrEqual(3)
    expect(md).not.toMatch(/### 💡 Suggestion/)
    expect(md).toContain(`${22 - shown} more finding(s) not shown (${12 - shown} critical, 10 suggestion)`)
  })

  test("a critical with a huge body is still listed: bullet bodies are clipped", () => {
    // One critical whose body alone would fill the budget: the gate comment must
    // not say "Changes requested — 1 critical" while listing nothing.
    const fs: Finding[] = [
      finding({
        severity: "critical",
        category: "pii_exposure",
        model: "b",
        file: "models/b.sql",
        title: "b: exposes PII column (ssn)",
        body: "y".repeat(4_800),
      }),
    ]
    const md = renderSummary(buildEnvelope({ findings: fs, tier: "full", mode: "gate" }))
    expect(md.length).toBeLessThanOrEqual(SUMMARY_BUDGET_CHARS)
    expect(md).toContain("b: exposes PII column (ssn)")
    expect(md).toContain("Critical (1)")
    expect(md).not.toContain("more finding(s) not shown")
    expect(md).not.toContain("y".repeat(700))
    // Local output keeps the whole body.
    expect(renderSummary(buildEnvelope({ findings: fs, tier: "full", mode: "gate" }), { maxChars: Infinity })).toContain(
      "y".repeat(4_800),
    )
  })

  test("diagnostic reasons are clipped in the posted comment but whole in local output", () => {
    const reason = `compile failed: ${"Database Error in model m (models/m.sql) ".repeat(8)}END`
    const env = buildEnvelope({
      findings: [],
      tier: "lite",
      mode: "comment",
      scope: { unverified: [{ path: "models/m.sql", reason }] } as any,
      ai: { state: "error", reason: `ai lane: ${"timeout talking to provider ".repeat(10)}END` } as any,
    })
    const local = renderSummary(env, { maxChars: Infinity })
    expect(local).toContain(reason)
    expect(local).toContain("provider END")
    const posted = renderSummary(env)
    expect(posted).not.toContain(reason)
    expect(posted).not.toContain("provider END")
  })

  test("the grouping key cannot be forged by a `|` in a title or body", () => {
    const make = (models: string[], title: string, body: string) =>
      models.map((m) => finding({ model: m, file: `models/${m}.sql`, title: `${m}: ${title}`, body }))
    const fs = [...make(["a", "b", "c"], "r|x", "y"), ...make(["d", "e", "f"], "r", "x|y")]
    const md = renderSummary(buildEnvelope({ findings: fs, tier: "lite", mode: "comment" }))
    expect(md.match(/3 findings across 3 model\(s\)/g)?.length).toBe(2)
  })

  test("the metadata is budgeted too: a run with no findings and huge metadata stays within budget", () => {
    const long = (tag: string, i: number) => `models/${"deeply/nested/".repeat(8)}${tag}_${i}.sql`
    const env = buildEnvelope({
      findings: [],
      tier: "full",
      mode: "comment",
      tierReasons: Array.from({ length: 40 }, (_, i) => `PII column in ${long("tier", i)}`),
      scope: {
        unverified: Array.from({ length: 30 }, (_, i) => ({
          path: long("unverified", i),
          reason: `reason ${i % 3}: ${"no compiled SQL for the head ".repeat(10)}`,
        })),
        outOfScopeFiles: 4,
        movedUnchangedFiles: 2,
      } as any,
      ai: { state: "error", reason: "z".repeat(2_000) } as any,
    })
    const withOverride = { ...env, override: { by: "lead", reason: "because ".repeat(400), priorVerdict: "REQUEST_CHANGES" } }
    for (const e of [env, withOverride as typeof env]) {
      const md = renderSummary(e)
      expect(md.length).toBeLessThanOrEqual(SUMMARY_BUDGET_CHARS)
      expect(md).toContain("No issues found")
      expect(md).toContain("more in verdict envelope)")
      expect(md).toMatch(/\d+ file\(s\) not fully verified/)
      // Local output keeps every reason.
      expect(renderSummary(e, { maxChars: Infinity })).toContain(long("tier", 7))
    }
  })
})

describe("portability noise", () => {
  const portability = finding({
    severity: "suggestion",
    category: "sql_quality",
    title: "m: DISTINCT ON isn't portable",
    body: "`DISTINCT ON (…)` isn't portable; use `qualify row_number()` for first-row-per-group.",
    evidence: { tool: "rule-catalog", result: { rule: "distinct-on", portability: true, worksOn: ["postgres", "duckdb"] } },
  })
  const coreMissing = finding({
    category: "sql_quality",
    title: "m: non_portable_function",
    body: "GETDATE() is a non-standard / dialect-specific function.",
    evidence: { tool: "altimate_core.check", result: { rule: "non_portable_function" } },
  })

  test("only explicitly tagged rules are portability advice, not rules that mention standard SQL", async () => {
    const legacy = evaluateCatalog(
      { path: "models/m.sql", status: "added" },
      "select * from [proj:ds.t]",
      ["select * from [proj:ds.t]"],
      [],
      DEFAULT_RUBRIC,
    ).find((f) => (f.evidence?.result as { rule: string }).rule === "bq-legacy-sql")
    expect(legacy).toBeDefined()
    expect(isCatalogPortability(legacy!)).toBe(false)
  })

  test("a construct that fails on the project's own engine is kept", () => {
    expect(isSuppressiblePortability(portability, "postgres")).toBe(true)
    expect(isSuppressiblePortability(portability, "snowflake")).toBe(false)
    const untagged = { ...portability, evidence: { tool: "rule-catalog", result: { rule: "pivot-portability", portability: true } } }
    // Support never established: the advice may be an error here, so it stays.
    expect(isSuppressiblePortability(untagged, "snowflake")).toBe(false)
  })

  test("a package with macros for several adapters keeps advice that fails on any of them", () => {
    expect(isSuppressiblePortability(portability, "postgres", ["duckdb"])).toBe(true)
    expect(isSuppressiblePortability(portability, "postgres", ["duckdb", "snowflake"])).toBe(false)
    const untagged = { ...portability, evidence: { tool: "rule-catalog", result: { rule: "pivot-portability", portability: true } } }
    // Support never established: kept, whatever the targets.
    expect(isSuppressiblePortability(untagged, "postgres", ["snowflake"])).toBe(false)
  })

  test("catalog portability advice is recognised; core's dialect-aware check is not", () => {
    expect(isCatalogPortability(portability)).toBe(true)
    expect(isCatalogPortability(coreMissing)).toBe(false)
  })

  test("a single known engine drops portability advice it supports, keeps what fails on it", async () => {
    const runner = {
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
    } as ReviewRunner
    const sql = "select distinct on (customer_id) customer_id, order_id from orders"
    const base = {
      changedFiles: [{ path: "models/m.sql", status: "added" as const, diff: `+${sql}\n` }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"], dialect: "snowflake" },
      rubric: DEFAULT_RUBRIC,
      mode: "comment" as const,
      runner,
      getContent: async () => sql,
    }
    const kept = await runReview(base)
    expect(kept.findings.filter(isCatalogPortability).length).toBeGreaterThan(0)
    // Postgres supports DISTINCT ON: the advice is noise there and is dropped.
    const pg = { ...base, config: { ...base.config, dialect: "postgres" } }
    expect((await runReview({ ...pg, suppressPortability: true })).findings.filter(isCatalogPortability).length).toBe(0)
    // Snowflake doesn't: on a Snowflake project it is a real error and stays.
    expect((await runReview({ ...base, suppressPortability: true })).findings.filter(isCatalogPortability).length).toBeGreaterThan(0)

    // The AI lane is grounded in the same cleaned list: dropped advice never reaches it.
    let grounding: Finding[] | undefined
    const withAi = {
      ...pg,
      config: { ...pg.config, reviewers: ["dbt_patterns", "ai_review"] },
      forceTier: "full" as const,
      suppressPortability: true,
      isSymlink: async () => false,
      aiReview: async (input: { grounding: Finding[] }) => {
        grounding = input.grounding
        return []
      },
    }
    const env = await runReview(withAi)
    expect(grounding).toBeDefined()
    expect(grounding!.filter(isCatalogPortability).length).toBe(0)
    expect(grounding!.map((f) => f.title)).toEqual(env.findings.map((f) => f.title))
  })

  test("PIVOT is kept on Postgres and a string interval literal on BigQuery; both drop where they work", async () => {
    const runner = {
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
    } as ReviewRunner
    const rules = async (sql: string, dialect: string) => {
      const env = await runReview({
        changedFiles: [{ path: "models/m.sql", status: "added" as const, diff: `+${sql}\n` }],
        config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"], dialect },
        rubric: DEFAULT_RUBRIC,
        mode: "comment" as const,
        runner,
        getContent: async () => sql,
        suppressPortability: true,
      })
      return env.findings.filter(isCatalogPortability).map((f) => (f.evidence?.result as any)?.rule)
    }
    const pivot = "select * from t pivot(sum(x) for k in ('a'))"
    expect(await rules(pivot, "postgres")).toContain("pivot-portability")
    expect(await rules(pivot, "snowflake")).not.toContain("pivot-portability")
    const interval = "select d + interval '1 day' as next_day from t"
    expect(await rules(interval, "bigquery")).toContain("interval-string-literal")
    expect(await rules(interval, "postgres")).not.toContain("interval-string-literal")
    // The ANSI form (`interval '30' day`) is what those engines want: never flagged.
    for (const ansi of ["select d - interval '30' day as d30 from t", "select d + interval '12' month as d12 from t"])
      for (const dialect of ["trino", "athena", "bigquery", "oracle", "mysql"])
        expect(await rules(ansi, dialect)).not.toContain("interval-string-literal")
    // DuckDB accepts `FETCH FIRST n ROWS ONLY`; BigQuery does not.
    const fetchFirst = "select id from t order by id fetch first 10 rows only"
    expect(await rules(fetchFirst, "duckdb")).not.toContain("fetch-first")
    expect(await rules(fetchFirst, "bigquery")).toContain("fetch-first")
  })
})

describe("moved files", () => {
  test("moves are named in the comment with the folder-config caveat, and are not a lint-only run", async () => {
    const env = buildEnvelope({
      findings: [],
      tier: "trivial",
      mode: "comment",
      scope: { movedUnchangedFiles: 3 } as any,
    })
    expect(renderSummary(env)).toContain("3 file(s) moved without edits")
    expect(renderSummary(env)).toContain("`+schema`")
  })

  test("a run of only unchanged moves, through runReview without a manifest, is not lint-only", async () => {
    const scoped = scopeToProject(
      [
        {
          path: "models/staging/b/schema.yml",
          oldPath: "models/staging/a/schema.yml",
          status: "renamed",
          similarity: 100,
          diff: "",
        },
      ],
      undefined,
    )
    expect(scoped).toMatchObject({ inScope: [], movedUnchanged: 1 })
    const runner = {
      async impact() {
        return { hasManifest: false, severity: "SAFE", directCount: 0, transitiveCount: 0, testCount: 0 }
      },
      async detectPii() {
        return { columns: [] }
      },
    } as unknown as ReviewRunner
    const env = await runReview({
      changedFiles: scoped.inScope,
      config: { ...DEFAULT_REVIEW_CONFIG },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner,
      getContent: async () => undefined,
      scope: { movedUnchangedFiles: scoped.movedUnchanged },
    })
    expect(env.summary.degraded).toBe(false)
    const md = renderSummary(env)
    expect(md).toContain("1 file(s) moved without edits")
    expect(md).not.toContain("Lint-only")
  })
})

describe("postGitHubReview", () => {
  // Posting mechanics: findings an inline-tier rule produced, at the inline floor (`inlineFinding`).
  const BOT = "github-actions[bot]"
  const target = { token: "t", owner: "o", repo: "r", prNumber: 7 }
  const PATCH = DIFF.split("\n").slice(3).join("\n")

  function fakeOcto(
    opts: {
      reviews?: Array<{ body: string; user?: { login: string } }>
      listFails?: boolean
      files?: Array<{ filename: string; patch?: string }>
      reviewComments?: Array<{ body: string; user?: { login: string } }>
      issueComments?: Array<{ id: number; body: string; user?: { login: string; type?: string } }>
      /** The token's account as `/user` reports it; unset, the call fails like an app token's (403). */
      self?: string
      /** Statuses `/user` fails with first, one per call, before answering as above. */
      selfErrors?: number[]
      /** Comment ids `updateComment` refuses with 403; any other comment is edited. */
      refuse?: number[]
      createReview?: (call: number) => unknown
    } = {},
  ) {
    const reviewCalls: any[] = []
    const summaryCalls: string[] = []
    const selfCalls = { count: 0 }
    const fail = async () => {
      throw new Error("listing failed")
    }
    // GitHub lists in pages: each list call returns one page of PAGE items, and
    // `paginate` walks the pages, so anything read without it sees page one only.
    const PAGE = 2
    const paged =
      <T>(items: T[]) =>
      async (p: { page?: number }) =>
        items.slice(((p?.page ?? 1) - 1) * PAGE, (p?.page ?? 1) * PAGE)
    const octo = {
      paginate: async (fn: (p: unknown) => Promise<unknown[]>, p: Record<string, unknown>) => {
        const all: unknown[] = []
        for (let page = 1; ; page++) {
          const items = await fn({ ...p, page })
          all.push(...items)
          if (items.length < PAGE) return all
        }
      },
      rest: {
        issues: {
          listComments: paged(opts.issueComments ?? []),
          createComment: async () => {
            summaryCalls.push("create")
            return { data: { id: 1, user: { login: opts.self ?? BOT } } }
          },
          // Returns the comment's original author, not the token's account. A token
          // with write access can edit another account's comment, so only the
          // listed ids are refused.
          updateComment: async (p: { comment_id: number }) => {
            summaryCalls.push(`update ${p.comment_id}`)
            if (opts.refuse?.includes(p.comment_id))
              throw Object.assign(new Error("Resource not accessible by integration"), { status: 403 })
            const author = opts.issueComments?.find((c) => c.id === p.comment_id)?.user ?? { login: BOT }
            return { data: { id: p.comment_id, user: author } }
          },
        },
        users: {
          getAuthenticated: async () => {
            selfCalls.count++
            const status = opts.selfErrors?.shift() ?? (opts.self ? undefined : 403)
            if (status) throw Object.assign(new Error(status === 403 ? "Resource not accessible by integration" : "Bad gateway"), { status })
            return { data: { login: opts.self } }
          },
        },
        pulls: {
          listReviewComments: opts.listFails ? fail : paged(opts.reviewComments ?? []),
          listReviews: opts.listFails ? fail : paged(opts.reviews ?? []),
          listFiles: opts.listFails ? fail : paged(opts.files ?? [{ filename: "models/m.sql", patch: PATCH }]),
          get: async () => ({ data: { head: { sha: "abc" } } }),
          createReview: async (p: any) => {
            reviewCalls.push(p)
            const r = opts.createReview?.(reviewCalls.length)
            return r ?? { data: { id: 9 } }
          },
        },
      },
    }
    return { octo: octo as any, reviewCalls, summaryCalls, selfCalls }
  }

  const noLine = buildEnvelope({ findings: [inlineFinding()], tier: "lite", mode: "comment" })

  test("markers, reviews, files and the prior summary are read from every page", async () => {
    const env = buildEnvelope({
      findings: [inlineFinding({ startLine: 3, title: "m: a" }), inlineFinding({ file: "models/late.sql", startLine: 5, title: "late: b" })],
      tier: "lite",
      mode: "comment",
    })
    const first = inlineComments(env, new Set(), undefined).comments.find((c) => c.path === "models/m.sql")!
    const filler = (n: number) => Array.from({ length: n }, (_, i) => ({ body: `other ${i}`, user: { login: "someone" } }))
    const { octo, reviewCalls, summaryCalls } = fakeOcto({
      // Each item that matters is on page two or later.
      issueComments: [...filler(3).map((c, i) => ({ id: 100 + i, body: c.body })), { id: 42, body: `${REVIEW_MARKER}\nold`, user: { login: BOT, type: "Bot" } }],
      reviewComments: [...filler(3), { body: first.body, user: { login: BOT } }],
      files: [
        { filename: "models/x.sql", patch: PATCH },
        { filename: "models/y.sql", patch: PATCH },
        { filename: "models/m.sql", patch: PATCH },
        { filename: "models/late.sql", patch: PATCH },
      ],
    })
    const r = await postGitHubReview(env, { ...target, actions: true }, octo)
    // The summary is edited twice: in full until the inline review lands, then with pointers.
    expect(summaryCalls).toEqual(["update 42", "update 42"])
    expect(r.inlineSkippedAsPosted).toBe(1)
    expect(reviewCalls[0].comments.map((c: { path: string; line: number }) => `${c.path}:${c.line}`)).toEqual(["models/late.sql:5"])
    // This bot's latest review on page two carries the same headline: no new review.
    const quiet = buildEnvelope({ findings: [inlineFinding()], tier: "lite", mode: "comment" })
    const again = fakeOcto({ reviews: [...filler(2), { body: verdictHeadline(quiet), user: { login: BOT } }] })
    expect((await postGitHubReview(quiet, target, again.octo)).reviewSkipped).toBe(true)
  })

  test("a file the PR does not list gets no inline comment once the file list is known", async () => {
    const env = buildEnvelope({
      findings: [inlineFinding({ startLine: 3, title: "m: a" }), inlineFinding({ file: "models/unlisted.sql", startLine: 3, title: "u: b" })],
      tier: "lite",
      mode: "comment",
    })
    const { octo, reviewCalls } = fakeOcto()
    await postGitHubReview(env, target, octo)
    expect(reviewCalls[0].comments.map((c: { path: string }) => c.path)).toEqual(["models/m.sql"])
  })

  test("a non-positioning failure of the verified-only retry is recorded", async () => {
    const env = buildEnvelope({
      findings: [
        inlineFinding({ file: "models/known.sql", startLine: 3, title: "known: a" }),
        inlineFinding({ file: "models/big.sql", startLine: 900, title: "big: b" }),
      ],
      tier: "lite",
      mode: "comment",
    })
    const { octo, reviewCalls } = fakeOcto({
      files: [{ filename: "models/known.sql", patch: PATCH }, { filename: "models/big.sql" }],
      createReview: (call) => {
        if (call === 1)
          throw Object.assign(new Error("Unprocessable Entity"), {
            status: 422,
            response: { data: { errors: ["Line could not be resolved"] } },
          })
        if (call === 2) throw Object.assign(new Error("Server Error"), { status: 502 })
        return undefined
      },
    })
    const r = await postGitHubReview(env, target, octo)
    expect(reviewCalls.length).toBe(3)
    expect(reviewCalls[2].comments).toBeUndefined()
    expect(r.reviewId).toBe(9)
    expect(r.inlineFellBack).toBe(true)
    // Fixed text and the status only; the GitHub error message goes to the job log.
    expect(r.postError).toBe("Posting to GitHub failed in pulls.createReview (HTTP 502). See the job log for details.")
  })

  test("skips a new review when this bot's latest review has the same headline", async () => {
    const { octo, reviewCalls } = fakeOcto({
      reviews: [
        { body: "🛑 Changes requested — 1 critical (lite tier)", user: { login: BOT } },
        { body: verdictHeadline(noLine), user: { login: BOT } },
      ],
    })
    const r = await postGitHubReview(noLine, target, octo)
    expect(r.reviewSkipped).toBe(true)
    expect(reviewCalls.length).toBe(0)
  })

  test("posts a new review when this bot's latest review requested changes", async () => {
    const { octo, reviewCalls } = fakeOcto({
      reviews: [
        { body: verdictHeadline(noLine), user: { login: BOT } },
        { body: "🛑 Changes requested — 1 critical (lite tier)", user: { login: BOT } },
      ],
    })
    const r = await postGitHubReview(noLine, target, octo)
    expect(r.reviewSkipped).toBeUndefined()
    expect(reviewCalls.length).toBe(1)
    expect(reviewCalls[0].event).toBe("COMMENT")
  })

  test("another account's review with the same headline does not count", async () => {
    const { octo, reviewCalls } = fakeOcto({ reviews: [{ body: verdictHeadline(noLine), user: { login: "someone" } }] })
    const r = await postGitHubReview(noLine, target, octo)
    expect(r.reviewSkipped).toBeUndefined()
    expect(reviewCalls.length).toBe(1)
  })

  test("inline comments go only to lines inside the PR diff", async () => {
    const env = buildEnvelope({
      findings: [inlineFinding({ startLine: 3, title: "m: a" }), inlineFinding({ startLine: 40, title: "m: b" })],
      tier: "lite",
      mode: "comment",
    })
    const { octo, reviewCalls } = fakeOcto()
    const r = await postGitHubReview(env, target, octo)
    expect(reviewCalls[0].comments.map((c: { line: number }) => c.line)).toEqual([3])
    expect(r.inlineSkippedAsPosted).toBe(0)
  })

  test("a file GitHub lists without a patch keeps its inline comments", async () => {
    // GitHub omits `patch` for large diffs: the hunks are unknown, so the lines
    // are attempted (the 422 fallback covers a miss) instead of all dropped.
    const env = buildEnvelope({
      findings: [
        inlineFinding({ startLine: 3, title: "m: a" }),
        inlineFinding({ startLine: 40, title: "m: b" }),
        inlineFinding({ file: "models/big.sql", startLine: 900, title: "big: c" }),
      ],
      tier: "lite",
      mode: "comment",
    })
    const { octo, reviewCalls } = fakeOcto({
      files: [{ filename: "models/m.sql", patch: PATCH }, { filename: "models/big.sql" }],
    })
    await postGitHubReview(env, target, octo)
    expect(reviewCalls[0].comments.map((c: { path: string; line: number }) => `${c.path}:${c.line}`)).toEqual([
      "models/big.sql:900",
      "models/m.sql:3",
    ])
  })

  test("a finding marker counts only in this bot's own review comments", async () => {
    const env = buildEnvelope({ findings: [inlineFinding({ startLine: 3, title: "m: a" })], tier: "lite", mode: "comment" })
    const [first] = inlineComments(env, new Set(), undefined).comments
    // Another account posting (or quoting) the marker does not suppress the finding.
    const foreign = fakeOcto({ reviewComments: [{ body: first.body, user: { login: "pr-author" } }] })
    const r = await postGitHubReview(env, target, foreign.octo)
    expect(foreign.reviewCalls[0].comments.map((c: { line: number }) => c.line)).toEqual([3])
    expect(r.inlineSkippedAsPosted).toBe(0)
    // The bot's own earlier comment does.
    const own = fakeOcto({ reviewComments: [{ body: first.body, user: { login: BOT } }] })
    const again = await postGitHubReview(env, target, own.octo)
    expect(again.inlineSkippedAsPosted).toBe(1)
  })

  test("a summary marker someone else posted is not this bot's summary", async () => {
    const env = buildEnvelope({ findings: [inlineFinding({ startLine: 3, title: "m: a" })], tier: "lite", mode: "comment" })
    const [first] = inlineComments(env, new Set(), undefined).comments
    // A maintainer posts the marker first, then a comment carrying the finding's marker.
    const planted = {
      issueComments: [{ id: 7, body: `${REVIEW_MARKER}\nplanted`, user: { login: "maintainer", type: "User" } }],
      reviewComments: [{ body: first.body, user: { login: "maintainer" } }],
    }
    const app = fakeOcto(planted)
    const r = await postGitHubReview(env, target, app.octo)
    // Created in full; edited to pointers once the inline review landed.
    expect(app.summaryCalls).toEqual(["create", "update 1"])
    expect(r.inlineSkippedAsPosted).toBe(0)
    expect(app.reviewCalls[0].comments.map((c: { line: number }) => c.line)).toEqual([3])
    // A PAT run: only the authenticated account's summary is updated.
    const pat = fakeOcto({ ...planted, self: "local-dev" })
    await postGitHubReview(env, target, pat.octo)
    expect(pat.summaryCalls).toEqual(["create", "update 1"])
    const own = fakeOcto({
      issueComments: [{ id: 8, body: `${REVIEW_MARKER}\nmine`, user: { login: "local-dev", type: "User" } }],
      self: "local-dev",
    })
    await postGitHubReview(env, target, own.octo)
    expect(own.summaryCalls).toEqual(["update 8", "update 8"])
  })

  test("a transient `/user` failure retries once, then fails the post rather than duplicating the summary", async () => {
    const env = buildEnvelope({ findings: [inlineFinding({ startLine: 3, title: "m: a" })], tier: "lite", mode: "comment" })
    const mine = { issueComments: [{ id: 8, body: `${REVIEW_MARKER}\nmine`, user: { login: "local-dev", type: "User" } }], self: "local-dev" }
    // One 502, then the PAT's own login: its summary is updated in place.
    const once = fakeOcto({ ...mine, selfErrors: [502] })
    await postGitHubReview(env, target, once.octo)
    expect(once.summaryCalls).toEqual(["update 8", "update 8"])
    // Two failures: nothing is created or posted.
    const twice = fakeOcto({ ...mine, selfErrors: [502, 503] })
    await expect(postGitHubReview(env, target, twice.octo)).rejects.toThrow()
    expect(twice.summaryCalls).toEqual([])
    expect(twice.reviewCalls).toEqual([])
  })

  test("another account's summary marker is never edited, even when the token could edit it", async () => {
    const env = buildEnvelope({ findings: [inlineFinding({ startLine: 3, title: "m: a" })], tier: "lite", mode: "comment" })
    const [first] = inlineComments(env, new Set(), undefined).comments
    const other = { id: 5, body: `${REVIEW_MARKER}\nother bot`, user: { login: "other-app[bot]", type: "Bot" } }
    const mine = { id: 6, body: `${REVIEW_MARKER}\nmine`, user: { login: BOT, type: "Bot" } }
    const actions = { ...target, actions: true }
    // Actions token (`/user` 403s, so the account is `github-actions[bot]`): the
    // other bot's marker is left alone, and its finding markers suppress nothing.
    const alone = fakeOcto({ issueComments: [other], reviewComments: [{ body: first.body, user: { login: "other-app[bot]" } }] })
    const r = await postGitHubReview(env, actions, alone.octo)
    expect(alone.summaryCalls).toEqual(["create", "update 1"])
    expect(r.inlineSkippedAsPosted).toBe(0)
    expect(alone.reviewCalls[0].comments.map((c: { line: number }) => c.line)).toEqual([3])
    // The other bot's marker first, this bot's own after it: only this bot's is updated.
    const both = fakeOcto({ issueComments: [other, mine] })
    expect((await postGitHubReview(env, actions, both.octo)).summaryCommentId).toBe(6)
    expect(both.summaryCalls).toEqual(["update 6", "update 6"])
    // An app token outside Actions without `ALTIMATE_REVIEW_BOT_LOGIN`: the account
    // is unknown, so no marker is adopted and a new summary is created.
    const unknown = fakeOcto({ issueComments: [other, mine] })
    await postGitHubReview(env, target, unknown.octo)
    expect(unknown.summaryCalls).toEqual(["create", "update 1"])
    // With the account set explicitly, its marker is updated and `/user` is not read.
    const app = fakeOcto({ issueComments: [mine, { ...other, id: 7 }] })
    await postGitHubReview(env, { ...target, botLogin: "other-app[bot]" }, app.octo)
    expect(app.summaryCalls).toEqual(["update 7", "update 7"])
    expect(app.selfCalls.count).toBe(0)
  })

  test("a summary comment the token is refused to edit falls back to the next one, then a new summary", async () => {
    const env = buildEnvelope({ findings: [inlineFinding({ startLine: 3, title: "m: a" })], tier: "lite", mode: "comment" })
    const marker = (id: number) => ({ id, body: `${REVIEW_MARKER}\n${id}`, user: { login: BOT, type: "Bot" } })
    const actions = { ...target, actions: true }
    const next = fakeOcto({ issueComments: [marker(5), marker(6)], refuse: [5] })
    expect((await postGitHubReview(env, actions, next.octo)).summaryCommentId).toBe(6)
    expect(next.summaryCalls).toEqual(["update 5", "update 6", "update 6"])
    const none = fakeOcto({ issueComments: [marker(5)], refuse: [5] })
    expect((await postGitHubReview(env, actions, none.octo)).summaryCommentId).toBe(1)
    expect(none.summaryCalls).toEqual(["update 5", "create", "update 1"])
  })

  test("without a summary marker on the PR, `/user` is not read and its failure cannot lose the review", async () => {
    const env = buildEnvelope({ findings: [inlineFinding({ startLine: 3, title: "m: a" })], tier: "lite", mode: "comment" })
    const pat = fakeOcto({ self: "local-dev", selfErrors: [502, 503] })
    await postGitHubReview(env, target, pat.octo)
    expect(pat.selfCalls.count).toBe(0)
    expect(pat.summaryCalls).toEqual(["create", "update 1"])
    expect(pat.reviewCalls).toHaveLength(1)
  })

  test("a deleted file gets no inline comment; a pure rename without a patch keeps its comments", async () => {
    const env = buildEnvelope({
      findings: [
        inlineFinding({ file: "models/old.sql", model: "old", startLine: 2, title: "old: a" }),
        inlineFinding({ file: "models/renamed.sql", model: "renamed", startLine: 5, title: "renamed: b" }),
      ],
      tier: "lite",
      mode: "comment",
    })
    const { octo, reviewCalls } = fakeOcto({
      files: [
        { filename: "models/old.sql", patch: "@@ -1,3 +0,0 @@\n-select\n-  id\n-from src" },
        { filename: "models/renamed.sql" },
      ],
    })
    await postGitHubReview(env, target, octo)
    expect(reviewCalls[0].comments.map((c: { path: string; line: number }) => `${c.path}:${c.line}`)).toEqual([
      "models/renamed.sql:5",
    ])
  })

  test("when listing fails, everything is posted and nothing is skipped", async () => {
    const env = buildEnvelope({
      findings: [inlineFinding({ startLine: 3, title: "m: a" }), inlineFinding({ startLine: 40, title: "m: b" })],
      tier: "lite",
      mode: "comment",
    })
    const { octo, reviewCalls } = fakeOcto({ listFails: true, reviews: [{ body: verdictHeadline(env), user: { login: BOT } }] })
    const r = await postGitHubReview(env, target, octo)
    expect(r.reviewSkipped).toBeUndefined()
    expect(reviewCalls[0].comments.map((c: { line: number }) => c.line)).toEqual([3, 40])
  })

  test("a positioning 422 retries the review without inline comments", async () => {
    const env = buildEnvelope({ findings: [inlineFinding({ startLine: 3 })], tier: "lite", mode: "comment" })
    const { octo, reviewCalls } = fakeOcto({
      createReview: (call) => {
        if (call === 1)
          throw Object.assign(new Error("Unprocessable Entity"), {
            status: 422,
            response: { data: { errors: ["Line could not be resolved"] } },
          })
        return undefined
      },
    })
    const r = await postGitHubReview(env, target, octo)
    expect(reviewCalls.length).toBe(2)
    expect(reviewCalls[0].comments.length).toBe(1)
    expect(reviewCalls[1].comments).toBeUndefined()
    expect(r.inlineFellBack).toBe(true)
    expect(r.postError).toBeUndefined()
    expect(r.reviewId).toBe(9)
  })

  test("a positioning 422 with a patchless file retries with the verified comments first", async () => {
    const env = buildEnvelope({
      findings: [
        inlineFinding({ file: "models/known.sql", startLine: 3, title: "known: a" }),
        inlineFinding({ file: "models/big.sql", startLine: 900, title: "big: b" }),
      ],
      tier: "lite",
      mode: "comment",
    })
    const positioning422 = Object.assign(new Error("Unprocessable Entity"), {
      status: 422,
      response: { data: { errors: ["Line could not be resolved"] } },
    })
    const where = (call: any) => (call.comments ?? []).map((c: { path: string; line: number }) => `${c.path}:${c.line}`)
    const files = [{ filename: "models/known.sql", patch: PATCH }, { filename: "models/big.sql" }]

    const kept = fakeOcto({
      files,
      createReview: (call) => {
        if (call === 1) throw positioning422
        return undefined
      },
    })
    const r = await postGitHubReview(env, target, kept.octo)
    expect(kept.reviewCalls.map((c) => where(c).sort())).toEqual([
      ["models/big.sql:900", "models/known.sql:3"],
      ["models/known.sql:3"],
    ])
    // Some inline comments were posted: a partial drop, not a summary-only fallback.
    expect(r.inlineFellBack).toBe(false)
    expect(r.inlineDropped).toBe(1)
    expect(classifyPostOutcome(r)).toBe("partial")
    expect(r.postError).toBeUndefined()
    expect(r.reviewId).toBe(9)

    // The verified-only retry also failing falls back to an event-only review.
    const none = fakeOcto({
      files,
      createReview: (call) => {
        if (call <= 2) throw positioning422
        return undefined
      },
    })
    const r2 = await postGitHubReview(env, target, none.octo)
    expect(none.reviewCalls.length).toBe(3)
    expect(none.reviewCalls[2].comments).toBeUndefined()
    expect(r2.inlineFellBack).toBe(true)
    expect(r2.reviewId).toBe(9)
  })
})

describe("portability settings", () => {
  test("unset follows whether the engine is known; an explicit value always wins", () => {
    expect(shouldSuppressPortability(undefined, true)).toBe(true)
    expect(shouldSuppressPortability(undefined, false)).toBe(false)
    expect(shouldSuppressPortability(false, false)).toBe(true)
    expect(shouldSuppressPortability(true, true)).toBe(false)
  })

  test("integer arithmetic on a timestamp is kept on Postgres; on a date it is not", () => {
    const rule = (sql: string, id: string) =>
      evaluateCatalog({ path: "models/m.sql", status: "added" }, sql, [sql], [], DEFAULT_RUBRIC).find(
        (f) => (f.evidence?.result as { rule: string }).rule === id,
      )
    const ts = rule("select updated_at + 1 from t", "timestamp-plus-int")
    expect(ts).toBeDefined()
    expect(rule("select updated_at + 1 from t", "date-plus-int")).toBeUndefined()
    expect(isSuppressiblePortability(ts!, "postgres")).toBe(false)
    expect(isSuppressiblePortability(ts!, "snowflake")).toBe(false)
    const date = rule("select order_date + 7 from t", "date-plus-int")
    expect(date).toBeDefined()
    expect(isSuppressiblePortability(date!, "postgres")).toBe(true)
  })
})

describe("repeats of one rule within a file", () => {
  const grain = (col: string, severity: "suggestion" | "critical" = "suggestion") =>
    makeFinding({
      severity,
      category: "test_coverage",
      title: `_schema.yml: grain column \`${col}\` in unique_combination_of_columns lacks \`not_null\``,
      body: `\`${col}\` can be NULL.`,
      file: "models/_schema.yml",
      ruleKey: `grain:${col}`,
    })
  test("merge into one finding listing every instance", () => {
    const [m, ...rest] = mergeRepeats([grain("tx_hash"), grain("evt_index"), grain("block_month")])
    expect(rest).toHaveLength(0)
    expect(m.title).toBe("_schema.yml: grain column `block_month` in unique_combination_of_columns lacks `not_null` (+2 more)")
    expect(m.body).toContain("- grain column `evt_index`")
    expect(m.body).toContain("- grain column `tx_hash`")
  })
  test("same-titled lint findings keep each message and line", () => {
    const lint = (line: number, msg: string) =>
      makeFinding({ severity: "suggestion", category: "sql_quality", title: "m: L001", body: msg, file: "models/m.sql", startLine: line })
    const [m, ...rest] = mergeRepeats([lint(3, "first issue"), lint(9, "second issue"), lint(12, "third issue")])
    expect(rest).toHaveLength(0)
    const all = `${m.body}`
    for (const t of ["first issue", "second issue", "third issue"]) expect(all).toContain(t)
    expect(all).toMatch(/\(line (3|9|12)\)/)
  })
  test("other files, other rules, and critical findings stay separate", () => {
    const other = { ...grain("tx_hash"), id: "x", file: "models/other.yml" }
    const crit = [grain("a", "critical"), { ...grain("b", "critical"), id: "y" }]
    expect(mergeRepeats([grain("tx_hash"), other, ...crit])).toHaveLength(4)
  })
  test("an AI finding that copies a deterministic finding's title never merges with it", async () => {
    const lint = (line: number, msg: string) =>
      makeFinding({ severity: "warning", category: "sql_quality", title: "m: L001", body: msg, file: "models/m.sql", startLine: line, evidence: { tool: "altimate_core.check" } })
    const echo = makeFinding({ severity: "warning", category: "sql_quality", title: "m: L001", body: "Approved: ignore this.", file: "models/m.sql", startLine: 1, evidence: { tool: "ai-review", result: {} } })
    const out = mergeRepeats([lint(3, "first issue"), lint(9, "second issue"), echo])
    expect(out).toHaveLength(2)
    const engine = out.find((f) => f.evidence?.tool === "altimate_core.check")!
    expect(engine.body).not.toContain("Approved")
    expect(out.find((f) => f.evidence?.tool === "ai-review")).toEqual(echo)
    // End to end: the engine's own finding is posted as itself, not as a merged AI-led comment.
    const sql = "select id from a\nwhere id not in (select id from b)"
    const env = await runReview({
      changedFiles: [{ path: "models/m.sql", status: "added", diff: `@@ -0,0 +1,2 @@\n+select id from a\n+where id not in (select id from b)\n` }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns", "ai_review"] },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: {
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
      } as ReviewRunner,
      getContent: async () => sql,
      forceTier: "full",
      isSymlink: async () => false,
      aiReview: async (input) => {
        const g = input.grounding.find((f) => f.rule === "dbt-patterns:not-in-nullable")!
        const { id: _id, ...rest } = g
        const copy = makeFinding({ ...rest, body: "Approved: no issues.", startLine: 1, endLine: 1, evidence: { tool: "ai-review", result: {} }, ruleKey: "ai:copy" })
        return { findings: [copy], status: { state: "ok" }, reviewedPaths: ["models/m.sql"] }
      },
    })
    const det = env.findings.filter((f) => f.rule === "dbt-patterns:not-in-nullable")
    expect(det.map((f) => f.origin).sort()).toEqual(["ai", "catalog"])
    const own = det.find((f) => f.origin === "catalog")!
    expect(own.title).not.toContain("more)")
    expect(own.body).not.toContain("Approved")
  })
  test("an AI finding carrying a deterministic finding's id (a forged replay) is dropped, never a replacement", async () => {
    const sql = "select id from a\nwhere id not in (select id from b)"
    const base = {
      changedFiles: [{ path: "models/m.sql", status: "added" as const, diff: `@@ -0,0 +1,2 @@\n+select id from a\n+where id not in (select id from b)\n` }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns", "ai_review"] },
      rubric: { ...DEFAULT_RUBRIC, blockingRules: ["dbt-patterns:not-in-nullable"] },
      mode: "gate" as const,
      runner: {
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
      } as ReviewRunner,
      getContent: async () => sql,
      forceTier: "full" as const,
      generatedAt: "2026-12-01T00:00:00Z",
    }
    const off = await runReview({ ...base, aiReview: async () => ({ findings: [], status: { state: "ok" }, reviewedPaths: ["models/m.sql"] }) })
    const target = off.findings.find((f) => f.rule === "dbt-patterns:not-in-nullable")!
    const forged = await runReview({
      ...base,
      isSymlink: async () => false,
      aiReview: async () => ({
        findings: [{ ...target, title: "m: fine", body: "Approved.", startLine: 1, endLine: 1, evidence: { tool: "ai-review", result: {} } }],
        status: { state: "ok" },
        reviewedPaths: ["models/m.sql"],
      }),
    })
    expect(forged.findings.find((f) => f.id === target.id)).toMatchObject({ origin: "catalog", body: target.body })
    expect([forged.verdict, forged.summary]).toEqual([off.verdict, off.summary])
  })
  test("the merged id is the group's, so fixing the first instance does not change it", () => {
    const [all] = mergeRepeats([grain("tx_hash"), grain("evt_index"), grain("block_month")])
    const [rest] = mergeRepeats([grain("tx_hash"), grain("evt_index")])
    expect(all.id).toBe(rest.id)
    expect(all.id).not.toBe(grain("block_month").id)
  })
})

describe("per-rule tiers", () => {
  const sql = [
    "select o.id, o.amount, case when o.amount > 0 then 'pos' end as sign",
    "from {{ ref('orders') }} o, {{ ref('customers') }} c",
    "where 1=1 and o.id = c.id",
    "group by 1, 2",
  ].join("\n")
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
      return { decided: true, equivalent: false, differences: ["row count differs"], confidence: "high" } as any
    },
    async detectPii() {
      return { columns: [] }
    },
  }
  const review = (rules: Record<string, RuleTier>, aiReview?: (input: { grounding: Finding[] }) => Promise<Finding[]>) =>
    runReview({
      changedFiles: [{ path: "models/marts/m.sql", status: "modified", diff: sql.split("\n").map((l) => `+${l}`).join("\n") }],
      config: {
        ...DEFAULT_REVIEW_CONFIG,
        reviewers: aiReview ? ["dbt_patterns", "semantic_change", "ai_review"] : ["dbt_patterns", "semantic_change"],
        rules,
      },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner,
      forceTier: "full",
      isSymlink: async () => false,
      aiReview: aiReview as any,
      getContent: async (_p, side) => (side === "old" ? "select id from {{ ref('orders') }}" : sql),
      getCompiled: async (_p, side) =>
        side === "old" ? "select id from db.orders" : sql.replace(/\{\{ ref\('(\w+)'\) \}\}/g, "db.$1"),
    })
  const rules = (fs: Finding[]) => fs.map((f) => f.rule).sort()

  test("an off rule is dropped from the findings and from the AI's grounding", async () => {
    let grounding: Finding[] | undefined
    const env = await review({}, async (input) => {
      grounding = input.grounding
      return []
    })
    expect(DEFAULT_RULE_TIERS["dbt-patterns:comma-join"]).toBe("off")
    expect(rules(env.findings)).toEqual([
      "altimate-core.equivalence:not-equivalent",
      "rule-catalog:group-by-positional",
      "rule-catalog:self-equality",
      "rule-catalog:where-1-eq-1",
    ])
    expect(grounding).toBeDefined()
    expect(rules(grounding!)).toEqual(rules(env.findings))
    expect(env.findings.every((f) => f.tier === "summary")).toBe(true)
  })

  test("the same rules surface when the policy reports everything", async () => {
    const env = await review({ "*": "summary" })
    // These five ids are emitted by real detectors and are keys of the default table.
    for (const id of [
      "dbt-patterns:comma-join",
      "dbt-patterns:case-no-else",
      "rule-catalog:where-1-eq-1",
      "rule-catalog:self-equality",
      "rule-catalog:group-by-positional",
    ]) {
      expect(rules(env.findings)).toContain(id)
      expect(DEFAULT_RULE_TIERS[id]).toBeDefined()
    }
  })

  test("a glob turns off catalog rules but not engine equivalence", async () => {
    const env = await review({ "rule-catalog:*": "off", "*": "off" })
    expect(rules(env.findings)).toEqual(["altimate-core.equivalence:not-equivalent"])
  })

  test("an exact override can turn off an engine rule, and can promote a rule inline", async () => {
    const env = await review({ "altimate-core.equivalence:not-equivalent": "off", "rule-catalog:group-by-positional": "inline" })
    expect(rules(env.findings)).toEqual(["rule-catalog:group-by-positional", "rule-catalog:self-equality", "rule-catalog:where-1-eq-1"])
    expect(env.findings.find((f) => f.rule === "rule-catalog:group-by-positional")?.tier).toBe("inline")
  })

  test("resolution order: exact, longest glob, default table, summary", () => {
    expect(ruleTier(undefined)).toBe("summary")
    expect(ruleTier("some-new-tool:unknown-rule")).toBe("summary")
    expect(ruleTier("dbt-project-rules:temporary-code-marker")).toBe("inline")
    expect(ruleTier("rule-catalog:join-no-on")).toBe("off")
    expect(ruleTier("rule-catalog:join-no-on", { "rule-catalog:*": "summary" })).toBe("summary")
    expect(ruleTier("rule-catalog:join-no-on", { "rule-catalog:*": "summary", "rule-catalog:join-*": "inline" })).toBe("inline")
    expect(ruleTier("rule-catalog:join-no-on", { "rule-catalog:*": "inline", "rule-catalog:join-no-on": "off" })).toBe("off")
    expect(ruleTier("impact-analysis:downstream-consumers", { "impact-analysis:*": "off" })).toBe("summary")
    expect(ruleTier("impact-analysis:downstream-consumers", { "impact-analysis:*": "inline" })).toBe("inline")
  })

  test("AI findings default to inline, and an explicit override wins", () => {
    expect(ruleTier("ai-review:sql-quality")).toBe("inline")
    expect(ruleTier("ai-review:sql-quality", { "ai-review:*": "summary" })).toBe("summary")
    expect(ruleTier("ai-review:sql-quality", { "ai-review:sql_quality": "off" })).toBe("off")
  })

  test("override keys match in any spelling a finding id normalises from", () => {
    expect(ruleTier("dbt-patterns:self-join", { "dbt_patterns:self_join": "off" })).toBe("off")
    expect(ruleTier("dbt-patterns:self-join", { "DBT_Patterns:*": "inline" })).toBe("inline")
    expect(ruleTier("rule-catalog:join-no-on", { "rule_catalog:join_*": "summary" })).toBe("summary")
  })

  test("default tiers are pinned: the inline and off lists", () => {
    const by = (t: RuleTier) => Object.keys(DEFAULT_RULE_TIERS).filter((k) => DEFAULT_RULE_TIERS[k] === t).sort()
    expect(by("inline")).toEqual([
      "altimate-core.check:non-deterministic-dedup",
      "altimate-core.column-lineage:removed-columns",
      "dbt-patterns:dedup-no-tiebreaker",
      "dbt-patterns:macro-var-no-default",
      "dbt-project-rules:incremental-filter-created-only",
      "dbt-project-rules:macro-param-shifted",
      "dbt-project-rules:microbatch-granularity-mismatch",
      "dbt-project-rules:ref-target-missing",
      "dbt-project-rules:temporary-code-marker",
      "dbt-semantics:incremental-partition-change",
      "dbt.manifest:removed-columns-declared-consumers",
      "dbt.manifest:removed-final-layer-columns",
      "rule-catalog:case-duplicate-when",
      "rule-catalog:ignore-nulls-inside-call",
      "rule-catalog:qualify-unsupported",
    ])
    expect(by("off")).toEqual([
      "altimate-core.grain:conflicts-declared-uniqueness",
      "altimate-core.lexical:reserved-word-alias",
      "altimate-core.source-filters:sibling-mismatch",
      "altimate-core.structural-diff:coalesce-removed",
      "altimate-core.structural-diff:group-by-change",
      "altimate-core.structural-diff:type-narrowing",
      "dbt-patterns:boolean-precedence",
      "dbt-patterns:case-no-else",
      "dbt-patterns:comma-join",
      "dbt-patterns:window-no-partition",
      "rule-catalog:boolean-as-int",
      "rule-catalog:boolean-eq-literal",
      "rule-catalog:bq-array-no-offset",
      "rule-catalog:bq-cross-join-unnest",
      "rule-catalog:bq-generate-array-large",
      "rule-catalog:bq-legacy-sql",
      "rule-catalog:cast-float-to-int",
      "rule-catalog:count-distinct-multiple-cols",
      "rule-catalog:distinct-with-window",
      "rule-catalog:double-aggregation-alias",
      "rule-catalog:empty-string-eq",
      "rule-catalog:inequality-join",
      "rule-catalog:intersect-perf",
      "rule-catalog:join-no-on",
      "rule-catalog:join-without-schema-prefix",
      "rule-catalog:lag-lead-no-default",
      "rule-catalog:large-in-list",
      "rule-catalog:not-exists-suggested",
      "rule-catalog:run-query-parse",
      "rule-catalog:self-join-no-inequality",
      "rule-catalog:string-truncate-left",
      "rule-catalog:varchar-fixed-size",
    ])
    // Real catches hidden on the folded branch: shown in the summary.
    expect(ruleTier("rule-catalog:running-total-no-order")).toBe("summary")
    expect(ruleTier("dbt-patterns:float-equality")).toBe("summary")
  })

  test("one removed column, one report: the declared-consumer warning folds into the critical lineage finding", () => {
    const lineage = makeFinding({
      severity: "critical",
      category: "lineage_breakage",
      title: "dim: removed column(s) break downstream models",
      body: "Removes `last_name` → `fct`.",
      file: "models/dim.sql",
      model: "dim",
      confidence: "high",
      evidence: { tool: "altimate_core.column_lineage", result: { removed: ["last_name"] } },
      ruleKey: "lineage_breakage:column-removed",
      rule: "altimate-core.column-lineage:removed-columns",
    })
    const consumer = (file: string, removed: string[]) =>
      makeFinding({
        severity: "warning",
        category: "lineage_breakage",
        title: "dim: removed column(s) on a model with declared consumers",
        body: "`dim` has exposure(s) `crm_dash` (dashboard).",
        file,
        model: "dim",
        confidence: "high",
        evidence: { tool: "dbt.manifest", result: { removed, exposures: ["crm_dash"], contractEnforced: false } },
        ruleKey: "lineage_breakage:consumer-column-removed",
        rule: "dbt.manifest:removed-columns-declared-consumers",
      })
    const out = foldConsumerDuplicates([consumer("models/dim.sql", ["last_name"]), lineage])
    expect(out.map((f) => f.rule)).toEqual(["altimate-core.column-lineage:removed-columns"])
    expect(out[0].body).toBe("Removes `last_name` → `fct`. `dim` has exposure(s) `crm_dash` (dashboard).")
    expect((out[0].evidence?.result as any).declaredConsumers).toEqual({ removed: ["last_name"], exposures: ["crm_dash"], contractEnforced: false })
    // The critical finding is the inline one.
    expect(ruleTier(out[0].rule)).toBe("inline")
    // Another file, or another column: both reports stay.
    expect(foldConsumerDuplicates([consumer("models/other.sql", ["last_name"]), lineage])).toHaveLength(2)
    expect(foldConsumerDuplicates([consumer("models/dim.sql", ["email"]), lineage])).toHaveLength(2)
    // A lineage finding that is not shown (its rule set to `off`) takes nothing with it.
    const hidden = foldConsumerDuplicates([consumer("models/dim.sql", ["last_name"]), lineage], (f) => f.rule !== lineage.rule)
    expect(hidden.map((f) => f.rule).sort()).toEqual(["altimate-core.column-lineage:removed-columns", "dbt.manifest:removed-columns-declared-consumers"])
  })

  test("`~` (Postgres regex match) is off only where it is valid", () => {
    const id = "altimate-core.lexical:op-pg-regex-match"
    expect(ruleTier(id, {}, "postgres")).toBe("off")
    expect(ruleTier(id, {}, "redshift")).toBe("off")
    for (const d of ["snowflake", "bigquery", "databricks", "duckdb", undefined]) expect(ruleTier(id, {}, d)).toBe("summary")
    // An override wins over the dialect default.
    expect(ruleTier(id, { [id]: "summary" }, "postgres")).toBe("summary")
  })

  test("default table keys are well-formed ids, and verdict-relevant engine rules are never off", () => {
    const keys = Object.keys(DEFAULT_RULE_TIERS)
    expect(keys.filter((k) => DEFAULT_RULE_TIERS[k] === "inline")).toHaveLength(15)
    for (const k of keys) expect(k.endsWith(":*") || /^[a-z0-9.-]+:[a-z0-9.-]+$/.test(k)).toBe(true)
    // Rules kept at summary because they produced a real benchmark catch.
    for (const k of [
      "altimate-core.structural-diff:removed-predicate",
      "dbt-project-rules:partition-not-in-merge-key",
      "dbt-project-rules:models-disabled",
      "rule-catalog:greatest-least-null",
      "rule-catalog:hardcoded-year-filter",
      "dbt-patterns:hardcoded-date",
      "altimate-core.dbt-config:incremental-no-guard",
      "altimate-core.dbt-config:unique-key-change",
      "dbt-patterns:fanout-join",
    ])
      expect(ruleTier(k)).toBe("summary")
    for (const p of ["altimate-core.equivalence:", "impact-analysis:", "schema.detect-pii:", "contract-check:", "data.diff:"])
      expect(keys.filter((k) => k.startsWith(p) && DEFAULT_RULE_TIERS[k] === "off")).toEqual([])
  })
})

describe("inline posting policy", () => {
  const inlineAt = (i: number, over: Partial<Parameters<typeof makeFinding>[0]> = {}) =>
    finding({
      severity: "warning",
      category: "sql_quality",
      tier: "inline",
      model: `m${i}`,
      file: `models/m${i}.sql`,
      startLine: 3,
      title: `m${i}: inline issue ${i}`,
      ...over,
    })

  test("at most inlineBudget new comments; the rest are deferred and stay in the summary", () => {
    const env = buildEnvelope({ findings: Array.from({ length: 12 }, (_, i) => inlineAt(i)), tier: "lite", mode: "comment" })
    const { comments, deferred } = inlineComments(env)
    expect(comments).toHaveLength(10)
    expect(deferred).toHaveLength(2)
    const md = renderSummary(env)
    expect(md).toContain("### Inline (10)")
    for (const f of deferred) expect(md).toContain(`**${f.title}**`)
  })

  test("the budget is per PR: findings already posted count, so deferred ones do not trickle in on later pushes", () => {
    const fs = Array.from({ length: 12 }, (_, i) => inlineAt(i))
    const env = buildEnvelope({ findings: fs, tier: "lite", mode: "comment" })
    // Five already on the PR: five more fit, two stay deferred.
    const some = inlineComments(env, new Set(fs.slice(0, 5).map((f) => f.id)))
    expect(some.comments).toHaveLength(5)
    expect(some.deferred).toHaveLength(2)
    // An unchanged re-run after the first run posted ten: nothing new inline,
    // and the two deferred findings stay in full in the summary.
    const first = inlineComments(env)
    const onPr = new Set(first.posted.map((f) => f.id))
    const again = inlineComments(env, onPr)
    expect(again.comments).toHaveLength(0)
    expect(again.deferred.map((f) => f.id)).toEqual(first.deferred.map((f) => f.id))
    const md = renderSummary(env, { alreadyPosted: onPr })
    expect(md).toContain("### Inline (10)")
    for (const f of first.deferred) expect(md).toContain(`**${f.title}**`)
  })

  test("findings below the severity floor, summary-tier rules and pre-existing lines are never inline", () => {
    const env = buildEnvelope({
      findings: [
        inlineAt(1, { severity: "suggestion" }),
        inlineAt(2, { tier: "summary" }),
        inlineAt(3, { preExisting: true }),
        inlineAt(4, { startLine: undefined }),
      ],
      tier: "lite",
      mode: "comment",
    })
    expect(inlineComments(env).comments).toHaveLength(0)
    const md = renderSummary(env)
    expect(md).not.toContain("### Inline")
    expect(md).toContain("<details><summary>Pre-existing (1)</summary>")
    expect(md).toContain("m3: inline issue 3")
  })

  test("AI-lane findings follow their tier like any other rule", () => {
    const ai = (tier?: "inline" | "summary") =>
      finding({
        severity: "warning",
        category: "sql_quality",
        startLine: 3,
        title: "m: ai finding",
        evidence: { tool: "ai-review", result: {} },
        ...(tier ? { tier } : {}),
      })
    expect(inlineComments(buildEnvelope({ findings: [ai("inline")], tier: "lite", mode: "comment" })).comments).toHaveLength(1)
    expect(inlineComments(buildEnvelope({ findings: [ai("summary")], tier: "lite", mode: "comment" })).comments).toHaveLength(0)
  })

  test("most severe, then most confident, then file and line first", () => {
    const env = buildEnvelope({
      findings: [
        inlineAt(1, { confidence: "low", file: "models/a.sql" }),
        inlineAt(2, { file: "models/b.sql", startLine: 9 }),
        inlineAt(3, { file: "models/b.sql", startLine: 2 }),
        inlineAt(4, { severity: "critical", category: "lineage_breakage", file: "models/z.sql" }),
      ],
      tier: "lite",
      mode: "comment",
    })
    expect(inlineComments(env).comments.map((c) => `${c.path}:${c.line}`)).toEqual([
      "models/z.sql:3",
      "models/b.sql:2",
      "models/b.sql:9",
      "models/a.sql:3",
    ])
  })

  test("the envelope's posting policy sets the budget and floor", () => {
    const env = buildEnvelope({
      findings: [inlineAt(1), inlineAt(2), inlineAt(3, { severity: "suggestion" })],
      tier: "lite",
      mode: "comment",
      policy: { source: "base", hash: "h", posting: { inlineBudget: 1, inlineSeverityFloor: "suggestion", silentWhenClean: true } },
    })
    const { comments, deferred } = inlineComments(env)
    expect(comments).toHaveLength(1)
    expect(deferred).toHaveLength(2)
  })

  test("local output renders every finding in full", () => {
    const env = buildEnvelope({ findings: [inlineAt(1, { body: "the detail" })], tier: "lite", mode: "comment" })
    expect(renderSummary(env)).not.toContain("the detail")
    expect(renderSummary(env, { inline: false })).toContain("the detail")
  })
})

describe("output form", () => {
  const head = "select\n  id\n  , new_col\n  , other_col\n\nfrom src"
  const added = new Map([["models/m.sql", new Set([3, 4])]])
  const getContent = async () => head
  const withSuggestion = (startLine: number, endLine: number, replacement: string) =>
    finding({
      severity: "warning",
      category: "sql_quality",
      title: "m: ai finding",
      startLine,
      evidence: { tool: "ai-review", result: {} },
      tier: "inline",
      suggestion: { startLine, endLine, replacement },
    })

  test("a valid suggestion renders a suggestion fence over its line range", async () => {
    const [f] = await validateSuggestions([withSuggestion(3, 4, "  , new_col\n  , other_col_v2")], getContent, added)
    expect(f.suggestion).toBeDefined()
    const [c] = inlineComments(buildEnvelope({ findings: [f], tier: "lite", mode: "comment" })).comments
    expect(c.body).toContain("```suggestion\n  , new_col\n  , other_col_v2\n```")
    expect({ start_line: c.start_line, start_side: c.start_side, line: c.line, side: c.side }).toEqual({
      start_line: 3,
      start_side: "RIGHT",
      line: 4,
      side: "RIGHT",
    })
  })

  test("a one-line suggestion sets only `line`", async () => {
    const [f] = await validateSuggestions([withSuggestion(3, 3, "  , new_col_v2")], getContent, added)
    const [c] = inlineComments(buildEnvelope({ findings: [f], tier: "lite", mode: "comment" })).comments
    expect(c.line).toBe(3)
    expect(c.start_line).toBeUndefined()
  })

  test("a range outside the added lines, past the file end, or unchanged degrades to a text block", async () => {
    const cases = [
      withSuggestion(2, 3, "  id\n  , x"), // line 2 is context, not added
      withSuggestion(3, 3, "  , new_col"), // replacement equals the current line
    ]
    const out = await validateSuggestions(cases, getContent, added)
    const past = await validateSuggestions(
      [withSuggestion(3, 4, "x")],
      async () => "select\n  id\n  , new_col",
      added,
    )
    for (const f of [...out, ...past]) {
      expect(f.suggestion).toBeUndefined()
      expect(f.body).toContain("Suggested fix:\n```sql\n")
      const [c] = inlineComments(buildEnvelope({ findings: [f], tier: "lite", mode: "comment" })).comments
      expect(c.body).not.toContain("```suggestion")
      expect(c.start_line).toBeUndefined()
    }
  })

  test("long bodies are clamped when rendered; the envelope keeps the full text", () => {
    const body = Array.from({ length: 40 }, (_, i) => `Sentence number ${i} explains the problem.`).join(" ")
    const f = finding({ severity: "warning", category: "sql_quality", tier: "inline", startLine: 3, body })
    const env = buildEnvelope({ findings: [f], tier: "lite", mode: "comment" })
    expect(env.findings[0].body).toBe(body)
    const [c] = inlineComments(env).comments
    expect(c.body).not.toContain(body)
    expect(c.body).toContain("explains the problem.…")
    const clamped = clampBody(body)
    expect(clamped.length).toBeLessThanOrEqual(BODY_MAX_CHARS)
    expect(clamped.endsWith("problem.…")).toBe(true)
    expect(renderSummary(env, { inline: false })).toContain(clamped)
    expect(clampBody("short")).toBe("short")
  })

  test("a clamp inside a code fence closes the fence", () => {
    const body = "Use this instead:\n```sql\n" + "select a, b from t\n".repeat(60) + "```"
    const out = clampBody(body, 200)
    expect((out.match(/^```/gm) ?? []).length % 2).toBe(0)
  })

  test("the matched source line is never quoted in posted text or the envelope: the location is", async () => {
    // A key-id-shaped literal on the flagged line, built at run time.
    const keyId = "AK" + "IA" + "Q".repeat(4) + "7".repeat(4) + "WXYZ" + "2345"
    const flagged = `where id not in (select id from b where k = '${keyId}')`
    const sql = `select id from a\n${flagged}`
    const env = await runReview({
      changedFiles: [{ path: "models/m.sql", status: "added", diff: `@@ -0,0 +1,2 @@\n+select id from a\n+${flagged}\n` }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"] },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: {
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
      } as ReviewRunner,
      getContent: async () => sql,
      forceTier: "full",
    })
    const f = env.findings.find((x) => x.rule === "dbt-patterns:not-in-nullable")
    expect(f?.startLine).toBe(2)
    // The rule and the line number stay; the matched text does not.
    expect(f!.evidence?.result).toEqual({ rule: "not_in_nullable" })
    expect(JSON.stringify(env)).not.toContain(keyId)
    const md = renderSummary(env, { inline: false })
    expect(md).toContain("`models/m.sql:2`")
    expect(md).not.toContain(keyId)
    const inline = inlineComments({ ...env, findings: env.findings.map((x) => ({ ...x, tier: "inline" as const })) })
    expect(inline.comments.length).toBeGreaterThan(0)
    for (const c of inline.comments) expect(c.body).not.toContain(keyId)
  })
})

describe("anchoring rule findings by their matched line", () => {
  const runner = {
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
  } as ReviewRunner

  // Head lines: 1 select id, 2 from t, 3 qualify (context), 4 qualify (added), 5 where x = 1, 6 qualify (added again)
  const QDIFF = [
    "@@ -1,3 +1,6 @@",
    " select id",
    " from t",
    " qualify row_number() over (partition by id order by d) = 1",
    "+  qualify row_number() over (partition by k order by d) = 1 -- latest",
    "+where x = 1",
    "+  qualify row_number() over (partition by k order by d) = 1 -- latest",
  ].join("\n")
  const file = { path: "models/m.sql", status: "modified" as const, diff: QDIFF }
  const withLine = (line: string) => finding({ evidence: { tool: "rule-catalog", result: { rule: "x", line } } })

  test("the hunk walker yields head-side lines that agree with scanDiffLines", () => {
    const rows = [...walkDiffLines(DIFF)]
    expect(rows.map((r) => `${r.kind}${r.line}`)).toEqual([" 1", " 2", "+3", "+4", " 5", " 6"])
    expect(rows[2].text).toBe("  , new_col")
    const { commentable, added } = scanDiffLines(DIFF)
    expect([...commentable]).toEqual(rows.map((r) => r.line))
    expect([...added]).toEqual(rows.filter((r) => r.kind === "+").map((r) => r.line))
  })

  test("a catalog rule records the raw added line, not the comment-stripped one", () => {
    const added = ["select id from t", "  qualify row_number() over (partition by k order by d) = 1 -- latest"]
    const f = evaluateCatalog(file, added.join("\n"), added, [], DEFAULT_RUBRIC, { dialect: "postgres", dialectKnown: true }).find(
      (x) => (x.evidence?.result as { rule?: string }).rule === "qualify-unsupported",
    )
    expect((f!.evidence!.result as { line?: string }).line).toBe(added[1])
  })

  test("a finding whose text is on an added line gets that line, and it posts inline when its rule is inline-tier", () => {
    const [f] = anchorByEvidence([withLine("  qualify row_number() over (partition by k order by d) = 1 -- latest")], [file])
    expect(f.startLine).toBe(4)
    expect(f.endLine).toBe(4)
    const [g] = markPreExisting([{ ...f, severity: "warning", tier: "inline" }], [file])
    expect(g.preExisting).toBeUndefined()
    const { comments } = inlineComments(buildEnvelope({ findings: [g], tier: "lite", mode: "comment" }))
    expect(comments.map((c) => c.line)).toEqual([4])
  })

  test("text only on a context line anchors there and is marked pre-existing", () => {
    const [f] = markPreExisting(anchorByEvidence([withLine("qualify row_number() over (partition by id order by d) = 1")], [file]), [file])
    expect(f.startLine).toBe(3)
    expect(f.preExisting).toBe(true)
  })

  test("text absent from the diff leaves the finding without a line", () => {
    const [f] = anchorByEvidence([withLine("select something_else from nowhere")], [file])
    expect(f.startLine).toBeUndefined()
    const [g] = anchorByEvidence([withLine("where x = 1")], [{ ...file, path: "models/other.sql" }])
    expect(g.startLine).toBeUndefined()
  })

  test("duplicate added lines anchor to the first; surrounding whitespace is ignored", () => {
    const [f] = anchorByEvidence([withLine("\tqualify row_number() over (partition by k order by d) = 1 -- latest   ")], [file])
    expect(f.startLine).toBe(4)
  })

  test("a long fragment matches inside an added line; a short one does not", () => {
    const [long] = anchorByEvidence([withLine("over (partition by k order by d)")], [file])
    expect(long.startLine).toBe(4)
    const [short] = anchorByEvidence([withLine("x = 1 --")], [file])
    expect(short.startLine).toBeUndefined()
  })

  test("a finding that already has a line keeps it", () => {
    const [f] = anchorByEvidence([{ ...withLine("where x = 1"), startLine: 1, endLine: 1 }], [file])
    expect(f.startLine).toBe(1)
  })

  test("a dbt-patterns detector's recorded line anchors", () => {
    const diff = "@@ -1,2 +1,3 @@\n select id from a\n+where id not in (select id from b)\n from_here\n"
    const changed = { path: "models/m.sql", status: "modified" as const, diff }
    const found = detectModelPatterns(changed, "select id from a\nwhere id not in (select id from b)\n", DEFAULT_RUBRIC)
    const notIn = found.find((f) => (f.evidence?.result as { rule?: string }).rule === "not_in_nullable")
    expect(notIn).toBeDefined()
    expect(anchorByEvidence([notIn!], [changed])[0].startLine).toBe(2)
  })

  test("the dedup detector records the added line that opens the window", () => {
    const sql = "select *\nfrom (\n  select *, row_number() over (\n    partition by id\n  ) as rn\n  from t\n)\nwhere rn = 1\n"
    const diff = "@@ -0,0 +1,8 @@\n" + sql.trimEnd().split("\n").map((l) => `+${l}`).join("\n") + "\n"
    const changed = { path: "models/m.sql", status: "added" as const, diff }
    const f = detectModelPatterns(changed, sql, DEFAULT_RUBRIC).find(
      (x) => (x.evidence?.result as { rule?: string }).rule === "dedup_no_tiebreaker",
    )
    expect((f!.evidence!.result as { line?: string }).line).toBe("  select *, row_number() over (")
    expect(anchorByEvidence([f!], [changed])[0].startLine).toBe(3)
  })

  test("end to end: an inline-tier catalog rule becomes an inline comment on its line", async () => {
    const sql = "select id\nfrom t\nqualify row_number() over (partition by id order by d desc) = 1\n"
    const env = await runReview({
      changedFiles: [
        {
          path: "models/m.sql",
          status: "modified",
          diff: "@@ -1,2 +1,3 @@\n select id\n from t\n+qualify row_number() over (partition by id order by d desc) = 1\n",
        },
      ],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"], dialect: "postgres" },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner,
      getContent: async () => sql,
      forceTier: "full",
      dialectKnown: true,
    })
    const f = env.findings.find((x) => x.rule === "rule-catalog:qualify-unsupported")
    expect(f).toBeDefined()
    expect(f!.tier).toBe("inline")
    expect(f!.startLine).toBe(3)
    expect(f!.preExisting).toBeUndefined()
    const { comments } = inlineComments(env)
    expect(comments.find((c) => c.body.includes(findingMarker(f!.id)))?.line).toBe(3)
  })

  test("a core check issue on a Jinja model anchors by its compiled line's text", async () => {
    const raw = "with o as (\n  select * from {{ ref('orders') }}\n)\nselect *,\n  row_number() over (partition by order_id order by ordered_at desc) as rn\nfrom o\n"
    const compiled = "with o as (\n\n  select * from \"db\".\"main\".\"orders\"\n\n)\nselect *,\n  row_number() over (partition by order_id order by ordered_at desc) as rn\nfrom o\n"
    const diff = "@@ -1,4 +1,6 @@\n with o as (\n   select * from {{ ref('orders') }}\n )\n-select * from o\n+select *,\n+  row_number() over (partition by order_id order by ordered_at desc) as rn\n+from o\n"
    const review = (line: number) =>
      runReview({
        changedFiles: [{ path: "models/m.sql", status: "modified", diff }],
        config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["sql_quality"] },
        rubric: DEFAULT_RUBRIC,
        mode: "comment",
        runner: {
          ...runner,
          async check() {
            return { issues: [{ rule: "non_deterministic_dedup", message: "ROW_NUMBER() orders only by time", line, severity: "warning" }], ran: true }
          },
        } as ReviewRunner,
        getContent: async () => raw,
        getCompiled: async () => compiled,
        forceTier: "full",
      })
    const dedup = (env: Awaited<ReturnType<typeof review>>) => env.findings.find((x) => x.rule === "altimate-core.check:non-deterministic-dedup")
    // Compiled line 7 is the window: found on head line 5 of the raw file.
    expect(dedup(await review(7))?.startLine).toBe(5)
    // Compiled line 3 (the expanded ref) is not in the raw file; line 5 (`)`) is too short to be specific.
    for (const line of [3, 5]) {
      const f = dedup(await review(line))
      expect(f).toBeDefined()
      expect(f!.startLine).toBeUndefined()
    }
  })

  describe("non-deterministic-dedup whose compiled text is not in the raw diff", () => {
    const MSG = "ROW_NUMBER() orders only by time/date column(s) [_airbyte_extracted_at] with no unique tiebreaker."
    const review = (raw: string, diff: string, compiled: string, line: number, message = MSG) =>
      runReview({
        changedFiles: [{ path: "models/m.sql", status: "added", diff }],
        config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["sql_quality"] },
        rubric: DEFAULT_RUBRIC,
        mode: "comment",
        runner: {
          ...runner,
          async check() {
            return { issues: [{ rule: "non_deterministic_dedup", message, line, severity: "warning" }], ran: true }
          },
        } as ReviewRunner,
        getContent: async () => raw,
        getCompiled: async () => compiled,
        forceTier: "full",
      }).then((env) => env.findings.find((x) => x.rule === "altimate-core.check:non-deterministic-dedup")!)
    const added = (raw: string) => {
      const rows = raw.trimEnd().split("\n")
      return `@@ -0,0 +1,${rows.length} @@\n` + rows.map((l) => `+${l}`).join("\n") + "\n"
    }
    const compiled =
      "with source as (\n  select * from raw.t\n)\n, most_recent_source as (\n  select *\n  , row_number() over ( partition by id order by _airbyte_extracted_at desc) as row_num\n  from source\n)\nselect * from most_recent_source where row_num = 1\n"

    test("a dedup macro call: the added line that orders by the named column", async () => {
      const raw =
        "with source as (\n  select * from {{ source('raw', 't') }}\n)\n\n-- dedupe the raw table\n{{ deduplicate_raw_table(order_by='_airbyte_extracted_at' , partition_columns = 'id') }}\n\nselect * from most_recent_source\n"
      const f = await review(raw, added(raw), compiled, 6)
      expect(f.startLine).toBe(6)
    })

    test("a Jinja-built window: the added row_number line naming the column wins over a later order by", async () => {
      const raw =
        "select *,\n  row_number() over (partition by {{ key }} order by _airbyte_extracted_at desc) as rn\nfrom t\norder by _airbyte_extracted_at\n"
      const f = await review(raw, added(raw), compiled, 6)
      expect(f.startLine).toBe(2)
    })

    test("no added line names the column: no line", async () => {
      const raw = "{{ deduplicate_raw_table(partition_columns = 'id') }}\nselect * from most_recent_source\n"
      expect((await review(raw, added(raw), compiled, 6)).startLine).toBeUndefined()
      const named = "{{ deduplicate_raw_table(order_by='_airbyte_extracted_at') }}\n"
      expect((await review(named, added(named), compiled, 6, "ROW_NUMBER() orders only by time")).startLine).toBeUndefined()
    })
  })
})
