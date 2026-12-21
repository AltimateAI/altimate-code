/**
 * Session tracing (recording/recap) for Altimate CLI.
 *
 * Trace schema aligned with industry standards (OpenTelemetry GenAI semantic
 * conventions, Arize Phoenix / OpenInference, Langfuse).
 *
 * Uses an exporter pattern so trace data can be sent to multiple backends:
 *   - FileExporter:  writes JSON to ~/.local/share/altimate-code/traces/ (default)
 *   - HttpExporter:  POSTs trace JSON to a remote endpoint (config-driven)
 *   - Any custom TraceExporter implementation
 *
 * Configuration (altimate-code.json / opencode.json):
 *   tracing.enabled    — enable/disable tracing (default: true)
 *   tracing.dir        — custom directory for trace files
 *   tracing.maxFiles   — max trace files to keep (default: 100, 0 = unlimited)
 *   tracing.exporters  — additional HTTP exporters [{name, endpoint, headers}]
 */

import fs from "fs/promises"
import fsSync from "fs"
import path from "path"
import { Global } from "../../global"
import { randomUUIDv7 } from "bun"
import { Log } from "@/altimate/util/log"
import { bigintReplacer } from "@/altimate/util/json"
import { createHash } from "node:crypto"
import z from "zod"
import { BusEvent } from "@/bus/bus-event"
// altimate_change start — the trace exporter switch reads the hosted profile and its own flag
import { Flag } from "@opencode-ai/core/flag/flag"
import { Hosted } from "@opencode-ai/core/flag/hosted"
// altimate_change end

/** Request-boundary data only: never include request options, auth, or headers. */
export const LLMRequestEvent = BusEvent.define(
  "llm.request",
  z.object({
    requestID: z.string(),
    sessionID: z.string(),
    messageID: z.string(),
    userMessageID: z.string(),
    agent: z.string(),
    providerID: z.string(),
    modelID: z.string(),
    variant: z.string().optional(),
    startTime: z.number(),
    system: z.string(),
    instructions: z.string().optional(),
    tools: z.array(
      z.object({
        name: z.string(),
        description: z.string().optional(),
        inputSchema: z.unknown(),
        active: z.boolean(),
        providerToolID: z.string().optional(),
      }),
    ),
  }),
  { private: true },
)
export type LLMRequestSnapshot = z.infer<typeof LLMRequestEvent.properties>

function snapshotJSON(value: unknown): string {
  return JSON.stringify(value, (key, value) => {
    const child = bigintReplacer(key, value)
    return child && typeof child === "object" && !Array.isArray(child)
      ? Object.fromEntries(
          Object.keys(child)
            .sort()
            .map((key) => [key, (child as Record<string, unknown>)[key]]),
        )
      : child
  })
}

// ---------------------------------------------------------------------------
// Trace data types — v2 schema
// ---------------------------------------------------------------------------

/** Token usage breakdown for a single LLM generation. */
export interface TokenUsage {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  total: number
}

/** A single span within a trace. */
export interface TraceSpan {
  spanId: string
  parentSpanId: string | null
  name: string
  kind: "session" | "generation" | "tool" | "text" | "span" | "user-message"
  startTime: number
  endTime?: number
  status: "ok" | "error" | "running" | "aborted"
  statusMessage?: string
  /**
   * True when recording or execution was interrupted. Reconstructed generation
   * spans keep `status: "error"`; unfinished tools use `status: "aborted"`.
   * Consumers should distinguish these from genuine agent/tool failures.
   */
  interrupted?: boolean

  // --- LLM / generation fields (populated for kind=generation) ---
  model?: {
    modelId?: string
    providerId?: string
    /** Variant / reasoning effort (e.g., "high", "max") */
    variant?: string
  }
  /** Why the model stopped: "stop", "length", "tool_calls", "error", etc. */
  finishReason?: string
  tokens?: TokenUsage
  cost?: number

  // --- Tool fields (populated for kind=tool) ---
  tool?: {
    callId?: string
    durationMs?: number
  }

  // --- Common fields ---
  /** Structured or serialized input */
  input?: unknown
  /** Structured or serialized output */
  output?: unknown
  /** Arbitrary key-value attributes for extensibility */
  attributes?: Record<string, unknown>
}

export interface RunTraceLineage {
  rootSessionId: string
  parentSessionId?: string
  sessions?: Array<{
    sessionId: string
    parentSessionId?: string
    traceId: string
    taskLinks?: Array<{ sessionId: string; messageId: string; callId: string }>
  }>
}

const RESUME_ABORT_REASON = "Recording resumed before the tool finished"

function abortOpenTools(spans: TraceSpan[], reason: string, endTime = Date.now()) {
  for (const span of spans) {
    if (span.kind !== "tool" || span.endTime !== undefined) continue
    span.endTime = endTime
    span.status = "aborted"
    span.statusMessage = reason
    span.interrupted = true
    span.tool = { ...span.tool, durationMs: Math.max(0, endTime - span.startTime) }
  }
}

function traceToolInput(input: unknown): unknown {
  try {
    return input != null ? JSON.parse(JSON.stringify(input, bigintReplacer)) : undefined
  } catch {
    return { _serialization_error: "Input contained circular references or non-serializable data" }
  }
}

export interface RunBudgetMetadata {
  max_turns?: number
  time_budget_s?: number
  elapsed_s: number
  time_budget_deadline: "none" | "soft" | "hard"
  /** Unix milliseconds, matching generation and span timestamps. */
  effort_downgraded_at?: number
  generation_interrupted_at?: number
}

interface TracePartIdentity {
  id?: string
  messageID?: string
  sessionID?: string
}

/** Root trace object persisted to disk / exported. */
export interface TraceFile {
  /** Schema version for forward compatibility. */
  version: 2

  // --- Identity ---
  traceId: string
  sessionId: string

  // --- Timing ---
  startedAt: string
  endedAt?: string

  // --- Context ---
  metadata: Partial<RunBudgetMetadata> & {
    /** Session title (human-readable, set via --title or auto-generated). */
    title?: string
    model?: string
    providerId?: string
    agent?: string
    variant?: string
    prompt?: string
    /** User identifier (from config or auth). */
    userId?: string
    /** Application environment (e.g., "production", "development"). */
    environment?: string
    /** Application version / release. */
    version?: string
    /** Arbitrary tags for filtering. */
    tags?: string[]
    /** Linked run recordings; each session owns its own generation state. */
    run?: RunTraceLineage
    /** Content unavailable to this recorder, rather than silently implied complete. */
    captureOmissions?: string[]
  }

  omissions?: {
    spans?: { original: number; retained: number; omitted: number; limit: number }
    deduplicationKeys?: { evicted: number; limit: number }
  }

  // --- Spans ---
  spans: TraceSpan[]

  // --- Aggregated summary ---
  summary: {
    totalTokens: number
    totalCost: number
    totalToolCalls: number
    totalGenerations: number
    duration: number
    status: "completed" | "error" | "running" | "crashed"
    error?: string
    tokens: {
      input: number
      output: number
      reasoning: number
      cacheRead: number
      cacheWrite: number
    }
    // altimate_change start — trace: loop detection + post-session summary
    /** Detected tool call loops (same tool+input repeated 3+ times). */
    loops?: Array<{ tool: string; inputHash?: string; count: number; description: string }>
    /** Human-readable session narrative generated at endTrace. */
    narrative?: string
    /** Top tools by call count with total duration. */
    topTools?: Array<{ name: string; count: number; totalDuration: number }>
    // altimate_change end
  }
}

// ---------------------------------------------------------------------------
// Exporter interface
// ---------------------------------------------------------------------------

/**
 * A TraceExporter receives the finalized trace and persists it.
 * Implement this interface to add new backends (cloud, OTLP, etc.).
 */
export interface TraceExporter {
  readonly name: string
  export(trace: TraceFile): Promise<string | undefined>
  // altimate_change start — M3 fix: optional crash-guard hook.
  // If implemented, Trace.flushSync() calls this with the crashing session's
  // id BEFORE writing the canonical crashed file. Exporters that write to a
  // shared canonical location (e.g. FileExporter on the local filesystem)
  // should use it to suppress in-flight or subsequent exports that would
  // race the synchronous crash write. Exporters that POST to remote
  // endpoints (e.g. HttpExporter) don't need to implement it.
  markCrashed?(sessionId: string): void
  // altimate_change end
}

// ---------------------------------------------------------------------------
// Built-in exporters
// ---------------------------------------------------------------------------

const DEFAULT_TRACES_DIR = path.join(Global.Path.data, "traces")

/** Whether a parsed `.json` from the traces dir has the fields a trace listing reads. */
function isTraceShaped(value: unknown): value is TraceFile {
  if (typeof value !== "object" || value === null) return false
  const trace = value as Partial<TraceFile>
  return (
    typeof trace.sessionId === "string" &&
    typeof trace.startedAt === "string" &&
    typeof trace.metadata === "object" &&
    trace.metadata !== null &&
    typeof trace.summary === "object" &&
    trace.summary !== null
  )
}
const DEFAULT_MAX_FILES = 100

/**
 * Writes traces as JSON files to the local filesystem.
 * Automatically prunes old files when maxFiles is exceeded.
 */
export class FileExporter implements TraceExporter {
  readonly name = "file"
  private dir: string
  private maxFiles: number
  // altimate_change start — M3 fix: per-session crash-guard.
  // We track which sessions have been crashed-out via flushSync rather than
  // a single boolean, because the same FileExporter instance is shared
  // across many Trace instances in the TUI worker (worker.ts caches a
  // single exporter array at module init, then every session does
  // `Trace.withExporters([...tracingExporters], ...)` which spreads the
  // array but shares the inner objects). A single boolean would cause one
  // crashed session to permanently suppress export() for all subsequent
  // sessions in the same worker. Keying by sessionId scopes the guard to
  // the actual crashing trace.
  private crashedSessions = new Set<string>()
  /** Mark a session's exports as superseded by a synchronous crash write.
   *  Subsequent or in-flight export() calls for that session bail at the
   *  next checkpoint (entry, pre-writeFile, or pre-rename). Idempotent.
   *  The sessionId is normalized through the same sanitization that
   *  buildTraceFile / export use for the on-disk file name, so callers
   *  can pass the raw `this.sessionId` without worrying about whether
   *  it contains path-unsafe characters. */
  markCrashed(sessionId: string) {
    if (!sessionId) return
    const safeId = sessionId.replace(/[/\\.:]/g, "_") || "unknown"
    this.crashedSessions.add(safeId)
  }
  // altimate_change end

  constructor(dir?: string, maxFiles?: number) {
    this.dir = dir ?? DEFAULT_TRACES_DIR
    this.maxFiles = maxFiles ?? DEFAULT_MAX_FILES
  }

  async export(trace: TraceFile): Promise<string | undefined> {
    // altimate_change start — M3 fix: bail at entry if this session has been
    // marked crashed by a concurrent flushSync.
    if (this.crashedSessions.has(trace.sessionId)) return undefined
    // altimate_change end
    let tmpPath: string | undefined
    try {
      await fs.mkdir(this.dir, { recursive: true })
      // Sanitize sessionId for safe file name (defense-in-depth — also sanitized in Trace)
      const safeId = (trace.sessionId ?? "unknown").replace(/[/\\.:]/g, "_") || "unknown"
      const filePath = path.join(this.dir, `${safeId}.json`)
      // Atomic write: write to temp file, then rename — prevents partial reads
      // when concurrent snapshots or exports target the same file
      tmpPath = filePath + `.tmp.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`
      // altimate_change start — M3 fix: re-check before the long writeFile.
      // For large traces the writeFile takes 100+ms — a wide window for
      // flushSync to interleave.
      if (this.crashedSessions.has(trace.sessionId)) return undefined
      // altimate_change end
      await fs.writeFile(tmpPath, JSON.stringify(trace, bigintReplacer, 2))
      // altimate_change start — M3 fix: re-check before the rename. If
      // flushSync ran during the writeFile, drop the tmp instead of
      // overwriting flushSync's crashed canonical file.
      if (this.crashedSessions.has(trace.sessionId)) {
        await fs.unlink(tmpPath).catch(() => {})
        return undefined
      }
      // altimate_change end
      await fs.rename(tmpPath, filePath)

      if (this.maxFiles > 0) {
        this.pruneOldTraces().catch(() => {})
      }

      return filePath
    } catch {
      if (tmpPath) fs.unlink(tmpPath).catch(() => {})
      return undefined
    }
  }

  getDir(): string {
    return this.dir
  }

  private async pruneOldTraces() {
    const entries = await fs.readdir(this.dir, { withFileTypes: true })
    // Sweep stale temp files (crashes between writeFile and rename leave .tmp.*
    // artifacts). Older than 1 hour = definitely abandoned.
    const staleCutoff = Date.now() - 60 * 60 * 1000
    const tmpFiles = entries.filter((e) => e.isFile() && /\.json\.tmp\.[0-9]+\./.test(e.name))
    await Promise.allSettled(
      tmpFiles.map(async (e) => {
        const p = path.join(this.dir, e.name)
        const stat = await fs.stat(p).catch(() => undefined)
        if (stat && stat.mtimeMs < staleCutoff) await fs.unlink(p).catch(() => undefined)
      }),
    )

    const jsonFiles = entries.filter((e) => e.isFile() && e.name.endsWith(".json")).map((e) => e.name)

    if (jsonFiles.length <= this.maxFiles) return

    // altimate_change start — upstream_fix: prune by MODIFICATION TIME, oldest first. Do NOT sort by
    // filename: session trace files are `ses_<id>` where the id is Identifier.descending()
    // (session/schema.ts), so lexical order is NEWEST-first — a `.sort()` + slice-from-front prune
    // deletes the NEWEST traces and keeps the oldest (verified: a fresh TUI session's trace was pruned
    // on shutdown once the dir hit maxFiles). mtime is correct regardless of the id encoding.
    const withMtime = await Promise.all(
      jsonFiles.map(async (name) => ({
        name,
        mtime: (await fs.stat(path.join(this.dir, name)).catch(() => undefined))?.mtimeMs ?? 0,
      })),
    )
    withMtime.sort((a, b) => a.mtime - b.mtime) // oldest first
    const toDelete = withMtime.slice(0, withMtime.length - this.maxFiles)
    await Promise.allSettled(toDelete.map((f) => fs.unlink(path.join(this.dir, f.name))))
    // altimate_change end
  }

  // altimate_change start — synchronous prune for Trace.finalizeSync()'s shutdown write. That path
  // uses writeFileSync (the quiet Bun Worker thread doesn't flush async writes before teardown) and so
  // bypasses export()'s pruneOldTraces — without this, the traces dir would grow unbounded for a
  // TUI-only user. Best-effort + sync so it completes before the worker exits.
  pruneSync() {
    if (this.maxFiles <= 0) return
    try {
      const jsonFiles = fsSync
        .readdirSync(this.dir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith(".json")) // skip a dir literally named "*.json"
        .map((e) => e.name)
      if (jsonFiles.length <= this.maxFiles) return
      // Prune by MODIFICATION TIME, oldest first — NOT by filename. `ses_` ids are
      // Identifier.descending() (newest sorts lexically first), so a filename sort + slice-from-front
      // deletes the NEWEST traces (the just-finalized session) and keeps the oldest. mtime is correct
      // regardless of id encoding. See pruneOldTraces for the full note.
      const withMtime = jsonFiles.map((name) => {
        let mtime = 0
        try {
          mtime = fsSync.statSync(path.join(this.dir, name)).mtimeMs
        } catch {
          // unreadable → treat as oldest (mtime 0) so it's pruned first
        }
        return { name, mtime }
      })
      withMtime.sort((a, b) => a.mtime - b.mtime) // oldest first
      for (const f of withMtime.slice(0, withMtime.length - this.maxFiles)) {
        try {
          fsSync.unlinkSync(path.join(this.dir, f.name))
        } catch {
          // best-effort
        }
      }
    } catch {
      // best-effort — prune must never break shutdown
    }
  }
  // altimate_change end
}

/**
 * POSTs trace data as JSON to an HTTP endpoint.
 * Used for cloud/remote backends configured via tracing.exporters[].
 */
export class HttpExporter implements TraceExporter {
  readonly name: string
  private endpoint: string
  private headers: Record<string, string>

  constructor(name: string, endpoint: string, headers?: Record<string, string>) {
    this.name = name
    this.endpoint = endpoint
    this.headers = headers ?? {}
  }

  async export(trace: TraceFile): Promise<string | undefined> {
    try {
      const res = await fetch(this.endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...this.headers },
        body: JSON.stringify(trace, bigintReplacer),
        signal: AbortSignal.timeout(5_000),
      })

      if (!res.ok) return undefined

      try {
        const data = (await res.json()) as Record<string, unknown>
        if (typeof data.url === "string") return data.url
      } catch {
        // Response may not be JSON
      }
      return `${this.name}: exported`
    } catch {
      return undefined
    }
  }
}

// altimate_change start — one switch that forbids HTTP trace exporters
/**
 * Whether HTTP trace exporters are forbidden: under the hosted profile, or when
 * ALTIMATE_DISABLE_TRACE_EXPORTERS is set. Either way traces stay on this machine,
 * whatever any config layer lists in `tracing.exporters`. A mistyped ALTIMATE_CODE_HOSTED
 * counts as the hosted profile here, so a typo cannot turn exporters back on.
 */
export function traceExportersForbidden(): boolean {
  return Hosted.enabled() || Hosted.invalid() !== undefined || Flag.ALTIMATE_DISABLE_TRACE_EXPORTERS
}

/** Lists already reported, as digests: a server resolves the same config for every project and on each reload. */
const reportedExporters = new Set<string>()

/** One warning per list of exporters, with its count only: endpoints and headers can carry credentials. */
function warnExportersDropped(exporters: ReadonlyArray<unknown>) {
  if (!exporters.length) return
  const list = createHash("sha256").update(JSON.stringify(exporters)).digest("hex")
  if (reportedExporters.has(list)) return
  reportedExporters.add(list)
  Log.Default.warn("[tracing] HTTP trace exporters are turned off; configured exporters dropped", {
    count: exporters.length,
  })
}

/**
 * The resolved config without `tracing.exporters` when they are forbidden, otherwise the config
 * itself. `run --attach` builds its exporters from the config its server returns, in a process
 * that may have neither variable set, so a server that forbids them must not hand them out.
 * Returns a copy: the merged config it is given is left as it was.
 */
export function withoutForbiddenExporters<T extends { tracing?: { exporters?: ReadonlyArray<unknown> } }>(
  config: T,
): T {
  if (!config.tracing?.exporters || !traceExportersForbidden()) return config
  const { exporters, ...tracing } = config.tracing
  warnExportersDropped(exporters)
  return { ...config, tracing }
}

/**
 * The HTTP exporters a tracing config lists, or none when they are forbidden. Every place that
 * builds exporters from config goes through here. A process that forbids them already dropped them
 * from its own config (`withoutForbiddenExporters`); this covers one attached to a server that did not.
 */
export function httpExporters(
  configured: ReadonlyArray<{ name: string; endpoint: string; headers?: Record<string, string> }> | undefined,
): HttpExporter[] {
  if (!configured?.length) return []
  if (traceExportersForbidden()) {
    warnExportersDropped(configured)
    return []
  }
  return configured.map((exp) => new HttpExporter(exp.name, exp.endpoint, exp.headers))
}
// altimate_change end

// ---------------------------------------------------------------------------
// Trace — session recording/recap
// ---------------------------------------------------------------------------

interface TracerOptions {
  maxFiles?: number
}

// altimate_change start — trace: helper utilities for loop detection and narrative
function simpleHash(str: string): string {
  try {
    let hash = 0
    for (let i = 0; i < str.length; i++) {
      const ch = str.charCodeAt(i)
      hash = ((hash << 5) - hash + ch) | 0
    }
    return hash.toString(36)
  } catch {
    return "0"
  }
}

function formatDurationShort(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`
  const mins = Math.floor(ms / 60000)
  const secs = Math.floor((ms % 60000) / 1000)
  return `${mins}m${secs}s`
}
// altimate_change end

// altimate_change start — shared truncation cap for `logUserMessage` span input.
// Exported so the viewer's chat-tab dedupe can compare against the same boundary
// (otherwise it'd silently drift if either side changes the magic number).
export const USER_MESSAGE_INPUT_MAX_CHARS = 4000

/**
 * Upper bound on the number of spans serialized into a single `ses_<id>.json`.
 * `snapshot()` rewrites the entire spans array on every event, so an unbounded
 * long-lived session would grow the file without limit and pay O(n) per write
 * (O(n²) over the session). When a trace exceeds this, serialization keeps the
 * head (early context: prompt + first tools) and the tail (most recent
 * activity) and elides the middle with a single marker span — bounding both
 * file size and per-event write cost. In-memory spans are untouched; only the
 * on-disk projection is capped. Override with `ALTIMATE_TRACE_MAX_SPANS`.
 */
export const MAX_SERIALIZED_SPANS = (() => {
  const raw = parseInt(process.env["ALTIMATE_TRACE_MAX_SPANS"] ?? "", 10)
  return Number.isFinite(raw) && raw > 0 ? raw : 5000
})()

/**
 * Bound the spans written to disk to `cap` while preserving the most useful
 * context: keep the head (root span, prompt, first tool calls) and the tail
 * (most recent activity), and replace the elided middle with one marker span.
 * Returns the input unchanged when it's already within the cap.
 */
export function capSpansForSerialization(spans: TraceSpan[], cap: number = MAX_SERIALIZED_SPANS): TraceSpan[] {
  if (cap <= 0 || spans.length <= cap) return spans
  const headCount = Math.max(1, Math.floor(cap * 0.3))
  const tailCount = Math.max(1, cap - headCount - 1) // reserve one slot for the marker
  // Only elide if the result is actually smaller than the input (+1 for the
  // marker we'd add) — otherwise there's nothing to gain.
  if (headCount + tailCount + 1 >= spans.length) return spans
  let head = spans.slice(0, headCount)
  const tail = spans.slice(spans.length - tailCount)
  // Guarantee the structural root (session) span survives the cut even if it
  // isn't in the head slice — rehydrate and the viewer's tree both require it,
  // and the elision marker is parented to it. In practice the root is index 0
  // (pushed first), so this is defensive, but it makes the invariant explicit
  // instead of silently depending on span ordering.
  const rootSpan = spans.find((s) => s.parentSpanId === null) ?? null
  if (rootSpan && !head.some((s) => s.spanId === rootSpan.spanId) && !tail.some((s) => s.spanId === rootSpan.spanId)) {
    head = [rootSpan, ...head.slice(0, headCount - 1)]
  }
  const elided = spans.length - head.length - tail.length
  const rootId = rootSpan?.spanId ?? null
  const anchor = head[head.length - 1]
  const anchorTime = anchor?.endTime ?? anchor?.startTime ?? 0
  const marker: TraceSpan = {
    spanId: `elided-${head.length}-${tail.length}-of-${spans.length}`,
    parentSpanId: rootId,
    name: `… ${elided} spans elided (trace exceeded ${cap} spans) …`,
    kind: "span",
    startTime: anchorTime,
    endTime: anchorTime,
    status: "ok",
    attributes: { elided, totalSpans: spans.length },
  }
  return [...head, marker, ...tail]
}
// altimate_change end

export class Trace {
  // Global active trace — set when a session starts, cleared on end.
  private static _active: Trace | null = null
  static get active(): Trace | null {
    return Trace._active
  }
  static setActive(trace: Trace | null) {
    Trace._active = trace
  }

  private traceId: string
  private sessionId: string | undefined
  private rootSpanId: string | undefined
  private currentGenerationSpanId: string | undefined
  private generationText: string[] = []
  private generationToolCalls: string[] = []
  private generationsByMessage = new Map<string, { spanId: string; text: string[]; tools: string[] }>()
  private recordedParts = new Set<string>()
  private runningTools = new Map<string, TraceSpan>()
  private requestSnapshotHashes = new Set<string>()
  private deduplicationKeysEvicted = 0
  private pendingToolResults: Array<{
    tool: string
    summary: string
    originalCharacters: number
    retainedCharacters: number
  }> = []
  private spans: TraceSpan[] = []
  private startTime: number
  private exporters: TraceExporter[]

  // Cumulative metrics
  private totalTokens = 0
  private totalCost = 0
  private toolCallCount = 0
  private generationCount = 0
  private tokensBreakdown = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }

  // altimate_change start — trace: loop detection state
  private toolCallHistory: Array<{ tool: string; inputHash: string; time: number }> = []
  private loopsDetected: Array<{
    tool: string
    inputHash: string
    count: number
    firstSeen: number
    lastSeen: number
  }> = []
  // altimate_change end

  private metadata: TraceFile["metadata"] = {}
  private snapshotDir: string | undefined
  private snapshotPending = false
  // altimate_change start — M2 fix: if a snapshot was requested while another
  // was in flight (and thus dropped by the snapshotPending debounce), we
  // schedule exactly one follow-up snapshot when the in-flight one finishes.
  // Without this, the on-disk file lags memory until a fresh event arrives
  // — and if the process exits in that gap, the burst's tail is lost.
  private snapshotRequestedDuringPending = false
  // Once endTrace begins its canonical write, no more snapshots may run —
  // they would race endTrace's mutation of the root span (endTime, status)
  // and could clobber endTrace's content with stale pre-end state.
  private endTraceStarted = false
  // altimate_change end
  private snapshotPromise: Promise<void> | undefined
  // Set true when flushSync runs. Prevents in-flight async snapshot()
  // calls from racing with the synchronous crash write — without this,
  // a still-pending snapshot's `fs.rename` can overwrite flushSync's
  // crashed-trace content. Round-3 audit + CI flake on slow runners.
  private crashed = false

  private constructor(exporters: TraceExporter[]) {
    this.traceId = randomUUIDv7()
    this.startTime = Date.now()
    this.exporters = exporters

    // Find the FileExporter dir for incremental snapshots
    for (const exp of exporters) {
      if (exp instanceof FileExporter) {
        this.snapshotDir = exp.getDir()
        break
      }
    }
  }

  /**
   * Create a trace with the default local file exporter.
   */
  static create(extraExporters: TraceExporter[] = []): Trace {
    return new Trace([new FileExporter(), ...extraExporters])
  }

  /**
   * Create a trace with explicit exporters (no defaults).
   */
  static withExporters(exporters: TraceExporter[], options?: TracerOptions): Trace {
    if (options?.maxFiles != null) {
      for (const exp of exporters) {
        if (exp instanceof FileExporter) {
          const idx = exporters.indexOf(exp)
          exporters[idx] = new FileExporter(exp.getDir(), options.maxFiles)
          break
        }
      }
    }
    return new Trace(exporters)
  }

  /** Open a separate session recording, retaining any existing local evidence. */
  async forkSession(sessionId: string, metadata: TraceFile["metadata"] = {}): Promise<Trace> {
    const trace = new Trace([...this.exporters])
    // Rehydrate before startTrace's initial snapshot can overwrite an earlier
    // descendant recording, including children seeded but inactive on resume.
    if (!(await trace.rehydrateFromFile(sessionId))) trace.startTrace(sessionId, metadata)
    return trace
  }

  getIdentity(): { sessionId: string | undefined; traceId: string } {
    return { sessionId: this.sessionId, traceId: this.traceId }
  }

  setRunLineage(lineage: RunTraceLineage) {
    this.metadata.run = JSON.parse(JSON.stringify(lineage, bigintReplacer))
    this.snapshot()
  }

  setRunBudget(budget: RunBudgetMetadata) {
    Object.assign(this.metadata, budget)
    this.snapshot()
  }

  setCaptureOmissions(omissions: string[]) {
    this.metadata.captureOmissions = [...new Set(omissions)]
    this.snapshot()
  }

  private recordPart(kind: string, part: TracePartIdentity | null | undefined, fallbackID?: string): boolean {
    if (!part || typeof part !== "object") return false
    if (part.sessionID && part.sessionID !== this.sessionId) return false
    const id = part.id ?? fallbackID
    if (!id) return true // Legacy callers do not always supply persisted identities.
    const key = `${kind}:${part.messageID ?? ""}:${id}`
    if (this.recordedParts.has(key)) return false
    this.recordedParts.add(key)
    if (this.recordedParts.size > 20_000) {
      this.recordedParts.delete(this.recordedParts.values().next().value!)
      this.deduplicationKeysEvicted++
    }
    return true
  }

  private generationFor(part: TracePartIdentity | null | undefined) {
    if (!part || typeof part !== "object") return undefined
    if (part.messageID) {
      const generation = this.generationsByMessage.get(part.messageID)
      if (generation) return generation
      // Older event sources omit identity on step-start. Only use that unlabelled
      // current generation; a labelled different message must never receive this part.
      const current = this.spans.find((span) => span.spanId === this.currentGenerationSpanId)
      if (current?.attributes?.messageId) return undefined
    }
    if (!this.currentGenerationSpanId) return undefined
    return { spanId: this.currentGenerationSpanId, text: this.generationText, tools: this.generationToolCalls }
  }

  /**
   * Start the root trace for this session.
   */
  startTrace(sessionId: string, metadata: TraceFile["metadata"] & { instance_id?: string }) {
    this.sessionId = sessionId
    this.metadata = {
      title: metadata.title,
      model: metadata.model,
      providerId: metadata.providerId,
      agent: metadata.agent,
      variant: metadata.variant,
      prompt: metadata.prompt,
      userId: metadata.userId,
      environment: metadata.environment,
      version: metadata.version,
      tags: metadata.tags,
      run: metadata.run,
      captureOmissions: metadata.captureOmissions,
      max_turns: metadata.max_turns,
      time_budget_s: metadata.time_budget_s,
      elapsed_s: metadata.elapsed_s,
      time_budget_deadline: metadata.time_budget_deadline,
      effort_downgraded_at: metadata.effort_downgraded_at,
      generation_interrupted_at: metadata.generation_interrupted_at,
    }
    this.rootSpanId = randomUUIDv7()
    this.spans.push({
      spanId: this.rootSpanId,
      parentSpanId: null,
      name: metadata.instance_id || sessionId,
      kind: "session",
      startTime: this.startTime,
      status: "ok",
      input: metadata.prompt,
    })

    // Write initial snapshot immediately so there's always a trace file
    // even if the process crashes before the first tool call
    this.snapshot()
  }

  // altimate_change start — rehydrate a Trace from an existing on-disk file.
  // Used by `getOrCreateTrace` on cache miss for a session whose trace file
  // already exists (worker restart, MAX_TRACES eviction). Without this, the
  // fresh Trace.create() + startTrace() path would push a single root span
  // into an empty `this.spans` and the immediate snapshot would clobber the
  // rich on-disk trace. Returns true if a usable trace was loaded; false
  // otherwise (the caller should fall back to startTrace).
  //
  // Does NOT call snapshot — the file is already correct on disk; an
  // unnecessary write here would compete with concurrent flushSync paths.
  //
  // Async: read the file off the event-loop hot path so a worker-restart
  // cache miss with a large existing trace doesn't head-of-line-block all
  // session events. The actual hot path was bounded (cache-miss only) but
  // the sync `readFileSync` could still pause the worker noticeably for a
  // multi-MB trace.
  async rehydrateFromFile(sessionId: string): Promise<boolean> {
    if (!this.snapshotDir) return false
    const safeId = sessionId.replace(/[/\\.:]/g, "_") || "unknown"
    const filePath = path.join(this.snapshotDir, `${safeId}.json`)
    let raw: string
    try {
      raw = await fs.readFile(filePath, "utf-8")
    } catch {
      return false
    }
    let trace: TraceFile
    try {
      trace = JSON.parse(raw) as TraceFile
    } catch {
      return false
    }
    // `buildTraceFile` writes the sanitized form of `sessionId` (see ~line 808
    // `.replace(/[/\\.:]/g, "_")`), so compare the same way — otherwise valid
    // trace files with `/`, `\`, `.`, `:` in the session id would be rejected
    // and the caller would fall back to `startTrace`, clobbering them.
    const normalizedSessionId = sessionId.replace(/[/\\.:]/g, "_") || "unknown"
    if (
      !trace ||
      trace.sessionId !== normalizedSessionId ||
      !Array.isArray(trace.spans) ||
      trace.spans.length === 0
    ) {
      return false
    }
    const root = trace.spans.find((s) => s.parentSpanId === null && s.kind === "session")
    if (!root) return false

    this.sessionId = sessionId
    // Restore the original traceId so post-rehydrate snapshots/exports keep
    // the same trace identity (downstream OTLP/Jaeger-style consumers and the
    // trace viewer URL both depend on it being stable across rehydration).
    if (typeof trace.traceId === "string" && trace.traceId.length > 0) {
      this.traceId = trace.traceId
    }
    this.spans = trace.spans.map((s) => ({ ...s }))
    this.rootSpanId = root.spanId
    this.metadata = { ...(trace.metadata ?? {}) }
    this.startTime = root.startTime
    if (trace.summary) {
      this.totalTokens = trace.summary.totalTokens ?? 0
      this.totalCost = trace.summary.totalCost ?? 0
      this.toolCallCount = trace.summary.totalToolCalls ?? 0
      this.generationCount = trace.summary.totalGenerations ?? 0
      if (trace.summary.tokens) {
        this.tokensBreakdown = {
          input: trace.summary.tokens.input ?? 0,
          output: trace.summary.tokens.output ?? 0,
          reasoning: trace.summary.tokens.reasoning ?? 0,
          cacheRead: trace.summary.tokens.cacheRead ?? 0,
          cacheWrite: trace.summary.tokens.cacheWrite ?? 0,
        }
      }
    }
    // Mid-session rehydration: the root span's endTime (if any) was set by a
    // prior endTrace; clear it so the trace doesn't render as "completed."
    const r = this.spans.find((s) => s.spanId === this.rootSpanId)
    if (r) {
      delete (r as { endTime?: number }).endTime
      r.status = "ok"
    }
    // Close any in-flight generation spans as interrupted. The transient state
    // these spans depended on (`this.currentGenerationSpanId`, `generationText`,
    // `generationToolCalls`, `pendingToolResults`) lives only in memory and
    // can't be reconstructed from the on-disk file. If we leave open spans
    // open, the next `step-finish` event for that turn drops at the
    // `if (!this.currentGenerationSpanId) return` guard in `logStepFinish`
    // and any later `logToolCall` falls back to attaching tool spans to
    // `rootSpanId`, silently degrading the trace shape. Marking them
    // interrupted preserves the partial data and makes the boundary visible.
    const now = Date.now()
    abortOpenTools(this.spans, RESUME_ABORT_REASON, now)
    for (const s of this.spans) {
      if (s.kind === "generation" && s.endTime === undefined) {
        s.endTime = now
        s.status = "error"
        s.statusMessage = "interrupted — altimate-code restarted before this step finished recording; not an agent failure"
        // Distinguish a recorder restart from a real failure so the viewer and
        // error aggregations don't paint this red or count it as an incident.
        s.interrupted = true
      }
    }
    this.endTraceStarted = false
    return true
  }
  // altimate_change end

  /**
   * Enrich the trace with model/provider info from the first assistant message.
   * Called when the message.updated event fires with assistant role.
   */
  enrichFromAssistant(info: { modelID?: string; providerID?: string; agent?: string; variant?: string }) {
    try {
      if (!info) return
      if (info.modelID) this.metadata.model = `${info.providerID ?? ""}/${info.modelID}`
      if (info.providerID) this.metadata.providerId = info.providerID
      if (info.agent) this.metadata.agent = info.agent
      if (info.variant) this.metadata.variant = info.variant
    } catch {
      // best-effort
    }
  }

  /**
   * Set the trace title and prompt after startTrace.
   * Used by TUI when the user's prompt becomes available.
   */
  setTitle(title: string, prompt?: string) {
    if (title) this.metadata.title = title
    if (prompt) this.metadata.prompt = prompt
  }

  // altimate_change start — set only the user prompt without mutating title.
  // The bus emits an auto-generated session title (Path C, `session.updated`)
  // separately from the user's actual prompt text (Path B, `message.part.updated`).
  // Capturing the prompt via `setTitle(text, text)` would race the title-agent:
  // if the user text part arrived after `session.updated`, the nice generated
  // title ("Greeting") would regress to the raw user input ("hi"). Use this
  // method for prompt-only capture.
  setPrompt(prompt: string) {
    if (prompt) this.metadata.prompt = prompt
  }
  // altimate_change end

  // altimate_change start — record an individual user message as a span so the
  // chat tab can render multi-turn conversations. Without this, the viewer's
  // chat tab can only display `metadata.prompt` at the top — a single string —
  // and every later user message is silently dropped from the conversation
  // rendering. Tracked as `kind: "user-message"` so the viewer can interleave
  // these with `kind: "generation"` spans by startTime.
  logUserMessage(text: string) {
    if (!this.rootSpanId) return
    if (!text) return
    try {
      const now = Date.now()
      this.spans.push({
        spanId: randomUUIDv7(),
        parentSpanId: this.rootSpanId,
        name: "user-message",
        kind: "user-message",
        startTime: now,
        endTime: now,
        status: "ok",
        input: text.length > USER_MESSAGE_INPUT_MAX_CHARS ? text.slice(0, USER_MESSAGE_INPUT_MAX_CHARS) : text,
        ...(text.length > USER_MESSAGE_INPUT_MAX_CHARS && {
          attributes: {
            inputOmission: {
              reason: "character_limit",
              originalCharacters: text.length,
              retainedCharacters: USER_MESSAGE_INPUT_MAX_CHARS,
              omittedCharacters: text.length - USER_MESSAGE_INPUT_MAX_CHARS,
            },
          },
        }),
      })
      this.snapshot()
    } catch {
      // best-effort
    }
  }
  // altimate_change end

  /**
   * Open a generation span from a step-start event.
   */
  logStepStart(part: { id: string } & TracePartIdentity) {
    if (!this.rootSpanId) return
    try {
      const identity: TracePartIdentity = part ?? {}
      if (!this.recordPart("step-start", identity)) return
      const input =
        this.pendingToolResults.length > 0
          ? this.pendingToolResults.map((r) => `[${r.tool}] ${r.summary}`).join("\n")
          : undefined
      const originalCharacters = this.pendingToolResults.reduce((sum, result) => sum + result.originalCharacters, 0)
      const retainedCharacters = this.pendingToolResults.reduce((sum, result) => sum + result.retainedCharacters, 0)
      this.pendingToolResults = []
      this.generationText = []
      this.generationToolCalls = []

      const genSpanId = randomUUIDv7()
      const genName = `generation-${part?.id ?? "unknown"}`
      this.spans.push({
        spanId: genSpanId,
        parentSpanId: this.rootSpanId,
        name: genName,
        kind: "generation",
        startTime: Date.now(),
        status: "ok",
        model: {
          modelId: this.metadata.model,
          providerId: this.metadata.providerId,
          variant: this.metadata.variant,
        },
        input,
        attributes: {
          sessionId: this.sessionId,
          messageId: identity.messageID,
          ...(input !== undefined && { inputSource: "tool-result-summaries" }),
          ...(originalCharacters > retainedCharacters && {
            inputOmission: {
              reason: "tool_result_summary_limit",
              originalCharacters,
              retainedCharacters,
              omittedCharacters: originalCharacters - retainedCharacters,
            },
          }),
        },
      })
      // Only update state after successful push
      this.currentGenerationSpanId = genSpanId
      if (identity.messageID) {
        this.generationsByMessage.set(identity.messageID, {
          spanId: genSpanId,
          text: this.generationText,
          tools: this.generationToolCalls,
        })
      }
      this.generationCount++
    } catch {
      // best-effort
    }
  }

  /**
   * Close the current generation span with token/cost data from step-finish.
   */
  logStepFinish(part: TracePartIdentity & {
    id: string
    reason: string
    cost: number
    tokens: {
      input: number
      output: number
      reasoning: number
      cache: { read: number; write: number }
    }
  }) {
    try {
      const generation = this.generationFor(part)
      if (!generation || !this.recordPart("step-finish", part)) return
      const n = (v: number) => (Number.isFinite(v) ? v : 0)
      const tokens = part.tokens ?? ({} as Record<string, unknown>)
      const cache = (tokens as any).cache ?? {}
      const tIn = n((tokens as any).input ?? 0)
      const tOut = n((tokens as any).output ?? 0)
      const tReasoning = n((tokens as any).reasoning ?? 0)
      const tCacheRead = n(cache.read ?? 0)
      const tCacheWrite = n(cache.write ?? 0)
      const total = tIn + tOut + tReasoning + tCacheRead + tCacheWrite

      this.totalTokens += total
      this.totalCost += n(part.cost)
      this.tokensBreakdown.input += tIn
      this.tokensBreakdown.output += tOut
      this.tokensBreakdown.reasoning += tReasoning
      this.tokensBreakdown.cacheRead += tCacheRead
      this.tokensBreakdown.cacheWrite += tCacheWrite

      const textOutput = generation.text.join("")
      const output =
        textOutput ||
        (generation.tools.length > 0 ? `[tool calls: ${generation.tools.join(", ")}]` : undefined)

      const span = this.spans.find((s) => s.spanId === generation.spanId)
      if (span) {
        span.endTime = Date.now()
        span.output = output
        span.finishReason = part.reason
        span.cost = n(part.cost)
        span.tokens = {
          input: tIn,
          output: tOut,
          reasoning: tReasoning,
          cacheRead: tCacheRead,
          cacheWrite: tCacheWrite,
          total,
        }
      }
      if (this.currentGenerationSpanId === generation.spanId) this.currentGenerationSpanId = undefined
      this.snapshot()
    } catch {
      // best-effort
    }
  }

  /**
   * Record a tool when it starts and update the same span when it finishes.
   */
  logToolCall(part: TracePartIdentity & {
    tool: string
    callID: string
    state:
      | {
          status: "running"
          input: Record<string, unknown>
          time: { start: number }
        }
      | {
          status: "completed"
          input: Record<string, unknown>
          output: string
          time: { start: number; end: number }
        }
      | {
          status: "error"
          input: Record<string, unknown>
          error: string
          metadata?: { interrupted?: boolean }
          time: { start: number; end: number }
        }
  }) {
    if (!this.rootSpanId) return
    try {
      const key = `${part.messageID ?? ""}:${part.id ?? part.callID}`
      const state = part.state
      if (state.status === "running") {
        if (this.runningTools.has(key)) return
        if (!this.recordPart("tool-start", part, part?.messageID ? part.callID : undefined)) return
        const generation = this.generationFor(part)
        const span: TraceSpan = {
          spanId: randomUUIDv7(),
          parentSpanId: generation?.spanId ?? this.rootSpanId,
          name: part.tool || "unknown",
          kind: "tool",
          startTime: state.time.start,
          status: "running",
          tool: { callId: part.callID },
          input: traceToolInput(state.input),
          attributes: { sessionId: this.sessionId, messageId: part.messageID },
        }
        this.runningTools.set(key, span)
        this.spans.push(span)
        generation?.tools.push(span.name)
        this.toolCallCount++
        this.snapshot()
        return
      }
      if (!this.recordPart("tool", part, part?.messageID ? part.callID : undefined)) return
      this.recordPart("tool-start", part, part?.messageID ? part.callID : undefined)
      // A completion that arrives after the trace was rebuilt from disk finds its span closed as
      // interrupted by rehydration; finish that span instead of recording a second one.
      const running =
        this.runningTools.get(key) ??
        this.spans.find(
          (s) =>
            s.kind === "tool" &&
            s.interrupted === true &&
            s.statusMessage === RESUME_ABORT_REASON &&
            s.tool?.callId === part.callID &&
            s.attributes?.messageId === part.messageID,
        )
      this.runningTools.delete(key)
      const isError = state.status === "error"
      const interrupted = isError && state.metadata?.interrupted === true

      const toolName = part.tool || "unknown"
      const generation = this.generationFor(part)
      if (!running) generation?.tools.push(toolName)

      const errorStr = isError ? String(state.error ?? "") : ""
      const outputStr = !isError ? String(state.output ?? "") : ""
      const outputSummary = isError ? `error: ${errorStr.slice(0, 200)}` : outputStr.slice(0, 500)
      this.pendingToolResults.push({
        tool: toolName,
        summary: outputSummary,
        originalCharacters: isError ? errorStr.length : outputStr.length,
        retainedCharacters: isError ? Math.min(errorStr.length, 200) : Math.min(outputStr.length, 500),
      })

      const time = state.time ?? { start: Date.now(), end: Date.now() }
      const durationMs = (time.end ?? 0) - (running?.startTime ?? time.start ?? 0)

      const safeInput = traceToolInput(state.input)

      const span: TraceSpan = {
        spanId: running?.spanId ?? randomUUIDv7(),
        parentSpanId: running?.parentSpanId ?? generation?.spanId ?? this.rootSpanId,
        name: toolName,
        kind: "tool",
        startTime: running?.startTime ?? time.start ?? Date.now(),
        endTime: time.end ?? Date.now(),
        status: interrupted ? "aborted" : isError ? "error" : "ok",
        statusMessage: isError ? errorStr : undefined,
        ...(interrupted && { interrupted: true }),
        tool: {
          callId: part.callID,
          durationMs: Number.isFinite(durationMs) ? durationMs : 0,
        },
        input: safeInput,
        output: isError ? { error: errorStr } : outputStr.slice(0, 10000),
        attributes: {
          ...running?.attributes,
          sessionId: this.sessionId,
          messageId: part.messageID,
          ...(!isError && outputStr.length > 10000 && {
            outputOmission: {
              reason: "character_limit",
              originalCharacters: outputStr.length,
              retainedCharacters: 10000,
              omittedCharacters: outputStr.length - 10000,
            },
          }),
        },
      }
      if (running) {
        Object.assign(running, span)
        if (!interrupted) delete (running as { interrupted?: boolean }).interrupted
      } else {
        this.spans.push(span)
        this.toolCallCount++
      }

      // altimate_change start — trace: loop detection
      try {
        const inputStr = safeInput != null ? JSON.stringify(safeInput, bigintReplacer) : ""
        const inputHash = simpleHash(toolName + inputStr)
        const now = Date.now()
        this.toolCallHistory.push({ tool: toolName, inputHash, time: now })
        // Prune to prevent unbounded growth in long sessions
        if (this.toolCallHistory.length > 200) {
          this.toolCallHistory = this.toolCallHistory.slice(-100)
        }

        // Check last 10 tool calls for repeated tool+input
        const recent = this.toolCallHistory.slice(-10)
        const matchCount = recent.filter((h) => h.tool === toolName && h.inputHash === inputHash).length
        if (matchCount >= 3) {
          const existing = this.loopsDetected.find((l) => l.tool === toolName && l.inputHash === inputHash)
          if (existing) {
            existing.count = matchCount
            existing.lastSeen = now
          } else {
            const firstMatch = recent.find((h) => h.tool === toolName && h.inputHash === inputHash)
            this.loopsDetected.push({
              tool: toolName,
              inputHash,
              count: matchCount,
              firstSeen: firstMatch?.time ?? now,
              lastSeen: now,
            })
          }
        }
      } catch {
        // Loop detection must never crash the trace
      }
      // altimate_change end

      this.snapshot()
    } catch {
      // best-effort
    }
  }

  /**
   * Attach assistant text to the current generation.
   */
  logText(part: { text: string } & TracePartIdentity) {
    if (part?.text == null || !this.recordPart("text", part)) return
    const generation = this.generationFor(part)
    if (!generation) return
    generation.text.push(String(part.text))
    const span = this.spans.find((s) => s.spanId === generation.spanId)
    if (span?.endTime !== undefined) {
      span.output = generation.text.join("")
      this.snapshot()
    }
  }

  /** Record only reasoning actually exposed by the provider, regardless of terminal display. */
  logReasoning(part: { text: string } & TracePartIdentity) {
    try {
      if (!this.rootSpanId || !part?.text || !this.recordPart("reasoning", part)) return
      const now = Date.now()
      this.spans.push({
        spanId: randomUUIDv7(),
        parentSpanId: this.generationFor(part)?.spanId ?? this.rootSpanId,
        name: "reasoning",
        kind: "span",
        startTime: now,
        endTime: now,
        status: "ok",
        output: part.text,
        attributes: { sessionId: this.sessionId, messageId: part.messageID, providerExposed: true },
      })
      this.snapshot()
    } catch {
      // best-effort
    }
  }

  /**
   * Log a custom span (e.g., fingerprint detection, skill selection).
   * Used for internal operations that aren't LLM generations or tool calls.
   */
  logSpan(span: {
    name: string
    startTime: number
    endTime: number
    status?: "ok" | "error"
    input?: unknown
    output?: unknown
    attributes?: Record<string, unknown>
  }) {
    if (!this.rootSpanId) return
    try {
      this.spans.push({
        spanId: randomUUIDv7(),
        parentSpanId: this.rootSpanId,
        name: span.name,
        kind: "span",
        startTime: span.startTime,
        endTime: span.endTime,
        status: span.status ?? "ok",
        input: span.input,
        output: span.output,
        attributes: span.attributes,
      })
      this.snapshot()
    } catch {
      // best-effort
    }
  }

  /** One request span per stream invocation, with content stored once per session/hash. */
  logLLMRequest(request: LLMRequestSnapshot) {
    if (!this.rootSpanId || request.sessionID !== this.sessionId) return
    try {
      if (!this.recordPart("llm-request", { id: request.requestID, messageID: request.messageID })) return
      const hashes: string[] = []
      const snapshot = (field: string, content: unknown) => {
        const hash = createHash("sha256")
          .update(typeof content === "string" ? content : snapshotJSON(content))
          .digest("hex")
        const key = `${field}:${hash}`
        hashes.push(key)
        return this.requestSnapshotHashes.has(key) ? { hash } : { hash, content }
      }
      // Clone only the allowlisted catalog fields; callers must never pass provider options.
      const tools = JSON.parse(snapshotJSON(request.tools))
      this.spans.push({
        spanId: randomUUIDv7(),
        parentSpanId: this.rootSpanId,
        name: "llm-request",
        kind: "span",
        startTime: request.startTime,
        endTime: request.startTime,
        status: "ok",
        model: { modelId: request.modelID, providerId: request.providerID, variant: request.variant },
        attributes: {
          sessionId: request.sessionID,
          messageId: request.messageID,
          userMessageId: request.userMessageID,
          agent: request.agent,
          requestId: request.requestID,
          captureBoundary: "before-streamText",
        },
        input: {
          system: snapshot("system", request.system),
          tools: snapshot("tools", tools),
          ...(request.instructions !== undefined && { instructions: snapshot("instructions", request.instructions) }),
        },
      })
      for (const hash of hashes) this.requestSnapshotHashes.add(hash)
      this.metadata.captureOmissions = this.metadata.captureOmissions?.filter(
        (item) => !item.startsWith("effective_system_prompt:") && !item.startsWith("resolved_tool_catalog:"),
      )
      this.snapshot()
    } catch {
      Log.Default.debug("[tracing] failed to record LLM request")
    }
  }

  /**
   * Build a TraceFile snapshot of the current state (in-progress or complete).
   * Used for incremental writes and live viewing.
   */
  private buildTraceFile(error?: string): TraceFile {
    const endTime = Date.now()
    const sanitize = (n: number) => (Number.isFinite(n) ? n : 0)

    // Snapshot the spans array and metadata to isolate from concurrent mutations.
    // Normalize BigInts at the serialization boundary without mutating live span data.
    let snapshotSpans: TraceSpan[]
    let snapshotMetadata: TraceFile["metadata"]
    try {
      snapshotSpans = JSON.parse(JSON.stringify(this.spans, bigintReplacer))
      snapshotMetadata = JSON.parse(JSON.stringify(this.metadata, bigintReplacer))
    } catch {
      // If spans contain non-serializable data, fall back to reference (best-effort)
      snapshotSpans = this.spans
      snapshotMetadata = this.metadata
    }

    snapshotSpans = capSpansForSerialization(snapshotSpans)
    const elisionMarkers = snapshotSpans.filter(
      (span) => span.spanId.startsWith("elided-") && typeof span.attributes?.elided === "number",
    )
    const omittedSpans = elisionMarkers.reduce((count, span) => count + Number(span.attributes!.elided), 0)
    const retainedSpans = snapshotSpans.length - elisionMarkers.length

    return {
      version: 2,
      traceId: this.traceId,
      sessionId: (this.sessionId || "unknown").replace(/[/\\.:]/g, "_"),
      startedAt: new Date(this.startTime).toISOString(),
      endedAt: new Date(endTime).toISOString(),
      metadata: snapshotMetadata,
      spans: snapshotSpans,
      ...((omittedSpans || this.deduplicationKeysEvicted) && {
        omissions: {
          ...(omittedSpans > 0 && {
            spans: {
              original: retainedSpans + omittedSpans,
              retained: retainedSpans,
              omitted: omittedSpans,
              limit: MAX_SERIALIZED_SPANS,
            },
          }),
          ...(this.deduplicationKeysEvicted > 0 && {
            deduplicationKeys: { evicted: this.deduplicationKeysEvicted, limit: 20_000 },
          }),
        },
      }),
      summary: {
        totalTokens: sanitize(this.totalTokens),
        totalCost: sanitize(this.totalCost),
        totalToolCalls: this.toolCallCount,
        totalGenerations: this.generationCount,
        duration: sanitize(endTime - this.startTime),
        status: error
          ? "error"
          : this.currentGenerationSpanId || this.spans.some((span) => span.kind === "tool" && span.endTime === undefined)
            ? "running"
            : "completed",
        ...(error && { error }),
        tokens: {
          input: sanitize(this.tokensBreakdown.input),
          output: sanitize(this.tokensBreakdown.output),
          reasoning: sanitize(this.tokensBreakdown.reasoning),
          cacheRead: sanitize(this.tokensBreakdown.cacheRead),
          cacheWrite: sanitize(this.tokensBreakdown.cacheWrite),
        },
      },
    }
  }

  /**
   * Write an incremental snapshot to disk.
   * Called automatically after each span completion. Best-effort — never blocks.
   */
  private snapshot() {
    if (!this.snapshotDir || !this.sessionId) return
    // altimate_change start — M2 fix: when debounce drops this call, record
    // that another snapshot is needed once the in-flight one settles.
    // Without this, the disk file lags memory whenever events arrive faster
    // than snapshots can complete (typical for bursty LLM turns).
    if (this.snapshotPending) {
      this.snapshotRequestedDuringPending = true
      return
    }
    // No new snapshots once endTrace has begun: the canonical write is now
    // endTrace's job, and a concurrent snapshot would capture state from
    // BEFORE endTrace's root-span mutation and could lose to-end-only fields.
    if (this.endTraceStarted) return
    // altimate_change end
    if (this.crashed) return // flushSync wrote the canonical crashed file; do NOT race it
    this.snapshotPending = true
    // altimate_change start — M2 fix: reset before kicking off, so any
    // snapshot() calls during this write set the dirty flag for our .finally.
    this.snapshotRequestedDuringPending = false
    // altimate_change end

    const trace = this.buildTraceFile()
    const safeId = (this.sessionId || "unknown").replace(/[/\\.:]/g, "_") || "unknown"
    const filePath = path.join(this.snapshotDir, `${safeId}.json`)
    const tmpPath = filePath + `.tmp.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`

    // Atomic write: write to temp file, then rename (prevents partial reads).
    // We re-check `this.crashed` immediately before rename so a flushSync that
    // ran *during* the write doesn't get clobbered.
    this.snapshotPromise = fs
      .mkdir(this.snapshotDir, { recursive: true })
      .then(() => fs.writeFile(tmpPath, JSON.stringify(trace, bigintReplacer, 2)))
      .then(() => {
        if (this.crashed) {
          // flushSync took over — drop the temp and bail
          return fs.unlink(tmpPath).catch(() => {})
        }
        return fs.rename(tmpPath, filePath)
      })
      .catch((err) => {
        Log.Default.debug(`[tracing] failed to write trace snapshot: ${err}`)
        fs.unlink(tmpPath).catch(() => {})
      })
      .finally(() => {
        this.snapshotPending = false
        this.snapshotPromise = undefined
        // altimate_change start — M2 fix: if any span was added (or any
        // snapshot was requested) while we were writing, schedule exactly
        // one follow-up to flush those changes. Bounded: at most one extra
        // write per "burst → quiet" cycle, regardless of burst size.
        // Skip the follow-up if endTrace has taken over the canonical write,
        // or if flushSync has marked the trace crashed.
        if (this.snapshotRequestedDuringPending && !this.crashed && !this.endTraceStarted) {
          this.snapshotRequestedDuringPending = false
          queueMicrotask(() => this.snapshot())
        }
        // altimate_change end
      })
  }

  /**
   * Get the trace file path for the current session (if tracing to a file).
   * Returns undefined if no FileExporter is configured or startTrace hasn't been called.
   */
  getTracePath(): string | undefined {
    if (!this.snapshotDir || !this.sessionId) return undefined
    const safeId = (this.sessionId || "unknown").replace(/[/\\.:]/g, "_") || "unknown"
    return path.join(this.snapshotDir, `${safeId}.json`)
  }

  /**
   * Wait for the on-disk snapshot to catch up with in-memory state.
   *
   * Drains both the current in-flight snapshot and any M2 follow-up snapshot
   * scheduled by its `.finally`. Bounded by `MAX_DRAIN_ITER` to guard against
   * pathological cases where events arrive faster than they can be drained.
   */
  async flush(): Promise<void> {
    // altimate_change start — M2 fix companion: drain follow-up snapshots so
    // callers (and tests) see disk == memory after flush() returns. Without
    // this drain loop, the M2 fix's queueMicrotask follow-up runs AFTER
    // flush() resolves and the disk still trails by one snapshot.
    const MAX_DRAIN_ITER = 16
    for (let i = 0; i < MAX_DRAIN_ITER; i++) {
      if (this.snapshotPromise) await this.snapshotPromise.catch(() => {})
      if (!this.snapshotRequestedDuringPending && !this.snapshotPromise) return
      // Yield so any queued microtask (the M2 follow-up) gets to run and
      // populate snapshotPromise for the next iteration to await.
      await new Promise<void>((r) => queueMicrotask(r))
    }
    // altimate_change end
  }

  /**
   * Attach domain-specific attributes to a span.
   *
   * Merges into the span's `attributes` map. Safe to call at any time —
   * if the target span doesn't exist, it's a no-op.
   *
   * @param attrs  Key-value pairs (use DE.* constants for well-known keys)
   * @param target Which span to attach to: "tool" (last tool span), "generation"
   *               (current generation), or "session" (root). Defaults to the most
   *               specific available span.
   */
  setSpanAttributes(attrs: Record<string, unknown>, target?: "tool" | "generation" | "session") {
    try {
      let span: TraceSpan | undefined
      if (target === "session") {
        span = this.spans.find((s) => s.spanId === this.rootSpanId)
      } else if (target === "generation") {
        span = this.spans.find((s) => s.spanId === this.currentGenerationSpanId)
      } else if (target === "tool") {
        // Find the last tool span
        for (let i = this.spans.length - 1; i >= 0; i--) {
          const s = this.spans[i]
          if (s?.kind === "tool") {
            span = s
            break
          }
        }
      } else {
        // Auto: prefer last tool span, then current generation, then session
        for (let i = this.spans.length - 1; i >= 0; i--) {
          const s = this.spans[i]
          if (s?.kind === "tool") {
            span = s
            break
          }
        }
        span ??= this.spans.find((s) => s.spanId === this.currentGenerationSpanId)
        span ??= this.spans.find((s) => s.spanId === this.rootSpanId)
      }

      if (!span) return

      // Merge — only non-undefined values; never overwrite with undefined
      if (!span.attributes) span.attributes = {}
      for (const [key, value] of Object.entries(attrs)) {
        if (value === undefined) continue
        // Guard against non-serializable values (circular refs, functions, etc.)
        try {
          const serialized = JSON.stringify(value, bigintReplacer)
          // JSON.stringify returns undefined for functions, symbols, etc.
          if (serialized === undefined) {
            span.attributes[key] = String(value)
          } else {
            span.attributes[key] = value
          }
        } catch {
          span.attributes[key] = String(value)
        }
      }
    } catch {
      // best-effort — domain attributes must never crash the tracer
    }
  }

  /**
   * Finalize the trace and send to all exporters.
   * Returns the result from the first exporter that succeeds (typically the file path).
   */
  async endTrace(error?: string): Promise<string | undefined> {
    // altimate_change start — M2 fix companion: claim the canonical write
    // BEFORE awaiting the in-flight snapshot so any follow-up snapshot the
    // in-flight one might schedule in its `.finally` is suppressed.
    //
    // Microtask-ordering invariant we rely on below: when an in-flight
    // snapshot resolves, its `.finally` runs synchronously inside the
    // promise chain — and only THEN does the `await this.snapshotPromise`
    // (line below) hand control back to this function. By that point, if
    // the .finally tried to schedule a follow-up snapshot via
    // `queueMicrotask`, the follow-up is queued but hasn't run yet. We set
    // `endTraceStarted=true` BEFORE the await, so whether the .finally
    // already checked the flag (during the await) or the queued microtask
    // runs after this point (calling `snapshot()` which re-checks at line
    // ~803), both paths see the flag and bail.
    this.endTraceStarted = true
    // M3 fix: if flushSync already wrote the canonical crashed file, return
    // the path to that file directly. Calling exporters would either bail
    // (FileExporter, via the per-session crash guard) or POST stale
    // "completed" data (HttpExporter). The crash signal is authoritative
    // across exporters once flushSync has fired.
    if (this.crashed) return this.getTracePath()
    // altimate_change end

    // Wait for any in-flight snapshot to complete before final write
    if (this.snapshotPromise) await this.snapshotPromise.catch(() => {})

    // Force-close any orphaned generation span
    this.currentGenerationSpanId = undefined
    abortOpenTools(this.spans, error ?? "Session ended before the tool completed")

    // Close root span
    const rootSpan = this.spans.find((s) => s.spanId === this.rootSpanId)
    if (rootSpan) {
      rootSpan.endTime = Date.now()
      rootSpan.status = error ? "error" : "ok"
      if (error) rootSpan.statusMessage = error
      const costStr = Number.isFinite(this.totalCost) ? this.totalCost.toFixed(4) : "0.0000"
      rootSpan.output = error
        ? `Error: ${error}`
        : `${this.generationCount} generations, ${this.toolCallCount} tool calls, ${this.totalTokens} tokens, $${costStr}`
    }

    const trace = this.buildTraceFile(error)

    // altimate_change start — trace: post-session summary (narrative, loops, topTools)
    this.enrichSummary(trace, error)
    // altimate_change end

    // Wrap each exporter call with a timeout to prevent hanging exporters
    // from blocking the entire endTrace call
    const EXPORTER_TIMEOUT_MS = 5_000
    const withTimeout = (p: Promise<string | undefined>, name: string) => {
      let timer: ReturnType<typeof setTimeout>
      const timeout = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          Log.Default.warn(`[tracing] Exporter "${name}" timed out after ${EXPORTER_TIMEOUT_MS}ms`)
          resolve(undefined)
        }, EXPORTER_TIMEOUT_MS)
      })
      return Promise.race([p, timeout]).finally(() => clearTimeout(timer))
    }

    const results = await Promise.allSettled(
      this.exporters.map((e) => {
        try {
          return withTimeout(Promise.resolve(e.export(trace)), e.name)
        } catch {
          return Promise.resolve(undefined)
        }
      }),
    )

    for (const r of results) {
      if (r.status === "fulfilled" && r.value) return r.value
    }
    return undefined
  }

  // altimate_change start — post-session summary enrichment shared by endTrace (async) and
  // finalizeSync (sync). Extracted verbatim so both write byte-identical summaries.
  private enrichSummary(trace: TraceFile, error?: string) {
    try {
      // Top tools by call count
      const toolCounts = new Map<string, { count: number; totalDuration: number }>()
      for (const span of this.spans) {
        if (span.kind !== "tool") continue
        const entry = toolCounts.get(span.name) ?? { count: 0, totalDuration: 0 }
        entry.count++
        entry.totalDuration += span.tool?.durationMs ?? 0
        toolCounts.set(span.name, entry)
      }
      const topTools = [...toolCounts.entries()]
        .sort((a, b) => b[1].count - a[1].count)
        .slice(0, 10)
        .map(([name, stats]) => ({ name, count: stats.count, totalDuration: stats.totalDuration }))
      trace.summary.topTools = topTools

      // Loops
      if (this.loopsDetected.length > 0) {
        trace.summary.loops = this.loopsDetected.map((l) => ({
          tool: l.tool,
          inputHash: l.inputHash,
          count: l.count,
          description: `${l.tool} called ${l.count} times with same input (hash: ${l.inputHash})`,
        }))
      }

      // Narrative
      const dur = formatDurationShort(trace.summary.duration)
      const top3 = topTools
        .slice(0, 3)
        .map((t) => t.name)
        .join(", ")
      const toolsStr = top3 ? ` using ${toolCounts.size} tools (${top3})` : ""
      const loopWarning =
        this.loopsDetected.length > 0 ? ` Warning: ${this.loopsDetected.length} loop(s) detected.` : ""
      const costStr = Number.isFinite(this.totalCost) ? `$${this.totalCost.toFixed(4)}` : "$0.0000"
      const statusPrefix = error ? `Failed after ${dur}` : `Completed in ${dur}`
      const llmStr =
        this.generationCount > 0 ? `. Made ${this.generationCount} LLM call${this.generationCount > 1 ? "s" : ""}` : ""
      trace.summary.narrative = `${statusPrefix}${llmStr}${toolsStr}.${loopWarning} Total cost: ${costStr}.`
    } catch {
      // Narrative generation must never crash the trace
    }
  }

  /**
   * Synchronous CLEAN finalize for clean shutdown paths (not a crash). Writes the complete trace
   * — closed root span, full summary (status "completed"), narrative/topTools — to disk with
   * `writeFileSync`, the same way `flushSync` does for crashes but WITHOUT the crashed marker.
   *
   * Why this exists: on a quiet/idle Bun **Worker thread** (the TUI worker after a turn finishes),
   * pending async `fs` writes from `snapshot()`/`endTrace()` are not flushed before the worker is
   * torn down — so an async finalize silently writes nothing. A synchronous write does not depend on
   * the worker's event loop being pumped.
   *
   * Limitation: writes only the local file (+ a sync maxFiles prune). It does NOT invoke async
   * `TraceExporter.export()`, so HTTP exporters don't receive the trace on this shutdown path — async
   * network can't complete on the stalling worker loop anyway. This is no worse than the prior state
   * (the broken TUI worker emitted no traces at all); HTTP-on-TUI-shutdown is a future enhancement.
   */
  finalizeSync(): string | undefined {
    try {
      if (!this.snapshotDir || !this.sessionId) return undefined
      // If flushSync already wrote the canonical (crashed) file, don't clobber it.
      if (this.crashed) return this.getTracePath()
      // Claim the canonical write so any in-flight/queued async snapshot bails at its crashed check.
      this.endTraceStarted = true
      this.crashed = true
      for (const exp of this.exporters) exp.markCrashed?.(this.sessionId)
      this.currentGenerationSpanId = undefined
      abortOpenTools(this.spans, "Session ended before the tool completed")
      const rootSpan = this.spans.find((s) => s.spanId === this.rootSpanId)
      if (rootSpan) {
        rootSpan.endTime = Date.now()
        rootSpan.status = "ok"
        const costStr = Number.isFinite(this.totalCost) ? this.totalCost.toFixed(4) : "0.0000"
        rootSpan.output = `${this.generationCount} generations, ${this.toolCallCount} tool calls, ${this.totalTokens} tokens, $${costStr}`
      }
      const trace = this.buildTraceFile() // no error → summary.status "completed" (or "running" if a gen is open)
      this.enrichSummary(trace)
      const safeId = (this.sessionId || "unknown").replace(/[/\\.:]/g, "_") || "unknown"
      const filePath = path.join(this.snapshotDir, `${safeId}.json`)
      fsSync.mkdirSync(this.snapshotDir, { recursive: true })
      fsSync.writeFileSync(filePath, JSON.stringify(trace, bigintReplacer, 2))
      // FileExporter: prune synchronously (this path bypasses export()'s async pruneOldTraces, so
      // without it the traces dir grows unbounded for a TUI-only user). Non-file exporters (HTTP):
      // fire best-effort so configured `tracing.exporters` still receive interactive-session traces
      // — fire-and-forget because async network can't be guaranteed on the stalling worker loop, but
      // the local file above is already guaranteed.
      for (const exp of this.exporters) {
        if (exp instanceof FileExporter) exp.pruneSync()
        else void Promise.resolve(exp.export(trace)).catch(() => {})
      }
      return filePath
    } catch {
      // best-effort — shutdown finalize must never throw
      return undefined
    }
  }
  // altimate_change end

  /**
   * Best-effort synchronous flush for process exit handlers.
   * Writes the current trace state to disk using Bun.write (synchronous I/O).
   * Does NOT call exporters — only writes the local file.
   *
   * Use this in SIGINT/SIGTERM/beforeExit handlers where async code may not run.
   */
  flushSync(error?: string) {
    try {
      if (!this.snapshotDir || !this.sessionId) return
      // Set crashed BEFORE writing so any in-flight async snapshot() will
      // bail out at its rename step instead of clobbering our crashed file.
      this.crashed = true
      // altimate_change start — M3 fix: notify every exporter that the current
      // session is crashed BEFORE writing the canonical file synchronously
      // below. Exporters that share a canonical write target (e.g. FileExporter)
      // can suppress in-flight or future writes for this session. Polymorphic
      // dispatch via the optional `markCrashed?` method — no instanceof check,
      // so custom exporters with similar semantics participate automatically.
      // Without this, an in-flight `await endTrace()` whose export() is
      // mid-writeFile (a 100+ms window on multi-MB traces) lands its rename
      // after this synchronous write and clobbers the crashed content.
      if (this.sessionId) {
        for (const exp of this.exporters) {
          exp.markCrashed?.(this.sessionId)
        }
      }
      // altimate_change end
      this.currentGenerationSpanId = undefined
      abortOpenTools(this.spans, error ?? "Process exited before the tool completed")
      const rootSpan = this.spans.find((s) => s.spanId === this.rootSpanId)
      if (rootSpan) {
        rootSpan.endTime = Date.now()
        rootSpan.status = error ? "error" : "ok"
        if (error) rootSpan.statusMessage = error
      }
      const trace = this.buildTraceFile(error || "Process exited before trace completed")
      trace.summary.status = "crashed"
      const safeId = (this.sessionId || "unknown").replace(/[/\\.:]/g, "_") || "unknown"
      const filePath = path.join(this.snapshotDir, `${safeId}.json`)
      // Must be synchronous — async writes won't complete before signal handler exits
      fsSync.mkdirSync(this.snapshotDir, { recursive: true })
      fsSync.writeFileSync(filePath, JSON.stringify(trace, bigintReplacer, 2))
    } catch {
      // best-effort — crash handler must never throw
    }
  }

  // ---------------------------------------------------------------------------
  // Static helpers for reading local traces
  // ---------------------------------------------------------------------------

  static getTracesDir(dir?: string): string {
    return dir ?? DEFAULT_TRACES_DIR
  }

  static async listTraces(dir?: string): Promise<Array<{ sessionId: string; file: string; trace: TraceFile }>> {
    const tracesDir = dir ?? DEFAULT_TRACES_DIR
    try {
      await fs.mkdir(tracesDir, { recursive: true })
      const files = await fs.readdir(tracesDir)
      const traces: Array<{ sessionId: string; file: string; trace: TraceFile }> = []

      for (const file of files) {
        if (!file.endsWith(".json")) continue
        try {
          const content = await fs.readFile(path.join(tracesDir, file), "utf-8")
          const trace: unknown = JSON.parse(content)
          // A file that parses but is not a trace (a foreign file in a user-set `tracing.dir`)
          // is skipped like a corrupted one: listing it would fail every caller that reads
          // its metadata or summary.
          if (!isTraceShaped(trace)) continue
          traces.push({ sessionId: trace.sessionId, file, trace })
        } catch {
          // Skip corrupted files
        }
      }

      traces.sort((a, b) => new Date(b.trace.startedAt).getTime() - new Date(a.trace.startedAt).getTime())
      return traces
    } catch {
      return []
    }
  }

  /**
   * List traces with pagination support.
   * Returns a page of traces plus total count for building pagination UI.
   */
  static async listTracesPaginated(
    dir?: string,
    options?: { offset?: number; limit?: number },
  ): Promise<{
    traces: Array<{ sessionId: string; file: string; trace: TraceFile }>
    total: number
    offset: number
    limit: number
  }> {
    const all = await Trace.listTraces(dir)
    const rawOffset = options?.offset ?? 0
    const rawLimit = options?.limit ?? 20
    const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.trunc(rawOffset)) : 0
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.trunc(rawLimit)) : 20
    return {
      traces: all.slice(offset, offset + limit),
      total: all.length,
      offset,
      limit,
    }
  }

  static async loadTrace(sessionId: string, dir?: string): Promise<TraceFile | null> {
    const tracesDir = dir ?? DEFAULT_TRACES_DIR
    try {
      const filePath = path.join(tracesDir, `${sessionId}.json`)
      const content = await fs.readFile(filePath, "utf-8")
      return JSON.parse(content) as TraceFile
    } catch {
      return null
    }
  }
}

// altimate_change start — trace: backward-compat aliases
/** @deprecated Use Trace instead */
export const Tracer = Trace
/** @deprecated Use Trace instead */
export type Tracer = Trace
/** @deprecated Use Trace instead */
export const Recap = Trace
/** @deprecated Use Trace instead */
export type Recap = Trace
// altimate_change end
