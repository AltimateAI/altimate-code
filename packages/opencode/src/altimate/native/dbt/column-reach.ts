// altimate_change - new file
//
// Which downstream models read a column, and which exposures (dashboards) sit on them. Each
// downstream model's (or snapshot's) compiled SQL is traced with dbtLineage, in dependency order, so
// a column that is renamed or carried through an intermediate model is still followed. What the
// lineage engine cannot settle is reported as such: models it could not trace (no compiled SQL, or
// SQL it could not parse), models that name the column only outside their select list (where the
// engine reports no edge), and models that read it through a table name several parents share.
import * as core from "@altimateai/altimate-core"
import { loadRawManifest, findModel, detectDialect } from "./helpers"
import { dbtLineage } from "./lineage"
import { engineMade, missingColumn, projectLineage, selectsStar, stripSql } from "./project-lineage"

export interface ColumnReachModel {
  name: string
  unique_id: string
  /** Its output columns that come from the traced column. */
  columns: string[]
  /**
   * How each of those columns (keyed as in `columns`) comes from the traced column, as the lineage
   * engine classifies it: Original (carried as is), Alias (renamed), Transformation, Not sure or
   * Non select. It covers the whole path from the traced column: a column is Original or Alias only
   * when every hop is, so a column read from a calculation is never Original. A column whose
   * edges carry no classification has no entry.
   */
  lens_types?: Record<string, string>
}

export interface ColumnReachUnsure {
  name: string
  unique_id: string
  /** Why: no compiled SQL or a parse error, a mention outside the select list, an ambiguous table name, or an unsettled parent. */
  reason: string
}

export interface ColumnReachExposure {
  /** Identifies the exposure across packages that reuse a name. */
  unique_id: string
  name: string
  /** The exposure's label when it has one, else its name. */
  label: string
  type: string
  url?: string
  /** The owner's name, as the project declares it. */
  owner?: string
}

export interface ColumnReach {
  /** Models whose output columns certainly come from the column. */
  models: ColumnReachModel[]
  /**
   * Models that may read it: they name it outside their select list (or a column of that name
   * another parent shares), read it through a table name more than one parent shares, or sit
   * downstream of a model that could not be traced or read it ambiguously.
   */
  uncertain: ColumnReachUnsure[]
  /** Downstream models that could not be traced (no compiled SQL, or SQL the engine could not parse). */
  untraced: ColumnReachUnsure[]
  /** Exposures on the model or on any model that certainly reads the column. */
  exposures: ColumnReachExposure[]
  /** Exposures on models that may read it or could not be traced (and on none of the certain readers). */
  uncertain_exposures: ColumnReachExposure[]
  /** True when the walk stopped at the model limit before covering everything downstream. */
  truncated: boolean
}

const MAX_MODELS = 300
const TRACED = new Set(["model", "snapshot"])

// How far a classification is from "the value arrives unchanged", least to most.
const LENS_ORDER = ["Original", "Alias", "Non select", "Not sure", "Transformation"]

/** The classification of a path made of two: the one further from unchanged, unknown if either is. */
function joinLens(a: string | undefined, b: string | undefined): string | undefined {
  if (a === undefined || b === undefined) return undefined
  const rank = (lens: string) => (LENS_ORDER.includes(lens) ? LENS_ORDER.indexOf(lens) : LENS_ORDER.length)
  return rank(a) >= rank(b) ? a : b
}

/** "db"."schema"."orders"."amount" → { parts: ["db","schema","orders"], column: "amount" }, lower-cased. */
function splitSource(source: unknown): { parts: string[]; column: string; exact: string } | null {
  const text =
    typeof source === "string" ? source : typeof (source as any)?.source === "string" ? (source as any).source : null
  if (!text) return null
  // Split on dots outside quotes: "a"."net.amount" is table a, column net.amount.
  // A doubled closing delimiter inside a quoted name is one character ("a""b" is a"b, [a]]b] is a]b).
  const raw = [...text.matchAll(/"((?:[^"]|"")*)"|`((?:[^`]|``)*)`|\[((?:[^\]]|\]\])*)\]|([^."`\[\]]+)/g)].map(
    (m) => m[1]?.replaceAll('""', '"') ?? m[2]?.replaceAll("``", "`") ?? m[3]?.replaceAll("]]", "]") ?? m[4] ?? "",
  )
  if (raw.length < 2) return null
  // `exact` keeps the column's case, for parents that document two columns differing only by case.
  return {
    parts: raw.slice(0, -1).map((part) => part.toLowerCase()),
    column: raw.at(-1)!.toLowerCase(),
    exact: raw.at(-1)!,
  }
}

/** The ways a parent's relation can be written in a child's compiled SQL, most qualified first. */
function relationKeys(node: any): string[] {
  const table = [node?.alias, node?.identifier, node?.name].filter(
    (v): v is string => typeof v === "string" && v !== "",
  )
  const schema = typeof node?.schema === "string" ? node.schema : null
  const database = typeof node?.database === "string" ? node.database : null
  const keys = new Set<string>()
  for (const name of table) {
    if (database && schema) keys.add(`${database}.${schema}.${name}`.toLowerCase())
    if (schema) keys.add(`${schema}.${name}`.toLowerCase())
    keys.add(name.toLowerCase())
  }
  return [...keys]
}

type LineageEdge = { source: unknown; target: string; lineage_type?: string; lens_type?: string }

/**
 * The engine rates every edge "Not sure" when the table it reads is written with its schema
 * ("db"."schema"."orders", as dbt compiles a ref) and its schema lists that table by bare name only.
 * The model's SQL is traced again with each parent listed under every way its relation is written,
 * and an edge both runs report (matched by output column, table name and source column, as the
 * first run drops the qualification) takes the second run's rating. Anything else keeps its own.
 */
function rated(
  edges: LineageEdge[],
  sql: string,
  dialect: string,
  parents: string[],
  lookup: (id: string) => any,
  columnsOf: (id: string) => { name: string; type?: string }[],
): LineageEdge[] {
  if (!sql || parents.length === 0 || !edges.some((edge) => edge.lens_type === "Not sure")) return edges
  try {
    const tables: Record<string, { columns: { name: string; type: string }[] }> = {}
    for (const parent of parents) {
      const node = lookup(parent)
      // The columns the first trace reads the parent against: the YAML's, plus any the compiled SQL gives it that the YAML omits.
      const declared = Object.entries<any>(node?.columns ?? {}).map(([key, col]) => ({
        name: String(col?.name ?? key),
        type: String(col?.data_type ?? col?.type ?? ""),
      }))
      const known = new Set(declared.map((col) => col.name.toLowerCase()))
      const columns = [
        ...declared,
        ...columnsOf(parent)
          .filter((col) => !known.has(col.name.toLowerCase()))
          .map((col) => ({ name: col.name, type: String(col.type ?? "") })),
      ]
      if (columns.length === 0) continue
      for (const key of relationKeys(node)) tables[key] = { columns }
    }
    if (Object.keys(tables).length === 0) return edges
    const schema = core.Schema.fromJson(JSON.stringify({ tables, version: "1" }))
    const again: LineageEdge[] =
      JSON.parse(JSON.stringify(core.columnLineage(sql, dialect, schema))).column_lineage ?? []
    const keyOf = (edge: LineageEdge) => {
      const source = splitSource(edge.source)
      return source ? `${String(edge.target).toLowerCase()}|${source.parts.at(-1)}.${source.column}` : null
    }
    const lenses = new Map<string, string>()
    for (const edge of again) {
      const key = keyOf(edge)
      // Edges into one output from the same column keep the one furthest from unchanged.
      if (key && typeof edge.lens_type === "string")
        lenses.set(key, joinLens(lenses.get(key), edge.lens_type) ?? edge.lens_type)
    }
    return edges.map((edge) => {
      const key = edge.lens_type === "Not sure" ? keyOf(edge) : null
      const lens = key ? lenses.get(key) : undefined
      return lens ? { ...edge, lens_type: lens } : edge
    })
  } catch {
    return edges
  }
}

/**
 * The parents an edge's source table names, matched at the qualification the edge carries: a
 * qualified name that matches no parent names none (it is some other relation), and a bare name
 * more than one parent answers to names them all.
 */
export function parentsNamed(parts: string[], parents: string[], lookup: (id: string) => any): string[] {
  const key = parts.slice(-3).join(".")
  return parents.filter((parent) => relationKeys(lookup(parent)).includes(key))
}

/** Whether a node documents more than one column with this name once case is ignored ("revenue" and "Revenue"). */
function caseCollides(node: any, lower: string): boolean {
  const names = new Set(Object.entries<any>(node?.columns ?? {}).map(([key, col]) => String(col?.name ?? key)))
  return [...names].filter((name) => name.toLowerCase() === lower).length > 1
}

/** Column names the manifest documents for a node, lower-cased. */
function documentedColumns(node: any): Set<string> {
  return new Set(Object.entries<any>(node?.columns ?? {}).map(([key, col]) => String(col?.name ?? key).toLowerCase()))
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")


/**
 * Whether compiled SQL names the column anywhere but as an output alias, comments and string
 * literals aside. Used only to mark a model as one that may read the column.
 */
export function namesColumn(sql: string, column: string, dialect: string): boolean {
  const code = stripSql(sql, dialect)
  const name = escapeRegExp(column)
  // Quoted, the closing delimiter in the name is written doubled: "a""b", `a``b`, [a]]b].
  const quoted = [
    `"${column.replaceAll('"', '""')}"`,
    `\`${column.replaceAll("`", "``")}\``,
    `[${column.replaceAll("]", "]]")}]`,
  ].map(escapeRegExp)
  const ident = new RegExp(`(^|[^A-Za-z0-9_$])(${[...quoted, name].join("|")})(?![A-Za-z0-9_$])`, "gi")
  for (const match of code.matchAll(ident)) {
    const before = code.slice(0, match.index! + match[1]!.length)
    if (/\bas\s*`?$/i.test(before)) continue
    return true
  }
  return false
}

/**
 * Whether the SQL may have a NATURAL JOIN, whose join columns the lineage engine reports no edge for.
 * Read from the raw SQL: the words inside a string, comment or quoted name count too, which only adds
 * doubt (a comment mentioning one marks the model uncertain), while masking quotes would let a dialect's
 * quoting rules hide a real join. Comments between the keywords are read as gaps.
 * Limit: a parent's whole row passed as a value (`to_json(o)`) is not seen; telling a row source from
 * a column needs the engine's parse, not a pattern.
 */
// Between the keywords: whitespace, or a comment (`--`, `#` or `//` to the line's end, `/* … */` to its
// first `*/`). Limit: a nested Postgres comment between them is not read as one.
export const GAP = String.raw`(?:\s|(?:--|#|\/\/)[^\r\n]*[\r\n]|\/\*(?:[^*]|\*(?!\/))*\*\/)+`
// The join's modifiers in any dialect: LEFT/RIGHT/FULL/INNER/CROSS, OUTER, Spark's SEMI/ANTI, Snowflake's DIRECTED.
const NATURAL = new RegExp(
  String.raw`^natural${GAP}(?:(?:left|right|full|inner|cross|outer|semi|anti|directed)${GAP}){0,4}join\b`,
  "i",
)
// How far past a `natural` the rest of the join is looked for, and how many are looked at: past that
// many the SQL may well have one, which only adds doubt. An unclosed `/*` makes each check read to the
// window's end, so the window is what keeps crafted input cheap.
// Limit: more than 10,000 characters of comments between the keywords hide the join.
const NATURAL_WINDOW = 10_000
const MAX_NATURALS = 100
export function joinsNaturally(sql: string): boolean {
  let seen = 0
  for (const match of sql.matchAll(/(?<![\w$])natural(?![\w$])/gi)) {
    if (++seen > MAX_NATURALS || NATURAL.test(sql.slice(match.index!, match.index! + NATURAL_WINDOW))) return true
  }
  return false
}

// `IDENTIFIER (` with comments allowed around its parts; when its whole argument is one string
// literal, that string (group 1) and the closing parenthesis (group 2).
const IDENTIFIER_CALL = new RegExp(
  String.raw`^identifier(?:${GAP})?\((?:${GAP})?(?:'((?:[^'\\]|''|\\[\s\S])*)'(?:${GAP})?(\))?)?`,
  "i",
)

/**
 * Whether the SQL may name one of `columns` through `IDENTIFIER(…)` (Snowflake, Databricks): the
 * lineage engine reads the argument as a string, so it reports no edge for the column. Only an
 * argument that is one plain string literal naming none of them is cleared; anything else (a bind or
 * session variable, a concatenation, a function, an escape) counts, which only adds doubt. Bounded like
 * joinsNaturally: each `identifier` is read in a window, and past 100 of them the SQL counts.
 */
export function namesThroughIdentifier(sql: string, columns: string[]): boolean {
  const wanted = new Set(columns.map((one) => one.toLowerCase()))
  let seen = 0
  for (const match of sql.matchAll(/(?<![\w$])identifier(?![\w$])/gi)) {
    if (++seen > MAX_NATURALS) return true
    const call = IDENTIFIER_CALL.exec(sql.slice(match.index!, match.index! + NATURAL_WINDOW))
    // `identifier` not called is a name, not the function.
    if (!call) continue
    if (call[1] === undefined || !call[2]) return true
    const literal = call[1].replace(/''/g, "'")
    if (!/^[\w$."]*$/.test(literal)) return true
    // Any mention of the column as a whole name in the string counts (qualified, quoted, with dots in a
    // quoted name), not one inside a longer name; a doubled quote inside a quoted name (`"a""b"`) is one quote.
    const text = literal.replace(/""/g, '"').toLowerCase()
    const whole = (column: string) => new RegExp(`(?<![\\w$])${column.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w$])`)
    if ([...wanted].some((column) => whole(column).test(text))) return true
  }
  return false
}

function childMapOf(manifest: any): Record<string, string[]> {
  if (manifest.child_map) return manifest.child_map
  const children: Record<string, string[]> = {}
  for (const group of [manifest.nodes, manifest.exposures]) {
    for (const [id, node] of Object.entries<any>(group ?? {})) {
      for (const parent of node?.depends_on?.nodes ?? []) (children[parent] ??= []).push(id)
    }
  }
  return children
}

export function columnReach(manifestPath: string, model: string, column: string, dialect?: string): ColumnReach {
  const manifest = loadRawManifest(manifestPath)
  if (!manifest) throw new Error(`Manifest not found at ${manifestPath}`)
  const nodes: Record<string, any> = manifest.nodes ?? {}
  const lookup = (id: string) => nodes[id] ?? manifest.sources?.[id]
  const target = findModel(nodes, model)
  if (!target) throw new Error(`Model '${model}' not found in manifest`)
  const targetId: string = target.unique_id ?? Object.keys(nodes).find((id) => nodes[id] === target)
  // The same parent columns dbtLineage reads each model against.
  const project = projectLineage(manifestPath, dialect)
  const missing = missingColumn(project, targetId, column)
  if (missing) throw new Error(missing)
  const known = (id: string) => new Set(project.columns(id).map((col) => col.name))
  const children = childMapOf(manifest)

  // Everything downstream, then a topological order over it, so each node is traced after all its
  // traced parents.
  const downstream = new Set<string>()
  const queue = [targetId]
  while (queue.length) {
    for (const child of children[queue.shift()!] ?? []) {
      if (downstream.has(child) || !TRACED.has(nodes[child]?.resource_type)) continue
      downstream.add(child)
      queue.push(child)
    }
  }
  const pending = new Map<string, number>()
  for (const id of downstream) {
    const parents: string[] = nodes[id]?.depends_on?.nodes ?? []
    pending.set(id, parents.filter((p) => downstream.has(p)).length)
  }
  const ready = [...downstream].filter((id) => pending.get(id) === 0)
  const order: string[] = []
  while (ready.length) {
    const id = ready.shift()!
    order.push(id)
    for (const child of children[id] ?? []) {
      if (!pending.has(child)) continue
      const left = pending.get(child)! - 1
      pending.set(child, left)
      if (left === 0) ready.push(child)
    }
  }

  const column0 = column.toLowerCase()
  // Columns certainly carried from the traced column, per node.
  const tracked = new Map<string, Set<string>>([[targetId, new Set([column0])]])
  // The same columns with their case kept: consulted only where a parent's names differ by case alone.
  // The target's own spelling comes from the manifest: the caller's when documented as typed, else
  // the one spelling matching ignoring case, else the caller's. Two documented spellings that only
  // case tells apart, neither typed as given, leave the column unsettled: no reader of either is certain.
  const spellings = Object.entries<any>(target.columns ?? {}).map(([key, col]) => String(col?.name ?? key))
  const matches = spellings.filter((name) => name.toLowerCase() === column0)
  const exact = spellings.includes(column)
  const unsettled = !exact && matches.length > 1
  let spelled: string[] = [column]
  if (unsettled) spelled = []
  else if (!exact && matches.length > 0) spelled = matches
  const trackedExact = new Map<string, Set<string>>([[targetId, new Set(spelled)]])
  // How each tracked column comes from the traced column, per node (the traced column itself is Original).
  const lensOf = new Map<string, Map<string, string | undefined>>([[targetId, new Map([[column0, "Original"]])]])
  const carries = (parent: string, source: { column: string; exact: string }) =>
    !!tracked.get(parent)?.has(source.column) &&
    (!caseCollides(lookup(parent), source.column) || !!trackedExact.get(parent)?.has(source.exact))
  // Nodes whose outputs are unknown (untraced, or read through an ambiguous name): their children
  // may read the column too. A node that only filters on it was traced and carries nothing on.
  const unsure = new Set<string>(unsettled ? [targetId] : [])
  const reached: ColumnReachModel[] = []
  const uncertain: ColumnReachUnsure[] = []
  const untraced: ColumnReachUnsure[] = []
  let truncated = false
  let traced = 0
  const entry = (id: string, reason: string) => ({ name: nodes[id]?.name ?? id, unique_id: id, reason })

  for (const id of order) {
    const allParents: string[] = nodes[id]?.depends_on?.nodes ?? []
    const parents = allParents.filter((p) => tracked.has(p))
    const fromUnsure = allParents.some((p) => unsure.has(p))
    if (parents.length === 0 && !fromUnsure) continue
    if (traced++ >= MAX_MODELS) {
      truncated = true
      break
    }

    const result = dbtLineage({ manifest_path: manifestPath, model: id, dialect })
    const lineage = result.raw_lineage as any
    // dbtLineage rates a model low when the engine threw or answered SQL it cannot parse (`errors`, no
    // edges), or when a `*` reads a parent with no known column. The edges it traced stand in the last
    // case: a traced parent's columns are known, and a `*` over the target with none is caught below.
    if (result.confidence === "low" && !result.unexpanded_stars?.length) {
      untraced.push(entry(id, result.confidence_factors[0] ?? "the lineage engine could not trace it"))
      unsure.add(id)
      continue
    }
    const listed: LineageEdge[] = lineage?.column_lineage?.length
      ? lineage.column_lineage
      : Object.entries<any>(lineage?.column_dict ?? {}).flatMap(([out, sources]) =>
          (Array.isArray(sources) ? sources : [sources]).map((source) => ({
            source,
            target: out,
            lineage_type: "direct",
          })),
        )
    // Errors beside some edges: the engine traced only part of the SQL.
    const partial = Array.isArray(lineage?.errors) && lineage.errors.length > 0

    // Two parents with the same table name share one entry in the engine's schema, so its edges
    // cannot say which one is read; a `select *` from a parent whose schema does not list the
    // column cannot be expanded to it. Both are possible reads with unknown outputs.
    const sqlText: string = nodes[id]?.compiled_code || nodes[id]?.compiled_sql || ""
    const edges = rated(
      listed,
      sqlText,
      dialect || detectDialect(manifest),
      allParents,
      lookup,
      (id) => project.columns(id),
    )
    const bareName = (p: string) => {
      const node = lookup(p)
      return String(node?.alias || node?.identifier || node?.name || p).toLowerCase()
    }
    const collides = parents.some((p) => allParents.some((other) => other !== p && bareName(other) === bareName(p)))
    const wildcard =
      selectsStar(sqlText, project.dialect) &&
      parents.some((p) => [...tracked.get(p)!].some((col) => !known(p).has(col)))
    if (collides || wildcard) {
      unsure.add(id)
      uncertain.push(
        entry(
          id,
          collides
            ? "reads a parent whose table name another parent shares"
            : "selects * from a parent whose known columns don't include the column",
        ),
      )
      continue
    }

    const carried = new Set<string>()
    const carriedExact = new Set<string>()
    const carriedLens = new Map<string, string | undefined>()
    let reads = false
    let ambiguous = false
    for (const edge of edges) {
      const source = splitSource(edge.source)
      if (!source) continue
      const candidates = parentsNamed(source.parts, allParents, lookup)
      if (!candidates.some((p) => carries(p, source))) continue
      // A bare table name that more than one parent answers to cannot say which one is read.
      if (candidates.length > 1) {
        ambiguous = true
        continue
      }
      reads = true
      if (edge.lineage_type !== "indirect" && typeof edge.target === "string") {
        const out = edge.target.toLowerCase()
        // Only one candidate gets here: more than one is ambiguous and was skipped above.
        const lens = joinLens(
          lensOf.get(candidates[0]!)?.get(source.column),
          typeof edge.lens_type === "string" ? edge.lens_type : undefined,
        )
        // Several edges into one output: it is as far from unchanged as the furthest of them.
        carriedLens.set(out, carried.has(out) ? joinLens(carriedLens.get(out), lens) : lens)
        carried.add(out)
        carriedExact.add(edge.target)
      }
    }
    // Outputs whose names differ only by case are different columns, but the result keys them in lower
    // case: a rating there could name either one, so none is published.
    // Every output the engine traced counts, not only those carrying the column: a sibling output
    // that shares the lower-cased name is the one a rating could be mistaken for.
    const exactByLower = new Map<string, Set<string>>()
    for (const edge of edges) {
      if (typeof edge.target !== "string") continue
      const lower = edge.target.toLowerCase()
      exactByLower.set(lower, (exactByLower.get(lower) ?? new Set<string>()).add(edge.target))
    }
    for (const [out, exact] of exactByLower) if (exact.size > 1) carriedLens.set(out, undefined)
    // A name the engine invents for an unaliased calculation (`_0`) is no column of the model: it gets no rating.
    const realNames = new Set(project.columns(id).map((col) => col.name))
    // A documented `_0` is the engine's placeholder all the same unless the SQL writes that name itself.
    const strippedSql = stripSql(sqlText, project.dialect)
    for (const out of carriedLens.keys())
      if (!realNames.has(out) || engineMade(out, strippedSql)) carriedLens.set(out, undefined)
    // The engine has no schema for the tables inside an inlined ephemeral parent, so it reports no
    // edge through it: unknown, not unread, even when another parent's edges are traced.
    const viaEphemeral = parents.some((p) => lookup(p)?.config?.materialized === "ephemeral")
    const natural = joinsNaturally(sqlText)
    // The traced columns this model's parents carry.
    const trackedColumns = parents.flatMap((parent) => [...tracked.get(parent)!])
    // The column named as a string the engine cannot trace: its outputs are unknown, like a NATURAL JOIN's.
    const viaIdentifier = namesThroughIdentifier(sqlText, trackedColumns)
    const opaque = natural || viaIdentifier
    if (reads) {
      tracked.set(id, carried)
      trackedExact.set(id, carriedExact)
      lensOf.set(id, carriedLens)
      // Outputs fed by an unsettled or ephemeral parent, or read through an ambiguous name, stay unsettled.
      // A NATURAL JOIN beside the column may join on it, or carry it on in another output.
      if (ambiguous || fromUnsure || viaEphemeral || partial || opaque) unsure.add(id)
      const columns = [...carried].sort()
      // Built with fromEntries: assigning to a column named __proto__ would set the prototype instead.
      const lens_types: Record<string, string> = Object.fromEntries(
        columns.flatMap((col) => {
          const lens = carriedLens.get(col)
          return lens === undefined ? [] : [[col, lens] as const]
        }),
      )
      reached.push({
        name: nodes[id]?.name ?? id,
        unique_id: id,
        columns,
        ...(Object.keys(lens_types).length > 0 && { lens_types }),
      })
      continue
    }

    if (partial) {
      unsure.add(id)
      uncertain.push(entry(id, "the lineage engine traced only part of its SQL"))
      continue
    }
    if (viaEphemeral) {
      unsure.add(id)
      uncertain.push(entry(id, "reads an ephemeral parent, inlined as a CTE the lineage engine cannot trace through"))
      continue
    }
    const named = trackedColumns.filter((col) => namesColumn(sqlText, col, project.dialect))
    // No edge at all while the SQL names the column (a PIVOT, say) is the engine not seeing through
    // it, so its outputs are unknown. SQL that never names it (`select 1`, `count(*)`) reads nothing and
    // falls through. Below an unsure parent it is already reported as uncertain.
    if (edges.length === 0 && !fromUnsure && named.length > 0) {
      uncertain.push(entry(id, "names it, but the lineage engine found no column edges in its SQL"))
      unsure.add(id)
      continue
    }
    // A NATURAL JOIN may join on the column with no edge the engine can report.
    if (!fromUnsure && !ambiguous && named.length === 0 && opaque) {
      unsure.add(id)
      uncertain.push(
        entry(
          id,
          viaIdentifier
            ? "names it through IDENTIFIER(), which the lineage engine cannot trace"
            : "uses a NATURAL JOIN, whose join columns the lineage engine cannot trace",
        ),
      )
      continue
    }
    const shared = named.some(
      (col) => allParents.filter((other) => documentedColumns(lookup(other)).has(col)).length > 1,
    )
    if (ambiguous || named.length > 0 || fromUnsure) {
      if (ambiguous || fromUnsure || opaque) unsure.add(id)
      uncertain.push(
        entry(
          id,
          ambiguous
            ? "reads it through a table name more than one parent shares"
            : named.length > 0
              ? shared
                ? "names it outside its select list, or names another parent's column of the same name"
                : "names it only outside its select list (WHERE, JOIN, GROUP BY or HAVING)"
              : "is downstream of a model that could not be traced or reads it ambiguously",
        ),
      )
    }
  }

  // An unsettled spelling leaves the target's own dashboards uncertain too: which column they read is unknown.
  const reachedIds = new Set([...(unsettled ? [] : [targetId]), ...reached.map((m) => m.unique_id)])
  const certain = exposuresOn(manifestPath, reachedIds)
  const unsureIds = [...uncertain, ...untraced].map((m) => m.unique_id)
  const maybe = exposuresOn(manifestPath, unsettled ? [targetId, ...unsureIds] : unsureIds).filter(
    (e) => !certain.some((c) => c.unique_id === e.unique_id),
  )
  return { models: reached, uncertain, untraced, exposures: certain, uncertain_exposures: maybe, truncated }
}

/** Exposures that depend on any of the given unique_ids, read from the raw manifest. */
export function exposuresOn(manifestPath: string, ids: Iterable<string>): ColumnReachExposure[] {
  const manifest = loadRawManifest(manifestPath)
  const wanted = new Set(ids)
  // A metric reads its semantic model, which reads a model: whatever depends on one depends on the others.
  const layers = [
    ...Object.entries<any>(manifest?.semantic_models ?? {}),
    ...Object.entries<any>(manifest?.metrics ?? {}),
  ]
  for (let grew = true; grew; ) {
    grew = false
    for (const [id, node] of layers) {
      if (wanted.has(id) || !(node?.depends_on?.nodes ?? []).some((dep: string) => wanted.has(dep))) continue
      wanted.add(id)
      grew = true
    }
  }
  return Object.entries<any>(manifest?.exposures ?? {})
    .filter(([, node]) => (node?.depends_on?.nodes ?? []).some((dep: string) => wanted.has(dep)))
    .map(([id, node]) => describeExposure(id, node))
}

/** An exposure as a manifest declares it. */
export function describeExposure(id: string, node: any): ColumnReachExposure {
  return {
    unique_id: id,
    name: node?.name ?? id,
    label: node?.label || node?.name || id,
    type: node?.type ?? "exposure",
    ...(node?.url && { url: String(node.url) }),
    ...(node?.owner?.name && { owner: String(node.owner.name) }),
  }
}

/** How many exposures the project declares, whatever they read. */
export function exposuresDeclared(manifestPath: string): number {
  return Object.keys(loadRawManifest(manifestPath)?.exposures ?? {}).length
}

/** What an exposure reads, by unique_id: through metrics and semantic models, down to the models and sources. */
export function exposureReads(manifest: any, exposure: any): Set<string> {
  const reads = new Set<string>()
  const seen = new Set<string>()
  const queue: string[] = [...(exposure?.depends_on?.nodes ?? [])]
  while (queue.length) {
    const id = String(queue.shift())
    if (seen.has(id)) continue
    seen.add(id)
    const layer = manifest?.metrics?.[id] ?? manifest?.semantic_models?.[id]
    if (layer) queue.push(...(layer.depends_on?.nodes ?? []))
    else reads.add(id)
  }
  return reads
}
