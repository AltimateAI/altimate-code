// cli_fatal: the `error` event for an uncaught error that ended a CLI command, built in the
// top-level catch of src/index.ts. The message is sent as a fixed-vocabulary template.
import { isCancelledError } from "@/cli/error"
import { templateErrorMessage } from "./error-detail"
import { Telemetry } from "./index"

/** yargs usage failures: the YError name, and the message prefixes the CLI's `.fail` handler knows. */
const YARGS_USAGE_PREFIXES = ["Unknown argument", "Not enough non-option arguments", "Invalid values:"]
/** Exit codes that are not a failure: 130 is a user cancel (Ctrl-C, declined prompt). */
const NON_FAILURE_EXIT_CODES = new Set([0, 130])
/** A name that is safe to send as is. Anything else (an email, a path, free text) is not sent. */
const ERROR_NAME_PATTERN = /^[A-Za-z_$][\w$.:-]{0,99}$/

/** The error's class as code defines it. Only an Error instance is read, and its class comes from
 *  the prototype: a thrown plain object (a parsed response body, say) carries data, not a class. */
function thrownName(error: unknown): string {
  if (typeof error !== "object" || error === null) return `thrown_${error === null ? "null" : typeof error}`
  if (!(error instanceof Error)) return "object"
  const { _tag, name } = error as { _tag?: unknown; name?: unknown }
  const ctor = Object.getPrototypeOf(error)?.constructor?.name
  const candidates = [_tag, name === "Error" ? undefined : name, ctor === "Error" ? undefined : ctor]
  return candidates.find((c): c is string => typeof c === "string" && ERROR_NAME_PATTERN.test(c)) ?? "Error"
}

function thrownMessage(error: unknown): string {
  if (typeof error === "string") return error
  if (typeof error === "object" && error !== null) {
    const message = (error as { message?: unknown }).message
    return typeof message === "string" ? message : ""
  }
  return error === undefined ? "" : String(error)
}

/** Build the `error` event for an uncaught error that ended a CLI command, or undefined when the
 *  error is not a crash: a yargs usage error, a cancel as the CLI formatter defines it, or an exit
 *  code that is not a failure. `exitCode` is the code the process will exit with, read after
 *  FormatError has applied a CliError's own code. */
export function cliFatalEvent(
  error: unknown,
  exitCode: number | string | null | undefined,
): Extract<Telemetry.Event, { type: "error" }> | undefined {
  const raw = thrownMessage(error)
  const realName = typeof error === "object" && error !== null ? (error as { name?: unknown }).name : undefined
  if (realName === "YError" || YARGS_USAGE_PREFIXES.some((prefix) => raw.startsWith(prefix))) return undefined
  if (isCancelledError(error)) return undefined
  if (NON_FAILURE_EXIT_CODES.has(Number(exitCode ?? 1))) return undefined
  // The first line in the fixed error vocabulary: known words kept, every other run becomes `<x>`.
  const template = templateErrorMessage(raw)
  return {
    type: "error",
    timestamp: Date.now(),
    session_id: Telemetry.getContext().sessionId,
    error_name: thrownName(error),
    error_message: template,
    context: "cli_fatal",
    error_class: raw ? Telemetry.classifyError(raw) : "unknown",
    // Hash of the template, so errors group by message shape.
    error_hash: Telemetry.hashError(template),
    command: Telemetry.getCommand(),
  }
}
