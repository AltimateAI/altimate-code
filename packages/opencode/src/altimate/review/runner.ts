import { AsyncLocalStorage } from "node:async_hooks"
import { Dispatcher } from "../native"
import { EngineCoerce } from "../native/engine-coerce"
import { parseManifest, plainColumnName } from "../native/dbt/manifest"
import { findModel, loadRawManifest } from "../native/dbt/helpers"
import { isParseFailure } from "../native/parse-failure"
import { columnReach } from "../native/dbt/column-reach"
import { isRootPackage } from "../native/dbt/graph"
import { isExistenceError } from "../native/existence-error"
import { foldIdentifierCase } from "../native/schema-resolver"
import {
  ENGINE_GAP_MESSAGE,
  outputColumns,
  rawOutputColumns,
  type CheckResult,
  type EquivalenceResult,
  type GradeResult,
  type ImpactResult,
  type ReviewRunner,
} from "./orchestrate"
import { buildReviewSchemaContext, resolvePrimaryKey, type SchemaContext, type SchemaNode } from "./schema-context"
import type { DbtModelInfo } from "../native/types"
import { logDetail, reportFailure, type FailureFacts } from "./failure"
import type { MacroCard, ModelCard } from "./ai-context-card"
import { maskForAi } from "./ai-review"
import { Log } from "@/altimate/util/log"

const log = Log.create({ service: "review", tag: "runner" })

/**
 * Production ReviewRunner backed by the native Dispatcher (the Rust core).
 *
 * Every method is defensive: on any error or unexpected shape it degrades to a
 * safe, lint-only result rather than throwing — a review must never crash CI.
 * That is the "degrade loudly" contract: when the manifest/schema is missing,
 * findings are emitted as unverified rather than silently dropped or fabricated.
 */

interface ManifestModel {
  unique_id: string
  name: string
  depends_on: string[]
  path?: string
}

interface CachedManifest {
  models: Map<string, ManifestModel> // unique_id -> model
  byName: Map<string, ManifestModel>
  children: Map<string, string[]> // unique_id -> direct child unique_ids
  testDeps: Map<string, Set<string>> // model unique_id -> set of test unique_ids depending on it
  schemaContext?: SchemaContext // model/source columns for equivalence resolution
  /** Relations whose complete column list is known without a catalog (`modelsWithKnownColumns`); built on first use. */
  columnSchema?: () => SchemaContext | undefined
  ok: boolean
}

/**
 * The models whose complete output column list is known without catalog.json:
 * read from the model's compiled SQL in the manifest (`compiled_code`), else
 * from its raw SQL, with each column's yml `data_type` when it is documented.
 * yml alone never makes a list complete (it may document some columns only),
 * so sources, seeds, snapshots, Python models and a model whose list the
 * select-list parser cannot name completely (`select *` over a table, an
 * unnamed expression) are left out.
 */
function modelsWithKnownColumns(models: DbtModelInfo[], nodes: Record<string, any>): SchemaNode[] {
  const out: SchemaNode[] = []
  // Versions of a model share its `name`, so the schema cannot tell which
  // version a relation is: none of them is listed.
  const nodesByName = new Map<string, number>()
  for (const model of models) nodesByName.set(model.name, (nodesByName.get(model.name) ?? 0) + 1)
  for (const model of models) {
    if ((nodesByName.get(model.name) ?? 0) > 1) continue
    const node = nodes[model.unique_id]
    if (!node || (node.language && node.language !== "sql")) continue
    const compiled = node.compiled_code ?? node.compiled_sql
    const raw = node.raw_code ?? node.raw_sql
    let names: Set<string> | undefined
    try {
      names =
        typeof compiled === "string" && compiled
          ? outputColumns(compiled)
          : typeof raw === "string" && raw
            ? rawOutputColumns(raw)
            : undefined
    } catch {
      // SQL the select-list parser cannot read leaves the list unknown.
      continue
    }
    if (!names?.size) continue
    const documented = new Map(model.columns.map((c) => [c.name.toLowerCase(), c]))
    // The names read from SQL are lowercased. A quoted mixed-case name (`"CustomerID"`)
    // is matched exactly by the warehouse, so its spelling must come from the yml.
    const quoted = quotedMixedCase(typeof compiled === "string" && compiled ? compiled : String(raw ?? ""))
    if ([...names].some((name) => quoted.has(name) && !quoted.get(name)!.has(documented.get(name)?.name ?? ""))) continue
    const columns = [...names].map((name) => {
      const doc = documented.get(name)
      return { name: doc?.name ?? name, data_type: doc?.data_type ?? "" }
    })
    out.push({ name: model.name, schema_name: model.schema_name, database: model.database, columns })
  }
  return out
}

/** Double-quoted mixed-case identifiers in `sql`, by lowercased name, with each spelling used. */
function quotedMixedCase(sql: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>()
  for (const m of sql.matchAll(/"((?:[^"]|"")+)"/g)) {
    const name = m[1].replace(/""/g, '"')
    if (foldIdentifierCase(name) === name.toLowerCase()) continue
    const key = name.toLowerCase()
    out.set(key, (out.get(key) ?? new Set()).add(name))
  }
  return out
}

/** A planner message about types: it may come from a column typed only because it had to be. */
const TYPE_MESSAGE = /coerc|\bcast\b|argument types?|not supported for|common (argument )?type|type mismatch/i

/** `schema` with every untyped column typed as a number instead of as text. */
function numericUntyped(schema: SchemaContext): SchemaContext {
  const tables: SchemaContext["tables"] = {}
  for (const [key, table] of Object.entries(schema.tables))
    tables[key] = { ...table, columns: table.columns.map((c) => (c.type ? c : { ...c, type: "double" })) }
  return { ...schema, tables }
}

/**
 * The errors that do not depend on how untyped columns are typed: a message
 * that is not about types (`TYPE_MESSAGE`) and comes back unchanged with those
 * columns typed as numbers instead of text (`rerun`). Anything else may
 * describe the missing types rather than the query, so it is dropped.
 */
async function typeIndependent(errors: any[], rerun: () => Promise<any[]>): Promise<any[]> {
  const candidates = errors.filter((e: any) => !TYPE_MESSAGE.test(String(e?.message ?? "")))
  if (!candidates.length) return []
  const again = new Set((await rerun()).map((e: any) => String(e?.message ?? "")))
  return candidates.filter((e: any) => again.has(String(e?.message ?? "")))
}

const NOT_FOUND_MESSAGE = /^(table|column) .+ not found/i

/** Which relation part an engine existence error names, or undefined for any other validation error. */
function existenceKind(e: any): "table" | "column" | undefined {
  if (!isExistenceError(e) && !NOT_FOUND_MESSAGE.test(String(e?.message ?? ""))) return undefined
  const type = String(e?.kind?.type ?? "")
  if (String(e?.code) === "E002" || type === "ColumnNotFound") return "column"
  if (String(e?.code) === "E001" || type === "TableNotFound") return "table"
  return /^column/i.test(String(e?.message ?? "")) ? "column" : "table"
}

function asArray<T = any>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : []
}

/** A repo-relative changed path names the manifest's project-relative `file` (same path, or under a project subdirectory). */
function pathMatches(path: string, file: unknown): boolean {
  return typeof file === "string" && !!file && (path === file || path.endsWith("/" + file))
}

type IndexedNode = [string, any]

/** Manifest lookups for the AI lane's context cards, built once per loaded manifest. */
interface CardIndex {
  raw: any
  project?: string
  /** Models, snapshots and seeds by `original_file_path`, and by name. */
  byFile: Map<string, IndexedNode[]>
  byName: Map<string, IndexedNode[]>
  /** This project's models, snapshots and seeds by the yml file that patches them. */
  patched: Map<string, IndexedNode[]>
  /** Models by directory (with trailing slash). */
  modelsByDir: Map<string, IndexedNode[]>
  /** Node id → names of the models that depend on it. */
  children: Map<string, string[]>
  /** Node id → exposure names. */
  exposures: Map<string, string[]>
  /** Node id → lowercased column → attached test names. */
  tests: Map<string, Map<string, string[]>>
  macrosByFile: Map<string, IndexedNode[]>
  macrosByName: Map<string, IndexedNode[]>
  /** `package\0base` → the base macro and its `<adapter>__<base>` variants. */
  macrosByBase: Map<string, IndexedNode[]>
  /** Macro id → names of the models whose `depends_on.macros` include it. */
  macroCallers: Map<string, string[]>
}

const cardIndexes = new WeakMap<object, CardIndex>()

function push<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const list = map.get(key)
  if (list) list.push(value)
  else map.set(key, [value])
}

function dirOf(p: unknown): string | undefined {
  return typeof p === "string" ? p.slice(0, p.lastIndexOf("/") + 1) : undefined
}

function macroBase(name: string): string {
  const sep = name.indexOf("__")
  return sep > 0 ? name.slice(sep + 2) : name
}

/** Entries whose project-relative file the repo-relative `path` names, in manifest order. */
function byPath(map: Map<string, IndexedNode[]>, path: string): IndexedNode[] {
  const keys = [path]
  for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) keys.push(path.slice(i + 1))
  return keys.flatMap((k) => (k && pathMatches(path, k) ? (map.get(k) ?? []) : []))
}

function cardIndex(raw: any): CardIndex | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const cached = cardIndexes.get(raw)
  if (cached) return cached
  const project = raw.metadata?.project_name
  const idx: CardIndex = {
    raw,
    project,
    byFile: new Map(),
    byName: new Map(),
    patched: new Map(),
    modelsByDir: new Map(),
    children: new Map(),
    exposures: new Map(),
    tests: new Map(),
    macrosByFile: new Map(),
    macrosByName: new Map(),
    macrosByBase: new Map(),
    macroCallers: new Map(),
  }
  for (const entry of Object.entries<any>(raw.nodes ?? {})) {
    const [id, n] = entry
    if (/^(model|snapshot|seed)\./.test(id)) {
      if (typeof n?.original_file_path === "string" && n.original_file_path) push(idx.byFile, n.original_file_path, entry)
      if (n?.name !== undefined) push(idx.byName, String(n.name), entry)
      if (typeof n?.patch_path === "string" && (!project || n.package_name === project))
        push(idx.patched, n.patch_path.replace(/^[^:/]+:\/\//, ""), entry)
    }
    if (id.startsWith("model.")) {
      const dir = dirOf(n?.original_file_path)
      if (dir !== undefined) push(idx.modelsByDir, dir, entry)
      for (const p of new Set(asArray<string>(n?.depends_on?.nodes))) push(idx.children, p, String(n.name))
      for (const m of new Set(asArray<string>(n?.depends_on?.macros))) push(idx.macroCallers, m, String(n.name))
    }
    if (n?.resource_type === "test" && n.attached_node && n.column_name) {
      const testName = String(n.test_metadata?.name ?? n.name ?? "")
      if (!testName) continue
      const cols = idx.tests.get(n.attached_node) ?? new Map<string, string[]>()
      push(cols, String(n.column_name).toLowerCase(), testName)
      idx.tests.set(n.attached_node, cols)
    }
  }
  for (const e of Object.values<any>(raw.exposures ?? {})) {
    const name = String(e?.name ?? "")
    if (!name) continue
    for (const id of new Set(asArray<string>(e?.depends_on?.nodes))) push(idx.exposures, id, name)
  }
  for (const entry of Object.entries<any>(raw.macros ?? {})) {
    const [, m] = entry
    if (typeof m?.original_file_path === "string" && m.original_file_path) push(idx.macrosByFile, m.original_file_path, entry)
    if (m?.name !== undefined) {
      push(idx.macrosByName, String(m.name), entry)
      push(idx.macrosByBase, `${m.package_name}\0${macroBase(String(m.name))}`, entry)
    }
  }
  cardIndexes.set(raw, idx)
  return idx
}

/**
 * A model config value as card text. Scalars as they are; a config object
 * (`partition_by`, `cluster_by`, `unique_key`) by its known fields only
 * (`field`, `data_type`, `granularity`, numeric `range` bounds), never the
 * object itself. Strings are masked: the card goes to the AI provider.
 */
function cardConfigText(v: unknown): string | undefined {
  const scalar = (x: unknown): string | undefined =>
    typeof x === "string" ? (x ? maskForAi(x) : undefined) : typeof x === "number" || typeof x === "boolean" ? String(x) : undefined
  if (v === undefined || v === null) return undefined
  if (Array.isArray(v)) {
    const items = v.map(scalar).filter((x): x is string => !!x)
    return items.length ? items.join(", ") : undefined
  }
  if (typeof v !== "object") return scalar(v)
  const o = v as Record<string, unknown>
  const field = scalar(o.field)
  const extras = [scalar(o.data_type), scalar(o.granularity)].filter((x): x is string => !!x)
  const r = o.range as Record<string, unknown> | undefined
  const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : undefined)
  const [start, end, step] = r && typeof r === "object" ? [num(r.start), num(r.end), num(r.interval)] : []
  if (start !== undefined && end !== undefined) extras.push(`range ${start}–${end}${step !== undefined ? ` step ${step}` : ""}`)
  if (!field && !extras.length) return undefined
  return `${field ?? "(no field)"}${extras.length ? ` (${extras.join(", ")})` : ""}`
}

/**
 * `target` with each table's primary key resolved against that table's own
 * columns: its own key if it has one, else the manifest's (`source`) for the same
 * relation. A key is kept only when every entry names a listed column (spelled as
 * listed) — the engine rejects the whole schema otherwise. On the catalog path
 * this copies manifest keys onto catalog tables, which have complete columns but
 * no PK, so fan-out detection (L037) can fire there too.
 */
function mergePrimaryKeys(
  target: Record<string, any> | undefined,
  source: Record<string, any> | undefined,
): Record<string, any> | undefined {
  if (!target?.tables) return target
  const out = { ...target, tables: { ...target.tables } }
  for (const [key, t] of Object.entries<any>(out.tables)) {
    if (!t || typeof t !== "object") continue
    const own = t.primary_key
    const declared = Array.isArray(own) && own.length ? own : source?.tables?.[key]?.primary_key
    const pk = Array.isArray(declared) ? resolvePrimaryKey(declared, asArray<{ name: string }>(t.columns)) : undefined
    const { primary_key: _, ...rest } = t
    out.tables[key] = pk ? { ...rest, primary_key: pk } : rest
  }
  return out
}

/** Extract a column name from a PII-flavored check issue, best-effort. */
function piiColumnOf(issue: any): string | undefined {
  return issue?.column ?? issue?.target ?? issue?.name ?? undefined
}

/**
 * Map a core lint finding (by rule name / L0xx code) to a review category.
 * Core's `LintFinding` carries no category, so without this every AST finding
 * collapses to `sql_quality` — undersells correctness/join/contract risks.
 */
function lintCategory(rule: string, code: string): string | undefined {
  const r = `${rule} ${code}`.toLowerCase().replace(/_/g, "-")
  if (/pii|sensitive/.test(r)) return "pii_exposure"
  if (/cartesian|cross-join|comma-join|non-equi-join|or-in-join|fan.?out|l037/.test(r)) return "join_risk"
  if (/non-portable-type|l035/.test(r)) return "contract_violation"
  if (/division|divide|l032/.test(r)) return "sql_correctness"
  if (/overflow|l036/.test(r)) return "sql_correctness"
  if (/timezone-in-hash|hash-key|l038/.test(r)) return "sql_correctness"
  if (/non-deterministic|dedup|l039/.test(r)) return "sql_correctness"
  if (/monetary|float-cast|l040/.test(r)) return "sql_correctness"
  if (/coalesce|typed-coalesce|l041/.test(r)) return "sql_correctness"
  if (/case-sensitive|l042/.test(r)) return "sql_quality"
  if (/outer-join-filter|outer_join|left-to-inner|l043/.test(r)) return "join_risk"
  if (/null-propagating|null.?concat|l044/.test(r)) return "sql_correctness"
  if (/greatest|least|l045/.test(r)) return "sql_correctness"
  if (/distinct.?with.?window|l046/.test(r)) return "sql_correctness"
  if (/cast.?division|cast.?float|l048/.test(r)) return "sql_correctness"
  if (/clock.?in.?filter|now.?in.?filter|l049/.test(r)) return "idempotency"
  if (/cast.?in.?join|join-on-cast|l050/.test(r)) return "join_risk"
  if (/full.?outer|join.?without.?cond|l051|l052/.test(r)) return "join_risk"
  if (/null.?in.?in.?list|sum.?of.?ratio|l053|l054/.test(r)) return "sql_correctness"
  if (/not-null-comparison|null-comparison|not-in|nullable|l009/.test(r)) return "sql_correctness"
  if (/window.*partition|partition.*window/.test(r)) return "sql_correctness"
  if (/count-star|distinct/.test(r)) return "sql_correctness"
  if (/missing-where|update|delete/.test(r)) return "sql_correctness"
  if (/non-portable-function|l033/.test(r)) return "sql_quality"
  if (/select-star|l001|leading-wildcard|missing-partition-filter|large-in-list|non-sargable/.test(r))
    return "warehouse_cost"
  return undefined // → sql_quality default downstream
}

export { isParseFailure }

/** The engine could not parse the SQL: the check abstains on it. */
class CoreParseError extends Error {}

/** `data.diff` found no warehouse or driver to run on: the lane skips, as before.
 *  A driver package that is not installed reports `<label> driver not installed`,
 *  or a missing module named after a warehouse driver; any other missing module
 *  is a fault, not a skip. */
const NO_WAREHOUSE_RE =
  /no default warehouse configured|unsupported database type|no static import available for driver|napi module unavailable|cannot find (?:module|package) ['"]?(?:@altimateai\/drivers\b|pg['"]|snowflake-sdk\b|@google-cloud\/bigquery\b|@databricks\/sql\b|mysql2\b|mssql\b|oracledb\b|duckdb\b|mongodb\b|@clickhouse\/client\b|trino-client\b)|\bdriver not installed\b/i
const CONNECTION_NOT_FOUND_RE = /connection "[^"]*" not found/i

/** The lane skips when no warehouse is set up. A warehouse the config names but
 *  that does not exist is a misconfiguration: reporting it as a skip would let a
 *  typo silently turn the data diff off. */
function dataDiffSkipped(message: string, warehouse?: string): boolean {
  return NO_WAREHOUSE_RE.test(message) || (!warehouse && CONNECTION_NOT_FOUND_RE.test(message))
}

/** The class of a `data.diff` failure, a public fact: driver messages can quote
 *  warehouse row values (`invalid input syntax for type integer: "<a customer's
 *  email>"`), so only the class is shown, and the job log too gets only the
 *  class, never the message (`reportFailure`). */
function dataDiffClass(message: string): "timeout" | "connection" | "query" | "unknown" {
  return /timed? ?out|timeout|etimedout/i.test(message)
    ? "timeout"
    : /connect|econnrefused|enotfound|authenticat|login|password|ssl|tls|socket|network|host/i.test(message)
      ? "connection"
      : /sql|syntax|query|column|relation|table|does not exist|invalid input|execution/i.test(message)
        ? "query"
        : "unknown"
}

export interface DispatcherRunnerOptions {
  manifestPath: string
  /** Optional inline schema context to enable real equivalence proofs. */
  schemaContext?: Record<string, any>
}

export function createDispatcherRunner(opts: DispatcherRunnerOptions): ReviewRunner {
  const checkCache = new Map<string, CheckResult>()
  // Engine calls that threw, by method → first reason. Each method still
  // returns its empty result so one failure never aborts the review, but the
  // failures are reported (envelope `engineErrors`, the comment, telemetry)
  // instead of reading as "no findings".
  const failures = new Map<string, { reason: string; count: number }>()
  // Parse abstentions, in call order; the orchestrator attributes the ones
  // recorded while a file's lanes ran to that file, and the others (calls made
  // before or across the files' lanes) by the SQL they were asked about.
  const abstentions: Array<{ method: string; sql?: string[] }> = []
  // Advisory AI work (`advisory`): its engine calls are the AI lane's, whenever they settle, so
  // they never become engine errors or abstentions of the review.
  const advisoryScope = new AsyncLocalStorage<true>()
  const advisoryFailures = new Map<string, number>()
  function fail(method: string, err: unknown, sql?: string[], facts: FailureFacts = {}) {
    if (advisoryScope.getStore()) {
      if (!(err instanceof CoreParseError)) {
        reportFailure("engine_error", { check: method, ...facts }, err)
        advisoryFailures.set(method, (advisoryFailures.get(method) ?? 0) + 1)
      }
      return
    }
    // The engine could not parse this SQL (dialect syntax it does not support):
    // the check abstains on that model, it did not fail. Each method still
    // returns its "unknown" result (`check` reports ran:false, so PII abstains).
    if (err instanceof CoreParseError) {
      abstentions.push({ method, sql })
      return
    }
    // Public output gets the category and check; the error text goes to the job log.
    const reason = reportFailure("engine_error", { check: method, ...facts }, err).message
    const prev = failures.get(method)
    failures.set(method, { reason: prev?.reason ?? reason, count: (prev?.count ?? 0) + 1 })
  }
  // The altimate_core handlers catch their own exceptions and return
  // `{ success: false, error }` instead of throwing. Rethrow so each method's
  // catch records the failure; otherwise a failed call reads as a clean result.
  // A parse failure is rethrown as CoreParseError: an abstention, not a fault.
  const callCore: typeof Dispatcher.call = async (method, params, context) => {
    const res: any = await Dispatcher.call(method, params, context)
    if (res?.success === false) {
      const message = res.error || `${method} failed`
      throw isParseFailure(message) ? new CoreParseError(message) : new Error(message)
    }
    // A result whose data is present but not an object cannot be read as a
    // clean answer: every field would read as absent.
    if (res?.data != null && (typeof res.data !== "object" || Array.isArray(res.data)))
      throw new Error(`${method} returned malformed data`)
    return res
  }
  let manifestPromise: Promise<CachedManifest> | undefined

  async function loadManifest(): Promise<CachedManifest> {
    if (!manifestPromise) {
      manifestPromise = (async () => {
        try {
          // Manifest parsing is pure TypeScript. Keep it independent from the
          // native dispatcher registration path so a core-loading failure
          // cannot incorrectly downgrade a valid dbt run to lint-only.
          const res = await parseManifest({ path: opts.manifestPath })
          const models = new Map<string, ManifestModel>()
          const byName = new Map<string, ManifestModel>()
          const children = new Map<string, string[]>()
          const nodes = [...asArray<ManifestModel>(res.models), ...asArray<ManifestModel>((res as any).snapshots)]
          for (const m of nodes) {
            models.set(m.unique_id, m)
            byName.set(m.name, m)
          }
          // Invert depends_on (upstream) into children (downstream).
          for (const m of nodes) {
            for (const parent of asArray<string>(m.depends_on)) {
              if (!children.has(parent)) children.set(parent, [])
              children.get(parent)!.push(m.unique_id)
            }
          }
          // Map each model to the SET of tests depending on it (by test
          // unique_id), so a multi-model test isn't counted more than once.
          const testDeps = new Map<string, Set<string>>()
          for (const t of asArray<{ unique_id: string; depends_on: string[] }>(res.tests)) {
            for (const dep of asArray<string>(t.depends_on)) {
              if (!testDeps.has(dep)) testDeps.set(dep, new Set())
              testDeps.get(dep)!.add(t.unique_id)
            }
          }
          // Schema context (model/source/seed/snapshot columns) for equivalence.
          const schemaContext = buildReviewSchemaContext(
            asArray(res.models),
            asArray(res.sources),
            asArray(res.seeds),
            asArray((res as any).snapshots),
          )
          // Parsing every model's SQL is only needed once a missing column is reported.
          let known: { schema?: SchemaContext } | undefined
          const columnSchema = () =>
            (known ??= {
              schema: buildReviewSchemaContext(
                modelsWithKnownColumns(asArray(res.models), loadRawManifest(opts.manifestPath)?.nodes ?? {}),
              ),
            }).schema
          return { models, byName, children, testDeps, schemaContext, columnSchema, ok: models.size > 0 }
        } catch {
          return {
            models: new Map(),
            byName: new Map(),
            children: new Map(),
            testDeps: new Map(),
            ok: false,
          }
        }
      })()
    }
    return manifestPromise
  }

  // Explicit override wins; otherwise derive schema from the manifest. This is
  // what makes equivalence decidable in CI instead of always-undecidable.
  let mergedSchema: Record<string, any> | undefined
  let mergedSchemaDone = false
  async function resolveSchema(): Promise<Record<string, any> | undefined> {
    // Manifest keys are resolved against the columns the schema actually sends:
    // the documented yml columns here, the catalog's columns in `mergePrimaryKeys`.
    // The engine rejects a schema whose key names any other column. Memoized so
    // the resolve / merge happens at most once.
    if (!mergedSchemaDone) {
      const manifestSchema = (await loadManifest()).schemaContext
      // The catalog schema has complete warehouse columns but no PRIMARY KEY concept;
      // enrich it with the manifest's keys so fan-out detection (L037) can fire.
      mergedSchema = mergePrimaryKeys(opts.schemaContext ?? manifestSchema, manifestSchema)
      mergedSchemaDone = true
    }
    return mergedSchema
  }

  /**
   * Judge "column not found" against the relations whose complete column list
   * is known (`columnSchema`): the query is checked again with only those
   * relations. A query that reads any other relation (yml may document only
   * some of its columns) is not checked (`unchecked`). Otherwise that run's
   * missing columns are reported, and so is an engine gap (the review turns it
   * into an engine error). Columns read from SQL have no type, so any other
   * error is reported only when it is not about types (`typeIndependent`); an
   * error about types, with no missing column, leaves the columns unchecked.
   * A failed run is recorded like any engine failure and leaves them unchecked.
   */
  async function judgeColumns(
    sql: string,
    dialect?: string,
    baseSql?: string,
  ): Promise<{ errors: any[]; unchecked?: boolean; faulted?: boolean }> {
    try {
      const schema = (await loadManifest()).columnSchema?.()
      if (!schema) return { errors: [], unchecked: true }
      const run = async (context: SchemaContext) => {
        const res = await callCore("altimate_core.check", {
          sql,
          schema_context: dialect ? { ...context, dialect } : context,
          base_sql: baseSql,
        })
        return asArray((res.data as any)?.validation?.errors)
      }
      const errors = await run(schema)
      if (errors.some((e: any) => existenceKind(e) === "table")) return { errors: [], unchecked: true }
      const columns = errors.filter((e: any) => existenceKind(e) === "column")
      const gaps = errors.filter((e: any) => !existenceKind(e) && ENGINE_GAP_MESSAGE.test(String(e?.message ?? "")))
      const others = errors.filter((e: any) => !existenceKind(e) && !gaps.includes(e))
      const kept = others.length ? await typeIndependent(others, () => run(numericUntyped(schema))) : []
      const unchecked = !columns.length && kept.length < others.length
      return { errors: [...columns, ...gaps, ...kept], ...(unchecked ? { unchecked } : {}) }
    } catch (err) {
      fail("check", err)
      return err instanceof CoreParseError ? { errors: [], unchecked: true } : { errors: [], unchecked: true, faulted: true }
    }
  }

  async function runCheck(sql: string, dialect?: string, baseSql?: string): Promise<CheckResult> {
    // Key on the base SQL VALUE, not just its presence: diff-scoped checks
    // compare new-vs-base, so two calls with the same new SQL but a different
    // base must not collide (otherwise findings bleed between comparisons).
    const cacheKey = `${dialect ?? ""}|${baseSql ?? ""}|${sql}`
    const cached = checkCache.get(cacheKey)
    if (cached) return cached
    let out: CheckResult = { issues: [], piiColumns: [] }
    try {
      // Thread the project dialect into the schema so core lint runs in the
      // right dialect (e.g. L033 portability suppresses the warehouse's OWN
      // native functions) — in BOTH full and lint-only modes. core's schema
      // validation requires ≥1 table, so when there's no manifest we attach a
      // throwaway table purely to carry the dialect; AST lint walks the query,
      // not the schema, so it's inert (validation errors are only surfaced
      // when a real schema exists — see hasTables below).
      const schema = (await resolveSchema()) as { tables?: Record<string, unknown> } | undefined
      const hasTables = !!schema && Object.keys(schema.tables ?? {}).length > 0
      const schemaContext = !dialect
        ? schema
        : hasTables
          ? { ...schema, dialect }
          : { tables: { _altimate_lint_: { columns: [{ name: "_", type: "string" }] } }, version: "1", dialect }
      const res = await callCore("altimate_core.check", { sql, schema_context: schemaContext, base_sql: baseSql })
      const data = (res.data ?? {}) as Record<string, any>
      // `altimate_core.check` is a composite: { validation, lint, safety }.
      // The AST anti-pattern findings live at data.lint.findings (each a
      // LintFinding: { code, rule, severity, message, line }). Validation
      // failures surface as data.validation.errors. We also keep the legacy
      // top-level keys as a fallback for older core builds.
      // Only surface validation errors when a REAL schema was supplied —
      // in lint-only mode the throwaway `_altimate_lint_` schema makes
      // every real table "unknown" and would flood the review.
      // A manifest-derived schema lists only the relations whose columns are
      // documented in yml, so "table not found" there means "undocumented", not
      // "missing": it is dropped. The engine reports a missing column only once
      // every relation resolved, but yml may document only some of a
      // relation's columns, so those errors are judged again against the
      // complete column lists (`judgeColumns`). With an unresolved relation the
      // column references were not checked at all: the check abstains on them
      // (`unresolvedColumns`).
      const validationErrors = hasTables ? asArray(data.validation?.errors) : []
      const manifestSchema = !opts.schemaContext
      const tableMissing = validationErrors.some((e: any) => existenceKind(e) === "table")
      const columnMissing = validationErrors.some((e: any) => existenceKind(e) === "column")
      const judged = manifestSchema && !tableMissing && columnMissing ? await judgeColumns(sql, dialect, baseSql) : undefined
      const unresolvedColumns = manifestSchema && (tableMissing || !!judged?.unchecked)
      const rawIssues = asArray(data.lint?.findings)
        .concat(
          validationErrors
            .filter((e: any) => !manifestSchema || existenceKind(e) === undefined)
            .concat(judged?.errors ?? [])
            .map((e: any) => ({ ...e, rule: "validate", severity: "error" })),
        )
        .concat(
          // ThreatFinding severity is low|medium|high|critical and its location
          // is a byte tuple — normalize both so downstream lanes (which only
          // recognize error/warning and location.line) classify them correctly.
          asArray(data.safety?.threats).map((t: any) => ({
            ...t,
            severity: t.severity === "critical" || t.severity === "high" ? "error" : t.severity === "medium" ? "warning" : "info",
            location: undefined,
          })),
        )
        .concat(asArray(data.issues))
        .concat(asArray(data.violations))
        .concat(asArray(data.findings))
      const issues = rawIssues.map((i: any) => ({
        rule: i.rule ?? i.code ?? i.name ?? "issue",
        message: i.message ?? i.description ?? String(i),
        line: typeof i.line === "number" ? i.line : i.location?.line,
        severity: i.severity ?? i.level,
        category: i.category ?? lintCategory(String(i.rule ?? ""), String(i.code ?? "")) ?? i.kind,
      }))
      // PII columns: explicit data.pii, or PII-categorized issues. Extract from
      // RAW issues (which still carry column/target/name) — the normalized
      // `issues` drop those fields, so mapping over them would always miss.
      const piiColumns = [
        // data.pii is the engine PiiQueryResult ({ pii_columns, … }); the
        // legacy array shape is kept as a fallback. Each entry names the
        // SOURCE column; query_targets carries the exposed OUTPUT aliases
        // (e.g. `SELECT email AS contact` → column "email", targets ["contact"]).
        // Prefer the aliases when present — the source name is not in the
        // model output, so reporting it would flag a column that isn't there.
        ...asArray<any>((data.pii as any)?.pii_columns ?? data.pii).flatMap((p: any) =>
          Array.isArray(p?.query_targets) && p.query_targets.length ? p.query_targets : [piiColumnOf(p)],
        ),
        ...rawIssues
          .filter((i: any) => /pii|sensitive/i.test(String(i.category ?? i.rule ?? i.code ?? i.kind ?? "")))
          .map(piiColumnOf),
      ].filter((c): c is string => typeof c === "string" && !!c)
      // Core reports every exception of its PII pass as `parse_error`. Either
      // way the PII columns are unknown (an empty list would read as "this
      // side exposed nothing" and make every column of the other side look
      // new). Only a parser message is a plain abstention; anything else is
      // also an engine fault. The rest of the composite result still stands.
      const piiError = (data.pii as any)?.parse_error
      const piiAbstained = !!piiError
      const piiFaulted = !!piiError && !isParseFailure(String(piiError))
      if (piiFaulted) fail("check", new Error(String(piiError)))
      // ran=true: the core parsed and analyzed the SQL (even if zero issues).
      // This lets the orchestrator defer structural checks to the AST lint.
      out = {
        issues,
        piiColumns: [...new Set(piiColumns)],
        ran: true,
        piiAbstained,
        ...(piiFaulted || judged?.faulted ? { faulted: true } : {}),
        ...(unresolvedColumns ? { unresolvedColumns } : {}),
      }
    } catch (err) {
      fail("check", err)
      // A parse failure is an abstention; anything else is an engine fault (`faulted`).
      out = { issues: [], piiColumns: [], ran: false, ...(err instanceof CoreParseError ? {} : { faulted: true }) }
    }
    checkCache.set(cacheKey, out)
    return out
  }

  return {
    async manifestAvailable(): Promise<boolean> {
      return (await loadManifest()).ok
    },

    async impact(model: string): Promise<ImpactResult> {
      const mf = await loadManifest()
      if (!mf.ok) {
        return { hasManifest: false, severity: "UNKNOWN", directCount: 0, transitiveCount: 0, testCount: 0 }
      }
      const target = mf.byName.get(model) ?? [...mf.models.values()].find((m) => m.name.endsWith(`.${model}`))
      if (!target) {
        return { hasManifest: true, severity: "SAFE", directCount: 0, transitiveCount: 0, testCount: 0 }
      }
      const direct = new Set(mf.children.get(target.unique_id) ?? [])
      const all = new Set<string>(direct)
      const queue = [...direct]
      while (queue.length) {
        const id = queue.shift()!
        for (const child of mf.children.get(id) ?? []) {
          if (!all.has(child)) {
            all.add(child)
            queue.push(child)
          }
        }
      }
      const transitive = [...all].filter((id) => !direct.has(id))
      // Distinct tests across the target + all downstream (a test asserting on
      // several of them counts once).
      const affectedTests = new Set<string>()
      for (const id of [target.unique_id, ...all]) {
        for (const tid of mf.testDeps.get(id) ?? []) affectedTests.add(tid)
      }
      const testCount = affectedTests.size
      const total = all.size
      const severity = total === 0 ? "SAFE" : total <= 3 ? "LOW" : total <= 10 ? "MEDIUM" : "HIGH"
      return {
        hasManifest: true,
        severity,
        directCount: direct.size,
        transitiveCount: transitive.length,
        testCount,
      }
    },

    async grade(sql: string): Promise<GradeResult> {
      try {
        const res = await callCore("altimate_core.grade", { sql, schema_context: await resolveSchema() })
        const data = (res.data ?? {}) as Record<string, any>
        return { grade: data.overall_grade ?? data.grade }
      } catch (err) {
        fail("grade", err)
        return {}
      }
    },

    check(sql: string, dialect?: string, baseSql?: string): Promise<CheckResult> {
      return runCheck(sql, dialect, baseSql)
    },

    async grain(sql: string): Promise<{ group_by: string[]; dedup_partition: string[] }> {
      try {
        const res = await callCore("altimate_core.grain", { sql })
        const d = (res.data ?? {}) as Record<string, any>
        return { group_by: asArray<string>(d.group_by), dedup_partition: asArray<string>(d.dedup_partition) }
      } catch (err) {
        fail("grain", err)
        return { group_by: [], dedup_partition: [] }
      }
    },

    async dbtConfigLint(
      rawSql: string,
      oldRawSql?: string,
    ): Promise<Array<{ code: string; rule: string; severity?: string; message: string; suggestion?: string }>> {
      const out: any[] = []
      try {
        const res = await callCore("altimate_core.dbt_config_lint", { sql: rawSql })
        out.push(...asArray((res.data as any)?.findings))
      } catch (err) {
        fail("dbtConfigLint", err)
      }
      if (oldRawSql) {
        try {
          const res = await callCore("altimate_core.dbt_config_diff", { base_sql: oldRawSql, head_sql: rawSql })
          out.push(...asArray((res.data as any)?.findings))
        } catch (err) {
          fail("dbtConfigDiff", err)
        }
      }
      return out
    },

    async structuralDiff(
      baseSql: string,
      headSql: string,
    ): Promise<Array<{ code: string; rule: string; severity?: string; message: string; suggestion?: string }>> {
      try {
        const res = await callCore("altimate_core.structural_diff", { base_sql: baseSql, head_sql: headSql })
        return asArray((res.data as any)?.findings)
      } catch (err) {
        fail("structuralDiff", err)
        return []
      }
    },

    async sourceFilters(sql: string): Promise<Record<string, string[]>> {
      try {
        const res = await callCore("altimate_core.source_filters", { sql })
        const d = (res.data ?? {}) as Record<string, any>
        return (d.filters ?? {}) as Record<string, string[]>
      } catch (err) {
        fail("sourceFilters", err, [sql])
        return {}
      }
    },

    async declaredPrimaryKey(model: string): Promise<string[] | undefined> {
      const schema = (await resolveSchema()) as { tables?: Record<string, any> } | undefined
      const t = schema?.tables?.[model] ?? schema?.tables?.[model.toLowerCase()]
      const pk = t?.primary_key
      return Array.isArray(pk) && pk.length ? pk.map((c: string) => String(c)) : undefined
    },

    async graphParents(paths: string[]) {
      const raw = loadRawManifest(opts.manifestPath)
      if (!raw) return []
      const project = raw.metadata?.project_name
      const nodes = Object.values<any>(raw.nodes ?? {})
      // A changed path may carry a prefix the manifest's project-relative paths don't.
      const owner = (ofp: string) => paths.find((p) => p === ofp || p.endsWith("/" + ofp))
      const parents = new Map<string, { path: string; kind: string; name: string; forPaths: string[]; columns?: string[] }>()
      const add = (key: string, entry: { path: string; kind: string; name: string; columns?: string[] }, forPath: string) => {
        const hit = parents.get(key) ?? { ...entry, forPaths: [] }
        if (!hit.forPaths.includes(forPath)) hit.forPaths.push(forPath)
        parents.set(key, hit)
      }
      // Paths are only resolvable for the root project's files; installed packages live elsewhere.
      const local = (n: any) => !project || !n?.package_name || n.package_name === project
      for (const node of nodes) {
        const ofp: string | undefined = node?.original_file_path
        if (!ofp || !local(node)) continue
        const changed = owner(ofp)
        if (!changed) continue
        const base = changed.slice(0, changed.length - ofp.length)
        for (const uid of asArray<string>(node.depends_on?.nodes)) {
          const parent = raw.nodes?.[uid]
          if (parent?.original_file_path && ["model", "seed", "snapshot"].includes(parent.resource_type)) {
            if (!local(parent)) continue
            add(uid, { path: base + parent.original_file_path, kind: parent.resource_type, name: parent.name }, changed)
            continue
          }
          const source = raw.sources?.[uid]
          if (source && local(source)) {
            const columns = Object.keys(source.columns ?? {})
            add(uid, { path: base + source.original_file_path, kind: "source", name: `${source.source_name}.${source.name}`, columns }, changed)
          }
        }
        for (const uid of asArray<string>(node.depends_on?.macros)) {
          const macro = raw.macros?.[uid]
          if (macro?.original_file_path && project && macro.package_name === project)
            add(uid, { path: base + macro.original_file_path, kind: "macro", name: macro.name }, changed)
        }
      }
      return [...parents.values()].filter((p) => !paths.includes(p.path))
    },

    async downstreamModels(model: string): Promise<Array<{ name: string; path: string }>> {
      const m = await loadManifest()
      const node = m.byName.get(model)
      if (!node) return []
      const out: Array<{ name: string; path: string }> = []
      for (const childId of m.children.get(node.unique_id) ?? []) {
        const child = m.models.get(childId)
        if (child?.path && childId.startsWith("model.")) out.push({ name: child.name, path: child.path })
      }
      return out
    },

    async columnReach(model: string, column: string, dialect?: string) {
      try {
        // The model name comes from a verifier tool argument: an unknown name is an
        // answer ("not in the manifest"), not an engine failure.
        const raw = loadRawManifest(opts.manifestPath)
        if (!raw || !findModel(raw.nodes ?? {}, model)) return undefined
        return columnReach(opts.manifestPath, model, column, dialect)
      } catch (err) {
        fail("columnReach", err)
        return undefined
      }
    },

    async modelConsumers(model: string, file?: string) {
      try {
        const raw = loadRawManifest(opts.manifestPath)
        if (!raw) return undefined
        const nodes = Object.entries<any>(raw.nodes ?? {}).filter(([id]) => id.startsWith("model."))
        // By file first, across every package: a versioned model
        // (`fct_orders_v2.sql`) is named `fct_orders` with `version: 2`, and a
        // file under a local package is that package's model, whatever the
        // root project names. Manifest paths are project-relative, the changed
        // file repository-relative: an exact path wins over a suffix, and the
        // root project's model breaks a tie between exact paths. Then by name,
        // root project first.
        // The root project by `project_name`, else by `project_id` (the MD5 of that name).
        const isRoot = (n: any) => typeof n?.package_name === "string" && isRootPackage(n.package_name, raw.metadata)
        const pathOf = (n: any) => (typeof n?.original_file_path === "string" ? n.original_file_path.replace(/\\/g, "/") : "")
        const narrow = (pool: Array<[string, any]>) => {
          if (pool.length < 2) return pool
          const root = pool.filter(([, n]) => isRoot(n))
          return root.length ? root : pool
        }
        let candidates: Array<[string, any]> = []
        if (file) {
          const exact = nodes.filter(([, n]) => pathOf(n) === file)
          const suffix = nodes.filter(([, n]) => !!pathOf(n) && file.endsWith(`/${pathOf(n)}`))
          // A suffix match: `packages/pkg/models/x.sql` suffix-matches the root's `models/x.sql`
          // and the package's alike. A file under a directory named after one candidate's
          // package is that package's (a local package); otherwise the root project's.
          const dirOf = (n: any) => file.slice(0, file.length - pathOf(n).length - 1).split("/").pop()
          const inOwnDir = suffix.filter(([, n]) => typeof n?.package_name === "string" && dirOf(n) === n.package_name)
          candidates = exact.length ? narrow(exact) : inOwnDir.length ? inOwnDir : narrow(suffix)
        }
        for (const test of [(n: any) => n?.name === model, (n: any) => n?.version != null && `${n.name}_v${n.version}` === model]) {
          if (candidates.length) break
          candidates = narrow(nodes.filter(([, n]) => test(n)))
        }
        if (!candidates.length) return undefined
        // Several nodes fit equally: which one the file is cannot be told.
        if (candidates.length > 1) return { exposures: [], contractEnforced: false, contractColumns: [], ambiguous: true }
        const hit = candidates[0]
        const [uid, node] = hit
        const exposures = Object.values<any>(raw.exposures ?? {})
          .filter((e) => Array.isArray(e?.depends_on?.nodes) && e.depends_on.nodes.includes(uid))
          .map((e) => ({ name: String(e.name ?? ""), type: e.type ? String(e.type) : undefined }))
        const contractEnforced = node.config?.contract?.enforced === true || node.contract?.enforced === true
        const contractColumns = contractEnforced
          ? Object.values<any>(node.columns ?? {}).map((c) => String(c?.name ?? "").toLowerCase()).filter(Boolean)
          : []
        const version = node.version != null ? String(node.version) : undefined
        return { exposures, contractEnforced, contractColumns, name: String(node.name ?? model), ...(version ? { version } : {}) }
      } catch (err) {
        fail("modelConsumers", err)
        return undefined
      }
    },

    async declaredUniqueKeys(model: string, select?: { comparable?: boolean }): Promise<string[][]> {
      try {
        const raw = loadRawManifest(opts.manifestPath)
        if (!raw) return []
        const nodes = Object.entries<any>(raw.nodes ?? {})
        const uid = nodes.find(([id, n]) => id.startsWith("model.") && n?.name === model)?.[0]
        if (!uid) return []
        const keys: string[][] = []
        for (const [, n] of nodes) {
          if (n?.resource_type !== "test" || n.attached_node !== uid) continue
          const name = String(n.test_metadata?.name ?? "")
          const kw = n.test_metadata?.kwargs ?? {}
          // A model-level `unique` keeps its column (or expression) only in the kwargs;
          // dbt 1.10 nests test arguments under `arguments`.
          const column = n.column_name || kw.column_name || kw.arguments?.column_name
          // A model-level `unique` with a `where:` filter asserts uniqueness only among the
          // filtered rows (an SCD2 `is_current`), so it is no key. With `comparable`, a
          // model-level `unique` on an expression also stays out of the key lanes.
          const modelLevel = !n.column_name
          const filtered = modelLevel && Boolean(n.config?.where)
          const expression = modelLevel && column && plainColumnName(String(column)) === undefined
          if (name === "unique" && column && !filtered && !(select?.comparable && expression)) keys.push([String(column)])
          const combo = kw.combination_of_columns ?? kw.arguments?.combination_of_columns
          if (name === "unique_combination_of_columns" && Array.isArray(combo)) keys.push(combo.map(String))
        }
        return keys
      } catch (err) {
        fail("declaredUniqueKeys", err)
        return []
      }
    },

    async modelConfig(name: string) {
      try {
        const raw = loadRawManifest(opts.manifestPath)
        const hit = Object.entries<any>(raw?.nodes ?? {}).find(
          ([id, n]) => (id.startsWith("model.") || id.startsWith("snapshot.")) && n?.name === name,
        )
        return hit?.[1]?.config as Record<string, unknown> | undefined
      } catch (err) {
        fail("modelConfig", err)
        return undefined
      }
    },

    async modelFiles(name: string): Promise<string[] | undefined> {
      try {
        const raw = loadRawManifest(opts.manifestPath)
        if (!raw) return undefined
        const out = new Set<string>()
        for (const [id, n] of Object.entries<any>(raw.nodes ?? {})) {
          if (!/^(model|snapshot|seed)\./.test(id) || typeof n?.original_file_path !== "string") continue
          const versioned = n.version != null && `${n.name}_v${n.version}` === name
          if (n.name === name || versioned) out.add(n.original_file_path.replace(/\\/g, "/"))
        }
        // A source, by `source_name.table`: the yml that declares it.
        for (const src of Object.values<any>(raw.sources ?? {}))
          if (`${src?.source_name}.${src?.name}` === name && typeof src?.original_file_path === "string")
            out.add(src.original_file_path.replace(/\\/g, "/"))
        return [...out]
      } catch (err) {
        fail("modelFiles", err)
        return undefined
      }
    },

    async patchedModels(path: string): Promise<string[]> {
      try {
        const idx = cardIndex(loadRawManifest(opts.manifestPath))
        if (!idx) return []
        return byPath(idx.patched, path).map(([, n]) => String(n.name))
      } catch (err) {
        fail("patchedModels", err)
        return []
      }
    },

    async modelCard(name: string, cardOpts?: { path?: string }): Promise<ModelCard | undefined> {
      try {
        const idx = cardIndex(loadRawManifest(opts.manifestPath))
        if (!idx) return undefined
        const own = (e: IndexedNode) => !idx.project || e[1]?.package_name === idx.project
        const named = idx.byName.get(name) ?? []
        const isModel = (e: IndexedNode) => e[0].startsWith("model.")
        const path = cardOpts?.path
        // The changed file itself, then same-named nodes in this project, then any package.
        const hit =
          (path ? byPath(idx.byFile, path).find(own) : undefined) ??
          named.find((e) => isModel(e) && own(e)) ??
          named.find((e) => !isModel(e) && own(e)) ??
          named.find(isModel) ??
          named[0]
        if (!hit) return undefined
        const [uid, node] = hit
        const config = node.config ?? {}
        const nameOf = (id: string): string | undefined => {
          const n = idx.raw.nodes?.[id]
          if (n?.name) return String(n.name)
          const src = idx.raw.sources?.[id]
          return src ? `${src.source_name}.${src.name}` : undefined
        }
        const parentIds = asArray<string>(node.depends_on?.nodes)
        const testsByColumn = idx.tests.get(uid) ?? new Map<string, string[]>()
        const columns = Object.values<any>(node.columns ?? {})
          .filter((c) => c?.name)
          .slice(0, 25)
          .map((c) => ({
            name: String(c.name),
            ...(c.data_type ? { dataType: String(c.data_type) } : {}),
            tests: testsByColumn.get(String(c.name).toLowerCase()) ?? [],
          }))
        const ownDir = dirOf(node.original_file_path)
        const parentSet = new Set(parentIds)
        const siblings = (ownDir === undefined ? [] : (idx.modelsByDir.get(ownDir) ?? []))
          .filter(([id, n]) => id !== uid && asArray<string>(n?.depends_on?.nodes).some((p) => parentSet.has(p)))
          .slice(0, 8)
          .map(([, n]) => String(n.name))
        return {
          name: String(node.name ?? name),
          ...(typeof node.original_file_path === "string" ? { path: node.original_file_path } : {}),
          resourceType: String(node.resource_type ?? uid.split(".")[0]),
          materialized: cardConfigText(config.materialized),
          uniqueKey: cardConfigText(config.unique_key),
          incrementalStrategy: cardConfigText(config.incremental_strategy),
          partitionBy: cardConfigText(config.partition_by),
          clusterBy: cardConfigText(config.cluster_by),
          contractEnforced: config.contract?.enforced === true || node.contract?.enforced === true,
          parents: parentIds.map(nameOf).filter((n): n is string => !!n),
          children: idx.children.get(uid) ?? [],
          exposures: idx.exposures.get(uid) ?? [],
          columns,
          siblings,
        }
      } catch (err) {
        fail("modelCard", err)
        return undefined
      }
    },

    async macroCard(name: string, cardOpts?: { path?: string; changedModels?: string[] }): Promise<MacroCard | undefined> {
      try {
        const idx = cardIndex(loadRawManifest(opts.manifestPath))
        if (!idx) return undefined
        const own = (e: IndexedNode) => !idx.project || e[1]?.package_name === idx.project
        const path = cardOpts?.path
        // Macros defined in the changed file within this project (the one named
        // like the file first), then by name in this project, then any package.
        const inFile = path ? byPath(idx.macrosByFile, path).filter(own) : []
        const byName = idx.macrosByName.get(name) ?? []
        const hit = inFile.find(([, m]) => m.name === name) ?? inFile[0] ?? byName.find(own) ?? byName[0]
        if (!hit) return undefined
        const [uid, macro] = hit
        const changed = new Set(cardOpts?.changedModels ?? [])
        const callers = [...(idx.macroCallers.get(uid) ?? [])]
          .sort((a, b) => Number(changed.has(b)) - Number(changed.has(a)))
          .slice(0, 10)
        const macroName = String(macro.name)
        const variants = (idx.macrosByBase.get(`${macro.package_name}\0${macroBase(macroName)}`) ?? [])
          .filter(([id]) => id !== uid)
          .map(([, m]) => ({
            name: String(m.name),
            ...(typeof m.original_file_path === "string" && m.original_file_path ? { path: m.original_file_path.replace(/\\/g, "/") } : {}),
          }))
        return { name: macroName, callers, variants }
      } catch (err) {
        fail("macroCard", err)
        return undefined
      }
    },

    async isComplex(sql: string, dialect?: string): Promise<boolean> {
      // Only a tiering hint: a failure reads as "not complex" and is recorded
      // nowhere, since no check was skipped and the run must not lose approval.
      try {
        const res = await callCore("altimate_core.metadata", { sql, dialect })
        const d = (res.data ?? {}) as Record<string, any>
        return !!(d.has_window_functions || d.has_subqueries || (typeof d.node_count === "number" && d.node_count >= 12))
      } catch (err) {
        log.debug("complexity probe failed; tiering treats the model as not complex", { error: logDetail(err) })
        return false
      }
    },

    async classifyPii(columns: string[]) {
      if (!columns.length) return []
      try {
        // classify_pii classifies a SCHEMA's columns by name/type — feed it the
        // model's output columns as a one-table schema.
        const res = await callCore("altimate_core.classify_pii", {
          schema_context: {
            tables: { model: { columns: columns.map((name) => ({ name, type: "string" })) } },
            version: "1",
          },
        })
        const data = (res.data ?? {}) as Record<string, any>
        return asArray<any>(data.columns)
          .filter((c) => c?.classification && c.classification !== "None")
          .map((c) => ({
            column: String(c.column ?? ""),
            // classification can be { Custom: string } — String() would emit "[object Object]"
            classification: EngineCoerce.classificationToString(c.classification),
            confidence: typeof c.confidence === "number" ? c.confidence : 0,
            masking: c.suggested_masking ?? undefined,
          }))
      } catch (err) {
        fail("classifyPii", err)
        return []
      }
    },

    async dataDiff(baseSql: string, headSql: string, keyColumns: string[], warehouse?: string) {
      if (!keyColumns.length) return null
      try {
        // Both sides run against the SAME warehouse connection (base-compiled vs
        // head-compiled SQL). `warehouse` selects a named connection; when empty,
        // `data.diff` falls back to the default/first registered warehouse.
        const res = await Dispatcher.call("data.diff", {
          source: baseSql,
          target: headSql,
          key_columns: keyColumns,
          source_warehouse: warehouse || undefined,
          target_warehouse: warehouse || undefined,
        })
        const r = res as any
        if (r?.success === false) {
          // No warehouse/driver configured: skip. Any other failure is an engine error.
          const message = String(r.error ?? "")
          if (!dataDiffSkipped(message, warehouse))
            fail("dataDiff", new Error(message), undefined, { errorClass: dataDiffClass(message) })
          return null
        }
        if (!r) return null
        const o = (r.outcome ?? {}) as Record<string, any>
        return {
          rowsOnlyInBase: o.rows_only_in_source ?? o.removed ?? o.exclusive_source,
          rowsOnlyInHead: o.rows_only_in_target ?? o.added ?? o.exclusive_target,
          rowsChanged: o.rows_changed ?? o.different ?? o.changed,
          summary: o.summary ?? r.summary,
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        if (!dataDiffSkipped(message, warehouse)) fail("dataDiff", err, undefined, { errorClass: dataDiffClass(message) })
        return null
      }
    },

    async columnLineage(sql: string, dialect?: string): Promise<Array<{ source: string; target: string }>> {
      const lineage = async (schema_context: Record<string, any> | undefined) => {
        const res = await callCore("altimate_core.column_lineage", { sql, schema_path: "", schema_context, dialect })
        const data = (res.data ?? {}) as Record<string, any>
        // Core reports a lineage parse failure in `errors` with success:true: an
        // empty lineage then means "could not parse", not "no columns".
        const parseError = asArray(data.errors).map(String).find(isParseFailure)
        if (!asArray(data.column_lineage).length && parseError) throw new CoreParseError(parseError)
        return asArray<any>(data.column_lineage).map((e) => ({
          source: String(e.source ?? ""),
          target: String(e.target ?? ""),
        }))
      }
      try {
        const schema = await resolveSchema()
        const edges = await lineage(schema)
        // A partial schema (the manifest only types documented models) makes
        // the engine drop columns read from tables it doesn't know, returning
        // nothing. Output column names need only the SQL: retry without it.
        return edges.length || !schema ? edges : await lineage(undefined)
      } catch (err) {
        // The SQL lets a lane tell its own input's parse failure from another's.
        fail("columnLineage", err, [sql])
        return []
      }
    },

    async lexicalScan(addedLines: string[]) {
      if (!addedLines.length) return []
      try {
        const res = await callCore("altimate_core.review_lexical_scan", { added_lines: addedLines })
        const data = (res.data ?? {}) as Record<string, any>
        return asArray<any>(data.findings).map((f) => ({
          rule: String(f.rule ?? "lexical"),
          severity: f.severity,
          message: String(f.message ?? ""),
          line: f.line,
        }))
      } catch (err) {
        fail("lexicalScan", err)
        return []
      }
    },

    async equivalence(oldSql: string, newSql: string, dialect?: string): Promise<EquivalenceResult> {
      try {
        const schema = await resolveSchema()
        const res = await callCore("altimate_core.equivalence", {
          sql1: oldSql,
          sql2: newSql,
          dialect,
          schema_context: schema,
        })
        const data = (res.data ?? {}) as Record<string, any>
        const validationErrors = asArray(data.validation_errors)
        // Undecidable when: call failed, no schema to resolve columns, the engine
        // returned validation errors, or the engine itself flagged the comparison
        // as not decidable (altimate-core@0.5.1 `decidable` field — authoritative,
        // catches semantic abstentions that carry no validation error). Never
        // guess equivalent=true.
        const decided =
          res.success === true &&
          typeof data.equivalent === "boolean" &&
          !res.error &&
          !data.error &&
          validationErrors.length === 0 &&
          data.decidable !== false &&
          !!schema
        if (!decided) return { decided: false }
        // The engine flags column-reorder etc. as `minor` but still sets
        // equivalent:true for a row-changing filter (noting a `semantic` diff).
        // Treat ANY semantic/major/breaking difference as NOT equivalent — a
        // dropped/added row predicate must never be cleared as "safe".
        const diffs = asArray<any>(data.differences)
        const hasMaterialDiff = diffs.some((d) =>
          /^(semantic|major|breaking|critical)$/i.test(String(d?.severity ?? "")),
        )
        const equivalent = data.equivalent === true && !hasMaterialDiff
        return {
          decided: true,
          equivalent,
          differences: diffs.map((d) => d?.description ?? String(d)),
          confidence: EngineCoerce.bandConfidence(data.confidence),
        }
      } catch (err) {
        fail("equivalence", err, [oldSql, newSql])
        return { decided: false }
      }
    },

    async detectPii(sql: string, dialect?: string): Promise<{ columns: string[]; abstained?: boolean; faulted?: boolean }> {
      // Text-based PII comes from altimate_core.check (schema.detect_pii is
      // warehouse-based and unavailable in CI). Reuses the memoized check.
      // When core could not analyse the SQL (check did not run, or its PII
      // parser reported a parse error) the empty list means "unknown", not
      // "no PII": say so.
      // The dialect matters: `v:customer.email::string` parses only as Snowflake.
      const result = await runCheck(sql, dialect)
      return {
        columns: result.piiColumns ?? [],
        abstained: !result.ran || result.piiAbstained === true,
        ...(result.faulted ? { faulted: true } : {}),
      }
    },

    failures() {
      return [...failures].map(([method, f]) => ({ method, reason: f.reason, count: f.count, category: "engine_error" as const }))
    },

    advisory<T>(fn: () => Promise<T>): Promise<T> {
      return advisoryScope.run(true, fn)
    },

    advisoryFailures() {
      return new Map(advisoryFailures)
    },

    abstentions() {
      return [...abstentions]
    },
  }
}
