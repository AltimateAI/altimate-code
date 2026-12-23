// altimate_change start — review feature telemetry.
//
// The review engine has two callers: the `review` CLI command and the `dbt_pr_review` tool. They
// share this helper so there is one telemetry contract rather than two that drift — the zero-fill,
// the privacy filtering and the failure classification all live here.
//
// Caller attribution needs no code: neither event declares a `source` field, so the envelope's
// process-level `source` (from Flag.ALTIMATE_CLI_CLIENT) passes through untouched. A caller that
// exports that variable is attributed automatically; one that does not reports `cli`.
import { Telemetry } from "../telemetry"
import { ReviewCategory, type Finding } from "./finding"
import { reviewIncomplete, type VerdictEnvelope } from "./verdict"
import type { PostResult } from "./post-github"
import { aiFailureMessage } from "./failure"
import {
  ANSWERED_EARLY,
  ANSWERED_EARLY_PARTIAL,
  NO_FINDINGS_TO_VERIFY,
  NO_TOOL_ROUND,
  VERIFIER_TIMEOUT,
} from "./ai-verify"
import {
  RULE_VERIFIER_DEADLINE,
  RULE_VERIFIER_FAILED,
  RULE_VERIFIER_NOT_RUN,
  RULE_VERIFIER_SKIPPED,
  RULE_VERIFIER_TIMED_OUT,
} from "./orchestrate"

export type ReviewInvocation = "cli" | "tool"

/** Distinct files with an unverified entry of `kind` (a file can have several). */
function distinctPaths(env: VerdictEnvelope, kind: "not_compiled" | "failed" | "abstained"): number {
  return new Set((env.scope?.unverified ?? []).filter((u) => u.kind === kind).map((u) => u.path)).size
}

/**
 * Count surfaced findings by category, zero-filled across the whole enum.
 *
 * Zero-filled so a category that never fires is distinguishable from one that was never possible
 * in this run — an absent key and a zero mean different things to whoever reads the dashboard.
 * Keys come from `ReviewCategory.options`, never from the finding values themselves:
 * `Telemetry.aggregateFindings` accepts arbitrary strings and returns only observed keys, so a
 * malformed category would otherwise become a new dimension.
 */
function countByCategory(findings: Finding[]): Record<string, number> {
  // Prototype-less, and membership tested with Object.hasOwn: `{}` plus `in` accepted every
  // Object.prototype member, so a finding categorised `toString` both minted a dimension and
  // evaluated `<native function> + 1` into a Record<string, number>. Zod makes that unreachable
  // today, but this guard exists precisely for the case where validation was bypassed.
  const counts: Record<string, number> = Object.create(null)
  for (const category of ReviewCategory.options) counts[category] = 0
  for (const finding of findings) {
    if (Object.hasOwn(counts, finding.category)) counts[finding.category] += 1
  }
  return counts
}

/**
 * Classify a thrown review failure without threading typed errors through the engine.
 *
 * Only two failure modes actually propagate — everything else in the engine degrades rather than
 * throwing (missing manifests, dispatcher failures and the AI lane are all caught and turned into
 * empty or degraded results). So this deliberately recognises two and calls the rest `error`
 * rather than inventing buckets that can never occur.
 *
 * Matching is on the fixed prefix the config loader throws with, and on the spawn identity of the
 * git child process (`err.cmd`, set by `execFile`) — not broad substring matching over the
 * message, which would drift the moment anything is reworded. A `message.includes("git diff")`
 * fallback used to sit below the `cmd` check; it was unreachable for the real git path (execFile
 * always sets `cmd`, and its message begins "Command failed: ") and contradicted this paragraph.
 *
 * The `Failed to load` prefix is itself string matching. It is accurate against the config loader
 * today; a typed error at the throw site is what would make it robust.
 */
export function classifyReviewFailure(err: unknown): "config_error" | "git_error" | "error" {
  const message = err instanceof Error ? err.message : String(err)
  if (message.startsWith("Failed to load")) return "config_error"
  const cmd = (err as { cmd?: unknown } | undefined)?.cmd
  if (typeof cmd === "string" && /(^|[\\/\s])git(\s|$)/.test(cmd)) return "git_error"
  return "error"
}

/**
 * Map a PostResult onto the outcome enum.
 *
 * `PostResult` cannot express finer states than this: an inline fallback and a recorded post error
 * can coexist with a real review id, and `postError` is not cleared when the retry succeeds. So
 * everything short of a clean full post collapses to `partial` rather than pretending to a
 * precision the shape does not have. A throw before the summary is posted never reaches here — the
 * caller reports `summary_failed` for that.
 */
export function classifyPostOutcome(result: PostResult): "full" | "partial" {
  if (result.inlineFellBack || result.inlineDropped || result.postError) return "partial"
  if (result.reviewId === undefined && !result.reviewSkipped) return "partial"
  return "full"
}

type ReasonTable<C extends string> = ReadonlyArray<readonly [text: string, cls: C]>

/** A leading `--all-projects` project label: one code span (format.ts `codeSpan`, any backtick
 *  run as its fence) and ": ". */
const PROJECT_LABEL = /^(`+)(?:(?!\1)[^\n])*?\1: /

/** The dbt-grounded verifier's fixed reasons (ai-verify.ts; `no_model` is ai-replay.ts's skip). Built
 *  on use, as `ruleVerifierReasons` is: ai-verify.ts reaches this module through the runner, so when it
 *  is the first one loaded its exports are not initialised yet. */
const verifierReasons = () =>
  [
    [NO_FINDINGS_TO_VERIFY, "no_findings"],
    [aiFailureMessage("model"), "no_model"],
    [VERIFIER_TIMEOUT, "deadline"],
    [ANSWERED_EARLY, "answered_early"],
    [aiFailureMessage("verifier"), "call_failed"],
    [aiFailureMessage("verifier_answer"), "answer_unparsed"],
  ] as const satisfies ReasonTable<string>

/** The rule verifier's fixed reasons as the envelope keeps them: `publicRuleVerifier`'s, and the
 *  skip orchestrate.ts records without it when the AI lane's state is not `ok`. Built on use, since
 *  orchestrate.ts and this module import each other through the runner and its exports may not be
 *  initialised when this module loads. */
const ruleVerifierReasons = () =>
  [
    [RULE_VERIFIER_NOT_RUN, "lane_not_ok"],
    [NO_TOOL_ROUND, "budget_no_tool_round"],
    [ANSWERED_EARLY_PARTIAL, "answered_early_partial"],
    [RULE_VERIFIER_DEADLINE, "lane_deadline"],
    [RULE_VERIFIER_TIMED_OUT, "deadline"],
    [RULE_VERIFIER_FAILED, "call_failed"],
    [RULE_VERIFIER_SKIPPED, "not_run"],
  ] as const satisfies ReasonTable<string>

/**
 * Classify a verifier's reason against its fixed texts; absent for an `ok` or absent verifier.
 *
 * A reason can carry more fixed text after its own ("; 2 of 3 batches failed: …") and, on an
 * `--all-projects` run, a project label before it ("`proj`: …", one code span). So the label is
 * stripped, and a text matches only at the start of what is left, ending it or followed by "; "
 * (a reason quoted in a batch-failure note never counts). Anything else is `other`.
 */
export function classifyVerifyReason<C extends string>(
  state: string | undefined,
  reason: string | undefined,
  table: ReasonTable<C>,
): C | "other" | undefined {
  if (state === undefined || state === "ok") return undefined
  if (typeof reason !== "string") return "other"
  const own = reason.replace(PROJECT_LABEL, "")
  for (const [text, cls] of table) {
    if (!own.startsWith(text)) continue
    const rest = own.slice(text.length)
    if (rest === "" || rest.startsWith("; ")) return cls
  }
  return "other"
}

/** Emitted once per engine invocation, whichever caller reached it. */
export function emitReviewRun(input: {
  invocation: ReviewInvocation
  durationMs: number
  /** Empty on the CLI path, which has no chat session. */
  sessionID: string
  envelope?: VerdictEnvelope
  error?: unknown
}): void {
  try {
    const base = {
      type: "review_run" as const,
      timestamp: Date.now(),
      session_id: input.sessionID,
      invocation: input.invocation,
      duration_ms: input.durationMs,
    }

    if (!input.envelope) {
      Telemetry.track({ ...base, status: "failed", reason: classifyReviewFailure(input.error) })
      return
    }

    const env = input.envelope
    // The cap rate counts only runs whose finder completed: the lane is `ok`, every call answered
    // (a partial failure keeps the lane `ok`), and the lane is live (a replayed lane does not carry
    // the flag). On a merged `--all-projects` run (one that records `ai.projects`) every project
    // the PR touches must also have an `ok` lane: a skipped lane ranks below `ok` in the merge,
    // and a project the time budget never reached has no lane at all. A run touching one project
    // is not merged and keeps that project's own lane. `ai_capped` is absent otherwise.
    const lanes = env.ai?.projects
    const laneByRoot = new Map((lanes ?? []).map((p) => [p.root, p.state]))
    const finderCompleted =
      env.ai?.state === "ok" &&
      !env.ai.replayed &&
      !env.ai.failedCalls &&
      (!lanes ||
        ([...laneByRoot.values()].every((state) => state === "ok") &&
          (env.scope?.projects ?? []).every((p) => laneByRoot.get(p.root) === "ok")))
    Telemetry.track({
      ...base,
      status: "completed",
      verdict: env.verdict,
      ideal_verdict: env.idealVerdict,
      // The effective mode, which config can set — not whatever the caller passed as a flag.
      mode: env.mode,
      tier: env.tier,
      // Optional in the schema and explicitly invalid as `false`, so normalise rather than copy.
      tier_forced: env.tierForced === true,
      degraded: env.summary.degraded,
      undecided: env.findings.filter((f) => f.degraded).length,
      unverified_models: distinctPaths(env, "not_compiled"),
      failed_files: distinctPaths(env, "failed"),
      abstained_models: distinctPaths(env, "abstained"),
      incomplete: reviewIncomplete(env),
      ai_state: env.ai?.state,
      ai_duration_ms: env.ai?.durationMs,
      ai_tokens_total: env.ai?.tokens ? env.ai.tokens.inputTotal + env.ai.tokens.output : undefined,
      ai_tokens_input: env.ai?.tokens?.inputTotal,
      ai_tokens_output: env.ai?.tokens?.output,
      ai_cost: env.ai?.cost,
      ai_calls: env.ai?.calls,
      ai_calls_failed: env.ai?.failedCalls,
      ai_replayed: env.ai?.replayed,
      ai_capped: finderCompleted ? env.ai?.capped === true : undefined,
      ai_verify_state: env.ai?.verifier?.state,
      ai_verify_tokens_total: env.ai?.verifier?.tokens
        ? env.ai.verifier.tokens.inputTotal + env.ai.verifier.tokens.output
        : undefined,
      ai_verify_tool_calls: env.ai?.verifier?.toolCalls,
      ai_verify_kept: env.ai?.verifier?.kept,
      ai_verify_discarded: env.ai?.verifier?.discarded,
      ai_verify_summary: env.ai?.verifier?.summary,
      ai_verify_reviewed: env.ai?.verifier?.reviewed,
      ai_verify_unreviewed: env.ai?.verifier?.unreviewed,
      ai_verify_reason: classifyVerifyReason(env.ai?.verifier?.state, env.ai?.verifier?.reason, verifierReasons()),
      ai_rule_verify_state: env.ai?.ruleVerifier?.state,
      ai_rule_verify_reason: classifyVerifyReason(
        env.ai?.ruleVerifier?.state,
        env.ai?.ruleVerifier?.reason,
        ruleVerifierReasons(),
      ),
      ai_rule_verify_tokens_total: env.ai?.ruleVerifier?.tokens
        ? env.ai.ruleVerifier.tokens.inputTotal + env.ai.ruleVerifier.tokens.output
        : undefined,
      ai_rule_verify_cost: env.ai?.ruleVerifier?.cost,
      ai_rule_verify_sent: env.ai?.ruleVerifier?.sent,
      rules_not_posted: withheldCount(env, "not_posted"),
      rules_refuted: withheldCount(env, "refuted"),
      base_source: env.scope?.baseSource,
      out_of_scope_files: env.scope?.outOfScopeFiles ?? 0,
      // `--all-projects` runs only: how many dbt projects the PR touched (absent on a single-project run).
      projects: env.scope?.projects?.length,
      ai_reviewed_outside_files: env.scope?.aiReviewedOutside?.length ?? 0,
      engine_errors: env.engineErrors?.reduce((n, e) => n + e.count, 0) ?? 0,
      stale_manifest: env.staleManifest === true,
      critical: env.summary.critical,
      warning: env.summary.warning,
      suggestion: env.summary.suggestion,
      by_category: countByCategory(env.findings),
    })
  } catch {
    // Telemetry must never fail a review.
  }
}

/**
 * Emitted on the CLI path only — the tool does not publish.
 *
 * CONTRACT: exactly one of these per *completed* review, never more and never fewer. A review that
 * threw never reached a publication phase, so it gets `review_run: failed` and no post event —
 * absence therefore means "the review failed", not "telemetry was lost". The caller enforces the
 * once-ness with a latch plus a `finally`; see cli/cmd/review.ts.
 */
export function emitReviewPostOutcome(input: {
  outcome: "not_requested" | "not_attempted" | "target_unresolved" | "full" | "partial" | "summary_failed"
  durationMs: number
  sessionID: string
}): void {
  try {
    Telemetry.track({
      type: "review_post_outcome",
      timestamp: Date.now(),
      session_id: input.sessionID,
      outcome: input.outcome,
      duration_ms: input.durationMs,
    })
  } catch {
    // Telemetry must never fail a review.
  }
}
// altimate_change end

/** Hidden instances for one reason, or undefined when there are none. */
function withheldCount(env: VerdictEnvelope, reason: "not_posted" | "refuted"): number | undefined {
  const n = (env.withheld ?? []).filter((w) => w.reason === reason).reduce((k, w) => k + w.count, 0)
  return n || undefined
}
