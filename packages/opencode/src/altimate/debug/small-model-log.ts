// altimate_change start — small-model failures in opencode.log, for `altimate debug bundle`
/**
 * The session and LLM code logs through `Log.create`, which reaches stderr only with print-logs on,
 * so a failed title or prompt enhancement never reached the file a bundle reads. This writes one
 * line per failure through `fileLog`. Shape only: which call, which model, the error's class and
 * HTTP status. No message text, which can carry the provider's echo of the request.
 */
import { fileLog } from "@/altimate/util/file-log"
import { SMALL_MODEL_FAILED } from "./report"

export const SMALL_MODEL_SERVICE = "small-model"

export type SmallModelPurpose = "title" | "enhance_prompt"

/**
 * The names an error class can have here: SDK and JS error classes (`AI_APICallError`, `TypeError`,
 * `ProviderAuthError`), provider error types (`overloaded_error`), and this module's own labels. A provider can put
 * any text in `name` or `type`, so anything else is written as `unrecognized`.
 */
const ERROR_TYPE = /^(?:[A-Za-z][A-Za-z0-9_]{0,60}(?:Error|Exception|_error)|Error|error|timeout|empty response|object|string|undefined)$/

export function safeErrorType(value: unknown): string | undefined {
  return typeof value === "string" && ERROR_TYPE.test(value) ? value : undefined
}

/** The error's class name (a recognised one, else a generic label) and HTTP status, if it has one. */
export function errorShape(err: unknown): { errorType: string; status?: number } {
  const o = (err && typeof err === "object" ? err : {}) as {
    name?: unknown
    type?: unknown
    statusCode?: unknown
    lastError?: { statusCode?: unknown }
    data?: { statusCode?: unknown }
  }
  const code = o.statusCode ?? o.lastError?.statusCode ?? o.data?.statusCode
  const errorType =
    safeErrorType(o.name) ??
    safeErrorType(o.type) ??
    (err instanceof Error || (err && typeof err === "object") ? "unrecognized" : typeof err)
  return { errorType, ...(typeof code === "number" ? { status: code } : {}) }
}

/** The kind of a failure from its HTTP status when it has one; otherwise the message classifier's answer. */
export function errorKind(status: number | undefined, classified: string): string {
  if (status === 401 || status === 403) return "auth"
  if (status === 404) return "not_found"
  if (status === 429) return "rate_limit"
  if (status !== undefined && status >= 500) return "provider_error"
  return classified
}

export function logSmallModelFailure(input: {
  purpose: SmallModelPurpose
  providerID?: string
  modelID?: string
  errorType: string
  /** From `errorKind`: auth, rate_limit, ... */
  errorClass?: string
  status?: number
  attempt?: number
}): void {
  fileLog("WARN", SMALL_MODEL_SERVICE, SMALL_MODEL_FAILED, {
    purpose: input.purpose,
    providerID: input.providerID,
    modelID: input.modelID,
    errorType: safeErrorType(input.errorType) ?? "unrecognized",
    errorClass: input.errorClass,
    status: input.status,
    attempt: input.attempt,
  })
}
// altimate_change end
