import { describe, test, expect, spyOn } from "bun:test"
import * as RuleCatalog from "../../src/altimate/review/rule-catalog"
import { provenNewPii } from "../../src/altimate/review/verdict"
import {
  makeFinding,
  fingerprint,
  parseJsonl,
  toJsonl,
  dedupe,
  type Finding,
  DEFAULT_RUBRIC,
  Rubric,
  exclusionReason,
  clampSeverity,
  computeIdealVerdict,
  applyMode,
  VCS_EVENT,
  buildEnvelope,
  signEnvelope,
  verifyEnvelope,
  applyOverride,
  classifyDbtFile,
  shouldReview,
  classifyPR,
  classifyFile,
  compilePathTokenResolver,
  RISK_TOKEN_PRESETS,
  type ChangedFile,
  runReview,
  modelNameFromPath,
  type ReviewRunner,
  type ImpactResult,
  type EquivalenceResult,
  renderSummary,
  inlineComments,
  parseReviewConfig,
  resolveRubric,
  DEFAULT_REVIEW_CONFIG,
} from "../../src/altimate/review"

/** Detection tests below exercise rules the default posting policy turns off;
 *  report every rule so they still see the lane's output. */
const SHOW_ALL_RULES = { "*": "summary" } as const

// ---------------------------------------------------------------------------
// finding.ts
// ---------------------------------------------------------------------------
describe("finding", () => {
  test("fingerprint is stable and identity-based (ignores line/body)", () => {
    const a = fingerprint({ category: "lineage_breakage", file: "models/a.sql", model: "a", ruleKey: "drop" })
    const b = fingerprint({ category: "lineage_breakage", file: "models/a.sql", model: "a", ruleKey: "drop" })
    const c = fingerprint({ category: "lineage_breakage", file: "models/a.sql", model: "a", ruleKey: "rename" })
    expect(a).toBe(b)
    expect(a).not.toBe(c)
    expect(a.startsWith("f_")).toBe(true)
  })

  test("makeFinding auto-assigns fingerprint from ruleKey", () => {
    const f1 = makeFinding({
      severity: "warning",
      category: "sql_quality",
      title: "SELECT * detected",
      body: "avoid select star",
      file: "models/x.sql",
      ruleKey: "no-select-star",
    })
    const f2 = makeFinding({
      severity: "warning",
      category: "sql_quality",
      title: "SELECT * detected on line 9", // different title/body
      body: "different wording",
      file: "models/x.sql",
      ruleKey: "no-select-star",
    })
    expect(f1.id).toBe(f2.id) // identity survives rewording
  })

  test("parseJsonl tolerates malformed lines", () => {
    const good = makeFinding({
      severity: "critical",
      category: "pii_exposure",
      title: "pii",
      body: "b",
      file: "m.sql",
      ruleKey: "pii",
    })
    const jsonl = [toJsonl([good]), "{not json", "// a comment", '{"foo":"bar"}'].join("\n")
    const { findings, skipped } = parseJsonl(jsonl)
    expect(findings.length).toBe(1)
    expect(skipped).toBe(2) // bad json + invalid finding shape; comment ignored not counted
  })

  test("dedupe keeps highest severity per fingerprint", () => {
    const base = { category: "sql_quality" as const, file: "m.sql", title: "t", body: "b", ruleKey: "r" }
    const sug = makeFinding({ ...base, severity: "suggestion" })
    const warn = makeFinding({ ...base, severity: "warning" })
    const out = dedupe([sug, warn])
    expect(out.length).toBe(1)
    expect(out[0].severity).toBe("warning")
  })
})

// ---------------------------------------------------------------------------
// rubric.ts
// ---------------------------------------------------------------------------
describe("rubric", () => {
  test("UNKNOWN/low confidence can never be critical (the safety invariant)", () => {
    expect(clampSeverity("semantic_change", "critical", "unknown")).toBe("warning")
    expect(clampSeverity("lineage_breakage", "critical", "low")).toBe("warning")
    expect(clampSeverity("pii_exposure", "critical", "high")).toBe("critical")
  })

  test("exclusion: non-prod models are skipped", () => {
    const f = makeFinding({
      severity: "warning",
      category: "warehouse_cost",
      title: "scan",
      body: "x",
      file: "models/dev/scratch.sql",
      ruleKey: "scan",
    })
    expect(exclusionReason(f, DEFAULT_RUBRIC)).toContain("non-prod")
  })

  test("exclusion: a finding that breaks dbt parse is kept in a scratch folder", () => {
    for (const rule of ["dbt-project-rules:yaml-parse-error", "dbt-project-rules:doc-block-missing"]) {
      const f = makeFinding({ severity: "warning", category: "sql_correctness", title: "parse", body: "x", file: "models/base/scratch/base.yml", ruleKey: "parse", rule })
      expect(exclusionReason(f, DEFAULT_RUBRIC)).toBeNull()
    }
  })

  test("exclusion: SELECT * allowed in staging", () => {
    const f = makeFinding({
      severity: "suggestion",
      category: "warehouse_cost",
      title: "SELECT * found",
      body: "select * from t",
      file: "models/staging/stg_x.sql",
      model: "stg_x",
      ruleKey: "select-star",
    })
    expect(exclusionReason(f, DEFAULT_RUBRIC)).toContain("staging")
  })
})

// ---------------------------------------------------------------------------
// verdict.ts
// ---------------------------------------------------------------------------
describe("verdict", () => {
  // Engine findings: only the deterministic engine decides the verdict.
  const mk = (severity: Finding["severity"], category: any = "sql_quality") =>
    makeFinding({
      severity,
      category,
      title: "t",
      body: "b",
      file: `m_${Math.random()}.sql`,
      evidence: { tool: "altimate_core.check", result: {} },
      ruleKey: String(Math.random()),
    })

  test("empty findings → APPROVE", () => {
    expect(computeIdealVerdict([], DEFAULT_RUBRIC)).toBe("APPROVE")
  })

  test("blocking-category critical → REQUEST_CHANGES", () => {
    expect(computeIdealVerdict([mk("critical", "lineage_breakage")], DEFAULT_RUBRIC)).toBe("REQUEST_CHANGES")
  })

  test("non-blocking critical does not force block by category", () => {
    // sql_quality is not in blockOn; a lone non-blocking critical → COMMENT
    expect(computeIdealVerdict([mk("critical", "sql_quality")], DEFAULT_RUBRIC)).toBe("COMMENT")
  })

  test(">= threshold warnings → REQUEST_CHANGES (risk pattern)", () => {
    const f = [mk("warning"), mk("warning"), mk("warning")]
    expect(computeIdealVerdict(f, DEFAULT_RUBRIC)).toBe("REQUEST_CHANGES")
  })

  test("unknown-confidence warnings do NOT accumulate into a block", () => {
    const u = (i: number) =>
      makeFinding({
        severity: "warning",
        category: "semantic_change",
        title: "t" + i,
        body: "b",
        file: `m${i}.sql`,
        confidence: "unknown",
        ruleKey: "r" + i,
      })
    // Three unprovable refactors must not fail the gate.
    expect(computeIdealVerdict([u(1), u(2), u(3)], DEFAULT_RUBRIC)).toBe("COMMENT")
  })

  test("advisory AI warnings do NOT accumulate into a block (gate-mode safe)", () => {
    // The LLM lane is advisory-only: even ≥ threshold confident AI warnings must NOT
    // force REQUEST_CHANGES (otherwise a chatty/prompt-injected review could block).
    const ai = (i: number) =>
      makeFinding({
        severity: "warning",
        category: "sql_quality",
        title: "ai" + i,
        body: "b",
        file: `m${i}.sql`,
        confidence: "medium",
        evidence: { tool: "ai-review", result: {} },
        ruleKey: `ai:sql_quality:t${i}`,
      })
    expect(computeIdealVerdict([ai(1), ai(2), ai(3), ai(4)], DEFAULT_RUBRIC)).toBe("COMMENT")
    // A mix: 2 deterministic warnings + many AI warnings still must not reach the
    // threshold of 3 deterministic-confident warnings on the strength of AI alone.
    expect(computeIdealVerdict([mk("warning"), mk("warning"), ai(1), ai(2)], DEFAULT_RUBRIC)).toBe("COMMENT")
  })

  test("single suggestion → COMMENT", () => {
    expect(computeIdealVerdict([mk("suggestion")], DEFAULT_RUBRIC)).toBe("COMMENT")
  })

  test("the bot NEVER emits a formal APPROVE review event", () => {
    // A bot approval could satisfy branch protection and merge a PR without human
    // sign-off. An APPROVE verdict must post a COMMENT review event instead.
    expect(VCS_EVENT.APPROVE).toBe("COMMENT")
    expect(Object.values(VCS_EVENT)).not.toContain("APPROVE")
  })

  test("comment mode softens REQUEST_CHANGES → COMMENT", () => {
    expect(applyMode("REQUEST_CHANGES", "comment")).toBe("COMMENT")
    expect(applyMode("REQUEST_CHANGES", "gate")).toBe("REQUEST_CHANGES")
  })

  test("composition: computeIdealVerdict → applyMode → VCS_EVENT maps to the right event in both modes", () => {
    // Adversarial composition test. The static-map test guards the table in
    // isolation; this asserts the POSITIVE expected GitHub event for every
    // verdict-producing finding-set across both modes, so a regression at any
    // layer (computeIdealVerdict, applyMode, or the map) is caught — not just a
    // resurrected APPROVE path. Each case lists [findings, gate event, comment event].
    type Event = "COMMENT" | "REQUEST_CHANGES"
    const cases: Array<{ findings: Finding[]; gate: Event; comment: Event }> = [
      { findings: [], gate: "COMMENT", comment: "COMMENT" }, // ideal APPROVE → never a formal APPROVE
      { findings: [mk("suggestion")], gate: "COMMENT", comment: "COMMENT" }, // ideal COMMENT
      { findings: [mk("critical", "lineage_breakage")], gate: "REQUEST_CHANGES", comment: "COMMENT" }, // blocking critical
      { findings: [mk("warning"), mk("warning"), mk("warning")], gate: "REQUEST_CHANGES", comment: "COMMENT" }, // risk pattern
    ]
    for (const { findings, gate, comment } of cases) {
      const gateEnv = buildEnvelope({ findings, tier: "full", mode: "gate" })
      const commentEnv = buildEnvelope({ findings, tier: "full", mode: "comment" })
      expect(VCS_EVENT[gateEnv.verdict]).toBe(gate)
      expect(VCS_EVENT[commentEnv.verdict]).toBe(comment)
      // No mode/finding combination may ever emit a formal APPROVE.
      expect(VCS_EVENT[gateEnv.verdict]).not.toBe("APPROVE")
      expect(VCS_EVENT[commentEnv.verdict]).not.toBe("APPROVE")
    }

    // Separation of semantic verdict vs VCS event: with no findings in gate mode
    // the internal verdict is still APPROVE (audit signal preserved), but the
    // posted event is COMMENT — the bot never formally approves.
    const approve = buildEnvelope({ findings: [], tier: "full", mode: "gate" })
    expect(approve.verdict).toBe("APPROVE")
    expect(approve.idealVerdict).toBe("APPROVE")
    expect(VCS_EVENT[approve.verdict]).toBe("COMMENT")

    // Comment mode preserves the would-have-blocked audit trail: idealVerdict is
    // REQUEST_CHANGES while the gated verdict (and event) soften to COMMENT.
    const softened = buildEnvelope({ findings: [mk("critical", "lineage_breakage")], tier: "full", mode: "comment" })
    expect(softened.idealVerdict).toBe("REQUEST_CHANGES")
    expect(softened.verdict).toBe("COMMENT")
    expect(VCS_EVENT[softened.verdict]).toBe("COMMENT")
  })

  test("envelope signs and verifies; tamper is detected", () => {
    const env = buildEnvelope({
      findings: [mk("critical", "pii_exposure")],
      tier: "full",
      mode: "gate",
      generatedAt: "2026-05-29T00:00:00Z",
    })
    const signed = signEnvelope(env, "test-key")
    expect(signed.signature).toBeDefined()
    expect(verifyEnvelope(signed, "test-key")).toBe(true)
    expect(verifyEnvelope(signed, "wrong-key")).toBe(false)
    const tampered = { ...signed, verdict: "APPROVE" as const }
    expect(verifyEnvelope(tampered, "test-key")).toBe(false)
  })

  test("--force-tier audit fields are set whenever the flag is passed (even when forced == classified)", () => {
    // Simulates orchestrate.ts's audit-envelope construction for the two
    // --force-tier cases. Ensures we never silently bypass the audit trail
    // just because the forced value happens to match the classifier's tier.
    // Regression guard for the post-R18 review finding.
    const withForcedDifferent = buildEnvelope({
      findings: [],
      tier: "full",
      mode: "comment",
      tierForced: true,
      tierClassified: "trivial",
      tierReasons: ["forced via --force-tier=full (classifier said trivial)"],
    })
    expect(withForcedDifferent.tierForced).toBe(true)
    expect(withForcedDifferent.tierClassified).toBe("trivial")

    const withForcedSame = buildEnvelope({
      findings: [],
      tier: "full",
      mode: "comment",
      tierForced: true,
      tierClassified: "full",
      tierReasons: ["forced via --force-tier=full (classifier said full)"],
    })
    expect(withForcedSame.tierForced).toBe(true)
    expect(withForcedSame.tierClassified).toBe("full")

    const notForced = buildEnvelope({ findings: [], tier: "lite", mode: "comment" })
    expect(notForced.tierForced).toBeUndefined()
    expect(notForced.tierClassified).toBeUndefined()
  })

  test("envelope schema rejects inconsistent tierForced / tierClassified (PR #1027 consensus MINOR #2)", async () => {
    // Direct-parse invariants at the envelope boundary. `runReview` never
    // builds an inconsistent envelope, but a hand-built envelope with
    // `tierForced: true` and no `tierClassified` (or vice versa) is a
    // silent audit-metadata break — the signed body claims a bypass but
    // records no origin tier, or vice versa. The zod `superRefine`
    // makes both states unparseable and unsignable.
    const { VerdictEnvelope: EnvelopeSchema } = await import("../../src/altimate/review/verdict")

    const goodBothPresent = EnvelopeSchema.safeParse({
      version: "1",
      verdict: "APPROVE",
      idealVerdict: "APPROVE",
      mode: "comment",
      tier: "full",
      tierForced: true,
      tierClassified: "trivial",
      findings: [],
      summary: { critical: 0, warning: 0, suggestion: 0, degraded: false },
      engine: { reviewer: "test/1" },
    })
    expect(goodBothPresent.success).toBe(true)

    const goodBothAbsent = EnvelopeSchema.safeParse({
      version: "1",
      verdict: "APPROVE",
      idealVerdict: "APPROVE",
      mode: "comment",
      tier: "lite",
      findings: [],
      summary: { critical: 0, warning: 0, suggestion: 0, degraded: false },
      engine: { reviewer: "test/1" },
    })
    expect(goodBothAbsent.success).toBe(true)

    const badForcedOnly = EnvelopeSchema.safeParse({
      version: "1",
      verdict: "APPROVE",
      idealVerdict: "APPROVE",
      mode: "comment",
      tier: "full",
      tierForced: true,
      // tierClassified missing — inconsistent audit metadata
      findings: [],
      summary: { critical: 0, warning: 0, suggestion: 0, degraded: false },
      engine: { reviewer: "test/1" },
    })
    expect(badForcedOnly.success).toBe(false)

    const badClassifiedOnly = EnvelopeSchema.safeParse({
      version: "1",
      verdict: "APPROVE",
      idealVerdict: "APPROVE",
      mode: "comment",
      tier: "full",
      // tierForced missing but tierClassified claims an origin
      tierClassified: "trivial",
      findings: [],
      summary: { critical: 0, warning: 0, suggestion: 0, degraded: false },
      engine: { reviewer: "test/1" },
    })
    expect(badClassifiedOnly.success).toBe(false)

    const badForcedFalse = EnvelopeSchema.safeParse({
      version: "1",
      verdict: "APPROVE",
      idealVerdict: "APPROVE",
      mode: "comment",
      tier: "lite",
      // `tierForced: false` is not a legitimate state — the marker exists to
      // record forced runs; unforced runs must omit it entirely.
      tierForced: false,
      findings: [],
      summary: { critical: 0, warning: 0, suggestion: 0, degraded: false },
      engine: { reviewer: "test/1" },
    })
    expect(badForcedFalse.success).toBe(false)
  })

  test("tierForced + tierClassified are covered by the signature (tampering detected)", () => {
    // Confirms the audit fields live inside the signed canonical body — a
    // tampered envelope claiming a natural tier when a bypass ran can't slip
    // past verifyEnvelope.
    const signed = signEnvelope(
      buildEnvelope({
        findings: [],
        tier: "full",
        mode: "comment",
        tierForced: true,
        tierClassified: "trivial",
        tierReasons: ["forced via --force-tier=full (classifier said trivial)"],
        generatedAt: "2026-05-29T00:00:00Z",
      }),
      "k",
    )
    expect(verifyEnvelope(signed, "k")).toBe(true)
    const strippedForce = { ...signed, tierForced: undefined, tierClassified: undefined, tierReasons: undefined }
    expect(verifyEnvelope(strippedForce, "k")).toBe(false)
  })

  test("tampering a NESTED finding field is detected (signature covers findings)", () => {
    const f = makeFinding({
      severity: "warning",
      category: "sql_quality",
      title: "t",
      body: "b",
      file: "m.sql",
      ruleKey: "r",
    })
    const signed = signEnvelope(
      buildEnvelope({ findings: [f], tier: "lite", mode: "comment", generatedAt: "2026-05-29T00:00:00Z" }),
      "k",
    )
    expect(verifyEnvelope(signed, "k")).toBe(true)
    const tampered = { ...signed, findings: [{ ...signed.findings[0], severity: "critical" as const }] }
    expect(verifyEnvelope(tampered, "k")).toBe(false)
  })

  test("break-glass override records prior verdict and re-signs", () => {
    const env = signEnvelope(
      buildEnvelope({ findings: [mk("critical", "contract_violation")], tier: "full", mode: "gate" }),
      "k",
    )
    const overridden = applyOverride(env, "alice", "hotfix", "k")
    expect(overridden.verdict).toBe("COMMENT")
    expect(overridden.override?.priorVerdict).toBe("REQUEST_CHANGES")
    expect(verifyEnvelope(overridden, "k")).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// diff-filter.ts + risk-tier.ts
// ---------------------------------------------------------------------------
describe("diff-filter", () => {
  test("skips build artifacts, keeps models/macros/snapshots", () => {
    expect(shouldReview("target/compiled/x.sql")).toBe(false)
    expect(shouldReview("dbt_packages/dbt_utils/x.sql")).toBe(false)
    expect(shouldReview("target/manifest.json")).toBe(false)
    expect(shouldReview("models/marts/fct_orders.sql")).toBe(true)
    expect(shouldReview("macros/x.sql")).toBe(true)
    expect(shouldReview("snapshots/s.sql")).toBe(true)
  })

  test("classifies dbt file kinds", () => {
    expect(classifyDbtFile("models/marts/fct_orders.sql")).toBe("model_sql")
    expect(classifyDbtFile("models/marts/_marts.yml")).toBe("schema_yml")
    expect(classifyDbtFile("macros/x.sql")).toBe("macro")
    expect(classifyDbtFile("snapshots/s.sql")).toBe("snapshot")
    // Snapshot YAML property files carry column/test declarations and route
    // to the schema_yml detector, not the snapshot catalog rules.
    expect(classifyDbtFile("snapshots/orders_snapshot.yml")).toBe("schema_yml")
    expect(classifyDbtFile("snapshots/orders_snapshot.yaml")).toBe("schema_yml")
    expect(classifyDbtFile("seeds/c.csv")).toBe("seed")
    expect(classifyDbtFile("dbt_project.yml")).toBe("project_config")
    expect(classifyDbtFile("models/marts/m.py")).toBe("python_model")
  })
})

describe("risk-tier", () => {
  const file = (path: string, diff: string, status: ChangedFile["status"] = "modified"): ChangedFile => ({
    path,
    status,
    diff,
  })

  test("trivial: schema-yml description-only, no downstream", () => {
    const r = classifyPR([file("models/marts/_m.yml", "+    description: better docs\n")])
    expect(r.tier).toBe("trivial")
  })

  test("full: PII touch forces full regardless of size", () => {
    const r = classifyPR([file("models/marts/dim.sql", "+select email from x\n")], {
      touchesPiiOf: () => true,
    })
    expect(r.tier).toBe("full")
    expect(r.reasons.join(" ")).toContain("PII")
  })

  test("full: materialization change forces full", () => {
    const r = classifyPR([file("models/marts/big.sql", "+{{ config(materialized='table') }}\nselect 1\n")])
    expect(r.tier).toBe("full")
  })

  test("full: contract touch forces full", () => {
    const r = classifyPR([file("models/marts/_m.yml", "+    contract:\n+      enforced: true\n")])
    expect(r.tier).toBe("full")
  })

  test("lite: small SQL logic change with bounded blast radius", () => {
    const diff = "+select a, b\n-select a\n"
    const r = classifyPR([file("models/intermediate/int_x.sql", diff)], { blastRadiusOf: () => 2 })
    expect(r.tier).toBe("lite")
  })

  test("full: blast radius > 5", () => {
    const r = classifyPR([file("models/staging/stg_x.sql", "+select a\n")], { blastRadiusOf: () => 12 })
    expect(r.tier).toBe("full")
  })

  test("full: source definition (+sources:) forces full despite diff prefix", () => {
    const r = classifyPR([file("models/staging/_sources.yml", "+sources:\n+  - name: raw_orders\n")])
    expect(r.tier).toBe("full")
    expect(r.reasons.join(" ")).toContain("source")
  })

  // R20 S4 — triage-tier promotion for the two auto-approval failure modes
  // exposed by the 5-PR internal corpus study. Historical baseline auto-
  // approved PRs D (test-only YAML on contracted marts, 8 missed findings)
  // and E (cost-anchor redesign, 11 missed findings). These tests lock in
  // the "never auto-approve risk-bearing dbt metadata changes" contract.
  test("R20 S4: full: schema.yml adds data_tests: [not_null] on a mart (PR D shape)", () => {
    const diff =
      "@@ -1,3 +1,6 @@\n" +
      " models:\n" +
      "   - name: mrt_column_lineage\n" +
      "     columns:\n" +
      "       - name: record_id\n" +
      "+        data_tests:\n" +
      "+          - not_null\n"
    const r = classifyPR([file("models/marts/mrt_column_lineage.yml", diff)])
    expect(r.tier).toBe("full")
    expect(r.reasons.join(" ")).toContain("data_tests")
    // Marts context flag surfaces so the customer sees where the promotion came from.
    expect(r.reasons.join(" ")).toContain("mart-API surface")
  })

  test("R20 S4: full: schema.yml adds constraints: block on a contracted model", () => {
    const diff =
      "@@ -1,3 +1,5 @@\n" +
      "     columns:\n" +
      "       - name: id\n" +
      "+        constraints:\n" +
      "+          - type: not_null\n"
    const r = classifyPR([file("models/intermediate/int_x.yml", diff)])
    expect(r.tier).toBe("full")
    // Reason names the specific key that fired (consensus MINOR #4).
    expect(r.reasons.join(" ")).toContain("constraints")
  })

  test("R20 S4: full: legacy `tests:` key (pre-dbt-1.8) also promotes (consensus MAJOR #1)", () => {
    // Consensus MAJOR #1 — the original DBT_RISK_KEY_RE covered `data_tests`
    // but not the pre-1.8 `tests:` alias. Projects on dbt <1.8 or mid-
    // migration could add `tests: [- unique / - not_null]` under
    // `models/marts/` and slip past the trivial gate.
    const diff =
      "@@ -1,3 +1,6 @@\n" +
      " models:\n" +
      "   - name: mrt_x\n" +
      "     columns:\n" +
      "       - name: id\n" +
      "+        tests:\n" +
      "+          - not_null\n"
    const r = classifyPR([file("models/marts/mrt_x.yml", diff)])
    expect(r.tier).toBe("full")
    // The specific key must be named — consensus MINOR #4.
    expect(r.reasons.join(" ")).toContain("tests")
    expect(r.reasons.join(" ")).toContain("mart-API surface")
  })

  test("R20 S4: legacy `tests:` outside marts still promotes (kind gate isn't marts-only)", () => {
    // The rule fires on any schema_yml, not just marts — promoting an int_
    // yml adding `tests: [not_null]` on a grain key is still risk-worthy
    // even without the marts-API-surface context.
    const diff =
      "@@ -1,3 +1,6 @@\n" +
      " models:\n" +
      "   - name: int_x\n" +
      "     columns:\n" +
      "       - name: id\n" +
      "+        tests:\n" +
      "+          - unique\n"
    const r = classifyPR([file("models/intermediate/int_x.yml", diff)])
    expect(r.tier).toBe("full")
  })

  test("R20 S4: block-scalar description containing `data_tests:` does NOT promote (consensus MINOR #6)", () => {
    // Consensus MINOR #6 — the `(?!#)` guard only excluded `#` comments,
    // not YAML block-scalar bodies (`description: |` or `description: >`).
    // A long-form description that happens to contain the substring
    // `data_tests:` on its own line would trigger a promotion that had
    // nothing to do with actual risk changes.
    const diff =
      "@@ -1,3 +1,8 @@\n" +
      " models:\n" +
      "   - name: mrt_x\n" +
      "+    description: |\n" +
      "+      This mart is the source of truth for X.\n" +
      "+      data_tests: are declared in the sibling schema.yml.\n" +
      "+      constraints: are managed via the contract there.\n"
    const r = classifyPR([file("models/intermediate/int_x.yml", diff)])
    expect(r.tier).toBe("trivial")
  })

  test("R20 S4: block-scalar header with explicit indentation indicator or trailing comment", () => {
    // `blockScalarStart` earlier accepted only
    // `|`/`>` with an optional `+`/`-` chomp, so `description: |2`,
    // `description: |+2`, and `description: | # legacy` were skipped and
    // their body lines could false-positive promote. All three shapes
    // must now open a scalar so the body is masked.
    for (const opener of ["description: |2", "description: |+2", "description: | # legacy comment"]) {
      const diff =
        "@@ -1,3 +1,7 @@\n" +
        " models:\n" +
        "   - name: mrt_x\n" +
        `+    ${opener}\n` +
        "+      data_tests: are declared in the sibling schema.yml\n" +
        "+      constraints: are managed via the contract there.\n"
      const r = classifyPR([file("models/intermediate/int_x.yml", diff)])
      expect(r.tier).toBe("trivial")
    }
  })

  test("R20 S4: `|1` block scalar in context — body indent measured consistently", () => {
    // the diff-marker vs indentation calculation was
    // inconsistent between context lines (retained their leading space)
    // and changed lines (whose `+`/`-` marker was stripped). A valid `|1`
    // block scalar opened in context with a body indented exactly one
    // space beyond the header wasn't masked because the context
    // scalarIndent counted one extra space. Now BOTH context and changed
    // lines have their leading diff marker stripped before indent
    // measurement.
    const diff =
      "@@ -1,8 +1,9 @@\n" +
      " models:\n" +
      "   - name: mrt_x\n" +
      "     description: |1\n" +
      "       Existing body line stays put.\n" +
      "+      data_tests: are still in the sibling schema.yml, not here.\n" +
      "+      constraints: too.\n"
    const r = classifyPR([file("models/intermediate/int_x.yml", diff)])
    expect(r.tier).toBe("trivial")
  })

  test("R20 S4: block-scalar OPENED IN CONTEXT (not changed) still suppresses body", () => {
    // an earlier version stripped only the
    // filtered +/- slice, so a pre-existing `description: |` in the
    // context would be invisible and a `+      data_tests: ...` line
    // inside its body would wrongly promote. The scan now walks the
    // whole diff for scalar state and only masks output on changed lines.
    const diff =
      "@@ -1,7 +1,8 @@\n" +
      " models:\n" +
      "   - name: mrt_x\n" +
      "     description: |\n" +
      "       This mart is the source of truth for X.\n" +
      "-      Some prior description body.\n" +
      "+      data_tests: are declared in the sibling schema.yml.\n" +
      "+      constraints: are managed via the contract there.\n"
    const r = classifyPR([file("models/intermediate/int_x.yml", diff)])
    expect(r.tier).toBe("trivial")
  })

  test("R20 S4: block-scalar closes at ≤ start-indent (subsequent risk keys still fire)", () => {
    // Precision guard for the block-scalar strip — when the block scalar
    // ENDS and a subsequent line at ≤ its start indent adds a real risk
    // key, the promotion must still fire. Otherwise the strip could
    // silently suppress genuine risk changes.
    const diff =
      "@@ -1,3 +1,9 @@\n" +
      " models:\n" +
      "   - name: mrt_x\n" +
      "+    description: |\n" +
      "+      Body: mentions data_tests: only inside prose.\n" +
      "+    columns:\n" +
      "+      - name: id\n" +
      "+        data_tests:\n" +
      "+          - not_null\n"
    const r = classifyPR([file("models/intermediate/int_x.yml", diff)])
    expect(r.tier).toBe("full")
    expect(r.reasons.join(" ")).toContain("data_tests")
  })

  test("R20 S4: removing a `data_tests:` block also promotes (consensus NIT #9)", () => {
    // Consensus NIT #9 — the risk-key regex matches BOTH `+` and `-`
    // prefixes because `changedLines()` includes both. Removing a
    // guardrail is at least as risk-worthy as adding one; this locks in
    // that behavior with an explicit test.
    const diff =
      "@@ -1,7 +1,3 @@\n" +
      " models:\n" +
      "   - name: mrt_x\n" +
      "     columns:\n" +
      "       - name: id\n" +
      "-        data_tests:\n" +
      "-          - not_null\n"
    const r = classifyPR([file("models/intermediate/int_x.yml", diff)])
    expect(r.tier).toBe("full")
  })

  test("R20 S4: raw `git diff -p` free-form headers do NOT reach the scanner", () => {
    // The earlier
    // guard skipped only `+++`/`---`/`@@` unified-diff headers and
    // context (space-prefixed) lines; free-form lines from a raw
    // `git diff -p` output (`diff --git`, `index abc..def`, `Author:`,
    // `Date:`) fell through with a `""` marker and reached
    // `dbtRiskYmlKeyMatches`. In-production `file.diff` never carries
    // these — the GitHub PR files API strips them — so the risk was
    // defensive parity only, but exercise it here so a future caller
    // passing a raw diff can't silently over-promote.
    const diff =
      "diff --git a/models/intermediate/int_x.yml b/models/intermediate/int_x.yml\n" +
      "index abcdef1..1234567 100644\n" +
      "--- a/models/intermediate/int_x.yml\n" +
      "+++ b/models/intermediate/int_x.yml\n" +
      "@@ -1,3 +1,4 @@\n" +
      " models:\n" +
      "   - name: mrt_x\n" +
      '+    description: "See tests documentation for the grain policy"\n'
    const r = classifyPR([file("models/intermediate/int_x.yml", diff)])
    // Same content as the bare-`tests`-word test below; must stay trivial
    // regardless of whether the caller included raw diff headers.
    expect(r.tier).toBe("trivial")
  })

  test("R20 S4: bare `tests` (no colon) does NOT match the risk-key regex (word-boundary guard)", () => {
    // FP guard — a description line like `# tests explanation`, or a
    // yml value containing the string `tests` without a following colon,
    // must not promote. The regex requires `[ \t]*:`.
    const diff =
      "@@ -1,3 +1,4 @@\n" +
      " models:\n" +
      "   - name: mrt_x\n" +
      '+    description: "See tests documentation for the grain policy"\n'
    const r = classifyPR([file("models/intermediate/int_x.yml", diff)])
    expect(r.tier).toBe("trivial")
  })

  test("R20 S4: full: schema.yml adds unique_combination_of_columns test (consensus MAJOR #3 tightened)", () => {
    // Locked-down test for the DBT_UNIQUE_COMBO_RE regex specifically.
    // Path chosen so `DBT_UNIQUE_COMBO_RE` is the sole possible promoter
    // (non-mart, no configured high-risk tokens by default), and the reason
    // string is asserted to confirm which signal fired.
    const diff =
      "@@ -1,3 +1,7 @@\n" +
      "     data_tests:\n" +
      "+      - dbt_utils.unique_combination_of_columns:\n" +
      "+          combination_of_columns:\n" +
      "+            - a\n" +
      "+            - b\n"
    const r = classifyPR([file("models/intermediate/int_grain.yml", diff)])
    expect(r.tier).toBe("full")
    // The reason must name the exact triggering signal (consensus MINOR #4).
    // Both `data_tests:` (the key) and `unique_combination_of_columns` (the
    // test name inside the list) fire on this diff.
    expect(r.reasons.join(" ")).toContain("unique_combination_of_columns")
    // Explicit FP guard — no other promotion signal should fire on this path.
    expect(r.reasons.join(" ")).not.toContain("high-risk token")
    expect(r.reasons.join(" ")).not.toContain("mart-API surface")
  })

  // The path-token promotion is USER-CONFIGURED, not baked into the core.
  // These tests exercise the resolver + tier plumbing with an explicit
  // finops preset opt-in. A project that doesn't set `riskTierPathTokens`
  // gets no path-token promotion at all — verified by the default-classifier
  // paths tested above.
  const finopsResolver = compilePathTokenResolver({ finops: ["preset:finops"] })

  test("R20 S4: full: high-risk path-token category matches when the finops preset is enabled", () => {
    // Small SQL change on a mart whose path contains a preset token should
    // NOT auto-approve at lite tier just because it's within the line limit.
    const r = classifyPR([file("models/marts/mrt_cost_daily.sql", "+select 1 as a\n")], {
      blastRadiusOf: () => 1,
      pathTokenCategoryOf: (p) => finopsResolver!(p),
    })
    expect(r.tier).toBe("full")
    expect(r.reasons.join(" ")).toContain("high-risk token category 'finops'")
  })

  test("R20 S4: high-risk token category — every preset token fires at a boundary", () => {
    // Property-based: iterate the shipped preset and assert each token
    // promotes when placed at a path boundary. Adding a preset token
    // extends coverage automatically; a regression that broke the
    // boundary character class shows up as multiple simultaneous test
    // failures.
    for (const tok of RISK_TOKEN_PRESETS.finops) {
      const p = `models/marts/mrt_${tok}_summary.sql`
      const r = classifyPR([file(p, "+select 1\n")], {
        blastRadiusOf: () => 0,
        pathTokenCategoryOf: (x) => finopsResolver!(x),
      })
      expect(r.tier).toBe("full")
      expect(r.reasons.join(" ")).toContain("high-risk token category 'finops'")
    }
  })

  test("R20 S4: high-risk token — interior substring does NOT fire (boundary anchors exercised)", () => {
    // Property-based FP guard. For every preset token, wrap it in
    // ASCII-letter padding on both sides so the token IS present in the
    // path as an interior substring. The alternation matches; only the
    // boundary anchors (path/word/digit) block promotion. If someone
    // weakens the boundary class, every one of these fails.
    for (const tok of RISK_TOKEN_PRESETS.finops) {
      const p = `models/staging/stg_x${tok}y.sql`
      const r = classifyPR([file(p, "+select 1\n")], {
        blastRadiusOf: () => 0,
        pathTokenCategoryOf: (x) => finopsResolver!(x),
      })
      expect(r.tier).toBe("lite")
    }
  })

  test("R20 S4: high-risk token — boundary matches digit suffixes (consensus MINOR #7)", () => {
    // The boundary class includes `\d` so digit-suffixed names still fire.
    // A single named case is enough — the property tests above cover the
    // full alternation.
    const r = classifyPR([file("models/marts/mrt_cost2024.sql", "+select 1\n")], {
      blastRadiusOf: () => 0,
      pathTokenCategoryOf: (p) => finopsResolver!(p),
    })
    expect(r.tier).toBe("full")
    expect(r.reasons.join(" ")).toContain("high-risk token category 'finops'")
  })

  test("R20 S4: high-risk token — unknown preset name throws with the known-list in the message", () => {
    // a typo in a
    // `preset:<name>` entry (e.g. `preset:finop` instead of `preset:finops`)
    // must not silently no-op the category. Fail loud at resolver-build so
    // the misconfiguration is caught before any diff is scanned.
    expect(() => compilePathTokenResolver({ finops: ["preset:finop"] })).toThrow(/unknown preset 'finop'/)
    // The error message lists the known presets so the reader gets a
    // fix pointer rather than "unknown, good luck".
    try {
      compilePathTokenResolver({ finops: ["preset:finop"] })
      throw new Error("expected throw")
    } catch (e: any) {
      expect(String(e.message)).toContain("finops")
    }
    // A category can mix a typo with valid tokens — the typo still fails,
    // and the resolver-build never returns a partially-broken resolver.
    expect(() => compilePathTokenResolver({ finops: ["cost", "preset:finop", "billing"] })).toThrow(/preset 'finop'/)
    // A known preset still works.
    const ok = compilePathTokenResolver({ finops: ["preset:finops"] })
    expect(ok).toBeDefined()
    expect(ok!("models/marts/mrt_cost_daily.sql")).toBe("finops")
  })

  test("R20 S4: runReview does NOT crash on an unknown-preset config typo — degrades gracefully", async () => {
    // a typo like `preset:finop` in
    // `.altimate/review.yml` would make `compilePathTokenResolver` throw
    // and, previously, take the entire review run down with it. Catch
    // in orchestrate.ts, log to stderr, and continue with no path-token
    // promotion; surface the error in `tierReasons` so a reader of the
    // envelope (or PR comment) sees why their opt-in didn't fire.
    const files: ChangedFile[] = [{ path: "models/marts/m.sql", status: "modified", diff: "+select 1\n" }]
    // Minimal runner — this test only needs runReview to reach the
    // resolver-build path and back out with an envelope.
    const runner: ReviewRunner = {
      async check() { return { issues: [], ran: false } },
      async detectPii() { return { columns: [] } },
      async impact() { return { hasManifest: false, severity: "SAFE", directCount: 0, transitiveCount: 0, testCount: 0 } },
      async equivalence() { return { decided: true, equivalent: true } as EquivalenceResult },
      async grade() { return { grade: "A", decided: true } },
    }
    // Silence stderr for the expected warning during the test run.
    const origWrite = process.stderr.write.bind(process.stderr)
    let stderrCaptured = ""
    process.stderr.write = ((s: string) => {
      stderrCaptured += String(s)
      return true
    }) as typeof process.stderr.write
    try {
      const env = await runReview({
        changedFiles: files,
        config: { ...DEFAULT_REVIEW_CONFIG, riskTierPathTokens: { finops: ["preset:finop"] } } as any,
        rubric: DEFAULT_RUBRIC,
        mode: "comment",
        runner,
        getContent: async () => "select 1",
        generatedAt: "2026-05-29T00:00:00Z",
        explainTier: true,
      })
      // Envelope was still produced — no crash.
      expect(env.verdict).toBeDefined()
      // stderr got the diagnostic + the fallback banner.
      expect(stderrCaptured).toContain("riskTierPathTokens config invalid")
      expect(stderrCaptured).toContain("Review continuing without path-token promotion")
      // Envelope's tier-reasons stream carries the config error so a
      // reader who never sees stderr still knows why promotion didn't fire.
      const reasons = (env.tierReasons ?? []).join(" ")
      expect(reasons).toContain("riskTierPathTokens config invalid")
      expect(reasons).toContain("unknown preset 'finop'")
    } finally {
      process.stderr.write = origWrite
    }
  })

  test("R20 S4: config error surfaces in envelope even WITHOUT --explain-tier", async () => {
    // a normal
    // `comment` / `gate` run does NOT set `explainTier`, so the envelope's
    // `tierReasons` field is dropped. That silently strips the config
    // error, and a user with a typoed `.altimate/review.yml` sees no
    // reason WHY their opt-in didn't fire in the PR comment — the whole
    // point of the earlier fail-loud fix. The envelope gate now includes
    // tierReasons whenever a config error was caught, regardless of
    // explain-tier.
    const files: ChangedFile[] = [{ path: "models/marts/m.sql", status: "modified", diff: "+select 1\n" }]
    const runner: ReviewRunner = {
      async check() { return { issues: [], ran: false } },
      async detectPii() { return { columns: [] } },
      async impact() { return { hasManifest: false, severity: "SAFE", directCount: 0, transitiveCount: 0, testCount: 0 } },
      async equivalence() { return { decided: true, equivalent: true } as EquivalenceResult },
      async grade() { return { grade: "A", decided: true } },
    }
    const origWrite = process.stderr.write.bind(process.stderr)
    process.stderr.write = (() => true) as typeof process.stderr.write
    try {
      // NOTE: explainTier is intentionally NOT set here (default false).
      const env = await runReview({
        changedFiles: files,
        config: { ...DEFAULT_REVIEW_CONFIG, riskTierPathTokens: { finops: ["preset:finop"] } } as any,
        rubric: DEFAULT_RUBRIC,
        mode: "comment",
        runner,
        getContent: async () => "select 1",
        generatedAt: "2026-05-29T00:00:00Z",
      })
      // Envelope was still produced.
      expect(env.verdict).toBeDefined()
      // Config error surfaces in tierReasons DESPITE explainTier being unset.
      const reasons = (env.tierReasons ?? []).join(" ")
      expect(reasons).toContain("riskTierPathTokens config invalid")
      expect(reasons).toContain("unknown preset 'finop'")
    } finally {
      process.stderr.write = origWrite
    }
  })

  test("R20 S4: high-risk token — no promotion when no resolver is configured (core is neutral)", () => {
    // Same paths that fire above must stay lite when the caller doesn't
    // supply a resolver — the reviewer core has zero opinion about which
    // paths are high-risk, all of which comes from user config.
    for (const p of [
      "models/marts/mrt_daily_totals.sql",
      "models/marts/mrt_cost2024.sql",
      "models/staging/stg_billing2.sql",
    ]) {
      const r = classifyPR([file(p, "+select 1\n")], { blastRadiusOf: () => 0 })
      expect(r.tier).toBe("lite")
    }
  })

  test("R20 S4: trivial: description-only edits under models/marts/ still trivial (no risk keys)", () => {
    // A schema.yml under marts that only changes descriptions/docs should
    // stay trivial — the promotion requires diff-level risk signals, not
    // just path membership. Precision guard against over-firing on doc PRs.
    const r = classifyPR([file("models/marts/_m.yml", "+    description: better docs\n+    meta:\n+      owner: alice\n")])
    expect(r.tier).toBe("trivial")
  })

  test("R20 S4: dbtRiskYmlChanges does NOT fire outside schema.yml (kind gate)", () => {
    // The token `data_tests:` appearing in a .sql or .md file shouldn't
    // promote — the rule keys off schema.yml kind + diff-level regex, not
    // the token appearing in arbitrary text.
    const r = classifyPR([file("models/intermediate/int_x.sql", "+-- note: data_tests: not_null on grain\n")], {
      blastRadiusOf: () => 0,
    })
    expect(r.tier).toBe("lite")
  })

  test("R20 S4: dbtRiskYmlChanges does NOT fire on yml comment lines mentioning the key", () => {
    // Comment lines starting with `#` (with or without diff `+`/`-` prefix)
    // must not promote — a reviewer explaining `constraints:` in a schema.yml
    // comment shouldn't trigger a full-tier run.
    const diff =
      "@@ -1,3 +1,4 @@\n" +
      " models:\n" +
      "   - name: foo\n" +
      "+    # note: constraints: are handled at the mart layer\n" +
      "+    description: foo model\n"
    const r = classifyPR([file("models/intermediate/int_x.yml", diff)])
    expect(r.tier).toBe("trivial")
  })

  test("R20 S4: dbtRiskYmlChanges does NOT fire on description strings mentioning the key", () => {
    // A `description:` string containing the substring `data_tests:` or
    // `constraints:` must not promote — the regex anchors to key position.
    // Note: `contract:` in a description would trip the pre-existing
    // `touchesContract` hard-floor rule (diff-filter.ts:139), which is out
    // of S4 scope; keep this negative test on `data_tests` / `constraints`.
    const diff =
      "@@ -1,2 +1,3 @@\n" +
      " models:\n" +
      "   - name: foo\n" +
      '+    description: "grain-key columns get data_tests: not_null via dbt_utils.unique_combination_of_columns"\n'
    const r = classifyPR([file("models/intermediate/int_x.yml", diff)])
    expect(r.tier).toBe("trivial")
  })

  test("R20 S4: dbtRiskYmlChanges fires on YAML key at nested indent (production shape)", () => {
    // Sanity: the tightened regex still fires on realistic dbt YAML shapes
    // where `data_tests:` sits under `columns:` at 8-space indent.
    const diff =
      "@@ -1,5 +1,7 @@\n" +
      " models:\n" +
      "   - name: mrt_order\n" +
      "     columns:\n" +
      "       - name: order_id\n" +
      "+        data_tests:\n" +
      "+          - not_null\n"
    const r = classifyPR([file("models/marts/mrt_order.yml", diff)])
    expect(r.tier).toBe("full")
  })
})

// ---------------------------------------------------------------------------
// config.ts
// ---------------------------------------------------------------------------
describe("config", () => {
  test("parses yaml and applies defaults", () => {
    const cfg = parseReviewConfig("mode: gate\nseverityThreshold: warning\nexclude:\n  - legacy/**\n")
    expect(cfg.mode).toBe("gate")
    expect(cfg.severityThreshold).toBe("warning")
    expect(cfg.manifestPath).toBe("target/manifest.json") // default
  })

  test("empty config yields defaults", () => {
    expect(parseReviewConfig("").mode).toBe("comment")
  })

  test("resolveRubric folds exclude globs into rubric", () => {
    const cfg = { ...DEFAULT_REVIEW_CONFIG, exclude: ["legacy/old.sql"] }
    const rubric = resolveRubric(cfg)
    expect(rubric.exclusions.excludeGlobs).toContain("legacy/old.sql")
  })

  test("riskTierPathTokens rejects empty-string tokens", () => {
    // An empty token would compile to a `(?:|foo)` alternative that
    // matches the empty string between two boundary chars — e.g.
    // `stg__orders.sql` would silently over-promote. Zod schema
    // requires non-empty tokens.
    expect(() =>
      parseReviewConfig("riskTierPathTokens:\n  finops:\n    - ''\n    - cost\n"),
    ).toThrow()
    // Legit non-empty tokens still parse.
    const ok = parseReviewConfig("riskTierPathTokens:\n  finops:\n    - cost\n    - preset:finops\n")
    expect(ok.riskTierPathTokens.finops).toEqual(["cost", "preset:finops"])
  })
})

// ---------------------------------------------------------------------------
// orchestrate.ts — the integration test with a fake engine
// ---------------------------------------------------------------------------
describe("orchestrate", () => {
  test("modelNameFromPath", () => {
    expect(modelNameFromPath("models/marts/fct_revenue.sql")).toBe("fct_revenue")
    expect(modelNameFromPath("models/x/m.py")).toBe("m")
  })

  // A scripted fake engine keyed by model name.
  function fakeRunner(opts: {
    impact?: Record<string, ImpactResult>
    equivalence?: Record<string, EquivalenceResult>
    pii?: Record<string, string[]>
    checkIssues?: Record<
      string,
      Array<{ rule: string; message: string; line?: number; severity?: string; category?: string }>
    >
  }): ReviewRunner {
    return {
      async impact(model) {
        return (
          opts.impact?.[model] ?? {
            hasManifest: true,
            severity: "SAFE",
            directCount: 0,
            transitiveCount: 0,
            testCount: 0,
          }
        )
      },
      async grade() {
        return { grade: "B" }
      },
      async check(_sql, _d) {
        // keyed by nothing here — issues injected via closure when needed
        return { issues: [] }
      },
      async equivalence(_o, _n, _d) {
        return { decided: false }
      },
      async detectPii() {
        return { columns: [] }
      },
    } as ReviewRunner
  }

  const content = (newSql: string, oldSql?: string) => async (_f: string, side: "old" | "new") =>
    side === "new" ? newSql : (oldSql ?? newSql)

  test("breaking deletion of a model with downstream → critical lineage_breakage + REQUEST_CHANGES (gate)", async () => {
    const files: ChangedFile[] = [{ path: "models/staging/stg_orders.sql", status: "deleted", diff: "" }]
    const runner = fakeRunner({
      impact: {
        stg_orders: { hasManifest: true, severity: "BREAKING", directCount: 3, transitiveCount: 8, testCount: 4 },
      },
    })
    const env = await runReview({
      changedFiles: files,
      config: { ...DEFAULT_REVIEW_CONFIG, mode: "gate" },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner,
      generatedAt: "2026-05-29T00:00:00Z",
    })
    const breakage = env.findings.find((f) => f.category === "lineage_breakage")
    expect(breakage).toBeDefined()
    expect(breakage!.severity).toBe("critical")
    expect(env.verdict).toBe("REQUEST_CHANGES")
    expect(verifyEnvelope(signEnvelope({ ...env, signature: undefined }))).toBe(true)
  })

  test("core AST lint ran → fragile regex twin (comma-join) is suppressed", async () => {
    const files: ChangedFile[] = [
      { path: "models/marts/m.sql", status: "modified", diff: "+from {{ ref('a') }} a, {{ ref('b') }} b\n" },
    ]
    const sql = "select * from {{ ref('a') }} a, {{ ref('b') }} b"
    // Runner WITH core lint available (ran:true) emits the AST cartesian finding.
    const withCore: ReviewRunner = {
      ...fakeRunner({}),
      async check() {
        return { issues: [{ rule: "cartesian-product", message: "implicit cross join", severity: "warning" }], ran: true }
      },
    }
    const envCore = await runReview({
      changedFiles: files,
      config: { ...DEFAULT_REVIEW_CONFIG, rules: SHOW_ALL_RULES, reviewers: ["sql_quality", "dbt_patterns"] },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: withCore,
      getContent: content(sql),
      // Core lint runs on dbt-compiled SQL; raw Jinja never reaches the engine.
      getCompiled: async () => "select * from prod.a a, prod.b b",
      generatedAt: "2026-05-29T00:00:00Z",
    })
    // The regex comma-join twin is dropped; the core AST finding remains.
    const regexJoin = envCore.findings.find(
      (f) => f.evidence?.tool === "dbt-patterns" && f.category === "join_risk",
    )
    expect(regexJoin).toBeUndefined()
    expect(envCore.findings.some((f) => f.evidence?.tool === "altimate_core.check")).toBe(true)

    // Control: core lint NOT available (ran:false) → regex twin is kept (fallback).
    const noCore = await runReview({
      changedFiles: files,
      config: { ...DEFAULT_REVIEW_CONFIG, rules: SHOW_ALL_RULES, reviewers: ["sql_quality", "dbt_patterns"] },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: { ...fakeRunner({}), async check() { return { issues: [], ran: false } } },
      getContent: content(sql),
      generatedAt: "2026-05-29T00:00:00Z",
    })
    expect(noCore.findings.some((f) => f.evidence?.tool === "dbt-patterns" && f.category === "join_risk")).toBe(true)
  })

  test("structuralChangeLane passes COMPILED SQL (not raw Jinja) to structural_diff and surfaces the finding", async () => {
    // Regression guard: structural_diff parses with a real SQL parser, so the lane
    // MUST use engine/compiled SQL — raw Jinja (`{{ ref() }}`) would never parse and
    // the lane would silently emit nothing.
    const rawNew = "select distinct id from {{ ref('orders') }}"
    const rawOld = "select id from {{ ref('orders') }}"
    const compiledNew = "select distinct id from prod.orders"
    const compiledOld = "select id from prod.orders"
    let sawBase = ""
    let sawHead = ""
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async structuralDiff(baseSql, headSql) {
        sawBase = baseSql
        sawHead = headSql
        return [{ code: "SC001", rule: "distinct_added", severity: "warning", message: "DISTINCT added" }]
      },
    }
    const env = await runReview({
      changedFiles: [{ path: "models/marts/m.sql", status: "modified", diff: "+select distinct" }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"], ai: false },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner,
      getContent: async (_f, side) => (side === "new" ? rawNew : rawOld),
      getCompiled: async (_f, side) => (side === "new" ? compiledNew : compiledOld),
      generatedAt: "2026-05-29T00:00:00Z",
    })
    // The lane received the COMPILED SQL, never the raw Jinja.
    expect(sawBase).toBe(compiledOld)
    expect(sawHead).toBe(compiledNew)
    expect(sawHead.includes("{{")).toBe(false)
    // And the structural finding is surfaced.
    expect(
      env.findings.some(
        (f) => f.evidence?.tool === "altimate_core.structural_diff" && (f.evidence?.result as any)?.code === "SC001",
      ),
    ).toBe(true)
  })

  test("structuralChangeLane runs under the semantic_change lane (NOT only dbt_patterns)", async () => {
    // Wiring guard: structuralChangeLane is a `semantic_change` concern. It must run
    // when the tier enables semantic_change even if dbt_patterns is absent.
    let called = false
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async structuralDiff() {
        called = true
        return [{ code: "SC003", rule: "group_by_change", severity: "warning", message: "grain changed" }]
      },
    }
    const env = await runReview({
      changedFiles: [{ path: "models/marts/m.sql", status: "modified", diff: "+group by" }],
      config: { ...DEFAULT_REVIEW_CONFIG, rules: SHOW_ALL_RULES, reviewers: ["semantic_change"], ai: false },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner,
      getContent: async (_f, side) => (side === "new" ? "select g, sum(x) from t group by g, h" : "select g, sum(x) from t group by g"),
      getCompiled: async (_f, side) => (side === "new" ? "select g, sum(x) from t group by g, h" : "select g, sum(x) from t group by g"),
      generatedAt: "2026-05-29T00:00:00Z",
    })
    expect(called).toBe(true)
    expect(
      env.findings.some((f) => f.evidence?.tool === "altimate_core.structural_diff"),
    ).toBe(true)
  })

  test("core SC010 join-key regression maps to critical join_risk and blocks", async () => {
    const oldSql = `
      select *
      from orders
      left join customers
        on orders.customer_id = customers.customer_id
    `
    const newSql = `
      select *
      from orders
      left join customers
        on orders.order_id = customers.customer_id
    `
    let sawBase = ""
    let sawHead = ""
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async structuralDiff(baseSql, headSql) {
        sawBase = baseSql
        sawHead = headSql
        return [
          {
            code: "SC010",
            rule: "join_key_regression",
            severity: "error",
            message:
              "A join key changed from matching the same identifier stem to `orders.order_id = customers.customer_id`.",
          },
        ]
      },
    }
    const env = await runReview({
      changedFiles: [
        {
          path: "models/marts/fct_customer_orders.sql",
          status: "modified",
          diff: "+on orders.order_id = customers.customer_id\n-on orders.customer_id = customers.customer_id\n",
        },
      ],
      config: { ...DEFAULT_REVIEW_CONFIG, rules: SHOW_ALL_RULES, reviewers: ["semantic_change"], ai: false },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner,
      getContent: async (_f, side) => (side === "new" ? newSql : oldSql),
      getCompiled: async (_f, side) => (side === "new" ? newSql : oldSql),
      generatedAt: "2026-06-08T00:00:00Z",
    })
    expect(sawBase).toBe(oldSql)
    expect(sawHead).toBe(newSql)
    const f = env.findings.find(
      (x) => x.evidence?.tool === "altimate_core.structural_diff" && (x.evidence?.result as any)?.code === "SC010",
    )
    expect(f).toBeDefined()
    expect(f!.severity).toBe("critical")
    expect(f!.category).toBe("join_risk")
    expect(env.verdict).toBe("REQUEST_CHANGES")
  })

  test("core structural diff quiet on CTE rename and bridge join countercases", async () => {
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async structuralDiff() {
        return []
      },
    }
    const safeEnv = await runReview({
      changedFiles: [
        {
          path: "models/marts/fct_customer_orders.sql",
          status: "modified",
          diff:
            "+on order_records.customer_id = customer_records.customer_id\n" +
            "-on orders.customer_id = customers.customer_id\n",
        },
      ],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["semantic_change"], ai: false },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner,
      getContent: async (_f, side) =>
        side === "new"
          ? "select * from order_records left join customer_records on order_records.customer_id = customer_records.customer_id"
          : "select * from orders left join customers on orders.customer_id = customers.customer_id",
      getCompiled: async (_f, side) =>
        side === "new"
          ? "select * from order_records left join customer_records on order_records.customer_id = customer_records.customer_id"
          : "select * from orders left join customers on orders.customer_id = customers.customer_id",
      generatedAt: "2026-06-08T00:00:00Z",
    })
    expect(
      safeEnv.findings.some(
        (x) => x.evidence?.tool === "altimate_core.structural_diff" && (x.evidence?.result as any)?.code === "SC010",
      ),
    ).toBe(false)

    const bridgeEnv = await runReview({
      changedFiles: [
        {
          path: "models/marts/fct_order_items.sql",
          status: "modified",
          diff: "+on orders.order_id = order_items.order_id\n-on orders.customer_id = customers.customer_id\n",
        },
      ],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["semantic_change"], ai: false },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner,
      getContent: async (_f, side) =>
        side === "new"
          ? "select * from orders left join order_items on orders.order_id = order_items.order_id"
          : "select * from orders left join customers on orders.customer_id = customers.customer_id",
      getCompiled: async (_f, side) =>
        side === "new"
          ? "select * from orders left join order_items on orders.order_id = order_items.order_id"
          : "select * from orders left join customers on orders.customer_id = customers.customer_id",
      generatedAt: "2026-06-08T00:00:00Z",
    })
    expect(
      bridgeEnv.findings.some(
        (x) => x.evidence?.tool === "altimate_core.structural_diff" && (x.evidence?.result as any)?.code === "SC010",
      ),
    ).toBe(false)
  })

  test("core L033 portability → regex portability twin suppressed, idempotency concern survives", async () => {
    const sql = "select getdate() as loaded_at from {{ ref('a') }}"
    const files: ChangedFile[] = [{ path: "models/marts/m.sql", status: "modified", diff: "+    , getdate() as loaded_at\n" }]
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async check() {
        return {
          issues: [{ rule: "non_portable_function", message: "GETDATE() is a non-standard / dialect-specific function.", severity: "info" }],
          ran: true,
        }
      },
    }
    const env = await runReview({
      changedFiles: files,
      config: { ...DEFAULT_REVIEW_CONFIG, rules: SHOW_ALL_RULES, reviewers: ["sql_quality", "dbt_patterns"] },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner,
      getContent: content(sql),
      getCompiled: async () => "select getdate() as loaded_at from prod.a",
      generatedAt: "2026-05-29T00:00:00Z",
    })
    // Core L033 is the single portability source.
    expect(env.findings.some((f) => f.evidence?.tool === "altimate_core.check")).toBe(true)
    // The regex portability twin (mentions GETDATE + "non-portable") is dropped.
    const regexPortability = env.findings.find(
      (f) => f.evidence?.tool === "rule-catalog" && /portab|non-?standard|dialect/i.test(f.body) && /getdate/i.test(f.body),
    )
    expect(regexPortability).toBeUndefined()
    // But the distinct IDEMPOTENCY concern about GETDATE survives.
    expect(env.findings.some((f) => f.category === "idempotency" && /getdate/i.test(f.body))).toBe(true)
  })

  test("PII lane: flags a newly-introduced PII column (classify_pii), diff-scoped", async () => {
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async columnLineage() {
        return [
          { source: '"users"."email"', target: "email" },
          { source: '"users"."first_name"', target: "first_name" },
        ]
      },
      async classifyPii(cols) {
        expect(cols).toContain("email")
        return [
          { column: "email", classification: "Email", confidence: 0.95, masking: "'***'" },
          { column: "first_name", classification: "Name", confidence: 0.6 }, // below threshold → ignored
        ]
      },
    }
    const env = await runReview({
      changedFiles: [{ path: "models/marts/m.sql", status: "modified", diff: "+    , email" }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["pii_exposure"], ai: false },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner,
      getContent: async (_f, side) => (side === "new" ? "select id, email, first_name from users" : undefined),
      generatedAt: "2026-05-29T00:00:00Z",
    })
    const pii = env.findings.find((f) => f.evidence?.tool === "altimate_core.classify_pii")
    expect(pii).toBeDefined()
    expect(pii!.title).toMatch(/Email.*email/)
    // first_name (low confidence) and any pre-existing-but-not-in-diff PII are not flagged
    expect(env.findings.filter((f) => f.evidence?.tool === "altimate_core.classify_pii").length).toBe(1)
  })

  test("data-diff lane: surfaces base-vs-head row deltas via the engine (forwards warehouse)", async () => {
    const sql = "select customer_id, amount from t"
    let sawWarehouse: string | undefined
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async columnLineage() {
        return [{ source: '"t"."customer_id"', target: "customer_id" }, { source: '"t"."amount"', target: "amount" }]
      },
      async dataDiff(_b, _h, keys, warehouse) {
        expect(keys).toEqual(["customer_id"]) // inferred PK
        sawWarehouse = warehouse
        return { rowsOnlyInBase: 12, rowsOnlyInHead: 0, rowsChanged: 3, summary: "drops 12 rows" }
      },
    }
    const env = await runReview({
      changedFiles: [{ path: "models/marts/m.sql", status: "modified", diff: "+where amount > 0" }],
      config: {
        ...DEFAULT_REVIEW_CONFIG,
        reviewers: ["semantic_change"],
        ai: false,
        dataDiff: { enabled: true, warehouse: "prod_wh" },
      },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner,
      getContent: async (_f, side) => (side === "new" ? sql : "select customer_id, amount from t /*base*/"),
      generatedAt: "2026-05-29T00:00:00Z",
    })
    const dd = env.findings.find((f) => f.evidence?.tool === "data.diff")
    expect(dd).toBeDefined()
    expect(dd!.body).toMatch(/12 only-in-base/)
    expect(sawWarehouse).toBe("prod_wh") // config.dataDiff.warehouse threaded through
  })

  test("data-diff lane: OFF by default (opt-in) — never calls the warehouse", async () => {
    let called = false
    const env = await runReview({
      changedFiles: [{ path: "models/marts/m.sql", status: "modified", diff: "+x" }],
      // No dataDiff config → defaults to disabled.
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["semantic_change"], ai: false },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: {
        ...fakeRunner({}),
        async columnLineage() { return [{ source: '"t"."id"', target: "id" }] },
        async dataDiff() { called = true; return { rowsOnlyInBase: 5 } },
      },
      getContent: async (_f, side) => (side === "new" ? "select id from t" : "select id from t /*b*/"),
      generatedAt: "2026-05-29T00:00:00Z",
    })
    expect(called).toBe(false) // disabled → lane short-circuits before the warehouse
    expect(env.findings.some((f) => f.evidence?.tool === "data.diff")).toBe(false)
  })

  test("data-diff lane: enabled but skips gracefully when no warehouse/driver (dataDiff → null)", async () => {
    const env = await runReview({
      changedFiles: [{ path: "models/marts/m.sql", status: "modified", diff: "+x" }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["semantic_change"], ai: false, dataDiff: { enabled: true, warehouse: "" } },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: { ...fakeRunner({}), async columnLineage() { return [{ source: '"t"."id"', target: "id" }] }, async dataDiff() { return null } },
      getContent: async (_f, side) => (side === "new" ? "select id from t" : "select id from t /*b*/"),
      generatedAt: "2026-05-29T00:00:00Z",
    })
    expect(env.findings.some((f) => f.evidence?.tool === "data.diff")).toBe(false)
  })

  // --- Topology-aware equivalence (merge refactor: N deleted + 1 added) ---

  const MERGE_FILES: ChangedFile[] = [
    { path: "models/intermediate/int_column_access_base.sql", status: "deleted", diff: "" },
    { path: "models/intermediate/int_column_access_direct.sql", status: "deleted", diff: "" },
    { path: "models/intermediate/int_column_access_modified.sql", status: "deleted", diff: "" },
    { path: "models/intermediate/int_column_access_daily.sql", status: "added", diff: "+select 1\n" },
  ]
  const mergeCompiled = async (file: string, side: "old" | "new") => {
    if (side === "new") return "select account, day, query_count from src_daily"
    return `select account, day, query_count from src_${file.split("/").pop()}`
  }

  test("topology lane: N-models-merged-into-1 that is NOT proven equivalent → advisory warning (never blocks)", async () => {
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async equivalence() {
        // High confidence on purpose: the lane must STILL cap at warning because
        // the UNION ALL composition is inferred.
        return { decided: true, equivalent: false, differences: ["Different aggregation structure"], confidence: "high" }
      },
    }
    const env = await runReview({
      changedFiles: MERGE_FILES,
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["semantic_change"], ai: false },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner,
      getContent: async (f, side) => mergeCompiled(f, side),
      getCompiled: mergeCompiled,
      generatedAt: "2026-05-29T00:00:00Z",
    })
    const topo = env.findings.find((f) => (f.evidence?.result as any)?.topology === "merge")
    expect(topo).toBeDefined()
    expect(topo!.category).toBe("semantic_change")
    expect(topo!.severity).toBe("warning") // hard-capped — inferred composition never blocks
    expect((topo!.evidence?.result as any).replaced).toEqual([
      "int_column_access_base",
      "int_column_access_direct",
      "int_column_access_modified",
    ])
    expect(topo!.title).toMatch(/merges 3 models/)
    // Advisory: even in gate mode a merge-equivalence warning must not REQUEST_CHANGES.
    expect(env.verdict).not.toBe("REQUEST_CHANGES")
  })

  test("topology lane: merge PROVEN equivalent → stays silent", async () => {
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async equivalence() {
        return { decided: true, equivalent: true, confidence: "high" }
      },
    }
    const env = await runReview({
      changedFiles: MERGE_FILES,
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["semantic_change"], ai: false },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner,
      getContent: async (f, side) => mergeCompiled(f, side),
      getCompiled: mergeCompiled,
      generatedAt: "2026-05-29T00:00:00Z",
    })
    expect(env.findings.some((f) => (f.evidence?.result as any)?.topology === "merge")).toBe(false)
  })

  test("topology lane: not a merge (single deletion) → no topology finding", async () => {
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async equivalence() {
        return { decided: true, equivalent: false, confidence: "high" }
      },
    }
    const env = await runReview({
      changedFiles: [
        { path: "models/intermediate/int_column_access_base.sql", status: "deleted", diff: "" },
        { path: "models/intermediate/int_column_access_daily.sql", status: "added", diff: "+select 1\n" },
      ],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["semantic_change"], ai: false },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner,
      getContent: async (f, side) => mergeCompiled(f, side),
      getCompiled: mergeCompiled,
      generatedAt: "2026-05-29T00:00:00Z",
    })
    expect(env.findings.some((f) => (f.evidence?.result as any)?.topology === "merge")).toBe(false)
  })

  test("topology lane: undecidable composition → degraded advisory, never blocks", async () => {
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async equivalence() {
        return { decided: false }
      },
    }
    const env = await runReview({
      changedFiles: MERGE_FILES,
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["semantic_change"], ai: false },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner,
      getContent: async (f, side) => mergeCompiled(f, side),
      getCompiled: mergeCompiled,
      generatedAt: "2026-05-29T00:00:00Z",
    })
    const topo = env.findings.find((f) => (f.evidence?.result as any)?.topology === "merge")
    expect(topo).toBeDefined()
    expect(topo!.severity).toBe("warning")
    expect(topo!.degraded).toBe(true)
    expect(env.verdict).not.toBe("REQUEST_CHANGES")
  })

  test("topology lane: no compiled SQL available → skips (no crash)", async () => {
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async equivalence() {
        return { decided: true, equivalent: false }
      },
    }
    const env = await runReview({
      changedFiles: MERGE_FILES,
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["semantic_change"], ai: false },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner,
      getContent: async (f, side) => mergeCompiled(f, side),
      // getCompiled omitted → engine lanes have no rendered SQL.
      generatedAt: "2026-05-29T00:00:00Z",
    })
    expect(env.findings.some((f) => (f.evidence?.result as any)?.topology === "merge")).toBe(false)
  })

  // --- Cross-model sibling filter consistency ---
  test("sibling consistency: one of two siblings missing a filter on a shared upstream → advisory", async () => {
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async sourceFilters(sql) {
        // model A filters usage on warehouse_size; model B does not.
        return /modelA/.test(sql) ? { usage: ["warehouse_size"] } : { usage: [] }
      },
    }
    const env = await runReview({
      changedFiles: [
        { path: "models/staging/stg_a.sql", status: "modified", diff: "+x\n" },
        { path: "models/staging/stg_b.sql", status: "modified", diff: "+y\n" },
      ],
      config: { ...DEFAULT_REVIEW_CONFIG, rules: SHOW_ALL_RULES, reviewers: ["semantic_change"], ai: false },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner,
      getContent: async (f) => (f.includes("stg_a") ? "select 1 -- modelA" : "select 1 -- modelB"),
      generatedAt: "2026-05-29T00:00:00Z",
    })
    const f = env.findings.find((x) => /filters .* differently from sibling/.test(x.title))
    expect(f).toBeDefined()
    expect(f!.body).toMatch(/warehouse_size/)
  })

  test("sibling consistency: identical filters on shared upstream → no finding", async () => {
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async sourceFilters() { return { usage: ["warehouse_size"] } },
    }
    const env = await runReview({
      changedFiles: [
        { path: "models/staging/stg_a.sql", status: "modified", diff: "+x\n" },
        { path: "models/staging/stg_b.sql", status: "modified", diff: "+y\n" },
      ],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["semantic_change"], ai: false },
      rubric: DEFAULT_RUBRIC, mode: "comment", runner,
      getContent: content("select 1"), generatedAt: "2026-05-29T00:00:00Z",
    })
    expect(env.findings.some((x) => /differently from sibling/.test(x.title))).toBe(false)
  })

  // --- Grain mismatch (dedup/group key vs declared uniqueness) ---
  test("grain mismatch: dedup PARTITION BY conflicts with declared PK → flagged", async () => {
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async grain() { return { group_by: [], dedup_partition: ["account", "role_name"] } },
      async declaredPrimaryKey() { return ["account", "role_id"] },
    }
    const env = await runReview({
      changedFiles: [{ path: "models/intermediate/int_roles.sql", status: "modified", diff: "+x\n" }],
      config: { ...DEFAULT_REVIEW_CONFIG, rules: SHOW_ALL_RULES, reviewers: ["semantic_change"], ai: false },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner,
      getContent: content("select 1"),
      generatedAt: "2026-05-29T00:00:00Z",
    })
    const f = env.findings.find((x) => /grain key conflicts/.test(x.title))
    expect(f).toBeDefined()
    expect(f!.severity).toBe("warning")
  })

  test("grain mismatch: grain matches declared PK → no finding", async () => {
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async grain() { return { group_by: ["account", "role_id"], dedup_partition: [] } },
      async declaredPrimaryKey() { return ["account", "role_id"] },
    }
    const env = await runReview({
      changedFiles: [{ path: "models/intermediate/int_roles.sql", status: "modified", diff: "+x\n" }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["semantic_change"], ai: false },
      rubric: DEFAULT_RUBRIC, mode: "comment", runner,
      getContent: content("select 1"), generatedAt: "2026-05-29T00:00:00Z",
    })
    expect(env.findings.some((x) => /grain key conflicts/.test(x.title))).toBe(false)
  })

  test("grain mismatch: no declared PK → stays silent (sound)", async () => {
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async grain() { return { group_by: ["a", "b"], dedup_partition: [] } },
      async declaredPrimaryKey() { return undefined },
    }
    const env = await runReview({
      changedFiles: [{ path: "models/intermediate/m.sql", status: "modified", diff: "+x\n" }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["semantic_change"], ai: false },
      rubric: DEFAULT_RUBRIC, mode: "comment", runner,
      getContent: content("select 1"), generatedAt: "2026-05-29T00:00:00Z",
    })
    expect(env.findings.some((x) => /grain key conflicts/.test(x.title))).toBe(false)
  })

  // --- Missing grain test on a new model ---
  test("missing grain test: new mart model with no declared PK → suggestion", async () => {
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async declaredPrimaryKey() { return undefined },
    }
    const env = await runReview({
      changedFiles: [{ path: "models/marts/mrt_new.sql", status: "added", diff: "+select 1\n" }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["test_coverage"], ai: false },
      rubric: DEFAULT_RUBRIC, mode: "comment", runner,
      getContent: content("select 1"), generatedAt: "2026-05-29T00:00:00Z",
    })
    const f = env.findings.find((x) => /no uniqueness\/grain test/.test(x.title))
    expect(f).toBeDefined()
    expect(f!.severity).toBe("suggestion")
  })

  test("missing grain test: new staging model → not flagged", async () => {
    const runner: ReviewRunner = { ...fakeRunner({}), async declaredPrimaryKey() { return undefined } }
    const env = await runReview({
      changedFiles: [{ path: "models/staging/stg_new.sql", status: "added", diff: "+select 1\n" }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["test_coverage"], ai: false },
      rubric: DEFAULT_RUBRIC, mode: "comment", runner,
      getContent: content("select 1"), generatedAt: "2026-05-29T00:00:00Z",
    })
    expect(env.findings.some((x) => /no uniqueness\/grain test/.test(x.title))).toBe(false)
  })

  test("missing grain test: new mart WITH a declared PK → not flagged", async () => {
    const runner: ReviewRunner = { ...fakeRunner({}), async declaredPrimaryKey() { return ["id"] } }
    const env = await runReview({
      changedFiles: [{ path: "models/marts/mrt_ok.sql", status: "added", diff: "+select 1\n" }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["test_coverage"], ai: false },
      rubric: DEFAULT_RUBRIC, mode: "comment", runner,
      getContent: content("select 1"), generatedAt: "2026-05-29T00:00:00Z",
    })
    expect(env.findings.some((x) => /no uniqueness\/grain test/.test(x.title))).toBe(false)
  })

  test("diff-scoping: the base SQL is forwarded to core for engine-side scoping", async () => {
    // Diff-scoping is done IN CORE (it receives base_sql). Here we assert the
    // orchestrator forwards the base compiled SQL to runner.check so core can
    // scope. (The structural scoping itself is covered by core's Rust tests.)
    let sawBase: string | undefined
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async check(_sql, _dialect, baseSql) {
        if (baseSql) sawBase = baseSql // qualityLane passes the base; other calls don't
        return { issues: [], ran: true }
      },
    }
    await runReview({
      changedFiles: [{ path: "models/marts/m.sql", status: "modified", diff: "+x" }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["sql_quality"], ai: false },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner,
      getContent: async (_f, side) => (side === "new" ? "select 2" : "select 1"),
      generatedAt: "2026-05-29T00:00:00Z",
    })
    expect(sawBase).toBe("select 1")
  })

  test("AI reviewer lane: advisory comments merge in, are grounded, and never block", async () => {
    const sql = "select customer_id, sum(amount) as revenue from {{ ref('orders') }} group by 1"
    const files: ChangedFile[] = [{ path: "models/marts/m.sql", status: "modified", diff: "+select ...\n" }]
    let groundingSeen: number | undefined
    const env = await runReview({
      changedFiles: files,
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns", "ai_review"], mode: "gate" },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: fakeRunner({}),
      getContent: content(sql),
      prTitle: "Add revenue mart",
      // Fake AI reviewer: returns a contextual comment + a (disallowed) critical
      // that must be downgraded — the AI must never block.
      isSymlink: async () => false,
      aiReview: async (input) => {
        groundingSeen = input.grounding.length
        return [
          makeFinding({
            severity: "warning",
            category: "sql_correctness",
            title: "m: `revenue` may double-count un-deduped orders",
            body: "If orders has multiple rows per order_id, summing amount inflates revenue.",
            file: "models/marts/m.sql",
            model: "m",
            confidence: "medium",
            evidence: { tool: "ai-review", result: { confidence: "medium" } },
            ruleKey: "ai:sql_correctness:revenue-double-count",
          }),
          makeFinding({
            severity: "critical", // disallowed for AI — must be downgraded, must not block
            category: "sql_correctness",
            title: "m: bogus critical",
            body: "AI should never block.",
            file: "models/marts/m.sql",
            model: "m",
            evidence: { tool: "ai-review", result: {} },
            ruleKey: "ai:sql_correctness:bogus",
          }),
        ]
      },
      generatedAt: "2026-05-29T00:00:00Z",
    })
    // The advisory comment is present.
    expect(env.findings.some((f) => f.evidence?.tool === "ai-review" && /double-count/.test(f.title))).toBe(true)
    // The AI was grounded (received the deterministic findings, even if zero).
    expect(groundingSeen).toBeDefined()
    // No AI finding survived as critical, and the AI did NOT cause a block.
    expect(env.findings.some((f) => f.evidence?.tool === "ai-review" && f.severity === "critical")).toBe(false)
    expect(env.verdict).not.toBe("REQUEST_CHANGES")
  })

  test("FUSION: proven non-equivalent + downstream → critical → blocks (gate)", async () => {
    const files: ChangedFile[] = [{ path: "models/marts/fct_revenue.sql", status: "modified", diff: "+x\n-y\n" }]
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async impact() {
        return { hasManifest: true, severity: "MEDIUM", directCount: 4, transitiveCount: 2, testCount: 1 }
      },
      async equivalence() {
        return {
          decided: true,
          equivalent: false,
          differences: ["LEFT JOIN became INNER → drops NULL rows"],
          confidence: "high",
        }
      },
    }
    const env = await runReview({
      changedFiles: files,
      config: { ...DEFAULT_REVIEW_CONFIG },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner,
      getContent: content("select 2", "select 1"),
      generatedAt: "2026-05-29T00:00:00Z",
    })
    const sem = env.findings.find((f) => f.category === "semantic_change")
    expect(sem).toBeDefined()
    expect(sem!.severity).toBe("critical") // proven break + downstream consumers
    expect(sem!.body).toContain("NULL")
    expect(env.verdict).toBe("REQUEST_CHANGES")
  })

  test("proven non-equivalent with NO downstream → warning (not critical)", async () => {
    const files: ChangedFile[] = [{ path: "models/marts/leaf.sql", status: "modified", diff: "+x\n-y\n" }]
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async impact() {
        return { hasManifest: false, severity: "UNKNOWN", directCount: 0, transitiveCount: 0, testCount: 0 }
      },
      async equivalence() {
        return { decided: true, equivalent: false, differences: ["filter changed"], confidence: "high" }
      },
    }
    const env = await runReview({
      changedFiles: files,
      config: { ...DEFAULT_REVIEW_CONFIG },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner,
      getContent: content("select 2", "select 1"),
      generatedAt: "2026-05-29T00:00:00Z",
    })
    const sem = env.findings.find((f) => f.category === "semantic_change")
    expect(sem!.severity).toBe("warning")
    expect(env.verdict).not.toBe("REQUEST_CHANGES")
  })

  test("modified high-fanout model → no lineage finding (blast radius goes to the tier), does not block", async () => {
    const files: ChangedFile[] = [{ path: "models/staging/stg_orders.sql", status: "modified", diff: "+select 1\n" }]
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async impact() {
        return { hasManifest: true, severity: "HIGH", directCount: 12, transitiveCount: 30, testCount: 5 }
      },
    }
    const env = await runReview({
      changedFiles: files,
      config: { ...DEFAULT_REVIEW_CONFIG },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner,
      getContent: content("select 1", "select 1"), // identical → no semantic finding, isolates lineage
      generatedAt: "2026-05-29T00:00:00Z",
    })
    expect(env.findings.find((f) => f.category === "lineage_breakage")).toBeUndefined()
    expect(env.tierReasons?.some((r) => /42 downstream models/.test(r))).toBe(true)
    expect(env.verdict).not.toBe("REQUEST_CHANGES")
  })

  test("engine contract_violation is preserved (not coerced to sql_quality) and blocks", async () => {
    const files: ChangedFile[] = [{ path: "models/marts/fct_orders.sql", status: "modified", diff: "+x\n" }]
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async check() {
        return {
          issues: [{ rule: "contract.enforced", message: "type narrowed", severity: "error", category: "contract" }],
        }
      },
    }
    const env = await runReview({
      changedFiles: files,
      config: { ...DEFAULT_REVIEW_CONFIG },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner,
      getContent: content("select 1", "select 1"), // identical → isolate the quality lane
      generatedAt: "2026-05-29T00:00:00Z",
    })
    const cv = env.findings.find((f) => f.category === "contract_violation")
    expect(cv).toBeDefined()
    expect(cv!.severity).toBe("critical")
    expect(env.verdict).toBe("REQUEST_CHANGES")
  })

  test("provably equivalent refactor → no semantic finding (don't nitpick what's safe)", async () => {
    const files: ChangedFile[] = [{ path: "models/marts/fct_revenue.sql", status: "modified", diff: "+x\n-y\n" }]
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async equivalence() {
        return { decided: true, equivalent: true, confidence: "high" }
      },
    }
    const env = await runReview({
      changedFiles: files,
      config: { ...DEFAULT_REVIEW_CONFIG },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner,
      getContent: content("select 2 /*refactor*/", "select 1"),
    })
    expect(env.findings.find((f) => f.category === "semantic_change")).toBeUndefined()
  })

  test("undecidable equivalence → coverage ledger entry, no finding", async () => {
    const files: ChangedFile[] = [{ path: "models/marts/fct_revenue.sql", status: "modified", diff: "+x\n" }]
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async equivalence() {
        return { decided: false }
      },
    }
    const env = await runReview({
      changedFiles: files,
      config: { ...DEFAULT_REVIEW_CONFIG },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner,
      getContent: content("select 2", "select 1"),
    })
    expect(env.findings.find((f) => f.category === "semantic_change")).toBeUndefined()
    // Listed as not fully verified (abstained: does not hold back approval).
    expect(env.scope?.unverified?.map((u) => u.kind)).toEqual(["abstained"])
    expect(env.scope?.notReviewed).toContainEqual({
      path: "models/marts/fct_revenue.sql",
      reason: "equivalence could not be proven (no schema or unsupported SQL); verify with a data-diff",
    })
  })

  test("PII exposure → critical pii_exposure finding", async () => {
    const files: ChangedFile[] = [{ path: "models/marts/dim_customers.sql", status: "modified", diff: "+email\n" }]
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async detectPii(sql: string) {
        return { columns: ["email", "ssn"].filter((c) => sql.includes(c)) }
      },
    }
    const env = await runReview({
      changedFiles: files,
      config: { ...DEFAULT_REVIEW_CONFIG },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner,
      getContent: content("select email, ssn from x", "select id from x"),
    })
    const pii = env.findings.find((f) => f.category === "pii_exposure")
    expect(pii).toBeDefined()
    expect(pii!.severity).toBe("critical")
    expect(env.verdict).toBe("REQUEST_CHANGES")
  })

  test("diff-scoped core PII is the single blocker for newly introduced mart email", async () => {
    const files: ChangedFile[] = [{ path: "models/marts/dim_customers.sql", status: "modified", diff: "+    email\n" }]
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async detectPii() {
        return { columns: ["email"] }
      },
      async columnLineage(sql) {
        return sql.includes("email")
          ? [
              { source: "customers.customer_name", target: "customer_name" },
              { source: "customers.email", target: "email" },
            ]
          : [{ source: "customers.customer_name", target: "customer_name" }]
      },
      async classifyPii(columns) {
        return columns.map((column) => ({
          column,
          classification: "Email",
          confidence: 0.95,
          masking: "'***MASKED***'",
        }))
      },
    }
    const env = await runReview({
      changedFiles: files,
      config: { ...DEFAULT_REVIEW_CONFIG },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner,
      getContent: content("select customer_name, email from customers", "select customer_name from customers"),
    })
    const pii = env.findings.filter((f) => f.category === "pii_exposure")
    expect(pii).toHaveLength(1)
    expect(pii[0].severity).toBe("critical")
    expect(pii[0].evidence?.tool).toBe("altimate_core.classify_pii")
    expect(env.verdict).toBe("REQUEST_CHANGES")
  })

  test("a PII column the base already exposed is not re-flagged when the PR only touches it", async () => {
    const files: ChangedFile[] = [{ path: "models/marts/dim_customers.sql", status: "modified", diff: "+    lower(email) as email\n" }]
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async detectPii() {
        return { columns: ["email"] }
      },
      async columnLineage(sql) {
        return sql.includes("email")
          ? [
              { source: "customers.customer_id", target: "customer_id" },
              { source: "customers.email", target: "email" },
            ]
          : [{ source: "customers.customer_id", target: "customer_id" }]
      },
      async classifyPii(columns) {
        return columns.map((column) => ({
          column,
          classification: "Email",
          confidence: 0.95,
          masking: "'***MASKED***'",
        }))
      },
    }
    const env = await runReview({
      changedFiles: files,
      config: { ...DEFAULT_REVIEW_CONFIG },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner,
      getContent: content("select customer_id, lower(email) as email from customers", "select customer_id, email from customers"),
    })
    // `email` was already in the base's output: this PR does not newly expose it.
    const pii = env.findings.filter((f) => f.category === "pii_exposure")
    expect(pii).toHaveLength(0)
    expect(env.verdict).not.toBe("REQUEST_CHANGES")
  })

  test("PII fallback survives core lineage failure instead of aborting review", async () => {
    const files: ChangedFile[] = [{ path: "models/marts/dim_customers.sql", status: "modified", diff: "+    email\n" }]
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async detectPii(sql: string) {
        return { columns: sql.includes("email") ? ["email"] : [] }
      },
      async columnLineage() {
        throw new Error("lineage parser crashed")
      },
      async classifyPii(columns) {
        return columns.map((column) => ({
          column,
          classification: "Email",
          confidence: 0.95,
        }))
      },
    }
    const env = await runReview({
      changedFiles: files,
      config: { ...DEFAULT_REVIEW_CONFIG },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner,
      getContent: content("select customer_id, email from customers", "select customer_id from customers"),
    })
    const pii = env.findings.filter((f) => f.category === "pii_exposure")
    expect(pii).toHaveLength(1)
    expect(pii[0].evidence?.tool).toBe("schema.detect_pii")
    expect(env.verdict).toBe("REQUEST_CHANGES")
  })

  test("PII fallback survives core classification failure instead of hiding risk", async () => {
    const files: ChangedFile[] = [{ path: "models/marts/dim_customers.sql", status: "modified", diff: "+    email\n" }]
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async detectPii(sql: string) {
        return { columns: sql.includes("email") ? ["email"] : [] }
      },
      async columnLineage(sql) {
        return sql.includes("email")
          ? [
              { source: "customers.customer_id", target: "customer_id" },
              { source: "customers.email", target: "email" },
            ]
          : [{ source: "customers.customer_id", target: "customer_id" }]
      },
      async classifyPii() {
        throw new Error("classifier unavailable")
      },
    }
    const env = await runReview({
      changedFiles: files,
      config: { ...DEFAULT_REVIEW_CONFIG },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner,
      getContent: content("select customer_id, email from customers", "select customer_id from customers"),
    })
    const pii = env.findings.filter((f) => f.category === "pii_exposure")
    expect(pii).toHaveLength(1)
    expect(pii[0].evidence?.tool).toBe("schema.detect_pii")
    expect(env.verdict).toBe("REQUEST_CHANGES")
  })

  test("without a compiled base, head PII may predate the PR: reported as a non-blocking warning", async () => {
    const files: ChangedFile[] = [{ path: "models/marts/dim_customers.sql", status: "modified", diff: "+    lower(email) as email\n" }]
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async detectPii(sql: string) {
        return { columns: sql.includes("email") ? ["email"] : [] }
      },
      async columnLineage(sql) {
        return [
          { source: "customers.customer_id", target: "customer_id" },
          ...(sql.includes("email") ? [{ source: "customers.email", target: "email" }] : []),
        ]
      },
      async classifyPii(columns) {
        // Column-specific, like the real classifier: only `email` is PII.
        return columns.filter((c) => c === "email").map((column) => ({ column, classification: "Email", confidence: 0.95 }))
      },
    }
    const env = await runReview({
      changedFiles: files,
      config: { ...DEFAULT_REVIEW_CONFIG },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner,
      // The base is raw Jinja with no compiled artifact: it cannot be analysed.
      getContent: content(
        "select customer_id, lower(email) as email from customers",
        "select customer_id, email from {{ ref('customers') }}",
      ),
    })
    const pii = env.findings.filter((f) => f.category === "pii_exposure")
    expect(pii.length).toBeGreaterThan(0)
    // The finding names `email`, and nothing flags `customer_id`.
    expect(pii.some((f) => f.column === "email" || /\bemail\b/.test(f.title))).toBe(true)
    expect(pii.some((f) => f.column === "customer_id" || /customer_id/.test(f.title))).toBe(false)
    expect(pii.every((f) => f.severity !== "critical")).toBe(true)
    expect(env.verdict).not.toBe("REQUEST_CHANGES")
  })

  test("PII warnings without a compiled base never add up to a block", async () => {
    // Three head PII columns, base not compilable and its raw `*` may already
    // expose them: each is a warning of undecided exposure and must not count
    // toward the warning-pattern threshold. (A raw base that cannot expose them
    // proves them new: see "a proven-new `c.ssn` still blocks past the undecided PII lanes".)
    const files: ChangedFile[] = [
      { path: "models/marts/dim_customers.sql", status: "modified", diff: "+    email,\n+    ssn,\n+    phone_number\n" },
    ]
    const PII = ["email", "ssn", "phone_number"]
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async detectPii(sql: string) {
        return { columns: PII.filter((c) => sql.includes(c)) }
      },
      async columnLineage(sql) {
        return ["customer_id", ...PII].filter((c) => sql.includes(c)).map((c) => ({ source: `customers.${c}`, target: c }))
      },
      async classifyPii(columns) {
        return columns
          .filter((c) => PII.includes(c))
          .map((column) => ({ column, classification: column === "email" ? "Email" : column === "ssn" ? "SSN" : "Phone", confidence: 0.95 }))
      },
    }
    const env = await runReview({
      changedFiles: files,
      config: { ...DEFAULT_REVIEW_CONFIG },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner,
      getContent: content(
        "select customer_id, email, ssn, phone_number from customers",
        "select * from {{ ref('customers') }}",
      ),
    })
    const pii = env.findings.filter((f) => f.category === "pii_exposure")
    expect(pii.length).toBeGreaterThanOrEqual(3)
    expect(pii.every((f) => f.severity === "warning" && f.confidence === "unknown")).toBe(true)
    expect(env.verdict).not.toBe("REQUEST_CHANGES")
  })

  // Output names of `col` in `sql`, like the real engine: `c.ssn as tax_ref`
  // exposes `tax_ref` (runner.ts prefers query_targets), plain `ssn` exposes `ssn`.
  const outputNames = (sql: string, col: string): string[] => {
    const aliases = [...sql.matchAll(new RegExp(`\\b${col}\\s+as\\s+(\\w+)`, "gi"))].map((m) => m[1])
    if (aliases.length) return aliases
    return new RegExp(`\\b${col}\\b`, "i").test(sql) ? [col] : []
  }
  // Runner whose base/head PII is exactly the listed columns present in the SQL,
  // reported by output name (alias) as `runner.detectPii` does.
  const piiRunner = (cols: string[], classify: ReviewRunner["classifyPii"] = async () => []): ReviewRunner => ({
    ...fakeRunner({}),
    async detectPii(sql: string) {
      return { columns: cols.flatMap((c) => outputNames(sql, c)) }
    },
    async columnLineage(sql) {
      return ["customer_id", ...cols].flatMap((c) =>
        outputNames(sql, c).map((target) => ({ source: `customers.${c}`, target })),
      )
    },
    classifyPii: classify,
  })
  const isTwin = (f: { evidence?: { tool?: string; result?: unknown } }) =>
    ["pii_into_mart", "select-pii-columns"].includes((f.evidence?.result as any)?.rule)
  const MARTS = ["models/marts/m1.sql", "models/marts/m2.sql", "models/marts/m3.sql"]

  test("a reindented PII line the base already exposed raises no regex twin", async () => {
    // Whitespace-only edit of the `ssn` line in three marts: base and head expose
    // the same columns, so neither the broad fallback nor either regex twin
    // applies, and three of them do not add up to a block.
    const files: ChangedFile[] = MARTS.map((path) => ({ path, status: "modified", diff: "-  ssn\n+    ssn\n" }))
    for (const reviewers of [[], ["dbt_patterns"]]) {
      const env = await runReview({
        changedFiles: files,
        config: { ...DEFAULT_REVIEW_CONFIG, reviewers },
        rubric: DEFAULT_RUBRIC,
        mode: "gate",
        runner: piiRunner(["ssn"]),
        getContent: content("select customer_id,\n    ssn\nfrom customers", "select customer_id,\n  ssn\nfrom customers"),
      })
      expect(env.findings.filter((f) => f.category === "pii_exposure")).toEqual([])
      expect(env.verdict).not.toBe("REQUEST_CHANGES")
    }
    // Control: the same head with a base that lacked `ssn` still gets both twins.
    const added = await runReview({
      changedFiles: [{ path: "models/marts/m.sql", status: "modified", diff: "+    ssn\n" }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: piiRunner(["ssn"]),
      getContent: content("select customer_id,\n    ssn\nfrom customers", "select customer_id\nfrom customers"),
    })
    const rules = added.findings.filter(isTwin).map((f) => (f.evidence?.result as any)?.rule)
    expect(rules.sort()).toEqual(["pii_into_mart", "select-pii-columns"])
  })

  test("a new PII column next to a reindented base one keeps its own critical twin", async () => {
    const env = await runReview({
      changedFiles: [{ path: "models/marts/m.sql", status: "modified", diff: "-  ssn\n+    ssn,\n+    passport\n" }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"], rules: { "dbt-patterns:pii-into-mart": "summary" } },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: piiRunner(["ssn", "passport"]),
      getContent: content(
        "select customer_id,\n    ssn,\n    passport\nfrom customers",
        "select customer_id,\n  ssn\nfrom customers",
      ),
    })
    const twin = env.findings.find((f) => (f.evidence?.result as any)?.rule === "pii_into_mart")
    expect(twin?.severity).toBe("critical")
    // The envelope names the column; the matched source line is not published.
    expect((twin?.evidence?.result as any)?.column).toBe("passport")
    expect((twin?.evidence?.result as any)?.line).toBeUndefined()
    // `select-pii-columns` names a column the base lacked, so it is kept too.
    const catalog = env.findings.find((f) => (f.evidence?.result as any)?.rule === "select-pii-columns")
    expect((catalog?.evidence?.result as any)?.columns).toEqual(["ssn", "passport"])
  })

  const ALIASED_BASE = "select c.customer_id,\n  c.email as contact,\n  c.ssn as tax_ref\nfrom customers c"

  test("a reindented aliased PII column in three marts raises no twin and does not block", async () => {
    // detectPii reports output aliases (`contact`, `tax_ref`), not the source
    // tokens the regex twins match (`email`, `ssn`): both must be reconciled.
    const cases = [
      { line: "c.ssn as tax_ref", head: ALIASED_BASE.replace("  c.ssn", "    c.ssn") },
      { line: "c.email as contact,", head: ALIASED_BASE.replace("  c.email", "    c.email") },
    ]
    for (const { line, head } of cases) {
      const files: ChangedFile[] = MARTS.map((path) => ({ path, status: "modified", diff: `-  ${line}\n+    ${line}\n` }))
      for (const reviewers of [[], ["dbt_patterns"]]) {
        const env = await runReview({
          changedFiles: files,
          config: { ...DEFAULT_REVIEW_CONFIG, reviewers },
          rubric: DEFAULT_RUBRIC,
          mode: "gate",
          runner: piiRunner(["email", "ssn"]),
          getContent: content(head, ALIASED_BASE),
        })
        expect(env.findings.filter((f) => f.category === "pii_exposure")).toEqual([])
        expect(env.verdict).not.toBe("REQUEST_CHANGES")
      }
    }
  })

  test("an aliased PII line whose alias the base exposes raises no twin even when not a pure reindent", async () => {
    // Table alias renamed `c` → `cust`: the line text changes, but the output
    // `tax_ref` (built from `ssn`) was already exposed by the base.
    const head = ALIASED_BASE.replace(/\bc\./g, "cust.").replace("customers c", "customers cust")
    const env = await runReview({
      changedFiles: [{ path: "models/marts/m.sql", status: "modified", diff: "-  c.ssn as tax_ref\n+  cust.ssn as tax_ref\n" }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: piiRunner(["email", "ssn"]),
      getContent: content(head, ALIASED_BASE),
    })
    expect(env.findings.filter(isTwin)).toEqual([])
    // Control: the same aliased line added to a base without it keeps both twins.
    const added = await runReview({
      changedFiles: [{ path: "models/marts/m.sql", status: "modified", diff: "+  c.ssn as tax_ref\n" }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: piiRunner(["email", "ssn"]),
      getContent: content(ALIASED_BASE, "select c.customer_id,\n  c.email as contact\nfrom customers c"),
    })
    const twins = added.findings.filter(isTwin)
    expect(twins.map((f) => (f.evidence?.result as any)?.rule).sort()).toEqual(["pii_into_mart", "select-pii-columns"])
    expect(twins.find((f) => (f.evidence?.result as any)?.rule === "pii_into_mart")?.severity).toBe("critical")
  })

  test("an alias the base exposes from a different source does not hide a newly exposed PII column", async () => {
    // Same output alias, different source: base `c.email as contact`, head
    // `c.ssn as contact`. detectPii and the classifier see `contact` on both
    // sides. The broad fallback (tiers with the pii_exposure lane) reports it
    // because the base never exposed raw `ssn`; otherwise the regex twin must.
    for (const [from, to] of [
      ["c.email as contact", "c.ssn as contact"],
      ["c.email as customer_key", "c.ssn as customer_key"],
    ]) {
      const base = `select c.customer_id,\n  ${from}\nfrom customers c`
      for (const reviewers of [[], ["dbt_patterns"]]) {
        const env = await runReview({
          changedFiles: [{ path: "models/marts/m.sql", status: "modified", diff: `-  ${from}\n+  ${to}\n` }],
          config: { ...DEFAULT_REVIEW_CONFIG, reviewers },
          rubric: DEFAULT_RUBRIC,
          mode: "gate",
          runner: piiRunner(["email", "ssn"]),
          getContent: content(base.replace(from, to), base),
        })
        const broad = env.findings.filter((f) => f.evidence?.tool === "schema.detect_pii")
        const intoMart = env.findings.filter((f) => (f.evidence?.result as any)?.rule === "pii_into_mart")
        if (broad.length) {
          expect((broad[0].evidence?.result as any)?.columns).toEqual([to.split(" as ")[1]])
          expect(broad[0].severity).toBe("critical")
        } else {
          expect(intoMart.map((f) => (f.evidence?.result as any)?.column)).toEqual(["ssn"])
          expect(intoMart[0].severity).toBe("critical")
        }
        // A regex twin judged against a base the engine could read is a pattern finding: it comments, and only the engine blocks.
        expect(env.verdict).toBe(reviewers.length ? "COMMENT" : "REQUEST_CHANGES")
      }
    }
    // Control: only the alias changes, the source stays (`c.ssn as tax_ref` →
    // `c.ssn as tax_id`): nothing new is exposed, so no PII finding.
    const base = "select c.customer_id,\n  c.ssn as tax_ref\nfrom customers c"
    for (const reviewers of [[], ["dbt_patterns"]]) {
      const env = await runReview({
        changedFiles: [
          { path: "models/marts/m.sql", status: "modified", diff: "-  c.ssn as tax_ref\n+  c.ssn as tax_id\n" },
        ],
        config: { ...DEFAULT_REVIEW_CONFIG, reviewers },
        rubric: DEFAULT_RUBRIC,
        mode: "gate",
        runner: piiRunner(["ssn"]),
        getContent: content(base.replace("tax_ref", "tax_id"), base),
      })
      expect(env.findings.filter((f) => f.category === "pii_exposure")).toEqual([])
    }
  })

  test("the broad fallback keeps a PII column the base exposed only masked under the same name", async () => {
    // base `md5(home_address) as home_address` → head `home_address`: detectPii
    // reports `home_address` on both sides, but the base never exposed it raw.
    const masked = "select customer_id,\n  md5(home_address) as home_address\nfrom customers"
    const raw = "select customer_id,\n  home_address\nfrom customers"
    const run = (head: string, base: string, diff: string) =>
      runReview({
        changedFiles: [{ path: "models/marts/m.sql", status: "modified", diff }],
        config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["pii_exposure"] },
        rubric: DEFAULT_RUBRIC,
        mode: "gate",
        runner: piiRunner(["home_address"]),
        getContent: content(head, base),
      })
    const unmasked = await run(raw, masked, "-  md5(home_address) as home_address\n+  home_address\n")
    const broad = unmasked.findings.filter((f) => f.evidence?.tool === "schema.detect_pii")
    expect(broad.map((f) => (f.evidence?.result as any)?.columns)).toEqual([["home_address"]])
    expect(broad[0].severity).toBe("critical")
    // Controls: masking a raw base column, or reindenting a raw one, exposes nothing new.
    const maskedNow = await run(masked, raw, "-  home_address\n+  md5(home_address) as home_address\n")
    expect(maskedNow.findings.filter((f) => f.category === "pii_exposure")).toEqual([])
    const reindented = await run(raw.replace("  home", "    home"), raw, "-  home_address\n+    home_address\n")
    expect(reindented.findings.filter((f) => f.category === "pii_exposure")).toEqual([])
  })

  // Runs one model through every PII path (the broad fallback, the default
  // tier, the regex twins) and returns, per reviewers setting, the PII findings.
  const piiRuns = async (
    head: string,
    base: string,
    diff: string,
    cols: string[],
    compiled?: { head: string; base: string },
  ) => {
    const out: Array<{ reviewers: string[]; env: Awaited<ReturnType<typeof runReview>> }> = []
    for (const reviewers of [["pii_exposure"], [], ["dbt_patterns"]]) {
      const env = await runReview({
        changedFiles: [{ path: "models/marts/m.sql", status: "modified", diff }],
        config: { ...DEFAULT_REVIEW_CONFIG, reviewers },
        rubric: DEFAULT_RUBRIC,
        mode: "gate",
        runner: piiRunner(cols),
        getContent: content(head, base),
        ...(compiled ? { getCompiled: async (_f: string, side: "old" | "new") => (side === "new" ? compiled.head : compiled.base) } : {}),
      })
      out.push({ reviewers, env })
    }
    return out
  }
  // Every run reports the PII: critical with REQUEST_CHANGES where the broad lane
  // runs. The regex twins alone (`dbt_patterns`) rate `email` a warning by design,
  // and match only a line that starts with an item from their fixed column list.
  const expectReportedPii = (
    runs: Awaited<ReturnType<typeof piiRuns>>,
    broadColumns: string[],
    twins: "critical" | "warning" | "none" = "critical",
  ) => {
    for (const { reviewers, env } of runs) {
      if (reviewers[0] === "dbt_patterns" && twins === "none") continue
      const pii = env.findings.filter((f) => f.category === "pii_exposure")
      expect({ reviewers, reported: pii.length > 0 }).toEqual({ reviewers, reported: true })
      if (reviewers[0] === "dbt_patterns" && twins === "warning") continue
      expect({ reviewers, critical: pii.some((f) => f.severity === "critical") }).toEqual({ reviewers, critical: true })
      // A regex twin alone is a pattern finding: it blocks only when proven new
      // without a compiled base (`provenNewPii`); otherwise only the engine blocks.
      const twinBlocks = reviewers[0] !== "dbt_patterns" || pii.some(provenNewPii)
      expect({ reviewers, verdict: env.verdict }).toEqual({ reviewers, verdict: twinBlocks ? "REQUEST_CHANGES" : "COMMENT" })
      if (reviewers[0] === "pii_exposure") {
        const broad = env.findings.filter((f) => f.evidence?.tool === "schema.detect_pii")
        expect(broad.map((f) => (f.evidence?.result as any)?.columns)).toEqual([broadColumns])
      }
    }
  }

  test("a same-named PII column from a different source is new exposure", async () => {
    // Base exposes `c.ssn` (customers); head adds `s.ssn as spouse_ssn` (spouses).
    const base = "select c.customer_id,\n  c.ssn\nfrom customers c\njoin spouses s on s.customer_id = c.customer_id"
    const head = base.replace("  c.ssn\n", "  c.ssn,\n  s.ssn as spouse_ssn\n")
    expectReportedPii(await piiRuns(head, base, "-  c.ssn\n+  c.ssn,\n+  s.ssn as spouse_ssn\n", ["ssn"]), ["spouse_ssn"])
    const baseE = "select c.customer_id,\n  c.email\nfrom customers c\njoin employees e on e.id = c.rep_id"
    const headE = baseE.replace("  c.email\n", "  c.email,\n  e.email as rep_email\n")
    expectReportedPii(
      await piiRuns(headE, baseE, "-  c.email\n+  c.email,\n+  e.email as rep_email\n", ["email"]),
      ["rep_email"],
      "warning",
    )
    // Control: the same source under a new table alias is not new exposure.
    const renamed = base.replace(/\bc\./g, "cust.").replace("customers c", "customers cust")
    for (const { env } of await piiRuns(renamed, base, "-  c.ssn\n+  cust.ssn\n", ["ssn"]))
      expect(env.findings.filter((f) => f.category === "pii_exposure")).toEqual([])
  })

  test("a head expression that unmasks a name the base masked is reported", async () => {
    for (const [from, to, col] of [
      ["md5(home_address) as home_address", "lower(home_address) as home_address", "home_address"],
      ["sha2(ssn) as ssn", "lower(ssn) as ssn", "ssn"],
    ]) {
      const base = `select customer_id,\n  ${from}\nfrom customers`
      const runs = await piiRuns(base.replace(from, to), base, `-  ${from}\n+  ${to}\n`, [col])
      const broad = runs[0].env.findings.filter((f) => f.evidence?.tool === "schema.detect_pii")
      expect(broad.map((f) => (f.evidence?.result as any)?.columns)).toEqual([[col]])
      expect(broad[0].severity).toBe("critical")
      // Control: the same masked item, untouched, next to an unrelated change.
      const touched = base.replace("customer_id,", "customer_id, region,")
      const quiet = await piiRuns(touched, base, "-select customer_id,\n+select customer_id, region,\n", [col])
      expect(quiet[0].env.findings.filter((f) => f.category === "pii_exposure")).toEqual([])
    }
  })

  test("a computed head output under a name the base exposed raw is reported when it reads a new source", async () => {
    // Base `email` raw → head `lower(ssn) as email`: the name was exposed, its source is new.
    const base = "select customer_id,\n  email\nfrom customers"
    const head = "select customer_id,\n  lower(ssn) as email\nfrom customers"
    expectReportedPii(await piiRuns(head, base, "-  email\n+  lower(ssn) as email\n", ["email"]), ["email"], "none")
    // Base `c.ssn` → head `lower(s.ssn) as ssn` from `spouses`.
    const baseS = "select c.customer_id,\n  c.ssn\nfrom customers c\njoin spouses s on s.customer_id = c.customer_id"
    const headS = baseS.replace("  c.ssn\n", "  lower(s.ssn) as ssn\n")
    expectReportedPii(await piiRuns(headS, baseS, "-  c.ssn\n+  lower(s.ssn) as ssn\n", ["ssn"]), ["ssn"], "none")
    // Control: a function over the same raw column is not new exposure.
    const lowered = await piiRuns(base.replace("  email", "  lower(email) as email"), base, "-  email\n+  lower(email) as email\n", ["email"])
    for (const { env } of lowered) expect(env.findings.filter((f) => f.category === "pii_exposure")).toEqual([])
  })

  test("a computed output read through an array `filter(…)` lambda is not taken as reading nothing", async () => {
    const from = "sha2(phone) as phone"
    const to = "array_to_string(filter(c.phone_list, p -> p <> ''), ',') as phone"
    const sql = (item: string) => `select c.customer_id,\n  ${item}\nfrom customers c`
    expectReportedPii(await piiRuns(sql(to), sql(from), `-  ${from}\n+  ${to}\n`, ["phone"]), ["phone"], "none")
  })

  test("a changed literal in a masking expression is a different computation", async () => {
    const from = "regexp_replace(ssn, '\\d', '*') as ssn"
    const to = "regexp_replace(ssn, '^$', '*') as ssn"
    const sql = (item: string) => `select customer_id,\n  ${item}\nfrom customers`
    expectReportedPii(await piiRuns(sql(to), sql(from), `-  ${from}\n+  ${to}\n`, ["ssn"]), ["ssn"], "none")
    // Control: the same masking expression, unchanged, next to an unrelated edit.
    const quiet = await piiRuns(sql(from).replace("customer_id,", "customer_id, region,"), sql(from), "-select customer_id,\n+select customer_id, region,\n", ["ssn"])
    for (const { env } of quiet) expect(env.findings.filter((f) => f.category === "pii_exposure")).toEqual([])
  })

  test("expanding a base `select *` into explicit columns is not new exposure", async () => {
    // detectPii sees the table's columns through `*`, as the real engine does with a schema.
    const PII = ["email", "ssn"]
    const runner: ReviewRunner = {
      ...piiRunner(PII),
      async detectPii(sql: string) {
        return { columns: PII.filter((c) => sql.includes(c) || /select\s+\*\s+from\s+customers/i.test(sql)) }
      },
    }
    const base = "select * from customers"
    const run = (head: string, reviewers: string[]) =>
      runReview({
        changedFiles: MARTS.map((path) => ({
          path,
          status: "modified" as const,
          diff: `-${base}\n${head
            .split("\n")
            .map((l) => `+${l}`)
            .join("\n")}\n`,
        })),
        config: { ...DEFAULT_REVIEW_CONFIG, reviewers },
        rubric: DEFAULT_RUBRIC,
        mode: "gate",
        runner,
        getContent: content(head, base),
      })
    const expanded = "select customer_id,\n  email,\n  ssn\nfrom customers"
    for (const reviewers of [["pii_exposure"], [], ["dbt_patterns"]]) {
      const env = await run(expanded, reviewers)
      expect({ reviewers, pii: env.findings.filter((f) => f.category === "pii_exposure") }).toEqual({ reviewers, pii: [] })
      expect(env.verdict).not.toBe("REQUEST_CHANGES")
    }
    // Control: the same columns read from a different table are new.
    const env = await run("select customer_id,\n  email,\n  ssn\nfrom spouses", ["pii_exposure"])
    const broad = env.findings.filter((f) => f.evidence?.tool === "schema.detect_pii")
    expect(broad.map((f) => (f.evidence?.result as any)?.columns)).toEqual([["email", "ssn"], ["email", "ssn"], ["email", "ssn"]])
  })

  test("expanding a base `select *` over a join into qualified columns is not new exposure", async () => {
    // detectPii sees the joined tables' columns through `*`, as the real engine does with a schema.
    const runs = async (head: string, base: string, diff: string) => {
      const out: Array<{ reviewers: string[]; env: Awaited<ReturnType<typeof runReview>> }> = []
      for (const reviewers of [["pii_exposure"], [], ["dbt_patterns"]]) {
        const env = await runReview({
          changedFiles: [{ path: "models/marts/m.sql", status: "modified", diff }],
          config: { ...DEFAULT_REVIEW_CONFIG, reviewers },
          rubric: DEFAULT_RUBRIC,
          mode: "gate",
          runner: {
            ...piiRunner(["ssn"]),
            async detectPii(sql: string) {
              return { columns: /\bssn\b|select\s+\*/i.test(sql) ? ["ssn"] : [] }
            },
          },
          getContent: content(head, base),
        })
        out.push({ reviewers, env })
      }
      return out
    }
    const base = "select *\nfrom customers c\njoin spouses s using (customer_id)"
    for (const col of ["c.ssn", "s.ssn"]) {
      const head = `select c.customer_id,\n  ${col}\nfrom customers c\njoin spouses s using (customer_id)`
      for (const { reviewers, env } of await runs(head, base, `-select *\n+select c.customer_id,\n+  ${col}\n`))
        expect({ reviewers, pii: env.findings.filter((f) => f.category === "pii_exposure") }).toEqual({ reviewers, pii: [] })
    }
    // Control: the same column from a table the base never read is new.
    const other = "select c.customer_id,\n  e.ssn\nfrom customers c\njoin employees e using (customer_id)"
    expectReportedPii(
      await runs(other, base, "-select *\n-from customers c\n-join spouses s using (customer_id)\n+select c.customer_id,\n+  e.ssn\n+from customers c\n+join employees e using (customer_id)\n"),
      ["ssn"],
    )
  })

  test("a computed PII output read from another table is new even when its text matches the base", async () => {
    const base = "select customer_id,\n  lower(email) as email\nfrom customers"
    const head = base.replace("from customers", "from spouses")
    expectReportedPii(await piiRuns(head, base, "-from customers\n+from spouses\n", ["email"]), ["email"], "none")
    // Control: the same computation over the same table is not new.
    const same = base.replace("lower(email)", "lower( email )")
    for (const { reviewers, env } of await piiRuns(same, base, "-  lower(email) as email\n+  lower( email ) as email\n", ["email"]))
      expect({ reviewers, pii: env.findings.filter((f) => f.category === "pii_exposure") }).toEqual({ reviewers, pii: [] })
  })

  test("a head `*` over another table does not inherit the base's named PII column", async () => {
    const runs = async (head: string, base: string, diff: string) => {
      const out: Array<{ reviewers: string[]; env: Awaited<ReturnType<typeof runReview>> }> = []
      for (const reviewers of [["pii_exposure"], [], ["dbt_patterns"]]) {
        const env = await runReview({
          changedFiles: [{ path: "models/marts/m.sql", status: "modified", diff }],
          config: { ...DEFAULT_REVIEW_CONFIG, reviewers },
          rubric: DEFAULT_RUBRIC,
          mode: "gate",
          // detectPii sees the table's columns through `*`, as the real engine does with a schema.
          runner: {
            ...piiRunner(["email"]),
            async detectPii(sql: string) {
              return { columns: /\bemail\b|select\s+\*/i.test(sql) ? ["email"] : [] }
            },
          },
          getContent: content(head, base),
        })
        out.push({ reviewers, env })
      }
      return out
    }
    const base = "select customer_id,\n  email\nfrom customers"
    const diff = "-select customer_id,\n-  email\n-from customers\n+select *\n+from spouses\n"
    expectReportedPii(await runs("select *\nfrom spouses", base, diff), ["email"], "none")
    // Control: `*` over the same table is not new.
    for (const { reviewers, env } of await runs("select *\nfrom customers", base, diff.replace("from spouses", "from customers")))
      expect({ reviewers, pii: env.findings.filter((f) => f.category === "pii_exposure") }).toEqual({ reviewers, pii: [] })
  })

  test("renaming a table alias inside a masked output is not new exposure", async () => {
    const base = "select c.customer_id,\n  md5(c.ssn) as ssn\nfrom customers c"
    const head = "select cu.customer_id,\n  md5(cu.ssn) as ssn\nfrom customers cu"
    const diff = "-select c.customer_id,\n-  md5(c.ssn) as ssn\n-from customers c\n+select cu.customer_id,\n+  md5(cu.ssn) as ssn\n+from customers cu\n"
    for (const { reviewers, env } of await piiRuns(head, base, diff, ["ssn"]))
      expect({ reviewers, pii: env.findings.filter((f) => f.category === "pii_exposure") }).toEqual({ reviewers, pii: [] })
    // Inside a CTE the masked body is compared the same way.
    const cte = (a: string) => `with k as (select ${a}.customer_id, md5(${a}.ssn) as ssn from customers ${a})\nselect customer_id,\n  ssn\nfrom k`
    for (const { reviewers, env } of await piiRuns(cte("cu"), cte("c"), "-with k as (select c.customer_id, md5(c.ssn) as ssn from customers c)\n+with k as (select cu.customer_id, md5(cu.ssn) as ssn from customers cu)\n", ["ssn"]))
      expect({ reviewers, pii: env.findings.filter((f) => f.category === "pii_exposure") }).toEqual({ reviewers, pii: [] })
    // Control: the same alias moved to another table is new.
    const moved = "select cu.customer_id,\n  md5(cu.ssn) as ssn\nfrom spouses cu"
    expectReportedPii(await piiRuns(moved, base, diff.replace("+from customers cu", "+from spouses cu"), ["ssn"]), ["ssn"], "none")
  })

  test("a masking literal whose case changed is a different computation", async () => {
    const base = "select customer_id,\n  regexp_replace(email, '[a-z]', '*') as email\nfrom customers"
    const head = base.replace("'[a-z]'", "'[A-Z]'")
    expectReportedPii(
      await piiRuns(head, base, "-  regexp_replace(email, '[a-z]', '*') as email\n+  regexp_replace(email, '[A-Z]', '*') as email\n", ["email"]),
      ["email"],
      "none",
    )
  })

  test("a masking literal whose spacing changed is a different computation", async () => {
    // `'[0-9]  *'` needs a trailing space after each digit, so a plain SSN is left unmasked.
    const base = "select customer_id,\n  regexp_replace(ssn, '[0-9] *', '*', 'g') as ssn\nfrom customers"
    const head = base.replace("'[0-9] *'", "'[0-9]  *'")
    const diff = "-  regexp_replace(ssn, '[0-9] *', '*', 'g') as ssn\n+  regexp_replace(ssn, '[0-9]  *', '*', 'g') as ssn\n"
    expectReportedPii(await piiRuns(head, base, diff, ["ssn"]), ["ssn"], "none")
    // Through a CTE the masked name reaches the final select as a raw column: the
    // CTE body's signature must keep the literal's spacing too.
    const cteBase = `with masked as (\n  ${base}\n)\nselect customer_id, ssn from masked`
    const cteHead = cteBase.replace("'[0-9] *'", "'[0-9]  *'")
    expectReportedPii(await piiRuns(cteHead, cteBase, diff, ["ssn"]), ["ssn"], "none")
    // Spacing outside the literal is still a reformat, not new exposure.
    const reformatted = base.replace("regexp_replace(ssn, ", "regexp_replace(\n    ssn,   ")
    for (const { reviewers, env } of await piiRuns(reformatted, base, diff, ["ssn"]))
      expect({ reviewers, pii: env.findings.filter((f) => f.category === "pii_exposure" && !isTwin(f)).length }).toEqual({ reviewers, pii: 0 })
  })

  test("a table moved to another schema in the model's own code is a different source", async () => {
    // One schema on each side (`analytics` → `raw_restricted`): the raw model code
    // names the table differently, so it is a swap, not an environment change
    // (the same `{{ ref }}` compiled into two schemas stays quiet, see below).
    const base = "select customer_id,\n  ssn\nfrom analytics.customers"
    const head = base.replace("analytics.customers", "raw_restricted.customers")
    const diff = "-from analytics.customers\n+from raw_restricted.customers\n"
    expectReportedPii(await piiRuns(head, base, diff, ["ssn"]), ["ssn"], "none")
    // The base already read `raw_restricted`: moving `customers` there is a swap.
    const baseBoth = "select c.customer_id,\n  c.ssn\nfrom analytics.customers c\njoin raw_restricted.orders o using (customer_id)"
    const headBoth = baseBoth.replace("analytics.customers", "raw_restricted.customers")
    const diffBoth = "-from analytics.customers c\n+from raw_restricted.customers c\n"
    expectReportedPii(await piiRuns(headBoth, baseBoth, diffBoth, ["ssn"]), ["ssn"], "none")
  })

  test("a head column pinned to one table is new when the base read it unqualified over a join", async () => {
    // Base `ssn` over customers ⋈ spouses does not say which table it came from.
    const base = "select customer_id,\n  ssn\nfrom customers c\njoin spouses s using (customer_id)"
    const head = base.replace("  ssn\n", "  s.ssn\n")
    expectReportedPii(await piiRuns(head, base, "-  ssn\n+  s.ssn\n", ["ssn"]), ["ssn"])
  })

  test("adding a join does not make an unqualified PII column look new", async () => {
    const base = "select customer_id,\n  email\nfrom customers"
    const head = "select customer_id,\n  email\nfrom customers\njoin orders using (customer_id)"
    for (const { reviewers, env } of await piiRuns(head, base, "+join orders using (customer_id)\n", ["email"]))
      expect({ reviewers, pii: env.findings.filter((f) => f.category === "pii_exposure") }).toEqual({ reviewers, pii: [] })
  })

  test("a column the base selected under `distinct on (…)` is credited as exposed", async () => {
    const base = "select distinct on (customer_id) ssn, customer_id\nfrom customers"
    const head = "select ssn, customer_id\nfrom customers"
    for (const { reviewers, env } of await piiRuns(head, base, `-${base.split("\n")[0]}\n+${head.split("\n")[0]}\n`, ["ssn"]))
      expect({ reviewers, pii: env.findings.filter((f) => f.category === "pii_exposure") }).toEqual({ reviewers, pii: [] })
  })

  test("the same table name in another schema is a different source when both sides read both schemas", async () => {
    // Both schemas appear on both sides, so the prefixes are comparable.
    const base = "select c.customer_id,\n  c.ssn\nfrom restricted.customers c\njoin public.customers p using (customer_id)"
    const head = base.replace("  c.ssn\n", "  p.ssn\n")
    expectReportedPii(await piiRuns(head, base, "-  c.ssn\n+  p.ssn\n", ["ssn"]), ["ssn"])
  })

  test("switching a table to a schema the base already read is a different source", async () => {
    const base = "select c.customer_id,\n  c.ssn\nfrom restricted.customers c\njoin public.orders o using (customer_id)"
    const head = base.replace("restricted.customers", "public.customers")
    expectReportedPii(
      await piiRuns(head, base, "-from restricted.customers c\n+from public.customers c\n", ["ssn"]),
      ["ssn"],
      "none",
    )
  })

  test("a base compiled into another schema is the same table, not new exposure", async () => {
    const raw = "select customer_id,\n  ssn\nfrom {{ ref('customers') }}"
    const touched = raw.replace("select customer_id,", "select customer_id, region,")
    const compiled = (schema: string, sql: string) => sql.replace("{{ ref('customers') }}", `"analytics"."${schema}"."customers"`)
    const runs = await piiRuns(touched, raw, "-select customer_id,\n+select customer_id, region,\n", ["ssn"], {
      head: compiled("dbt_ci_pr_42", touched),
      base: compiled("dbt_prod", raw),
    })
    for (const { reviewers, env } of runs) {
      expect({ reviewers, pii: env.findings.filter((f) => f.category === "pii_exposure") }).toEqual({ reviewers, pii: [] })
      expect(env.verdict).not.toBe("REQUEST_CHANGES")
    }
    // An unqualified column over a join compiled into other schemas is the same
    // exposure (the raw model code reads both tables the same way on both sides).
    const joined = (customers: string) => `select customer_id,\n  ssn\nfrom ${customers} c\njoin {{ source('crm', 'orders') }} o on true`
    const joinedRaw = joined("{{ ref('customers') }}")
    const joinedCompiled = (schema: string) => joined(`analytics.${schema}.customers`).replace("{{ source('crm', 'orders') }}", "raw.crm.orders")
    const widen = (sql: string) => sql.replace("customer_id,", "customer_id, region,")
    const joinRuns = await piiRuns(widen(joinedRaw), joinedRaw, "-select customer_id,\n+select customer_id, region,\n", ["ssn"], {
      head: widen(joinedCompiled("dbt_ci")),
      base: joinedCompiled("dbt_prod"),
    })
    for (const { reviewers, env } of joinRuns)
      expect({ reviewers, pii: env.findings.filter((f) => f.category === "pii_exposure") }).toEqual({ reviewers, pii: [] })
    // An unqualified compiled base table and a qualified head table are the same table too.
    const quiet = await piiRuns(widen(raw), raw, "-select customer_id,\n+select customer_id, region,\n", ["ssn"], {
      head: widen(raw).replace("{{ ref('customers') }}", "analytics.customers"),
      base: raw.replace("{{ ref('customers') }}", "customers"),
    })
    for (const { reviewers, env } of quiet)
      expect({ reviewers, pii: env.findings.filter((f) => f.category === "pii_exposure") }).toEqual({ reviewers, pii: [] })
  })

  test("a qualified reference resolves through its own source, not any CTE with that column", async () => {
    // Base reads `home_address` masked from CTE `m`; head reads it raw from `customers c`.
    const base = [
      "with m as (select customer_id, md5(home_address) as home_address from customers)",
      "select m.customer_id, m.home_address",
      "from m join customers c on c.customer_id = m.customer_id",
    ].join("\n")
    const head = base.replace("m.home_address", "c.home_address")
    const runs = await piiRuns(head, base, "-select m.customer_id, m.home_address\n+select m.customer_id, c.home_address\n", [
      "home_address",
    ])
    expectReportedPii(runs, ["home_address"], "none")
    // Reverse: two CTEs output `ssn`, one raw and one masked; head switches to the raw one.
    const base2 = [
      "with r as (select customer_id, ssn from customers),",
      "k as (select customer_id, sha2(ssn) as ssn from customers)",
      "select r.customer_id, k.ssn",
      "from r join k on k.customer_id = r.customer_id",
    ].join("\n")
    const head2 = base2.replace("k.ssn\n", "r.ssn\n")
    const runs2 = await piiRuns(head2, base2, "-select r.customer_id, k.ssn\n+select r.customer_id, r.ssn\n", ["ssn"])
    expectReportedPii(runs2, ["ssn"], "none")
  })

  test("a CTE named `final` does not make a masked base look raw", async () => {
    // The dbt style guide's last CTE is `final`: the base masks `email` in it.
    const base = "with final as (select customer_id, md5(email) as email from customers)\nselect customer_id, email from final"
    // Dropping the CTE and selecting `email` raw unmasks it.
    const head = "select customer_id, email\nfrom customers"
    expectReportedPii(await piiRuns(head, base, `-${base.split("\n")[1]}\n+${head.split("\n")[0]}\n`, ["email"]), ["email"], "none")
    // Control: an unrelated edit that keeps the masked `final` CTE exposes nothing new.
    const touched = base.replace("select customer_id, email from final", "select customer_id, email\nfrom final")
    const quiet = await piiRuns(touched, base, "-select customer_id, email from final\n+select customer_id, email\n+from final\n", ["email"])
    for (const { env } of quiet) expect(env.findings.filter((f) => f.category === "pii_exposure")).toEqual([])
  })

  test("a FROM subquery is a source: a column it masked is not credited as raw", async () => {
    const base = "select s.customer_id, s.ssn\nfrom (select customer_id, sha2(ssn) as ssn from customers) s"
    const head = "select customer_id, ssn\nfrom customers"
    const runs = await piiRuns(head, base, `-${base.split("\n")[0]}\n+${head.split("\n")[0]}\n`, ["ssn"])
    expectReportedPii(runs, ["ssn"], "none")
    // Control: the subquery exposed it raw, so reading the table directly is not new.
    const rawBase = base.replace("sha2(ssn) as ssn", "ssn")
    const quiet = await piiRuns(head, rawBase, `-${rawBase.split("\n")[0]}\n+${head.split("\n")[0]}\n`, ["ssn"])
    expect(quiet[0].env.findings.filter((f) => f.category === "pii_exposure")).toEqual([])
  })

  test("base exposure comes from the compiled base, not a Jinja branch the target never renders", async () => {
    const rawBase = [
      "select customer_id,",
      "{% if target.name == 'dev' %}  ssn,",
      "{% else %}  sha2(ssn) as ssn,",
      "{% endif %}  region",
      "from customers",
    ].join("\n")
    const compiledBase = "select customer_id,\n  sha2(ssn) as ssn,\n  region\nfrom customers"
    const head = "select customer_id,\n  ssn,\n  region\nfrom customers"
    const runs = await piiRuns(head, rawBase, "-{% if target.name == 'dev' %}  ssn,\n+  ssn,\n", ["ssn"], {
      head,
      base: compiledBase,
    })
    expectReportedPii(runs, ["ssn"])
  })

  test("query shapes the parser does not model are reported, not assumed exposed", async () => {
    const cases: Array<[string, string]> = [
      // Top-level parenthesised set operation: the final select has no items of its own.
      [
        "(select customer_id, sha2(ssn) as ssn from a)\nunion all\n(select customer_id, sha2(ssn) as ssn from b)",
        "(select customer_id, ssn from a)\nunion all\n(select customer_id, ssn from b)",
      ],
      // A CTE column list renames the body's outputs.
      [
        "with m (id, tax) as (select customer_id, sha2(ssn) from customers)\nselect id, tax as ssn from m",
        "with m (id, tax) as (select customer_id, ssn from customers)\nselect id, tax as ssn from m",
      ],
    ]
    for (const [base, head] of cases) {
      const runs = await piiRuns(head, base, `-${base.split("\n").pop()}\n+${head.split("\n").pop()}\n`, ["ssn"])
      expectReportedPii(runs, ["ssn"], "none")
    }
    // Control: a plain `select *` on both sides is not new exposure.
    const star = await piiRuns("select *\nfrom customers", "select * from customers", "-select * from customers\n+select *\n", ["ssn"])
    expect(star[0].env.findings.filter((f) => f.category === "pii_exposure")).toEqual([])
  })

  test("a reindent inside a nested query stays a reindent when a subquery is added above it", async () => {
    // Base PII detection misses `ssn`, so only the reindent check keeps the twin quiet.
    const runner: ReviewRunner = piiRunner([])
    const base = [
      "with a as (select customer_id from customers)",
      "select s.customer_id, s.ssn",
      "from (",
      "  select customer_id,",
      "  ssn",
      "  from customers",
      ") s",
    ].join("\n")
    const heads = [
      // A subquery added in another scope (a CTE).
      base
        .replace("select customer_id from customers)", "select customer_id from customers where customer_id in (select id from vip))")
        .replace("\n  ssn\n", "\n    ssn\n"),
      // A scalar subquery added earlier in the same scope.
      base
        .replace("s.ssn\n", "s.ssn, (select count(*) from orders o where o.customer_id = s.customer_id) as n\n")
        .replace("\n  ssn\n", "\n    ssn\n"),
    ]
    for (const head of heads) {
      const env = await runReview({
        changedFiles: [{ path: "models/marts/m.sql", status: "modified", diff: "-  ssn\n+    ssn\n" }],
        config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"] },
        rubric: DEFAULT_RUBRIC,
        mode: "gate",
        runner,
        getContent: content(head, base),
      })
      expect(env.findings.filter((f) => f.category === "pii_exposure")).toEqual([])
    }
  })

  test("a regex twin takes the output name from the parsed select item: next-line, implicit and quoted aliases", async () => {
    const cases: Array<[string, string]> = [
      ["  c.ssn\n    as tax_ref", "tax_ref"],
      ["  c.ssn tax_ref", "tax_ref"],
      ['  c.ssn as "Tax Ref"', "Tax Ref"],
    ]
    for (const [item, output] of cases) {
      // The output name is what the engine reports for the base and head.
      const runner: ReviewRunner = {
        ...piiRunner(["ssn"]),
        detectPii: async (sql: string) => ({ columns: /ssn/.test(sql) ? [output] : [] }),
      }
      const base = `select c.customer_id,\n${item}\nfrom customers c`
      const head = base.replace(/\bc\./g, "cust.").replace("customers c", "customers cust")
      const diff = [
        "-select c.customer_id,",
        `-${item.split("\n")[0]}`,
        "-from customers c",
        "+select cust.customer_id,",
        `+${item.split("\n")[0].replace("c.", "cust.")}`,
        "+from customers cust",
        "",
      ].join("\n")
      for (const reviewers of [["pii_exposure"], [], ["dbt_patterns"]]) {
        const env = await runReview({
          changedFiles: [{ path: "models/marts/m.sql", status: "modified", diff }],
          config: { ...DEFAULT_REVIEW_CONFIG, reviewers },
          rubric: DEFAULT_RUBRIC,
          mode: "gate",
          runner,
          getContent: content(head, base),
        })
        expect({ item, reviewers, pii: env.findings.filter((f) => f.category === "pii_exposure") }).toEqual({
          item,
          reviewers,
          pii: [],
        })
      }
    }
  })

  test("a PII line moved from a CTE into the final select is not a reindent", async () => {
    // `    email,` leaves the CTE and the same text lands in the final select: the
    // model's output now carries `email`, though the line matches a removed one.
    const base = [
      "with c as (",
      "  select",
      "    customer_id,",
      "    email,",
      "    region",
      "  from customers",
      ")",
      "select",
      "    customer_id,",
      "    region",
      "from c",
    ].join("\n")
    const head = [
      "with c as (",
      "  select",
      "    customer_id,",
      "    region",
      "  from customers",
      ")",
      "select",
      "    customer_id,",
      "    email,",
      "    region",
      "from c",
    ].join("\n")
    for (const reviewers of [[], ["dbt_patterns"]]) {
      const env = await runReview({
        changedFiles: [{ path: "models/marts/m.sql", status: "modified", diff: "-    email,\n+    email,\n" }],
        config: { ...DEFAULT_REVIEW_CONFIG, reviewers },
        rubric: DEFAULT_RUBRIC,
        mode: "gate",
        runner: piiRunner([]),
        getContent: content(head, base),
      })
      const intoMart = env.findings.filter((f) => (f.evidence?.result as any)?.rule === "pii_into_mart")
      expect(intoMart.map((f) => (f.evidence?.result as any)?.column)).toEqual(["email"])
    }
  })

  test("a column left on its own line when a multi-line mask is unwrapped is not a reindent", async () => {
    // `sha2(\n    ssn\n  ) as contact` → `ssn\n  as contact`: the `ssn` line matches
    // the removed hash-input line, but the final item went from masked to raw.
    const base = "select customer_id,\n  sha2(\n    ssn\n  ) as contact\nfrom customers"
    const head = "select customer_id,\n    ssn\n  as contact\nfrom customers"
    const env = await runReview({
      changedFiles: [
        {
          path: "models/marts/m.sql",
          status: "modified",
          diff: "-  sha2(\n-    ssn\n-  ) as contact\n+    ssn\n+  as contact\n",
        },
      ],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: piiRunner([]),
      getContent: content(head, base),
    })
    const intoMart = env.findings.filter((f) => (f.evidence?.result as any)?.rule === "pii_into_mart")
    expect(intoMart.map((f) => (f.evidence?.result as any)?.column)).toEqual(["ssn"])
    expect(intoMart[0].severity).toBe("critical")
    // Control: the same final-select item, only reindented, stays quiet.
    const same = await runReview({
      changedFiles: [{ path: "models/marts/m.sql", status: "modified", diff: "-    ssn\n+      ssn\n" }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: piiRunner([]),
      getContent: content(base.replace("    ssn", "      ssn"), base),
    })
    expect(same.findings.filter(isTwin)).toEqual([])
  })

  test("a CTE alias does not count as a base exposure of the final output", async () => {
    // Base CTE `ssn as contact`, base final `c.email as contact`: the base's
    // output `contact` carried `email`, never raw `ssn`.
    const base =
      "with hashed as (\n  select ssn as contact from customers\n)\nselect c.customer_id,\n  c.email as contact\nfrom customers c"
    const head = base.replace("  c.email as contact", "  c.ssn as contact")
    const env = await runReview({
      changedFiles: [{ path: "models/marts/m.sql", status: "modified", diff: "-  c.email as contact\n+  c.ssn as contact\n" }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: piiRunner(["email", "ssn"]),
      getContent: content(head, base),
    })
    const intoMart = env.findings.filter((f) => (f.evidence?.result as any)?.rule === "pii_into_mart")
    expect(intoMart.map((f) => (f.evidence?.result as any)?.column)).toEqual(["ssn"])
    expect(intoMart[0].severity).toBe("critical")
    // A regex twin judged against a base the engine could read is a pattern finding: it comments, and only the engine blocks.
    expect(env.verdict).toBe("COMMENT")
  })

  test("a pure reindent drops the regex twins even when base PII detection misses the column", async () => {
    // detectPii finds nothing on either side: only the reindent check applies.
    const env = await runReview({
      changedFiles: [{ path: "models/marts/m.sql", status: "modified", diff: "-  ssn\n+    ssn\n" }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: piiRunner([]),
      getContent: content("select customer_id,\n    ssn\nfrom customers", "select customer_id,\n  ssn\nfrom customers"),
    })
    expect(env.findings.filter(isTwin)).toEqual([])
  })

  test("a new PII column on the same line as a base-exposed one keeps its twins", async () => {
    // `-  ssn` / `+  ssn, passport`: `ssn` is base-exposed, `passport` is new and
    // must not hide behind the first token on the line.
    const env = await runReview({
      changedFiles: [{ path: "models/marts/m.sql", status: "modified", diff: "-  ssn\n+  ssn, passport\n" }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: piiRunner(["ssn", "passport"]),
      getContent: content("select customer_id,\n  ssn, passport\nfrom customers", "select customer_id,\n  ssn\nfrom customers"),
    })
    const intoMart = env.findings.filter((f) => (f.evidence?.result as any)?.rule === "pii_into_mart")
    expect(intoMart.map((f) => (f.evidence?.result as any)?.column)).toEqual(["passport"])
    expect(intoMart[0].severity).toBe("critical")
    const catalog = env.findings.find((f) => (f.evidence?.result as any)?.rule === "select-pii-columns")
    expect((catalog?.evidence?.result as any)?.columns).toEqual(["ssn", "passport"])
    // Both tokens already in the base: nothing is reported.
    const both = await runReview({
      changedFiles: [{ path: "models/marts/m.sql", status: "modified", diff: "-  ssn,\n-  passport\n+  ssn, passport\n" }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: piiRunner(["ssn", "passport"]),
      getContent: content(
        "select customer_id,\n  ssn, passport\nfrom customers",
        "select customer_id,\n  ssn,\n  passport\nfrom customers",
      ),
    })
    expect(both.findings.filter(isTwin)).toEqual([])
  })

  test("a PII name inside a string literal is not a PII column", async () => {
    // `-  email` / `+  email, 'passport' as kind`: `email` is base-exposed and
    // `'passport'` is a literal, so nothing new is exposed.
    for (const reviewers of [[], ["dbt_patterns"]]) {
      const env = await runReview({
        changedFiles: [
          { path: "models/marts/m.sql", status: "modified", diff: "-  email\n+  email, 'passport' as kind\n" },
        ],
        config: { ...DEFAULT_REVIEW_CONFIG, reviewers },
        rubric: DEFAULT_RUBRIC,
        mode: "gate",
        runner: piiRunner(["email"]),
        getContent: content(
          "select customer_id,\n  email, 'passport' as kind\nfrom customers",
          "select customer_id,\n  email\nfrom customers",
        ),
      })
      expect(env.findings.filter((f) => f.category === "pii_exposure")).toEqual([])
      expect(env.verdict).not.toBe("REQUEST_CHANGES")
    }
  })

  test("a comma inside a literal does not split an aliased PII item from its alias", async () => {
    // `email || ',' || phone_number as contact` is ONE item aliased `contact`, so
    // both PII tokens carry that alias (not just the one after the literal comma).
    const env = await runReview({
      changedFiles: [
        { path: "models/marts/m.sql", status: "modified", diff: "+  c.email || ',' || c.phone_number as contact\n" },
      ],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: piiRunner([]),
      getContent: content(
        "select c.customer_id,\n  c.email || ',' || c.phone_number as contact\nfrom customers c",
        "select c.customer_id\nfrom customers c",
      ),
    })
    // The two twins share a fingerprint (dedupe keeps one); the catalog twin lists every item.
    const catalog = env.findings.find((f) => (f.evidence?.result as any)?.rule === "select-pii-columns")
    expect((catalog?.evidence?.result as any)?.items.map((i: any) => [i.column, i.alias])).toEqual([
      ["email", "contact"],
      ["phone_number", "contact"],
    ])
  })

  test("a base output that masks a PII column does not hide the raw column newly added", async () => {
    // Base `sha2(c.ssn) as ssn_hash` (flagged by name) exposes no raw SSN, so a
    // newly added `c.ssn as tax_ref` keeps its critical twin.
    const base = "select c.customer_id,\n  sha2(c.ssn) as ssn_hash\nfrom customers c"
    const head = "select c.customer_id,\n  sha2(c.ssn) as ssn_hash,\n  c.ssn as tax_ref\nfrom customers c"
    for (const reviewers of [[], ["dbt_patterns"]]) {
      const env = await runReview({
        changedFiles: [
          {
            path: "models/marts/m.sql",
            status: "modified",
            diff: "-  sha2(c.ssn) as ssn_hash\n+  sha2(c.ssn) as ssn_hash,\n+  c.ssn as tax_ref\n",
          },
        ],
        config: { ...DEFAULT_REVIEW_CONFIG, reviewers },
        rubric: DEFAULT_RUBRIC,
        mode: "gate",
        runner: {
          ...piiRunner([]),
          detectPii: async (sql: string) => ({
            columns: ["ssn_hash", "tax_ref"].filter((name) => new RegExp(`as ${name}\\b`).test(sql)),
          }),
        },
        getContent: content(head, base),
      })
      // Reported by the broad lane (reviewers `[]`) or, without it, by the regex twin.
      const ssn = env.findings.filter(
        (f) =>
          f.category === "pii_exposure" &&
          f.severity === "critical" &&
          ((f.evidence?.result as any)?.alias === "tax_ref" || f.title.includes("tax_ref")),
      )
      expect(ssn.length).toBeGreaterThan(0)
      if (reviewers.length) expect((ssn[0].evidence?.result as any)?.rule).toBe("pii_into_mart")
      // A regex twin judged against a base the engine could read is a pattern finding: it comments, and only the engine blocks.
      expect(env.verdict).toBe(reviewers.length ? "COMMENT" : "REQUEST_CHANGES")
    }
  })

  test("without a compiled base the regex PII twins are unknown-confidence warnings that never block", async () => {
    // Raw Jinja on both sides and no compiled artifacts: whether an added `ssn`
    // line is new cannot be decided (it is not a reindent of a removed line), so
    // neither twin is critical or counts toward a block.
    const files: ChangedFile[] = MARTS.map((path) => ({ path, status: "modified", diff: "+    ssn\n" }))
    for (const reviewers of [[], ["dbt_patterns"]]) {
      const env = await runReview({
        changedFiles: files,
        config: { ...DEFAULT_REVIEW_CONFIG, reviewers, rules: { "dbt-patterns:pii-into-mart": "summary" } },
        rubric: DEFAULT_RUBRIC,
        mode: "gate",
        runner: piiRunner(["ssn"]),
        getContent: content(
          "select customer_id,\n    ssn\nfrom {{ ref('customers') }}",
          "select customer_id,\n  ssn\nfrom {{ ref('customers') }}",
        ),
      })
      const twins = env.findings.filter(isTwin)
      if (reviewers.length) expect(twins.length).toBeGreaterThan(0)
      expect(twins.every((f) => f.severity === "warning" && f.confidence === "unknown")).toBe(true)
      expect(env.findings.filter((f) => f.severity === "critical")).toEqual([])
      expect(env.verdict).not.toBe("REQUEST_CHANGES")
    }
  })

  test("without a compiled base, a regex PII twin keeps its severity when the raw base cannot expose the column", async () => {
    const files: ChangedFile[] = MARTS.map((path) => ({ path, status: "modified", diff: "+    ssn\n" }))
    const head = "select customer_id,\n    ssn\nfrom {{ ref('customers') }}"
    const run = (base: string) =>
      runReview({
        changedFiles: files,
        config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"] },
        rubric: DEFAULT_RUBRIC,
        mode: "gate",
        runner: piiRunner(["ssn"]),
        getContent: content(head, base),
      })
    // The raw base names no `ssn`, reads no `*` and renders only `ref(…)`: the column is new.
    const env = await run("select customer_id\nfrom {{ ref('customers') }}")
    const twins = env.findings.filter(isTwin)
    expect(twins.length).toBeGreaterThan(0)
    expect(twins.some((f) => f.severity === "critical" && f.confidence !== "unknown")).toBe(true)
    expect(env.verdict).toBe("REQUEST_CHANGES")
    // A raw base that could expose it stays undecided: a `*`, or a macro that emits columns.
    for (const base of [
      "select *\nfrom {{ ref('customers') }}",
      "select {{ dbt_utils.star(ref('customers')) }}\nfrom {{ ref('customers') }}",
    ]) {
      const undecided = await run(base)
      expect(undecided.findings.filter(isTwin).every((f) => f.severity === "warning" && f.confidence === "unknown")).toBe(true)
      expect(undecided.verdict).not.toBe("REQUEST_CHANGES")
    }
  })

  test("raw-base proof: control-flow tags and comments prove nothing away, other Jinja tags and literals stay undecided", async () => {
    const run = (base: string, head = "select customer_id,\n    ssn\nfrom {{ ref('customers') }}", diff = "+    ssn\n") =>
      runReview({
        changedFiles: MARTS.map((path) => ({ path, status: "modified" as const, diff })),
        config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"] },
        rubric: DEFAULT_RUBRIC,
        mode: "gate",
        runner: piiRunner(["ssn"]),
        getContent: content(head, base),
      })
    const blocks = async (base: string, head?: string, diff?: string) => {
      const env = await run(base, head, diff)
      return { base, critical: env.findings.filter(isTwin).some((f) => f.severity === "critical"), verdict: env.verdict }
    }
    // Proven new: `if`/`for`/`set` emit no text, a comment naming the column is
    // not a read, and an output alias the base used for another column is not
    // the source column (`email as contact` → `ssn as contact`).
    for (const base of [
      "select customer_id\nfrom {{ ref('customers') }}\n{% if is_incremental() %}\nwhere updated_at > (select max(updated_at) from {{ this }})\n{% endif %}",
      "{% set days = 3 %}\nselect customer_id -- ssn moved to the vault\nfrom {{ ref('customers') }} /* no ssn here */",
      // `count(*)` reads no column.
      "select customer_id, count(*) as orders\nfrom {{ ref('customers') }}\ngroup by 1",
    ])
      expect(await blocks(base)).toEqual({ base, critical: true, verdict: "REQUEST_CHANGES" })
    const aliasBase = "select customer_id,\n    email as contact\nfrom {{ ref('customers') }}"
    expect(
      await blocks(aliasBase, "select customer_id,\n    ssn as contact\nfrom {{ ref('customers') }}", "-    email as contact\n+    ssn as contact\n"),
    ).toEqual({ base: aliasBase, critical: true, verdict: "REQUEST_CHANGES" })
    // Undecided: a tag that can emit text, a `*` behind a select-list `if`, or a
    // string literal that can read the column (a JSON path).
    for (const base of [
      "select customer_id,\n{% include 'customer_columns.sql' %}\nfrom {{ ref('customers') }}",
      "select customer_id\n{% call add_columns() %}x{% endcall %}\nfrom {{ ref('customers') }}",
      "select customer_id{% if var('wide', false) %}, *{% endif %}\nfrom {{ ref('customers') }}",
      "select {% if var('wide', false) %}*{% else %}customer_id{% endif %}\nfrom {{ ref('customers') }}",
      "select customer_id, json_extract(payload, '$.ssn') as tax_ref\nfrom {{ ref('customers') }}",
      // A `*` with no space after it, after `as struct`, or as a function argument.
      "select *except(email)\nfrom {{ ref('customers') }}",
      "select as struct *\nfrom {{ ref('customers') }}",
      "select customer_id, object_construct(*) as payload\nfrom {{ ref('customers') }}",
      // `--` inside a double-quoted identifier is not a comment.
      'select "legacy--id", ssn\nfrom {{ ref(\'customers\') }}',
      'select "legacy--id", *\nfrom {{ ref(\'customers\') }}',
    ])
      expect(await blocks(base)).toEqual({ base, critical: false, verdict: expect.not.stringMatching(/^REQUEST_CHANGES$/) })
    // A twin line inside a masking expression is not a raw select of the column.
    const plainBase = "select customer_id\nfrom {{ ref('customers') }}"
    expect(
      await blocks(plainBase, "select customer_id,\n  sha2(\n    ssn\n  ) as tax_ref\nfrom {{ ref('customers') }}", "+  sha2(\n+    ssn\n+  ) as tax_ref\n"),
    ).toEqual({ base: plainBase, critical: false, verdict: expect.not.stringMatching(/^REQUEST_CHANGES$/) })
    // Case does not matter for the raw select.
    expect(await blocks(plainBase, "select customer_id,\n    SSN\nfrom {{ ref('customers') }}", "+    SSN\n")).toEqual({
      base: plainBase,
      critical: true,
      verdict: "REQUEST_CHANGES",
    })
  })

  test("raw-base proof: the column blocks when it reaches the final output unmasked, and stays undecided when masked, dropped or only tested", async () => {
    const REF = "{{ ref('customers') }}"
    const OTHER = "{{ ref('spouses') }}"
    const cteBase = `with src as (\n  select\n    customer_id\n  from ${REF}\n)\nselect\n  customer_id\nfrom src`
    const subBase = `select s.customer_id\nfrom (\n  select customer_id\n  from ${REF}\n) s`
    const plainBase = `select customer_id\nfrom ${REF}`
    // `src` with one more item on its own line, then the rest of the model.
    const src = (item: string, rest: string) => `with src as (\n  select\n    customer_id,\n    ${item}\n  from ${REF}\n)${rest}`
    const cases: Array<{ name: string; base: string; head: string; critical: boolean }> = [
      // Reaches the output unmasked: blocks.
      { name: "CTE alias carried to the final select", base: cteBase, head: src("ssn as tax_ref", "\nselect\n  customer_id,\n  tax_ref\nfrom src"), critical: true },
      {
        name: "subquery alias carried to the final select",
        base: subBase,
        head: `select s.customer_id,\n  s.tax_ref\nfrom (\n  select customer_id,\n    ssn as tax_ref\n  from ${REF}\n) s`,
        critical: true,
      },
      { name: "two CTEs", base: cteBase, head: src("ssn as x", ", b as (\n  select customer_id, x\n  from src\n)\nselect\n  customer_id,\n  x\nfrom b"), critical: true },
      { name: "`select *` over the CTE", base: cteBase, head: src("ssn", "\nselect * from src"), critical: true },
      { name: "`* exclude` of another column", base: cteBase, head: src("ssn", "\nselect * exclude (customer_id)\nfrom src"), critical: true },
      {
        name: "alias chain after 35 `select *` import CTEs",
        base: cteBase,
        head:
          "with " +
          Array.from({ length: 35 }, (_, i) => `c${i} as (select * from {{ ref('t${i}') }}),\n`).join("") +
          src("ssn as a", ", mid as (\n  select customer_id, a as b\n  from src\n)\nselect\n  customer_id,\n  b\nfrom mid").slice(5),
        critical: true,
      },
      {
        name: "second union branch, selected under the first branch's name",
        base: cteBase,
        head: `with u as (\n  select customer_id, tax_id from ${OTHER}\n  union all\n  select\n    customer_id,\n    ssn\n  from ${REF}\n)\nselect customer_id, tax_id\nfrom u`,
        critical: true,
      },
      {
        name: "scalar subquery in the final select",
        base: cteBase,
        head: src("ssn as tax_ref", `\nselect\n  o.customer_id,\n  (select s.tax_ref from src s where s.customer_id = o.customer_id) as tax_ref\nfrom ${OTHER} o`),
        critical: true,
      },
      { name: "multi-line coalesce keeps the value", base: plainBase, head: `select customer_id,\n  coalesce(\n    ssn,\n    ''\n  ) as tax_ref\nfrom ${REF}`, critical: true },
      { name: "kept by `max` in the final select", base: cteBase, head: src("ssn as tax_ref", "\nselect\n  customer_id,\n  max(tax_ref) as tax_ref\nfrom src\ngroup by 1"), critical: true },
      { name: "a Jinja column list in the final select", base: cteBase, head: src("ssn", "\nselect\n  {{ dbt_utils.star(from=ref('customers'), except=['region']) }}\nfrom src"), critical: true },
      { name: "read by a name resolved at run time", base: cteBase, head: src("ssn", "\nselect\n  customer_id,\n  identifier('ssn') as tax_ref\nfrom src"), critical: true },
      // Dropped or masked on the changed line, and selected raw on a line the regex rules do not fire on.
      { name: "dropped by its CTE, selected on one line by the final select", base: cteBase, head: src("ssn as tax_ref", `\nselect customer_id, ssn from ${REF}`), critical: true },
      {
        name: "dropped by its CTE, read from the table again under a qualifier",
        base: cteBase,
        head: src("ssn", `\nselect s.customer_id, c.ssn as tax_ref\nfrom src s\njoin ${REF} c on c.customer_id = s.customer_id`),
        critical: true,
      },
      { name: "dropped by its CTE, `select *` over its table", base: cteBase, head: src("ssn as tax_ref", `\nselect * from ${REF}`), critical: true },
      // A limit of reading names: a hash kept under the column's own name, then selected by that name, reads as the column.
      {
        name: "hashed under the same name, then selected by that name",
        base: cteBase,
        head: src("ssn", ", final as (\n  select customer_id, sha2(ssn) as ssn\n  from src\n)\nselect customer_id, ssn\nfrom final"),
        critical: true,
      },
      {
        name: "hashed on its line, kept by another item on one line",
        base: plainBase,
        head: `select customer_id, coalesce(ssn, '') as raw_ref,\n  sha2(\n    ssn\n  ) as tax_ref\nfrom ${REF}`,
        critical: true,
      },
      // Masked, dropped, or only tested: undecided.
      {
        name: "multi-line sha2 in a CTE",
        base: cteBase,
        head: src("sha2(\n      ssn\n    ) as tax_ref", "\nselect\n  customer_id,\n  tax_ref\nfrom src"),
        critical: false,
      },
      {
        name: "multi-line regexp_replace in a subquery",
        base: subBase,
        head: `select s.customer_id,\n  s.tax_ref\nfrom (\n  select customer_id,\n    regexp_replace(\n      ssn,\n      '[0-9]',\n      '*'\n    ) as tax_ref\n  from ${REF}\n) s`,
        critical: false,
      },
      { name: "raw in the import CTE, hashed in the final select", base: cteBase, head: src("ssn", "\nselect\n  customer_id,\n  sha2(ssn) as tax_ref\nfrom src"), critical: false },
      { name: "raw in the import CTE, dropped by the final select", base: cteBase, head: src("ssn as tax_ref", "\nselect\n  customer_id\nfrom src"), critical: false },
      {
        name: "hashed in `final`, then `select * from final`",
        base: cteBase,
        head: src("ssn", ", final as (\n  select customer_id, sha2(ssn) as tax_ref\n  from src\n)\nselect * from final"),
        critical: false,
      },
      {
        name: "hashed under the same name, then `select *`",
        base: cteBase,
        head: src("ssn", ", final as (\n  select customer_id, sha2(ssn) as ssn\n  from src\n)\nselect * from final"),
        critical: false,
      },
      { name: "`* exclude` of the column", base: cteBase, head: src("ssn", "\nselect * exclude (ssn)\nfrom src"), critical: false },
      {
        name: "read only by an `exists` condition",
        base: cteBase,
        head: src("ssn", `\nselect o.customer_id\nfrom ${OTHER} o\nwhere exists (select * from src s where s.customer_id = o.customer_id)`),
        critical: false,
      },
      { name: "a method-style hash", base: plainBase, head: `select customer_id,\n  ssn.md5() as tax_ref\nfrom ${REF}`, critical: false },
      {
        name: "kept in a whole row that its reader drops",
        base: cteBase,
        head: src("ssn", ", b as (\n  select s as row_s, s.customer_id\n  from src s\n)\nselect\n  customer_id\nfrom b"),
        critical: false,
      },
      {
        name: "dropped, in a union whose first branch ends in a scalar subquery",
        base: cteBase,
        head: src("ssn", "\nselect (select max(customer_id) from analytics.spouses)\nunion all\nselect customer_id from src"),
        critical: false,
      },
      { name: "`order by` line, not selected", base: plainBase, head: `select customer_id\nfrom ${REF}\norder by\n  ssn`, critical: false },
      {
        name: "window partition line",
        base: plainBase,
        head: `select\n  customer_id,\n  row_number() over (partition by\n    ssn\n  order by customer_id) as rn\nfrom ${REF}`,
        critical: false,
      },
    ]
    // A line diff of base → head.
    const diffOf = (base: string, head: string) => {
      const a = base.split("\n")
      const b = head.split("\n")
      const lcs = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0))
      for (let i = a.length - 1; i >= 0; i--)
        for (let j = b.length - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])
      const out: string[] = []
      let i = 0
      let j = 0
      while (i < a.length || j < b.length) {
        if (i < a.length && j < b.length && a[i] === b[j]) {
          i++
          j++
        } else if (j < b.length && (i >= a.length || lcs[i][j + 1] >= lcs[i + 1][j])) out.push(`+${b[j++]}`)
        else out.push(`-${a[i++]}`)
      }
      return `${out.join("\n")}\n`
    }
    for (const reviewers of [[], ["dbt_patterns"]]) {
      for (const c of cases) {
        const env = await runReview({
          changedFiles: [{ path: "models/marts/m1.sql", status: "modified" as const, diff: diffOf(c.base, c.head) }],
          config: { ...DEFAULT_REVIEW_CONFIG, reviewers },
          rubric: DEFAULT_RUBRIC,
          mode: "gate",
          runner: piiRunner(["ssn"]),
          getContent: content(c.head, c.base),
        })
        const twins = env.findings.filter(isTwin)
        expect({ reviewers, name: c.name, twins: twins.length > 0 }).toEqual({ reviewers, name: c.name, twins: true })
        expect({
          reviewers,
          name: c.name,
          critical: twins.some((f) => f.severity === "critical"),
          blocks: env.verdict === "REQUEST_CHANGES",
        }).toEqual({ reviewers, name: c.name, critical: c.critical, blocks: c.critical })
      }
    }
  })

  test("the raw-base proof parses each file once however many PII lines it adds", async () => {
    // Added PII lines in a wide CTE: the proof is asked twice per line.
    const cols = Array.from({ length: 3000 }, (_, i) => `    c${i},`).join("\n")
    const base = `with src as (\n  select\n${cols}\n    customer_id\n  from {{ ref('customers') }}\n)\nselect customer_id from src`
    const parses = async (lines: number) => {
      const pii = Array.from({ length: lines }, (_, i) => `    ssn as t${i},`).join("\n")
      const head = `with src as (\n  select\n${cols}\n${pii}\n    customer_id\n  from {{ ref('customers') }}\n)\nselect customer_id from src`
      // Counts the orchestrator's own calls into the parser.
      const reach = spyOn(RuleCatalog, "rawReach")
      const items = spyOn(RuleCatalog, "selectItems")
      try {
        const env = await runReview({
          changedFiles: [{ path: "models/marts/m1.sql", status: "modified" as const, diff: `${pii.split("\n").map((l) => `+${l}`).join("\n")}\n` }],
          config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"] },
          rubric: DEFAULT_RUBRIC,
          mode: "gate",
          runner: piiRunner(["ssn"]),
          getContent: content(head, base),
        })
        return { twins: env.findings.filter(isTwin).length, head: reach.mock.calls.length, base: items.mock.calls.length }
      } finally {
        reach.mockRestore()
        items.mockRestore()
      }
    }
    const one = await parses(1)
    const many = await parses(300)
    expect(one.twins).toBeGreaterThan(0)
    expect(many.twins).toBeGreaterThan(0)
    expect(one.head).toBe(1)
    expect({ head: many.head, base: many.base }).toEqual({ head: one.head, base: one.base })
  })

  test("without a compiled base, an added `c.ssn` over a raw base with no `ssn` still blocks", async () => {
    for (const reviewers of [[], ["dbt_patterns"]]) {
      const env = await runReview({
        changedFiles: MARTS.map((path) => ({ path, status: "modified" as const, diff: "-select c.customer_id\n+select c.customer_id,\n+  c.ssn\n" })),
        config: { ...DEFAULT_REVIEW_CONFIG, reviewers },
        rubric: DEFAULT_RUBRIC,
        mode: "gate",
        runner: piiRunner(["ssn"]),
        getContent: content(
          "select c.customer_id,\n  c.ssn\nfrom {{ ref('customers') }} c",
          "select c.customer_id\nfrom {{ ref('customers') }} c",
        ),
      })
      expect({ reviewers, critical: env.findings.some((f) => f.category === "pii_exposure" && f.severity === "critical") }).toEqual({
        reviewers,
        critical: true,
      })
      expect({ reviewers, verdict: env.verdict }).toEqual({ reviewers, verdict: "REQUEST_CHANGES" })
    }
  })

  test("with a compiled head and no compiled base, a proven-new `c.ssn` still blocks past the undecided PII lanes", async () => {
    // Only the head compiles, so the broad `schema.detect_pii` lane (and the
    // classifier, when it flags the column) report an unknown-confidence warning.
    // Those must not swallow the regex twin the raw base proves new.
    const classifiers: ReviewRunner["classifyPii"][] = [
      async () => [],
      async (columns) => columns.filter((c) => c === "ssn").map((column) => ({ column, classification: "SSN", confidence: 0.95 })),
    ]
    for (const reviewers of [[], ["dbt_patterns"]]) {
      for (const [k, classify] of classifiers.entries()) {
        const env = await runReview({
          changedFiles: MARTS.map((path) => ({ path, status: "modified" as const, diff: "-select c.customer_id\n+select c.customer_id,\n+  c.ssn\n" })),
          config: { ...DEFAULT_REVIEW_CONFIG, reviewers },
          rubric: DEFAULT_RUBRIC,
          mode: "gate",
          runner: piiRunner(["ssn"], classify),
          getContent: content(
            "select c.customer_id,\n  c.ssn\nfrom {{ ref('customers') }} c",
            "select c.customer_id\nfrom {{ ref('customers') }} c",
          ),
          getCompiled: async (_f, side) =>
            side === "new" ? "select c.customer_id,\n  c.ssn\nfrom analytics.customers c" : undefined,
        })
        const critical = env.findings.some((f) => f.category === "pii_exposure" && f.severity === "critical")
        expect({ reviewers, k, critical, verdict: env.verdict }).toEqual({ reviewers, k, critical: true, verdict: "REQUEST_CHANGES" })
      }
    }
    // A raw base that could expose the column stays undecided on the same path.
    const env = await runReview({
      changedFiles: MARTS.map((path) => ({ path, status: "modified" as const, diff: "+  c.ssn\n" })),
      config: { ...DEFAULT_REVIEW_CONFIG },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: piiRunner(["ssn"]),
      getContent: content("select c.customer_id,\n  c.ssn\nfrom {{ ref('customers') }} c", "select *\nfrom {{ ref('customers') }} c"),
      getCompiled: async (_f, side) => (side === "new" ? "select c.customer_id,\n  c.ssn\nfrom analytics.customers c" : undefined),
    })
    expect(env.findings.filter((f) => f.category === "pii_exposure").every((f) => f.severity !== "critical")).toBe(true)
    expect(env.verdict).not.toBe("REQUEST_CHANGES")
  })

  test("the broad PII fallback without a compiled base is an unknown-confidence warning", async () => {
    const fallbackOf = async (rawBase: string) => {
      const env = await runReview({
        changedFiles: [{ path: "models/marts/dim_customers.sql", status: "modified", diff: "+    ssn\n" }],
        config: { ...DEFAULT_REVIEW_CONFIG },
        rubric: DEFAULT_RUBRIC,
        mode: "gate",
        runner: piiRunner(["ssn"], async () => {
          throw new Error("classifier unavailable")
        }),
        getContent: content("select customer_id, ssn from customers", rawBase),
      })
      return env.findings.filter((f) => f.evidence?.tool === "schema.detect_pii")
    }
    // A raw base that may expose `ssn` (a `*`) leaves the column undecided.
    const fallback = await fallbackOf("select * from {{ ref('customers') }}")
    expect(fallback.length).toBe(1)
    expect(fallback[0].severity).toBe("warning")
    expect(fallback[0].confidence).toBe("unknown")
    // A raw base that provably lacks `ssn` cannot have exposed it: new exposure.
    const proven = await fallbackOf("select customer_id from {{ ref('customers') }}")
    expect(proven.map((f) => [f.severity, f.confidence])).toEqual([["critical", "high"]])
  })

  test("case-variant PII detector output does not duplicate core diff-scoped finding", async () => {
    const files: ChangedFile[] = [{ path: "models/marts/dim_customers.sql", status: "modified", diff: "+    Email as EMAIL\n" }]
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async detectPii() {
        return { columns: ["EMAIL", "email"] }
      },
      async columnLineage(sql) {
        return sql.toLowerCase().includes("email")
          ? [
              { source: "customers.customer_id", target: "customer_id" },
              { source: "customers.email", target: "EMAIL" },
            ]
          : [{ source: "customers.customer_id", target: "customer_id" }]
      },
      async classifyPii(columns) {
        return columns.map((column) => ({
          column,
          classification: "Email",
          confidence: 0.95,
        }))
      },
    }
    const env = await runReview({
      changedFiles: files,
      config: { ...DEFAULT_REVIEW_CONFIG },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner,
      getContent: content("select customer_id, Email as EMAIL from customers", "select customer_id from customers"),
    })
    const pii = env.findings.filter((f) => f.category === "pii_exposure")
    expect(pii).toHaveLength(1)
    expect(pii[0].evidence?.tool).toBe("altimate_core.classify_pii")
  })

  test("low-confidence name PII does not surface or fall back to regex PII comments", async () => {
    const files: ChangedFile[] = [{ path: "models/marts/dim_customers.sql", status: "modified", diff: "+    first_name\n" }]
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async detectPii() {
        return { columns: ["first_name"] }
      },
      async columnLineage(sql) {
        return sql.includes("first_name")
          ? [
              { source: "customers.customer_id", target: "customer_id" },
              { source: "customers.first_name", target: "first_name" },
            ]
          : [{ source: "customers.customer_id", target: "customer_id" }]
      },
      async classifyPii(columns) {
        return columns.map((column) => ({
          column,
          classification: "Name",
          confidence: 0.85,
        }))
      },
    }
    const env = await runReview({
      changedFiles: files,
      config: { ...DEFAULT_REVIEW_CONFIG },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner,
      getContent: content("select customer_id, first_name from customers", "select customer_id from customers"),
    })
    expect(env.findings.some((f) => f.category === "pii_exposure")).toBe(false)
  })

  test("diff-scoped PII recall: a column core's classifier MISSED still surfaces via the broad fallback", async () => {
    // Regression guard: when core `classify_pii` returns NOTHING for an introduced
    // column (it missed it), that column must remain eligible for the broad
    // `schema.detect_pii` detector — it must not be silently dropped just because
    // the diff-scoped lane ran for the file.
    const files: ChangedFile[] = [{ path: "models/marts/dim_customers.sql", status: "modified", diff: "+    ssn\n" }]
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async detectPii(sql: string) {
        return { columns: sql.includes("ssn") ? ["ssn"] : [] }
      },
      async columnLineage(sql) {
        return sql.includes("ssn")
          ? [
              { source: "customers.customer_id", target: "customer_id" },
              { source: "customers.ssn", target: "ssn" },
            ]
          : [{ source: "customers.customer_id", target: "customer_id" }]
      },
      async classifyPii() {
        return []
      },
    }
    const env = await runReview({
      changedFiles: files,
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["pii_exposure"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner,
      getContent: content("select customer_id, ssn from customers", "select customer_id from customers"),
    })
    const pii = env.findings.filter((f) => f.category === "pii_exposure")
    expect(pii).toHaveLength(1)
    expect(pii[0].evidence?.tool).toBe("schema.detect_pii")
    expect(env.verdict).toBe("REQUEST_CHANGES")
  })

  test("core-missed high-risk PII still caught by the regex twin when the broad PII lane is off", async () => {
    // Lower tiers (trivial/lite) run `dbt_patterns` but not `pii_exposure`. If core
    // classification ran but missed a high-risk column, the regex twin is the only
    // safety net — it must NOT be suppressed for a column core never classified.
    const files: ChangedFile[] = [{ path: "models/marts/dim_customers.sql", status: "modified", diff: "+    ssn\n" }]
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async detectPii(sql: string) {
        return { columns: sql.includes("ssn") ? ["ssn"] : [] }
      },
      async columnLineage(sql) {
        return sql.includes("ssn")
          ? [
              { source: "customers.customer_id", target: "customer_id" },
              { source: "customers.ssn", target: "ssn" },
            ]
          : [{ source: "customers.customer_id", target: "customer_id" }]
      },
      async classifyPii() {
        return []
      },
    }
    const env = await runReview({
      changedFiles: files,
      config: { ...DEFAULT_REVIEW_CONFIG, rules: SHOW_ALL_RULES, reviewers: ["dbt_patterns"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner,
      getContent: content("select customer_id, ssn from customers", "select customer_id from customers"),
    })
    const pii = env.findings.filter((f) => f.category === "pii_exposure")
    expect(
      pii.some((f) => f.evidence?.tool === "dbt-patterns" && (f.evidence?.result as any)?.rule === "pii_into_mart"),
    ).toBe(true)
    // A pattern rule is reported but only blocks when the rubric opts it in.
    expect(env.verdict).toBe("COMMENT")
  })

  test("zero-target lineage does not mark the file PII-complete, so the regex twin survives", async () => {
    // Regression guard: when `columnLineage` RESOLVES but yields no output targets
    // (the parser couldn't derive columns — uncertainty, not "no new PII"), the
    // diff-scoped lane must not flag the file as completed. Otherwise the file
    // enters the PII-completed/classified sets and a deterministic regex twin could
    // be suppressed for a column core never actually classified.
    const files: ChangedFile[] = [{ path: "models/marts/dim_customers.sql", status: "modified", diff: "+    ssn\n" }]
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async detectPii(sql: string) {
        return { columns: sql.includes("ssn") ? ["ssn"] : [] }
      },
      async columnLineage() {
        // Lineage resolves but derives zero output columns for every input.
        return []
      },
      async classifyPii() {
        return []
      },
    }
    const env = await runReview({
      changedFiles: files,
      config: { ...DEFAULT_REVIEW_CONFIG, rules: SHOW_ALL_RULES, reviewers: ["dbt_patterns"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner,
      getContent: content("select customer_id, ssn from customers", "select customer_id from customers"),
    })
    const pii = env.findings.filter((f) => f.category === "pii_exposure")
    expect(
      pii.some((f) => f.evidence?.tool === "dbt-patterns" && (f.evidence?.result as any)?.rule === "pii_into_mart"),
    ).toBe(true)
    // A pattern rule is reported but only blocks when the rubric opts it in.
    expect(env.verdict).toBe("COMMENT")
  })

  test("core considered the matched column (muted as low-confidence) → the regex twin is suppressed", async () => {
    // Inverse of the recall guards above: suppression must be COLUMN-aware, not
    // merely "the classifier ran". Here core's `classify_pii` DID consider `ssn`
    // but muted it (confidence below threshold → no diff-scoped finding). Because
    // the column was considered, the coarse `pii_into_mart` regex twin for the
    // same column is redundant and must be suppressed — otherwise the same column
    // is double-reported. This exercises the token-gated suppression branch
    // (`classifiedPiiColumnsByFile.has(token)`), distinct from the "never
    // classified → twin survives" path.
    const files: ChangedFile[] = [{ path: "models/marts/dim_customers.sql", status: "modified", diff: "+    ssn\n" }]
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async detectPii() {
        return { columns: ["ssn"] }
      },
      async columnLineage(sql) {
        return sql.includes("ssn")
          ? [
              { source: "customers.customer_id", target: "customer_id" },
              { source: "customers.ssn", target: "ssn" },
            ]
          : [{ source: "customers.customer_id", target: "customer_id" }]
      },
      async classifyPii() {
        // Considered `ssn` but is not confident → muted, no diff-scoped finding,
        // yet `ssn` still lands in the classified-columns set.
        return [{ column: "ssn", classification: "SSN", confidence: 0.1 }]
      },
    }
    const env = await runReview({
      changedFiles: files,
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner,
      getContent: content("select customer_id, ssn from customers", "select customer_id from customers"),
    })
    const piiIntoMart = env.findings.filter(
      (f) => f.evidence?.tool === "dbt-patterns" && (f.evidence?.result as any)?.rule === "pii_into_mart",
    )
    expect(piiIntoMart).toHaveLength(0)
  })

  test("structural error severity blocks only for join_risk; other rules stay advisory", async () => {
    // SC003 group_by_change is `semantic_change`, not `join_risk`. Even at core
    // `severity: "error"` it must NOT be escalated to critical — only join-key
    // regressions are allowed to hard-block.
    const oldSql = "select g, sum(x) as x from t group by g"
    const newSql = "select g, h, sum(x) as x from t group by g, h"
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async structuralDiff() {
        return [{ code: "SC003", rule: "group_by_change", severity: "error", message: "grain changed" }]
      },
    }
    const env = await runReview({
      changedFiles: [{ path: "models/marts/fct_orders.sql", status: "modified", diff: "+group by g, h\n" }],
      config: { ...DEFAULT_REVIEW_CONFIG, rules: SHOW_ALL_RULES, reviewers: ["semantic_change"], ai: false },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner,
      getContent: async (_f, side) => (side === "new" ? newSql : oldSql),
      getCompiled: async (_f, side) => (side === "new" ? newSql : oldSql),
      generatedAt: "2026-06-08T00:00:00Z",
    })
    const f = env.findings.find(
      (x) => x.evidence?.tool === "altimate_core.structural_diff" && (x.evidence?.result as any)?.code === "SC003",
    )
    expect(f).toBeDefined()
    expect(f!.severity).toBe("warning")
    expect(f!.category).toBe("semantic_change")
  })

  test("join_key_regression below error severity stays advisory (warning, not critical)", async () => {
    const oldSql = "select * from orders left join customers on orders.customer_id = customers.customer_id"
    const newSql = "select * from orders left join customers on orders.order_id = customers.customer_id"
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async structuralDiff() {
        return [{ code: "SC010", rule: "join_key_regression", severity: "warning", message: "join key changed" }]
      },
    }
    const env = await runReview({
      changedFiles: [
        {
          path: "models/marts/fct_customer_orders.sql",
          status: "modified",
          diff: "+on orders.order_id = customers.customer_id\n",
        },
      ],
      config: { ...DEFAULT_REVIEW_CONFIG, rules: SHOW_ALL_RULES, reviewers: ["semantic_change"], ai: false },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner,
      getContent: async (_f, side) => (side === "new" ? newSql : oldSql),
      getCompiled: async (_f, side) => (side === "new" ? newSql : oldSql),
      generatedAt: "2026-06-08T00:00:00Z",
    })
    const f = env.findings.find(
      (x) => x.evidence?.tool === "altimate_core.structural_diff" && (x.evidence?.result as any)?.code === "SC010",
    )
    expect(f).toBeDefined()
    expect(f!.severity).toBe("warning")
    expect(f!.category).toBe("join_risk")
  })

  test("clean change with no manifest → degraded, APPROVE/COMMENT, lint-only labeled", async () => {
    const files: ChangedFile[] = [{ path: "models/staging/stg_x.sql", status: "modified", diff: "+select 1\n" }]
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async impact() {
        return { hasManifest: false, severity: "UNKNOWN", directCount: 0, transitiveCount: 0, testCount: 0 }
      },
    }
    const env = await runReview({
      changedFiles: files,
      config: { ...DEFAULT_REVIEW_CONFIG },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner,
      getContent: content("select 1"),
    })
    expect(env.summary.degraded).toBe(true)
    expect(["APPROVE", "COMMENT"]).toContain(env.verdict)
  })

  test("loaded manifest is not marked lint-only when a changed model is absent from it", async () => {
    const files: ChangedFile[] = [{ path: "models/staging/new_model.sql", status: "added", diff: "+select 1\n" }]
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async manifestAvailable() {
        return true
      },
      async impact() {
        return { hasManifest: false, severity: "UNKNOWN", directCount: 0, transitiveCount: 0, testCount: 0 }
      },
    }
    const env = await runReview({
      changedFiles: files,
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["sql_quality"] },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner,
      getContent: content("select 1 as value"),
    })
    expect(env.summary.degraded).toBe(false)
  })

  test("a run with nothing reviewable approves without findings or the lint-only banner", async () => {
    // Only non-dbt files changed: nothing reaches a lane, nothing resolves
    // against a manifest, and that is not a lint-only run.
    const env = await runReview({
      changedFiles: [
        { path: "README.md", status: "modified", diff: "+docs\n" },
        { path: ".github/workflows/ci.yml", status: "modified", diff: "+on: push\n" },
      ],
      config: DEFAULT_REVIEW_CONFIG,
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: fakeRunner({}),
      getContent: content("select 1"),
    })
    expect(env.findings).toEqual([])
    expect(env.verdict).toBe("APPROVE")
    expect(env.summary.degraded).toBe(false)
    const md = renderSummary(env)
    expect(md).not.toContain("Lint-only run")
    expect(md).toContain("No issues found")
  })

  test("manifest availability errors degrade safely instead of aborting the review", async () => {
    const files: ChangedFile[] = [{ path: "models/staging/stg_x.sql", status: "modified", diff: "+select 1\n" }]
    const runner: ReviewRunner = {
      ...fakeRunner({}),
      async manifestAvailable() {
        throw new Error("manifest unreadable")
      },
      async impact() {
        return { hasManifest: false, severity: "UNKNOWN", directCount: 0, transitiveCount: 0, testCount: 0 }
      },
    }
    const env = await runReview({
      changedFiles: files,
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["sql_quality"] },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner,
      getContent: content("select 1 as value"),
    })
    expect(env.summary.degraded).toBe(true)
  })

  test("renderSummary escapes backticks in tierReasons", async () => {
    // Regression: a fixed single-backtick fence around each tier reason meant a
    // path like `weird`path`.sql` would terminate the code span mid-way and
    // inject Markdown into the summary. Fence now sizes to max(backtick-run)+1
    // and pads leading/trailing backticks with a space.
    const env = buildEnvelope({
      findings: [],
      tier: "full",
      mode: "comment",
      generatedAt: "2026-05-29T00:00:00Z",
      tierReasons: [
        "models/x.sql", // plain path — one-backtick fence still fine
        "path with `single` inside", // needs 2-backtick fence
        "path with ``double`` inside", // needs 3-backtick fence
        "`starts-with-backtick",
        "ends-with-backtick`",
        "`both-ends`", // both leading + trailing backticks — symmetric padding
      ],
    })
    // A clean run is silent by default; render it to check the tier line.
    const summary = renderSummary(env, { allowSilent: false })
    // Sanity: the tier line exists
    expect(summary).toContain("Tier: full")
    // A path with `single` inside must be wrapped by a fence longer than the
    // longest backtick run inside it. Two-backtick fence sees `single` as a
    // single-backtick run inside the code span → renders correctly.
    expect(summary).toContain("``path with `single` inside``")
    // Three-backtick fence for two-backtick run inside.
    expect(summary).toContain("```path with ``double`` inside```")
    // Leading/trailing backticks get space padding so the fence doesn't fuse
    // with the reason text.
    expect(summary).toContain("`` `starts-with-backtick ``")
    expect(summary).toContain("`` ends-with-backtick` ``")
    // Both ends have backticks — same single pad wraps both sides symmetrically.
    expect(summary).toContain("`` `both-ends` ``")
  })

  test("renderSummary + inlineComments produce marker + structured output", async () => {
    const env = buildEnvelope({
      findings: [
        makeFinding({
          severity: "warning",
          category: "sql_quality",
          title: "issue",
          body: "body",
          file: "models/x.sql",
          startLine: 5,
          ruleKey: "r",
          tier: "inline",
        }),
      ],
      tier: "lite",
      mode: "comment",
      generatedAt: "2026-05-29T00:00:00Z",
    })
    const summary = renderSummary(env)
    expect(summary).toContain("altimate-code-review")
    expect(summary).toContain("Reviewed with comments")
    const inline = inlineComments(env).comments
    expect(inline.length).toBe(1)
    expect(inline[0]).toMatchObject({ path: "models/x.sql", line: 5, side: "RIGHT" })
  })
})
