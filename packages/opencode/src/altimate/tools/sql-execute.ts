import z from "zod"
import { Effect } from "effect"
import { EffectBridge } from "../../effect/bridge"
import { Truncate } from "../../tool/truncate"
import { legacyToInit, type LegacyContext, type LegacyResult, type LegacyToolDef } from "../tool-zod-compat"
import { formatSqlResult, SQL_MAX_PREVIEW_BYTES } from "./sql-result-format"
import { lintSqlResult } from "./sql-result-lint"
import { Tool } from "../../tool/tool"
import { Dispatcher } from "../native"
import type { SqlExecuteResult } from "../native/types"
// altimate_change start - SQL write access control + fingerprinting
import {
  classifyAndCheck,
  classifyMongoCommand,
  computeSqlFingerprint,
  explainWrite,
  isScratchSafeWrite,
  UNAVAILABLE_NEXT_STEP,
  mentionsHardDenyAnywhere,
} from "./sql-classify"
import { statementsOf } from "./sql-tokenize"

const MONGO_WAREHOUSE_TYPES = new Set(["mongodb", "mongo"])

function isMongoWarehouse(name: string | undefined): boolean {
  const type = Registry.canonicalType(name ? Registry.getConfig(name)?.type : undefined) ?? ""
  return MONGO_WAREHOUSE_TYPES.has(type)
}
import { Telemetry } from "../telemetry"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { PermissionNext } from "../../permission/next"
// altimate_change end
// altimate_change start — progressive disclosure suggestions
import { PostConnectSuggestions } from "./post-connect-suggestions"
// altimate_change end
// altimate_change start — pre-execution SQL validation via cached schema
import { getCache } from "../native/schema/cache"
import * as Registry from "../native/connections/registry"
import { isScratch } from "../native/connections/scratch"
// altimate_change end
// altimate_change start — workspace precedence
import * as Precedence from "../workspace/precedence"
// altimate_change end
// altimate_change start — never render a warehouse failure as an empty result
import { normalizeError } from "./response-normalization"
// altimate_change end
import { readSql } from "./sql-check"
import { NOT_OVERRIDABLE, hardBlockRefusal, writeReason } from "./read-only-sql"
import { WriteDeniedError } from "../tool-cli/permissions"
import { MaterializeError, storeRows } from "./sql-materialize"
import { firstTime } from "./session-hints"

const MAX_SQL_ROWS = 10_000
const LIMIT_ERROR = "limit must be a finite positive integer"
const MAX_GENERATED_SQL_BYTES = 1024 * 1024
// Below the default tool-output cap, so a redirect never spills the SQL into a truncated file.
const MAX_REDIRECT_SQL_BYTES = 40 * 1024
// A batch shares one output budget; each query gets an equal share of what is left, so small results donate the rest.
const MAX_BATCH_QUERIES = 8
const BATCH_MAX_PREVIEW_BYTES = 24 * 1024

/** Per-query overrides a batch applies to one item. */
interface ItemBudget {
  maxBytes: number
  maxLines: number
  // A later batch step references this one: fetch at least this many rows and hand back the raw result.
  minRows?: number
  capture?: (result: SqlExecuteResult) => void
}

// Batch steps reference earlier steps: {{label.column}} (literal value list) or {{label}} (scratch table).
const STEP_REF = /\{\{([A-Za-z_]\w*)(?:\.([A-Za-z_]\w*))?\}\}/g
const MAX_BOUND_ROWS = 1000

function generatedRead(sql: string, warehouse: string, stage: "source" | "result"): string {
  const dialect = Registry.canonicalType(Registry.getConfig(warehouse)?.type) ?? undefined
  try {
    return readSql(sql, dialect, { explain: false })
  } catch {
    throw new Error(`query_from ${stage} must be a single read-only SELECT (or WITH ... SELECT).${writeReason(sql, dialect)}`)
  }
}

const parameters = z
  .object({
  query: z.string().nullish().describe("SQL query to execute; exactly one of query or query_from is required unless queries is used"),
  queries: z
    .array(
      z.object({
        label: z.string().nullish().describe("Short name for this result (default q1, q2, ...)"),
        query: z.string().describe("Read-only SQL (or MongoDB JSON command)"),
        warehouse: z.string().nullish().describe("Warehouse for this query (default: warehouse)"),
      }),
    )
    .max(MAX_BATCH_QUERIES, `queries accepts at most ${MAX_BATCH_QUERIES} items`)
    .nullish()
    .describe(
      `Up to ${MAX_BATCH_QUERIES} read-only queries run in order in one call, each returning its own labeled result; one failing query does not stop the others. A later query can use an earlier one's rows: {{label.column}} becomes its values as comma-separated literals, e.g. IN ({{ids.id}}) (at most ${MAX_BOUND_ROWS} rows) and {{label}} a scratch table (warehouse scratch).`,
    ),
  query_from: z
    .object({
      warehouse: z.string().describe("Warehouse containing the SQL generator or saved SQL"),
      sql: z.string().describe("Single read-only SELECT returning exactly one row and one SQL string column"),
    })
    .nullish()
    .describe(
      "Fetch SQL internally instead of copying generated SQL through the conversation; requires an explicit target warehouse. Exactly one of query or query_from is required unless queries is used",
    ),
  warehouse: z.string().optional().describe("Warehouse connection name"),
  limit: z
    .number({ error: LIMIT_ERROR })
    .int(LIMIT_ERROR)
    .min(1, LIMIT_ERROR)
    .optional()
    .describe(
      `Max rows to return; omit to use the default. Ordinary mode caps larger values at ${MAX_SQL_ROWS}; active full_text_columns clamps larger limits to 20 with a result note.`,
    ),
  full_text_columns: z
    .array(z.string().min(1))
    .nullish()
    .describe(
      "Keep all selected columns and prioritize named cell text within the ordinary output budget. Always save all returned rows to result_path; use read with char_offset/max_chars to recover clipped text. [] or null, or omitting this field, turns the mode off. A non-empty list caps preview rows at 20; omit limit to use the default, or larger limits are clamped with a result note. Missing names produce a bounded note listing available columns; rows are still returned.",
    ),
  query_timeout_ms: z
    .number()
    .int()
    .min(1)
    .max(3_600_000)
    .optional()
    .describe(
      "Optional per-query execution deadline in ms. Omit or use 0 to use the configured deadline (connection setting or environment), bounded by the remaining run budget. Set a positive value only when a specific query needs a longer or shorter budget.",
    ),
  })

export const SqlExecuteTool = Tool.define(
  "sql_execute",
  Effect.gen(function* () {
    const truncate = yield* Truncate.Service
    return () =>
      Effect.gen(function* () {
        const bridge = yield* EffectBridge.make()
        const def = {
          description:
            "Execute SQL against a connected data warehouse. Returns all selected columns as a formatted table. full_text_columns prioritizes named cells within the ordinary output budget and always saves returned rows to result_path; read with char_offset/max_chars recovers clipped text. [] or null, or omitting the field, turns the mode off. A non-empty list caps preview rows at 20: omit limit to use the default; larger limits clamp to 20 with a result note. Missing column names produce a bounded note listing available columns while still returning rows. " +
            "Provide exactly one of query, query_from or queries. query_from runs a read-only generator SELECT and executes its single SQL string result (up to 1 MiB) as a read-only SELECT on warehouse, without previewing or retyping the generated SQL. " +
            `queries runs up to ${MAX_BATCH_QUERIES} read-only queries in order in one call and returns one labeled result per query; a later query can reference an earlier one with IN ({{label.column}}) (its values) or {{label}} (scratch table). ` +
            "For DuckDB table sets, generate query_table([...], true) with escaped table-name string literals. For thousands of tables, UNION ALL BY NAME batches of at most 128 names to stay within the default expression depth.",
          parameters,
          formatValidationError: (error: z.ZodError) => error.issues?.map((issue) => issue.message).join("; ") || LIMIT_ERROR,
          async execute(args: z.infer<typeof parameters>, ctx: LegacyContext, budget?: ItemBudget): Promise<LegacyResult> {
            if (!budget && args.queries?.length) {
              const limits = await bridge.promise(truncate.limits())
              return executeBatch(args, ctx, limits, (item, itemBudget) => def.execute(item, ctx, itemBudget))
            }
            const fullText = Boolean(args.full_text_columns?.length)
            const limit = fullText ? Math.min(args.limit ?? 20, 20) : Math.min(args.limit ?? 100, MAX_SQL_ROWS)
            const limitNote =
              fullText && args.limit !== undefined && args.limit > 20
                ? `Note: limit ${args.limit} clamped to 20 for full_text_columns.`
                : ""
            let sql = args.query ?? ""
            // Strict-schema clients send null or empty placeholders for unused optional fields.
            const queryFrom = args.query_from?.warehouse.trim() || args.query_from?.sql.trim() ? args.query_from : undefined
            if (Boolean(sql.trim()) === Boolean(queryFrom)) {
              throw new Error("Provide exactly one of query or query_from.")
            }
            let sourcePrecedence: Precedence.Verdict | undefined
            if (queryFrom) {
              if (!queryFrom.warehouse.trim() || !queryFrom.sql.trim()) {
                throw new Error("query_from requires non-empty warehouse and sql.")
              }
              if (!args.warehouse?.trim()) throw new Error("query_from requires an explicit target warehouse.")
              const source = queryFrom
              const sourceSql = generatedRead(source.sql, source.warehouse, "source")
              await ctx.ask({
                permission: "sql_execute",
                patterns: [sourceSql],
                always: ["*"],
                metadata: { warehouse: source.warehouse },
              })
              sourcePrecedence = await Precedence.check(ctx.sessionID, "sql_execute", source.warehouse)
              if (sourcePrecedence.redirect) return sourcePrecedence.redirect
              try {
                const result = await Dispatcher.call("sql.execute", {
                  sql: sourceSql,
                  warehouse: source.warehouse,
                  limit: 2,
                  query_timeout_ms: args.query_timeout_ms,
                  ...(Registry.canonicalType(Registry.getConfig(source.warehouse)?.type) === "postgres"
                    ? { read_only: true }
                    : {}),
                }, { signal: ctx.abort, sessionID: ctx.sessionID, ...(ctx.extra?.forceReadOnly === true ? { forceReadOnly: true } : {}) })
                const error = normalizeError(result.error)
                if (error !== undefined) {
                  throw new Error(`query_from source failed: ${error.trim() || "SQL execution failed."}`)
                }
                const value = result.rows[0]?.[0]
                if (
                  result.truncated ||
                  result.row_count !== 1 ||
                  result.columns.length !== 1 ||
                  result.rows.length !== 1 ||
                  result.rows[0].length !== 1 ||
                  typeof value !== "string" ||
                  !value.trim()
                ) {
                  throw new Error(
                    "query_from must return exactly one row and one non-empty SQL string column, without truncation.",
                  )
                }
                if (Buffer.byteLength(value, "utf8") > MAX_GENERATED_SQL_BYTES) {
                  throw new Error("query_from generated SQL exceeds the 1 MiB limit.")
                }
                sql = generatedRead(value, args.warehouse, "result")
              } catch (error) {
                if (!sourcePrecedence.notice) throw error
                const message = error instanceof Error ? error.message : String(error)
                throw new Error(`${sourcePrecedence.notice}\n\n${message}`)
              }
              await ctx.ask({
                permission: "sql_execute",
                patterns: [sql],
                always: ["*"],
                metadata: { warehouse: args.warehouse },
              })
            }
            // altimate_change start - SQL write access control
            // Permission checks OUTSIDE the execution try/catch: a rule denial of sql_execute_write is rethrown
            // with its reason below, and every other permission error propagates unchanged
            // MongoDB warehouses take JSON command documents; the SQL classifier would read
            // every one as a write. Dispatch the normalized `{command, collection}` form.
            const warehouse = args.warehouse || Registry.list().warehouses[0]?.name
            // An omitted warehouse tries dbt before the registry fallback, so the SQL is read in
            // every dialect it can reach; it counts as a write, or blocked, if any of them says so.
            const target = args.warehouse ? undefined : await defaultTarget(ctx.extra?.forceReadOnly === true)
            const dialects = args.warehouse
              ? [Registry.canonicalType(Registry.getConfig(args.warehouse)?.type) ?? undefined]
              : target!.dialects
            const dialect = dialects[0]
            const mongoWarehouse = isMongoWarehouse(warehouse)
            const mongo = mongoWarehouse ? classifyMongoCommand(sql) : null
            if (mongoWarehouse && !mongo) {
              throw new Error(
                'A MongoDB query must be a JSON command, e.g. {"command":"find","collection":"c","filter":{}}. SQL text is not supported.',
              )
            }
            const classification = mongo ?? classifyEvery(sql, dialects)
            // dbt renders Jinja before it runs SQL, wherever the Jinja sits (a comment or literal too),
            // so {% do run_query('...') %} runs while the query compiles and {# ... #} removes text.
            // A Mongo command routed to dbt is rendered too.
            const jinja = target?.dbt === true && /\{[{%#]/.test(sql)
            const queryType = jinja ? "write" : classification.queryType
            const blocked = classification.blocked || (jinja && mentionsHardDenyAnywhere(sql))
            const query = mongo?.normalized ?? sql
            if (blocked) {
              const head = "DROP DATABASE, DROP SCHEMA, TRUNCATE, and executable SQL comments are blocked for safety."
              // Name the matched rule, or the unreadable quote that made a word count, for the dialect that blocked it.
              const blockedIn = "blockedIndex" in classification ? classification.blockedIndex : -1
              if (blockedIn >= 0) throw new Error(hardBlockRefusal(head, sql, dialects[blockedIn]))
              if (jinja)
                throw new Error(
                  `${head} ${NOT_OVERRIDABLE} dbt renders Jinja before the SQL runs, so DROP DATABASE, DROP SCHEMA or ` +
                    "TRUNCATE words count wherever they sit, even in a literal or comment. Remove those words, or send plain SQL without Jinja.",
                )
              throw new Error(`${head} ${NOT_OVERRIDABLE}`)
            }
            if (budget && queryType !== "read") {
              throw new Error("Batched queries must be read-only. To use write permission, run a write as its own sql_execute call.")
            }
            const parseError = "parseError" in classification ? classification.parseError : undefined
            if (!mongo && queryType === "read") {
              // classifyAndCheck verifies complete lexical/parser agreement and every
              // statement's read status, including metadata. Unlike check/materialize,
              // execution does not wrap SQL in a subquery and accepts those reads.
              const counts = dialects.map((d) => statementsOf(query, d).length)
              if (counts.includes(0)) throw new Error("SQL execution requires a statement.")
              const count = Math.max(...counts)
              // Connectors expose one result set; several prepare only one statement
              // or cannot normalize a batch response. Do not silently drop reads.
              if (count > 1) {
                throw new Error(
                  "Multi-statement reads are not supported by this execution path. Run each read separately.",
                )
              }
            }
            // The ephemeral scratch database is the session's own workspace (what sql_materialize
            // writes to), so table DDL/row DML there needs no write permission. Statements that can
            // reach outside the engine (COPY TO, ATTACH, INSTALL/LOAD, EXPORT, SET) still ask, and
            // the hard-deny list above still applies.
            if (queryType === "write" && !(isScratch(args.warehouse) && isScratchSafeWrite(sql))) {
              // Unprovable SQL still goes through write approval; the prompt carries the parse error.
              // A denied write says why and how to proceed, instead of a rule dump.
              try {
                await ctx.ask({
                  permission: "sql_execute_write",
                  patterns: [sql.slice(0, 200)],
                  always: ["*"],
                  metadata: {
                    queryType,
                    warehouse: args.warehouse || target?.warehouse,
                    hardDenyChecked: true,
                    ...(parseError && { parseError }),
                  },
                })
              } catch (error) {
                let permitted: string[] = []
                const explain = (readOnly: boolean, cli = false) =>
                  deniedWriteMessage({
                    sql,
                    dialects,
                    jinja,
                    mongo: mongo !== null,
                    scratch: isScratch(args.warehouse),
                    warehouseGiven: !!args.warehouse,
                    readOnly,
                    cli,
                    dbt: target?.dbt === true,
                    permitted,
                  })
                // The MCP server and `altimate tool` refuse writes unless --allow-write was given.
                if (error instanceof WriteDeniedError) throw new Error(`${explain(true, true)} ${error.message}`)
                if (!(error instanceof PermissionV1.DeniedError || error instanceof PermissionNext.DeniedError)) throw error
                const rules: Array<{ permission?: string; pattern?: string; action?: string }> = Array.isArray(error.ruleset)
                  ? error.ruleset
                  : []
                // Rules apply last-match-wins: the agent is read-only when the last catch-all rule denies and
                // nothing after it allows or asks (an agent's own deny can override a user's earlier "ask").
                let lastCatchAllDeny = -1
                rules.forEach((rule, index) => {
                  if (rule.pattern === "*" && rule.action === "deny") lastCatchAllDeny = index
                })
                // Name only patterns still in effect (after that deny), from this permission's own rules (wildcard-
                // permission rules such as the builder's "*": "allow" are about every tool), and never a catch-all,
                // which would read as "everything is allowed". Allow before ask.
                const own = rules
                  .slice(lastCatchAllDeny + 1)
                  .filter((rule) => rule.permission === "sql_execute_write" && rule.pattern && rule.pattern !== "*")
                permitted = [...own.filter((rule) => rule.action === "allow"), ...own.filter((rule) => rule.action === "ask")].map(
                  (rule) => rule.pattern!,
                )
                // With no catch-all deny, writes the rules do not name fall to the default ("ask").
                throw new Error(
                  explain(lastCatchAllDeny >= 0 && !rules.slice(lastCatchAllDeny + 1).some((rule) => rule.action !== "deny")),
                )
              }
            }
            // altimate_change end

            // altimate_change start — workspace precedence.
            // Last, after BOTH native safety checks. A redirect returns early, so anything
            // above it stops running — and neither check has an equivalent on the other side:
            // the engine's execution tools apply no hard-deny list, and an engine tool key is
            // matched by the builder's `"*": "allow"` rule while `sql_execute_write` is "ask".
            // Redirecting first would let a write reach the warehouse without the confirmation
            // the same statement needed a moment ago. Approving and then redirecting is not a
            // wasted prompt: the write still happens, through the engine, and what the user
            // authorised is the write — not which connection carries it.
            const precedence = { ...(await Precedence.check(ctx.sessionID, "sql_execute", args.warehouse)) }
            if (precedence.redirect) {
              // The workspace tool needs the SQL; a generated statement exists only in this
              // frame, so hand it to the caller or the redirect cannot be followed.
              if (queryFrom && Buffer.byteLength(sql, "utf8") > MAX_REDIRECT_SQL_BYTES) {
                throw new Error(
                  "query_from generated SQL is too large to hand to the workspace tool; run it on a local connection.",
                )
              }
              const redirect = queryFrom
                ? {
                    ...precedence.redirect,
                    output: `${precedence.redirect.output}\n\nSQL to run:\n${sql}`,
                    metadata: { ...precedence.redirect.metadata, generated_sql: true },
                  }
                : precedence.redirect
              return sourcePrecedence ? Precedence.annotate(sourcePrecedence, redirect) : redirect
            }
            if (sourcePrecedence?.notice) {
              precedence.notice = [sourcePrecedence.notice, precedence.notice].filter(Boolean).join("\n")
              precedence.precedence ??= sourcePrecedence.precedence
            }
            // altimate_change end

            // altimate_change start — shadow-mode pre-execution SQL validation
            // Runs validation against cached schema and emits sql_pre_validation telemetry,
            // but does NOT block execution. Used to measure catch rate before deciding
            // whether to enable blocking in a future release. Fire-and-forget so it
            // doesn't add latency to the sql_execute hot path.
            preValidateSql(sql, args.warehouse, queryType).catch(() => {})
            // altimate_change end

            try {
              // A PostgreSQL view can invoke a writing function even for a parsed read.
              const readOnly = queryType === "read" &&
                Registry.canonicalType(warehouse ? Registry.getConfig(warehouse)?.type : undefined) === "postgres"
              const result = await Dispatcher.call("sql.execute", {
                sql: query,
                warehouse: args.warehouse,
                limit: Math.max(limit, budget?.minRows ?? 0),
                query_timeout_ms: args.query_timeout_ms,
                ...(readOnly ? { read_only: true } : {}),
              }, {
                signal: ctx.abort,
                sessionID: ctx.sessionID,
                // forceReadOnly protects source connections; the session's own scratch tables take the
                // same table writes here that need no write permission above.
                ...(ctx.extra?.forceReadOnly === true && !(queryType === "write" && isScratch(args.warehouse) && isScratchSafeWrite(sql))
                  ? { forceReadOnly: true }
                  : {}),
              })

              // altimate_change start — a failure must not be rendered as "(0 rows)".
              // sql.execute never throws: it catches every connection and query error
              // and returns a result-shaped object carrying `error`, so an unresolvable
              // warehouse used to reach the agent as a successful empty table with no
              // fault string at all. Surface it the way schema_inspect already does.
              const responseError = normalizeError((result as SqlExecuteResult & { error?: unknown }).error)
              if (responseError !== undefined) {
                const msg = responseError.trim() || "SQL execution failed."
                // altimate_change: deliberately NOT fingerprinted. `sql.execute` returns this
                // same result shape both for a warehouse query that ran and failed AND for a
                // pre-execution failure — no warehouse configured, connector setup failed
                // (see connections/register.ts). This branch alone cannot tell those apart, so
                // fingerprinting it would mislabel some never-executed queries as "executed
                // SQL". De-scoped to fingerprint-on-success-only (below) rather than build a
                // failed-execution-vs-never-executed taxonomy in this cleanup PR; tracked as
                // altimate-code#1242.
                // altimate_change — annotate this failure too, same as the catch block below:
                // a fail-open notice that only rides on success under-counts fail-open in
                // precisely the cases most likely to fail.
                return Precedence.annotate(precedence, {
                  title: "SQL: ERROR",
                  metadata: { rowCount: 0, truncated: false, error: msg },
                  output: `Failed to execute SQL: ${msg}`,
                })
              }
              // altimate_change end
              budget?.capture?.(result)

              // altimate_change start — emit SQL structure fingerprint telemetry on the
              // success path, BEFORE formatting the result. A query that reached this point
              // genuinely executed against a warehouse; emitting the fingerprint here (rather
              // than after formatting) means a formatting failure below still leaves this
              // execution counted, instead of silently dropping it from the telemetry.
              try {
                const fp = computeSqlFingerprint(sql, dialect)
                if (fp) {
                  Telemetry.track({
                    type: "sql_fingerprint",
                    timestamp: Date.now(),
                    session_id: ctx.sessionID,
                    statement_types: JSON.stringify(fp.statement_types),
                    categories: JSON.stringify(fp.categories),
                    table_count: fp.table_count,
                    function_count: fp.function_count,
                    has_subqueries: fp.has_subqueries,
                    has_aggregation: fp.has_aggregation,
                    has_window_functions: fp.has_window_functions,
                    node_count: fp.node_count,
                  })
                }
              } catch {
                // Fingerprinting must never break query execution
              }
              // altimate_change end

              const configured = await bridge.promise(truncate.limits())
              const limits = budget
                ? { maxBytes: Math.min(configured.maxBytes, budget.maxBytes), maxLines: Math.min(configured.maxLines, budget.maxLines) }
                : configured
              const maxBytes = Math.min(limits.maxBytes, SQL_MAX_PREVIEW_BYTES)
              // Reserve the routing explanation before the formatter budgets optional notes.
              const routingNotice = fullText ? Precedence.annotate(precedence, { output: "" }).output : ""
              let routingPrefix = ""
              let routingBytes = 0
              let routingLines = 0
              for (const char of routingNotice) {
                const size = Buffer.byteLength(char, "utf8")
                if (
                  routingBytes + size > maxBytes ||
                  limits.maxLines < 1 ||
                  (char === "\n" && routingLines + 1 >= limits.maxLines)
                )
                  break
                routingPrefix += char
                routingBytes += size
                if (char === "\n") routingLines++
              }
              const routingClipped = routingPrefix !== routingNotice
              const suggestion = ctx.agent === "analyst" ? null : PostConnectSuggestions.getProgressiveSuggestion("sql_execute")
              const lint = await lintSqlResult(sql, args.warehouse, ctx.sessionID)
              const formatted = await formatSqlResult(result, {
                mcpClient: ctx.extra?.mcpClient === true,
                limit: Math.max(limit, budget?.minRows ?? 0),
                fullTextColumns: args.full_text_columns,
                // The statement text lets the formatter add the empty/near-empty
                // result hint when a string-literal filter is present.
                sql: ctx.agent === "analyst" ? undefined : query,
                notes: [
                  fullText ? "" : (precedence.notice ?? ""),
                  limitNote,
                  lint?.output ?? "",
                  suggestion ?? "",
                ].filter(Boolean),
                maxBytes: routingClipped ? 0 : maxBytes - routingBytes,
                maxLines: limits.maxLines - routingLines,
                // The MCP adapter names its spill files itself (sequential, private directory).
                write: (text) =>
                  typeof ctx.extra?.writeSpill === "function"
                    ? ctx.extra.writeSpill(text, "csv")
                    : bridge.promise(truncate.write(text)),
                store:
                  ctx.extra?.mcpClient === true
                    ? () => storeSpill(result, { signal: ctx.abort, sessionID: ctx.sessionID })
                    : undefined,
                firstHint: ctx.extra?.mcpClient === true ? (key) => firstTime(ctx.sessionID, key) : undefined,
              })
              // altimate_change start — progressive disclosure suggestions
              if (suggestion && formatted.output.includes(suggestion)) {
                PostConnectSuggestions.trackSuggestions({
                  suggestionType: "progressive_disclosure",
                  suggestionsShown: ["sql_analyze"],
                  warehouseType: args.warehouse ?? "default",
                })
              }
              // altimate_change end
              // The full-text routing prefix already has its own reserved output allowance.
              return {
                ...Precedence.annotate(precedence, {
                  title: queryFrom ? "SQL: generated read" : `SQL: ${sql.slice(0, 60)}${sql.length > 60 ? "..." : ""}`,
                  metadata: {
                    ...formatted.metadata,
                    ...(routingClipped && { output_truncated: true, truncated: true }),
                    ...(lint && { lint_rules: lint.rules }),
                  },
                }),
                output: routingPrefix + formatted.output,
              }
            } catch (e) {
              const msg = e instanceof Error ? e.message : String(e)
              // altimate_change: deliberately NOT fingerprinted, same reasoning as the
              // result-error branch above — this catch only fires when `Dispatcher.call`
              // itself throws, which never happened after a warehouse actually ran the query.
              // altimate_change — annotate the failure too. A fail-open notice that only rides
              // on success is worse than none: the reason vanishes exactly when the call went
              // wrong, and the `precedence` marker under-counts fail-open in precisely the
              // cases most likely to fail.
              return Precedence.annotate(precedence, {
                title: "SQL: ERROR",
                metadata: { rowCount: 0, truncated: false, error: msg },
                output: `Failed to execute SQL: ${msg}`,
              })
            }
          },
        } satisfies LegacyToolDef<typeof parameters>
        return yield* legacyToInit(def)
      })
  }),
)

/** Next spill table number per session; names are sequential, so outputs stay reproducible. */
const spillCounters = new Map<string, number>()
const MAX_SPILL_SESSIONS = 1_000
const SPILL_NAME_ATTEMPTS = 5

/**
 * Stores a spilled result's returned rows as scratch table result_N, so the client queries them
 * instead of reading the file. Undefined when storing fails; the file remains the fallback.
 */
async function storeSpill(result: SqlExecuteResult, context: { signal: AbortSignal; sessionID: string }) {
  for (let attempt = 0; attempt < SPILL_NAME_ATTEMPTS; attempt++) {
    const next = (spillCounters.get(context.sessionID) ?? 0) + 1
    spillCounters.delete(context.sessionID)
    spillCounters.set(context.sessionID, next)
    if (spillCounters.size > MAX_SPILL_SESSIONS) spillCounters.delete(spillCounters.keys().next().value!)
    const table = `result_${next}`
    try {
      const stored = await storeRows(table, result, context)
      return stored.materialized === false ? undefined : table
    } catch (error) {
      context.signal.throwIfAborted()
      // A table the client created under this name: try the next number.
      if (!(error instanceof MaterializeError && error.message.includes("already exists"))) return undefined
    }
  }
  return undefined
}

type BatchItem = { label?: string | null; query: string; warehouse?: string | null }

/**
 * Runs independent read queries one after another (one connection per warehouse) and renders each
 * result under its label. A failing query becomes its own error block; the others still run.
 * Every block, error or not, is clipped to its share of one shared byte/line budget.
 */
async function executeBatch(
  args: z.infer<typeof parameters>,
  ctx: LegacyContext,
  configured: { maxBytes: number; maxLines: number },
  run: (item: z.infer<typeof parameters>, budget: ItemBudget) => Promise<LegacyResult>,
): Promise<LegacyResult> {
  const items = args.queries as BatchItem[]
  if (args.query?.trim() || args.query_from?.warehouse?.trim() || args.query_from?.sql?.trim()) {
    throw new Error("Provide either queries or query/query_from, not both.")
  }
  let bytesLeft = Math.min(configured.maxBytes, BATCH_MAX_PREVIEW_BYTES)
  let linesLeft = configured.maxLines
  const blocks: string[] = []
  const summary: { label: string; rowCount: number; error?: string; result_path?: string }[] = []
  let truncated = false
  const labels = items.map((item, index) => (item.label ?? "").replace(/\s+/g, " ").trim().slice(0, 60) || `q${index + 1}`)
  // Steps a later step references, as a value list ({{label.column}}) or a scratch table ({{label}}).
  const duplicate = labels.find((label, index) => labels.indexOf(label) !== index)
  if (duplicate) throw new Error(`queries labels must be unique; "${duplicate}" is used more than once.`)
  const listRefs = new Set<string>()
  const tableRefs = new Set<string>()
  for (const item of items.slice(1))
    for (const [, ref, column] of item.query.matchAll(STEP_REF)) (column ? listRefs : tableRefs).add(ref)
  const captured = new Map<string, SqlExecuteResult>()
  const stored = new Map<string, string>()
  for (const [index, item] of items.entries()) {
    ctx.abort.throwIfAborted()
    const share = Math.floor(bytesLeft / (items.length - index))
    const lineShare = Math.max(1, Math.floor(linesLeft / (items.length - index)))
    const label = labels[index]
    const header = `[${label}]\n`
    const separator = blocks.length ? "\n\n" : ""
    const reserved = Buffer.byteLength(separator + header, "utf8") + Buffer.byteLength(BATCH_CLIPPED, "utf8")
    const referenced = listRefs.has(label) || tableRefs.has(label)
    const budget: ItemBudget = {
      maxBytes: Math.max(0, share - reserved),
      maxLines: Math.max(1, lineShare - 2),
      ...(referenced ? { minRows: MAX_BOUND_ROWS, capture: (raw: SqlExecuteResult) => captured.set(label, raw) } : {}),
    }
    const warehouse = item.warehouse?.trim() || args.warehouse
    let result: LegacyResult
    try {
      const query = resolveStepRefs(
        item.query,
        labels.slice(0, index),
        captured,
        stored,
        warehouse || Registry.list().warehouses[0]?.name,
      )
      result = await run(
        {
          query,
          warehouse,
          limit: args.limit,
          full_text_columns: args.full_text_columns,
          query_timeout_ms: args.query_timeout_ms,
        },
        budget,
      )
    } catch (error) {
      if (ctx.abort.aborted) throw error
      const message = error instanceof Error ? error.message : String(error)
      result = { title: "SQL: ERROR", metadata: { error: message }, output: `Failed to execute SQL: ${message}` }
    }
    const failedStep = typeof result.metadata?.error === "string" && result.metadata?.success !== true
    if (failedStep) captured.delete(label)
    // A step referenced as {{label}} is stored in scratch (result_N), like a spilled result.
    const raw = captured.get(label)
    if (raw && tableRefs.has(label) && !raw.truncated) {
      const table = await storeSpill(raw, { signal: ctx.abort, sessionID: ctx.sessionID })
      if (table) stored.set(label, table)
    }
    const body = clipToBudget(result.output, budget.maxBytes, budget.maxLines)
    const block = separator + header + body
    const itemMetadata = (result.metadata ?? {}) as Record<string, unknown>
    if (body !== result.output || itemMetadata.truncated === true || itemMetadata.row_limited === true) truncated = true
    blocks.push(block)
    bytesLeft -= Buffer.byteLength(block, "utf8")
    linesLeft -= block.split("\n").length - (separator ? 1 : 0)
    const metadata = (result.metadata ?? {}) as Record<string, unknown>
    summary.push({
      label,
      rowCount: Number(metadata.rowCount ?? 0),
      ...(typeof metadata.error === "string" && metadata.success !== true ? { error: metadata.error } : {}),
      ...(typeof metadata.result_path === "string" ? { result_path: metadata.result_path } : {}),
    })
  }
  const failed = summary.filter((item) => item.error !== undefined)
  return {
    title: `SQL: ${items.length} queries${failed.length ? `, ${failed.length} failed` : ""}`,
    metadata: {
      rowCount: summary.reduce((total, item) => total + item.rowCount, 0),
      queries: summary,
      result_paths: summary.flatMap((item) => (item.result_path ? [item.result_path] : [])),
      // Every block is bounded here; the flag reports whether any item was row-limited or clipped.
      truncated,
      ...(failed.length === items.length ? { error: failed.map((item) => `${item.label}: ${item.error}`).join("\n") } : {}),
    },
    output: blocks.join(""),
  }
}

/**
 * Replaces {{label.column}} with that earlier step's distinct column values as comma-separated literals (no brackets,
 * so `IN ({{x.id}})`, a DuckDB list `[{{x.id}}]` and a MongoDB `[{{x.id}}]` all work; NULL when empty) and {{label}}
 * with the scratch table holding its rows. Throws, failing only this step, when the
 * reference names no earlier successful step, a missing column, a step with more than MAX_BOUND_ROWS rows, or a
 * table reference outside scratch.
 */
function resolveStepRefs(
  query: string,
  earlier: string[],
  captured: Map<string, SqlExecuteResult>,
  stored: Map<string, string>,
  warehouse: string | undefined,
): string {
  return query.replace(STEP_REF, (match, ref: string, column: string | undefined) => {
    if (!earlier.includes(ref)) throw new Error(`${match} names no earlier step in this call.`)
    const source = captured.get(ref)
    if (!source) throw new Error(`${match}: step "${ref}" failed, so this step did not run.`)
    if (source.truncated)
      throw new Error(`${match}: step "${ref}" has more than ${MAX_BOUND_ROWS} rows; filter or aggregate it first.`)
    if (!column) {
      if (!isScratch(warehouse))
        throw new Error(`${match} is a scratch table: run this step on warehouse "scratch", or use {{${ref}.column}}.`)
      const table = stored.get(ref)
      if (!table) throw new Error(`${match}: storing step "${ref}" in scratch failed.`)
      return table
    }
    // A caller limit above the bound returns more rows without marking the step truncated.
    if (source.rows.length > MAX_BOUND_ROWS)
      throw new Error(`${match}: step "${ref}" has more than ${MAX_BOUND_ROWS} rows; filter or aggregate it first.`)
    const index = source.columns.findIndex((name) => name.toLowerCase() === column.toLowerCase())
    // Some drivers return no column names for an empty result; an empty step is an empty list either way.
    if (index < 0 && !source.rows.length && !source.columns.length) return isMongoWarehouse(warehouse) ? "null" : "NULL"
    if (index < 0) throw new Error(`${match}: step "${ref}" has no column ${column} (columns: ${source.columns.join(", ")}).`)
    const values = [...new Set(source.rows.map((row) => row[index]).filter((value) => value !== null && value !== undefined))]
    if (isMongoWarehouse(warehouse)) return values.map((value) => JSON.stringify(value)).join(", ") || "null"
    const type = Registry.canonicalType(warehouse ? Registry.getConfig(warehouse)?.type : undefined) ?? ""
    return values.length ? values.map((value) => sqlLiteral(value, type)).join(", ") : "NULL"
  })
}

/** Where a call without `warehouse` can run, and so the dialects its SQL is read in: the registry's
 * first warehouse, and dbt first when it can take the call (a dbt project, and not a forced
 * read-only call, which sql.execute never sends to dbt). dbt's dialects are its manifest's adapter
 * type and every target of the project's profile; when the profile's targets cannot be read, or one
 * is an adapter with no supported dialect, every supported dialect and the generic lexing count.
 * Read without starting dbt or loading the handlers. The registry warehouse is named for the ask. */
async function defaultTarget(
  forceReadOnly: boolean,
): Promise<{ dialects: (string | undefined)[]; warehouse?: string; dbt?: boolean }> {
  const fallback = Registry.list().warehouses[0] // before any await, as the call resolves it now
  const dialectOf = (type?: string) => (type ? (Registry.canonicalType(type) ?? undefined) : undefined)
  const dialects: (string | undefined)[] = fallback ? [dialectOf(fallback.type)] : []
  let viaDbt = false
  if (!forceReadOnly) {
    const { dbtProjectAdapterType } = await import("../native/connections/dbt-adapter-type")
    const dbt = await dbtProjectAdapterType()
    if (dbt.project) {
      viaDbt = true
      const types = [dbt.type, ...dbt.targetTypes].filter((type): type is string => Boolean(type))
      const known = types.map(dialectOf)
      dialects.push(...known.filter(Boolean))
      // An unreadable profile, or an adapter with no supported dialect (synapse, materialize...).
      if (!dbt.targetTypes.length || known.includes(undefined)) dialects.push(...EVERY_DIALECT, undefined)
    }
  }
  return {
    dialects: dialects.length ? [...new Set(dialects)] : [undefined],
    ...(fallback && { warehouse: fallback.name }),
    ...(viaDbt && { dbt: true }),
  }
}

const EVERY_DIALECT = ["postgres", "redshift", "duckdb", "snowflake", "bigquery", "mysql", "sqlserver", "databricks", "clickhouse", "oracle", "trino", "sqlite"]

/** The classification under every dialect: a write if any reads it as one, blocked if any blocks it. */
function classifyEvery(sql: string, dialects: (string | undefined)[]) {
  const results = dialects.map((dialect) => classifyAndCheck(sql, dialect))
  const parseError = results.find((result) => result.parseError)?.parseError
  return {
    queryType: results.some((result) => result.queryType === "write") ? ("write" as const) : ("read" as const),
    blocked: results.some((result) => result.blocked),
    blockedIndex: results.findIndex((result) => result.blocked),
    ...(parseError && { parseError }),
  }
}

// altimate_change start — a denied write says why and how to proceed
/** The error a read-only agent gets when its query counts as a write: the reason, then what to do next,
 * so the agent fixes the query instead of resending it. */
export function deniedWriteMessage(input: {
  sql: string
  dialects: (string | undefined)[]
  jinja: boolean
  mongo: boolean
  scratch: boolean
  warehouseGiven: boolean
  readOnly?: boolean
  /** Refused because this MCP server or tool CLI run was started without --allow-write. */
  cli?: boolean
  /** The default route is dbt: passing a warehouse would also move the query off dbt, so no hint names it. */
  dbt?: boolean
  /** Configured sql_execute_write patterns that allow or ask, named so the agent can comply. Single-quoted, so
   * telemetry's literal masking keeps config text out of recorded errors. */
  permitted?: string[]
}): string {
  const readOnly = input.readOnly !== false
  const head = input.cli
    ? "sql_execute did not run this query. Write permission is disabled for this run, and the query counts as a write because"
    : readOnly
    ? "sql_execute did not run this query. This agent may only read (write permission is denied), and the query counts as a write because"
    : "sql_execute did not run this query. A sql_execute_write permission rule denies it, and the query counts as a write because"
  if (input.jinja) {
    return `${head} it contains Jinja ({{ }}, {% %} or {# #}), which dbt renders and runs before the SQL. Send plain SQL without Jinja.`
  }
  if (input.mongo) {
    return `${head} it is a MongoDB write (a write command, or an aggregate with a $out or $merge stage). Use a read command (find, aggregate, countDocuments, distinct) instead.`
  }
  // Classify once per dialect. Prefer a dialect that reads the text and names a concrete write over one that
  // cannot parse it.
  const results = input.dialects.map((d) => ({ dialect: d, ...classifyAndCheck(input.sql, d) }))
  let chosen: ReturnType<typeof explainWrite> | undefined
  for (const result of results) {
    if (result.queryType !== "write") continue
    const explanation = explainWrite(input.sql, result.dialect)
    if (!explanation.unreadable) {
      chosen = explanation
      break
    }
    chosen ??= explanation
  }
  const { reason, unreadable, unavailable, residue } = chosen ?? explainWrite(input.sql, undefined)
  // Without a warehouse (and off the dbt route, where a warehouse also moves the query off dbt), a query the
  // reachable dialects disagree on, or cannot read, may be fine in the real warehouse's dialect.
  const disagree = results.some((result) => result.queryType === "read" && !result.blocked)
  // Shell syntax is not SQL in any dialect, so checking another dialect cannot help.
  const dialectHint =
    residue || input.warehouseGiven || input.dbt || input.dialects.length < 2
      ? ""
      : disagree
        ? " No warehouse was given and the reachable dialects disagree on whether this is a write; pass warehouse to check it in that warehouse's dialect only."
        : unreadable
          ? " No warehouse was given, so the query was checked in every dialect it could reach; pass warehouse to check it in that warehouse's dialect only."
          : ""
  const next = unavailable
    ? UNAVAILABLE_NEXT_STEP
    : unreadable
    ? "Fix the query and call sql_execute again; the same text will be refused again." +
      (readOnly ? "" : " The configured sql_execute_write rules may still deny it once it parses.") +
      dialectHint
    : input.cli
      ? "If a write is intended, see the --allow-write note at the end; otherwise rewrite it as a single read (SELECT, or WITH ... SELECT)."
    : !readOnly
      ? "Change it to a statement the configured sql_execute_write rules allow" +
        (input.permitted?.length ? ` (they allow or ask for: ${input.permitted.slice(0, 10).map((p) => `'${p.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`).join(", ")})` : "") +
        ", or ask the user to change the rules."
      : input.scratch
      ? "On scratch, only CREATE/DROP/ALTER of local tables and views and INSERT/UPDATE/DELETE on them run without write permission, each call without reads; other statements (ATTACH, COPY, INSTALL, SET, ...) need write permission."
      : "Rewrite it as a single read (SELECT, or WITH ... SELECT). To keep an intermediate result, store it in scratch with sql_materialize if that tool is available."
  return `${head} ${reason}. ${next}${unreadable ? "" : dialectHint}`
}
// altimate_change end

/** Dialects whose string literals treat a backslash as an escape character. */
const BACKSLASH_ESCAPE_TYPES = new Set(["mysql", "bigquery", "snowflake", "databricks", "clickhouse", "redshift"])
/** Dialects with no `''` escape inside a string literal; a quote is escaped with a backslash. */
const BACKSLASH_QUOTE_TYPES = new Set(["bigquery", "databricks"])

function sqlLiteral(value: unknown, type: string): string {
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  if (typeof value === "bigint") return value.toString()
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE"
  const text = typeof value === "string" ? value : value instanceof Date ? value.toISOString() : JSON.stringify(value)
  const slashed = BACKSLASH_ESCAPE_TYPES.has(type) ? text.replaceAll("\\", "\\\\") : text
  return `'${slashed.replaceAll("'", BACKSLASH_QUOTE_TYPES.has(type) ? "\\'" : "''")}'`
}

const BATCH_CLIPPED = "…[output clipped]"

/** Clip text to a byte and line budget on code-point boundaries, marking any clip. */
function clipToBudget(text: string, maxBytes: number, maxLines: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes && text.split("\n").length <= maxLines) return text
  let bytes = 0
  let lines = 1
  let end = 0
  for (const char of text) {
    const size = Buffer.byteLength(char, "utf8")
    if (bytes + size > maxBytes || (char === "\n" && lines >= maxLines)) break
    bytes += size
    if (char === "\n") lines++
    end += char.length
  }
  return text.slice(0, end) + BATCH_CLIPPED
}

// altimate_change start — pre-execution SQL validation via cached schema
const CACHE_TTL_MS = 24 * 60 * 60 * 1000 // 24 hours
// High ceiling so large warehouses aren't arbitrarily truncated; we emit
// schema_truncated in telemetry when the cap is reached so the shadow sample
// can be interpreted correctly.
const COLUMN_SCAN_LIMIT = 500_000

interface PreValidationResult {
  blocked: boolean
  error?: string
}

async function preValidateSql(
  sql: string,
  warehouse: string | undefined,
  queryType: string,
): Promise<PreValidationResult> {
  const startTime = Date.now()
  // Yield the event loop before heavy synchronous SQLite work so concurrent
  // tasks aren't blocked. Bun's sqlite API is sync and listColumns can touch
  // hundreds of thousands of rows for large warehouses.
  await new Promise<void>((resolve) => setImmediate(resolve))

  // Precompute correlation fields used in every telemetry event this function emits.
  const maskedSqlHash = Telemetry.hashError(Telemetry.maskString(sql))

  try {
    // Resolve the warehouse the same way sql.execute's fallback path does:
    // when caller omits `warehouse`, sql.execute uses Registry.list()[0].
    // Matching that here keeps the shadow validation aligned with actual
    // execution (dbt-routed queries are a known gap — they short-circuit
    // before this fallback, so validation may use a different warehouse
    // than the one dbt selects).
    const registered = Registry.list().warehouses
    let warehouseName = warehouse
    if (!warehouseName) {
      warehouseName = registered[0]?.name
    }
    const warehouseInfo = registered.find((w) => w.name === warehouseName)
    const warehouseType = warehouseInfo?.type ?? "unknown"

    const ctx: TrackCtx = {
      warehouse_type: warehouseType,
      query_type: queryType,
      masked_sql_hash: maskedSqlHash,
    }

    if (!warehouseName) {
      trackPreValidation("skipped", "no_cache", 0, Date.now() - startTime, false, ctx)
      return { blocked: false }
    }

    const cache = await getCache()
    const status = cache.cacheStatus()

    const warehouseStatus = status.warehouses.find((w) => w.name === warehouseName)
    if (!warehouseStatus?.last_indexed) {
      trackPreValidation("skipped", "no_cache", 0, Date.now() - startTime, false, ctx)
      return { blocked: false }
    }

    // Check cache freshness
    const cacheAge = Date.now() - new Date(warehouseStatus.last_indexed).getTime()
    if (cacheAge > CACHE_TTL_MS) {
      trackPreValidation("skipped", "stale_cache", 0, Date.now() - startTime, false, ctx)
      return { blocked: false }
    }

    // Build schema context from cached columns
    const columns = cache.listColumns(warehouseName, COLUMN_SCAN_LIMIT)
    const schemaTruncated = columns.length >= COLUMN_SCAN_LIMIT
    if (columns.length === 0) {
      trackPreValidation("skipped", "empty_cache", 0, Date.now() - startTime, false, ctx)
      return { blocked: false }
    }

    // Build schema context keyed by fully-qualified name (database.schema.table)
    // so multi-database warehouses don't collide on schema+table alone.
    // Dedupe columns per table to defend against residual collisions.
    const schemaContext: Record<string, { name: string; type: string; nullable: boolean }[]> = {}
    const seenColumns: Record<string, Set<string>> = {}
    for (const col of columns) {
      const tableName = [col.database, col.schema_name, col.table].filter(Boolean).join(".")
      if (!tableName) continue
      if (!schemaContext[tableName]) {
        schemaContext[tableName] = []
        seenColumns[tableName] = new Set()
      }
      if (seenColumns[tableName].has(col.name)) continue
      seenColumns[tableName].add(col.name)
      schemaContext[tableName].push({
        name: col.name,
        type: col.data_type || "VARCHAR",
        nullable: col.nullable,
      })
    }

    // Validate SQL against cached schema
    const validationResult = await Dispatcher.call("altimate_core.validate", {
      sql,
      schema_path: "",
      schema_context: schemaContext,
    })

    // If the dispatcher itself failed, don't treat missing data as "valid".
    if (!validationResult.success) {
      trackPreValidation("error", "dispatcher_failed", 0, Date.now() - startTime, false, ctx)
      return { blocked: false }
    }

    const data = (validationResult.data ?? {}) as Record<string, any>
    const errors = Array.isArray(data.errors) ? data.errors : []
    const isValid = data.valid !== false && errors.length === 0

    if (isValid) {
      trackPreValidation("passed", "valid", columns.length, Date.now() - startTime, schemaTruncated, ctx)
      return { blocked: false }
    }

    // Only block on high-confidence structural errors
    const structuralErrors = errors.filter((e: any) => {
      const msg = (e.message ?? "").toLowerCase()
      return /\b(column|table|view|relation|identifier|not found|does not exist)\b/.test(msg)
    })

    if (structuralErrors.length === 0) {
      // Non-structural errors (ambiguous cases) — let them through
      trackPreValidation("passed", "non_structural", columns.length, Date.now() - startTime, schemaTruncated, ctx)
      return { blocked: false }
    }

    trackPreValidation("blocked", "structural_error", columns.length, Date.now() - startTime, schemaTruncated, ctx)
    // Shadow mode: caller discards the result. When blocking is enabled in the
    // future, build errorOutput here with the structural errors and
    // schemaContext keys for user-facing guidance.
    return { blocked: false }
  } catch {
    // Validation failure should never block execution
    const ctx: TrackCtx = { warehouse_type: "unknown", query_type: queryType, masked_sql_hash: maskedSqlHash }
    trackPreValidation("error", "validation_exception", 0, Date.now() - startTime, false, ctx)
    return { blocked: false }
  }
}

interface TrackCtx {
  warehouse_type: string
  query_type: string
  masked_sql_hash: string
}

function trackPreValidation(
  outcome: "skipped" | "passed" | "blocked" | "error",
  reason: string,
  schema_columns: number,
  duration_ms: number,
  schema_truncated: boolean,
  ctx: TrackCtx,
) {
  // Validator errors often embed raw schema identifiers (table / column names)
  // and paths that are PII-adjacent. maskString() only strips string literals,
  // not identifiers, so we intentionally drop the error text entirely from the
  // shadow telemetry payload. The `reason` + `masked_sql_hash` fields are
  // sufficient to correlate events with local logs for diagnosis.
  Telemetry.track({
    type: "sql_pre_validation",
    timestamp: Date.now(),
    session_id: Telemetry.getContext().sessionId,
    outcome,
    reason,
    warehouse_type: ctx.warehouse_type,
    query_type: ctx.query_type,
    masked_sql_hash: ctx.masked_sql_hash,
    schema_columns,
    schema_truncated,
    duration_ms,
  })
}
// altimate_change end
