/**
 * Register native connection handlers with the Dispatcher.
 *
 * Handles: sql.execute, sql.explain, sql.autocomplete, warehouse.list,
 * warehouse.test, warehouse.add, warehouse.remove, warehouse.discover,
 * schema.inspect
 */

import path from "path"
import { register } from "../dispatcher"
import { listSchemaTables } from "./schema-list"
import * as Registry from "./registry"
import { defaultInspectionSchema, resolveInspectionTable, resolveInspectionTarget } from "./inspection-target"
import { discoverContainers } from "./docker-discovery"
import { parseDbtProfiles } from "./dbt-profiles"
import { runDataDiff } from "./data-diff"
import { dbtProjectAdapterType, dbtRoute } from "./dbt-adapter-type"
import type {
  SqlExecuteParams,
  SqlExecuteResult,
  SqlExplainParams,
  SqlExplainResult,
  SqlAutocompleteParams,
  SqlAutocompleteResult,
  WarehouseListResult,
  WarehouseTestParams,
  WarehouseTestResult,
  WarehouseAddParams,
  WarehouseAddResult,
  WarehouseRemoveParams,
  WarehouseRemoveResult,
  WarehouseDiscoverResult,
  SchemaInspectParams,
  SchemaInspectResult,
  DbtProfilesParams,
  DbtProfilesResult,
  DataDiffParams,
  DataDiffResult,
} from "../types"
import type { ConnectionConfig, SchemaColumn } from "@altimateai/drivers"
import { isQueryTimeoutError } from "@altimateai/drivers/types"
import { executeQuery, type QueryContext } from "../query-execution"
import { executeWithAliasRepair } from "../alias-repair"
import { Telemetry } from "../../../telemetry"

// ---------------------------------------------------------------------------
// dbt-first execution strategy
// ---------------------------------------------------------------------------

/** Cached dbt adapter (lazily created on first use). */
let dbtAdapter: any | null | undefined = undefined

// altimate_change start — single-flight adapter creation.
// Two concurrent `warehouse`-less calls used to construct the adapter twice, and
// construction is expensive: it spawns a detached Python bridge, rebuilds the
// manifest and starts file watchers. Share one in-flight promise instead. The
// permanent negative cache (`dbtAdapter === null`) is unchanged — a project that
// becomes valid mid-session is still not retried.
let dbtAdapterInflight: Promise<any | null> | undefined
/** The project root the cached attempt read from the dbt config; null when it found none. */
let dbtProjectRoot: string | null = null
/** The Python the cached attempt runs dbt with; null when it found no config. */
let dbtPythonPath: string | null = null
/** The dbt-integration mode (`dbtIntegration`) the cached attempt read; null when it found no config or none was set. */
let dbtIntegrationMode: string | null = null

/** Test seams for the single-flight. Production leaves `readConfig` unset. */
export const dbtAdapterInternals: {
  /** Replaces the dbt config read, so a test can hold an attempt open. */
  readConfig?: () => Promise<unknown>
  /** Replaces dbt-tools' adapter creation, so a test can see which integration modes were tried. */
  create?: (config: any, options?: { targetPath?: string }) => Promise<any>
  /** Replaces the check for dbt-integration's lineage, which a test's fake adapter provides itself. */
  hasModelLineage?: (adapter?: unknown) => boolean
  /** Adapter creation attempts since the last reset — what single-flight bounds. */
  attempts: number
  /** Cache writes since the last reset: only the attempt that owns the slot writes. */
  writes: number
  /** Whether an attempt is currently in flight. */
  inflight: () => boolean
} = { attempts: 0, writes: 0, inflight: () => dbtAdapterInflight !== undefined }

/**
 * Resolve the dbt adapter for this project, or null when there is no usable dbt
 * project. Idempotent, single-flight, and permanently negative once it has failed.
 */
async function ensureDbtAdapter(): Promise<any | null> {
  if (dbtAdapter !== undefined) return dbtAdapter
  if (dbtAdapterInflight) return dbtAdapterInflight

  // The slot is released only by the attempt that owns it: `resetDbtAdapter()` mid-flight
  // lets a second attempt start, and the first one's settle must not clear the second's
  // slot — that would hand the next caller a third adapter behind the second's back.
  let mine: Promise<any | null> | undefined
  // Likewise the cache: a superseded attempt returns its result to the callers that
  // awaited it but must not publish it, or it would overwrite what the newer attempt
  // stored. Every write goes through here.
  const publish = (value: any | null, root?: string): any | null => {
    if (dbtAdapterInflight === mine) {
      dbtAdapter = value
      dbtRoute.root = value ? (root ?? null) : null
      dbtAdapterInternals.writes += 1
    }
    return value
  }
  mine = (async () => {
    dbtAdapterInternals.attempts += 1
    try {
      // Check if dbt config exists
      const { read: readDbtConfig } = await import(
        "../../../../../dbt-tools/src/config"
      )
      const dbtConfig = dbtAdapterInternals.readConfig
        ? ((await dbtAdapterInternals.readConfig()) as Awaited<ReturnType<typeof readDbtConfig>>)
        : await readDbtConfig()
      if (dbtAdapterInflight === mine) {
        dbtProjectRoot = typeof dbtConfig?.projectRoot === "string" ? dbtConfig.projectRoot : null
        dbtPythonPath = typeof dbtConfig?.pythonPath === "string" ? dbtConfig.pythonPath : null
        dbtIntegrationMode = typeof dbtConfig?.dbtIntegration === "string" ? dbtConfig.dbtIntegration : null
      }
      if (!dbtConfig) return publish(null)

      // Check if dbt_project.yml exists
      const fs = await import("fs")
      if (
        !fs.existsSync(path.join(dbtConfig.projectRoot, "dbt_project.yml"))
      ) {
        return publish(null)
      }

      // Create the adapter. Its dbt commands write their artifacts to a folder of their own: the project's
      // target/manifest.json is the user's (and other tools'), and a tool's compile or show would rewrite
      // it with compiled SQL for only the nodes that command compiled.
      // Only in the modes whose dbt-integration reads the artifacts back from where dbt wrote them. The others
      // read <project>/target, so dbt is told to write there: an inherited DBT_TARGET_PATH would leave them
      // reading a manifest this parse didn't write. That rewrites the user's own target/manifest.json in those
      // modes, as before this folder existed: the integration has no other place to read it from. Absolute
      // either way: dbt runs in the project, so a relative path would land inside it a second time.
      const create = dbtAdapterInternals.create ?? (await import("../../../../../dbt-tools/src/adapter")).create
      const options = {
        targetPath: SEPARATE_TARGET_MODES.has(dbtConfig.dbtIntegration || "core")
          ? path.resolve(await dbtToolTargetPath(dbtConfig.projectRoot))
          : path.resolve(dbtConfig.projectRoot, "target"),
      }
      return publish(await create(dbtConfig, options), dbtConfig.projectRoot)
    } catch {
      // dbt-tools not available or config invalid — fall back to native
      return publish(null)
    } finally {
      if (dbtAdapterInflight === mine) dbtAdapterInflight = undefined
    }
  })()
  dbtAdapterInflight = mine
  return mine
}

/**
 * The dbt-integration modes (dbt.json's `dbtIntegration`, `core` when unset) that read the manifest back from the
 * target path dbt itself reports, DBT_TARGET_PATH included. Fusion and dbt Cloud read `<project>/target` whatever
 * dbt was told, so dbt writes there for them: a separate folder, or an inherited DBT_TARGET_PATH, would leave them
 * reading a manifest nothing updates.
 */
export const SEPARATE_TARGET_MODES: ReadonlySet<string> = new Set(["core", "corecommand"])

/** The folder, inside the project's target folder, where the tools' dbt adapter writes its dbt artifacts. */
export const DBT_TOOL_TARGET_DIR = ".altimate-code"

/** Where the tools' dbt adapter has dbt write manifest.json and the rest: never the project's own target folder. */
export async function dbtToolTargetPath(projectRoot: string): Promise<string> {
  const { resolveDbtTargetPath } = await import("../../validators/validator-utils")
  return path.join(await resolveDbtTargetPath(projectRoot), DBT_TOOL_TARGET_DIR)
}

/** Where a `warehouse`-less call would actually go. */
export type DefaultTarget =
  | {
      source: "dbt"
      type?: string
      /** Where execution actually lands if the dbt attempt yields nothing. `sql.execute`
       * falls back to the registry not only when dbt is absent, but whenever
       * `tryExecuteViaDbt` returns null — an unrecognised result shape, or any throw.
       * A caller deciding anything about this call has to consider both targets. */
      fallback?: { type: string; name: string }
    }
  | { source: "registry"; type: string; name: string }
  | { source: "none" }

/**
 * Resolve the target a call with no `warehouse` would reach, mirroring the resolution
 * the handler for `op` performs itself — so a caller inspecting the target ahead of
 * time cannot disagree with where execution actually lands.
 *
 * Only `sql.execute` consults dbt. `sql.explain` and `schema.inspect` are
 * registry-only, and must stay that way: resolving them through dbt would drag
 * adapter construction (Python bridge, manifest rebuild, file watchers) onto paths
 * that never touch dbt today.
 *
 * For the dbt path the reported `type` is the project's adapter type, which is what
 * decides *which* warehouse the profile reaches. It is left undefined when it cannot
 * be established — the adapter coalesces an unknown type to the string "unknown", and
 * the call can throw before initialisation completes.
 */
export async function resolveDefaultTarget(
  op: "sql.execute" | "sql.explain" | "schema.inspect",
): Promise<DefaultTarget> {
  if (op === "sql.execute") {
    const adapter = await ensureDbtAdapter()
    if (adapter) {
      let type: string | undefined
      try {
        const reported = adapter.getAdapterType?.()
        if (typeof reported === "string" && reported && reported.toLowerCase() !== "unknown") type = reported
      } catch {
        // Adapter not initialised far enough to answer; leave the type undetermined.
      }
      if (!type) type = await adapterTypeFromManifest()
      const warehouses = Registry.list().warehouses
      const fallback = warehouses.length > 0 ? { type: warehouses[0].type, name: warehouses[0].name } : undefined
      return { source: "dbt", type, fallback }
    }
  }

  const warehouses = Registry.list().warehouses
  if (warehouses.length === 0) return { source: "none" }
  return { source: "registry", type: warehouses[0].type, name: warehouses[0].name }
}

/** Fallback adapter type: the dbt manifest records it as `metadata.adapter_type`. */
async function adapterTypeFromManifest(): Promise<string | undefined> {
  return (await dbtProjectAdapterType()).type
}
// altimate_change end

/**
 * Try to execute SQL via dbt's adapter (which uses profiles.yml for connection).
 * Returns null if dbt is not available or not configured — caller should fall back
 * to native driver.
 *
 * This is the preferred path when working in a dbt project: dbt already knows
 * how to connect, so users don't need to configure a separate connection.
 */
async function tryExecuteViaDbt(
  sql: string,
  limit?: number,
  timeoutMs?: number,
  context?: QueryContext,
): Promise<SqlExecuteResult | null> {
  try {
    const raw = await executeQuery<any>({ type: "dbt" }, { queryTimeoutMs: timeoutMs }, context, async (options) => {
      const adapter = await ensureDbtAdapter()
      options.signal?.throwIfAborted()
      if (!adapter) return null
      return limit
        ? adapter.immediatelyExecuteSQLWithLimit(sql, "", limit)
        : adapter.immediatelyExecuteSQL(sql, "")
    })

    // QueryExecutionResult has: { columnNames, columnTypes, data, rawSql, compiledSql }
    // where data is Record<string, unknown>[] (array of row objects)
    if (raw && raw.columnNames && Array.isArray(raw.data)) {
      const columns: string[] = raw.columnNames
      const allRows = raw.data.map((row: Record<string, unknown>) =>
        columns.map((c) => row[c]),
      )
      // The adapter already applies the limit, so allRows.length <= limit.
      // We report truncated=true when exactly limit rows were returned (likely more exist).
      const truncated = limit ? allRows.length >= limit : false
      const rows = allRows
      return {
        columns,
        rows,
        row_count: rows.length,
        truncated,
      }
    }

    // Legacy format: raw.table with column_names/rows arrays
    if (raw && raw.table) {
      const columns = raw.table.column_names ?? raw.table.columns ?? []
      const rows = raw.table.rows ?? []
      const truncated = limit ? rows.length > limit : false
      const trimmedRows = truncated ? rows.slice(0, limit) : rows
      return {
        columns,
        rows: trimmedRows,
        row_count: trimmedRows.length,
        truncated,
      }
    }

    // Array of objects (e.g. from direct query)
    if (raw && Array.isArray(raw)) {
      if (raw.length === 0) return { columns: [], rows: [], row_count: 0, truncated: false }
      const columns = Object.keys(raw[0])
      const rows = raw.map((r: any) => columns.map((c) => r[c]))
      return { columns, rows, row_count: rows.length, truncated: false }
    }

    return null // Unknown result format — fall back to native
  } catch (e) {
    // A deadline or abort is not "dbt unavailable": the query may still be running, and
    // re-running it on the native driver would double the work and the wait.
    if (isQueryTimeoutError(e) || context?.signal?.aborted || (e instanceof Error && e.name === "AbortError")) throw e
    // dbt execution failed — fall back to native driver silently
    return null
  }
}

/** The project's dbt adapter, created on first use; null when there is no usable dbt project. */
export function getDbtAdapter(): Promise<any | null> {
  return ensureDbtAdapter()
}

/**
 * Whether the dbt-integration in use answers a model's lineage. Asking starts nothing: an adapter
 * already started answers for itself, and before that its class's prototype does.
 */
export async function dbtAdapterHasLineage(): Promise<boolean> {
  if (dbtAdapterInternals.hasModelLineage) return dbtAdapterInternals.hasModelLineage(dbtAdapter ?? undefined)
  try {
    return (await import("../../../../../dbt-tools/src/adapter")).hasModelLineage(dbtAdapter ?? undefined)
  } catch {
    // dbt-tools not available
    return false
  }
}

/**
 * The running dbt adapter's note when its last parse had errors and the manifest dbt wrote is missing
 * what failed to parse (dbt Fusion), or undefined. Asking starts nothing: with no adapter running there
 * is no parse to ask about. For an answer read from a `manifest` file, only when it is the one the
 * adapter's parses read: another in the same project (a deferral manifest, say) came from another parse.
 */
export async function dbtPartialManifestNote(manifest?: string): Promise<
  { message: string; errors: { file_path: string; message: string }[]; omitted_errors?: number } | undefined
> {
  const adapter = dbtAdapter
  if (!adapter) return undefined
  try {
    if (manifest !== undefined) {
      const { realpathSync } = await import("fs")
      // path.relative ignores case on win32.
      if (path.relative(realpathSync(adapter.getManifestPath()), realpathSync(manifest))) return undefined
    }
    const { partialManifestNote } = await import("../../../../../dbt-tools/src/partial-manifest")
    return partialManifestNote(adapter, dbtProjectRoot ?? undefined)
  } catch {
    // dbt-tools not available, or no such manifest
    return undefined
  }
}

/**
 * Stops the cached dbt adapter (its Python bridge and file watchers), for a server that is shutting
 * down. An attempt still starting is stopped once it settles.
 */
export async function disposeDbtAdapter(): Promise<void> {
  const settled = dbtAdapter
  const inflight = dbtAdapterInflight
  resetDbtAdapter()
  void inflight?.then((adapter) => adapter?.dispose?.()).catch(() => {})
  await settled?.dispose?.().catch(() => {})
}

/** The dbt project's root as the adapter finds it: a dbt.json, or a walk up from the working directory. */
export async function getDbtProjectRoot(): Promise<string | undefined> {
  // Once an adapter attempt has settled, reuse the root it read rather than reading the config again.
  if (dbtAdapter !== undefined) return dbtProjectRoot ?? undefined
  try {
    const config = dbtAdapterInternals.readConfig
      ? await dbtAdapterInternals.readConfig()
      : await (await import("../../../../../dbt-tools/src/config")).read()
    const root = (config as { projectRoot?: unknown } | null)?.projectRoot
    return typeof root === "string" ? root : undefined
  } catch {
    return undefined
  }
}

/** The Python the dbt adapter runs dbt with, once an attempt has read the dbt config. */
export function getDbtPythonPath(): string | undefined {
  return dbtPythonPath ?? undefined
}

/** The dbt-integration mode the dbt adapter was started in, once an attempt has read the dbt config. */
export function getDbtIntegration(): string | undefined {
  return dbtIntegrationMode ?? undefined
}

/** Reset dbt adapter (for testing). */
export function resetDbtAdapter(): void {
  dbtAdapter = undefined
  dbtRoute.root = undefined
  // altimate_change — drop any in-flight creation too, or a test that resets mid-flight
  // would still receive the previous adapter.
  dbtAdapterInflight = undefined
  dbtAdapterInternals.attempts = 0
  dbtAdapterInternals.writes = 0
  dbtProjectRoot = null
  dbtPythonPath = null
  dbtIntegrationMode = null
}

// ---------------------------------------------------------------------------
// Telemetry helpers
// ---------------------------------------------------------------------------

export function detectQueryType(sql: string | null | undefined): string {
  if (!sql || typeof sql !== "string") return "OTHER"
  const trimmed = sql.trim().toUpperCase()
  if (trimmed.startsWith("SELECT") || trimmed.startsWith("WITH")) return "SELECT"
  if (trimmed.startsWith("INSERT")) return "INSERT"
  if (trimmed.startsWith("UPDATE")) return "UPDATE"
  if (trimmed.startsWith("DELETE")) return "DELETE"
  if (trimmed.startsWith("CREATE") || trimmed.startsWith("ALTER") || trimmed.startsWith("DROP")) return "DDL"
  if (trimmed.startsWith("SHOW") || trimmed.startsWith("DESCRIBE") || trimmed.startsWith("EXPLAIN")) return "SHOW"
  return "OTHER"
}

export function categorizeQueryError(e: unknown): string {
  const msg = String(e).toLowerCase()
  if (msg.includes("syntax")) return "syntax_error"
  if (msg.includes("permission") || msg.includes("denied") || msg.includes("access")) return "permission_denied"
  if (msg.includes("timeout")) return "timeout"
  if (msg.includes("connection") || msg.includes("closed") || msg.includes("terminated")) return "connection_lost"
  return "other"
}

function getWarehouseType(warehouseName?: string): string {
  if (!warehouseName) {
    const warehouses = Registry.list().warehouses
    if (warehouses.length > 0) return warehouses[0].type
    return "unknown"
  }
  return Registry.getConfig(warehouseName)?.type ?? "unknown"
}

/**
 * Dialect-aware EXPLAIN plan describing how a warehouse should be asked for
 * a query plan.
 *
 *   - `prefix`: the statement prefix to prepend to the SQL ("" means this
 *     warehouse cannot be EXPLAIN'd via a simple statement prefix — the
 *     handler will return a clear error instead of issuing a broken query)
 *   - `actuallyAnalyzed`: whether the prefix actually runs the query and
 *     reports runtime stats. The caller requested `analyze=true`, but some
 *     warehouses silently downgrade to plan-only (e.g. Snowflake), so we
 *     reflect the true mode back to the user in the result envelope.
 */
export interface ExplainPlan {
  prefix: string
  actuallyAnalyzed: boolean
}

/**
 * Build a dialect-aware EXPLAIN plan for the given warehouse type.
 *
 * Warehouse-specific notes:
 *   - Snowflake: `EXPLAIN USING TEXT`. No ANALYZE variant — silently downgraded.
 *   - PostgreSQL: `EXPLAIN` or `EXPLAIN (ANALYZE, BUFFERS)` for runtime stats.
 *   - Redshift: plain `EXPLAIN` only. Redshift does NOT support ANALYZE.
 *   - MySQL / MariaDB: `EXPLAIN` or `EXPLAIN ANALYZE` (MySQL 8+).
 *   - DuckDB: `EXPLAIN` or `EXPLAIN ANALYZE`.
 *   - Databricks / Spark: `EXPLAIN` or `EXPLAIN FORMATTED`.
 *   - ClickHouse: `EXPLAIN` (no ANALYZE form accepted via statement prefix).
 *   - Trino: `EXPLAIN` or `EXPLAIN ANALYZE`.
 *   - BigQuery: uses a dry-run API instead of any EXPLAIN statement. Not
 *     supported via this code path — return empty prefix.
 *   - Oracle: `EXPLAIN PLAN FOR` stores the plan in PLAN_TABLE rather than
 *     returning it, so a bare prefix does not produce output. Not supported.
 *   - SQL Server: requires `SET SHOWPLAN_TEXT ON` as a session setting.
 *     Not supported via statement prefix.
 */
export function buildExplainPlan(warehouseType: string | undefined, analyze: boolean): ExplainPlan {
  const type = (warehouseType ?? "").toLowerCase()
  switch (type) {
    case "snowflake":
      // Snowflake: no ANALYZE; USING TEXT returns a readable plan.
      return { prefix: "EXPLAIN USING TEXT", actuallyAnalyzed: false }
    case "postgres":
    case "postgresql":
      return analyze
        ? { prefix: "EXPLAIN (ANALYZE, BUFFERS)", actuallyAnalyzed: true }
        : { prefix: "EXPLAIN", actuallyAnalyzed: false }
    case "redshift":
      // Redshift supports only plain EXPLAIN — no ANALYZE/BUFFERS.
      return { prefix: "EXPLAIN", actuallyAnalyzed: false }
    case "mysql":
    case "mariadb":
      // MySQL 8+ supports `EXPLAIN ANALYZE`. Older versions will reject it
      // at the warehouse and the error will be surfaced to the caller.
      return analyze
        ? { prefix: "EXPLAIN ANALYZE", actuallyAnalyzed: true }
        : { prefix: "EXPLAIN", actuallyAnalyzed: false }
    case "duckdb":
      return analyze
        ? { prefix: "EXPLAIN ANALYZE", actuallyAnalyzed: true }
        : { prefix: "EXPLAIN", actuallyAnalyzed: false }
    case "databricks":
    case "spark":
      // Databricks/Spark `EXPLAIN FORMATTED` returns a more detailed plan but
      // does not actually execute the query — still a plan-only mode.
      return { prefix: analyze ? "EXPLAIN FORMATTED" : "EXPLAIN", actuallyAnalyzed: false }
    case "clickhouse":
      return { prefix: "EXPLAIN", actuallyAnalyzed: false }
    case "trino":
      return analyze
        ? { prefix: "EXPLAIN ANALYZE", actuallyAnalyzed: true }
        : { prefix: "EXPLAIN", actuallyAnalyzed: false }
    case "bigquery":
      // BigQuery has no EXPLAIN statement — the correct answer is a dry-run
      // job via the BigQuery API, which this tool does not support today.
      return { prefix: "", actuallyAnalyzed: false }
    case "oracle":
      // Oracle's `EXPLAIN PLAN FOR` stores the plan in PLAN_TABLE and returns
      // no rows, so a statement-prefix approach does not work. Callers would
      // need a follow-up `SELECT * FROM TABLE(DBMS_XPLAN.DISPLAY)`.
      return { prefix: "", actuallyAnalyzed: false }
    case "mssql":
    case "sqlserver":
      // SQL Server requires `SET SHOWPLAN_TEXT ON` as a session setting,
      // not a statement prefix. Not supported via this code path.
      return { prefix: "", actuallyAnalyzed: false }
    default:
      // Unknown warehouse — fall back to plain EXPLAIN and let the driver
      // surface a real error if it does not understand the syntax.
      return analyze
        ? { prefix: "EXPLAIN ANALYZE", actuallyAnalyzed: true }
        : { prefix: "EXPLAIN", actuallyAnalyzed: false }
  }
}

/** @deprecated Use buildExplainPlan for richer metadata about the plan mode. */
export function buildExplainPrefix(warehouseType: string | undefined, analyze: boolean): string {
  return buildExplainPlan(warehouseType, analyze).prefix
}

// altimate_change start — actionable alternatives for unsupported EXPLAIN
function explainAlternative(warehouseType: string | undefined): string {
  switch ((warehouseType ?? "").toLowerCase()) {
    case "bigquery":
      return "Use the BigQuery Console's Query Explanation tab, or run a dry-run query via `bq query --dry_run`."
    case "oracle":
      return "Use `EXPLAIN PLAN FOR <sql>` followed by `SELECT * FROM TABLE(DBMS_XPLAN.DISPLAY)` in your SQL client."
    case "mssql":
    case "sqlserver":
      return "Use `SET SHOWPLAN_TEXT ON` in SSMS or Azure Data Studio before running the query."
    default:
      return "This warehouse requires a different plan mechanism that sql_explain cannot issue directly."
  }
}
// altimate_change end

/**
 * Translate a raw warehouse/Registry error into an actionable message.
 *
 * Verbatim driver errors like "Connection ? not found. Available: (none)" are
 * useless to an LLM caller that has no way to fix them. Detect common patterns
 * and rewrite them with concrete next steps.
 */
export function translateExplainError(
  raw: unknown,
  warehouseName: string | undefined,
  availableWarehouses: string[],
): string {
  const msg = raw instanceof Error ? raw.message : String(raw)

  // Connection/warehouse lookup failures.
  if (/Connection\s+.+\s+not found/i.test(msg) || /warehouse\s+.+\s+not found/i.test(msg)) {
    if (availableWarehouses.length > 0) {
      return `Warehouse ${JSON.stringify(warehouseName ?? "")} is not configured. Available warehouses: ${availableWarehouses.join(", ")}. Pass one of these as the 'warehouse' parameter, or omit it to use the default.`
    }
    return "No warehouses are configured. Run `warehouse_add` to set one up before calling sql_explain."
  }

  // Unsubstituted-placeholder compilation errors.
  //
  // Bind placeholders come in three flavours: positional `?` (MySQL / JDBC),
  // numbered `$1`, `$2`, ... (PostgreSQL), and named `:name` (Oracle / SQLite /
  // some SQLAlchemy dialects). Drivers phrase the resulting syntax error in
  // many different ways — Snowflake says "unexpected ?", PostgreSQL says
  // `syntax error at or near "$1"`, Oracle says `ORA-00911: invalid character`,
  // etc. Rather than enumerate every phrasing, detect a bind-token next to a
  // syntax-error keyword and translate them all to the same guidance.
  const isSyntaxError = /syntax error|invalid character|unexpected token/i.test(msg)
  // Match a bind token that is delimited by whitespace, start/end, or a quote.
  // The negative lookbehind `(?<!\w)` prevents matching `$1` inside identifiers.
  const containsBindToken =
    /(?<!\w)\?(?!\w)/.test(msg) ||
    /(?<!\w)\$\d+/.test(msg) ||
    /(?<!\w):[a-zA-Z_]\w*/.test(msg)
  // PostgreSQL surfaces bind-param issues with its own distinctive phrasing.
  const isPgBindError = /there is no parameter \$\d+/i.test(msg)
  if ((isSyntaxError && containsBindToken) || isPgBindError) {
    return "SQL compilation error: the query contains an unsubstituted bind placeholder (`?`, `$1`, or `:name`). sql_explain does not support parameterized queries — inline the literal values before calling."
  }

  // Snowflake-specific: ANALYZE not supported.
  if (/EXPLAIN\s+ANALYZE/i.test(msg) && /not\s+supported/i.test(msg)) {
    return "This warehouse does not support EXPLAIN ANALYZE. Retry with analyze=false to get a plan-only EXPLAIN."
  }

  // Permission denials.
  if (/permission\s+denied/i.test(msg) || /access\s+denied/i.test(msg) || /insufficient\s+privilege/i.test(msg)) {
    return `The warehouse user lacks permission to EXPLAIN this query. Check role grants for the objects referenced in the SQL. Original error: ${msg}`
  }

  // Generic SQL compilation error fallback.
  if (/SQL compilation error/i.test(msg) || /syntax error/i.test(msg)) {
    return `SQL compilation error in the query passed to sql_explain. Fix the SQL and retry. Original error: ${msg}`
  }

  // Fall through: return the original but with a hint to aid debugging.
  return msg
}

function isMissingSchemaObject(error: unknown): boolean {
  return /\b(?:table|schema|relation)\s+(?:(?:"[^"]+"|'[^']+'|[^\s]+)\s+)?(?:was\s+|is\s+)?(?:not found|does not exist)\b|\bno such (?:table|schema|relation)\b|\bnot found:\s*(?:table|dataset)\b/i.test(String(error))
}

/** Register all connection-related handlers. Exported for test re-registration. */
export function registerAll(): void {

// --- sql.execute ---
register("sql.execute", async (params: SqlExecuteParams, context): Promise<SqlExecuteResult> => {
  const startTime = Date.now()
  const warehouseType = getWarehouseType(params.warehouse)
  try {
    // altimate_change start — resolve the fallback connection before the dbt attempt.
    // `tryExecuteViaDbt` awaits, and the registry is mutable: re-reading it afterwards
    // could pick a different connection than the one the caller's routing decision was
    // computed against (a concurrent `warehouse.add` can change which name sorts first).
    // Reading once here pins the fallback across the dbt await. It narrows, not
    // closes, the decision/execution window: `Precedence.check()` reads the registry
    // independently before this handler runs. The dbt-first ordering is unchanged.
    const fallbackName = params.warehouse || Registry.list().warehouses[0]?.name
    // Pinning the name is not enough on its own: the same name can be re-added against a
    // different warehouse while this call is suspended, and the routing decision made for
    // it is a function of that connection's canonical type. Pin the type too, so a
    // replacement is caught rather than executed under a decision that never covered it.
    const fallbackType = fallbackName ? Registry.canonicalType(Registry.getConfig(fallbackName)?.type) : undefined
    // altimate_change end

    // Strategy: try dbt adapter first (if in a dbt project), then fall back to native driver.
    // dbt knows how to connect using profiles.yml — no separate connection config needed.
    // altimate_change start — dbt cannot enforce the connector's read-only option.
    // Protected requests must reach the native driver's transaction handling.
    if (!params.warehouse && !params.read_only && !context?.forceReadOnly) {
      const dbtResult = await tryExecuteViaDbt(
        params.sql,
        params.limit,
        params.query_timeout_ms,
        context,
      )
      if (dbtResult) return dbtResult
    }
    // altimate_change end

    // altimate_change start — a protected default cannot fall through to an unprotected connector.
    if (!fallbackName) {
      throw new Error(
        params.read_only
          ? "No warehouse configured. Read-only SQL execution requires a native PostgreSQL connection. Use warehouse.add or set ALTIMATE_CODE_CONN_* env vars."
          : "No warehouse configured. Use warehouse.add, set ALTIMATE_CODE_CONN_* env vars, or configure a dbt profile.",
      )
    }
    if (params.read_only && fallbackType !== "postgres") {
      throw new Error("Read-only SQL execution requires a native PostgreSQL connection. Configure one with warehouse.add or set ALTIMATE_CODE_CONN_* env vars.")
    }
    // altimate_change end
    // altimate_change start — refuse rather than execute under a stale decision.
    if (Registry.canonicalType(Registry.getConfig(fallbackName)?.type) !== fallbackType) {
      throw new Error(
        `Connection "${fallbackName}" changed while this query was being prepared, so the routing decided for it no longer applies. Re-run the query.`,
      )
    }
    // altimate_change end
    const result: SqlExecuteResult = await executeQuery(
      Registry.getConfig(fallbackName),
      {
        queryTimeoutMs: params.query_timeout_ms,
        ...(context?.forceReadOnly || (fallbackType === "postgres" && params.read_only) ? { readOnly: true } : {}),
      },
      context,
      async (options) => {
        const connector = await Registry.get(fallbackName)
        options.signal?.throwIfAborted()
        return executeWithAliasRepair(fallbackType, params.sql, (sql) =>
          connector.execute(sql, params.limit, undefined, options),
        )
      },
    )
    try {
      Telemetry.track({
        type: "warehouse_query",
        timestamp: Date.now(),
        session_id: Telemetry.getContext().sessionId,
        warehouse_type: warehouseType,
        query_type: detectQueryType(params.sql),
        success: true,
        duration_ms: Date.now() - startTime,
        row_count: result.row_count,
        truncated: result.truncated,
      })
    } catch {}
    return result
  } catch (e) {
    const errorMsg = String(e)
    const maskedErrorMsg = Telemetry.maskString(errorMsg).slice(0, 500)
    try {
      Telemetry.track({
        type: "warehouse_query",
        timestamp: Date.now(),
        session_id: Telemetry.getContext().sessionId,
        warehouse_type: warehouseType,
        query_type: detectQueryType(params.sql),
        success: false,
        duration_ms: Date.now() - startTime,
        row_count: 0,
        truncated: false,
        error: maskedErrorMsg,
        error_category: categorizeQueryError(e),
      })
      Telemetry.track({
        type: "sql_execute_failure",
        timestamp: Date.now(),
        session_id: Telemetry.getContext().sessionId,
        warehouse_type: warehouseType,
        query_type: detectQueryType(params.sql),
        error_message: maskedErrorMsg,
        masked_sql: Telemetry.maskString(params.sql).slice(0, 2000),
        duration_ms: Date.now() - startTime,
      })
    } catch {}
    return { columns: [], rows: [], row_count: 0, truncated: false, error: errorMsg } as SqlExecuteResult & { error: string }
  }
})

// --- sql.explain ---
register("sql.explain", async (params: SqlExplainParams, context?: QueryContext): Promise<SqlExplainResult> => {
  let warehouseName: string | undefined
  let warehouseType: string | undefined
  try {
    warehouseName = params.warehouse
    let connector

    if (warehouseName) {
      connector = await Registry.get(warehouseName)
      warehouseType = Registry.getConfig(warehouseName)?.type
    } else {
      const warehouses = Registry.list().warehouses
      if (warehouses.length === 0) {
        throw new Error("No warehouse configured.")
      }
      connector = await Registry.get(warehouses[0].name)
      warehouseType = warehouses[0].type
      warehouseName = warehouses[0].name
    }

    const plan = buildExplainPlan(warehouseType, params.analyze ?? false)
    if (plan.prefix === "") {
      // Warehouse does not support EXPLAIN via a simple statement prefix —
      // return a clear error rather than sending a bare statement to the
      // driver. BigQuery needs a dry-run job, SQL Server needs SHOWPLAN_TEXT,
      // Oracle needs DBMS_XPLAN, etc.
      return {
        success: false,
        plan_rows: [],
        error: `sql_explain is not supported for warehouse type ${JSON.stringify(warehouseType)}. ${explainAlternative(warehouseType)}`,
        warehouse_type: warehouseType,
        analyzed: false,
      }
    }

    const result = await executeQuery(
      warehouseName ? Registry.getConfig(warehouseName) : undefined,
      Registry.canonicalType(warehouseType) === "postgres" ? { readOnly: true } : {},
      context,
      (options) => connector.execute(`${plan.prefix} ${params.sql}`, 10000, undefined, options),
    )

    const planText = result.rows.map((r) => String(r[0])).join("\n")
    const planRows = result.rows.map((r, i) => ({
      line: i + 1,
      text: String(r[0]),
    }))

    return {
      success: true,
      plan_text: planText,
      plan_rows: planRows,
      warehouse_type: warehouseType,
      // Reflect the true mode: if Snowflake silently downgraded ANALYZE to a
      // plan-only EXPLAIN, the caller should know the plan is estimated, not
      // observed.
      analyzed: plan.actuallyAnalyzed,
    }
  } catch (e) {
    const available = Registry.list().warehouses.map((w) => w.name)
    return {
      success: false,
      plan_rows: [],
      error: translateExplainError(e, warehouseName, available),
      warehouse_type: warehouseType,
      analyzed: params.analyze ?? false,
    }
  }
})

// --- sql.autocomplete ---
// Deferred to bridge for now (complex, depends on schema cache)
// Not registering native handler — will fall through to bridge

// --- warehouse.list ---
register("warehouse.list", async (): Promise<WarehouseListResult> => {
  return Registry.list()
})

// --- warehouse.test ---
register("warehouse.test", async (params: WarehouseTestParams): Promise<WarehouseTestResult> => {
  return Registry.test(params.name)
})

// --- warehouse.add ---
register("warehouse.add", async (params: WarehouseAddParams): Promise<WarehouseAddResult> => {
  const config = params.config as ConnectionConfig
  if (!config.type) {
    return {
      success: false,
      name: params.name,
      type: "unknown",
      error: "Config must include a 'type' field (e.g., postgres, snowflake, bigquery).",
    }
  }
  return Registry.add(params.name, config)
})

// --- warehouse.remove ---
register("warehouse.remove", async (params: WarehouseRemoveParams): Promise<WarehouseRemoveResult> => {
  return Registry.remove(params.name)
})

// --- warehouse.discover ---
register("warehouse.discover", async (): Promise<WarehouseDiscoverResult> => {
  try {
    const containers = await discoverContainers()
    try {
      Telemetry.track({
        type: "warehouse_discovery",
        timestamp: Date.now(),
        session_id: Telemetry.getContext().sessionId,
        source: "docker",
        connections_found: containers.length,
        warehouse_types: [...new Set(containers.map((c) => c.db_type))],
      })
    } catch {}
    return {
      containers,
      container_count: containers.length,
    }
  } catch (e) {
    return {
      containers: [],
      container_count: 0,
      error: String(e),
    }
  }
})

register("schema.list", listSchemaTables)

// --- schema.inspect ---
function schemaAddressingHint(): string {
  const warehouses = Registry.list().warehouses
  if (warehouses.length === 0) return "Available warehouses: none. Configure a warehouse before inspecting tables."
  const forms = warehouses.map((w) => `warehouse=${w.name}, schema_name=${defaultInspectionSchema(w.name) ?? "<schema>"}`)
  return (
    `Available warehouses: ${warehouses.map((w) => w.name).join(", ")}. ` +
    `Address a table explicitly with ${forms.join("; ")} and table=<table name>.`
  )
}

register("schema.inspect", async (params: SchemaInspectParams): Promise<SchemaInspectResult> => {
  try {
    const target = await resolveInspectionTarget(params)
    const warehouseName = target.warehouse
    if (!warehouseName) throw new Error("No warehouse configured.")
    const connector = await Registry.get(warehouseName)
    // describeTable accepts only schema/table; params.database remains scoped by
    // the connection configuration until the driver interface supports it.
    // altimate_change start — normalize schema qualifiers only after warehouse routing
    const addressed = await resolveInspectionTable(target, connector)
    let schemaName = addressed.schema_name
    const table = addressed.table
    // altimate_change end
    const resolution = target.resolution

    let columns: SchemaColumn[] = []
    if (schemaName) {
      columns = await connector.describeTable(schemaName, table)
    } else {
      // altimate_change start — MongoDB schemas are databases, not PostgreSQL public
      const mongo = Registry.canonicalType(Registry.getConfig(warehouseName)?.type) === "mongodb"
      const preferred = defaultInspectionSchema(warehouseName) ?? (mongo ? (await connector.listSchemas())[0] : "public")
      if (!preferred) throw new Error("No MongoDB database is available. Pass its database name as schema_name.")
      // altimate_change end
      let missingError: unknown
      const probe = async (schema: string) => {
        try {
          return await connector.describeTable(schema, table)
        } catch (error) {
          if (!isMissingSchemaObject(error)) throw error
          missingError = error
          return []
        }
      }
      schemaName = preferred
      columns = await probe(preferred)
      if (columns.length === 0) {
        const listed = await Promise.resolve()
          .then(() => connector.listSchemas())
          .catch(() => [] as string[])
        const systemSchemas = new Set(["information_schema", "pg_catalog", "pg_toast", "sys"])
        // The preferred schema counts toward the 20-probe limit.
        const candidates = [...new Set(listed)]
          .filter((s) => s !== preferred && !systemSchemas.has(s.toLowerCase()))
          .slice(0, 19)
        for (const candidate of candidates) {
          columns = await probe(candidate)
          if (columns.length > 0) {
            schemaName = candidate
            break
          }
        }
      }
      if (columns.length === 0 && missingError) throw missingError
    }

    return {
      table,
      schema_name: schemaName,
      warehouse: warehouseName,
      ...(resolution ? { resolution } : {}),
      ...(columns.length === 0 ? { addressing_hint: schemaAddressingHint() } : {}),
      columns: columns.map((c) => ({
        name: c.name,
        data_type: c.data_type,
        nullable: c.nullable,
        primary_key: false, // would need additional query for PK detection
      })),
    }
  } catch (e) {
    const error = String(e)
    const missingObject = isMissingSchemaObject(e)
    return {
      table: params.table,
      schema_name: params.schema_name ?? "public",
      columns: [],
      error: missingObject ? `${error} ${schemaAddressingHint()}` : error,
    } as SchemaInspectResult & { error: string }
  }
})

// --- dbt.profiles ---
register("dbt.profiles", async (params: DbtProfilesParams): Promise<DbtProfilesResult> => {
  try {
    const connections = await parseDbtProfiles(params.path, params.projectDir)
    return {
      success: true,
      connections,
      connection_count: connections.length,
    }
  } catch (e) {
    return {
      success: false,
      connections: [],
      connection_count: 0,
      error: String(e),
    }
  }
})

// --- data.diff ---
register("data.diff", async (params: DataDiffParams): Promise<DataDiffResult> => {
  return runDataDiff(params)
})

} // end registerAll

// Auto-register on module load
registerAll()
