import { NodeFileSystem } from "@effect/platform-node"
import { fileLogger } from "@opencode-ai/core/observability/logging"
import { NamedError } from "@opencode-ai/core/util/error"
import { Cause, Effect, Layer, Logger } from "effect"
import { maskErrorText } from "@/altimate/review/verdict"

// What the server's error handlers send back. For an error they don't recognise, a fixed message and a ref: never
// the error's own text, stack or file paths. The full error is recorded under the same ref (recordUnknownError).

/** HTTP status for an error the handlers know by name: a remote the server depends on failed (502). */
export function upstreamStatus(name: string): 502 | undefined {
  return name === "ConfigRemoteUnavailableError" ? 502 : undefined
}

// An indented `at …` line: how V8, JSC and Bun print every stack frame, with or without a source location
// (`at new Promise (<anonymous>)`, `at async Promise.all (index 0)`).
const FRAME = /^\s+at\s/

export const UNEXPECTED = "Unexpected server error. Check server logs for details."

/** A reference for one failure: the handler logs the error under it, and an unknown error's response carries it. */
export function errorRef(): string {
  return `err_${crypto.randomUUID().slice(0, 8)}`
}

/** A NamedError keeps its text in `data.message`; its own `message` is only its name. */
function namedErrorMessage(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null || !("data" in err)) return undefined
  const data = (err as { data?: unknown }).data
  if (typeof data !== "object" || data === null) return undefined
  const message = (data as { message?: unknown }).message
  return typeof message === "string" ? message : undefined
}

// What `clientMessage` returns at most: room for a provider's or a config loader's own explanation, which is a sentence
// or a short list of issues. Longer text is a response body or a log dumped into the message, which is where a
// credential or a path is likely to be.
const CLIENT_MAX_LINES = 10
const CLIENT_MAX_CHARS = 1_000
// The text masked before the cut: masking stays cheap on a huge message. The cut falls at a line break, since a quoted
// value can hold white space and must be seen whole; a first line longer than this is not shown at all. Far more than
// the output can hold, even after masking shortens it.
const CLIENT_SCAN_CHARS = 16_000
const CUT = "…"

// An absolute file path: POSIX (`/srv/x`, `~/x`, `~user/x`), Windows (`C:\x`, `C:/x`, never a one-letter URL scheme's
// `a://`), UNC (`\\host\share`) or a `file:` URL, in any script. A quoted one is masked to its matching quote, so a path
// with spaces or another quote in it leaves no tail. A bare one starts after white space or punctuation, never after a
// letter, digit or `/`, and after `:` only as one `/` (`ENOENT:/etc/x`; a URL's `://` is not one): `and/or`,
// `anthropic/claude-x` and a URL's own path stay. A segment may start with `@` (`/@scope/x`). A credential already
// masked inside a path is part of it.
const HOME = String.raw`(?:~(?:[a-z_][\w.\-]{0,31})?)?\/`
const PATH_START = String.raw`(?:file:\/\/|${HOME}|[a-z]:(?:\\|\/(?!\/))|\\\\)`
const QUOTED_PATH = new RegExp(String.raw`(["'\x60])${PATH_START}(?:(?!\1)[^\n])*\1`, "giu")
const SEGMENT_START = String.raw`(?=[\p{L}\p{N}_.~@\-]|\[REDACTED\])`
const BARE_PATH = new RegExp(
  String.raw`(?:(?<![\p{L}\p{N}_.~:\/\\\-])` +
    String.raw`(?:file:\/\/|~[a-z_][\w.\-]{0,31}\/|${HOME}${SEGMENT_START}|[a-z]:(?:\\|\/(?!\/))|\\\\(?=[^\s"'\x60]))` +
    String.raw`|(?<=:)\/${SEGMENT_START})` +
    String.raw`(?:\[REDACTED\]|[^\s"'\x60,;)\]])*`,
  "giu",
)
const PATH = "[path]"

function maskPaths(text: string): string {
  return text.replace(QUOTED_PATH, (_, q: string) => `${q}${PATH}${q}`).replace(BARE_PATH, PATH)
}

const REDACTED = "[REDACTED]"
const WITHHELD = " (rest withheld after a masked value)"

// Credential shapes the shared masker leaves alone (its "Known limits" in review/verdict.ts), masked here only so
// `errorReason` stays as it is, and after it, so none of them can break a shape it masks (a PEM key, a URL's userinfo,
// a JWT). A value whose end is unclear (a `@` in a password) is covered by `withholdAfterMasked`.
const CLIENT_SHAPES: [RegExp, string][] = [
  // `Cookie` and `Set-Cookie` headers and a quoted `"Authorization"` key: the rest of the line.
  [/\b((?:set-)?cookie|(?:proxy-)?authorization)(["']?\s{0,16}[:=]\s{0,16}["']?)\S.*$/gim, `$1$2${REDACTED}`],
  // An upper-case variable with a suffix after its credential word (`SNOWFLAKE_PASSWORD_DEV=`). Only with `=`: an
  // error code reads the same before a `:` (`ACCESS_TOKEN_EXPIRED: sign in again`).
  [
    /\b([A-Z0-9_]{0,40}?(?:PASSWORD|PASSWD|PWD|PASSPHRASE|SECRET|TOKEN|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY)_[A-Z0-9_]{0,40})(\s{0,16}=\s{0,16})(?:"(?:[^"\\]|\\[\s\S])*\\?(?:"|$)|'(?:[^'\\]|\\[\s\S])*\\?(?:'|$)|\S+)/g,
    `$1$2${REDACTED}`,
  ],
  // A quoted value right after a password word (`password "<value>"`), and a netrc entry's password (`machine <host>
  // login <user> password <value>`). A quoted value runs to its closing quote, escapes and line breaks included, or to
  // the end of the text (a lone `\` there too), as in the shared masker.
  [/\b([\w-]{0,40}?(?:passw(?:or)?d|passphrase|pwd)\s{1,16})(["'\x60])(?:\\[\s\S]|(?!\2)[^\\])*\\?(?:\2|$)/gi, `$1${REDACTED}`],
  [
    /\b((?:machine\s{1,16}(?:"(?:[^"\\\n]|\\.){0,256}"|\S+)|default)(?:\s{1,16}(?:login|account)\s{1,16}(?:"(?:[^"\\\n]|\\.){0,256}"|\S+)){0,2}\s{1,16}password\s{1,16})\S+/gi,
    `$1${REDACTED}`,
  ],
  // Google API keys, Stripe secret and restricted keys, AWS access key ids.
  [/\bAIza[\w-]{30,}/g, `AIza${REDACTED}`],
  [/\b([rs]k_(?:live|test)_)[A-Za-z0-9]{8,}/g, `$1${REDACTED}`],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, REDACTED],
  // A schemeless `user:password@host` (a URL's `scheme://` userinfo is the shared masker's), and Oracle's
  // `user/password@db` (the password may be quoted), but not a model's `name@20250514` or `name@latest`, or a
  // package's `@scope/name@1.2.3`.
  [/(?<![\w.%+\-\/\\:@])([\w.%+-]{1,64}):(?!\/\/)[^\s@'"\x60]{1,256}@(?=[\w[])/g, `$1:${REDACTED}@`],
  [/(?<![\w.%+\-\/\\:@$#])([\w$#]{1,30})\/(?:"(?:[^"\\\n]|\\.){0,128}"|[^\s@\/'"\x60]{1,128})@(?!\d+(?![\w.])|latest\b)(?=[\w(\/])/g, `$1/${REDACTED}@`],
]

/** `mysql -p<password>` on a line that names the client, first, so no other shape can mask that name; then the
 *  credential shapes only the client's text masks. */
function maskClientShapes(text: string): string {
  const mysql = text.replace(/^.*\b(?:mysql|mariadb)\w*\b.*$/gim, (line) =>
    line.replace(/(^|\s)(-p)\S+/g, `$1$2${REDACTED}`),
  )
  return CLIENT_SHAPES.reduce((out, [re, to]) => out.replace(re, to), mysql)
}

/** Each line cut after its first masked value, as the review job log does (`logDetail` in review/failure.ts): the
 *  maskers can misjudge where a value ends, and the rest of the line is not needed to tell what failed. */
function withholdAfterMasked(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      const end = line.indexOf(REDACTED) + REDACTED.length
      return end >= REDACTED.length && line.slice(end).trim() ? line.slice(0, end) + WITHHELD : line
    })
    .join("\n")
}

/** The error's own text as a string, whatever was thrown: a non-string `message`, or a value without `toString`. */
function rawMessage(err: unknown): string {
  try {
    return namedErrorMessage(err) ?? String(err instanceof Error ? err.message : err)
  } catch {
    return ""
  }
}

/**
 * An error's message for a client that has to tell a user why their own request failed (a session's error event):
 * without stack-frame lines, with credentials masked (`errorReason`'s masking: URL userinfo, `password=`/`PWD=` values,
 * DSN fields, bearer and provider tokens, keys; then CLIENT_SHAPES and `mysql -p`), the rest of each line after its
 * first masked value withheld, and then absolute paths masked, and cut to CLIENT_MAX_LINES lines and CLIENT_MAX_CHARS
 * characters after masking. Lines end at CR LF, CR or LF; a run of more than 16 white-space characters other than a
 * line break (more than the credential masker reads between a key and its value) counts as one space; and a URL-encoded
 * `_` or `-` between letters or digits is decoded, so an encoded key name (`api%5Fkey=`) is read as one. The full error goes to the server log only.
 */
export function clientMessage(err: unknown): string {
  let text = rawMessage(err)
    .split(/\r\n|\r|\n/)
    .filter((line) => !FRAME.test(line))
    .join("\n")
    .replace(/[^\S\n]{17,}/g, " ")
    .replace(/(?<=[a-z0-9])%(?:5f|2d)(?=[a-z0-9])/gi, (code) => (code[1] === "5" ? "_" : "-"))
    .trim()
  let cut = false
  if (text.length > CLIENT_SCAN_CHARS) {
    const end = text.lastIndexOf("\n", CLIENT_SCAN_CHARS)
    if (end <= 0) return UNEXPECTED
    text = text.slice(0, end).trimEnd()
    cut = true
  }
  const lines = maskPaths(withholdAfterMasked(maskClientShapes(maskErrorText(text))))
    .split("\n")
    .map((line) => line.trimEnd())
  if (lines.length > CLIENT_MAX_LINES) cut = true
  let message = lines.slice(0, CLIENT_MAX_LINES).join("\n").trim()
  if (message.length > CLIENT_MAX_CHARS) {
    message = message.slice(0, CLIENT_MAX_CHARS).replace(/[\uD800-\uDBFF]$/, "").trimEnd()
    cut = true
  }
  if (!message) return UNEXPECTED
  return cut ? `${message}${CUT}` : message
}

/** The response body for an error no handler recognises: the fixed message and the ref it was logged under. */
export function unknownErrorBody(ref: string) {
  return new NamedError.Unknown({ message: UNEXPECTED, ref }).toObject()
}

const unknownErrorLog = Logger.layer([fileLogger()], { mergeWithExisting: false }).pipe(
  Layer.provide(NodeFileSystem.layer),
)

/**
 * Record an error no handler recognises under its ref in opencode.log: the file the /api error middleware's refs go
 * to, written whether or not --print-logs is on. Only the file, never stderr, which belongs to the TUI when it runs
 * the server in-process. A failed write never fails the response.
 */
export function recordUnknownError(service: string, ref: string, error: unknown): Promise<void> {
  return Effect.runPromise(
    Effect.logError("unexpected error", { ref, cause: Cause.pretty(Cause.die(error)) }).pipe(
      Effect.annotateLogs({ service }),
      Effect.provide(unknownErrorLog),
    ),
  ).catch(() => undefined)
}
