import z from "zod"
import crypto from "crypto"
import fs from "fs"
import path from "path"
import { Tool } from "../../tool/tool"
import {
  sqlLineage,
  type SqlLineageModelNode,
  type SqlLineageNodeDetails,
  type SqlLineageRequest,
  type SqlLineageResponse,
} from "../api/sql-lineage"
import { dbtAdapterFor, fusionMissingReason } from "./dbt-adapter-access"

const FINAL_SELECT = "__final_select__"

export type SqlGraphNode = {
  /** Unique in the graph; the edges name nodes by it. */
  id: string
  /** What the node is called on screen; two nodes can share one (a relation used twice). */
  name: string
  /** The backend's node type ("cte", "table", ...); a relation that maps to a dbt node carries its resource type ("model", "source", ...). */
  type: string
  nodeId?: string
  sql: string
  columns: { name: string; datatype?: string; expression?: string }[]
}

export type SqlGraph = { nodes: SqlGraphNode[]; edges: [string, string][] }

type ManifestNode = {
  unique_id: string
  name: string
  alias: string
  resource_type: string
  path?: string
  database: string
  schema: string
  columns: SqlLineageModelNode["columns"]
}
type ManifestSource = {
  name: string
  database: string
  schema: string
  tables: { name: string; identifier: string; path?: string; columns: SqlLineageModelNode["columns"] }[]
}

/** The slice of dbt-integration's adapter this tool uses. */
export type SqlGraphAdapter = {
  parseManifest(): Promise<
    | {
        nodeMetaMap: {
          lookupByUniqueId(id: string): ManifestNode | undefined
          lookupByBaseName(name: string): ManifestNode | undefined
        }
        sourceMetaMap: { get(name: string): ManifestSource | undefined }
      }
    | undefined
  >
  unsafeCompileQuery(query: string, originalModelName?: string): Promise<string | undefined>
  getNonEphemeralParents(keys: string[]): string[]
  getBulkSchemaFromDB(
    nodes: { unique_id: string; name: string; resource_type: string; table?: string }[],
    signal: AbortSignal,
  ): Promise<Record<string, { column: string; dtype: string }[]>>
  getAdapterType(): string
}

export type SqlGraphDeps = {
  fetchLineage: (req: SqlLineageRequest, signal?: AbortSignal) => Promise<SqlLineageResponse>
  readFile: (file: string) => string
  /** The dbt project's root, to resolve a model's project-relative path. */
  projectRoot: string | undefined
  /** Names the caller's session in the backend's session id, with the SQL's hash. */
  sessionId: string
}

/** Adapters whose unquoted identifiers fold to lower case; the rest fold to upper case. */
const LOWER_FOLDING = new Set(["trino", "athena", "postgres", "redshift", "duckdb", "risingwave"])

/** A name the warehouse would only keep as written if it were quoted: it is not in the adapter's own folding case. */
function isQuotedIdentifier(name: string, adapter: string): boolean {
  return LOWER_FOLDING.has(adapter) ? !/^([_a-z]+[_a-z0-9$]*)$/.test(name) : !/^([_A-Z]+[_A-Z0-9$]*)$/.test(name)
}

/** A column name as dbt Power User keys it: lower case unless the adapter would only keep it as written when quoted. */
function columnKey(name: string, adapter: string): string {
  return isQuotedIdentifier(name, adapter) ? name : name.toLowerCase()
}

/** The parent's manifest columns plus any the warehouse reports that the manifest lacks. */
export function mergeColumns(
  manifestColumns: SqlLineageModelNode["columns"],
  fromDb: { column: string; dtype: string }[] | undefined,
  adapter: string,
): SqlLineageModelNode["columns"] {
  // A Map: a column named `constructor` or `__proto__` is a column, not an inherited property.
  const merged = new Map<string, SqlLineageModelNode["columns"][string]>()
  // A manifest name is documentation spelling: it is case-sensitive only when the column is declared `quote: true`.
  const documented = new Set<string>()
  for (const [k, v] of Object.entries(manifestColumns ?? {})) {
    const quoted = (v as { quote?: boolean }).quote === true
    if (!quoted) documented.add(k.toLowerCase())
    merged.set(quoted ? columnKey(k, adapter) : k.toLowerCase(), { ...v })
  }
  for (const c of fromDb ?? []) {
    let key = columnKey(c.column, adapter)
    // The warehouse's own spelling of a column the manifest documents (DuckDB keeps `ID` for a column documented as `id`) is that column.
    if (!merged.has(key) && documented.has(c.column.toLowerCase())) key = c.column.toLowerCase()
    const existing = merged.get(key)
    if (existing) {
      existing.data_type = (existing.data_type || c.dtype)?.toLowerCase()
      continue
    }
    merged.set(key, { name: key, data_type: c.dtype?.toLowerCase(), description: "", meta: {} })
  }
  return Object.fromEntries(merged)
}

/** Longest name a join, filter, group or sort node is given; its full expression stays in `sql`. */
export const CLAUSE_NAME_CHARS = 80

/** An identifier as written, without its quotes. */
function unquote(part: string): string {
  const q = part[0]
  if ((q === '"' || q === "`") && part.endsWith(q) && part.length > 1) return part.slice(1, -1).replaceAll(q + q, q)
  if (q === "[" && part.endsWith("]")) return part.slice(1, -1)
  return part
}

const IDENT = String.raw`(?:"(?:[^"]|"")+"|\`(?:[^\`]|\`\`)+\`|\[[^\]]+\]|[A-Za-z_][\w$]*)`
// A join's own relation, right after its JOIN keyword: `JOIN "db"."schema"."table" AS alias`.
const JOINED_RELATION = new RegExp(String.raw`^((?:[A-Za-z]+\s+)*JOIN\s+)(${IDENT}(?:\s*\.\s*${IDENT})*)(?:\s+AS)?\s+(?!ON\b|USING\b)(${IDENT})(?=\s|$)`, "i")

/** SQL on one line: runs of whitespace become one space, except inside quoted strings and identifiers (`[…]` included), where only a line break does. */
function oneLine(sql: string): string {
  let out = ""
  for (let i = 0; i < sql.length; ) {
    const ch = sql[i]
    if (ch === "'" || ch === '"' || ch === "`" || ch === "[") {
      // To the closing quote (`]` for a bracketed name); a doubled one is an escaped one.
      const close = ch === "[" ? "]" : ch
      let j = i + 1
      while (j < sql.length && !(sql[j] === close && sql[j + 1] !== close)) j += sql[j] === close ? 2 : 1
      // Its spacing is kept, but not a line break: the name stays on one line.
      out += sql.slice(i, j + 1).replace(/\r?\n/g, " ")
      i = j + 1
    } else if (/\s/.test(ch)) {
      while (i < sql.length && /\s/.test(sql[i])) i++
      out += " "
    } else {
      out += ch
      i++
    }
  }
  return out.trim()
}

/**
 * A name for a node the backend leaves unnamed (a join, filter, group or sort): its clause on one line, a relation
 * written as its own name (`LEFT JOIN payments ON …`, `WHERE status <> 'returned'`), cut at CLAUSE_NAME_CHARS.
 * Undefined when the node has no clause to show.
 */
export function clauseName(details: Pick<SqlLineageNodeDetails, "type" | "expression" | "sql">): string | undefined {
  let text = oneLine(details.expression ?? details.sql ?? "")
  if (!text) return undefined
  // A joined relation keeps its last name part; its alias goes when it only repeats that name. Nothing else in
  // the clause is rewritten: an `AS` in a condition (a CAST) is not a relation.
  text = text.replace(JOINED_RELATION, (_all, join: string, relation: string, alias: string) => {
    // A name that needs its quotes (a space, a keyword-like spelling) keeps them; a plain one is shown bare.
    const shown = (part: string) => (/^[A-Za-z_][\w$]*$/.test(unquote(part)) ? unquote(part) : part)
    const last = relation.match(new RegExp(IDENT, "g"))!.at(-1)!
    // Exactly the same spelling: a quoted alias that differs in case can name another relation.
    return `${join}${unquote(last) === unquote(alias) ? shown(last) : `${shown(last)} AS ${shown(alias)}`}`
  })
  // The backend writes an inner join as a bare JOIN; its type says which join it is.
  const kind = /^([A-Z]+)_JOIN$/i.exec(details.type ?? "")?.[1]
  if (kind && /^JOIN\b/i.test(text)) text = `${kind.toUpperCase()} ${text}`
  return text.length > CLAUSE_NAME_CHARS ? `${text.slice(0, CLAUSE_NAME_CHARS - 1).trimEnd()}…` : text
}

/**
 * The backend names the model's own select `__final_select__`: name it after the model (or `<model> (final select)` when the SQL has a node of that name), tie each
 * relation node to the dbt node it stands for, and drop the layout positions the list doesn't use.
 */
export function remapSqlLineage(
  response: SqlLineageResponse,
  model: { name: string; uniqueId: string; resourceType: string },
  parents: {
    uniqueId: string
    alias?: string
    sourceTable?: string
    schema?: string
    database?: string
    resourceType: string
  }[],
): SqlGraph {
  // Null-prototype maps: a model or relation named `__proto__` is an ordinary key.
  const details: Record<string, SqlLineageNodeDetails> = Object.assign(Object.create(null), response.details)
  const mapping: Record<string, { nodeId: string; type: string }> = Object.create(null)
  // A relation that more than one parent could be is tied to none: an arbitrary dbt node would be shown as the real one.
  const claimed = new Map<string, Set<string>>()
  type Parent = (typeof parents)[number]
  // The backend keys a relation by its location and a per-occurrence suffix, so the match is on its name, in the parent's database and schema when both say one;
  // every occurrence of the relation in the SQL stands for the same dbt node. A quoted `Foo` and `FOO` can be two relations:
  // an occurrence goes to the parent whose name it matches exactly, and other occurrences match ignoring case unless another parent owns them exactly.
  const matches = (q: Parent, fold: (v: string) => string) =>
    Object.entries(details).filter(([k, d]) => {
      const w = q.sourceTable ?? q.alias ?? ""
      if (d.type !== "table" || fold(d.name ?? k) !== fold(w)) return false
      if (d.schema && q.schema && fold(d.schema) !== fold(q.schema)) return false
      if (d.db && q.database && fold(d.db) !== fold(q.database)) return false
      return true
    })
  // A source's relation is its table's identifier; any other node's, its alias.
  const named = parents.filter((q) => q.sourceTable ?? q.alias)
  const exact = new Map<Parent, Set<string>>(named.map((q) => [q, new Set(matches(q, (v) => v).map(([k]) => k))]))
  for (const p of named) {
    const mine = exact.get(p)!
    for (const [k] of matches(p, (v) => v.toLowerCase())) {
      if (!mine.has(k) && named.some((q) => q !== p && exact.get(q)!.has(k))) continue
      claimed.set(k, (claimed.get(k) ?? new Set()).add(p.uniqueId))
      mapping[k] = { nodeId: p.uniqueId, type: p.resourceType }
    }
  }
  for (const [k, owners] of claimed) if (owners.size > 1) delete mapping[k]
  // A CTE the SQL names like the model (`with customers as (…)`) keeps its node: the model's own select is told apart.
  // The replacement key is one no node already uses, so it can't overwrite another CTE.
  let finalKey = model.name
  while (Object.hasOwn(details, finalKey)) finalKey = `${finalKey} (final select)`
  mapping[finalKey] = { nodeId: model.uniqueId, type: model.resourceType }
  const edges = response.tableEdges.map(
    (edge) => edge.map((item) => (item === FINAL_SELECT ? finalKey : item)) as [string, string],
  )
  if (details[FINAL_SELECT]) {
    details[finalKey] = details[FINAL_SELECT]
    delete details[FINAL_SELECT]
  }
  const nodes: SqlGraphNode[] = Object.entries(details).map(([key, d]) => {
    const merged = { ...d, ...mapping[key] }
    return {
      // The key is the node's identity (edges use it); the name is only what is shown. A join, filter, group
      // or sort has no name from the backend, only a generated key (`Where_1405…`): it is named by its clause.
      id: key,
      name: key === finalKey ? finalKey : (merged.name ?? clauseName(merged) ?? key),
      type: merged.type,
      ...(merged.nodeId ? { nodeId: merged.nodeId } : {}),
      sql: merged.sql ?? merged.expression ?? "",
      columns: merged.columns ?? [],
    }
  })
  return { nodes, edges }
}

/** The promise's result, or an abort as soon as the signal fires: the backend call itself is bounded by the API client's own timeout. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    work.catch(() => {})
    return Promise.reject(signal.reason)
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener("abort", onAbort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort))
  })
}

/** A failure of a dbt step, the manifest parse or the model's compile, which a missing dbt Fusion explains; not the model lookup or the backend's answer. */
class DbtStepError extends Error {}

/** `work`'s result, or its failure marked as a dbt step's, its message kept. */
function dbtStep<T>(work: Promise<T>): Promise<T> {
  return work.catch((e: unknown) => {
    throw new DbtStepError(e instanceof Error ? e.message : String(e), { cause: e })
  })
}

/** Compile the model, read its parents' columns, ask the backend, and return the remapped graph. */
export async function buildSqlGraph(
  adapter: SqlGraphAdapter,
  model: string,
  deps: SqlGraphDeps,
  signal: AbortSignal,
): Promise<SqlGraph> {
  signal.throwIfAborted()
  const manifest = await untilAborted(dbtStep(adapter.parseManifest()), signal)
  signal.throwIfAborted()
  if (!manifest) throw new DbtStepError("the dbt manifest is not available")
  const node = manifest.nodeMetaMap.lookupByUniqueId(model) ?? manifest.nodeMetaMap.lookupByBaseName(model)
  if (!node) throw new Error(`no model named ${model} in the manifest`)
  // A seed, snapshot or analysis shares the node map: only a model's .sql file is compiled and sent.
  if (node.resource_type !== "model" || !node.path?.toLowerCase().endsWith(".sql"))
    throw new Error(`${node.name} is not a dbt model with a SQL file`)
  const file = path.isAbsolute(node.path) ? node.path : path.join(deps.projectRoot ?? "", node.path)
  signal.throwIfAborted()
  const compiled = await untilAborted(dbtStep(adapter.unsafeCompileQuery(deps.readFile(file), node.name)), signal)
  signal.throwIfAborted()
  if (!compiled) throw new DbtStepError(`unable to compile ${node.name}`)

  const parentIds = adapter.getNonEphemeralParents([node.unique_id])
  const requests: { unique_id: string; name: string; resource_type: string; table?: string }[] = []
  const infos: SqlLineageModelNode[] = []
  const parents: {
    uniqueId: string
    alias?: string
    sourceTable?: string
    schema?: string
    database?: string
    resourceType: string
  }[] = []
  for (const id of parentIds) {
    const parts = id.split(".")
    if (parts[0] === "source") {
      const source = manifest.sourceMetaMap.get(parts[2])
      const table = source?.tables.find((t) => t.name === parts[3])
      if (!source || !table) continue
      requests.push({ unique_id: id, name: source.name, resource_type: "source", table: table.name })
      infos.push({
        database: source.database,
        schema: source.schema,
        name: table.name,
        alias: table.identifier,
        uniqueId: id,
        columns: table.columns,
        path: table.path,
      })
      parents.push({
        uniqueId: id,
        sourceTable: table.identifier || table.name,
        schema: source.schema,
        database: source.database,
        resourceType: "source",
      })
      continue
    }
    const parent = manifest.nodeMetaMap.lookupByUniqueId(id)
    if (!parent) continue
    requests.push({ unique_id: id, name: parent.name, resource_type: parent.resource_type })
    infos.push({
      database: parent.database,
      schema: parent.schema,
      name: parent.name,
      alias: parent.alias,
      uniqueId: id,
      columns: parent.columns,
      path: parent.path,
    })
    parents.push({
      uniqueId: id,
      alias: parent.alias,
      schema: parent.schema,
      database: parent.database,
      resourceType: parent.resource_type,
    })
  }
  // The warehouse metadata read: once per call, only for the parents.
  const fromDb = requests.length ? await untilAborted(adapter.getBulkSchemaFromDB(requests, signal), signal) : {}
  signal.throwIfAborted()
  const hash = crypto.createHash("md5").update(compiled).digest("hex")
  const dialect = adapter.getAdapterType()
  const response = await untilAborted(
    deps.fetchLineage(
      {
        compiled_sql: compiled,
        model_info: infos.map((n) => ({
          model_node: { ...n, columns: mergeColumns(n.columns, fromDb[n.uniqueId], dialect) },
        })),
        model_dialect: dialect,
        session_id: `${deps.sessionId}-${hash}`,
      },
      signal,
    ),
    signal,
  )
  signal.throwIfAborted()
  const isRecord = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v)
  if (
    !Array.isArray(response?.tableEdges) ||
    !isRecord(response.details) ||
    !response.tableEdges.every((e) => Array.isArray(e) && e.length === 2 && e.every((x) => typeof x === "string")) ||
    !Object.values(response.details).every((d) => {
      if (!isRecord(d) || typeof (d as { type?: unknown }).type !== "string") return false
      const columns = (d as { columns?: unknown }).columns
      return (
        columns === undefined ||
        (Array.isArray(columns) &&
          columns.every((c) => isRecord(c) && typeof (c as { name?: unknown }).name === "string"))
      )
    }) ||
    !response.tableEdges.every((e) => e.every((x) => Object.hasOwn(response.details, x)))
  )
    throw new Error("the backend returned no SQL graph")
  return remapSqlLineage(
    response,
    { name: node.name, uniqueId: node.unique_id, resourceType: node.resource_type },
    parents,
  )
}

/** The graph as a list: a line per node with its type, column count and inputs, then its column names and SQL beneath it. */
export function formatSqlGraph(model: string, graph: SqlGraph): string {
  const inputs = new Map<string, string[]>()
  const nameOf = new Map(graph.nodes.map((n) => [n.id, n.name]))
  for (const [from, to] of graph.edges) inputs.set(to, [...(inputs.get(to) ?? []), nameOf.get(from) ?? from])
  const lines = [`SQL graph for ${model}: ${graph.nodes.length} nodes, ${graph.edges.length} edges`]
  for (const n of graph.nodes) {
    const from = inputs.get(n.id)
    lines.push(
      `- ${n.name} (${n.type}${n.nodeId ? `, ${n.nodeId}` : ""}): ${n.columns.length} columns${from?.length ? `, from ${from.join(", ")}` : ""}`,
    )
    if (n.columns.length) lines.push(`    columns: ${n.columns.map((c) => c.name).join(", ")}`)
    if (n.sql)
      lines.push(`    sql: ${n.sql.length > 400 ? `${n.sql.slice(0, 400)}…` : n.sql}`.replace(/\s*\n\s*/g, " "))
  }
  return lines.join("\n")
}

export const DbtSqlGraphTool = Tool.define("dbt_sql_graph", {
  description:
    "The CTEs, joins and filters of a dbt model as a graph, from the Altimate backend: nodes with their SQL and columns, and the edges between them. Compiles the model with the project's dbt integration, reads its parent relations' columns from the warehouse's metadata, and sends the compiled SQL to the Altimate backend. Needs write permission (starts the dbt integration) and an Altimate key.",
  parameters: z.object({
    model: z.string().describe("Model name or unique_id (e.g. 'orders', 'model.shop.orders')"),
  }),
  async execute(args, ctx) {
    const access = await dbtAdapterFor(ctx)
    if (!access.adapter) {
      return {
        title: "dbt SQL graph: not available",
        metadata: { success: false, model: args.model, reason: access.reason, error: access.reason },
        output: `Not available: ${access.reason}`,
      }
    }
    try {
      const { getDbtProjectRoot } = await import("../native/connections/register")
      const graph = await buildSqlGraph(
        access.adapter as SqlGraphAdapter,
        args.model,
        {
          fetchLineage: sqlLineage,
          readFile: (f) => fs.readFileSync(f, "utf8"),
          projectRoot: await getDbtProjectRoot(),
          sessionId: ctx.sessionID,
        },
        ctx.abort,
      )
      return {
        title: `dbt SQL graph: ${args.model} (${graph.nodes.length} nodes)`,
        metadata: { success: true, model: args.model, nodes: graph.nodes, edges: graph.edges },
        output: formatSqlGraph(args.model, graph),
      }
    } catch (e) {
      if (ctx.abort.aborted) throw e
      const msg = (e instanceof DbtStepError && (await fusionMissingReason(access.adapter))) || (e instanceof Error ? e.message : String(e))
      if (ctx.abort.aborted) throw e
      return {
        title: "dbt SQL graph: ERROR",
        metadata: { success: false, model: args.model, error: msg },
        output: `Failed: ${msg}`,
      }
    }
  },
})
