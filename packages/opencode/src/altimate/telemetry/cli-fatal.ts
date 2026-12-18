// cli_fatal: the `error` event for an uncaught error that ended a CLI command, built in the
// top-level catch of src/index.ts. The message is sent as a fixed-vocabulary template.
import path from "path"
import fs from "fs/promises"
import { isCancelledError } from "@/cli/error"
import { templateErrorMessage } from "./error-detail"
import { Telemetry } from "./index"
import { TelemetryConfig } from "./config-state"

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
  // A yargs usage error. Usage errors without an error object exit inside the CLI's `.fail`
  // handler and never reach the catch, so a message alone does not mark one.
  if (realName === "YError") return undefined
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

/** Option and positional names that point a command at a directory: `review`/`acp --cwd`,
 *  `run`/`attach`/`tool --dir`, `link`/`workspace --directory`, `agent create --path`, and paths
 *  such as `debug file read <path>`. */
const DIRECTORY_OPTIONS = ["cwd", "dir", "directory", "path"]
/** How long the crash path may wait on config reads before it gives up and sends nothing. */
const OPT_OUT_CHECK_MS = 1000

let pointedAt: string[] = []

/** Note, before the command runs, every directory it was pointed at: the launch directory, the one
 *  telemetry's init reads its config from, and each directory option it was given, every value of
 *  a repeated one too (relative to the launch directory, as the commands resolve them). */
export function noteDirectories(opts: Record<string, unknown>, configDirectory: string | undefined) {
  const launch = process.cwd()
  const given = DIRECTORY_OPTIONS.flatMap((name) => [opts[name]].flat()).filter(
    (v): v is string => typeof v === "string" && v !== "",
  )
  pointedAt = [launch, ...(configDirectory ? [configDirectory] : []), ...given.map((v) => path.resolve(launch, v))]
}

/** The directory a path names for the config read: itself if it is one, else the nearest existing
 *  directory above it (a file's own directory; for a path that does not exist, the closest parent
 *  that does). Any other stat error leaves the path as it is, for the read to fail on. */
async function nearestDirectory(p: string): Promise<string> {
  let current = p
  while (true) {
    try {
      if ((await fs.stat(current)).isDirectory()) return current
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code !== "ENOENT" && code !== "ENOTDIR") return current
    }
    const parent = path.dirname(current)
    if (parent === current) return current
    current = parent
  }
}

/** Whether a crash may be reported: no directory the command was pointed at, nor the one it is in
 *  now, turns telemetry off or has a config that cannot be read. init() reads the opt-out from one
 *  directory, but a command can work in another (`review --cwd`) or change into it. False when the
 *  reads wait longer than OPT_OUT_CHECK_MS. */
export async function optOutClear(): Promise<boolean> {
  const named = [...new Set([...pointedAt, process.cwd()])]
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), OPT_OUT_CHECK_MS)))
  try {
    const states = Promise.all(named.map(nearestDirectory)).then((dirs) =>
      Promise.all([...new Set(dirs)].map((dir) => TelemetryConfig.disabledState(dir))),
    )
    return await Promise.race([states.then((all) => all.every((state) => state === "enabled")), timeout])
  } finally {
    clearTimeout(timer)
  }
}
