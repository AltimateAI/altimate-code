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

/** The error's class name (identifier-shaped, else a generic one) and HTTP status, if it has one. */
export function errorShape(err: unknown): { errorType: string; status?: number } {
  const o = (err && typeof err === "object" ? err : {}) as {
    name?: unknown
    type?: unknown
    statusCode?: unknown
    lastError?: { statusCode?: unknown }
    data?: { statusCode?: unknown }
  }
  const code = o.statusCode ?? o.lastError?.statusCode ?? o.data?.statusCode
  const safe = (v: unknown) => (typeof v === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(v) ? v : undefined)
  const errorType = safe(o.name) ?? safe(o.type) ?? (err instanceof Error ? "Error" : typeof err)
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
    errorType: input.errorType,
    errorClass: input.errorClass,
    status: input.status,
    attempt: input.attempt,
  })
}
// altimate_change end
