// altimate_change - new file: the dbt-grounded verifier over deterministic rule findings
//
// After the AI lane answered, the rule findings the review would post go to the same verifier
// (ai-verify.ts, `rulesOnly`) in its usual batches, with the same file tools and allowlist
// (`verifierPaths`). The orchestrator decides what may be sent (catalog findings only: never
// critical, engine or AI findings, never a file whose name or text can hold credentials) and
// what a verdict may do: a finding is hidden only on a refutation with evidence that cites a tool
// result from its own batch (`RuleVerdict.grounded`). Anything else (confirmed, unverifiable, no
// verdict, a batch without tool calls, a failed or timed-out run) leaves it posted. Hidden
// findings still count toward the verdict. Fail-open throughout: this never throws.
import { Provider } from "@/provider/provider"
import { Log } from "@/altimate/util/log"
import type { Finding } from "./finding"
import { maskForAi, mayHoldCredentials } from "./ai-review"
import { inertEvidence, runAiVerify, type AiVerifyEvidence, type RuleBatchRecord, type RuleVerdict, type VerifierLlm, type VerifyDeps } from "./ai-verify"
import { reportFailure } from "./failure"

const log = Log.create({ service: "ai-verify-rules" })

/** Rule findings verified per review at most (`ALTIMATE_REVIEW_AI_VERIFY_RULES_MAX_FINDINGS`): each
 *  batch of 8 makes at least one call, so this bounds the run's calls. Findings past it, warnings
 *  first, are not sent and are posted unverified. */
export const RULE_VERIFY_MAX_FINDINGS = 40

export interface RuleVerifyInput {
  /** The candidates, already screened by the orchestrator. */
  findings: Finding[]
  /** The findings the reader will see; what the verifier treats as already reported. */
  grounding: Finding[]
  evidence: AiVerifyEvidence
  /** Explicit `provider/model`; omit for the configured default (the AI lane's model). */
  model?: string
}

export interface RuleVerifyDeps extends VerifyDeps {
  /** A resolved model (tests); otherwise `model` or the default is resolved. */
  resolvedModel?: Provider.Model
}

/** The rule verifier's outcome as recorded on the envelope (`ai.ruleVerifier`). Reasons are fixed text. */
export interface RuleVerifierStatus {
  state: "ok" | "skipped" | "timeout" | "error" | "budget"
  reason?: string
  model?: string
  durationMs: number
  tokens?: NonNullable<Awaited<ReturnType<typeof runAiVerify>>["status"]["tokens"]>
  cost?: number
  turns: number
  toolCalls: number
  toolErrors?: number
  /** Rule findings eligible for the verifier. */
  candidates: number
  /** Sent to the model (eligible, within the ceiling, in a batch that got a tool round). */
  sent: number
  /** Got a verdict. */
  reviewed: number
  /** Hidden on a grounded refutation (set by the orchestrator). */
  withheld: number
  /** One record per candidate within the ceiling; evidence is `inertEvidence`. */
  verdicts?: Array<Omit<RuleVerdict, "batch"> & { file: string; rule?: string; batch?: number }>
  batches?: RuleBatchRecord[]
}

/** A record for a run that made no model call: every candidate is posted unverified. */
export function skippedRuleVerifier(reason: string, candidates: number): RuleVerifierStatus {
  return { state: "skipped", reason, durationMs: 0, turns: 0, toolCalls: 0, candidates, sent: 0, reviewed: 0, withheld: 0 }
}

/** A candidate as it goes into the prompt: its title and body masked (`maskForAi`), since a body can quote a source line. */
function masked(f: Finding): Finding {
  return { ...f, title: maskForAi(f.title)!, body: maskForAi(f.body)! }
}

/** Verify `input.findings`. Never throws; the verdicts are on the status record. */
export async function runRuleVerify(input: RuleVerifyInput, deps: RuleVerifyDeps = {}): Promise<RuleVerifierStatus> {
  const startedAt = Date.now()
  const env = deps.env ?? process.env
  const n = input.findings.length
  if (!n) return skippedRuleVerifier("no rule findings to verify", 0)
  let model = deps.resolvedModel
  if (!model) {
    try {
      const chosen = input.model ? Provider.parseModel(input.model) : await Provider.defaultModel()
      model = await Provider.getModel(chosen.providerID, chosen.modelID)
    } catch (err) {
      return skippedRuleVerifier(reportFailure("ai_error", { check: "model" }, err).message, n)
    }
  }
  const max = Number(env.ALTIMATE_REVIEW_AI_VERIFY_RULES_MAX_FINDINGS)
  const cap = Number.isInteger(max) && max > 0 ? max : RULE_VERIFY_MAX_FINDINGS
  // Warnings first: they are the ones that can reach the warning-pattern threshold.
  const rank = (f: Finding) => (f.severity === "warning" ? 1 : 0)
  // Only findings on a file the lane's screen passed (one of the evidence's files, not withheld or
  // excluded, no credential name) are sent; the rest are posted unverified.
  const screened = new Set(input.evidence.files.map((f) => f.path))
  const eligible = input.findings.filter(
    (f) =>
      screened.has(f.file) &&
      !mayHoldCredentials(f.file) &&
      !input.evidence.withheld?.has(f.file) &&
      !input.evidence.excluded?.(f.file),
  )
  if (!eligible.length) return skippedRuleVerifier("no rule finding is on a file the AI screen passed", n)
  const sent = [...eligible].sort((a, b) => rank(b) - rank(a)).slice(0, cap)
  log.info("verifying rule findings", { findings: sent.length, total: n })
  const v = await runAiVerify(
    { findings: sent.map(masked), grounding: input.grounding, evidence: input.evidence, model, rulesOnly: true },
    { ...deps, env, ...(deps.llm ? { llm: deps.llm as VerifierLlm } : {}) },
  )
  const byId = new Map(sent.map((f) => [f.id, f]))
  const batches = v.rules?.batches ?? []
  const verdicts = (v.rules?.verdicts ?? []).map(({ batch, ...r }) => ({
    ...r,
    evidence: inertEvidence(r.evidence),
    file: byId.get(r.id)?.file ?? "",
    ...(byId.get(r.id)?.rule ? { rule: byId.get(r.id)!.rule } : {}),
    ...(batch >= 0 ? { batch } : {}),
  }))
  const notSent = new Set(batches.flatMap((b, k) => (b.state === "not_sent" ? [k] : [])))
  const s = v.status
  return {
    state: s.state,
    ...(s.reason ? { reason: s.reason } : {}),
    model: `${model.providerID}/${model.id}`,
    durationMs: Date.now() - startedAt,
    ...(s.tokens ? { tokens: s.tokens } : {}),
    ...(s.cost !== undefined ? { cost: s.cost } : {}),
    turns: s.turns,
    toolCalls: s.toolCalls,
    ...(s.toolErrors ? { toolErrors: s.toolErrors } : {}),
    candidates: n,
    sent: (v.rules?.verdicts ?? []).filter((r) => r.batch >= 0 && !notSent.has(r.batch)).length,
    reviewed: s.reviewed,
    withheld: 0,
    verdicts,
    batches,
  }
}
