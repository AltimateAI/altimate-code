import { Dispatcher } from "../native"
import { EngineCoerce } from "../native/engine-coerce"
import { parseManifest } from "../native/dbt/manifest"
import { findModel, loadRawManifest } from "../native/dbt/helpers"
import { columnReach } from "../native/dbt/column-reach"
import { isExistenceError } from "../native/existence-error"
import type { CheckResult, EquivalenceResult, GradeResult, ImpactResult, ReviewRunner } from "./orchestrate"
import { buildReviewSchemaContext, type SchemaContext } from "./schema-context"
import { logDetail, reportFailure, type FailureFacts } from "./failure"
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
  ok: boolean
}

const NOT_FOUND_MESSAGE = /^(table|column) .+ not found/i

function asArray<T = any>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : []
}

/**
 * Copy `primary_key` from `source` (manifest, which has dbt contract PKs) onto
 * matching tables in `target` (catalog, which has complete columns but no PK).
 * Non-destructive: only fills a PK where `target` lacks one. Enables fan-out
 * detection (L037) on the catalog-preferred path.
 */
function mergePrimaryKeys(
  target: Record<string, any> | undefined,
  source: Record<string, any> | undefined,
): Record<string, any> | undefined {
  if (!target?.tables || !source?.tables) return target
  const out = { ...target, tables: { ...target.tables } }
  for (const [key, t] of Object.entries<any>(out.tables)) {
    if (t?.primary_key?.length) continue
    const pk = source.tables[key]?.primary_key
    if (Array.isArray(pk) && pk.length) out.tables[key] = { ...t, primary_key: pk }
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

/** Core's own SQL parser errors (altimate-core 0.9): `sql parser error: Expected: …`,
 *  `Parse error at line 1, column 11: …`, `Syntax error: …` / `Syntax error at line …`,
 *  `Failed to parse query …` / `Failed to parse MERGE statement`, `Unsupported statement …`,
 *  `Tokenization error at line …` (an unterminated string or escape the dialect lacks).
 *  Generic phrases (`expected 2 arguments, got 1`, `JSON Parse error: Unexpected token`)
 *  are engine faults, not abstentions. */
const PARSE_FAILURE_RE =
  /\bsql parser error\b|\b(parse|syntax) error at line \d|\bsyntax error:|\bparser error:|\bfailed to parse (query\b|ddl\b|template sql\b|[a-z][a-z _/]* statement\b)|\bunsupported statement\b|\btokenization error\b/i

export function isParseFailure(message: string): boolean {
  return PARSE_FAILURE_RE.test(message)
}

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
  function fail(method: string, err: unknown, sql?: string[], facts: FailureFacts = {}) {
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
          return { models, byName, children, testDeps, schemaContext, ok: models.size > 0 }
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
    if (!opts.schemaContext) return (await loadManifest()).schemaContext
    // The catalog schema has complete warehouse columns but no PRIMARY KEY concept;
    // enrich it with PKs from the manifest (dbt contract constraints) so fan-out
    // detection (L037) can fire. Memoized so the merge happens at most once.
    if (!mergedSchemaDone) {
      mergedSchema = mergePrimaryKeys(opts.schemaContext, (await loadManifest()).schemaContext)
      mergedSchemaDone = true
    }
    return mergedSchema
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
      const rawIssues = asArray(data.lint?.findings)
        .concat(
          // Only surface validation errors when a REAL schema was supplied —
          // in lint-only mode the throwaway `_altimate_lint_` schema makes
          // every real table "unknown" and would flood the review.
          // A manifest-derived schema lists only the models and columns documented
          // in yml, so "table/column not found" there means "undocumented", not
          // "missing": drop both unless the schema came from a complete catalog.json.
          hasTables
            ? asArray(data.validation?.errors)
                .filter((e: any) => opts.schemaContext || !(isExistenceError(e) || NOT_FOUND_MESSAGE.test(String(e?.message ?? ""))))
                .map((e: any) => ({ ...e, rule: "validate", severity: "error" }))
            : [],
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
      if (piiError && !isParseFailure(String(piiError))) fail("check", new Error(String(piiError)))
      // ran=true: the core parsed and analyzed the SQL (even if zero issues).
      // This lets the orchestrator defer structural checks to the AST lint.
      out = {
        issues,
        piiColumns: [...new Set(piiColumns)],
        ran: true,
        piiAbstained,
      }
    } catch (err) {
      fail("check", err)
      out = { issues: [], piiColumns: [], ran: false }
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
        // root project's model breaks a tie. Then by name, root project first.
        const project = typeof raw.metadata?.project_name === "string" ? raw.metadata.project_name : undefined
        const isRoot = (n: any) => !!project && n?.package_name === project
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
          candidates = narrow(exact.length ? exact : suffix)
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

    async declaredUniqueKeys(model: string): Promise<string[][]> {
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
          if (name === "unique" && n.column_name) keys.push([String(n.column_name)])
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

    async detectPii(sql: string, dialect?: string): Promise<{ columns: string[]; abstained?: boolean }> {
      // Text-based PII comes from altimate_core.check (schema.detect_pii is
      // warehouse-based and unavailable in CI). Reuses the memoized check.
      // When core could not analyse the SQL (check did not run, or its PII
      // parser reported a parse error) the empty list means "unknown", not
      // "no PII": say so.
      // The dialect matters: `v:customer.email::string` parses only as Snowflake.
      const result = await runCheck(sql, dialect)
      return { columns: result.piiColumns ?? [], abstained: !result.ran || result.piiAbstained === true }
    },

    failures() {
      return [...failures].map(([method, f]) => ({ method, reason: f.reason, count: f.count, category: "engine_error" as const }))
    },

    abstentions() {
      return [...abstentions]
    },
  }
}
