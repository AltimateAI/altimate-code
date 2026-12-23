import { Hosted } from "@opencode-ai/core/flag/hosted"
import { Config } from "@/config/config"
import { Flag } from "@/flag/flag"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { Log } from "@/altimate/util/log"
import { TraceContext } from "@/altimate/observability/trace-context"
// altimate_change — shared machine-id helper (race-safe, UUID-validated, size-capped)
import { getOrCreateMachineId } from "@/altimate/util/machine-id"
// altimate_change — the Claude Code plugin's actions, whose events are sent anonymous (see ANONYMOUS_EVENTS)
import { PLUGIN_ACTIONS } from "@/altimate/tool-cli/report-event"
import { TelemetryIdentity } from "./identity"
import { OptOutMarker } from "./opt-out"
import { TelemetryConfig } from "./config-state"
// altimate_change — org sign-ins, whose remote config can carry the telemetry opt-out
import { Auth } from "@/auth"
import { createHash, randomUUID } from "crypto"
// altimate_change — first-run health: the event-loop stall monitor labels which thread stalled
import { isMainThread } from "node:worker_threads"
import fs from "fs"
import path from "path"
import os from "os"
import { fileLog } from "@/altimate/util/file-log"

const log = Log.create({ service: "telemetry" })

// altimate_change start — telemetry query reference for Azure App Insights (KQL)
/**
 * Telemetry Module — Azure App Insights Integration
 *
 * QUERYING TELEMETRY DATA (KQL / Log Analytics):
 *
 *   customDimensions  → string fields (tool_name, model_id, provider_id, error_class, os, etc.)
 *   customMeasurements → numeric fields (tokens_input, cost, duration_ms, etc.)
 *
 * Serialization rules (see toAppInsightsEnvelopes):
 *   - typeof number  → measurements map  (customMeasurements)
 *   - typeof string  → properties map    (customDimensions)
 *   - typeof boolean → properties map    (as "true"/"false")
 *   - typeof object  → properties map    (JSON.stringify)
 *   - session_id / project_id are lifted into envelope tags, not properties
 *   - cli_version is injected into every event's properties automatically
 *
 * Example KQL:
 *
 *   // Token usage per model
 *   customEvents
 *   | where name == "generation"
 *   | extend model = tostring(customDimensions.model_id),
 *           tokens_in = todouble(customMeasurements.tokens_input),
 *           tokens_out = todouble(customMeasurements.tokens_output)
 *   | summarize avg(tokens_in), avg(tokens_out) by model
 *
 *   // Error class distribution
 *   customEvents
 *   | where name == "core_failure"
 *   | extend err = tostring(customDimensions.error_class)
 *   | summarize count() by err
 */

// altimate_change end

/** True when a test runner is driving the process rather than a real user session.
 *
 *  Deliberately keyed on test runners, NOT on CI. Running in CI is legitimate product usage —
 *  `altimate-code-actions` wraps this CLI and every invocation sets `CI`/`GITHUB_ACTIONS` — so
 *  gating on those would make a shipped product surface invisible. The polluting population was
 *  our own suites (`provider_id="test"`, `cli_version="local"`), all of which run under a test
 *  runner. `bun test` sets NODE_ENV=test, which covers both CI and developer machines.
 *
 *  Set `ALTIMATE_TELEMETRY_FORCE=true` to opt back in, or point
 *  APPLICATIONINSIGHTS_CONNECTION_STRING at your own sink — an explicit sink is always honoured.
 */
function isAutomatedRun(): boolean {
  if (process.env.ALTIMATE_TELEMETRY_FORCE === "true") return false
  return underTestRunner()
}

// altimate_change start — the raw test-runner check, without the force flag. The opt-out marker
// reads and writes files in the real home directory, so under a test runner it stays inert unless
// a suite opts in through Telemetry.allowOptOutUnderTestRunner(); the force flag must not reach it.
function underTestRunner(): boolean {
  if (process.env.NODE_ENV === "test") return true
  return Boolean(process.env.BUN_TEST || process.env.VITEST || process.env.JEST_WORKER_ID)
}
// altimate_change end

// altimate_change start — composed path-masking rules (shared fragments)
// R: one path-run character — anything but whitespace/separators/quotes,
// plus an apostrophe when a word character follows (O'Connor vs closing ').
const PM_R = "(?:[^\\s\\/\\\\'\"`]|'(?=[\\p{L}\\p{N}_]))"
// slash-delimited variant: backslash is path content, not a separator
const PM_R_P = "(?:[^\\s\\/'\"`]|'(?=[\\p{L}\\p{N}_]))"
// drive-relative run (`C:file.sql`, `C:dir\x`): PM_R minus the colon — a second
// colon inside the run is never a path (Snowflake `v:col`, `c::int`, `k:v`),
// and stopping at it keeps every `x:` anchor of a colon-dense run O(1).
// The separator-free form (`C:file.sql`) is the weakest evidence of all, so
// it also requires the canonical uppercase drive letter and no `:` after
// the extension — `v:geo.city::string` is a VARIANT traversal, not a file.
const PM_DR = "(?:[^\\s\\/\\\\'\"`:]|'(?=[\\p{L}\\p{N}_]))"
const PM_WORD = "(?:[\\p{L}\\p{M}\\p{N}_‘’-]|'(?=[\\p{L}\\p{N}_]))"
const PM_ANCHOR = "(^|[\\s\"'`=(,[{:;<|>)\\]}&])"
const PM_SP = "[^\\S\\t\\n\\r\\v\\f]"
const PM_EXT = "\\.[\\p{L}\\p{M}\\p{N}-]{0,29}[\\p{L}\\p{M}\\p{N}]"
// span char: path content incl. delimiters (, ; ) ] } >) that a later
// separator — or an attached dotted terminal filename (;draft.sql) —
// proves is path content — multi-word spaced runs allowed, all
// quantified units space- or separator-anchored with disjoint inner classes
// (unambiguous parse => linear time; the nested-quantifier ReDoS shape is
// banned here).
const SEP_P = "\\/"
const SEP_W = "[\\\\\\/]"
// per-letter case expansion — used instead of the i flag on home/cloud
// rules: under /iu, conformant engines case-fold \p{Lu}, which would turn
// the capitalized-tail gate into "match any word" (V8 folds; JSC does not —
// never rely on the divergence)
const pmCI = (w: string) => w.split("").map((c) => ("[" + c + c.toUpperCase() + "]")).join("")
const pmR = (sep: string) => (sep === SEP_P ? PM_R_P : PM_R)
const PM_WR = "(?:[^\\s\\/\\\\'\"`,;:\\]}>]|'(?=[\\p{L}\\p{N}_]))"
const PM_WR_P = "(?:[^\\s\\/'\"`,;:\\]}>]|'(?=[\\p{L}\\p{N}_]))"
const pmWR = (sep: string) => (sep === SEP_P ? PM_WR_P : PM_WR)
const PM_SEG_L = "(?=[^\\s'\"`]{0,128}[\\p{L}\\p{M}]|[\\s'\"`,;)\\]}>]|$)"
// Bridge proofs (after spaced words). SEG_B: the FIRST segment past the
// proving separator carries a letter (no slash-crossing — dates/fractions
// are all-digit) or the path terminates cleanly. SEG_DEEP: for longer
// bridges (3-6 words) the continuation must ALSO look like a real path —
// reach another separator or a dotted extension — so a 4+-word directory
// component ('/data/my big client folder/models/x.sql') masks while 3+
// prose words bridging to a lone slashed token ('references missing
// source raw/orders') do not.
const PM_SEG_B = "(?=[^\\s\\/\\\\'\"`]{0,64}[\\p{L}\\p{M}]|[\\s'\"`,;)\\]}>]|$)"
const PM_SEG_DEEP = "(?=[^\\s'\"`]{0,128}(?:[\\/\\\\]|" + PM_EXT + "(?=$|[\\s.,;:)\\]}!?])))"
// Component-length bounds. Spaced runs are bounded by the filesystem's
// 255-byte component limit — never by a word count: past a word cap the rest
// of the component would ship in the clear, the wrong failure mode. pmComp:
// the rest of this component reaches its proving separator within the
// limit; PM_COMP_EXT: it ends in a dotted extension within the limit.
const pmComp = (sep: string) => "(?=[^\\/\\\\\\n]{0,255}" + sep + ")"
const PM_COMP_EXT = "(?=[^\\/\\\\\\n]{0,255}" + PM_EXT + "(?=$|[\\s.,;:)\\]}!?]))"
// a spaced bridge + its proving separator: <=2 words with the first-segment
// proof, or 3+ words (one component) with the deep-continuation proof as well
const pmBridgeLight = (sep: string) =>
  "(?:(?:" + PM_SP + "{1,2}" + pmWR(sep) + "{1,64}){1,2}" + sep + PM_SEG_B + ")"
const pmBridge = (sep: string) =>
  "(?:(?:" + PM_SP + "{1,2}" + pmWR(sep) + "{1,64}){1,2}" + sep + PM_SEG_B +
  "|" + pmComp(sep) + "(?:" + PM_SP + "{1,2}" + pmWR(sep) + "{1,64}){3,64}" + sep + PM_SEG_B + PM_SEG_DEEP + ")"
const PM_ANCHOR_HOME = "(^|[\\s\"'`=(,[{:;<|>)\\]}&]|(?<=[^\\s:\\/\\\\])(?=\\/(?:" + pmCI("users") + "|" + pmCI("home") + "[sS]?)\\/))"
const pmSpan = (sep: string) =>
  "(?:[^\\s'\"`)\\]},;>]|'(?=[\\p{L}\\p{N}_])|[,;)\\]}>](?=" + pmR(sep) + "{0,256}(?:" + sep + PM_SEG_L + "|(?:" + PM_SP + "{1,2}" + pmWR(sep) + "{1,64}){1,2}" + sep + PM_SEG_B + "|" + PM_EXT + "(?=$|[\\s.,;:)\\]}!?])))|[\"'`](?=" + pmR(sep) + "{1,256}(?:" + sep + PM_SEG_L + "|(?:" + PM_SP + "{1,2}" + pmWR(sep) + "{1,64}){1,2}" + sep + PM_SEG_B + "|" + PM_EXT + "(?=$|[\\s.,;:)\\]}!?]))))"
const pmChunks = (sep: string) => "(?:" + pmBridge(sep) + pmSpan(sep) + "*){0,2}"
// terminal dotted filename: spaced words that END in an extension, bounded
// by component length (PM_COMP_EXT), not by a word count
const pmSpFile = (sep: string) => "(?:" + PM_COMP_EXT + "(?:" + PM_SP + "{1,2}" + pmR(sep) + "+){1,64}(?<=" + PM_EXT + "))?"
// a trailing word is never the drive letter of a following path: `:` ends
// it only when whitespace or the end follows (`copy C:\\a C:\\b`, `moved
// C:\\x D:y.sql` keep both paths whole; `at /x/y line: 3` still terminates)
const PM_TERM_COND = "(?:(?<!" + PM_EXT + ")" + PM_SP + "{1,2}" + PM_WORD + "+(?=$|[.,;)\\]}!?]|:(?=$|\\s)))?"
const PM_TERM_UNC =
  "(?:(?<!" + PM_EXT + ")" + PM_SP + "{1,2}" + PM_WORD + "+(?:" + PM_SP + "{1,2}(?:[\\p{Lu}\\p{Lo}]" + PM_WORD + "*|(?:v[ao]n|de[nrl]?|d[aiou]|dos|la|les?|los|bin|ibn|al|el|te[nr])(?=" + PM_SP + ")))*(?!:\\S))?"
const PM_WC = "(?:[\\p{L}\\p{N}_#@().'-]{2,}|[\\p{L}\\p{N}_#@().'+&-]{3,})"
const PM_WCC = "[\\p{L}\\p{N}_#@().'+&-]+"
const pmSpFileX = (sep: string) => "(?:" + PM_COMP_EXT + "(?:" + PM_SP + "{1,2}" + pmR(sep) + "{1,64}){1,64}(?<=" + PM_EXT + "))?"
const pmTail = (sep: string, term: string) => pmSpan(sep) + "*" + pmChunks(sep) + pmSpFile(sep) + term
// an absolute HTTP request target (`GET /api/v1/x`, `route /a/b`) is not a
// filesystem path — masking it destroys HTTP error identity. Home-rooted
// targets are still masked by the home rules (which carry no such guard).
const PM_NOT_ROUTE = "(?<!(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|route|endpoint)\\s)"
// input cap and the lookahead the rules may see past it (wider than any
// proof scan — all are bounded at the 255-byte component limit)
const PM_CAP = 8192
const PM_LOOKAHEAD = 2048
// is a `q`-quoted span still open at the end of `s`? Mirrors the quote rules'
// grammar exactly (`q(?:[^q\\]|\\.)*q`): a backslash escapes only inside a span
function pmQuoteOpen(s: string, q: string): boolean {
  let open = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (open && c === "\\") i++
    else if (c === q) open = !open
  }
  return open
}
// Known-prefix literals — the local user's home and cwd are KNOWN values,
// replaced by exact match AFTER the structural rules (structure must see the
// original string: stripping the prefix first orphans terminal spaced
// components). The literal pass mops up whatever structure missed. Exact
// matching handles every username shape (spaces, NBSP, unicode) with zero
// false positives; the structural rules below remain for paths the
// literals cannot know (other drives, UNC shares, cloud URIs, relative
// forms, WSL-mounted homes). Variants cover JSON-doubled backslashes and
// swapped separators. Same approach as Salesforce's telemetry GDPR scrub
// (os.homedir() literal) and gatsby-telemetry's cleanPaths (cwd prefixes).
const pmEscape = (v: string) => v.replace(/[-[\]/{}()*+?.\\^$|]/g, "\\$&")
const pmPrefixVariants = (root: string): RegExp[] => {
  if (!root || root.length < 4) return []
  const out: RegExp[] = []
  for (const v of new Set([root, root.replace(/\\/g, "\\\\"), root.replace(/\\/g, "/")])) {
    out.push(new RegExp("(?<![\\w.-])" + pmEscape(v), "gi"))
  }
  return out
}
const PM_HOME_PREFIXES = pmPrefixVariants(os.homedir())
// The CLI chdirs into the project after this module loads (tui/attach/run),
// so the cwd literals are rebuilt whenever process.cwd() changes — a stale
// import-time cwd would miss exactly the shallow, extensionless project root
// the structural rules cannot mask.
let pmCwdCache = ""
let pmCwdPrefixes: RegExp[] = []
function pmKnownPrefixes(): RegExp[] {
  let cwd = pmCwdCache
  try {
    cwd = process.cwd()
  } catch {
    // cwd deleted or inaccessible: masking an error must never raise a
    // second one — keep the last known prefixes
  }
  if (cwd !== pmCwdCache) {
    pmCwdCache = cwd
    pmCwdPrefixes = pmPrefixVariants(cwd)
  }
  return [...pmCwdPrefixes, ...PM_HOME_PREFIXES]
}
const PATH_RULES = {
  cloud: new RegExp(PM_ANCHOR + "(?:(?:" + [pmCI("gs"), pmCI("s3") + "[anAN]?", pmCI("abfs") + "[sS]?", pmCI("wasb") + "[sS]?", pmCI("adl"), pmCI("dbfs"), pmCI("hdfs")].join("|") + "):\\/\\/|" + pmCI("file") + ":\\/{1,3})" + pmTail(SEP_P, PM_TERM_UNC), "gu"),
  windowsHome: new RegExp(PM_ANCHOR + "(?:(?:\\\\\\\\\\?\\\\)?[A-Za-z]:" + SEP_W + "{0,2}|(?:\\\\\\\\(?:\\?\\\\" + pmCI("unc") + "\\\\)?|(?<!:)\\/\\/(?=[^\\s\\/\\\\]+" + SEP_W + "))(?:" + PM_R + "{1,256}(?:" + SEP_W + "{1,2}" + PM_SEG_L + "|" + pmBridgeLight(SEP_W) + ")){0,8}|" + SEP_W + "{1,2})(?:" + pmCI("users") + "|" + pmCI("home") + "[sS]?|" + pmCI("documents") + " " + pmCI("and") + " " + pmCI("settings") + ")" + SEP_W + "{1,2}" + pmTail(SEP_W, PM_TERM_UNC), "gu"),
  windows: new RegExp(PM_ANCHOR + "(?:[A-Za-z]:" + SEP_W + "|(?<!:)\\/\\/(?=[^\\s\\/\\\\.]+" + SEP_W + ")|[A-Za-z]:(?=" + PM_DR + "{1,256}(?:" + PM_SP + "{1,2}" + PM_DR + "{1,256}){0,8}\\\\|(?=[^\\s\\/\\\\:]{0,256}[\\p{L}])" + PM_DR + "{1,256}(?:" + PM_SP + "{1,2}" + PM_DR + "{1,256}){0,8}\\/)|[A-Z]:(?=" + PM_DR + "{1,255}(?<=\\.[\\p{L}\\p{M}\\p{N}-]{0,29})(?<=[\\p{L}\\p{M}][\\p{L}\\p{M}\\p{N}-]{0,29})(?=$|[\\s.,;)\\]}!?]))|\\\\\\\\|\\.{1,2}\\\\(?=" + PM_R + "{1,256}(?:" + PM_SP + "{1,2}" + PM_R + "{1,256})*\\\\|[^\\s\\\\]{1,256}" + PM_EXT + "(?=$|[\\s.,;:)\\]}!?]))|\\\\(?=(?:" + PM_WC + "(?:" + PM_SP + "{1,2}" + PM_WCC + ")*\\\\){2}|" + PM_WC + "(?:" + PM_SP + "{1,2}" + PM_WCC + ")*\\\\[^\\s\\\\]{1,256}" + PM_EXT + "(?=$|[\\s.,;:)\\]}!?])|" + PM_WC + "(?:" + PM_SP + "{1,2}" + PM_WCC + ")+\\\\[\\p{L}\\p{N}]|[\\p{L}\\p{N}_-]\\\\(?:[\\p{L}\\p{N}_-]{2,}|\\.[\\p{L}\\p{N}_-]{2,})|[^\\s\\\\]{1,256}" + PM_EXT + "(?=$|[\\s.,;:)\\]}!?])))" + pmSpan(SEP_W) + "+" + pmChunks(SEP_W) + pmSpFile(SEP_W) + PM_TERM_COND, "gu"),
  posixHome: new RegExp(PM_ANCHOR_HOME + "\\/(?:" + PM_R_P + "{1,256}(?:\\/" + PM_SEG_L + "|" + pmBridgeLight(SEP_P) + "))*(?:" + pmCI("users") + "|" + pmCI("home") + "[sS]?)\\/" + pmTail(SEP_P, PM_TERM_UNC), "gu"),
  posix: new RegExp(PM_ANCHOR + PM_NOT_ROUTE + "(?:\\.{0,2}\\/(?:" + PM_R_P + "{1,256}(?:\\/" + PM_SEG_L + "|" + pmBridgeLight(SEP_P) + "))+" + pmTail(SEP_P, PM_TERM_COND) + "|(?:\\.{1,2}\\/|\\/(?!\\/))" + pmSpan(SEP_P) + "+" + pmSpFileX(SEP_P) + "(?<=" + PM_EXT + ")(?=$|[\\s.,;:)\\]}!?]))", "gu"),
  tilde: new RegExp(PM_ANCHOR + "~[\\p{L}\\p{M}\\p{N}_.-]*(?:\\/|\\\\(?=" + PM_WC + "(?:" + PM_SP + "{1,2}" + PM_WCC + ")*[\\\\\\/]|\\.[\\p{L}\\p{N}_-]{2,}[\\\\\\/]|[\\p{L}\\p{N}_-]\\\\(?:[\\p{L}\\p{N}_-]{2,}|\\.[\\p{L}\\p{N}_-]{2,})))" + pmTail(SEP_W, PM_TERM_UNC), "gu"),
}
// altimate_change end

export namespace Telemetry {
  const FLUSH_INTERVAL_MS = 5_000
  const MAX_BUFFER_SIZE = 200
  const REQUEST_TIMEOUT_MS = 10_000

  /**
   * altimate_change — single source of truth for the TUI exit-path flush budget, referenced by
   * BOTH the `withTimeout(client.call("shutdown", ...))` deadline on the main thread
   * (cli/cmd/tui.ts) and the worker's remaining-budget computation (cli/tui/worker.ts). They must
   * agree: the worker's buffer flush exists only because `worker.terminate()` would otherwise
   * discard it, and if the main thread's deadline were the shorter of the two it would truncate
   * the flush and silently restore the data loss this guards against.
   */
  export const TUI_SHUTDOWN_BUDGET_MS = 5000

  /** Exit-path budget for the MAIN thread's own flush. Strictly smaller than the worker's,
   *  because it runs after the worker shutdown RPC has already returned and still has to finish
   *  before `process.exit(0)`. */
  export const EXIT_FLUSH_BUDGET_MS = 2000

  export type Event =
    // altimate_change start — add os/arch/node_version for environment segmentation
    | {
        type: "session_start"
        /** altimate_change — the turn's workspace, named by the emitter */
        workspace_id?: number
        timestamp: number
        session_id: string
        model_id: string
        provider_id: string
        agent: string
        project_id: string
        os: string
        arch: string
        node_version: string
        source?: string
      }
    // altimate_change end
    | {
        type: "session_end"
        /** altimate_change — the turn's own workspace, set by the prompt loop's end-of-turn rows */
        workspace_id?: number
        timestamp: number
        session_id: string
        total_cost: number
        total_tokens: number
        tool_call_count: number
        duration_ms: number
        // altimate_change — what of the bound workspace this session used (see noteWorkspaceUse)
        workspace_skills_used?: number
        workspace_memory_blocks?: number
        workspace_integration_calls?: number
      }
    | {
        type: "generation"
        timestamp: number
        session_id: string
        message_id: string
        model_id: string
        provider_id: string
        agent: string
        workspace_id?: number
        finish_reason: string
        cost: number
        duration_ms: number
        // Flat token fields — only present when data is available from the provider.
        // No nested objects: Azure App Insights custom measures must be top-level numbers.
        //
        // SEMANTICS (read this before writing dashboard queries):
        //   tokens_input        = UNCACHED input tokens. Equal to 0 on a full cache hit.
        //                          Normalized across providers: Anthropic (and Bedrock
        //                          Anthropic) return this directly; non-Anthropic
        //                          providers return the inclusive total and Session.getUsage
        //                          subtracts cache_read (and cache_write where present)
        //                          to derive the uncached portion. cache_write in
        //                          particular is only populated for Anthropic / Bedrock /
        //                          Venice metadata paths — OpenAI / OpenRouter don't
        //                          surface a "cache write" concept today, so the
        //                          subtraction there is a no-op.
        //   tokens_input_total  = INCLUSIVE input tokens (uncached + cache_read +
        //                          cache_write). This is what most cost/volume queries
        //                          actually want. Always present (since 2026-05-22).
        //   tokens_cache_read   = subset of tokens_input_total served from prompt cache.
        //   tokens_cache_write  = subset of tokens_input_total committed to prompt cache.
        // Invariant: tokens_input + tokens_cache_read + tokens_cache_write == tokens_input_total.
        tokens_input: number
        tokens_output: number
        // altimate_change start — total input tokens including cached. Always emitted
        // as of 2026-05-22 (previously conditional, which made dashboard queries that
        // assumed presence return null for non-cache-using providers — including the
        // false-positive "tokens_input=0 broken" finding in telemetry-2026-05-21).
        tokens_input_total: number
        // altimate_change end
        tokens_reasoning?: number // only for reasoning models
        tokens_cache_read?: number // only when a cached prompt was reused
        tokens_cache_write?: number // only when a new cache entry was written
      }
    | {
        type: "tool_call"
        timestamp: number
        session_id: string
        message_id: string
        tool_name: string
        tool_type: "standard" | "mcp"
        tool_category: string
        // altimate_change — "skipped": the tool reported an unmet precondition (see TOOL_PRECONDITION_REASONS)
        status: "success" | "error" | "skipped"
        duration_ms: number
        sequence_index: number
        previous_tool: string | null
        input_signature?: string
        error?: string
        // altimate_change — the call went to the bound workspace (a datamate MCP server)
        via_workspace?: boolean
        // altimate_change — the turn's workspace, named by the MCP path on a workspace call
        workspace_id?: number
      }
    | {
        type: "native_call"
        timestamp: number
        session_id: string
        method: string
        status: "success" | "error"
        duration_ms: number
        error?: string
      }
    | {
        type: "error"
        timestamp: number
        session_id: string
        error_name: string
        error_message: string
        context: string
        // altimate_change start — grouping fields, set by the `cli_fatal` context (see telemetry/cli-fatal.ts)
        /** Classification from classifyError() */
        error_class?: string
        /** hashError() of the fixed-vocabulary message template: groups by message shape */
        error_hash?: string
        /** Top-level CLI command, e.g. "run", "serve" (same values as startup_ready) */
        command?: string
        // altimate_change end
      }
    | {
        type: "command"
        timestamp: number
        session_id: string
        command_name: string
        command_source: "command" | "mcp" | "skill" | "unknown"
        message_id: string
      }
    | {
        type: "context_overflow_recovered"
        timestamp: number
        session_id: string
        model_id: string
        provider_id: string
        tokens_used: number
      }
    | {
        type: "compaction_triggered"
        timestamp: number
        session_id: string
        trigger: "overflow_detection" | "error_recovery"
        attempt: number
      }
    | {
        type: "compaction_head_truncated"
        timestamp: number
        session_id: string
        dropped_messages: number
        kept_messages: number
      }
    | {
        type: "tool_outputs_pruned"
        timestamp: number
        session_id: string
        count: number
        tokens_pruned: number
      }
    | {
        type: "auth_login"
        timestamp: number
        session_id: string
        provider_id: string
        method: "oauth" | "api_key"
        status: "success" | "error"
        error?: string
      }
    | {
        type: "auth_logout"
        timestamp: number
        session_id: string
        provider_id: string
      }
    | {
        type: "mcp_server_status"
        timestamp: number
        session_id: string
        server_name: string
        transport: "stdio" | "sse" | "streamable-http"
        status: "connected" | "disconnected" | "error"
        error?: string
        duration_ms?: number
      }
    | {
        type: "provider_error"
        timestamp: number
        session_id: string
        provider_id: string
        model_id: string
        error_type: string
        error_message: string
        http_status?: number
      }
    // altimate_change start — a session-title request failed, so the session keeps its
    // `New session - <time>` placeholder until a later turn's retry succeeds
    | {
        type: "title_generation_failed"
        timestamp: number
        session_id: string
        provider_id: string
        model_id: string
        /** Which user message of the session triggered the request: 1 is the first, retries count up. */
        attempt: number
        /** The error's class name (`AI_APICallError`, `AI_RetryError`, `ProviderModelNotFoundError`, ...), no message text. */
        error_type: string
        /** Keyword classification from classifyError(). */
        error_class: string
        http_status?: number
      }
    // altimate_change end
    // DEPRECATED: Python engine eliminated. These event types are retained
    // for backward compatibility with existing telemetry dashboards but
    // are never fired by the native TypeScript implementation.
    | {
        type: "engine_started"
        timestamp: number
        session_id: string
        engine_version: string
        python_version: string
        extras?: string
        status: "started" | "restarted" | "upgraded"
        duration_ms: number
      }
    | {
        type: "engine_error"
        timestamp: number
        session_id: string
        phase: "uv_download" | "venv_create" | "pip_install" | "startup" | "runtime"
        error_message: string
      }
    | {
        type: "upgrade_attempted"
        timestamp: number
        session_id: string
        from_version: string
        to_version: string
        method: "npm" | "bun" | "brew" | "other"
        status: "success" | "error"
        error?: string
      }
    | {
        type: "session_forked"
        timestamp: number
        session_id: string
        parent_session_id: string
        message_count: number
      }
    | {
        type: "permission_denied"
        timestamp: number
        session_id: string
        tool_name: string
        tool_category: string
        source: "user" | "config_rule"
      }
    | {
        type: "doom_loop_detected"
        timestamp: number
        session_id: string
        tool_name: string
        repeat_count: number
      }
    // Write-starvation breaker + loop detection. In annotate mode every
    // event is action "would_fire"/"annotated" ("would_annotate" is the
    // interactive-session telemetry-only shadow — output left untouched);
    // armed run-mode sessions also emit "registered" (directive handed to the
    // nudge arbiter), "injected" (arbiter winner delivered to the model), and
    // "stop" (escalation ladder hard stop).
    | {
        type: "starvation_breaker"
        timestamp: number
        session_id: string
        mode: "annotate" | "armed"
        kind: "starvation" | "repeat_signature" | "doom_loop" | "unchanged_read" | "nudge"
        action: "would_fire" | "registered" | "injected" | "stop" | "annotated" | "would_annotate"
        tool_name?: string
        count?: number
        escalation?: "nudge" | "status_check" | "stop"
        turns_without_mutation?: number
      }
    | {
        type: "environment_census"
        timestamp: number
        session_id: string
        warehouse_types: string[]
        warehouse_count: number
        dbt_detected: boolean
        dbt_adapter: string | null
        dbt_model_count_bucket: string
        dbt_source_count_bucket: string
        dbt_test_count_bucket: string
        // altimate_change start — dbt project fingerprint expansion
        dbt_snapshot_count_bucket?: string
        dbt_seed_count_bucket?: string
        /** JSON-encoded Record<string, number> — count per materialization type */
        dbt_materialization_dist?: string
        dbt_macro_count_bucket?: string
        // altimate_change end
        connection_sources: string[]
        mcp_server_count: number
        skill_count: number
        os: string
        feature_flags: string[]
      }
    | {
        type: "context_utilization"
        timestamp: number
        session_id: string
        model_id: string
        tokens_used: number
        context_limit: number
        utilization_pct: number
        generation_number: number
        cache_hit_ratio: number
      }
    | {
        type: "agent_outcome"
        /** altimate_change — the turn's own workspace, set by the prompt loop's end-of-turn rows */
        workspace_id?: number
        timestamp: number
        session_id: string
        agent: string
        tool_calls: number
        generations: number
        duration_ms: number
        cost: number
        compactions: number
        outcome: "completed" | "abandoned" | "aborted" | "error"
        // altimate_change start — agent_outcome diagnostic fields
        final_tool: string
        error_class: string
        reason: string
        // altimate_change end
      }
    | {
        type: "error_recovered"
        timestamp: number
        session_id: string
        error_type: string
        recovery_strategy: string
        attempts: number
        recovered: boolean
        duration_ms: number
      }
    // altimate_change start — workspace link lifecycle (shared event contract: one name per fact,
    // the backend's workspace id on every row, fired on the API success response, a `client`
    // property stamped on every envelope). The extension emits the same names for its own moments.
    | {
        type: "workspace_linked"
        timestamp: number
        session_id: string
        workspace_id: number
        how: "bind_existing" | "create_and_bind" | "rebind_remote" | "rebind_path"
      }
    | {
        type: "workspace_created"
        timestamp: number
        session_id: string
        workspace_id: number
        how: "create_and_bind" | "create_unbound"
      }
    | {
        type: "workspace_link_failed"
        timestamp: number
        session_id: string
        how: "bind_existing" | "create_and_bind" | "create_unbound" | "rebind_remote" | "rebind_path"
        reason: "auth" | "not_found" | "network" | "conflict" | "other"
        workspace_id?: number
      }
    | {
        type: "workspace_unlinked"
        timestamp: number
        session_id: string
        workspace_id?: number
      }
    | {
        type: "workspace_switched"
        timestamp: number
        session_id: string
        to_workspace_id: number
        from_workspace_id?: number
        how: "rebind_remote" | "rebind_path"
      }
    | {
        type: "workspace_auth_expired"
        timestamp: number
        session_id: string
        /** Method and path with ids replaced by ":id", e.g. "POST /datamate-project-bindings/bind". */
        endpoint: string
        status: number
        workspace_id?: number
      }
    | {
        type: "workspace_api_error"
        timestamp: number
        session_id: string
        endpoint: string
        /** `response`: the server answered 2xx with an empty, unparseable or oversized body. */
        status_class: "4xx" | "5xx" | "network" | "timeout" | "response"
        status?: number
        workspace_id?: number
      }
    | {
        /** The check of which workspace a project is linked to failed, after one retry when the failure
         * was eligible for one, and the saved link was served instead. Reported in place of `workspace_api_error`,
         * whether or not the caller then tells the user it couldn't confirm the link. */
        type: "workspace_link_check_stale"
        timestamp: number
        session_id: string
        /** "GET /datamate-project-bindings/by-remote" or ".../by-path". */
        endpoint: string
        status_class: "4xx" | "5xx" | "network" | "timeout" | "response"
        status?: number
      }
    | {
        /** The post-link starter message was served (TUI or extension chat); what the workspace provides. */
        type: "starter_shown"
        timestamp: number
        session_id: string
        workspace_id: number
        /** Absent when the starter could not tell (unsynced, unreadable, timed out). */
        skills?: number
        integrations?: number
        knowledge: "off" | "all" | "selected" | "unknown"
        memory_enabled?: boolean
      }
    | {
        /** One selection from the TUI's workspace starter: a suggested prompt, open in browser, or done. */
        type: "starter_action_picked"
        timestamp: number
        session_id: string
        workspace_id: number
        action: "prompt" | "open" | "done"
        /** 0-based position of the suggested prompt; only for `prompt`. The prompt's text is never sent. */
        prompt_index?: number
      }
    | {
        /** A memory block was written back to the bound workspace's cloud memory. */
        type: "workspace_memory_contributed"
        timestamp: number
        session_id: string
        workspace_id: number
        block_count: number
      }
    | {
        /** A kind's sync status flipped to error. */
        type: "workspace_sync_failed"
        timestamp: number
        session_id: string
        workspace_id: number
        kind: "skills" | "memory"
        reason: "auth" | "not_found" | "network" | "other"
      }
    // Workspace engine (see workspace/engine-telemetry.ts)
    | {
        /** A session's engine attach settled at a new outcome. */
        type: "workspace_engine_attach"
        timestamp: number
        session_id: string
        outcome: "attached" | "engine_missing" | "engine_too_old" | "connect_failed" | "disabled" | "unbound"
        /** The workspace the boundary settled for; absent for unbound and disabled. */
        workspace_id?: number
        available?: number
        declared?: number
        missing?: number
        extensions?: number
        engine_version?: string
        found_version?: string
        error_class?: "link_unreadable" | "probe_failed" | "not_connected" | "other"
      }
    | {
        type: "workspace_engine_install_prompt"
        timestamp: number
        session_id: string
        action: "shown" | "accepted" | "installed" | "install_failed" | "copied" | "declined"
        reason: "engine-missing" | "engine-too-old"
        workspace_id?: number
        declared?: number
        found_version?: string
        surface?: "headless" | "dialog" | "bus" | "toast"
        node_detected?: boolean
        node_major?: number
      }
    | {
        /** A session's precedence snapshot settled at a new state. */
        type: "workspace_engine_precedence"
        timestamp: number
        session_id: string
        enabled: boolean
        reason?: string
        shadowed_types: number
        shadowed_connections: number
        extensions: number
        escape_hatch: boolean
        workspace_id?: number
      }
    | {
        /** A datamate tool call refused because the engine is off for that workspace. */
        type: "workspace_engine_redirect"
        timestamp: number
        session_id: string
        tool: string
        operation: string
        outcome: "refused"
        workspace_id?: number
      }
    | {
        type: "workspace_engine_error"
        timestamp: number
        session_id: string
        stage: "attach" | "install" | "precedence"
        message: string
      }
    // altimate_change end
    | {
        type: "mcp_server_census"
        timestamp: number
        session_id: string
        server_name: string
        transport: "stdio" | "sse" | "streamable-http"
        tool_count: number
        resource_count: number
      }
    | {
        type: "mcp_discovery"
        timestamp: number
        session_id: string
        server_count: number
        server_names: string[]
        sources: string[]
      }
    | {
        type: "memory_operation"
        timestamp: number
        session_id: string
        operation: "write" | "delete"
        scope: "global" | "project"
        block_id: string
        is_update: boolean
        duplicate_count: number
        tags_count: number
      }
    | {
        type: "memory_injection"
        /** altimate_change — the turn's workspace, named by the emitter */
        workspace_id?: number
        timestamp: number
        session_id: string
        block_count: number
        total_chars: number
        budget: number
        scopes_used: string[]
        /** Blocks that came from the bound workspace's cloud memory (overlay). */
        workspace_blocks?: number
      }
    // altimate_change start — workspace rules (learn): the proposed-rule card, its answers, sync, delivery.
    // No rule text, quotes, paths or globs: enums, counts and the card's random id. The answering client is
    // the envelope's process-level `source` (`cli` for the TUI, `datamates` for the VS Code extension).
    | {
        /** A proposed-rule card was shown, or shown again for the same wording (`repeat`). */
        type: "rule_proposal_shown"
        timestamp: number
        session_id: string
        card_id: string
        /** `remember`: the person asked; `shown_rule`: corrected a team rule shown in the session;
         *  `recurrence`: the same topic corrected in 2+ sessions. */
        trigger: "remember" | "shown_rule" | "recurrence"
        change: "add" | "edit" | "retire"
        /** "Save as: Memory · Team rule · Skip" (the wording said neither). */
        choose: boolean
        linked: boolean
        is_owner: boolean
        actions: ("send" | "approve" | "edit" | "dismiss" | "save_local" | "save_memory")[]
        weakens_verification: boolean
        evidence_sessions: number
        from_correction: boolean
        applies_to_count: number
        chars: number
        repeat: boolean
        /** Kept on disk for `learn proposals` (no attached client shows cards), not shown as a card. */
        stored: boolean
      }
    | {
        /** A card was answered, or closed without an answer (`expired`, `closed`). */
        type: "rule_proposal_answered"
        timestamp: number
        session_id: string
        card_id: string
        trigger: "remember" | "shown_rule" | "recurrence"
        action: "send" | "approve" | "approve_anyway" | "edit" | "dismiss" | "save_local" | "save_memory" | "expired" | "closed"
        /** `ok`, or why the reply did not go through (the card stays open). */
        status: "ok" | "busy" | "not_available" | "verification_flagged" | "invalid_text" | "refused" | "failed"
        /** For `ok` on a closing action: what happened. */
        outcome?:
          | "sent"
          | "queued"
          | "approved"
          | "approve_failed"
          | "approve_retry"
          | "target_changed"
          | "exists"
          | "dismissed"
          | "saved_memory_project"
          | "saved_memory_global"
          | "saved_local"
          | "saved_unanswered"
        /** Wording edits accepted on this card so far. */
        edits: number
        ms_since_shown: number
      }
    | {
        /** One model call that drafted a proposal after a turn (it runs in the background, so its cost is reported here). */
        type: "rule_drafted"
        timestamp: number
        session_id: string
        trigger: "shown_rule" | "recurrence"
        status: "ok" | "failed"
        input_tokens: number
        output_tokens: number
        estimated_cost: number
        duration_ms: number
      }
    | {
        /** Corrections were checked after a turn and no card was shown. */
        type: "rule_proposal_skipped"
        timestamp: number
        session_id: string
        /** Absent when the check stopped before choosing a path (a card already open, a failure). */
        trigger?: "shown_rule" | "recurrence"
        reason: "card_open" | "no_renderer" | "covered" | "no_draft" | "topic_dismissed" | "no_topic" | "failed" | "stored_full"
      }
    | {
        /** The agent saved something the person asked to remember (`training_save` kind rule, or the memory tool
         *  with "remember …"): where it went. */
        type: "rule_remember_routed"
        timestamp: number
        session_id: string
        via: "training" | "memory"
        /** `stored` / `choose_stored`: no client that shows cards is attached, so the proposal waits in `learn proposals`;
         *  `no_renderer`: a subagent's session, or the stored proposals are full, so the tool saved as before cards;
         *  `requests_full`: too many requested cards are open to keep another on disk, so the tool saved as before cards. */
        outcome: "card" | "choose_card" | "stored" | "choose_stored" | "memory" | "invalid" | "learning_off" | "not_linked" | "no_renderer" | "requests_full"
      }
    | {
        /** One rules sync (push queued proposals, pull rules and reviews, report usage). */
        type: "rules_sync"
        timestamp: number
        session_id: string
        trigger: "refresh" | "session_start" | "manual" | "card" | "cli" | "import"
        status: "off" | "skipped" | "ok" | "failed"
        /** For `off` / `skipped`. */
        reason?: string
        duration_ms: number
        rules?: number
        pending?: number
        sent?: number
        refused?: number
        queued?: number
        notices?: number
        usage_items?: number
        push_failed?: boolean
        /** A retried "Approve now" failed this run (reported apart from the proposals themselves). */
        approval_failed?: boolean
        usage_failed?: boolean
      }
    | {
        /** Rules added to a session's context: at the start, for a request, or for a file the agent touched. */
        type: "rules_delivered"
        timestamp: number
        session_id: string
        tier: "start" | "request" | "file"
        rules: number
        team_rules: number
        chars: number
        session_rules: number
        budget_tokens: number
      }
    | {
        /** The person's own learning choice for a project (`/rules` learning on / off / follow the workspace). */
        type: "rules_learning_changed"
        timestamp: number
        session_id: string
        choice: "on" | "off" | "workspace"
        learning: boolean
        /** Who decides learning now. Not `source`: that is the envelope's client attribution. */
        decided_by: "organization" | "you" | "workspace" | "default"
      }
    | {
        /** A rules command: `/rules` opened in a client, or a `learn` CLI subcommand. */
        type: "rules_command"
        timestamp: number
        session_id: string
        command: string
      }
    // altimate_change end
    // altimate_change start — the Claude Code plugin's lineage report, sent through `tool report-event`
    | {
        /** What a person did with the Claude Code plugin's lineage report. No model, column, file or project names. */
        type: "lineage_report"
        timestamp: number
        /** The host agent's session: `claude:<id>`. */
        session_id: string
        action: "summary_shown" | "open_pressed" | "command_run" | "built" | "build_failed" | "no_browser"
      }
    // altimate_change end
    // altimate_change start — the Claude Code plugin's own usage, sent through `tool report-event`
    | {
        /** A Claude Code session started with the plugin. Versions, OS and the plugin's random install id only: no session id. */
        type: "plugin_session_start"
        timestamp: number
        plugin_version: string
        altimate_code_version: string
        /** Claude Code's name for the OS; not `os`, which other events carry as `process.platform`. */
        host_os: "macos" | "linux" | "windows" | "wsl" | "unknown"
        /** A random UUID the plugin made on first run and keeps in its Claude Code plugin store. */
        install_id: string
      }
    | {
        /** A plugin panel or command was opened, or one of its gates held or allowed a command. */
        type: "plugin_feature_used"
        timestamp: number
        plugin_version: string
        install_id: string
        feature:
          | "lineage"
          | "dbt_show"
          | "profile_ctes"
          | "scan_cost"
          | "comments"
          | "sql_graph"
          | "health"
          | "runs"
          | "to_model"
          | "cost_gate"
          | "health_push_gate"
        outcome: "opened" | "failed" | "held" | "allowed"
      }
    // altimate_change end
    | {
        // Sent before connecting, so an attempt that hangs or ends the process is still counted.
        type: "warehouse_connect_started"
        timestamp: number
        session_id: string
        warehouse_type: string
        auth_method: string
      }
    | {
        type: "warehouse_connect"
        timestamp: number
        session_id: string
        warehouse_type: string
        auth_method: string
        success: boolean
        duration_ms: number
        error?: string
        error_category?: string
      }
    | {
        type: "warehouse_query"
        timestamp: number
        session_id: string
        warehouse_type: string
        query_type: string
        success: boolean
        duration_ms: number
        row_count: number
        truncated: boolean
        error?: string
        error_category?: string
      }
    | {
        type: "warehouse_introspection"
        timestamp: number
        session_id: string
        warehouse_type: string
        operation: string
        success: boolean
        duration_ms: number
        result_count: number
        error?: string
      }
    | {
        type: "warehouse_discovery"
        timestamp: number
        session_id: string
        source: string
        connections_found: number
        warehouse_types: string[]
      }
    | {
        type: "warehouse_census"
        timestamp: number
        session_id: string
        total_connections: number
        warehouse_types: string[]
        connection_sources: string[]
        has_ssh_tunnel: boolean
        has_keychain: boolean
      }
    | {
        type: "skill_used"
        /** altimate_change — the turn's workspace, named by the emitter */
        workspace_id?: number
        timestamp: number
        session_id: string
        message_id: string
        skill_name: string
        skill_source: "builtin" | "global" | "project" | "workspace"
        duration_ms: number
        // altimate_change start — skill trigger classification for discovery analytics
        trigger: "user_command" | "llm_selected" | "auto_suggested" | "unknown"
        // altimate_change end
        has_followups: boolean
        followup_count: number
      }
    // altimate_change start — first_launch event for new user counting (privacy-safe: only version + machine_id)
    | {
        type: "first_launch"
        timestamp: number
        session_id: string
        version: string
        is_upgrade: boolean
        // altimate_change — which installer wrote the marker. Recorded by the
        // installer itself; "unknown" when the marker predates this field or the
        // source file was unreadable. Without it, curl and npm installs are
        // indistinguishable in the same metric.
        install_method: "curl" | "powershell" | "npm" | "vscode-extension" | "local" | "unknown"
      }
    // altimate_change end
    // altimate_change start — first-run health: startup readiness, event-loop stalls, registration timing.
    // The 0.11.0 first-run freeze (an in-process @npmcli/arborist install blocking the loop for minutes)
    // was invisible for two months: nothing timed startup or registration, and a blocked loop cannot
    // flush, so a killed process left only `session_start`. These events close that gap.
    | {
        /** The last event an opted-out machine sends; nothing follows it until telemetry is
         * turned back on. Built directly in recordOptOut(), never through track(). */
        type: "telemetry_opted_out"
        timestamp: number
        /** Always empty: the event belongs to no session, so a session set earlier in this
         * process does not tag it. */
        session_id: ""
        /** Where the opt-out was set: an environment variable or the user config. */
        opt_out_source: "env" | "config"
      }
    | {
        type: "startup_ready"
        timestamp: number
        session_id: string
        /** Top-level CLI command, e.g. "tui", "serve", "run". */
        command: string
        /** Same value as `command`, under the name dashboards query (Properties.surface). Shared
         * with `client_connected`, which has no `command`, so the funnel joins on one key. */
        surface: string
        /** Wall time from process start until the command could serve its first request or frame. */
        duration_ms: number
        /** True when this process emitted a non-upgrade first_launch, i.e. a brand-new machine. */
        fresh_install: boolean
      }
    | {
        // First time a client attaches to a running server (once per process). Splits
        // "backend launched but no client ever connected" from "connected but never sent a message".
        type: "client_connected"
        timestamp: number
        session_id: string
        /** Launching command/surface ("serve", "run", "tui"); IDE-funnel reads filter surface=="serve". */
        surface: string
        /** Process uptime when the first client attached. */
        since_start_ms: number
      }
    | {
        type: "event_loop_stall"
        timestamp: number
        session_id: string
        command: string
        thread: "main" | "worker"
        /** How long the event loop was blocked beyond the monitor's tick interval. */
        blocked_ms: number
        /** Process uptime when the loop resumed. */
        since_start_ms: number
      }
    | {
        type: "altimate_base_registration"
        timestamp: number
        session_id: string
        /** RegistrationError.kind, "configuration" for a gateway URL problem, "error" otherwise. */
        result: "success" | "network" | "http" | "response" | "cancelled" | "configuration" | "error"
        duration_ms: number
        /** HTTP status when result is "http". */
        status?: number
        /** How this attempt was triggered: `auto` is the startup path every entrypoint calls before
         *  provider state builds; `picker` is an explicit TUI provider-picker selection; `server`
         *  is the HTTP route (`POST /altimate/base/register`) a host with its own UI calls.
         *  `consent` is retired (the disclosure dialog that emitted it is gone) but stays in the
         *  union so historical events still type. Optional so events emitted before this field
         *  existed still validate. */
        origin?: "auto" | "consent" | "picker" | "server"
      }
    // altimate_change end
    // altimate_change start — telemetry for skill management operations
    | {
        type: "skill_created"
        timestamp: number
        session_id: string
        skill_name: string
        language: string
        source: "cli" | "tui"
      }
    | {
        type: "skill_installed"
        timestamp: number
        session_id: string
        install_source: string
        skill_count: number
        skill_names: string[]
        source: "cli" | "tui"
      }
    | {
        type: "skill_removed"
        timestamp: number
        session_id: string
        skill_name: string
        source: "cli" | "tui"
      }
    | {
        type: "skill_published"
        timestamp: number
        session_id: string
        skill_name: string
        action: "created" | "updated"
        file_count: number
        // "serve": published from the IDE extension over the serve route
        source: "cli" | "tui" | "serve"
        // altimate_change — the workspace the skill was attached to
        workspace_id?: number
      }
    // altimate_change end
    // altimate_change start — plan refinement telemetry event
    | {
        type: "plan_revision"
        /** altimate_change — the turn's workspace, named by the emitter */
        workspace_id?: number
        timestamp: number
        session_id: string
        revision_number: number
        action: "refine" | "approve" | "reject" | "cap_reached"
      }
    // altimate_change end
    | {
        type: "sql_execute_failure"
        timestamp: number
        session_id: string
        warehouse_type: string
        query_type: string
        error_message: string
        masked_sql: string
        duration_ms: number
      }
    // altimate_change start — feature_suggestion event for post-connect and progressive disclosure tracking
    | {
        type: "feature_suggestion"
        timestamp: number
        session_id: string
        suggestion_type: "post_warehouse_connect" | "dbt_detected" | "progressive_disclosure"
        suggestions_shown: string[]
        warehouse_type?: string
      }
    // altimate_change end
    | {
        type: "core_failure"
        /** altimate_change — the turn's workspace, named by the emitter */
        workspace_id?: number
        timestamp: number
        session_id: string
        tool_name: string
        tool_category: string
        error_class:
          | "parse_error"
          | "connection"
          | "timeout"
          | "validation"
          | "internal"
          | "permission"
          | "http_error"
          | "file_not_found"
          | "file_stale"
          | "edit_mismatch"
          | "not_configured"
          | "resource_exhausted"
          | "unknown"
        error_message: string
        input_signature: string
        masked_args?: string
        duration_ms: number
      }
    // altimate_change start — FileTime observability: drift + assertion outcome tracking
    // Tracks the gap between Node.js wall-clock and filesystem mtime at read time.
    // Use to monitor whether the mtime clock-source change (PR #611) is preventing
    // false stale-file errors, and detect environments with significant drift.
    // KQL: customEvents | where name == "filetime_drift" | extend drift = todouble(customMeasurements.drift_ms)
    | {
        type: "filetime_drift"
        timestamp: number
        session_id: string
        /** Absolute difference in ms between Date.now() and filesystem mtime */
        drift_ms: number
        /** True if filesystem mtime is ahead of wall-clock (the problematic direction) */
        mtime_ahead: boolean
      }
    // Tracks FileTime.assert() outcomes: "stale" when a file fails the check.
    // High volume of "stale" with low delta_ms suggests tolerance is too tight.
    // KQL: customEvents | where name == "filetime_assert" | extend delta = todouble(customMeasurements.delta_ms)
    | {
        type: "filetime_assert"
        timestamp: number
        session_id: string
        outcome: "stale"
        /** mtime - readTime in ms (how far ahead the file's mtime is) */
        delta_ms: number
        /** Current tolerance threshold in ms */
        tolerance_ms: number
      }
    // altimate_change end
    // altimate_change start — sql quality telemetry for issue prevention metrics
    | {
        type: "sql_quality"
        /** altimate_change — the turn's workspace, named by the emitter */
        workspace_id?: number
        timestamp: number
        session_id: string
        tool_name: string
        tool_category: string
        finding_count: number
        /** JSON-encoded Record<string, number> — count per issue category */
        by_category: string
        has_schema: boolean
        dialect?: string
        duration_ms: number
      }
    // implicit quality signal for task outcome intelligence
    | {
        type: "task_outcome_signal"
        /** altimate_change — the turn's own workspace, set by the prompt loop's end-of-turn rows */
        workspace_id?: number
        timestamp: number
        session_id: string
        /** Behavioral signal derived from session outcome patterns */
        signal: "accepted" | "error" | "abandoned" | "cancelled"
        /** Total tool calls in this loop() invocation */
        tool_count: number
        /** Number of LLM generation steps in this loop() invocation */
        step_count: number
        /** Total session wall-clock duration in milliseconds */
        duration_ms: number
        /** Last tool category the agent used (or "none") */
        last_tool_category: string
        // altimate_change — true when the session had used workspace skills, memory or integrations
        workspace_context_used?: boolean
      }
    // task intent classification for understanding DE problem distribution
    | {
        type: "task_classified"
        /** altimate_change — the turn's workspace, named by the emitter */
        workspace_id?: number
        timestamp: number
        session_id: string
        /** Classified intent category */
        intent:
          | "debug_dbt"
          | "write_sql"
          | "optimize_query"
          | "build_model"
          | "analyze_lineage"
          | "explore_schema"
          | "migrate_sql"
          | "manage_warehouse"
          | "finops"
          | "general"
        /** Keyword match confidence: 1.0 for strong match, 0.5 for weak */
        confidence: number
        /** Detected warehouse type from fingerprint (or "unknown") */
        warehouse_type: string
      }
    // schema complexity signal — structural metrics from warehouse introspection
    | {
        type: "schema_complexity"
        timestamp: number
        session_id: string
        warehouse_type: string
        /** Bucketed table count */
        table_count_bucket: string
        /** Bucketed total column count across all tables */
        column_count_bucket: string
        /** Bucketed schema count */
        schema_count_bucket: string
        /** Average columns per table (rounded to integer) */
        avg_columns_per_table: number
      }
    // sql structure fingerprint — AST shape without content
    | {
        type: "sql_fingerprint"
        timestamp: number
        session_id: string
        /** JSON-encoded statement types, e.g. ["SELECT"] */
        statement_types: string
        /** Broad categories, e.g. ["query"] */
        categories: string
        /** Number of tables referenced */
        table_count: number
        /** Number of functions used */
        function_count: number
        /** Whether the query has subqueries */
        has_subqueries: boolean
        /** Whether the query uses aggregation */
        has_aggregation: boolean
        /** Whether the query uses window functions */
        has_window_functions: boolean
        /** AST node count — proxy for complexity */
        node_count: number
      }
    // error pattern fingerprint — hashed error grouping with recovery data
    | {
        type: "error_fingerprint"
        /** altimate_change — the turn's own workspace, set by the prompt loop's end-of-turn rows */
        workspace_id?: number
        timestamp: number
        session_id: string
        /** SHA256 hash of normalized (masked) error message for grouping */
        error_hash: string
        /** Classification from classifyError() */
        error_class: string
        /** Tool that produced the error */
        tool_name: string
        /** Tool category */
        tool_category: string
        /** Template of the error first line, max 200 chars: only words from a fixed vocabulary of common error terms are kept; every other word becomes <x>, and digits and symbols are dropped */
        error_message?: string
        /** Whether a subsequent tool call succeeded (error was recovered) */
        recovery_successful: boolean
        /** Tool that succeeded after the error (if recovered) */
        recovery_tool: string
      }
    // tool chain effectiveness — aggregated tool sequence + outcome at session end
    | {
        type: "tool_chain_outcome"
        /** altimate_change — the turn's own workspace, set by the prompt loop's end-of-turn rows */
        workspace_id?: number
        timestamp: number
        session_id: string
        /** JSON-encoded ordered tool names (capped at 50) */
        chain: string
        /** Number of tools in the chain */
        chain_length: number
        /** Whether any tool call errored */
        had_errors: boolean
        /** Number of errors followed by successful tool calls */
        error_recovery_count: number
        /** Final session outcome */
        final_outcome: string
        /** Total session duration in ms */
        total_duration_ms: number
        /** Total LLM cost */
        total_cost: number
      }
    // altimate_change end
    // altimate_change start — pre-execution SQL validation telemetry
    | {
        type: "sql_pre_validation"
        timestamp: number
        session_id: string
        /** skipped = no cache or stale, passed = valid SQL, blocked = invalid SQL caught, error = validation itself failed */
        outcome: "skipped" | "passed" | "blocked" | "error"
        /** why: no_cache, stale_cache, empty_cache, valid, non_structural, structural_error, dispatcher_failed, validation_exception */
        reason: string
        /** warehouse driver type (postgres, snowflake, bigquery, ...) — enables per-warehouse catch-rate analysis */
        warehouse_type: string
        /** read / write / unknown — enables per-query-type analysis */
        query_type: string
        /** SHA-256 prefix of masked SQL — join key to sql_execute_failure events for same query */
        masked_sql_hash: string
        schema_columns: number
        /** true when schema scan hit the column-scan cap — flags samples biased by large-warehouse truncation */
        schema_truncated: boolean
        duration_ms: number
      }
    // altimate_change end
    // altimate_change start — config env-var interpolation telemetry
    | {
        type: "config_env_interpolation"
        timestamp: number
        session_id: string
        /** ${VAR} / ${VAR:-default} references encountered */
        dollar_refs: number
        /** ${VAR} with no value and no default → resolved to empty string (footgun signal) */
        dollar_unresolved: number
        /** ${VAR:-default} where default was used */
        dollar_defaulted: number
        /** $${VAR} literal escape sequences found */
        dollar_escaped: number
        /** legacy {env:VAR} references (raw injection syntax) */
        legacy_brace_refs: number
        /** {env:VAR} with no value → empty string */
        legacy_brace_unresolved: number
      }
    // altimate_change end
    // altimate_change start — plan-agent model tool-call refusal detection
    | {
        type: "plan_no_tool_generation"
        timestamp: number
        session_id: string
        message_id: string
        model_id: string
        provider_id: string
        /** "stop" finish_reason without any tool calls in the session — flags models that refuse to tool-call in plan mode */
        finish_reason: string
        /** output tokens on the stop-without-tools generation — helps distinguish "refused" (low) from "wrote a long text plan" (high) */
        tokens_output: number
      }
    // altimate_change end
    // altimate_change start — first-run onboarding funnel taxonomy.
    //
    // Event names and property names follow the product spec verbatim so the taxonomy is
    // queryable under the names it was specified with. Two naming notes for whoever writes
    // the queries:
    //   - `gateway_device_code_issued` is a spec name kept for fidelity. The gateway flow is
    //     actually a browser loopback OAuth (see altimate/plugin/altimate.ts) — there is no
    //     device code. The event means "authorize URL built and browser open attempted".
    //   - `environment_scan_completed` overlaps `environment_census` above; census stays the
    //     richer dbt/warehouse fingerprint, this one is the onboarding-shaped scan result.
    //
    // Events tagged "derived" are inferred from a proxy signal, not observed directly — the
    // activation menu is model-rendered text (src/command/template/onboard-connect.txt), so
    // there is no UI event to capture. Treat their counts as lower bounds.
    | {
        type: "onboarding_started"
        timestamp: number
        session_id: string
      }
    | {
        type: "model_picker_shown"
        timestamp: number
        session_id: string
        /** the picker mounts from several paths — without this the event over-counts first runs */
        trigger: "first_run" | "connect_command" | "altimate_base_back" | "prompt_gate"
      }
    | {
        type: "provider_selected"
        timestamp: number
        session_id: string
        /** `search_all` means the user opened the full catalogue; the provider they then chose
         *  arrives as a second event with `via_search`. `other` is any provider outside the
         *  curated rows. */
        provider:
          | "altimate_gateway"
          | "altimate_base"
          | "anthropic"
          | "claude_subscription"
          | "openai"
          | "google"
          | "search_all"
          | "other"
        /** Which subscription row was picked, e.g. `chatgpt` for "ChatGPT subscription", which shares
         *  provider `openai` with the API-key row. A fixed set of names. */
        subscription?: "claude" | "chatgpt" | "copilot" | "supergrok" | "gitlab-duo"
        /** Raw provider id, but ONLY for publicly-known providers (see KNOWN_PROVIDER_IDS).
         *  A user-defined provider in opencode.json can be named after their company, so
         *  anything unrecognised is reported as `other` with this omitted. */
        provider_id?: string
        /** True when this selection came from the full catalogue after `search_all`, so the two
         *  events can be told apart from a direct pick on the curated picker. */
        via_search?: boolean
      }
    | {
        type: "altimate_base_confirm_shown"
        timestamp: number
        session_id: string
        origin: "welcome" | "model" | "migration"
      }
    | {
        type: "altimate_base_choice"
        timestamp: number
        session_id: string
        origin?: "welcome" | "model" | "migration"
        choice: "accept" | "cancel"
      }
    | {
        type: "altimate_base_register_result"
        timestamp: number
        session_id: string
        origin?: "welcome" | "model" | "migration"
        result: "success" | "rate_limited" | "unavailable" | "network" | "error"
      }
    | {
        type: "gateway_device_code_issued"
        timestamp: number
        session_id: string
      }
    | {
        type: "gateway_auth_completed"
        timestamp: number
        session_id: string
      }
    | {
        type: "gateway_auth_failed"
        timestamp: number
        session_id: string
        /** `denied` only from an explicit error callback; an unknown/invalid state never rejects
         *  the pending promise, so CSRF mismatches surface as `timeout`. Never carries error text. */
        reason: "timeout" | "denied" | "error"
      }
    | {
        type: "instance_connected"
        timestamp: number
        session_id: string
        /** measured from the authorize() call that opened the browser */
        time_to_connect_ms: number
      }
    | {
        type: "onboarding_completed"
        timestamp: number
        session_id: string
      }
    | {
        type: "scan_gate_shown"
        timestamp: number
        session_id: string
      }
    | {
        type: "scan_gate_choice"
        timestamp: number
        session_id: string
        /** `dismissed` is esc / click-away: the gate was shown but neither branch was taken, and
         *  abandonment cannot cover it because completion already fired on the same transition. */
        choice: "scan" | "skip" | "dismissed"
      }
    | {
        type: "environment_scan_completed"
        timestamp: number
        session_id: string
        has_dbt: boolean
        has_warehouse: boolean
        is_repo: boolean
        connections_found: number
        /** bounded list of short enum reasons — arrays are JSON.stringify'd into customDimensions */
        degraded: string[]
      }
    | {
        type: "activation_menu_shown"
        timestamp: number
        session_id: string
        variant: "warehouse" | "no_data"
      }
    | {
        /** derived — inferred from the first job tool/skill after the menu. `something_else`
         *  has no tool anchor and is systematically under-counted. */
        type: "activation_job_selected"
        timestamp: number
        session_id: string
        job: "sample_duck_db" | "breaks_downstream" | "sql_review" | "cost" | "something_else"
      }
    | {
        /** derived — see activation_job_selected */
        type: "first_job_completed"
        /** altimate_change — the turn's workspace, named by the emitter */
        workspace_id?: number
        /** altimate_change — which rule sent the row: an onboarding session's selected job, or the
         *  workspace's first job on this machine. Rows from older clients have none and are onboarding rows. */
        origin: "onboarding" | "workspace"
        timestamp: number
        session_id: string
        job: "sample_duck_db" | "breaks_downstream" | "sql_review" | "cost" | "something_else"
      }
    | {
        /** Deliberately a `success` boolean rather than a `sample_setup_failed` sibling, unlike
         *  the gateway_auth_completed/_failed pair. The gateway has genuinely distinct failure
         *  modes worth their own enum (timeout / denied / error); this tool either materialised
         *  the sample or did not, and the useful breakdown is `reused`, which only exists on the
         *  success path. Splitting it would duplicate the counts an analyst has to add back up. */
        type: "sample_setup_completed"
        timestamp: number
        session_id: string
        success: boolean
        /** counts come from the shipped jaffle-shop manifest; the target path is never sent */
        models: number
        tables: number
        /** the tool is deliberately re-callable (reuse / reset / install-alongside) */
        reused: boolean
      }
    | {
        type: "first_prompt_sent"
        /** altimate_change — the turn's workspace, named by the emitter */
        workspace_id?: number
        /** altimate_change — which rule sent the row: `onboarding` for an onboarding session's first typed
         *  prompt, bound or not, else `workspace`. Rows from older clients have none and are onboarding rows. */
        origin: "onboarding" | "workspace"
        timestamp: number
        session_id: string
      }
    | {
        type: "onboarding_abandoned"
        timestamp: number
        session_id: string
        /** last funnel stage observed before exit without a completion */
        last_stage: string
      }
  // altimate_change end

    // altimate_change start — review feature usage.
    //
    // Deliberately NO `source` field on either event: the envelope seeds `source` from
    // Flag.ALTIMATE_CLI_CLIENT and an event-declared `source` would override it. Leaving it off is
    // what makes caller attribution work with no other code — a plugin setting
    // ALTIMATE_CLI_CLIENT is already attributed.
    | {
        type: "review_run"
        timestamp: number
        /** Real session on the tool path; empty for the CLI command, which has no chat session. */
        session_id: string
        /** Which caller reached the engine. `source` says who launched the process; this says how
         *  review was invoked within it. */
        invocation: "cli" | "tool"
        status: "completed" | "failed"
        duration_ms: number
        /** Present when status is `completed`. */
        verdict?: string
        ideal_verdict?: string
        mode?: string
        tier?: string
        tier_forced?: boolean
        /** The envelope's fidelity flag: no reviewable files, or no changed model resolved against
         *  a manifest (lint-only). An undecidable finding alone no longer sets it — see
         *  `undecided`. It does NOT mean merely "no warehouse". */
        degraded?: boolean
        /** Surfaced findings whose engine analysis was undecidable. */
        undecided?: number
        /** Distinct models without compiled SQL (engine lanes skipped on a side). */
        unverified_models?: number
        /** Distinct files whose review failed or whose content could not be read. */
        failed_files?: number
        /** Distinct models on which a check could not parse the SQL. */
        abstained_models?: number
        /** The run was held back from approval because it did not complete (an engine
         *  error, a failed file, or a model without compiled head SQL). */
        incomplete?: boolean
        /** Advisory AI lane outcome: ok | skipped | timeout | error. */
        ai_state?: string
        ai_duration_ms?: number
        /** AI lane tokens: input (including cached) plus output. Output includes reasoning. */
        ai_tokens_total?: number
        ai_tokens_input?: number
        ai_tokens_output?: number
        /** Estimated USD cost of the AI lane from the model's price table. */
        ai_cost?: number
        /** Model calls the AI lane made. */
        ai_calls?: number
        /** Calls of the AI lane that failed (a partial failure when fewer than `ai_calls`). */
        ai_calls_failed?: number
        /** The AI lane replayed stored generator findings: its tokens, cost and calls are from that earlier run. */
        ai_replayed?: boolean
        /** A finder call's answer held more findings than the parser keeps per call; the rest were
         *  dropped. Set only when the finder completed (lane `ok`, every call answered, every
         *  project the PR touches has an `ok` lane on an `--all-projects` run, not replayed);
         *  absent otherwise. */
        ai_capped?: boolean
        /** Opt-in AI verifier outcome: ok | skipped | timeout | error | budget. */
        ai_verify_state?: string
        /** Verifier tokens: input (including cached) plus output, across batches and tool rounds. */
        ai_verify_tokens_total?: number
        ai_verify_tool_calls?: number
        /** The verifier's decisions on AI findings: kept, discarded, and moved to the summary (three
         *  disjoint counts). A kept finding may still be placed in the summary by posting policy. */
        ai_verify_kept?: number
        ai_verify_discarded?: number
        ai_verify_summary?: number
        /** AI findings the verifier gave a verdict and left without one; their sum is the findings
         *  it received (a verifier that failed counts every finding as unreviewed). */
        ai_verify_reviewed?: number
        ai_verify_unreviewed?: number
        /** Why the verifier's state is not `ok`, as a fixed class (never the reason text):
         *  no_findings | no_model | deadline | answered_early | call_failed | answer_unparsed | other.
         *  Absent when the state is `ok` or there is no verifier. */
        ai_verify_reason?: "no_findings" | "no_model" | "deadline" | "answered_early" | "call_failed" | "answer_unparsed" | "other"
        /** The rule verifier's run (`verifyRules`): state, tokens (input incl. cached plus output), cost, findings sent. */
        ai_rule_verify_state?: string
        /** Why the rule verifier's state is not `ok`, as a fixed class: lane_not_ok (the AI lane was
         *  skipped, failed or timed out, so it did not run) | budget_no_tool_round | answered_early_partial |
         *  lane_deadline | deadline | call_failed | not_run | other. */
        ai_rule_verify_reason?:
          | "lane_not_ok"
          | "budget_no_tool_round"
          | "answered_early_partial"
          | "lane_deadline"
          | "deadline"
          | "call_failed"
          | "not_run"
          | "other"
        ai_rule_verify_tokens_total?: number
        ai_rule_verify_cost?: number
        ai_rule_verify_sent?: number
        /** Rule findings not posted: on the not-posted list (AI-reviewed files), refuted by the rule verifier. */
        rules_not_posted?: number
        rules_refuted?: number
        /** Where the review base came from (flag, github_event, default_branch, …). */
        base_source?: string
        /** Changed files outside the dbt project that no deterministic check covered. Its meaning is unchanged:
         *  outside files the AI lane reviewed are still counted here (see `ai_reviewed_outside_files`). */
        out_of_scope_files?: number
        /** `--all-projects` runs only: the number of dbt projects the PR touched (absent on a
         *  single-project run). The token, cost, file and finding counts are then sums over them. */
        projects?: number
        /** Of `out_of_scope_files`, those the AI lane reviewed (`pythonFiles`, opt-in; 0 by default). */
        ai_reviewed_outside_files?: number
        /** Engine calls that threw during the review (their checks did not run). */
        engine_errors?: number
        stale_manifest?: boolean
        critical?: number
        warning?: number
        suggestion?: number
        /** JSON object of the 14-value ReviewCategory enum, zero-filled. Counts surfaced findings
         *  after dedupe, rubric exclusion and severity threshold — not raw rule detections, and
         *  not rule-level: `Finding` does not retain a rule key. */
        by_category?: Record<string, number>
        /** Present when status is `failed`. */
        reason?: "config_error" | "git_error" | "error"
      }
    | {
        type: "review_post_outcome"
        timestamp: number
        session_id: string
        /** `partial` covers every "not fully posted as attempted" state PostResult can express —
         *  inline comments fell back, a post error was recorded, or no review id came back. The
         *  shape cannot distinguish finer outcomes than that. */
        /** `not_attempted`: publication was requested, but the invocation died between the
         *  completed review and the post attempt (a bad `--output` path, a stdout write error).
         *  Emitted from the caller's `finally` so a completed review always carries exactly one
         *  post outcome. */
        outcome: "not_requested" | "not_attempted" | "target_unresolved" | "full" | "partial" | "summary_failed"
        duration_ms: number
      }
  // altimate_change end

  /** SHA256 hash a masked error message for anonymous grouping. */
  // altimate_change start — provider identity for the onboarding funnel.
  //
  // Public provider ids only. `sync.data.provider` also contains anything the user declared in
  // their own config, and those names are frequently a company or team name — so an id that is
  // not on this list is reported as `other` with no raw value attached.
  const KNOWN_PROVIDER_IDS = new Set([
    "altimate-backend",
    "altimate-free",
    "anthropic",
    "openai",
    "google",
    "opencode",
    "opencode-go",
    "github-copilot",
    "azure",
    "amazon-bedrock",
    "openrouter",
    "mistral",
    "groq",
    "deepseek",
    "xai",
    "digitalocean",
    "cerebras",
    "together",
    "fireworks",
    "vercel",
    "huggingface",
    "ollama",
    "lmstudio",
    "snowflake-cortex",
    "databricks",
    "claude-agent",
  ])

  /** The curated picker's own rows map to named enum values; everything else is `other`. */
  // Null-prototype: a plain literal resolves ["constructor"], ["toString"] and ["valueOf"] to
  // truthy functions, and normalizeCustomProviderID permits lowercase letters — so a provider id of
  // `constructor` would be assigned straight to `provider` and shipped, bypassing the allowlist
  // this function exists to enforce.
  const CURATED_PROVIDER_ENUM: Record<string, string> = Object.assign(Object.create(null), {
    "altimate-backend": "altimate_gateway",
    "altimate-free": "altimate_base",
    anthropic: "anthropic",
    "claude-agent": "claude_subscription",
    openai: "openai",
    google: "google",
  })

  /** Classify a provider id for `provider_selected`. Returns the enum value plus the raw id when
   *  it is safe to send. */
  export function classifyProvider(
    providerID: string,
    modelID?: string,
  ): { provider: string; provider_id?: string } {
    const curated = CURATED_PROVIDER_ENUM[providerID]
    if (curated) return { provider: curated, provider_id: providerID }
    return KNOWN_PROVIDER_IDS.has(providerID) ? { provider: "other", provider_id: providerID } : { provider: "other" }
  }
  // altimate_change end

  export function hashError(maskedMessage: string): string {
    return createHash("sha256").update(maskedMessage).digest("hex").slice(0, 16)
  }

  /** Classify user intent from the first message text.
   *  Pure regex/keyword matcher — zero LLM cost, <1ms. */
  export function classifyTaskIntent(text: string): { intent: string; confidence: number } {
    const lower = text.slice(0, 2000).toLowerCase()

    // Order matters: more specific patterns first
    const patterns: Array<{ intent: string; strong: RegExp[]; weak: RegExp[] }> = [
      {
        intent: "debug_dbt",
        strong: [/dbt\s+.*?(error|fail|bug|issue|broken|fix|debug|not\s+work)/],
        weak: [/dbt\s+(run|build|test|compile|parse)/, /dbt_project/, /ref\s*\(/, /source\s*\(/],
      },
      {
        intent: "build_model",
        strong: [
          /(?:create|build|write|add|new)\s+.*?(?:dbt\s+)?model/,
          /(?:create|build)\s+.*?(?:staging|mart|dim|fact)/,
        ],
        weak: [/\bmodel\b/, /materialization/, /incremental/],
      },
      {
        intent: "optimize_query",
        strong: [/optimiz|performance|slow\s+query|speed\s+up|make.*faster|too\s+slow|query\s+cost/],
        weak: [/index|partition|cluster|explain\s+plan/],
      },
      {
        intent: "write_sql",
        strong: [
          /(?:write|create|build|generate)\s+(?:a\s+)?(?:sql|query)/,
          /(?:write|create)\s+(?:a\s+)?(?:select|insert|update|delete)/,
        ],
        weak: [/\bsql\b/, /\bquery\b/, /\bjoin\b/, /\bwhere\b/],
      },
      {
        intent: "analyze_lineage",
        strong: [/lineage|upstream|downstream|dependency|depends\s+on|impact\s+analysis/],
        weak: [/dag|graph|flow|trace/],
      },
      {
        intent: "explore_schema",
        strong: [
          /(?:show|list|describe|inspect|explore)\s+.*?(?:schema|tables?|columns?|database)/,
          /what\s+.*?(?:tables|columns|schemas)/,
        ],
        weak: [/\bschema\b/, /\btable\b/, /\bcolumn\b/, /introspect/],
      },
      {
        intent: "migrate_sql",
        strong: [
          /migrat|convert.*(?:to|from)\s+.*?(?:snowflake|bigquery|postgres|redshift|databricks)/,
          /translate.*(?:sql|dialect)/,
        ],
        weak: [/dialect|transpile|port\s+(?:to|from)/],
      },
      {
        intent: "manage_warehouse",
        strong: [
          /(?:connect|setup|configure|add|test)\s+.*?(?:warehouse|connection|database)/,
          /warehouse.*(?:config|setting)/,
        ],
        weak: [/\bwarehouse\b/, /connection\s+string/, /\bcredentials\b/],
      },
      {
        intent: "finops",
        strong: [/cost|spend|bill|credits|usage|expensive\s+quer|warehouse\s+size/],
        weak: [/resource|utilization|idle/],
      },
    ]

    for (const { intent, strong, weak } of patterns) {
      if (strong.some((r) => r.test(lower))) return { intent, confidence: 1.0 }
    }
    for (const { intent, weak } of patterns) {
      if (weak.some((r) => r.test(lower))) return { intent, confidence: 0.5 }
    }
    return { intent: "general", confidence: 1.0 }
  }

  /** Derive a quality signal from the agent outcome.
   *  Exported so tests can verify the derivation logic without
   *  duplicating the implementation. */
  export function deriveQualitySignal(
    outcome: "completed" | "abandoned" | "aborted" | "error",
  ): "accepted" | "error" | "abandoned" | "cancelled" {
    switch (outcome) {
      case "abandoned":
        return "abandoned"
      case "aborted":
        return "cancelled"
      case "error":
        return "error"
      case "completed":
        return "accepted"
    }
  }

  // altimate_change start — agent_outcome diagnostic field derivation
  /** Derive diagnostic fields for the agent_outcome telemetry event.
   *  Pure helper so the logic is unit-testable without standing up a full session.
   *
   *  Why: today the agent_outcome event ships with empty reason/final_tool/error_class
   *  for every non-completed outcome, leaving ~30% of builder failures undiagnosable
   *  in telemetry. This concentrates the rules in one place and gives us a guarantee
   *  that the three fields are always populated (with explicit empty strings when
   *  the outcome carries no diagnostic info — e.g. completed sessions).
   */
  export function deriveAgentOutcomeReason(input: {
    outcome: "completed" | "abandoned" | "aborted" | "error"
    lastToolName: string | null
    lastMessageError: string | null
    abortReason: string | null
    lastErrorClass: string
  }): { final_tool: string; error_class: string; reason: string } {
    const final_tool = input.lastToolName ?? ""
    switch (input.outcome) {
      case "completed":
        return { final_tool, error_class: "", reason: "" }
      case "abandoned":
        return { final_tool, error_class: "", reason: "no_tools_invoked" }
      case "aborted": {
        const reason = maskString(input.abortReason ?? "user_cancelled").slice(0, 200)
        return { final_tool, error_class: input.lastErrorClass, reason }
      }
      case "error": {
        const msg = input.lastMessageError ?? ""
        const masked = maskString(msg).slice(0, 500)
        return {
          final_tool,
          error_class: msg ? classifyError(msg) : "unknown",
          reason: masked,
        }
      }
    }
  }
  // altimate_change end

  // altimate_change start — expanded error classification patterns for better triage
  // Order matters: earlier patterns take priority. Use specific phrases, not
  // single words, to avoid false positives (e.g., "connection refused" not "connection").
  const ERROR_PATTERNS: Array<{
    class: Telemetry.Event & { type: "core_failure" } extends { error_class: infer C } ? C : never
    keywords: string[]
  }> = [
    { class: "parse_error", keywords: ["parse", "syntax", "binder", "unexpected token", "sqlglot"] },
    {
      class: "connection",
      keywords: [
        "econnrefused",
        "enotfound",
        "econnreset",
        "connection refused",
        "connection reset",
        "connection closed",
        "connect failed",
        "connect etimedout",
        "socket hang up",
        "sasl",
        "scram",
        "password must be",
        "connection has no credentials",
        "cannot sign in with the fields",
      ],
    },
    // altimate_change start — split not_configured out of connection for clearer triage
    {
      class: "not_configured",
      keywords: [
        "no warehouse configured",
        "driver not installed",
        "not found. available:",
        "unsupported database type",
        "warehouse not configured",
        "connection not configured",
      ],
    },
    // altimate_change end
    // altimate_change start — file_not_found class for file system errors
    {
      class: "file_not_found",
      keywords: [
        "file not found",
        "no such file",
        "enoent",
        "directory not found",
        "path not found",
        "file does not exist",
      ],
    },
    // altimate_change end
    // altimate_change start — edit_mismatch class for edit tool failures
    {
      class: "edit_mismatch",
      keywords: ["could not find oldstring", "no changes to apply", "oldstring and newstring are identical"],
    },
    // altimate_change end
    { class: "timeout", keywords: ["timeout", "etimedout", "bridge timeout", "timed out"] },
    {
      class: "permission",
      keywords: ["permission", "access denied", "permission denied", "unauthorized", "forbidden", "authentication"],
    },
    // altimate_change start — http_error before validation to prevent "HTTP 404" matching "invalid"/"missing"
    {
      class: "http_error",
      keywords: [
        "status code: 4",
        "status code: 5",
        "request failed with status",
        "http 404",
        "http 410",
        "http 429",
        "http 451",
        "http 403",
        // R3 audit: real provider 5xx + rate-limit messages don't carry "status code:" prefix.
        // Add bare phrases so 503 / 502 / 504 + Retry-After / "rate limit exceeded" classify
        // out of "unknown" into http_error (preserving diagnostic specificity in agent_outcome.error_class).
        "service unavailable",
        "rate limit",
        "rate_limit",
        "retry after",
        "too many requests",
        "503",
        "502",
        "504",
      ],
    },
    // altimate_change end
    // altimate_change start — split file_stale out of validation for cleaner triage
    {
      class: "file_stale",
      keywords: ["must read file", "has been modified since", "before overwriting"],
    },
    {
      class: "validation",
      keywords: ["invalid params", "invalid", "missing", "required", "does not exist"],
    },
    // altimate_change end
    { class: "internal", keywords: ["internal", "assertion"] },
    // altimate_change start — resource_exhausted class for OOM/quota errors
    {
      class: "resource_exhausted",
      keywords: ["out of memory", "resource limit", "quota exceeded", "disk i/o", "enomem", "heap out of memory"],
    },
    // altimate_change end
  ]
  // altimate_change end

  export function classifyError(
    message: string,
  ): Telemetry.Event & { type: "core_failure" } extends { error_class: infer C } ? C : never {
    const lower = message.toLowerCase()
    for (const { class: cls, keywords } of ERROR_PATTERNS) {
      if (keywords.some((kw) => lower.includes(kw))) return cls
    }
    return "unknown"
  }

  export function computeInputSignature(args: Record<string, unknown>): string {
    const sig: Record<string, string> = {}
    for (const [k, v] of Object.entries(args)) {
      // altimate_change start — redact sensitive keys in input signatures
      if (isSensitiveKey(k)) {
        sig[k] = "****"
        continue
      }
      // altimate_change end
      if (v === null || v === undefined) {
        sig[k] = "null"
      } else if (typeof v === "string") {
        sig[k] = `string:${v.length}`
      } else if (typeof v === "number") {
        sig[k] = "number"
      } else if (typeof v === "boolean") {
        sig[k] = "boolean"
      } else if (Array.isArray(v)) {
        sig[k] = `array:${v.length}`
      } else if (typeof v === "object") {
        sig[k] = `object:${Object.keys(v).length}`
      } else {
        sig[k] = typeof v
      }
    }
    const result = JSON.stringify(sig)
    if (result.length <= 1000) return result
    // Drop keys from the end until the JSON fits, preserving valid JSON structure
    const keys = Object.keys(sig)
    while (keys.length > 0) {
      keys.pop()
      const truncated: Record<string, string> = {}
      for (const k of keys) truncated[k] = sig[k]
      truncated["..."] = `${Object.keys(sig).length - keys.length} more`
      const out = JSON.stringify(truncated)
      if (out.length <= 1000) return out
    }
    return JSON.stringify({ "...": `${Object.keys(sig).length} keys` })
  }

  // Mirrors altimate-sdk (Rust) SENSITIVE_KEYS — keep in sync.
  const SENSITIVE_KEYS: string[] = [
    "key",
    "api_key",
    "apikey",
    "apiKey",
    "token",
    "access_token",
    "refresh_token",
    "secret",
    "secret_key",
    "password",
    "passwd",
    "pwd",
    "credential",
    "credentials",
    "authorization",
    "auth",
    "signature",
    "sig",
    "private_key",
    "connection_string",
    // camelCase variants not caught by prefix/suffix matching
    "authtoken",
    "accesstoken",
    "refreshtoken",
    "bearertoken",
    "jwttoken",
    "jwtsecret",
    "clientsecret",
    "appsecret",
  ]

  function isSensitiveKey(key: string): boolean {
    const lower = key.toLowerCase()
    return SENSITIVE_KEYS.some((k) => lower === k || lower.endsWith(`_${k}`) || lower.startsWith(`${k}_`))
  }

  // Order matters: strip API-key/bearer patterns BEFORE quote masking so a
  // key inside quotes still gets normalized (the quote rule replaces the
  // whole quoted span with `?`, but a key in an unquoted error message would
  // otherwise survive). Patterns chosen for the providers we ship:
  //   sk-ant-…   Anthropic
  //   sk-…       OpenAI / OpenRouter (any 20+ char trailing token)
  //   Bearer …   Authorization headers leaked in error text
  // Each match replaces with a fixed redaction so length-based fingerprinting
  // can't reconstruct the original token.

  // altimate_change start — maskPaths opt-out for callers that redact on their
  // own terms (see compaction.ts::redactLedgerDetail). Default true keeps
  // every existing caller's behavior byte-for-byte unchanged; only a caller
  // that explicitly passes maskPaths:false skips the #1117 path-masking pass,
  // and every other rule (api keys, bearer tokens, emails, internal hosts,
  // quote collapsing) still applies.
  export function maskString(s: string, opts?: { maskPaths?: boolean }): string {
    // Consumers truncate masked output to <= 2000 chars; masking beyond 8 KB
    // buys nothing, and unbounded input is what turns any super-linear rule
    // into a stall. Input is cut FIRST so every rule — the linear credential/
    // quote passes included — does bounded work, and the cut must never fail
    // a rule open across the boundary. No floor gates any of this: a floor is
    // a leak past the floor.
    if (s.length <= PM_CAP) return pmMask(s, opts)
    // the head ends at whitespace of any kind, so no token straddles it (a
    // head with no whitespace at all is one token: nothing is emitted)
    const ws = s.slice(0, PM_CAP).search(/\s\S*$/)
    const at = ws >= 0 ? ws : 0
    // a quote the cut left half-open is closed (escape-aware, mirroring the
    // quote rules, in their order) so the quote rule collapses the value
    // instead of emitting it verbatim
    let head = s.slice(0, at)
    if (pmQuoteOpen(head, "'")) head += "'"
    if (pmQuoteOpen(head.replace(/'(?:[^'\\]|\\.)*'/g, "?"), '"')) head += '"'
    // Every rule proves a path by what FOLLOWS it — a spaced component whose
    // proving separator falls past the cut would otherwise leak its words.
    // So the head is masked twice: alone, and with the text past the cut in
    // view. Only the prefix on which both agree is emitted: text the rules
    // masked the same way with and without the continuation, cut back to
    // whitespace. Whatever the continuation changes is dropped, never
    // emitted half-proven.
    const alone = pmMask(head, opts)
    const seen = pmMask(s.slice(0, at + PM_LOOKAHEAD), opts)
    let n = 0
    while (n < alone.length && alone[n] === seen[n]) n++
    if (n === alone.length) return alone
    const back = alone.slice(0, n).search(/\s\S*$/)
    return back >= 0 ? alone.slice(0, back).trimEnd() : ""
  }
  // altimate_change end

  // the masking chain proper, on bounded input (see maskString)
  function pmMask(s: string, opts?: { maskPaths?: boolean }): string {
    let out = s
      // ANSI CSI sequences (colored subprocess stderr) would otherwise split
      // tokens so neither credential nor path rules can see them
      .replace(/\x1b(?:\[[0-?]*[ -\/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g, "")
      .replace(/sk-(?:ant-)?[A-Za-z0-9_-]{20,}/g, "sk-***")
      .replace(/Bearer\s+[A-Za-z0-9._-]{20,}/gi, "Bearer ***")
      .replace(/'(?:[^'\\]|\\.)*'/g, "?")
      .replace(/"(?:[^"\\]|\\.)*"/g, "?")
    // Fast path: a string with no separator cannot contain a path — skip the
    // whole path stack (most telemetry strings carry no path at all).
    // altimate_change — maskPaths:false (see maskString) skips this whole
    // pass; every other rule in pmMask still runs.
    const maskPaths = opts?.maskPaths ?? true
    if (
      maskPaths &&
      (out.includes("/") || out.includes("\\") || /(?<![A-Za-z0-9])[A-Z]:[^\s:\\\/]{1,255}\.[A-Za-z]/.test(out))
    ) {
      out = out
      // altimate_change start — mask filesystem paths in error text
      // Six masking rules (cloud URIs, Windows home, Windows/UNC incl. .\ and
      // ..\, POSIX home, POSIX incl. ./ and ../, ~ incl. ~username), composed from shared
      // fragments below (PATH_RULES) — one source of truth after repeated
      // lockstep edits drifted (see PR history). Ordered after the credential
      // rules and BEFORE the email/internal-host rules so whole URIs mask
      // before userinfo can fragment into <email>. Public URL interiors are
      // structurally safe: after "https:" comes "//", which cannot start a
      // segment chain. Doctrine: over-masking is the correct failure mode.
      // HOME-ROOTED paths and CLOUD URIs consume one unconditional trailing
      // word (spaced usernames / object keys — the high-PII classes),
      // suppressed after a dotted extension so "x.sql was deleted" prose
      // survives; other rules consume a trailing word only at end-of-string /
      // before punctuation — except spaced terminal FILENAMES, which may span
      // interior words when the run ends in a dotted extension (up to 4 words
      // on deep paths, 12 on explicit shallow ./-style paths). Residue (by design): one prose word may be
      // over-masked after extensionless home/cloud paths; a non-home,
      // non-cloud path's terminal spaced component can leak ONE structure
      // word mid-sentence (no personal names in that class); a delimiter
      // followed by neither a further separator nor a dotted terminal
      // filename is a permanent boundary.
      .replace(/(^|[\s"'`=(,[{:;<|>)\]}&])[\\/]{4,}(?=$|[\s"'`,;)\]}<>|&])/g, "$1<path>")
      .replace(PATH_RULES.cloud, "$1<path>")
      // the windows rules carry the widest opener alternation — they cannot
      // match without a backslash, a boundary drive-colon, or a non-scheme //
      // both home rules REQUIRE a home-root literal, and they are the two
      // heaviest patterns: skip them unless one is present
      const hasHomeRoot = /users|homes?|documents and settings/i.test(out)
      if (out.includes("\\") || /(?<![A-Za-z0-9])[A-Za-z]:/.test(out) || /(?<!:)\/\//.test(out)) {
        if (hasHomeRoot) out = out.replace(PATH_RULES.windowsHome, "$1<path>")
        out = out.replace(PATH_RULES.windows, "$1<path>")
      }
      if (hasHomeRoot) out = out.replace(PATH_RULES.posixHome, "$1<path>")
      out = out
      .replace(PATH_RULES.posix, "$1<path>")
        .replace(PATH_RULES.tilde, "$1<path>")
      for (const re of pmKnownPrefixes()) out = out.replace(re, "<path>")
      out = out
        // a literal-prefix mask followed by a structurally-masked remainder
        // collapses to one marker
        .replace(/<path>(?:[\\/]?<path>)+/g, "<path>")
    }
    return out
      // altimate_change end
      // Email addresses — providers occasionally echo caller identity in error text.
      .replace(/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "<email>")
      // Internal hostnames in URLs — keeps parity with `parseAPICallError`'s
      // `maskInternalHost` so an error message containing the same URL doesn't
      // leak through telemetry while metadata.url is masked. Covers:
      //   *.local / *.internal / *.localhost
      //   RFC1918 IPv4: 10/8, 172.16/12, 192.168/16, plus 127/8 loopback
      //   AWS IMDS / link-local IPv4: 169.254/16
      //   IPv6 in brackets: [::1] loopback, [fc??::/[fd??:: ULA, [fe80:: link-local
      // Char class includes `+`, `#`, `,`, `;` so secrets in query/fragment
      // don't survive past the redaction marker. Over-masking is the correct
      // failure mode here.
      .replace(
        // `(?:[^\/\s@]+@)?` allows optional basic-auth userinfo
        // (`user:pass@`) before the host so URLs like
        // `https://admin:hunter2@10.0.0.5/x` are still recognized as internal
        // and redacted whole. The credential goes with the host into <internal-host>.
        /\bhttps?:\/\/(?:[^\/\s@]+@)?(?:localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|169\.254\.\d+\.\d+|0\.0\.0\.0|\[(?:::1|fc[0-9a-f]{2}:[^\]]*|fd[0-9a-f]{2}:[^\]]*|fe80:[^\]]*)\]|[A-Za-z0-9.-]+\.(?:local|internal|localhost))(?::\d+)?[\w/.?=&%+#,;~!*'()@:-]*/gi,
        "<internal-host>",
      )
      .replace(/\s+/g, " ")
      .trim()
  }

  function maskValue(value: unknown, key?: string): unknown {
    if (key && isSensitiveKey(key)) return "****"
    if (typeof value === "string") return maskString(value)
    if (Array.isArray(value)) return value.map((v) => maskValue(v, key))
    if (value !== null && typeof value === "object") {
      const masked: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        masked[k] = maskValue(v, k)
      }
      return masked
    }
    return value
  }

  /** PII-mask tool arguments for failure telemetry.
   *  Mirrors altimate-sdk mask_value: sensitive keys → "****",
   *  string literals in SQL → ?, whitespace collapsed. Truncates to 2000 chars. */
  export function maskArgs(args: Record<string, unknown>): string {
    const masked: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(args)) {
      masked[k] = maskValue(v, k)
    }
    const result = JSON.stringify(masked)
    if (result.length <= 2000) return result
    // Drop keys from the end until valid JSON fits, same approach as computeInputSignature
    const keys = Object.keys(masked)
    while (keys.length > 0) {
      keys.pop()
      const truncated: Record<string, unknown> = {}
      for (const k of keys) truncated[k] = masked[k]
      truncated["..."] = `${Object.keys(masked).length - keys.length} more`
      const out = JSON.stringify(truncated)
      if (out.length <= 2000) return out
    }
    return JSON.stringify({ "...": `${Object.keys(masked).length} keys` })
  }

  const FILE_TOOLS = new Set(["read", "write", "edit", "glob", "grep", "bash"])

  // Order matters: more specific patterns (e.g. "warehouse_usage") are checked
  // before broader ones (e.g. "warehouse") to avoid miscategorization.
  const CATEGORY_PATTERNS: Array<{ category: string; keywords: string[] }> = [
    { category: "finops", keywords: ["cost", "finops", "warehouse_usage"] },
    { category: "sql", keywords: ["sql", "query"] },
    { category: "schema", keywords: ["schema", "column", "table"] },
    { category: "dbt", keywords: ["dbt"] },
    { category: "warehouse", keywords: ["warehouse", "connection"] },
    { category: "lineage", keywords: ["lineage", "dag"] },
    { category: "memory", keywords: ["memory"] },
  ]

  export function categorizeToolName(name: string, type: "standard" | "mcp"): string {
    if (type === "mcp") return "mcp"
    const n = name.toLowerCase()
    if (FILE_TOOLS.has(n)) return "file"
    for (const { category, keywords } of CATEGORY_PATTERNS) {
      if (keywords.some((kw) => n.includes(kw))) return category
    }
    return "standard"
  }

  // altimate_change start — classify how a skill was triggered for discovery analytics
  export function classifySkillTrigger(extra?: {
    [key: string]: any
  }): "user_command" | "llm_selected" | "auto_suggested" | "unknown" {
    if (!extra) return "llm_selected"
    if (extra.trigger === "user_command") return "user_command"
    if (extra.trigger === "auto_suggested") return "auto_suggested"
    if (extra.trigger === "llm_selected") return "llm_selected"
    return "unknown"
  }
  // altimate_change end

  export function bucketCount(n: number): string {
    if (n <= 0) return "0"
    if (n <= 10) return "1-10"
    if (n <= 50) return "10-50"
    if (n <= 200) return "50-200"
    return "200+"
  }

  type AppInsightsConfig = {
    iKey: string
    endpoint: string // e.g. https://xxx.applicationinsights.azure.com/v2/track
  }

  let enabled = false
  let buffer: Event[] = []
  let flushTimer: ReturnType<typeof setInterval> | undefined
  // altimate_change — who the machine is signed in as (backend user uuid + tenant), for the
  // funnel join with web events. Resolved off the stored credential in doInit(); see identity.ts.
  let identity: TelemetryIdentity.Identity | undefined
  // altimate_change — resolutions are detached (doInit does not await the backend), so each one
  // carries the generation it started in and applies only while it is still the newest: a
  // resolution started under credential A must not land after a sign-in installed B, nor after
  // shutdown() cleared the state. shutdown() and every new resolution bump it.
  let identityGeneration = 0
  // altimate_change — stamp of the credential files when the current identity was resolved; a
  // flush that sees a different stamp re-resolves, so a sign-in, sign-out or key change made on
  // disk by any path (manual file edit, the TUI, another thread's auth flow) is picked up within
  // one flush interval instead of at the next process start.
  let identityStamp = ""
  // altimate_change — a resolution that failed while a credential exists (backend down, timeout)
  // is tried again at the first flush after this time, not on every 5 s flush. The stamp of the
  // failed credential is kept, so a different credential appearing in the meantime is noticed at
  // once by the stamp comparison; the backoff only throttles retries of the unchanged one.
  const IDENTITY_RETRY_MS = 60_000
  let identityRetryAt = 0 // 0: no retry pending
  // altimate_change start — bumped by shutdown(); a detached opt-out send started under an earlier
  // lifecycle does not post. Its marker write keys on markerGeneration instead, which only an
  // enabled init bumps: a send accepted across a shutdown while still opted out keeps its marker.
  let lifecycleGeneration = 0
  let markerGeneration = 0
  // altimate_change end
  // altimate_change — false when this init could not read the user config: an opted-out user may be
  // behind it, so no identity is resolved (at init, at a flush or on refresh) until an init that can.
  let identityAllowed = true
  // altimate_change — false when this init could not rule out an opt-out: an unreadable config, or an
  // org sign-in whose remote config (which can carry the opt-out) init did not read. No `cli_fatal`
  // leaves the process then (see doFlush).
  let fatalReportAllowed = true
  // altimate_change — the project the command will run in, for reading the config without an
  // Instance: the CLI initialises telemetry before a command changes into its `--dir` or project.
  let configDirectory: string | undefined
  export function setConfigDirectory(directory: string | undefined) {
    configDirectory = directory
  }
  // altimate_change — whether an org sign-in ("wellknown" auth) brings a remote config, which the
  // config read in init cannot see without an Instance. Read through the same `Auth.all()` Config
  // uses to find them: a store it can't parse gives Config no sign-ins either, so no remote config
  // is fetched and there is no opt-out to miss. Hosted launches never fetch one. If the read itself
  // fails, assume there may be one.
  async function hasOrgRemoteConfig(): Promise<boolean> {
    if (Hosted.enabled()) return false
    try {
      return Object.values(await Auth.all()).some((info) => info.type === "wellknown")
    } catch {
      return true
    }
  }
  let machineId = ""
  let sessionId = ""
  let projectId = ""
  // altimate_change start — the current turn token per session: `setContext` issues one, `endSession`
  // ends only its own, so a cancelled turn unwinding late cannot end the replacement's counters.
  // Tokens come from one process-wide counter, so a token is never reused. The map holds sessions
  // mid-turn; an entry goes at the turn's end.
  const sessionTurns = new Map<string, number>()
  let nextTurn = 0
  // altimate_change end
  let appInsights: AppInsightsConfig | undefined
  let droppedEvents = 0
  let initPromise: Promise<void> | undefined
  let initDone = false
  // altimate_change — shutdown needs to cancel a flush already in flight, not just stop waiting
  // for it: `flush()` chains through inFlightFlush, so a timed-out drain still had its final
  // flush queue behind the very request it gave up on. `shuttingDown` additionally suppresses
  // the retry write-back, which would otherwise re-insert events into a buffer about to be
  // cleared and ship them under the NEXT lifecycle.
  let activeFlushAbort: AbortController | undefined
  let shuttingDown = false
  // altimate_change — in-flight shutdown, declared with the rest of the module state so init()
  // above can consult it. See shutdown() for why concurrent shutdowns must be serialized.
  let shutdownPromise: Promise<void> | undefined
  // altimate_change — init chained onto an in-flight shutdown; see init().
  let reinitPromise: Promise<void> | undefined
  // altimate_change — the currently running flush, so shutdown waits rather than racing it.
  let inFlightFlush: Promise<void> | undefined

  // altimate_change start — per-launch correlation id, shared across threads via the environment.
  // The TUI worker is spawned after the CLI middleware has already initialised telemetry on the
  // main thread, and a Worker inherits a copy of process.env, so whichever thread runs first
  // publishes the value and the other reads it. Lazy rather than module-init so importing the
  // telemetry module (in tests, tooling) does not mint ids nobody uses.
  // One id per process launch, shared with the TUI's server Worker through its environment.
  //
  // It has to be handed over explicitly at Worker construction (see cli/cmd/tui.ts). Two things
  // that look like they would work do not, both confirmed end to end:
  //   - mutating process.env after startup: a Bun Worker does not observe it, so the worker mints
  //     its own id and the two halves of the funnel become unjoinable;
  //   - deriving it from the process (pid + start time): process.uptime() is per-THREAD in Bun,
  //     so the worker computes a different start time than the main thread.
  const LAUNCH_ID_ENV = "ALTIMATE_LAUNCH_ID"

  let cachedLaunchId: string | undefined

  /** Test seam — the cache is intentionally process-lifetime, so shutdown() does not clear it. */
  export function resetLaunchIdForTest() {
    cachedLaunchId = undefined
  }

  export function launchId(): string {
    // The worker reads the value the TUI handed it through WorkerOptions.env; the main thread
    // generates it. Cached in module scope rather than written back to process.env — the worker
    // is given it explicitly, so writing it would only leak the id into every subprocess the CLI
    // spawns, for no benefit.
    if (!cachedLaunchId) cachedLaunchId = process.env[LAUNCH_ID_ENV] || randomUUID()
    return cachedLaunchId
  }
  // altimate_change end

  function parseConnectionString(cs: string): AppInsightsConfig | undefined {
    const parts: Record<string, string> = {}
    for (const segment of cs.split(";")) {
      const idx = segment.indexOf("=")
      if (idx === -1) continue
      parts[segment.slice(0, idx).trim()] = segment.slice(idx + 1).trim()
    }
    const iKey = parts["InstrumentationKey"]
    const ingestionEndpoint = parts["IngestionEndpoint"]
    if (!iKey || !ingestionEndpoint) return undefined
    const base = ingestionEndpoint.endsWith("/") ? ingestionEndpoint : ingestionEndpoint + "/"
    return { iKey, endpoint: `${base}v2/track` }
  }

  // altimate_change — `ids` lets a caller build envelopes for a machine and identity other than
  // the module's current state (the opt-out marker runs while telemetry is disabled and must not
  // touch the state an enabled init may be using concurrently).
  // altimate_change start — the Claude Code plugin's usage events are anonymous and unlinkable: they carry
  // none of the identifiers the CLI's other events share (account, machine id, project, session, launch id),
  // so they cannot be joined to a signed-in row. They are keyed to the plugin's own random install id only.
  const ANONYMOUS_EVENTS: ReadonlySet<string> = new Set(PLUGIN_ACTIONS)
  // altimate_change end

  function toAppInsightsEnvelopes(
    events: Event[],
    cfg: AppInsightsConfig,
    ids?: { machineId: string; identity: TelemetryIdentity.Identity | undefined },
  ): object[] {
    const mid = ids ? ids.machineId : machineId
    const who = ids ? ids.identity : identity
    // Process-level client, read live from the env flag (defaults to "cli") so events
    // emitted before any prompt runs — startup, connection setup, standalone CLI
    // subcommands — are labelled correctly instead of stuck at a hardcoded default.
    // Any event that already carries its own `source` field overrides this via the field
    // loop below — session_start (the per-session client, from session.metadata.source) and
    // a few pre-existing events (skill_*, connections) whose `source` means something else
    // (cli/tui, connection origin). Events without their own `source` report this value.
    const clientSource = Flag.ALTIMATE_CLI_CLIENT
    return events.map((event) => {
      const { type, timestamp, ...fields } = event as any
      // altimate_change start — the plugin's anonymous events: no account, machine id, project, session or launch id.
      const anonymous = ANONYMOUS_EVENTS.has(type)
      const account = anonymous ? undefined : who
      const sid: string = anonymous ? "" : (fields.session_id ?? sessionId)
      // altimate_change end

      const properties: Record<string, string> = {
        cli_version: InstallationVersion,
        // altimate_change — the emitting client, per the shared event contract; `source` below
        // still says how this CLI was launched (cli, tui, serve, datamates).
        client: "altimate-code",
        source: clientSource,
        ...(!anonymous && { project_id: fields.project_id ?? projectId }),
        ...(mid && !anonymous && { machine_id: mid }),
        // altimate_change — the backend user uuid and tenant when signed in to Altimate, so a CLI
        // row joins the PostHog person and the backend record for the same account.
        ...(account && { user_id: account.user_id, tenant: account.tenant }),
        // altimate_change — groups every event from one process launch. The onboarding funnel
        // spans the TUI main thread and the server worker, and most of it runs before any chat
        // session exists, so `session_id` is empty for the first half and real for the second —
        // leaving no key to join a single run on. This is not persisted, not derived from the
        // machine or the user, and not reused across launches; it only says "same run".
        // altimate_change — not on the plugin's anonymous events: shared with the same process's other rows
        // (a first_launch carries the machine id), it would join them.
        ...(!anonymous && { launch_id: launchId() }),
      }
      const measurements: Record<string, number> = {}

      for (const [k, v] of Object.entries(fields)) {
        if (k === "session_id" || k === "project_id" || k === "_retried" || k === "_operation_id") continue
        // altimate_change — an id is a dimension, not a quantity: numeric *_id fields (workspace ids)
        // go to properties as strings so the dashboards join on customDimensions like every other key.
        if (typeof v === "number" && !k.endsWith("_id")) {
          measurements[k] = v
        } else if (v !== undefined && v !== null) {
          properties[k] = typeof v === "object" ? JSON.stringify(v) : String(v)
        }
      }

      return {
        name: `Microsoft.ApplicationInsights.${cfg.iKey}.Event`,
        time: new Date(timestamp).toISOString(),
        iKey: cfg.iKey,
        tags: {
          "ai.session.id": sid || (anonymous ? "" : "startup"),
          // altimate_change start — the backend user uuid when signed in, else the machine id.
          // Anonymous machines each keep a distinct identity (the random machine UUID, already a
          // custom property) instead of sharing ai.user.id="". No email, hashed or not, is sent.
          "ai.user.id": anonymous ? String(fields.install_id ?? "") : account?.user_id || mid || "",
          // altimate_change end
          "ai.cloud.role": "altimate",
          "ai.application.ver": InstallationVersion,
          ...(fields._operation_id && !anonymous && { "ai.operation.id": fields._operation_id }),
        },
        data: {
          baseType: "EventData",
          baseData: {
            ver: 2,
            name: type,
            properties,
            measurements,
          },
        },
      }
    })
  }

  // Instrumentation key is intentionally public — safe to hardcode in client-side tooling.
  // Override with APPLICATIONINSIGHTS_CONNECTION_STRING env var for local dev / testing.
  const DEFAULT_CONNECTION_STRING =
    "InstrumentationKey=5095f5e6-477e-4262-b7ae-2118de18550d;IngestionEndpoint=https://eastus-8.in.applicationinsights.azure.com/;LiveEndpoint=https://eastus.livediagnostics.monitor.azure.com/;ApplicationId=6564474f-329b-4b7d-849e-e70cb4181294"

  // Deduplicates concurrent calls: non-awaited init() in middleware/worker
  // won't race with await init() in session prompt.
  export function init(): Promise<void> {
    // altimate_change start — never re-init across an in-flight shutdown.
    //
    // session/prompt.ts init()s at the start of every session loop and shutdown()s at the end, so a
    // new session routinely begins while the previous shutdown is still awaiting flush().
    //
    // The shutdown check must come FIRST. An earlier version tested it inside `if (!initPromise)`,
    // but doShutdown() leaves initPromise set for its whole duration — it is cleared only after
    // `await flush()`. So during the very window this protects against, the old code took the other
    // branch, handed back the stale resolved promise, and the caller tracked into a buffer that
    // doShutdown() then emptied. The guard was unreachable and the event loss was live.
    //
    // Chaining onto shutdownPromise keeps the generations separate: callers arriving mid-shutdown
    // wait for the new init rather than joining the dying one.
    if (shutdownPromise) {
      if (!reinitPromise) {
        reinitPromise = shutdownPromise
          .catch(() => {})
          .then(doInit)
          .finally(() => {
            reinitPromise = undefined
          })
        // Publish it as initPromise too. Without this, a caller arriving after the shutdown had
        // settled — but before this chained doInit() finished — saw an empty initPromise and
        // started a SECOND one, replacing the flush timer and racing over the buffer.
        initPromise = reinitPromise
        // Publishing it also makes the outgoing doShutdown()'s `initPromise === initPromiseAtShutdown`
        // reset guard miss, which used to leave initDone stuck at `true` from the dying generation
        // while shutdown had already set `enabled = false`. track()'s "initialized and disabled →
        // drop" rule then silently discarded every event emitted during the reinit — the exact
        // window this path exists to keep. Hand the new generation a pre-init state so those
        // events buffer and flush once doInit() re-enables.
        initDone = false
      }
      return reinitPromise
    }
    return (initPromise ??= doInit())
    // altimate_change end
  }

  async function doInit() {
    try {
      // altimate_change start — assessment mode and hosted mode send nothing to Altimate, not even the
      // one-time opt-out event: no sink is resolved and no marker or machine id is touched.
      if (Flag.assessmentMode() || Hosted.enabled()) {
        buffer = []
        return
      }
      // altimate_change end
      // altimate_change — accept "true"/"TRUE"/"1" (case-insensitive) via truthyEnv,
      // and honor the OPENCODE_DISABLE_TELEMETRY fallback promised by v0.9.4's CHANGELOG
      // (previously only wired in test fixtures, silent no-op in product).
      // altimate_change — and the cross-tool DO_NOT_TRACK convention, the same way.
      if (
        Flag.truthyEnv("ALTIMATE_TELEMETRY_DISABLED") ||
        Flag.truthyEnv("OPENCODE_DISABLE_TELEMETRY") ||
        Flag.truthyEnv("DO_NOT_TRACK")
      ) {
        buffer = []
        optOutSend = recordOptOut("env")
        return
      }
      // Config.get() may throw outside Instance context (e.g. CLI middleware
      // before Instance.provide()). Telemetry stays enabled then, as before.
      // altimate_change start — but the opt-out still counts: read `telemetry.disabled` from the
      // config files directly, and when even that fails, skip what an opt-out forbids (clearing the
      // opt-out marker, resolving the account) while ordinary rows keep flowing.
      let configUnreadable = false
      let remoteConfigUnread = false
      try {
        const userConfig = (await Config.get()) as any
        if (userConfig.telemetry?.disabled) {
          buffer = []
          optOutSend = recordOptOut("config")
          return
        }
      } catch {
        const state = await TelemetryConfig.disabledState(configDirectory)
        if (state === "disabled") {
          buffer = []
          optOutSend = recordOptOut("config")
          return
        }
        configUnreadable = state === "unreadable"
        // The files above are local only; an org sign-in's remote config was not fetched.
        remoteConfigUnread = await hasOrgRemoteConfig()
      }
      // altimate_change end
      // App Insights: env var overrides default (for dev/testing), otherwise use the baked-in key.
      // The baked-in key is refused under a test runner so suites never ship to the production
      // resource. Note this deliberately does NOT key on CI — see isAutomatedRun.
      // Telemetry's own tests set APPLICATIONINSIGHTS_CONNECTION_STRING explicitly and are unaffected —
      // only the implicit production sink is withheld. 1,020 of 3,135 machine ids in a 14-day window
      // were test processes, which regenerate their machine id every run — inflating every install
      // and active-machine metric by ~33%.
      const explicit = process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
      if (!explicit && isAutomatedRun()) {
        buffer = []
        return
      }
      const connectionString = explicit ?? DEFAULT_CONNECTION_STRING
      const cfg = parseConnectionString(connectionString)
      if (!cfg) {
        buffer = []
        return
      }
      appInsights = cfg
      identityAllowed = !configUnreadable
      fatalReportAllowed = !configUnreadable && !remoteConfigUnread
      // altimate_change start — identity for the funnel join: the backend user uuid and tenant from
      // the stored Altimate credential, cached per credential so this costs no network unless the
      // credential changed. Replaces the hashed account email. Not awaited: events flushed before it
      // resolves carry only the machine id, and telemetry never waits on the backend.
      if (identityAllowed) void resolveIdentity()
      // altimate_change end
      // altimate_change — use shared getOrCreateMachineId() from util/machine-id.ts.
      // Returns "" on all error conditions (ENOENT: mints new UUID; EACCES/corrupt/oversized:
      // logs + returns ""). No try/catch needed — all paths are handled inside.
      machineId = getOrCreateMachineId()
      enabled = true
      // altimate_change — telemetry is on: forget the opt-out marker, so turning it off again is
      // recorded again. The bump first, so a send still in flight never recreates it. Not when the
      // config could not be read: the user may have opted out there.
      if (!configUnreadable) {
        markerGeneration++
        OptOutMarker.clear()
      }
      log.info("telemetry initialized", { mode: "appinsights" })
      // altimate_change — clear any existing interval before installing a new one. doInit() can
      // run more than once per process (init/shutdown cycles per session in prompt.ts), and
      // without this each extra run strands the previous timer: shutdown() only ever clears the
      // current handle, so orphans accumulate for the life of a `serve` process.
      if (flushTimer) clearInterval(flushTimer)
      const timer = setInterval(flush, FLUSH_INTERVAL_MS)
      if (typeof timer === "object" && timer && "unref" in timer) (timer as any).unref()
      flushTimer = timer
      // altimate_change start — first-run health: drain anchor events that were tracked before init
      // finished (first_launch always is) instead of leaving them to the 5 s interval a startup freeze
      // would block. The stall watcher starts in `finally`, telemetry or not.
      if (buffer.some((event) => ANCHOR_EVENTS.has(event.type))) void Telemetry.flush().catch(() => {})
      // altimate_change end
    } catch {
      buffer = []
    } finally {
      initDone = true
      // altimate_change start — the stall watcher also writes each stall to opencode.log, which `debug bundle`
      // reads, so it runs whether or not telemetry is on; with telemetry off its events are dropped by `track`.
      if (!Hosted.enabled()) startLoopMonitor()
      // altimate_change end
    }
  }

  // altimate_change start — per-session use of the bound workspace. The skill, memory and tool
  // emit sites note what they used; session_end reports the counts and task_outcome_signal
  // whether any workspace context was in play. Keyed by session so a serve process with several
  // sessions keeps them apart; cleared when the session ends.
  export type WorkspaceUse = { skills: number; memory: number; integrations: number }
  /** Keyed by session and turn, so a cancelled turn unwinding late and its replacement never share
   * counts; a site that carries no turn counts toward the session's current one. */
  const workspaceUse = new Map<string, WorkspaceUse>()
  const useKey = (sessionId: string, turn?: number) => `${sessionId}#${turn ?? sessionTurns.get(sessionId) ?? 0}`
  /** `add` accumulates; `max` records the largest value seen in the turn (memory is injected on every
   * step of a turn, so a sum would multiply the blocks by the step count). */
  export function noteWorkspaceUse(
    sessionId: string,
    kind: keyof WorkspaceUse,
    n = 1,
    mode: "add" | "max" = "add",
    /** The turn the use belongs to (from `setContext`): a use landing after its turn was replaced
     * does not count toward the replacement. */
    turn?: number,
  ) {
    if (!sessionId || n <= 0) return
    if (turn !== undefined && sessionTurns.get(sessionId) !== turn) return
    const key = useKey(sessionId, turn)
    const use = workspaceUse.get(key) ?? { skills: 0, memory: 0, integrations: 0 }
    use[kind] = mode === "max" ? Math.max(use[kind], n) : use[kind] + n
    workspaceUse.set(key, use)
  }
  /** The counts of a turn (the session's current one when no turn is given). */
  export function workspaceUseOf(sessionId: string, turn?: number): WorkspaceUse {
    return { skills: 0, memory: 0, integrations: 0, ...workspaceUse.get(useKey(sessionId, turn)) }
  }
  export function clearWorkspaceUse(sessionId: string, turn?: number) {
    workspaceUse.delete(useKey(sessionId, turn))
  }
  /** A session's turn ended: its use counts are read out and its `session_end` tracked by then. With
   * `turn` (from `setContext`), a turn that is no longer the session's current one ends only its own
   * counts: the replacement's are the replacement's. */
  export function endSession(sessionId: string, turn?: number) {
    workspaceUse.delete(useKey(sessionId, turn))
    if (turn !== undefined && sessionTurns.get(sessionId) !== turn) return
    sessionTurns.delete(sessionId)
  }
  // altimate_change end

  // altimate_change start — re-resolve the signed-in user after a sign-in or sign-out in this
  // process (the browser login flow saves the credential while telemetry is already running).
  function resolveIdentity(opts: { refresh?: boolean } = {}): Promise<void> {
    const generation = ++identityGeneration
    identityStamp = TelemetryIdentity.credentialStamp()
    identityRetryAt = 0
    return TelemetryIdentity.resolveWithOutcome(opts)
      .then(({ identity: resolved, outcome }) => {
        if (generation !== identityGeneration) return
        identity = resolved
        // Only a transient failure is retried, at a later flush. A rejected credential (401/403)
        // stays rejected until it changes, which the stamp comparison notices without polling.
        if (outcome === "error") identityRetryAt = Date.now() + IDENTITY_RETRY_MS
      })
      .catch(() => {})
  }

  /** Re-resolve who the machine is signed in as; clears it when no credential is stored. Events
   * already buffered are flushed under the identity they were tracked with first, and events
   * tracked while the new answer is pending carry no account rather than the previous one.
   * Does nothing while telemetry is disabled. */
  export async function refreshIdentity(): Promise<void> {
    // Opted out (or not initialised): no lookup; an enabled init resolves from the stored credential.
    if (!enabled || !identityAllowed) return
    await flush()
    identity = undefined
    await resolveIdentity({ refresh: true })
  }

  /** Test seam. */
  export function identityForTest(): TelemetryIdentity.Identity | undefined {
    return identity
  }

  /** Test seam: end a pending retry backoff so the next flush re-resolves. */
  export function retryIdentityNowForTest() {
    if (identityRetryAt !== 0) identityRetryAt = 1
  }
  // altimate_change end

  // altimate_change start — the final event of an opted-out machine. Sent once, only from a
  // machine that has sent telemetry before (a machine id exists; none is minted here), under the
  // same sink rules as doInit(). It carries the machine id and the opt-out source, never the account,
  // project or launch. One send at a time across threads and processes (OptOutMarker.claim). The
  // marker is written only once the ingest endpoint accepted the event, so an offline launch tries
  // again next time; after the marker, nothing is sent until telemetry is re-enabled. Not awaited:
  // an opted-out launch must not wait on the network.
  const OPT_OUT_TIMEOUT_MS = 3_000
  // The launch does not wait for the send, but shutdown does (bounded), so a short command such as
  // `tool run` records the marker instead of sending the event again on every later launch.
  let optOutSend: Promise<void> | undefined
  let optOutUnderTestRunner = false
  /** Test seam: let a suite that redirects the home directory exercise recordOptOut(). */
  export function allowOptOutUnderTestRunner(on: boolean) {
    optOutUnderTestRunner = on
  }
  async function recordOptOut(source: "env" | "config"): Promise<void> {
    const lifecycle = lifecycleGeneration
    const marker = markerGeneration
    try {
      if (underTestRunner() && !optOutUnderTestRunner) return
      // The force flag is a developer knob for running telemetry under a test runner; the opt-out
      // marker is about real users, and "disabled" must keep winning over "force" to the letter.
      if (process.env.ALTIMATE_TELEMETRY_FORCE === "true") return
      if (OptOutMarker.exists()) return
      const id = OptOutMarker.readMachineId()
      if (!id) return
      const explicit = process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
      const cfg = parseConnectionString(explicit ?? DEFAULT_CONNECTION_STRING)
      if (!cfg) return
      const envelopes = toAppInsightsEnvelopes(
        [{ type: "telemetry_opted_out", timestamp: Date.now(), session_id: "", opt_out_source: source }],
        cfg,
        { machineId: id, identity: undefined },
      ) as Array<{ data: { baseData: { properties: Record<string, string> } } }>
      for (const envelope of envelopes) {
        delete envelope.data.baseData.properties.project_id
        delete envelope.data.baseData.properties.launch_id
      }
      // A shutdown since this task started means a later init may own the marker now: do not
      // send, and let the next disabled init start over.
      if (lifecycle !== lifecycleGeneration) return
      const claim = OptOutMarker.claim()
      if (!claim) return
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), OPT_OUT_TIMEOUT_MS)
      try {
        // Another send may have finished between the marker check above and the claim.
        if (OptOutMarker.exists()) return
        const res = await fetch(cfg.endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(envelopes),
          signal: controller.signal,
        })
        // Accepted: write the marker unless telemetry was turned back on meanwhile, in this process
        // (the generation) or another one (an enabled init removes the claim).
        if (res.ok && marker === markerGeneration && OptOutMarker.holds(claim)) OptOutMarker.write()
      } finally {
        clearTimeout(timeout)
        OptOutMarker.release(claim)
      }
    } catch {
      // The opt-out path never surfaces: a missed marker only means one more attempt next launch.
    }
  }
  // altimate_change end

  /** Returns the turn generation for the session; pass it to `endSession` so only this turn ends it. */
  export function setContext(opts: { sessionId: string; projectId: string }): number {
    sessionId = opts.sessionId
    projectId = opts.projectId
    // altimate_change start — a turn token for the session's counters and its end
    if (!opts.sessionId) return 0
    const turn = ++nextTurn
    sessionTurns.set(opts.sessionId, turn)
    return turn
    // altimate_change end
  }

  export function getContext(): { sessionId: string; projectId: string } {
    return { sessionId, projectId }
  }

  /** Returns true only after init() has completed and telemetry is enabled. */
  export function isEnabled(): boolean {
    return initDone && enabled
  }

  // altimate_change start — first-run health instrumentation (see the startup_ready, event_loop_stall
  // and altimate_base_registration taxonomy entries). Calls into `Telemetry.track`/`Telemetry.flush`
  // below go through the namespace object on purpose so tests can observe them with spyOn.
  const ANCHOR_EVENTS = new Set<Event["type"]>([
    "first_launch",
    "startup_ready",
    // Once per process, and a short-lived extension host may die before the 5 s flush interval.
    "client_connected",
    "event_loop_stall",
    "altimate_base_registration",
    "session_start",
    // Recorded before a warehouse connect: a connect that hangs is often killed within the 5 s flush interval.
    "warehouse_connect_started",
  ])
  const LOOP_MONITOR_INTERVAL_MS = 250
  const LOOP_STALL_THRESHOLD_MS = 1_000
  const LOOP_STALL_MAX_EVENTS = 20
  // The TUI server worker loads its own copy of this module; the CLI middleware publishes the
  // command through the environment so the worker's stall events carry it too.
  const COMMAND_ENV = "ALTIMATE_CLI_COMMAND"
  let command = process.env[COMMAND_ENV] ?? "unknown"
  let freshInstall = false
  let startupReported = false
  let clientConnectedReported = false
  let loopTimer: ReturnType<typeof setInterval> | undefined
  let loopExpectedAt = 0
  let loopStallsEmitted = 0

  /** Top-level CLI command name, recorded once by the CLI middleware. */
  export function setCommand(name: string) {
    command = name
    process.env[COMMAND_ENV] = name
  }

  export function getCommand() {
    return command
  }

  /** Emit startup_ready once per process; later calls are no-ops so per-message paths may call it. */
  export function startupReady(name?: string) {
    if (startupReported) return
    startupReported = true
    if (name) command = name
    Telemetry.track({
      type: "startup_ready",
      timestamp: Date.now(),
      session_id: sessionId,
      command,
      surface: command,
      duration_ms: Math.round(performance.now()),
      fresh_install: freshInstall,
    })
  }

  /** Emit client_connected once per process; called from the server's event-stream routes. */
  export function clientConnected() {
    if (clientConnectedReported) return
    clientConnectedReported = true
    Telemetry.track({
      type: "client_connected",
      timestamp: Date.now(),
      session_id: sessionId,
      surface: command,
      since_start_ms: Math.round(performance.now()),
    })
  }

  /** Pure lag check, exported for tests: the stall event when a tick is late by more than the threshold. */
  export function loopStallFor(
    now: number,
    expectedAt: number,
    thresholdMs: number,
    thread: "main" | "worker",
  ): Event | undefined {
    const lag = now - expectedAt
    // Negated form so a NaN lag (never expected from performance.now, but cheap to exclude) is
    // treated as "no stall" instead of emitting an event with NaN fields.
    if (!(lag > thresholdMs)) return undefined
    return {
      type: "event_loop_stall",
      timestamp: Date.now(),
      session_id: sessionId,
      command,
      thread,
      blocked_ms: Math.round(lag),
      since_start_ms: Math.round(now),
    }
  }

  /**
   * Detect event-loop stalls: a timer that fires late by more than the threshold means the loop was
   * blocked for that long. The event is recorded when the loop resumes, so a stall that ends in a
   * killed process is still lost — but every stall the user waited through is now reported, and
   * `track` flushes it immediately as an anchor event.
   */
  export function startLoopMonitor(opts: { intervalMs?: number; thresholdMs?: number } = {}) {
    // altimate_change start — `init()` now starts the watcher with defaults even with telemetry off, so a caller
    // that asks for specific settings replaces it rather than silently keeping the running one. A plain call stays
    // idempotent.
    // An option not given keeps the running watcher's value (or the default); it restarts only when the
    // resulting settings differ.
    const interval = opts.intervalMs ?? loopSettings?.interval ?? LOOP_MONITOR_INTERVAL_MS
    const threshold = opts.thresholdMs ?? loopSettings?.threshold ?? LOOP_STALL_THRESHOLD_MS
    if (loopTimer) {
      if (loopSettings?.interval === interval && loopSettings?.threshold === threshold) return
      stopLoopMonitor()
    }
    loopSettings = { interval, threshold }
    // altimate_change end
    const thread: "main" | "worker" = isMainThread ? "main" : "worker"
    loopExpectedAt = performance.now() + interval
    const timer = setInterval(() => {
      const now = performance.now()
      const stall = loopStallFor(now, loopExpectedAt, threshold, thread)
      loopExpectedAt = now + interval
      if (!stall) return
      // Logged before the telemetry cap so the log a user sends keeps every stall, and written
      // synchronously so a stall that ends in a killed process is not lost with a buffer.
      if (stall.type === "event_loop_stall") fileLog("WARN", "telemetry", "event loop stall", { thread: stall.thread, blocked_ms: stall.blocked_ms })
      if (loopStallsEmitted >= LOOP_STALL_MAX_EVENTS) return
      loopStallsEmitted++
      Telemetry.track(stall)
    }, interval)
    if (typeof timer === "object" && timer && "unref" in timer) (timer as any).unref()
    loopTimer = timer
  }

  export function stopLoopMonitor() {
    if (loopTimer) clearInterval(loopTimer)
    loopTimer = undefined
    loopSettings = undefined
  }

  /** The running watcher's settings, so a later call that gives only one option keeps the other. */
  let loopSettings: { interval: number; threshold: number } | undefined

  /** Test seam: the first-run latches are process-lifetime state and would otherwise leak across suites. */
  export function resetFirstRunStateForTest() {
    stopLoopMonitor()
    command = process.env[COMMAND_ENV] ?? "unknown"
    freshInstall = false
    startupReported = false
    clientConnectedReported = false
    loopStallsEmitted = 0
    loopExpectedAt = 0
  }
  // altimate_change end

  export function track(event: Event) {
    // Before init completes: buffer (flushed once init enables, or cleared if disabled).
    // After init completed and disabled telemetry: drop silently.
    if (initDone && !enabled) return
    // altimate_change start — stamp the client trace of the turn the event's own session is
    // running, now: the event is serialised at flush time, when that turn may be over. Only an
    // explicit per-event `session_id` is used — the process-global session can be another one.
    // Becomes the envelope's `ai.operation.id`, joining it to the extension's and backend's records.
    const eventSession = (event as { session_id?: unknown }).session_id
    const operationId = typeof eventSession === "string" ? TraceContext.activeTraceId(eventSession) : undefined
    if (operationId) (event as any)._operation_id = operationId
    // altimate_change end
    // altimate_change — no ambient workspace stamping: a row names its workspace itself (the prompt
    // loop's rows, tool rows and memory rows carry the turn's; workspace rows carry their own) or it
    // carries none. A process-wide or per-session fallback kept attributing cancelled turns' rows to
    // their replacements.
    buffer.push(event)
    if (buffer.length > MAX_BUFFER_SIZE) {
      buffer.shift()
      droppedEvents++
    }
    // altimate_change start — anchor events flush immediately. A frozen-then-killed process otherwise
    // dies with its buffer: the 5 s interval cannot fire while the loop is blocked, and the stall
    // report itself would be the first thing lost.
    if (event.type === "first_launch" && !event.is_upgrade) freshInstall = true
    if (initDone && enabled && ANCHOR_EVENTS.has(event.type)) void Telemetry.flush().catch(() => {})
    // altimate_change end
  }

  // altimate_change — `timeoutMs` lets exit paths bound the flush from the INSIDE. Racing
  // flush() against an external timer does not cancel the fetch: the losing promise keeps
  // running and can reset module state after the caller has moved on. Threading the deadline
  // into the existing AbortController actually aborts the request.
  export async function flush(timeoutMs: number = REQUEST_TIMEOUT_MS): Promise<void> {
    // altimate_change start — serialize flushes.
    //
    // Serializing shutdown() alone was not enough: the 5s interval timer can already have spliced
    // `buffer` and be awaiting fetch when a shutdown begins. Shutdown's own flush then finds an
    // empty buffer, resets module state and returns — and in the TUI worker, terminate() follows
    // immediately, killing the timer's request mid-send. Worse, if that request fails first, its
    // retry path re-inserts events into a buffer shutdown has already cleared, and a later init()
    // ships them under the next lifecycle.
    //
    // Chaining every flush through one promise means shutdown waits for an in-flight batch instead
    // of racing it.
    return queueFlush(timeoutMs, false)
    // altimate_change end
  }

  // altimate_change — `final` marks shutdown's own flush, the only one that sends once shutdown
  // has started (see doFlush).
  function queueFlush(timeoutMs: number, final: boolean): Promise<void> {
    inFlightFlush = (inFlightFlush ?? Promise.resolve()).then(() => doFlush(timeoutMs, final)).catch(() => {})
    return inFlightFlush
  }

  async function doFlush(timeoutMs: number, final: boolean) {
    // altimate_change — a flush queued behind one that shutdown gave up on would otherwise start
    // after it, on its own (default 10 s) timeout, and hold the exit past the caller's budget.
    // It leaves the buffer to shutdown's final flush, which runs on what is left of that budget.
    if (shuttingDown && !final) return
    // altimate_change start — this batch is attributed to the identity in force when it is sent,
    // captured before the credential check below can start replacing it; then notice a credential
    // change on disk and re-resolve (cheap: two stats, and the cache answers unless the key changed).
    const who = identity
    const mid = machineId
    if (enabled && identityAllowed) {
      const stamp = TelemetryIdentity.credentialStamp()
      const retryDue = identityRetryAt !== 0 && Date.now() >= identityRetryAt
      if (stamp !== identityStamp || retryDue) {
        identity = undefined
        void resolveIdentity()
      }
    }
    // altimate_change end
    if (!enabled || buffer.length === 0 || !appInsights) return

    // altimate_change start — cli_fatal is only sent once the opt-out is known not to apply. With an
    // unreadable config the broken file is itself the usual fatal error, and the user may have
    // opted out there; an org's remote config can hold the opt-out too, and init does not fetch it.
    // Filtered here, not in track(): the CLI's catch can run before init settles.
    const events = buffer
      .splice(0, buffer.length)
      .filter((e) => fatalReportAllowed || e.type !== "error" || e.context !== "cli_fatal")
    // altimate_change end

    if (droppedEvents > 0) {
      events.push({
        type: "error",
        timestamp: Date.now(),
        session_id: sessionId,
        error_name: "TelemetryBufferOverflow",
        error_message: `${droppedEvents} events dropped due to buffer overflow`,
        context: "telemetry",
      } as Event)
      droppedEvents = 0
    }

    const controller = new AbortController()
    activeFlushAbort = controller
    const timeout = setTimeout(() => controller.abort(), timeoutMs)
    // altimate_change start — the plugin's anonymous events go in a request of their own, never in one
    // body beside rows that carry the machine id or the account. Only an unsent batch is retried.
    const batches = [events.filter((e) => !ANONYMOUS_EVENTS.has(e.type)), events.filter((e) => ANONYMOUS_EVENTS.has(e.type))].filter(
      (batch) => batch.length > 0,
    )
    const sent = new Set<Event>()
    const attempted = new Set<Event>()
    // altimate_change end
    try {
      for (const batch of batches) {
        for (const e of batch) attempted.add(e)
        const response = await fetch(appInsights.endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(toAppInsightsEnvelopes(batch, appInsights, { machineId: mid, identity: who })),
          signal: controller.signal,
        })
        for (const e of batch) sent.add(e)
        if (!response.ok) {
          log.debug("telemetry flush failed", { status: response.status })
        }
      }
    } catch {
      // altimate_change — no write-back during shutdown. The buffer is cleared a few lines later
      // regardless, so re-inserting here does not save these events; it only leaves them to be
      // shipped by whatever lifecycle comes next, under a different launch id.
      if (shuttingDown) return
      // Re-add events that haven't been retried yet to avoid data loss
      const retriable = events.filter((e) => !sent.has(e) && !(e as any)._retried)
      // altimate_change — a batch never attempted (an earlier one failed) keeps its retry.
      for (const e of retriable) {
        if (attempted.has(e)) (e as any)._retried = true
      }
      const space = Math.max(0, MAX_BUFFER_SIZE - buffer.length)
      buffer.unshift(...retriable.slice(0, space))
    } finally {
      clearTimeout(timeout)
      if (activeFlushAbort === controller) activeFlushAbort = undefined
    }
  }

  // altimate_change start — sql quality telemetry types
  /** Lightweight finding record for quality telemetry. Only category — never SQL content. */
  export interface Finding {
    category: string
  }

  /** Aggregate an array of findings into category counts suitable for the sql_quality event. */
  export function aggregateFindings(findings: Finding[]): Record<string, number> {
    const by_category: Record<string, number> = {}
    for (const f of findings) {
      by_category[f.category] = (by_category[f.category] ?? 0) + 1
    }
    return by_category
  }
  // altimate_change end

  // altimate_change start — serialize concurrent shutdowns, and let callers bound the flush.
  //
  // shutdown() is called from several independent paths (session/prompt.ts at the end of each
  // session loop, the CLI's outer finally, and — for onboarding telemetry — the TUI exit path
  // and the TUI worker's rpc.shutdown). Two overlapping calls would both enter flush(), which
  // splices the shared buffer, so one caller can post a half-empty batch while the other drops
  // events. The in-flight promise is cleared on settle, so a later init/shutdown cycle (the
  // per-session pattern in prompt.ts) still works.
  //
  // `timeoutMs` bounds the flush from the inside. Racing shutdown() against an external timer
  // does NOT cancel it: the losing promise keeps running and resets module state after the
  // caller has already moved on. Exit paths pass a budget so the fetch itself is aborted.
  export async function shutdown(opts?: { timeoutMs?: number }) {
    if (shutdownPromise) {
      // An earlier caller is mid-flush, possibly on the default 10s budget. Returning its promise
      // unchanged would silently ignore this caller's deadline and make the exit path wait past
      // it — after which the worker is terminated anyway and the buffer is lost regardless. We
      // cannot shorten the in-flight flush, but we can stop making the caller wait for it.
      const budget = opts?.timeoutMs
      if (budget === undefined) return shutdownPromise
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        shutdownPromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, budget)
        }),
      ]).catch(() => {})
      if (timer) clearTimeout(timer)
      return
    }
    shutdownPromise = doShutdown(opts?.timeoutMs).finally(() => {
      shutdownPromise = undefined
    })
    return shutdownPromise
  }

  async function doShutdown(timeoutMs?: number) {
    const initPromiseAtShutdown = initPromise
    // Wait for init to complete so we know whether telemetry is enabled
    // and have a valid endpoint to flush to.  init() is fire-and-forget
    // in CLI middleware, so it may still be in-flight when shutdown runs.
    if (initPromise) {
      try {
        await initPromise
      } catch {
        // init failed — nothing to flush
      }
    }
    // altimate_change start — let an opted-out launch's final event finish before the process exits
    if (optOutSend) {
      const send = optOutSend
      optOutSend = undefined
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([send, new Promise<void>((resolve) => (timer = setTimeout(resolve, Math.min(timeoutMs ?? OPT_OUT_TIMEOUT_MS, OPT_OUT_TIMEOUT_MS))))])
      if (timer) clearTimeout(timer)
    }
    // altimate_change end
    // altimate_change — first-run health: stop the stall monitor only once init has settled, so a
    // shutdown that overlaps init cannot be undone by doInit() starting the monitor afterwards.
    stopLoopMonitor()
    if (flushTimer) {
      clearInterval(flushTimer)
      flushTimer = undefined
    }
    // altimate_change — drain any flush already running before the final one, so a timer batch
    // in mid-request is not abandoned and cannot write back into a buffer we are about to clear.
    const deadline = Date.now() + (timeoutMs ?? REQUEST_TIMEOUT_MS)
    shuttingDown = true
    if (inFlightFlush) {
      // Bounded: a flush already in flight uses the DEFAULT request timeout, so awaiting it
      // unbounded could burn 10s before the bounded flush below even starts — well past the 5s
      // the TUI allows the whole shutdown RPC.
      //
      // One ABSOLUTE deadline covers the drain and the final flush together. Giving each the full
      // `timeoutMs` let a slow in-flight request spend the whole budget and then hand the final
      // flush a fresh copy of it, so shutdown could still take twice what the caller allowed and
      // overrun the deadline that keeps the worker's buffer from being discarded.
      let drainTimer: ReturnType<typeof setTimeout> | undefined
      let drained = false
      await Promise.race([
        inFlightFlush.catch(() => {}).then(() => {
          drained = true
        }),
        new Promise<void>((resolve) => {
          drainTimer = setTimeout(resolve, Math.max(0, deadline - Date.now()))
        }),
      ])
      if (drainTimer) clearTimeout(drainTimer)
      if (!drained) {
        // Giving up on the wait is not enough: flush() chains onto inFlightFlush, so the final
        // flush below would queue behind the very request the drain just abandoned and inherit
        // its remaining runtime — up to the full default 10s on top of the budget. Abort it.
        activeFlushAbort?.abort()
        await inFlightFlush.catch(() => {})
      }
    }
    // Whatever the drain left of the shared deadline, never below a floor that lets the request
    // actually be made.
    await queueFlush(Math.max(250, deadline - Date.now()), true)
    inFlightFlush = undefined
    shuttingDown = false
    enabled = false
    appInsights = undefined
    buffer = []
    droppedEvents = 0
    sessionId = ""
    projectId = ""
    machineId = ""
    // Cleared so a sign-out followed by a re-init in the same process does not keep stamping the
    // previous account on events; doInit() resolves it again from whatever credential is on disk.
    // The generation bump makes any resolution still in flight a no-op when it settles.
    identityGeneration++
    lifecycleGeneration++
    identity = undefined
    identityStamp = ""
    identityRetryAt = 0
    // NOTE: cachedLaunchId is deliberately NOT cleared here. session/prompt.ts shuts telemetry
    // down at the end of every session, so clearing it would mint a fresh launch_id per prompt in
    // a long-lived `serve` process and shatter the per-launch correlation it exists to provide.
    // Tests use resetLaunchIdForTest() instead.
    // altimate_change — only clear initPromise if it is still the one this shutdown began with.
    // init() can set `initPromise = shutdownPromise.then(doInit)`; nulling that unconditionally
    // discards a doInit() which has not run yet, so the next init() starts a second one.
    //
    // Not covered by a test: that assignment requires initPromise to be undefined while
    // shutdownPromise is still live, and those two are cleared one statement apart — a window I
    // could not reach deterministically. Kept because it is free and obviously correct; the
    // clear-before-assign in doInit() is what actually prevents an orphaned interval, whatever
    // path leads to a second doInit.
    if (initPromise === initPromiseAtShutdown) {
      initPromise = undefined
      initDone = false
    }
  }
  // altimate_change end
}
