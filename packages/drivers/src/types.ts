/**
 * Shared types for the native connection manager.
 */

export interface ConnectionConfig {
  type: string
  [key: string]: unknown
}

export interface ConnectorResult {
  columns: string[]
  rows: any[][]
  row_count: number
  truncated: boolean
}

export interface SchemaColumn {
  name: string
  data_type: string
  nullable: boolean
}

export interface SchemaMetadata {
  schemas: string[]
  tables: Array<{ schema: string; name: string; type: string; columns: SchemaColumn[] }>
}

export interface ExecuteOptions {
  // altimate_change start — bounded extraction is enforced while consuming source rows
  /** Serialized row byte ceiling. Requires Connector.supportsResultByteLimit. */
  maxResultBytes?: number
  // altimate_change end
  // altimate_change start — PostgreSQL source extraction uses a pinned, rolled-back transaction
  /** PostgreSQL/DuckDB: rolled-back READ ONLY transaction; SQLite: scoped query_only pragma. */
  readOnly?: boolean
  // altimate_change end
  /** Cancel pending or active execution when the driver supports cancellation. */
  signal?: AbortSignal
  /** Skip the default LIMIT injection and post-truncation. Use when the caller
   *  needs the complete, untruncated result set (e.g. data-diff pipelines). */
  noLimit?: boolean
  /** Execution deadline for this call, in milliseconds. `0` uses the default.
   *  When omitted the driver resolves one from the connection's
   *  `query_timeout_ms`, then `ALTIMATE_SQL_QUERY_TIMEOUT_MS`, then the
   *  120 s default (see `query-timeout.ts`). */
  queryTimeoutMs?: number
  /** Cancel the statement on the server once this many milliseconds pass. Opt-in:
   *  `executeQuery` fills in `queryTimeoutMs` for every call, and when that deadline passes
   *  it aborts `signal` with a `QueryTimeoutError`, which abandons the statement but cancels
   *  nothing. So only callers that set this get a server-side deadline. Any other abort of
   *  `signal` cancels the statement with or without it. Databricks and Snowflake. */
  cancelAfterMs?: number
  /** DuckDB only: called once after handing this query to its helper; callback errors do not affect execution. */
  onDispatch?: () => void
}

/** Stable machine-readable code carried by every query deadline failure. */
export const QUERY_TIMEOUT_CODE = "QUERY_TIMEOUT"

/**
 * A query ran past its execution deadline.
 *
 * Carries a stable `code` so callers can tell a deadline from any other
 * failure without parsing text, and says whether the engine actually stopped
 * the work (`cancelled`) — a client-side deadline cannot always guarantee it.
 */
export class QueryTimeoutError extends Error {
  readonly code = QUERY_TIMEOUT_CODE
  readonly timeoutMs: number
  readonly engine: string
  readonly cancelled: boolean
  /** Session state discarded to stop the query (temp tables, `:memory:` data). */
  readonly stateLost: boolean
  /** Stopped before the statement was sent: nothing ran, so nothing needed cancelling. */
  readonly unsent: boolean

  constructor(opts: {
    engine: string
    timeoutMs: number
    cancelled?: boolean
    stateLost?: boolean
    detail?: string
    unsent?: boolean
    /** What to do next, when raising the query timeout would not help. */
    advice?: string
  }) {
    const unsent = opts.unsent ?? false
    const cancelled = !unsent && (opts.cancelled ?? true)
    super(
      `${QUERY_TIMEOUT_CODE}: ${opts.engine} query exceeded the ${formatDeadline(opts.timeoutMs)} execution deadline ` +
        (unsent
          ? "before it was sent, so it did not run. "
          : cancelled
            ? "and was cancelled. "
            : "and was abandoned; it may still be running on the server. ") +
        (opts.detail ? `${opts.detail} ` : "") +
        (opts.advice ??
          "Narrow the query (filters, a smaller sample, pre-aggregation) or set query_timeout_ms on the connection " +
            "or ALTIMATE_SQL_QUERY_TIMEOUT_MS to allow longer runs."),
    )
    this.name = "QueryTimeoutError"
    this.timeoutMs = opts.timeoutMs
    this.engine = opts.engine
    this.cancelled = cancelled
    this.stateLost = opts.stateLost ?? false
    this.unsent = unsent
  }
}

function formatDeadline(ms: number): string {
  return ms >= 1000 && ms % 1000 === 0 ? `${ms / 1000}s` : `${ms}ms`
}

/** Duck-typed so it survives module duplication and wrapped error shapes. */
export function isQueryTimeoutError(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { code?: unknown }).code === QUERY_TIMEOUT_CODE
}

/** Stable code for an unexpected local helper exit, distinct from a query deadline. */
export const LOCAL_ENGINE_PROCESS_EXITED = "LOCAL_ENGINE_PROCESS_EXITED"

export class LocalEngineProcessError extends Error {
  readonly code = LOCAL_ENGINE_PROCESS_EXITED
  readonly stateLost = true
  readonly engine: string
  readonly exitCode: number | null
  readonly signal: string | null
  readonly stderr: string

  constructor(opts: { engine: string; exitCode: number | null; signal: string | null; stderr: string }) {
    const cause = opts.signal ? `signal ${opts.signal}` : `exit code ${opts.exitCode ?? "unknown"}`
    super(`${LOCAL_ENGINE_PROCESS_EXITED}: ${opts.engine} helper process exited unexpectedly (${cause}).` +
      (opts.stderr.trim() ? ` Helper stderr: ${opts.stderr.trim()}` : ""))
    this.name = "LocalEngineProcessError"
    this.engine = opts.engine
    this.exitCode = opts.exitCode
    this.signal = opts.signal
    this.stderr = opts.stderr
  }
}

/** Duck-typed so helper failures remain identifiable through wrapper boundaries. */
export function isLocalEngineProcessError(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { code?: unknown }).code === LOCAL_ENGINE_PROCESS_EXITED
}

export interface Connector {
  // altimate_change start — callers must fail closed when byte-bounded transfer is unavailable
  readonly supportsResultByteLimit?: boolean
  // altimate_change end
  connect(): Promise<void>
  execute(sql: string, limit?: number, binds?: any[], options?: ExecuteOptions): Promise<ConnectorResult>
  listSchemas(): Promise<string[]>
  listTables(schema: string): Promise<Array<{ name: string; type: string }>>
  describeTable(schema: string, table: string): Promise<SchemaColumn[]>
  /** Document stores only: raw documents, bounded by `maxTimeMS` and cancellable through `signal`. */
  sampleDocuments?(
    schema: string,
    table: string,
    limit?: number,
    options?: { signal?: AbortSignal; maxTimeMS?: number },
  ): Promise<Record<string, unknown>[]>
  introspectSchema?(signal?: AbortSignal): Promise<SchemaMetadata>
  close(): Promise<void>
}
