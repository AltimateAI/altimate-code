// altimate_change - LLM reviewer lane (transport only; prompt + parse live in core)
import { Provider } from "@/provider/provider"
import { LLM } from "@/session/llm"
import { Agent } from "@/agent/agent"
import { MessageV2 } from "@/session/message-v2"
import { MessageID, SessionID } from "@/session/schema"
import { Log } from "@/altimate/util/log"
import { logDetail, reportFailure } from "./failure"
import { Dispatcher } from "../native"
import { type Finding, type ReviewCategory, type Severity, makeFinding, ruleId } from "./finding"
import { readStreamText } from "../llm/stream-text"
import { stripUrlUserinfo } from "./format"
import { redactSecrets } from "@/installation"
import { type AiVerifyEvidence, type VerifierStatus, type VerifyDeps, aiVerifyEnabled, runAiVerify } from "./ai-verify"
import { aiReplayPath, runAiReplay } from "./ai-replay"

const log = Log.create({ service: "ai-review" })

const AI_TIMEOUT_BASE_MS = 60_000
const AI_TIMEOUT_MAX_MS = 300_000
const MAX_DIFF_CHARS = 6_000 // per file, keep the prompt bounded
const MAX_FILES = 20
const CONTEXT_FILE_CHARS = 8_000
const CONTEXT_TOTAL_CHARS = 40_000
const BATCH_CONCURRENCY = 2

/**
 * How much of the PR the lane sends. Defaults keep one bounded call; the
 * `ALTIMATE_REVIEW_AI_*` variables widen it for experiments: more files, longer
 * files, and a per-call size above which files are split across several calls
 * instead of being cut.
 */
export interface AiInputBudget {
  maxFiles: number
  maxFileChars: number
  /** Characters of file sections per call; Infinity keeps a single call. */
  batchChars: number
}
export function aiInputBudget(env: Record<string, string | undefined> = process.env): AiInputBudget {
  const num = (v: string | undefined, d: number) => {
    const n = Number(v)
    return v && Number.isFinite(n) && n > 0 ? n : d
  }
  return {
    maxFiles: num(env.ALTIMATE_REVIEW_AI_MAX_FILES, MAX_FILES),
    maxFileChars: num(env.ALTIMATE_REVIEW_AI_MAX_FILE_CHARS, MAX_DIFF_CHARS),
    batchChars: num(env.ALTIMATE_REVIEW_AI_BATCH_CHARS, Infinity),
  }
}

export interface AiReviewFile {
  path: string
  status: string
  /** Model name for a model; the file's base name for any other dbt file. */
  model: string
  /** dbt role of the file (`model_sql`, `macro`, `schema_yml`, `test`, …); omitted means a model. */
  kind?: string
  /** Unified diff (added/removed lines) for this file. */
  diff?: string
  /** Current content: dbt-compiled (preferred) or raw SQL for a model, the file itself otherwise. */
  sql?: string
}

/** Order under the file cap: models first, then the files whose defects reach the most models. */
const KIND_ORDER = ["model_sql", "python_model", "macro", "test", "snapshot", "schema_yml", "source_yml", "seed", "project_config"]
const KIND_LABEL: Record<string, string> = {
  macro: "macro (Jinja; changes every model that calls it)",
  test: "singular data test",
  snapshot: "snapshot",
  schema_yml: "schema yml (tests, contracts, descriptions)",
  source_yml: "sources yml",
  seed: "seed CSV",
  project_config: "project config",
  python_model: "Python model",
}
const FENCE: Record<string, string> = { schema_yml: "yaml", source_yml: "yaml", project_config: "yaml", seed: "csv", python_model: "python" }

function kindRank(kind: string | undefined): number {
  const i = KIND_ORDER.indexOf(kind ?? "model_sql")
  return i < 0 ? KIND_ORDER.length : i
}

/** Files the lane sends, in priority order, capped at `maxFiles`. */
export function selectAiFiles(files: AiReviewFile[], maxFiles = MAX_FILES): AiReviewFile[] {
  return files
    .filter((f) => f.status !== "deleted" && (f.diff || f.sql))
    .map((f, i) => ({ f, i }))
    .sort((a, b) => kindRank(a.f.kind) - kindRank(b.f.kind) || a.i - b.i)
    .map(({ f }) => f)
    .slice(0, maxFiles)
}

/** One changed file as it appears in the prompt. */
function fileSection(f: AiReviewFile, maxChars: number): string {
  const label = f.kind && KIND_LABEL[f.kind]
  const isModel = !f.kind || f.kind === "model_sql" || f.kind === "python_model"
  // Supporting files are masked here too, whoever built the input (the orchestrator already does).
  const text = (t: string) => (isModel ? t : maskForAi(t)!)
  const parts = [`\n### ${f.path} (${f.status}${label ? `, ${label}` : ""})`]
  if (f.diff) parts.push("Diff:\n```diff\n" + truncate(text(f.diff), maxChars) + "\n```")
  if (f.sql) {
    parts.push(`${isModel ? "Current SQL" : "Current file"}:\n\`\`\`${FENCE[f.kind ?? ""] ?? "sql"}\n` + truncate(text(f.sql), maxChars) + "\n```")
  }
  return parts.join("\n")
}

/** Split files, in order, into groups whose sections fit `batchChars` (an oversized file goes alone). */
export function batchAiFiles(files: AiReviewFile[], budget: AiInputBudget): AiReviewFile[][] {
  const batches: AiReviewFile[][] = []
  let cur: AiReviewFile[] = []
  let size = 0
  for (const f of files) {
    const n = fileSection(f, budget.maxFileChars).length
    if (cur.length && size + n > budget.batchChars) {
      batches.push(cur)
      cur = []
      size = 0
    }
    cur.push(f)
    size += n
  }
  if (cur.length) batches.push(cur)
  return batches
}

/** An unchanged file the changed ones depend on (dbt DAG parent), sent as read-only context. */
export interface AiContextFile {
  path: string
  /** dbt resource type: `model`, `seed`, `snapshot`, `source`, `macro`. */
  kind: string
  name: string
  /** Changed files that depend on it. */
  forPaths: string[]
  content: string
}

export interface AiReviewInput {
  files: AiReviewFile[]
  /** Unchanged parents of the changed files, for cross-file checks (columns, seeds, macro signatures). */
  context?: AiContextFile[]
  /** Deterministic engine findings — grounding the AI must NOT duplicate. */
  grounding: Finding[]
  prTitle?: string
  prBody?: string
  /** Explicit `provider/model`; omit to use the configured default model. */
  model?: string
  /** What the verifier may read; it runs only when this is set and `ALTIMATE_REVIEW_AI_VERIFY=1`. */
  evidence?: AiVerifyEvidence
  /** The engine findings the reader will see (after the severity threshold and
   *  the posting policy, without pre-existing ones): what the verifier treats
   *  as already reported. Defaults to `grounding`. */
  shownGrounding?: Finding[]
}

/** What happened in the advisory lane, reported on the envelope and in the comment. */
export type AiLaneState = "ok" | "skipped" | "timeout" | "error"
export interface AiLaneStatus {
  state: AiLaneState
  /** Why the lane was skipped or failed (never contains credentials). */
  reason?: string
  /** `provider/model` the lane ran with. */
  model?: string
  durationMs?: number
  /** Tokens spent across all calls that reported usage. */
  tokens?: AiTokens
  /** Estimated cost in USD from the model's price table (0 when unpriced). */
  cost?: number
  /** Model calls made (one per batch). */
  calls?: number
  /** The dbt-grounded verifier's outcome, when it ran (opt-in). */
  verifier?: VerifierStatus
  /** The generator's findings came from an earlier envelope (`ALTIMATE_REVIEW_AI_REPLAY`);
   *  tokens, cost and calls are that run's, so only `verifier` was spent now. */
  replayed?: boolean
  /** The replayed envelope did not list every generator finding. */
  replayIncomplete?: boolean
}
/** Token counts as `Session.getUsage` reports them: `input` excludes cached
 *  tokens, `inputTotal` includes them. */
export interface AiTokens {
  input: number
  inputTotal: number
  output: number
  reasoning: number
  cacheRead: number
}
export interface AiReviewResult {
  findings: Finding[]
  status: AiLaneStatus
  /** Files in the calls that answered: the ones the AI actually reviewed. */
  reviewedPaths?: string[]
}

/** Why the lane skipped when no model is configured. */
export const NO_DEFAULT_MODEL = "no AI provider or model is configured; configure one, or pass --no-ai to turn the AI review off"

/** Timeout scaled to the prompt: 60 s plus 1 s per 2,000 characters, capped at 5 minutes. */
export function aiTimeoutMs(promptChars: number): number {
  return Math.min(AI_TIMEOUT_MAX_MS, AI_TIMEOUT_BASE_MS + Math.ceil(promptChars / 2_000) * 1_000)
}

/** A supporting file's text (packages.yml, dbt_project.yml, yml, macros) as sent
 *  to the AI provider: URL userinfo removed and credential-shaped values masked. */
export function maskForAi(text: string | undefined): string | undefined {
  return text === undefined ? undefined : redactSecrets(stripUrlUserinfo(text))
}

/** File names that can hold credentials, in any directory: connection
 *  profiles, env files, keys and netrc-style files. Matched case-insensitively. */
const CREDENTIAL_FILE =
  /(^|\/)(profiles\.ya?ml|\.env[^/]*|[^/]*\.pem|[^/]*\.key|id_rsa[^/]*|credentials[^/]*|secrets[^/]*|\.netrc|\.pgpass)$/i

/** Whether a file's name says it can hold credentials; its content never goes to the AI provider. */
export function mayHoldCredentials(path: string): boolean {
  return CREDENTIAL_FILE.test(path.replace(/\\/g, "/"))
}

/** Whether a file's content holds a private key or a service-account key. */
export function holdsCredentials(text: string | undefined): boolean {
  if (!text) return false
  return /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(text) || (/"type"\s*:\s*"service_account"/.test(text) && /"private_key"/.test(text))
}

/** Settle with `work`, or reject as soon as `signal` aborts. The work itself
 *  is not cancelled: a provider that ignores the abort signal cannot hang the caller. */
export function untilAborted<T>(work: Promise<T> | (() => Promise<T>), signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("aborted"))
  const p = typeof work === "function" ? work() : work
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("aborted"))
    signal.addEventListener("abort", onAbort, { once: true })
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort))
  })
}

/** Every balanced `[...]` in `text` that parses as a JSON array, in order;
 *  brackets inside JSON strings are skipped. `<think>` blocks and code fences are removed first. */
export function jsonArrays(text: string): unknown[][] {
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/```[a-z]*\n?/gi, "")
  const out: unknown[][] = []
  for (let start = cleaned.indexOf("["); start >= 0; start = cleaned.indexOf("[", start + 1)) {
    let depth = 0
    let inString = false
    for (let i = start; i < cleaned.length; i++) {
      const c = cleaned[i]
      if (inString) {
        if (c === "\\") i++
        else if (c === '"') inString = false
        continue
      }
      if (c === '"') inString = true
      else if (c === "[") depth++
      else if (c === "]" && --depth === 0) {
        try {
          const v = JSON.parse(cleaned.slice(start, i + 1))
          if (Array.isArray(v)) {
            out.push(v)
            // Arrays nested in this one are part of it.
            start = i
          }
        } catch {
          // not JSON: try the next "["
        }
        break
      }
    }
  }
  return out
}

/** Upper bound for the whole AI lane (finder and verifier), in milliseconds. */
export const AI_LANE_TIMEOUT_MS = 900_000

/** The lane deadline: `ALTIMATE_REVIEW_AI_LANE_TIMEOUT_MS`, else 15 minutes. */
export function aiLaneTimeoutMs(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.ALTIMATE_REVIEW_AI_LANE_TIMEOUT_MS)
  return env.ALTIMATE_REVIEW_AI_LANE_TIMEOUT_MS && Number.isFinite(n) && n > 0 ? n : AI_LANE_TIMEOUT_MS
}

/** Why work the lane deadline cut off was not reviewed (fixed text). */
export const LANE_DEADLINE_REASON = "the AI review ran out of time; the remaining files were not reviewed"

/** Test seams for `runAiReview`: timeouts and the verifier's dependencies. */
export interface AiReviewDeps {
  /** Overrides the lane deadline. */
  laneTimeoutMs?: number
  /** Overrides each finder call's timeout. */
  callTimeoutMs?: number
  verify?: VerifyDeps
}

/**
 * IP boundary: the reviewer's system prompt (its remit + "what NOT to flag"
 * guardrails + output contract) and the response parse/clamp logic live in the
 * compiled core (`altimate_core.review_ai_*`), not in this public file. This
 * module only does TRANSPORT — assemble the user message, run the LLM through
 * the harness, and hand the raw response back to core to parse and clamp.
 */

function truncate(s: string | undefined, n: number): string {
  if (!s) return ""
  return s.length > n ? s.slice(0, n) + "\n… (truncated)" : s
}

/** Context sections for the parents of the files in this call, within the context budget. */
function relatedContext(input: AiReviewInput): string[] {
  const paths = new Set(input.files.map((f) => f.path))
  const out: string[] = []
  let used = 0
  for (const c of input.context ?? []) {
    if (paths.has(c.path) || !c.forPaths.some((p) => paths.has(p))) continue
    // Anything but a model's SQL is masked like the changed supporting files.
    const content = c.kind === "model" ? c.content : maskForAi(c.content)!
    const section = `\n### ${c.path} (${c.kind} \`${c.name}\`, used by ${c.forPaths.filter((p) => paths.has(p)).join(", ")})\n\`\`\`${c.kind === "source" || c.path.endsWith(".yml") ? "yaml" : c.path.endsWith(".csv") ? "csv" : "sql"}\n${truncate(content, CONTEXT_FILE_CHARS)}\n\`\`\``
    if (used + section.length > CONTEXT_TOTAL_CHARS) break
    out.push(section)
    used += section.length
  }
  return out
}

/** Assemble the user message (mechanical formatting — not IP). */
export function buildUserMessage(input: AiReviewInput, maxFileChars = MAX_DIFF_CHARS): string {
  const parts: string[] = []
  if (input.prTitle) parts.push(`PR title: ${truncate(input.prTitle, 200)}`)
  if (input.prBody) parts.push(`PR description:\n${truncate(input.prBody, 1500)}`)

  if (input.grounding.length) {
    parts.push(
      "\n## GROUNDING — deterministic engine findings (DO NOT repeat these):",
      ...input.grounding.slice(0, 40).map((f) => `- [${f.severity}] ${f.category} · ${f.file}: ${f.title}`),
    )
  } else {
    parts.push("\n## GROUNDING — the engine produced no findings.")
  }

  parts.push("\n## CHANGED FILES (review for what the engine missed):")
  for (const f of input.files) parts.push(fileSection(f, maxFileChars))
  const context = relatedContext(input)
  if (context.length) {
    parts.push(
      "\n## RELATED FILES — unchanged dbt parents of the changed files (context only; comment on the changed files, not these):",
      ...context,
    )
  }
  parts.push("\nReturn ONLY the JSON array per the output contract.")
  return parts.join("\n")
}

/**
 * Run the LLM reviewer lane. Returns advisory findings (severity ≤ warning,
 * clamped by core) and a status saying whether the lane ran, was skipped, timed
 * out or failed. Never throws — a review must not crash because the AI layer is
 * unavailable — but never fails silently either: the status reaches the
 * envelope and the PR comment.
 */
export async function runAiReview(input: AiReviewInput, deps: AiReviewDeps = {}): Promise<AiReviewResult> {
  // One deadline for the whole lane: a provider that never answers cannot hold the review.
  const lane = new AbortController()
  const laneTimer = setTimeout(() => lane.abort(), deps.laneTimeoutMs ?? aiLaneTimeoutMs())
  try {
    return await runAiLane(input, deps, lane.signal)
  } finally {
    clearTimeout(laneTimer)
  }
}

async function runAiLane(input: AiReviewInput, deps: AiReviewDeps, laneSignal: AbortSignal): Promise<AiReviewResult> {
  const verifyDeps: VerifyDeps = { ...deps.verify, abort: laneSignal }
  const replay = aiReplayPath()
  if (replay) return runAiReplay(input, replay, verifyDeps)
  const startedAt = Date.now()
  const done = (findings: Finding[], status: Omit<AiLaneStatus, "durationMs">): AiReviewResult => ({
    findings,
    status: { ...status, durationMs: Date.now() - startedAt },
  })
  const budget = aiInputBudget()
  const files = selectAiFiles(input.files, budget.maxFiles)
  if (!files.length) return done([], { state: "skipped", reason: "no changed dbt files to review" })

  let modelLabel: string | undefined
  try {
    // Prompt comes from the compiled core, not this file.
    const promptRes = await Dispatcher.call("altimate_core.review_ai_prompt", {})
    const system = ((promptRes.data ?? {}) as Record<string, unknown>).prompt as string | undefined
    if (!system) return done([], { state: "error", reason: "the core reviewer prompt is unavailable" })

    let model: Awaited<ReturnType<typeof Provider.getModel>>
    let chosen: ReturnType<typeof Provider.parseModel>
    try {
      chosen = input.model ? Provider.parseModel(input.model) : await Provider.defaultModel()
    } catch (err) {
      // Nothing configured is a skip, and saying how to fix it is more use than
      // a log line. Any other failure to pick the model is an error.
      if (!input.model && err instanceof Error && /^no (providers|models) found$/.test(err.message))
        return done([], { state: "skipped", reason: NO_DEFAULT_MODEL })
      return done([], { state: "error", reason: reportFailure("ai_error", { check: "model" }, err).message, model: input.model })
    }
    try {
      model = await Provider.getModel(chosen.providerID, chosen.modelID)
    } catch (err) {
      // A model that is configured (explicitly or as the default) but cannot be
      // resolved is an error, not the same as `--no-ai`.
      return done([], {
        state: "error",
        reason: reportFailure("ai_error", { check: "model" }, err).message,
        model: input.model ?? `${chosen.providerID}/${chosen.modelID}`,
      })
    }
    modelLabel = `${model.providerID}/${model.id}`

    // One call per batch; a PR that fits the budget is a single call, as before.
    const batches = batchAiFiles(files, budget)
    const results: BatchResult[] = []
    for (let i = 0; i < batches.length; i += BATCH_CONCURRENCY) {
      const slice = batches.slice(i, i + BATCH_CONCURRENCY)
      // Past the lane deadline no new call starts; those files stay not reviewed.
      if (laneSignal.aborted) {
        results.push(...slice.map((): BatchResult => ({ findings: [], state: "timeout", reason: LANE_DEADLINE_REASON })))
        continue
      }
      results.push(
        ...(await Promise.all(slice.map((b) => reviewBatch(input, b, budget, system, model, laneSignal, deps.callTimeoutMs)))),
      )
    }
    let findings = results.flatMap((r) => r.findings)
    const failed = results.filter((r) => r.state !== "ok")
    log.info("ai review complete", { findings: findings.length, batches: batches.length, failed: failed.length })
    // The lane is ok when any call answered; a partial failure is reported, not hidden.
    const spent = laneUsage(results)
    if (failed.length === results.length)
      return done([], { state: failed[0].state, reason: failed[0].reason, model: modelLabel, ...spent })
    const reason = failed.length ? `${failed.length} of ${results.length} calls failed: ${failed[0].reason}` : undefined
    const reviewedPaths = batches.flatMap((b, i) => (results[i].state === "ok" ? b.map((f) => f.path) : []))
    // Opt-in: try to refute each finding with dbt evidence. Never throws.
    let verifier: VerifierStatus | undefined
    if (input.evidence && aiVerifyEnabled()) {
      const v = await runAiVerify(
        { findings, grounding: input.shownGrounding ?? input.grounding, evidence: input.evidence, model },
        verifyDeps,
      )
      findings = v.findings
      verifier = v.status
    }
    return {
      ...done(findings, { state: "ok", model: modelLabel, ...(reason ? { reason } : {}), ...spent, ...(verifier ? { verifier } : {}) }),
      reviewedPaths,
    }
  } catch (err) {
    return done([], { state: "error", reason: reportFailure("ai_error", { check: "request" }, err).message, model: modelLabel })
  }
}

interface BatchResult {
  findings: Finding[]
  state: AiLaneState
  reason?: string
  usage?: BatchUsage
}

export interface BatchUsage {
  tokens: AiTokens
  cost: number
}

export function addUsage(a: BatchUsage, b: BatchUsage): BatchUsage {
  return {
    tokens: {
      input: a.tokens.input + b.tokens.input,
      inputTotal: a.tokens.inputTotal + b.tokens.inputTotal,
      output: a.tokens.output + b.tokens.output,
      reasoning: a.tokens.reasoning + b.tokens.reasoning,
      cacheRead: a.tokens.cacheRead + b.tokens.cacheRead,
    },
    cost: a.cost + b.cost,
  }
}

/** Lane-status accounting fields for a set of batch results: calls made, and
 *  tokens and cost summed over the calls that reported usage. */
export function laneUsage(results: Array<{ usage?: BatchUsage }>): Pick<AiLaneStatus, "tokens" | "cost" | "calls"> {
  const reported = results.flatMap((r) => (r.usage ? [r.usage] : []))
  if (!reported.length) return { calls: results.length }
  const total = reported.reduce(addUsage)
  return { tokens: total.tokens, cost: total.cost, calls: results.length }
}

/**
 * Tokens and cost of one drained stream, with the session's accounting rules.
 * Returns undefined when the provider reported nothing usable: accounting
 * never fails the lane.
 */
export async function streamUsage(
  stream: { totalUsage: PromiseLike<unknown>; providerMetadata: PromiseLike<unknown> },
  model: Pick<Provider.Model, "cost" | "api">,
): Promise<BatchUsage | undefined> {
  try {
    const usage = await stream.totalUsage
    const metadata = await stream.providerMetadata
    if (!usage) return undefined
    // Loaded lazily, as in learn/usage.ts, to keep the session module out of
    // this module's import graph.
    const { Session } = await import("@/session")
    const u = Session.getUsage({ model: model as Provider.Model, usage: usage as any, metadata: (metadata ?? undefined) as any })
    return {
      tokens: {
        input: u.tokens.input,
        inputTotal: u.tokens.inputTotal,
        output: u.tokens.output,
        reasoning: u.tokens.reasoning,
        cacheRead: u.tokens.cache.read,
      },
      cost: u.cost,
    }
  } catch (err) {
    // The provider's error can quote its request and response: masked, job log only.
    log.warn("ai review usage unavailable", { error: logDetail(err) })
    return undefined
  }
}

/** One model call over a group of files: send, wait (bounded), parse and clamp in core. */
async function reviewBatch(
  input: AiReviewInput,
  files: AiReviewFile[],
  budget: AiInputBudget,
  system: string,
  model: Awaited<ReturnType<typeof Provider.getModel>>,
  laneSignal?: AbortSignal,
  callTimeoutMs?: number,
): Promise<BatchResult> {
  const message = buildUserMessage({ ...input, files }, budget.maxFileChars)
  const controller = new AbortController()
  const timeoutMs = callTimeoutMs ?? aiTimeoutMs(message.length)
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  const onLaneAbort = () => controller.abort()
  laneSignal?.addEventListener("abort", onLaneAbort, { once: true })
  if (laneSignal?.aborted) controller.abort()
  const timedOut = (): BatchResult =>
    laneSignal?.aborted
      ? { findings: [], state: "timeout", reason: LANE_DEADLINE_REASON }
      : { findings: [], state: "timeout", reason: `no answer within ${Math.round(timeoutMs / 1000)} s` }
  let usage: BatchUsage | undefined
  try {
    const agent: Agent.Info = {
      name: "dbt-ai-reviewer",
      mode: "primary",
      hidden: true,
      options: {},
      permission: [],
      prompt: system,
      temperature: 0,
    }
    const user: MessageV2.User = {
      id: MessageID.ascending(),
      sessionID: SessionID.descending(),
      role: "user",
      time: { created: Date.now() },
      agent: agent.name,
      model: { providerID: model.providerID, modelID: model.id },
    }
    // Every wait races the abort signal: a provider that ignores it cannot hang the lane.
    const stream = await untilAborted(
      () =>
        LLM.stream({
          agent,
          user,
          system: [system],
          small: false,
          tools: {},
          model,
          abort: controller.signal,
          sessionID: user.sessionID,
          retries: 1,
          messages: [{ role: "user", content: message }],
        }),
      controller.signal,
    )
    const text = await untilAborted(readStreamText(stream), controller.signal)
    if (controller.signal.aborted) return timedOut()
    usage = await untilAborted(streamUsage(stream, model), controller.signal).catch(() => undefined)
    if (!text) return { findings: [], state: "error", reason: "the model returned no text", usage }

    // Parse + clamp in core (the prompt-injection-resistant, advisory-only
    // contract). Returns already-validated, severity-clamped, file-checked items.
    const parseRes = await Dispatcher.call("altimate_core.review_ai_parse", {
      text,
      valid_files: files.map((f) => f.path),
    })
    // The core parser reports failure in-band (`success: false`) rather than
    // throwing; that is an error, never an "ok" run with no findings.
    const parsedRaw = ((parseRes.data ?? {}) as Record<string, unknown>).findings
    if (parseRes.success === false || !Array.isArray(parsedRaw))
      return {
        findings: [],
        state: "error",
        reason: reportFailure("ai_error", { check: "answer" }, parseRes.error ?? "no findings list").message,
        usage,
      }
    const parsed = parsedRaw as any[]
    // A prose, refusal or truncated answer holds no JSON array: an error for
    // this call (its files stay not reviewed), never "ok, no findings".
    if (!parsed.length && !jsonArrays(text).length)
      return {
        findings: [],
        state: "error",
        reason: reportFailure("ai_error", { check: "answer" }, "the answer holds no JSON array").message,
        usage,
      }
    const byFile = new Map(files.map((f) => [f.path, f]))

    const out: Finding[] = []
    for (const item of parsed) {
      // Per-item guard: a single malformed finding (e.g. an out-of-enum severity that
      // makes makeFinding's schema throw) must NOT discard the whole batch.
      try {
        const file = byFile.get(String(item?.file ?? ""))
        if (!file || !item?.title || !item?.body) continue
        // Defense-in-depth clamp in the transport layer too: the advisory lane is
        // never allowed to emit `critical` (or any non-enum value), independent of
        // what core returns. Only `warning` survives as `warning`; everything else
        // degrades to `suggestion`.
        const severity: Severity = item.severity === "warning" ? "warning" : "suggestion"
        out.push(
          makeFinding({
            severity,
            category: item.category as ReviewCategory,
            title: `${file.model}: ${item.title}`,
            body: String(item.body),
            file: file.path,
            model: file.model,
            startLine: typeof item.line === "number" ? item.line : undefined,
            endLine: typeof item.line === "number" ? item.line : undefined,
            confidence: item.confidence === "high" ? "high" : item.confidence === "low" ? "low" : "medium",
            evidence: { tool: "ai-review", result: { confidence: item.confidence } },
            ruleKey: `ai:${item.category}:${String(item.title).slice(0, 60)}`,
            rule: ruleId("ai-review", String(item.category)),
          }),
        )
      } catch (err) {
        log.warn("skipping malformed ai finding", { error: logDetail(err) })
      }
    }
    return { findings: out, state: "ok", usage }
  } catch (err) {
    if (controller.signal.aborted) return timedOut()
    return { findings: [], state: "error", reason: reportFailure("ai_error", { check: "request" }, err).message, usage }
  } finally {
    clearTimeout(timeout)
    laneSignal?.removeEventListener("abort", onLaneAbort)
  }
}
