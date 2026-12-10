import { errorReason, type FailureCategory } from "./verdict"

/*
 * The one way a failure reaches public output.
 *
 * The PR comment, the signed envelope and telemetry never carry text from an
 * error: an engine, git, file system or model message can quote a connection
 * string, a row value or a token, and no masking pattern catches every shape.
 * They carry a category from this closed set, structured facts that are not
 * free text, and a fixed sentence written here. One exception, as on main:
 * `tierReasons` can carry the message of the validation error thrown for a bad
 * `riskTierPathTokens` value in the base branch's config, and it reaches the
 * comment and the envelope. That message is config text, not driver or
 * provider output. The error
 * itself goes to the job log (stderr) through `logDetail`, on a line that
 * starts with the same category, check and file, so a reader can find it. The
 * categories are `FailureCategory` in `verdict.ts`.
 */

/** Facts a failure may carry: names from this code base, a path, known constants. */
export interface FailureFacts {
  /** The engine check, lane or stage, by its name in this code base. */
  check?: string
  /** The file, repository relative. */
  path?: string
  side?: "head" | "base"
  /** A known error code (`ENOENT`, `EACCES`), a process exit code, or an HTTP status. */
  code?: string
  /** A time bound that ran out, in seconds. */
  seconds?: number
  /** The class of a data-diff failure. */
  errorClass?: "connection" | "query" | "timeout" | "unknown"
}

export interface PublicFailure extends FailureFacts {
  category: FailureCategory
  /** Fixed text for the category and facts; never error text. */
  message: string
}

const SEE_LOG = "See the job log for details."

function sentence(category: FailureCategory, f: FailureFacts): string {
  const code = f.code ? ` (${f.code})` : ""
  switch (category) {
    case "engine_error":
      return `The engine call ${f.check ?? "for a check"} failed${f.errorClass ? ` (${f.errorClass} error)` : ""}. ${SEE_LOG}`
    case "internal_error":
      return `The review hit an internal error${f.check ? ` in ${f.check}` : ""}${code}. ${SEE_LOG}`
    case "file_unreadable":
      return `The ${f.side ? `${f.side} ` : ""}version of this file could not be read${code}. ${SEE_LOG}`
    // The fetch sentences sit inside a longer error, so they end without a period.
    case "git_fetch_failed":
      return `git fetch failed${f.code ? ` with exit code ${f.code}` : ""}; see the job log for details`
    case "git_fetch_timeout":
      return `git fetch timed out${f.seconds !== undefined ? ` after ${f.seconds} s` : ""}`
    case "ai_error":
      return `${AI_STAGE[f.check ?? ""] ?? "the AI review failed"}. ${SEE_LOG}`
    case "post_failed":
      return `Posting to GitHub failed${f.check ? ` in ${f.check}` : ""}${f.code ? ` (HTTP ${f.code})` : ""}. ${SEE_LOG}`
  }
}

/** The public sentence `reportFailure("ai_error", { check })` returns, without logging anything. */
export function aiFailureMessage(check: string): string {
  return sentence("ai_error", { check })
}

/** What failed in the AI lane, by stage. */
const AI_STAGE: Record<string, string> = {
  model: "no usable model",
  answer: "the model's answer could not be parsed",
  request: "the model request failed",
  verifier: "the AI verifier's model call failed",
  verifier_answer: "the AI verifier's answer could not be parsed",
  verifier_tool: "an AI verifier tool failed",
  rule_verifier: "the rule verifier's model call failed; rule findings are shown unverified",
  rule_verifier_answer: "the rule verifier's answer could not be parsed; rule findings are shown unverified",
  rule_verifier_tool: "a rule verifier tool failed",
  rules_off_file: "the not-posted rule list file could not be used; every rule finding is posted",
  replay: "the stored AI review could not be replayed",
  input: "the AI review's input could not be built",
  context_card: "a context card for the AI review could not be built",
  conventions: "the team conventions could not be loaded; the AI review runs without them",
  system_prompt: "the system-prompt file named by ALTIMATE_REVIEW_AI_SYSTEM_PROMPT_FILE could not be used",
}

/** The fixed public text of an AI-lane failure at `check` (what `reportFailure` returns for
 *  `ai_error`), without logging: lets a renderer recognise a stored reason. */
export function aiFailureMessage(check: string): string {
  return sentence("ai_error", { check })
}

/** A Node-style error code, when the error carries a known constant. */
function knownCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null | undefined)?.code
  return typeof code === "string" && /^E[A-Z0-9_]{2,20}$/.test(code) ? code : undefined
}

const REDACTED = "[REDACTED]"
const WITHHELD = " (rest withheld after a masked value)"

/** Text for the job log or a terminal with CI workflow commands made inert: the runner reads a
 *  line whose trimmed start is `::` (`::error …::`, `::add-mask::`) and `##[` anywhere as a
 *  command. A line ends at LF or CR, and the trim takes any Unicode white space (form feed,
 *  vertical tab, no-break space, BOM). A zero-width space after the first `:` / the `##` breaks
 *  both; the text reads the same. */
export function workflowInert(text: string): string {
  return text.replace(/(^|[\r\n])([^\S\r\n]*):(?=:)/g, "$1$2:\u200b").replace(/##\[/g, "##\u200b[")
}

/**
 * An error as text for the job log, which is public in a public repository's
 * CI. It is masked by `errorReason`, and nothing after the first masked value
 * is printed: the masker can misjudge where a value ends (a bare value
 * followed by a quoted one with spaces), and the rest of the message is not
 * needed to find the failure.
 */
export function logDetail(err: unknown): string {
  const masked = errorReason(err, 2000)
  const at = masked.indexOf(REDACTED)
  return at === -1 ? masked : masked.slice(0, at + REDACTED.length) + WITHHELD
}

/**
 * Record a failure: write the masked detail to the job log and return what
 * public output may show. `err` is the error, or undefined when there is no
 * detail beyond the facts.
 */
export function reportFailure(category: FailureCategory, facts: FailureFacts, err?: unknown): PublicFailure {
  const code = facts.code ?? knownCode(err)
  const all: FailureFacts = { ...facts, ...(code ? { code } : {}) }
  const where = [
    all.check && `check=${all.check}`,
    all.path && `file=${all.path}`,
    all.side && `side=${all.side}`,
    all.code && `code=${all.code}`,
  ]
    .filter(Boolean)
    .join(" ")
    // A path can hold a newline, which would start a forged line in the job log.
    .replace(/[\u0000-\u001f\u007f]/g, "?")
  // A data-diff driver message can quote warehouse row values, which masking
  // does not recognise: only its class is logged.
  const detail = all.errorClass
    ? `${all.errorClass} error; the driver message is not logged because it can quote warehouse row values`
    : err === undefined
      ? "no further detail"
      : logDetail(err)
  process.stderr.write(workflowInert(`altimate review: ${category}${where ? ` ${where}` : ""}: ${detail}`) + "\n")
  return { category, ...all, message: sentence(category, all) }
}

/** True when some failure is an exception in the review's own code. Decided by
 *  category, never by which list an entry is in: an engine failure or an
 *  unreadable file exits as before, whatever collected it. */
export function hasInternalFailure(entries: ReadonlyArray<{ category?: FailureCategory }>): boolean {
  return entries.some((e) => e.category === "internal_error")
}
