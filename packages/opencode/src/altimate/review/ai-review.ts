// altimate_change - LLM reviewer lane (transport only; prompt + parse live in core)
import { Provider } from "@/provider/provider"
import { LLM } from "@/session/llm"
import { Agent } from "@/agent/agent"
import { MessageV2 } from "@/session/message-v2"
import { MessageID, SessionID } from "@/session/schema"
import { Log } from "@/altimate/util/log"
import { logDetail, reportFailure } from "./failure"
import { Dispatcher } from "../native"
import { type Finding, type ReviewCategory, type Severity, makeFinding } from "./finding"
import { readStreamText } from "../llm/stream-text"
import { stripUrlUserinfo } from "./format"
import { redactSecrets } from "@/installation"

const log = Log.create({ service: "ai-review" })

const AI_TIMEOUT_BASE_MS = 60_000
const AI_TIMEOUT_MAX_MS = 300_000
const MAX_DIFF_CHARS = 6_000 // per file, keep the prompt bounded
const MAX_FILES = 20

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

/** Files the lane sends, in priority order, capped at MAX_FILES. */
export function selectAiFiles(files: AiReviewFile[]): AiReviewFile[] {
  return files
    .filter((f) => f.status !== "deleted" && (f.diff || f.sql))
    .map((f, i) => ({ f, i }))
    .sort((a, b) => kindRank(a.f.kind) - kindRank(b.f.kind) || a.i - b.i)
    .map(({ f }) => f)
    .slice(0, MAX_FILES)
}

export interface AiReviewInput {
  files: AiReviewFile[]
  /** Deterministic engine findings — grounding the AI must NOT duplicate. */
  grounding: Finding[]
  prTitle?: string
  prBody?: string
  /** Explicit `provider/model`; omit to use the configured default model. */
  model?: string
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
}
export interface AiReviewResult {
  findings: Finding[]
  status: AiLaneStatus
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

/** Assemble the user message (mechanical formatting — not IP). */
export function buildUserMessage(input: AiReviewInput): string {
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
  for (const f of input.files.slice(0, MAX_FILES)) {
    const label = f.kind && KIND_LABEL[f.kind]
    const isModel = !f.kind || f.kind === "model_sql" || f.kind === "python_model"
    // Supporting files are masked here too, whoever built the input (the orchestrator already does).
    const text = (t: string) => (isModel ? t : maskForAi(t)!)
    parts.push(`\n### ${f.path} (${f.status}${label ? `, ${label}` : ""})`)
    if (f.diff) parts.push("Diff:\n```diff\n" + truncate(text(f.diff), MAX_DIFF_CHARS) + "\n```")
    if (f.sql) {
      parts.push(`${isModel ? "Current SQL" : "Current file"}:\n\`\`\`${FENCE[f.kind ?? ""] ?? "sql"}\n` + truncate(text(f.sql), MAX_DIFF_CHARS) + "\n```")
    }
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
export async function runAiReview(input: AiReviewInput): Promise<AiReviewResult> {
  const startedAt = Date.now()
  const done = (findings: Finding[], status: Omit<AiLaneStatus, "durationMs">): AiReviewResult => ({
    findings,
    status: { ...status, durationMs: Date.now() - startedAt },
  })
  const files = selectAiFiles(input.files)
  if (!files.length) return done([], { state: "skipped", reason: "no changed dbt files to review" })

  const controller = new AbortController()
  let timeoutMs = AI_TIMEOUT_BASE_MS
  let timeout: ReturnType<typeof setTimeout> | undefined
  let modelLabel: string | undefined
  try {
    const message = buildUserMessage({ ...input, files })
    timeoutMs = aiTimeoutMs(message.length)
    timeout = setTimeout(() => controller.abort(), timeoutMs)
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

    const stream = await LLM.stream({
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
    })
    const text = await readStreamText(stream)
    if (controller.signal.aborted)
      return done([], { state: "timeout", reason: `no answer within ${Math.round(timeoutMs / 1000)} s`, model: modelLabel })
    if (!text) return done([], { state: "error", reason: "the model returned no text", model: modelLabel })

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
      return done([], {
        state: "error",
        reason: reportFailure("ai_error", { check: "answer" }, parseRes.error ?? "no findings list").message,
        model: modelLabel,
      })
    const parsed = parsedRaw as any[]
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
          }),
        )
      } catch (err) {
        log.warn("skipping malformed ai finding", { error: logDetail(err) })
      }
    }
    log.info("ai review complete", { findings: out.length })
    return done(out, { state: "ok", model: modelLabel })
  } catch (err) {
    log.error("ai review failed", { error: logDetail(err) })
    if (controller.signal.aborted)
      return done([], { state: "timeout", reason: `no answer within ${Math.round(timeoutMs / 1000)} s`, model: modelLabel })
    return done([], { state: "error", reason: reportFailure("ai_error", { check: "request" }, err).message, model: modelLabel })
  } finally {
    clearTimeout(timeout)
  }
}
