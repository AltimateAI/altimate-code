import { type Finding, type Severity, type ReviewCategory, makeFinding } from "./finding"
import { type ChangedFile, fileKind } from "./diff-filter"
import { type Rubric, clampSeverity, exclusionReason } from "./rubric"
import path from "node:path"
import { createHash } from "node:crypto"
import { capabilityFor, type AdapterCapability } from "./adapter-capabilities"
import { commaItemsAreBounded } from "./cartesian"

/**
 * Declarative rule catalog for dbt/SQL PR review.
 *
 * Each rule is a self-contained, self-verifying scenario: a match pattern over
 * the change (added/removed lines or the new SQL) PLUS a positive `example`
 * (which MUST fire) and a `counter` (which must NOT). The catalog is therefore
 * both the detector set and its test corpus — adding a real-world use-case is a
 * single data entry, which is how this scales to hundreds of checks while
 * staying high-precision.
 *
 * These complement the programmatic detectors in dbt-patterns.ts (which need
 * cross-line logic). Rules here are line/SQL-pattern based.
 *
 * Sources: SQLFluff rule set, dbt best-practice guides, BigQuery/Snowflake/
 * Redshift/Databricks anti-pattern docs, r/dataengineering, dbt-core issues.
 */

export type RuleKind = "model_sql" | "schema_yml" | "snapshot" | "macro" | "any"

export interface RuleExample {
  add?: string // text treated as added (+) lines
  remove?: string // text treated as removed (-) lines
  newSql?: string // overrides the whole-file SQL (defaults to add)
  path?: string // overrides the file path (for pathGlob rules)
}

export interface Rule {
  id: string
  category: ReviewCategory
  severity: Severity
  title: string
  body: string
  /** at least one match condition; all present conditions must hold (AND). A line test
   *  object stands in for a pattern a regex can only express with heavy backtracking. */
  added?: Pick<RegExp, "test">
  removed?: RegExp
  newSql?: RegExp
  absentNewSql?: RegExp
  /** drop a candidate added-line match if it ALSO matches this (false-positive guard). */
  unless?: RegExp
  kind?: RuleKind
  pathGlob?: RegExp
  /**
   * Cross-engine portability advice: dropped for a project on one known
   * engine only when that engine is listed in `worksOn` (dialect names as
   * `run.ts` maps them: `postgres`, `tsql`, `databricks`, ...). An engine
   * missing from it, or a rule with no `worksOn`, keeps the advice: it may be
   * a real error on that engine.
   */
  portability?: {
    worksOn?: string[]
    /** More engines that accept the construct when `check` holds on the new file (comments and strings blanked). */
    alsoWorksOn?: { engines: string[]; check: (sql: string) => boolean }
  }
  /** Column-token pattern (first capture group is the column name) collected on
   *  every line `added` matches — every token, not just the first — and kept on
   *  `evidence.result.columns` / `items` so the orchestrator can reconcile each
   *  column (and its `AS` alias) with the base. */
  capturesColumns?: RegExp
  /**
   * Engine-dependent rule: fires as written where this capability is true for
   * the project's adapter; where it is false, fires with `portabilityBody`
   * instead, tagged as portability (dropped for single-engine projects, kept
   * for packages).
   */
  dialectGate?: keyof Omit<AdapterCapability, "sources">
  portabilityBody?: string
  /** Match `added` outside quoted strings only (e.g. `'2024/01/15'` is not a division). */
  ignoreStrings?: boolean
  /** An added line with the same text as a removed line (moved or reindented) does not count,
   *  for `added` and for `check`. `"joinedColumns"`: only when the base already selected its
   *  columns bare in a joining SELECT (a column moved into a join is new there). */
  skipMoved?: boolean | "joinedColumns"
  /** Silent until the project's engine is known: the construct is valid on the common engines. */
  knownDialectOnly?: boolean
  /**
   * Structural condition on the whole new file (comments and string contents
   * blanked), for shapes a regex can't see: real nesting depth, CASE/END
   * balance, the final SELECT. ANDed with the other conditions.
   */
  check?: (sql: string, added: string[], input: RuleInput) => boolean
  /** Give `check` the string literals too (comments still blanked), for checks that compare literal text. */
  checkKeepsStrings?: boolean
  /**
   * Matched against each JOIN's whole ON clause (comments and strings blanked),
   * so a predicate split across lines is seen whole. Relevant only when one of
   * the clause's lines was added.
   */
  onClause?: RegExp
  /** Also run on changed macros: the shape means the same thing in a SQL template. */
  macros?: boolean
  example: RuleExample
  counter?: RuleExample
}

/**
 * A word, then `and`, then `or`, then `and`, in one statement (no `;` between): the line test of
 * `bool-and-or-mix-3`, in one pass over the words. The regex form
 * (`\b\w+[^;]*\band\b[^;]*\bor\b[^;]*\band\b`) backtracks with the cube of the line length on a long `and` chain.
 */
export const AND_OR_AND: Pick<RegExp, "test"> = {
  test(s: string): boolean {
    for (const segment of s.split(";")) {
      let state = 0
      for (const m of segment.matchAll(/\w+/g)) {
        const w = m[0].toLowerCase()
        if (state === 0) state = 1
        else if ((state === 1 || state === 3) && w === "and") {
          if (state === 3) return true
          state = 2
        } else if (state === 2 && w === "or") state = 3
      }
    }
    return false
  },
}

function modelName(p: string): string {
  return path.basename(p).replace(/\.(sql|py)$/i, "")
}

/**
 * SQL text with comments blanked and string-literal contents blanked (quotes kept), in one
 * pass, so neither hides the other (`'--'` is a literal; a quote inside a block comment is
 * comment text). Covers `'…'` (`''` escapes), `"…"`, Postgres/Snowflake `$$…$$` and
 * `$tag$…$tag$`, `--` and block comments, and `{# #}`. Line breaks are kept, so the result
 * has the input's lines.
 */
export function maskSqlCode(sql: string): string {
  let out = ""
  let i = 0
  const blank = (text: string) => text.replace(/[^\n]/g, " ")
  while (i < sql.length) {
    const c = sql[i]
    const two = sql.slice(i, i + 2)
    let end = -1
    let keepQuotes = false
    if (two === "--") end = (sql.indexOf("\n", i) + 1 || sql.length + 1) - 1
    else if (two === "/*") end = (sql.indexOf("*/", i + 2) + 1 || sql.length - 1) + 1
    else if (two === "{#") end = (sql.indexOf("#}", i + 2) + 1 || sql.length - 1) + 1
    else if (c === "'" || c === '"') {
      keepQuotes = true
      let j = i + 1
      while (j < sql.length) {
        if (sql[j] === c && sql[j + 1] === c) j += 2
        else if (sql[j] === "\\" && c === '"') j += 2
        else if (sql[j] === c) break
        else j++
      }
      end = Math.min(j + 1, sql.length)
    } else if (c === "$") {
      const tag = /^\$(?:[A-Za-z_]\w*)?\$/.exec(sql.slice(i, i + 64))?.[0]
      if (tag) {
        keepQuotes = true
        const close = sql.indexOf(tag, i + tag.length)
        end = close < 0 ? sql.length : close + tag.length
      }
    }
    if (end < 0) {
      out += c
      i++
      continue
    }
    const text = sql.slice(i, end)
    out += keepQuotes && text.length >= 2 ? text[0] + blank(text.slice(1, -1)) + text[text.length - 1] : blank(text)
    i = end
  }
  return out
}

/** The new file's line numbers of a diff's added lines, in order; undefined when the diff has no hunks to place them. */
function addedLinesInOrder(diff: string | undefined): number[] | undefined {
  if (!diff) return undefined
  const out: number[] = []
  let line = 0
  let inHunk = false
  for (const l of diff.split("\n")) {
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l)
    if (h) {
      line = Number(h[1])
      inHunk = true
    } else if (!inHunk || l.startsWith("\\")) continue
    else if (l.startsWith("+") && !l.startsWith("+++")) out.push(line++)
    else if (!l.startsWith("-")) line++
  }
  return inHunk ? out : undefined
}

/**
 * The added lines as code (comments and literal contents blanked by `maskSqlCode`), aligned
 * with `input.added`. The whole new file is masked, so a line inside a multi-line literal or
 * block comment is masked too; when the diff cannot place the lines in the file, the added
 * lines are masked as one text.
 */
function maskedAddedLines(input: RuleInput): string[] {
  const at = addedLinesInOrder(input.file.diff)
  const fileLines = input.newSql.split("\n")
  if (at && at.length === input.added.length && at.every((n, k) => fileLines[n - 1] === input.added[k])) {
    const masked = maskSqlCode(input.newSql).split("\n")
    return at.map((n) => masked[n - 1])
  }
  return maskSqlCode(input.added.join("\n")).split("\n")
}

/** Replace quoted string contents so text inside literals can't match. */
function stripStrings(s: string): string {
  return s.replace(/'(?:[^']|'')*'/g, "''").replace(/"(?:[^"\\]|\\.)*"/g, '""')
}

function stripComments(s: string): string {
  return s
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, " ")
    .replace(/\{#[\s\S]*?#\}/g, " ")
}

/**
 * Blank out single-quoted SQL string-literal CONTENTS (keeping the quotes) so a
 * regex detector can't be tripped by punctuation inside a literal — e.g. the
 * `/` in `'n/a'` must not read as division, a `,` in `'a,b'` must not read as a
 * comma join, and `'passport'` must not read as a column. Detectors that
 * legitimately inspect literal content (leading wildcard, hardcoded date) must
 * NOT use this. Handles doubled-quote escapes.
 */
export function stripLiterals(s: string): string {
  return s.replace(/'(?:[^']|'')*'/g, "''")
}

/** A `{{ … }}` select item that can render several columns: a list filter or join, a star macro,
 *  or a name for a column list. A single expression (`{{ date_column }}`, `cast({{ c }} as date)`) is one column. */
const JINJA_COLUMN_LIST =
  /\|\s*join\b|\bstar\s*\(|\bget_columns\w*|\b\w*(?:columns|cols|fields|dims|dimensions|group_by\w*|select_list|column_list)\b/i

/** Split on top-level commas (outside parentheses, brackets and Jinja braces). */
function splitTopLevelCommas(text: string): string[] {
  const out: string[] = []
  let depth = 0
  let last = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if ("([{".includes(ch)) depth++
    else if (")]}".includes(ch)) depth = Math.max(0, depth - 1)
    else if (ch === "," && depth === 0) {
      out.push(text.slice(last, i))
      last = i + 1
    }
  }
  out.push(text.slice(last))
  return out
}

/** Whether a select item makes the positions after it depend on the caller. */
function variableWidthItem(item: string): boolean {
  if (/\{%-?\s*(for|if|elif|else|endfor|endif)\b/i.test(item)) return true
  const t = item.trim()
  const only = /^\{\{([\s\S]*)\}\}$/.exec(t)
  return !!only && !/\}\}[\s\S]*\{\{/.test(t) && JINJA_COLUMN_LIST.test(only[1])
}

/**
 * True when an added `GROUP BY <n>[, <m>…]` line refers to a position at or after a SELECT-list item
 * that Jinja builds with a variable number of columns. A fixed list (`cast({{ c }} as date) as day,
 * count(*)`) is silent. The positions are read across lines (`group by 1\n , 2` is two positions).
 * `sql` has comments and string contents blanked.
 */
export function groupByOrdinalOverJinja(sql: string, added: string[]): boolean {
  const flat = (l: string) => stripStrings(stripComments(l)).replace(/\s+/g, " ").trim().toLowerCase()
  const addedLines = new Set(added.map(flat))
  const lines = sql.split("\n")
  const lineStart = (n: number) => lines.slice(0, n).reduce((a, l) => a + l.length + 1, 0)
  // Frames: one per parenthesis, so a GROUP BY pairs with the SELECT at its own depth.
  const tokens = [...sql.matchAll(/[()]|\bselect\b|\bfrom\b|\bgroup\s+by\b/gi)]
  for (const [li, line] of lines.entries()) {
    const g = /\bgroup\s+by\s+\d+\b(?!\s*,)/i.exec(line)
    if (!g || !addedLines.has(flat(line))) continue
    const at = lineStart(li) + g.index
    // The SELECT of this GROUP BY: the last one before it in the same parenthesis.
    const stack: number[] = [0]
    let frames = 0
    let select: { end: number; frame: number } | undefined
    let from: number | undefined
    for (const t of tokens) {
      if (t.index! >= at) break
      const w = t[0].toLowerCase()
      if (w === "(") stack.push(++frames)
      else if (w === ")") stack.length > 1 && stack.pop()
      else if (w === "select") {
        select = { end: t.index! + t[0].length, frame: stack[stack.length - 1] }
        from = undefined
      } else if (w === "from" && select && select.frame === stack[stack.length - 1] && from === undefined) from = t.index!
    }
    if (!select || select.frame !== stack[stack.length - 1]) continue
    const list = sql.slice(select.end, from ?? at).replace(/^\s*(distinct|all)\b/i, "")
    const items = splitTopLevelCommas(list)
    // The positions: integers in the clause up to its end (HAVING, ORDER BY, … or a closing parenthesis).
    const clause = sql.slice(at + g[0].length - g[0].replace(/^group\s+by\s+/i, "").length)
    const end = clause.search(/\b(having|order\s+by|limit|qualify|window|union|intersect|except)\b|[);]|\{%/i)
    const positions = splitTopLevelCommas(end < 0 ? clause : clause.slice(0, end))
      .map((p) => p.trim())
      .filter((p) => /^\d+$/.test(p))
      .map(Number)
    if (positions.some((n) => items.slice(0, n).some(variableWidthItem))) return true
  }
  return false
}

export interface RuleInput {
  file: ChangedFile
  newSql: string
  added: string[]
  removed: string[]
  /** The base version of the file, when known (a moved line, a star that replaced a column list). */
  oldSql?: string
}

/** The added lines that are not a removed line moved or reindented. With `"joinedColumns"`, a
 *  moved line stays when the base did not already select its columns bare in a joining SELECT. */
function withoutMovedLines(mode: true | "joinedColumns", input: RuleInput): string[] {
  const flat = (l: string) => stripComments(l).replace(/\s+/g, " ").trim()
  const removed = new Set(input.removed.map(flat))
  const baseJoined = mode === "joinedColumns" && input.oldSql !== undefined ? joinedBareColumns(input.oldSql) : undefined
  return input.added.filter(
    (l) =>
      !removed.has(flat(l)) ||
      (!!baseJoined && ![...stripComments(l).matchAll(/[a-z_]\w*/gi)].every((t) => baseJoined.has(t[0].toLowerCase()))),
  )
}

/** True when the rule matches the change. */
export function ruleMatches(rule: Rule, input: RuleInput): boolean {
  return matchRule(rule, input) !== null
}

/**
 * Match a rule against the change. Returns null when it doesn't match, else the
 * raw added line that carried the signal (the first one that satisfied `added`,
 * else the added line inside the matching ON clause, else the first added line
 * where the `newSql` pattern shows), when one exists.
 */
export function matchRule(rule: Rule, input: RuleInput): { line?: string } | null {
  const kind = fileKind(input.file)
  const wantKind = rule.kind ?? "model_sql"
  if (wantKind !== "any" && kind !== wantKind && !(kind === "macro" && rule.macros)) return null
  if (rule.pathGlob && !rule.pathGlob.test(input.file.path)) return null

  // Relevance gate: a rule only fires when its signal is in THE DIFF, never on
  // an unrelated edit to a matching file. added/removed are diff-anchored by
  // construction; a `newSql` (whole-file) condition must also appear in the
  // changed lines to count as relevant. `absentNewSql` is a whole-file guard.
  const diffText = stripComments([...input.added, ...input.removed].join("\n"))
  let relevant = false
  const changed = rule.skipMoved ? withoutMovedLines(rule.skipMoved, input) : input.added
  let line: string | undefined
  if (rule.added) {
    // Tested on the stripped line; the raw line is what gets recorded. Outside strings, the
    // comments and literals are masked together over the whole file (`maskedAddedLines`).
    const masked = rule.ignoreStrings ? maskedAddedLines(input) : undefined
    const kept = rule.skipMoved ? new Set(changed) : undefined
    for (let k = 0; k < input.added.length && line === undefined; k++) {
      const l = input.added[k]
      if (kept && !kept.has(l)) continue
      const s = masked ? masked[k] : stripComments(l)
      if (rule.added.test(s) && !(rule.unless && rule.unless.test(s))) line = l
    }
    if (line === undefined) return null
    relevant = true
  }
  if (rule.removed) {
    if (!input.removed.some((l) => rule.removed!.test(stripComments(l)))) return null
    relevant = true
  }
  if (rule.newSql) {
    if (!rule.newSql.test(stripComments(input.newSql))) return null
    if (rule.newSql.test(diffText)) relevant = true
  }
  if (rule.absentNewSql) {
    if (rule.absentNewSql.test(stripComments(input.newSql))) return null
  }
  if (
    rule.check &&
    !rule.check(
      rule.checkKeepsStrings ? stripComments(input.newSql) : stripStrings(stripComments(input.newSql)),
      changed.map(stripComments),
      input,
    )
  )
    return null
  if (rule.onClause) {
    // The clause holds the added line (a multi-line ON), or the line holds the clause (`join x on …` on one line).
    const norm = (t: string) => t.replace(/\s+/g, " ").trim()
    const changedOn = input.added
      .map((raw) => ({ raw, s: norm(stripStrings(stripComments(raw))) }))
      .filter(({ s }) => /\w{2}/.test(s))
    let onLine: string | undefined
    for (const c of onClauses(input.newSql)) {
      if (!rule.onClause!.test(c)) continue
      const clause = norm(c)
      onLine = changedOn.find(({ s }) => clause.includes(s) || s.includes(clause))?.raw
      if (onLine !== undefined) break
    }
    if (onLine === undefined) return null
    line ??= onLine
    relevant = true
  }
  if (!relevant) return null
  if (line === undefined && rule.newSql) line = input.added.find((l) => rule.newSql!.test(stripComments(l)))
  return line === undefined ? {} : { line }
}

/** A column token found in a select item, with the item's `AS` alias (the
 *  output name) when it has one, and the trimmed line it came from. */
export interface SelectItemColumn {
  column: string
  alias?: string
  line: string
}

/** Split on commas outside parentheses (one entry per select item). Callers
 *  blank string literals first (`stripLiterals`), so a comma inside one never splits. */
function topLevelItems(s: string): string[] {
  const items: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "(") depth++
    else if (s[i] === ")") depth = Math.max(0, depth - 1)
    else if (s[i] === "," && depth === 0) {
      items.push(s.slice(start, i))
      start = i + 1
    }
  }
  items.push(s.slice(start))
  return items
}

/**
 * Every column token `tokenRe` finds on a select line (all of them, not just
 * the first), each paired with its item's `AS` alias. The pair matters because
 * PII detection reports OUTPUT names: `c.ssn as tax_ref` exposes `tax_ref`.
 * Tokens inside single-quoted literals are ignored.
 */
export function selectItemColumns(line: string, tokenRe: RegExp): SelectItemColumn[] {
  const global = new RegExp(tokenRe.source, tokenRe.flags.includes("g") ? tokenRe.flags : `${tokenRe.flags}g`)
  const out: SelectItemColumn[] = []
  const seen = new Set<string>()
  // Literals are blanked first: their contents are neither column tokens nor
  // item separators (`email || ',' || phone_number as contact` is one item).
  // Clause text (`from ssn_vault`, `where …`) is not a select list.
  for (const item of topLevelItems(selectListText(stripLiterals(stripComments(line))))) {
    // The alias as the select-list parser reads it: with or without `AS`,
    // quoted (`as "Tax Ref"` → `tax ref`), after any parenthesised expression.
    const alias = itemAlias(item)
    for (const m of item.matchAll(global)) {
      const column = m[1]?.toLowerCase()
      if (!column || seen.has(`${column} ${alias ?? ""}`)) continue
      seen.add(`${column} ${alias ?? ""}`)
      out.push({ column, alias, line: line.trim() })
    }
  }
  return out
}

// One identifier segment: bare, double-quoted or backtick-quoted.
const SEGMENT = String.raw`(?:[A-Za-z_][\w$]*|"[^"]+"|` + "`[^`]+`)"
// A column reference, optionally table-qualified (`c.ssn`, `"c"."ssn"`); group 1 is
// the qualifier's last segment (the table or its alias), group 2 the column.
const COLUMN_REF = String.raw`(?:(?:${SEGMENT}\s*\.\s*)*(${SEGMENT})\s*\.\s*)?(${SEGMENT})`
// Select-item expressions that expose a column RAW: a bare reference, or one only
// cast to a type (`cast(c.ssn as varchar)`, `c.ssn::varchar(20)`).
const RAW_COLUMN_EXPRS = [
  new RegExp(String.raw`^${COLUMN_REF}$`, "i"),
  new RegExp(String.raw`^cast\s*\(\s*${COLUMN_REF}\s+as\s+[\w\s(),]+\)$`, "i"),
  new RegExp(String.raw`^${COLUMN_REF}\s*::\s*\w+(?:\s*\([\d\s,]*\))?$`, "i"),
]
const EXPLICIT_ALIAS = new RegExp(String.raw`^([\s\S]*\S)\s+as\s+(${SEGMENT})$`, "i")
// `expr name`: the expression must end in an identifier, quote or `)`, not an operator.
const IMPLICIT_ALIAS = new RegExp(String.raw`^([\s\S]*[\w$"\x60)\]])\s+(${SEGMENT})$`, "i")
// Trailing words that end an expression rather than name it (`case … end`, `x is null`).
const NOT_AN_ALIAS = new Set(
  "end null true false and or not is in then else when case like ilike between asc desc over filter within as distinct all".split(
    " ",
  ),
)
// Words that end a select list at its own nesting level.
const SELECT_LIST_END =
  /^(from|where|group|order|limit|qualify|having|union|intersect|except|minus|window|into|fetch|offset)\b/i

/** The `group` at `at` is the `within group (…)` of an ordered-set aggregate.
 *  Any run of whitespace (a masked comment is one) may separate the words. */
const withinGroup = (sql: string, at: number) => {
  if (!/^group$/i.test(sql.slice(at, at + 5))) return false
  let after = at + 5
  while (/\s/.test(sql[after] ?? "")) after++
  if (sql[after] !== "(") return false
  let before = at
  while (before > 0 && /\s/.test(sql[before - 1])) before--
  return before < at && /(?:^|[^\w$."`])within$/i.test(sql.slice(Math.max(0, before - 7), before))
}

/** `line` with everything outside a select list blanked: from a clause keyword
 *  (`from`, `where`, …) at a query's own level up to the next `select`. A
 *  keyword inside a call (`extract(day from d)`) does not count. */
function selectListText(line: string): string {
  // Per open parenthesis: whether it opens a subquery, and the outer mode.
  const stack: Array<{ query: boolean; listing: boolean }> = []
  let listing = true
  let query = true
  let out = ""
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (c === "(") {
      stack.push({ query, listing })
      query = /^\s*select\b/i.test(line.slice(i + 1, i + 40))
      if (query) listing = false
    } else if (c === ")") {
      const outer = stack.pop()
      if (outer) ({ query, listing } = outer)
    } else if (query && !isWordChar(line[i - 1])) {
      if (/^select\b/i.test(line.slice(i, i + 7))) listing = true
      else if (SELECT_LIST_END.test(line.slice(i, i + 10)) && !withinGroup(line, i)) listing = false
    }
    out += listing || c === "(" || c === ")" ? c : c === "\n" ? c : " "
  }
  return out
}

const unquote = (s: string) => s.replace(/^["`]|["`]$/g, "").toLowerCase()

/** Scope key of the model's outermost query. No identifier unquotes to it, so a
 *  CTE named `final` (the dbt style guide's last CTE) keeps its own scope. */
export const ROOT_SCOPE = "\u0000root"

/** One item of a select list, located in its query scope. */
export interface SelectItem {
  /** Output name: the alias (with or without `AS`) or a bare column's own name. */
  name?: string
  /** The column the item exposes RAW (bare or qualified reference, or only cast). */
  rawColumn?: string
  /** The qualifier of `rawColumn` (`c` in `c.ssn`): a FROM/JOIN alias or table name. */
  rawQualifier?: string
  /** Whitespace-normalised item text, for comparing one item across base and head. */
  text: string
  /** As `text`, with string-literal contents kept: `regexp_replace(ssn, '\\d', '*')`
   *  and `regexp_replace(ssn, '^$', '*')` differ here. */
  exact: string
  /** For an item that is not a raw column, every column reference its expression
   *  reads (outside `over (…)`, `filter (…)` and `within group (…)`). */
  reads?: Array<{ qualifier?: string; column: string }>
  /** The item is a constant (literals, numbers, `null`/`true`/`false`, casts of them). */
  constant?: boolean
  /** `ROOT_SCOPE` for the outermost query, the CTE name for a CTE body, and for a
   *  nested query `<parent>><alias>` or, without one, `<parent>>sub<n>`. */
  scope: string
  /** Which `UNION`/`INTERSECT`/`EXCEPT` branch of its scope (0 for the first select). */
  branch: number
  /** Position in its select list. */
  position: number
  /** 1-based first and last source lines the item spans. */
  startLine: number
  endLine: number
}

/**
 * Blank comments, Jinja tags and string-literal contents to spaces, and Jinja
 * expressions to `_`, keeping every offset in place so positions still map to
 * source lines (count lines in the original SQL: a Jinja expression's newlines
 * are masked too, so `{{ ref('a',\n v=2) }}` stays one token). One
 * left-to-right pass, so `--` inside a literal or a double-quoted identifier,
 * or a quote inside a comment, is not misread.
 */
const MASKED_TOKEN = /\{#[\s\S]*?#\}|\{%[\s\S]*?%\}|\{\{[\s\S]*?\}\}|\/\*[\s\S]*?\*\/|--[^\n]*|'(?:[^']|'')*'|"(?:[^"]|"")*"/g
function maskSql(sql: string, keepLiterals = false): string {
  return sql.replace(MASKED_TOKEN, (m) => {
    if (m.startsWith('"')) return m
    if (m.startsWith("{{")) return "_".repeat(m.length)
    if (m.startsWith("'")) return keepLiterals ? m : `'${m.slice(1, -1).replace(/[^\n]/g, " ")}'`
    return m.replace(/[^\n]/g, " ")
  })
}

const isWordChar = (c: string | undefined) => !!c && /[\w$."`]/.test(c)

// Whitespace and dot spacing collapse only outside string literals, whose
// spacing can change what an expression does (`'[0-9] *'` vs `'[0-9]  *'`).
const NORMALIZE_STEPS: Array<[RegExp, (group?: string) => string]> = [
  [/'(?:[^']|'')*'|\s+/g, () => " "],
  [/'(?:[^']|'')*'|\(\s+/g, () => "("],
  [/'(?:[^']|'')*'|\s+([),])/g, (close) => close!],
  [/'(?:[^']|'')*'|\s*\.\s*/g, () => "."],
]
const normalizeItem = (raw: string) =>
  NORMALIZE_STEPS.reduce(
    (s, [re, to]) => s.replace(re, (m: string, group?: string) => (m.startsWith("'") ? m : to(group))),
    raw,
  ).trim()

// Words in an expression that are syntax, never a column.
const EXPR_KEYWORDS = new Set(
  "and or not is null true false case when then else end as in like ilike rlike regexp similar escape between distinct all any some exists over partition by order asc desc nulls filter within group interval from for collate both leading trailing using separator cast try_cast".split(
    " ",
  ),
)
// A typed literal (`date '2024-01-01'`, `timestamp '…'`, `interval '1 day'`,
// BigQuery `interval 1 day`): its type and unit words are part of the constant,
// not columns.
const TYPED_LITERAL =
  /(?<![\w$."`])(?:(?:date|time|timestamp(?:_[nlt]tz|tz)?|datetime)\s*'(?:[^']|'')*'|interval\s*(?:'(?:[^']|'')*'|[+-]?\d+(?:\.\d+)?)(?:\s+(?:year|quarter|month|week|day|hour|minute|second|millisecond|microsecond)s?\b)?)/gi
const COLUMN_TOKEN = new RegExp(String.raw`(?<![\w$."\x60])${COLUMN_REF}(?![\w$"\x60])(\s*\()?`, "gi")

// Skipped text is blanked, not cut, so offsets stay those of the expression.
const blank = (m: string) => " ".repeat(m.length)

/** `expr` with its literals and its row clauses blanked, and where each clause
 *  was (`start` to `end`, from after the call's `)`). A row clause is the
 *  `over (…)`, `filter (…)` or `within group (…)` right after a call's `)`: it
 *  partitions, orders or filters rows. `filter(arr, x -> …)` without a call
 *  before it is an array function. */
function withoutRowClauses(expr: string): { text: string; clauses: Array<[number, number]> } {
  let text = expr.replace(TYPED_LITERAL, blank).replace(/'(?:[^']|'')*'/g, blank)
  const clauses: Array<[number, number]> = []
  const clause = /\)\s*(?:over|filter|within\s+group)\s*\(/i
  for (let m = clause.exec(text); m; m = clause.exec(text)) {
    const close = closingParen(text, m.index + m[0].length - 1)
    clauses.push([m.index + 1, close + 1])
    text = text.slice(0, m.index + 1) + blank(text.slice(m.index + 1, close + 1)) + text.slice(close + 1)
  }
  return { text, clauses }
}

// Words of a window frame, which are syntax inside a row clause.
const FRAME_KEYWORDS = new Set("rows range groups unbounded preceding following current row exclude ties no others where select to year quarter month week day hour minute second epoch collate current_date current_time current_timestamp".split(" "))

/** The columns inside an expression's row clauses (`c.id` in
 *  `over (partition by c.id)`), each with its span in `expr`. */
function rowClauseReads(expr: string): Array<{ qualifier?: string; column: string; start: number; end: number }> {
  const literalsBlanked = expr.replace(TYPED_LITERAL, blank).replace(/'(?:[^']|'')*'/g, blank)
  return withoutRowClauses(expr).clauses.flatMap(([from, to]) =>
    columnTokens(literalsBlanked.slice(from, to))
      .filter((read) => read.qualifier !== undefined || !FRAME_KEYWORDS.has(read.column))
      .map((read) => ({ ...read, start: from + read.start, end: from + read.end })),
  )
}

/** The column references in `e` (literals already blanked): function names,
 *  keywords and cast/`::` target types are skipped. */
function columnTokens(masked: string): Array<{ qualifier?: string; column: string; start: number; end: number }> {
  const e = masked
    .replace(/\bnulls\s+(?:first|last)\b|\bat\s+time\s+zone\b|\b(?:respect|ignore)\s+nulls\b/gi, blank)
    .replace(/::\s*\w+(?:\s*\([\d\s,]*\))?/g, blank)
    .replace(/\bas\s+\w+(?:\s+\w+)*?(?:\s*\([\d\s,]*\))?\s*(?=\))/gi, blank)
  const out: Array<{ qualifier?: string; column: string; start: number; end: number }> = []
  for (const m of e.matchAll(COLUMN_TOKEN)) {
    if (m[3]) continue // a function call
    const column = unquote(m[2])
    // A bare keyword is syntax; a quoted or qualified one is a column.
    if (!m[1] && !/^["\x60]/.test(m[2]) && EXPR_KEYWORDS.has(column)) continue
    const span = { start: m.index, end: m.index + m[0].length }
    out.push(m[1] ? { qualifier: unquote(m[1]), column, ...span } : { column, ...span })
  }
  return out
}

/** The column references an expression reads, from masked SQL: function names,
 *  keywords, cast/`::` target types and the clauses that only partition, order
 *  or filter rows (`over (…)`, `filter (…)`, `within group (…)` right after a
 *  call's `)`) are skipped. A word that is only sometimes a keyword (`first`,
 *  `time`, `row`) counts as a column unless it is in its keyword phrase. Each
 *  read carries its offsets in `expr` (`start` to `end`). The skipped row
 *  clauses are still part of a computed column's `lineage` text, with each
 *  column in them replaced by what it reads (see `rowClauseReads`). */
function columnReadSpans(expr: string): Array<{ qualifier?: string; column: string; start: number; end: number }> {
  return columnTokens(withoutRowClauses(expr).text)
}
const columnReads = (expr: string) =>
  columnReadSpans(expr).map(({ qualifier, column }) => (qualifier === undefined ? { column } : { qualifier, column }))

/** A select item's expression and its alias (`AS` or implicit), if any. */
function splitAlias(text: string): { expr: string; alias?: string } {
  const explicit = EXPLICIT_ALIAS.exec(text)
  if (explicit) return { expr: explicit[1], alias: explicit[2] }
  const implicit = IMPLICIT_ALIAS.exec(text)
  if (implicit && !NOT_AN_ALIAS.has(unquote(implicit[2]))) return { expr: implicit[1], alias: implicit[2] }
  return { expr: text }
}

/** A select item's output alias, unquoted and lowercased, when it has one. */
function itemAlias(item: string): string | undefined {
  const { alias } = splitAlias(normalizeItem(item))
  return alias ? unquote(alias) : undefined
}

/** Only literals, numbers, `null`/`true`/`false` and casts of them. */
function isConstant(expr: string): boolean {
  const rest = expr
    .replace(TYPED_LITERAL, " ")
    .replace(/'(?:[^']|'')*'/g, " ")
    .replace(/::\s*\w+(?:\s*\([\d\s,]*\))?/g, " ")
    .replace(/\bas\s+\w+(?:\s+\w+)*?(?:\s*\([\d\s,]*\))?\s*(?=\))/gi, " ")
    .replace(/\b(?:null|true|false|cast)\b/gi, " ")
  return /^[\s\d.+\-*/(),]*$/.test(rest)
}

function describeItem(
  raw: string,
): Pick<SelectItem, "name" | "rawColumn" | "rawQualifier" | "text" | "reads" | "constant"> {
  const text = normalizeItem(raw)
  const { expr, alias } = splitAlias(text)
  const matched = RAW_COLUMN_EXPRS.map((re) => re.exec(expr)).find(Boolean)
  // A bare `null` / `true` / `false` (or a cast of one) is a constant, not a column.
  const ref = matched && !matched[1] && /^(?:null|true|false)$/i.test(matched[2]) ? undefined : matched
  const rawColumn = ref ? unquote(ref[2]) : undefined
  const rawQualifier = ref?.[1] ? unquote(ref[1]) : undefined
  const name = alias ? unquote(alias) : rawColumn
  if (ref) return { name, rawColumn, rawQualifier, text }
  return { name, text, reads: columnReads(expr), constant: isConstant(expr) }
}

// Words that end a FROM clause's table list at its own nesting level.
const FROM_LIST_END = /^(where|group|order|limit|qualify|having|union|intersect|except|minus|window|fetch|offset|on|using)\b/i
const SET_OPERATOR = /^(union|intersect|except|minus)\b/i
// Words after a FROM/JOIN source that are not its alias.
const NOT_A_SOURCE_ALIAS = new Set(
  "on using where join left right inner outer full cross natural group order limit qualify having union intersect except minus window fetch offset lateral pivot unpivot tablesample sample for at before changes match_recognize with".split(
    " ",
  ),
)

/** One FROM/JOIN source of a select: a table (its full relation name, every
 *  segment unquoted and lowercased), a CTE, or a FROM subquery (named by its
 *  scope), with the alias it is read under. */
interface Source {
  name: string
  /** A schema-qualified table's last segment, which a column qualifier names it by. */
  short?: string
  alias?: string
  /** A table's relation exactly as the SQL writes it (Jinja and quoting kept). */
  text?: string
}

interface ParsedSelects {
  items: SelectItem[]
  /** Per `scope#branch`, the sources its FROM / JOIN clauses read. */
  sources: Map<string, Source[]>
  /** Per `scope#branch`, the masked text of its FROM/JOIN source list: table
   *  names, aliases and table-function or `pivot`/`unpivot` arguments, without
   *  the bodies of FROM subqueries and without join conditions. */
  sourceText: Map<string, string>
  /** As `sourceText`, with Jinja expressions, literals and quoted identifiers as
   *  written (`ref('a')` and `ref('b')` differ) and words lowercased, for telling
   *  whether a select's sources changed between base and head. */
  sourceExact: Map<string, string>
  /** Per `scope#branch`, the columns its `using (…)` joins merge, or `"all"`
   *  for a `natural` join: such a column takes values from every joined source. */
  merged: Map<string, Set<string> | "all">
  /** `scope#branch` selects with a source the parser could not name: a
   *  parenthesised join, a Jinja expression other than `ref`/`source`/`this`, a
   *  comma-joined source after a join condition, or no source at all in a
   *  select that holds a Jinja expression (which may be its FROM). */
  unknownSources: Set<string>
  /** Nested queries that are the operand of `in`, `exists`, `any`, `some` or
   *  `all`: their rows decide a condition and never reach an output. */
  predicates: Set<string>
  /** The SQL is not, as a whole, CTEs and queries of the form `select … from …`
   *  joined by set operators, with names the parser can follow. Anything else
   *  is unmodelled: a `select` that does not open its query (`from c select
   *  x`, `|>`, two Jinja alternatives of one body), a CTE or a final query with
   *  no `select` (`table c`, `values`, a macro), a set operator not followed by
   *  a select (`union all by name`, `corresponding`), a parenthesised
   *  set-operation branch, a `with` inside parentheses, a column list on a CTE
   *  or on a CTE/subquery alias (`a (x, y) as (…)`, `from c as t(x)`), a CTE
   *  defined twice or named through Jinja, a select list that stops at a
   *  clause word used as a column (`select topic, offset, ssn from …`), or a
   *  statement other than one query. */
  unmodelled: boolean
  /** The select items themselves may be wrong: quoting the masker may have
   *  misread, because Jinja or the warehouse lexes the text differently: a
   *  literal spanning lines, an unpaired quote, a backslash before a quote, a
   *  `#`, `//` or `$$`, a block comment inside a block comment, Jinja
   *  delimiters inside a SQL comment or a literal (Jinja renders before SQL is
   *  read), a quoted identifier holding a parenthesis; or a select prefix it does
   *  not strip (`distinct top 10`, `as struct`) became part of the first item,
   *  or an item was split inside `[…]` / `{…}`. */
  misread: boolean
  /** Items holding a Jinja expression that may stand for a raw column or a
   *  column list: an item without an alias, or one whose expression is not a
   *  macro call (`{{ col }} as x`). */
  jinjaItems: Set<SelectItem>
  /** Per item, the text of its Jinja macro calls that are not masking calls
   *  (`{{ dbt.safe_cast("ssn", "varchar") }}`): a column they name may come
   *  out raw. */
  jinjaCalls: Map<SelectItem, string>
  /** Offsets `[start, stop)` of every FROM/JOIN source segment (as `sourceText`). */
  sourceRanges: Array<[number, number]>
  /** Per nested query, the offset of the `(` that opens it. */
  scopeOpen: Map<string, number>
  /** Per nested query, the scope it is nested in. */
  scopeParent: Map<string, string>
  /** Per CTE and nested query, its body as written (comments blanked). */
  scopeBody: Map<string, string>
  /** The final query as written, from its first `select` (comments blanked). */
  rootBody: string
}

/** Offset of the `)` closing the `(` at `open` in masked SQL, or the end. */
function closingParen(s: string, open: number): number {
  let depth = 0
  for (let i = open; i < s.length; i++) {
    if (s[i] === "(") depth++
    else if (s[i] === ")" && --depth === 0) return i
  }
  return s.length
}

function parseSelects(sql: string): ParsedSelects {
  const s = maskSql(sql)
  const withLiterals = maskSql(sql, true)
  const lineStarts = [0]
  for (let i = 0; i < sql.length; i++) if (sql[i] === "\n") lineStarts.push(i + 1)
  const lineOf = (offset: number) => {
    let lo = 0
    let hi = lineStarts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (lineStarts[mid] <= offset) lo = mid
      else hi = mid - 1
    }
    return lo + 1
  }
  const items: SelectItem[] = []
  const sources = new Map<string, Source[]>()
  const sourceText = new Map<string, string>()
  const sourceExact = new Map<string, string>()
  const merged = new Map<string, Set<string> | "all">()
  // Comments and Jinja statements blanked, everything else as written (offsets kept).
  const exactView = sql.replace(MASKED_TOKEN, (m) => (/^(?:\{\{|'|")/.test(m) ? m : m.replace(/[^\n]/g, " ")))
  const unknownSources = new Set<string>()
  const predicates = new Set<string>()
  const jinjaItems = new Set<SelectItem>()
  const jinjaCalls = new Map<SelectItem, string>()
  const sourceRanges: Array<[number, number]> = []
  const cteNames = new Set<string>()
  const lexedApart = (m: string) => {
    // A literal spanning lines, or holding Jinja comment or statement delimiters.
    if (m.startsWith("'")) return m.includes("\n") || /\{[#%]|[#%]\}/.test(m)
    // A SQL comment holding Jinja (rendered first), or another block comment (nested in some engines).
    if (m.startsWith("--") || m.startsWith("/*")) return /\{[#%{]|[#%}]\}/.test(m) || m.indexOf("/*", 2) >= 0
    return false
  }
  let misread =
    (sql.match(MASKED_TOKEN) ?? []).some(lexedApart) ||
    (s.match(/'/g)?.length ?? 0) % 2 === 1 ||
    s.includes("#") ||
    s.includes("//") ||
    sql.includes("$$") ||
    sql.includes("\\'") ||
    (s.match(/"(?:[^"]|"")*"|\x60[^\x60]*\x60/g) ?? []).some((quoted) => /[()]/.test(quoted))
  // One query only: a DDL/DML wrapper or a second statement is not a model.
  // A set operator is followed by its next select (not `by name`, `table c`).
  let unmodelled =
    /^[\s_]*(?:create|insert|merge|update|delete|alter|drop)\b/i.test(s) ||
    /;\s*\S/.test(s) ||
    s.includes("|>") ||
    /(?<![\w$."\x60*])(?:union|intersect|except|minus)\b(?!\s+(?:all\s+|distinct\s+)?(?:select\b|\())(?!\s*\()/i.test(s)
  const scopeOpen = new Map<string, number>()
  const scopeParent = new Map<string, string>()
  const scopeBody = new Map<string, string>()
  // Where the final query's first `select` starts.
  let rootOpen: number | undefined
  const selectScopes = new Set<string>()
  // The scope each nested query's `(` opens, so a FROM subquery is a named source.
  const parenScope = new Map<number, string>()
  // Each select's scope, branch and the offset its select list ends at.
  const selects: Array<{ scope: string; branch: number; start: number; end: number }> = []
  const scopes: string[] = [ROOT_SCOPE]
  const branches = new Map<string, number>()
  // `name as (`, or `name (col, …) as (`: a column list still names the CTE, whose
  // outputs then keep the body's own names (so a renamed column resolves to nothing).
  const cteHead = new RegExp(
    String.raw`(${SEGMENT})\s*(\([^()]*\)\s*)?\s+as\s*(?:(?:not\s+)?materialized\s*)?$`,
    "i",
  )
  const tableRef = new RegExp(String.raw`^\s*((?:${SEGMENT}\s*\.\s*)*${SEGMENT})`, "i")
  // A nested query is keyed by the alias after its `)` (`(select …) s`,
  // `(select …) as n`), else numbered within its parent, so a subquery added
  // elsewhere does not rename it between base and head.
  const nestedKeys = new Set<string>()
  const nestedCount = new Map<string, number>()
  const subAlias = new RegExp(String.raw`^\s+(?:as\s+)?(${SEGMENT})`, "i")
  const nestedKey = (parent: string, open: number) => {
    const close = closingParen(s, open)
    const alias = subAlias.exec(s.slice(close + 1, close + 200))?.[1]
    const named =
      alias && !NOT_A_SOURCE_ALIAS.has(unquote(alias)) && !NOT_AN_ALIAS.has(unquote(alias)) && !SELECT_LIST_END.test(alias)
        ? `${parent}>${unquote(alias)}` : undefined
    let key = named
    if (!key || nestedKeys.has(key)) {
      // Numbered within the parent, skipping any key already taken (a numbered
      // key can equal one another scope numbered under the same alias).
      let n = nestedCount.get(parent) ?? 0
      do key = `${named ?? parent}>sub${++n}`
      while (nestedKeys.has(key))
      nestedCount.set(parent, n)
    }
    nestedKeys.add(key)
    return key
  }
  // A `from` of the same select after `at`: at its nesting level, before a set
  // operator or the end of the query (`is distinct from` is not one).
  const fromAhead = (at: number) => {
    let depth = 0
    for (let j = at; j < s.length; j++) {
      const d = s[j]
      if (d === "(") depth++
      else if (d === ")") {
        if (--depth < 0) return false
      } else if (d === ";" && depth === 0) return false
      else if (depth === 0 && !isWordChar(s[j - 1])) {
        if (SET_OPERATOR.test(s.slice(j, j + 10))) return false
        if (/^from\b/i.test(s.slice(j, j + 5)) && !/\bdistinct\s+$/i.test(s.slice(Math.max(0, j - 12), j))) return true
      }
    }
    return false
  }
  // The word that ends before `at`, across any white space (a masked comment is white space).
  const wordBefore = (at: number) => {
    let stop = at
    while (stop > 0 && /\s/.test(s[stop - 1])) stop--
    let from = stop
    while (from > 0 && /[\w$]/.test(s[from - 1])) from--
    return s.slice(from, stop).toLowerCase()
  }
  // The last 40 characters before `at`, each run of white space as one space.
  const textBefore = (at: number) => {
    let out = ""
    for (let j = at - 1; j >= 0 && out.length < 40; j--) {
      const blank = /\s/.test(s[j])
      if (!blank || !out.startsWith(" ")) out = (blank ? " " : s[j]) + out
    }
    return out
  }
  // A set operator is the next word at or after `at`.
  const setOperatorAt = (at: number) => {
    let j = at
    while (j < s.length && /\s/.test(s[j])) j++
    return SET_OPERATOR.test(s.slice(j, j + 10))
  }
  // The text before `at` ends where a query can start: nothing, only Jinja
  // (masked to `_`), `(`, or the `)` that closes the CTE list.
  const opensQuery = (at: number) => {
    let j = at - 1
    while (j >= 0 && /\s/.test(s[j])) j--
    return j < 0 || s[j] === "(" || s[j] === ")" || (s[j] === "_" && /^[\s_]*$/.test(s.slice(0, j)))
  }
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === "(") {
      const parent = scopes[scopes.length - 1]
      const cte = cteHead.exec(s.slice(Math.max(0, i - 200), i))
      // A CTE body is named by its CTE; a nested query gets its own scope; any
      // other parenthesis (a call, a grouping) stays in its parent's scope.
      if (/^\s*with\b/i.test(s.slice(i + 1, i + 50))) unmodelled = true
      if (cte && !/^as$/i.test(cte[1])) {
        const name = unquote(cte[1])
        scopes.push(name)
        scopeBody.set(name, exactView.slice(i + 1, closingParen(s, i)))
        // A column list, a second definition (Jinja alternatives), or a name
        // that came out of Jinja or collides with a nested query's key.
        if (cte[2] || cteNames.has(name) || name.includes(">") || /_{4,}|\{/.test(name)) unmodelled = true
        cteNames.add(name)
      } else if (/^[\s(]*select\b/i.test(s.slice(i + 1, i + 200))) {
        scopes.push(nestedKey(parent, i))
        parenScope.set(i, scopes[scopes.length - 1])
        scopeOpen.set(scopes[scopes.length - 1], i)
        scopeParent.set(scopes[scopes.length - 1], parent)
        scopeBody.set(scopes[scopes.length - 1], exactView.slice(i + 1, closingParen(s, i)))
        // The words before the parenthesis, with white space (a comment is
        // blanked to spaces) collapsed, however long it runs.
        const before = textBefore(i)
        const setOperand = /\b(?:union|intersect|except|minus)(?:\s+all|\s+distinct)?\s*$/i.test(before)
        if (
          /(?:^|[^\w$."\x60])(?:in|exists|any|some)\s*$/i.test(before) ||
          // `union all (…)` is a branch and `select all (…)` a scalar subquery.
          (/(?:^|[^\w$."\x60])all\s*$/i.test(before) && !setOperand && !/\bselect\s+all\s*$/i.test(before))
        )
          predicates.add(scopes[scopes.length - 1])
        // A parenthesised set-operation branch: its select is not a numbered
        // branch. One that opens the operation stands where a query starts:
        // after `(`, the `)` of the CTE list, or nothing but Jinja. Anywhere
        // else (`select (select …) union …`, `where x = (select …) union …`,
        // `from (select …) union …`) the parenthesis ends a branch as a scalar
        // or FROM subquery.
        else if (setOperand || (opensQuery(i) && setOperatorAt(closingParen(s, i) + 1))) unmodelled = true
      } else scopes.push(parent)
      continue
    }
    if (c === ")") {
      if (scopes.length > 1) scopes.pop()
      continue
    }
    if ((c !== "s" && c !== "S") || isWordChar(s[i - 1]) || !/^select\b/i.test(s.slice(i, i + 7))) continue
    const scope = scopes[scopes.length - 1]
    selectScopes.add(scope)
    // A select opens its query: after `(`, the `)` of the CTE list, a set
    // operator, or nothing but Jinja at the start. After anything else (`from
    // c select x`, a second Jinja alternative) the query is not `select … from …`.
    const lead = s.slice(0, i).trimEnd()
    if (
      lead &&
      !/[()]$/.test(lead) &&
      !/(?<![\w$."\x60])(?:union|intersect|except|minus)(?:\s+(?:all|distinct))?$/i.test(lead) &&
      !/^[\s_]*$/.test(lead)
    )
      unmodelled = true
    const branch = branches.get(scope) ?? 0
    branches.set(scope, branch + 1)
    // The list runs from after `select [distinct [on (…)]|all|top n]` to the first
    // clause keyword, `)` or `;` at its own nesting level.
    if (scope === ROOT_SCOPE && rootOpen === undefined) rootOpen = i
    let start = i + 6
    const distinctOn = /^\s+distinct\s+on\s*\(/i.exec(s.slice(start, start + 100))
    if (distinctOn) start = closingParen(s, start + distinctOn[0].length - 1) + 1
    else {
      const prefix = /^\s+(?:(?:distinct|all)\b|top\s+\d+\b)?/i.exec(s.slice(start, start + 100))
      if (prefix) start += prefix[0].length
    }
    if (/^\s*(?:as\s+(?:struct|value)|distinct|all|top|percent|with\s+ties)\b/i.test(s.slice(start, start + 40))) misread = true
    let depth = 0
    let itemStart = start
    let position = 0
    let end = s.length
    const push = (stop: number) => {
      const raw = s.slice(itemStart, stop)
      if (!raw.trim()) return
      const first = itemStart + (raw.length - raw.trimStart().length)
      const last = itemStart + raw.trimEnd().length - 1
      const item: SelectItem = {
        ...describeItem(raw),
        exact: normalizeItem(withLiterals.slice(itemStart, stop)),
        scope,
        branch,
        position: position++,
        startLine: lineOf(first),
        endLine: lineOf(last),
      }
      items.push(item)
      // Split inside `[…]` or `{…}`: the item is a piece of a larger one.
      const count = (ch: string) => raw.split(ch).length - 1
      if (count("[") !== count("]") || count("{") !== count("}")) misread = true
      const source = sql.slice(itemStart, stop)
      // Jinja expressions of the item (masked to `_`, so not ones inside a literal).
      const jinja = [...source.matchAll(/\{\{[\s\S]*?\}\}/g)].filter((m) => s[itemStart + m.index!] === "_")
      if (
        (jinja.length && (!splitAlias(item.text).alias || jinja.some((m) => !m[0].includes("(")))) ||
        // A statement tag in the item (a conditional wrapper or alias, a loop),
        // or an expression glued to a name (`ssn{{ suffix }}`): its text is not its SQL.
        source.includes("{%") ||
        /[\w$]\{\{|\}\}[\w$]/.test(source) ||
        // Jinja left unmasked: it sits in a quoted identifier (`ssn as "{{ col }}"`).
        raw.includes("{{")
      )
        jinjaItems.add(item)
      const calls = jinja.filter((m) => {
        const macro = /([A-Za-z_]\w*)\s*\(/.exec(m[0])?.[1]
        return !!macro && !isMaskingCall(macro)
      })
      if (calls.length) jinjaCalls.set(item, calls.map((m) => m[0]).join(" "))
    }
    for (let j = start; j <= s.length; j++) {
      const d = s[j]
      if (j === s.length || (depth === 0 && (d === ")" || d === ";"))) {
        push(j)
        end = j
        break
      }
      if (d === "(") depth++
      else if (d === ")") depth--
      else if (depth === 0 && d === ",") {
        push(j)
        itemStart = j + 1
      } else if (
        depth === 0 &&
        !isWordChar(s[j - 1]) &&
        SELECT_LIST_END.test(s.slice(j, j + 10)) &&
        // `listagg(x, ',') within group (order by y)` is part of the item.
        !withinGroup(s, j) &&
        // `* except (…)` (BigQuery) is one item, not a set operation.
        !(/^except\b/i.test(s.slice(j, j + 7)) && /\*\s*$/.test(s.slice(itemStart, j)))
      ) {
        // A list that stops at any other clause word while this select still
        // has a FROM ahead stopped at a column named like one (`offset`, `window`).
        if (!/^from\b/i.test(s.slice(j, j + 5)) && !SET_OPERATOR.test(s.slice(j, j + 10)) && fromAhead(j)) unmodelled = true
        push(j)
        end = j
        break
      }
    }
    selects.push({ scope, branch, start, end })
  }
  // Sources read at each select's own level: the table, CTE or subquery after
  // `from`, `join`, or a `,` inside a FROM list, with its alias, up to the end of
  // the select (`)`, `;`, a set operator).
  const aliasRe = new RegExp(String.raw`^\s+(?:as\s+)?(${SEGMENT})`, "i")
  const segmentRe = new RegExp(SEGMENT, "g")
  for (const { scope, branch, start, end } of selects) {
    const key = `${scope}#${branch}`
    const read: Source[] = []
    let inFrom = false
    // Inside a join's `on` / `using` condition: a `,` at this level starts a
    // comma-joined source (`join b on … , lateral flatten(…) f`).
    let inCondition = false
    let depth = 0
    // The source list's own text, one segment per source: from after `from`,
    // `join` or `,` to the next of them or the word that ends the list.
    let text = ""
    let exact = ""
    let segment = -1
    const closeSegment = (stop: number) => {
      if (segment >= 0) {
        const part = s.slice(segment, stop)
        text += ` ${part}`
        exact += ` ${exactView.slice(segment, stop)}`
        // Without the white space around it, so the range holds no line it only touches.
        if (part.trim()) sourceRanges.push([segment + part.length - part.trimStart().length, segment + part.trimEnd().length])
      }
      segment = -1
    }
    let j = end
    for (; j < s.length; j++) {
      const d = s[j]
      if (depth === 0 && (d === ")" || d === ";")) break
      if (d === "(") depth++
      else if (d === ")") depth--
      if (depth !== 0) continue
      const boundary = !isWordChar(s[j - 1])
      if (boundary && SET_OPERATOR.test(s.slice(j, j + 10))) break
      const kw = boundary ? /^(from|join)\b/i.exec(s.slice(j, j + 5)) : null
      if (kw || (inFrom && d === ",")) {
        closeSegment(j)
        const after = j + (kw ? kw[0].length : 1)
        const lead = after + (/^\s*/.exec(s.slice(after, after + 200))?.[0].length ?? 0)
        let name: string | undefined
        let short: string | undefined
        let text: string | undefined
        let rest = lead
        if (s[lead] === "(") {
          // A FROM subquery is a source under its alias; any other parenthesis
          // (a parenthesised join) names no source here.
          name = parenScope.get(lead)
          rest = closingParen(s, lead) + 1
        } else {
          const ref = tableRef.exec(s.slice(after, after + 300))
          if (ref) {
            const segments = [...ref[1].matchAll(segmentRe)].map((m) => m[0])
            const last = segments[segments.length - 1]
            const at = after + ref[0].length - last.length
            // A Jinja `{{ ref('x') }}` is masked to underscores: name it by its source text.
            short = /^_+$/.test(last) ? sql.slice(at, at + last.length).replace(/\s+/g, "").toLowerCase() : unquote(last)
            // A name partly out of Jinja (`stg_{{ src }}`) could be anything, a CTE included.
            if (!/^_+$/.test(last) && /_{4,}|\{/.test(last)) unknownSources.add(key)
            // Database and schema stay part of the identity: `restricted.customers`
            // and `public.customers` are different tables.
            name = [...segments.slice(0, -1).map(unquote), short].join(".")
            rest = after + ref[0].length
            text = sql.slice(rest - ref[1].length, rest)
          }
        }
        if (name) {
          const aliased = aliasRe.exec(s.slice(rest, rest + 200))
          const alias = aliased?.[1]
          const src: Source = short && short !== name ? { name, short } : { name }
          if (text !== undefined) src.text = text
          if (alias && !NOT_A_SOURCE_ALIAS.has(unquote(alias))) {
            src.alias = unquote(alias)
            // `from c as t(x, y)` renames a CTE's or a subquery's columns.
            if ((s[lead] === "(" || cteNames.has(name)) && /^\s*\(/.test(s.slice(rest + aliased![0].length, rest + aliased![0].length + 20)))
              unmodelled = true
          }
          read.push(src)
          // A Jinja source that is not a relation call could name anything, a CTE included.
          if (short?.startsWith("{{") && !/^\{\{[-+]?(?:(?:ref|source)\(|this[-+]?\}\}$)/.test(short)) unknownSources.add(key)
        } else unknownSources.add(key)
        // A FROM subquery's body is its own scope: only its alias belongs to this list.
        segment = s[lead] === "(" && name ? rest : after
        inFrom = true
        j = after - 1
        inCondition = false
      } else if (inCondition && d === ",") {
        // Not read as a source (the resolvers keep their source list): its text
        // counts, and the select reads something unnamed.
        closeSegment(j)
        segment = j + 1
        unknownSources.add(key)
      } else if (boundary && FROM_LIST_END.test(s.slice(j, j + 10))) {
        // `unnest(x) with offset` is part of a source, not the end of the
        // list: what follows it is not read as a source.
        if (inFrom && /^offset\b/i.test(s.slice(j, j + 7)) && wordBefore(j) === "with") unknownSources.add(key)
        const using = (inFrom || inCondition) && /^using\s*\(/i.exec(s.slice(j, j + 40))
        if (using) {
          const open = j + using[0].length - 1
          const cols = merged.get(key) ?? new Set<string>()
          if (cols !== "all") for (const c of s.slice(open + 1, closingParen(s, open)).split(",")) if (c.trim()) cols.add(unquote(c.trim()))
          merged.set(key, cols)
        }
        closeSegment(j)
        inCondition = inFrom || inCondition ? /^(?:on|using)\b/i.test(s.slice(j, j + 6)) : false
        inFrom = false
      }
    }
    closeSegment(j)
    // No source parsed, yet a Jinja expression in the select: it may hold the FROM.
    if (!read.length && /(?<![\w$])_{4,}(?![\w$])/.test(s.slice(start, j))) unknownSources.add(key)
    sources.set(key, read)
    sourceText.set(key, text)
    sourceExact.set(
      key,
      exact
        .replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|[^'"]+/g, (m) => (/^['"]/.test(m) ? m : m.toLowerCase().replace(/\s+/g, " ")))
        .trim(),
    )
    // `natural join` merges every same-named column of its sources.
    if (/(?<![\w$."\x60])natural\b/i.test(text)) merged.set(key, "all")
  }
  // Every CTE and the final query hold a select (not `table c`, `values`, a macro).
  if (!selectScopes.has(ROOT_SCOPE) || [...cteNames].some((name) => !selectScopes.has(name))) unmodelled = true
  return { items, sources, sourceText, sourceExact, merged, unknownSources, predicates, unmodelled, misread, jinjaItems, jinjaCalls, sourceRanges, scopeOpen, scopeParent, scopeBody, rootBody: rootOpen === undefined ? "" : exactView.slice(rootOpen) }
}

/**
 * Every select list in `sql`, item by item, with the query scope each belongs
 * to. Scope is what separates a CTE's `ssn as contact` from the final select's
 * `email as contact`: only `ROOT_SCOPE` items are the model's output. Items are
 * parsed across lines, so a multi-line expression or alias is one item.
 */
export function selectItems(sql: string): SelectItem[] {
  return parseSelects(sql).items
}

/**
 * Per select (`scope`, `branch`), the text of every FROM/JOIN source it reads
 * (`ParsedSelects.sourceExact`), followed through the CTEs and FROM subqueries
 * it reads, so a table swapped upstream changes it too. `undefined` when any
 * select on the way has a source the parser could not name: such sources can
 * never be shown unchanged.
 */
export function selectSources(sql: string): (scope: string, branch: number) => string | undefined {
  const { sourceExact, sources, unknownSources } = parseSelects(sql)
  const branchesOf = new Map<string, string[]>()
  for (const key of sourceExact.keys()) {
    const scope = key.slice(0, key.lastIndexOf("#"))
    branchesOf.set(scope, [...(branchesOf.get(scope) ?? []), key])
  }
  return (scope, branch) => {
    const parts: string[] = []
    const seen = new Set<string>()
    const walk = (key: string): boolean => {
      if (seen.has(key)) return true
      seen.add(key)
      if (unknownSources.has(key) || !sourceExact.has(key)) return false
      parts.push(`${key}\u0000${sourceExact.get(key)}`)
      return (sources.get(key) ?? []).every((src) => (branchesOf.get(src.name) ?? []).every(walk))
    }
    return walk(`${scope}#${branch}`) ? parts.join("\u0001") : undefined
  }
}

const STAR = new RegExp(String.raw`^(?:${SEGMENT}\.)*\*$`)
/** A `*` with modifiers (`* exclude (a)`, `c.* replace (…)`, `* like 'e%'`). */
const STAR_PREFIX = new RegExp(String.raw`^(?:${SEGMENT}\.)*\*`)

/** The model's final output, as `finalOutputs` resolves it. */
export interface FinalOutputs {
  /**
   * Per output name of the model (its FINAL projection, never a CTE's or a
   * nested query's own aliases), the source columns it exposes RAW under that
   * name, each as `source.column` where the source is the table (its full
   * relation name as written) the column is read from: `c.ssn as tax_ref` with
   * `customers c` → `tax_ref: {customers.ssn}`, so the same column name from
   * another table (`s.ssn` with `spouses s`, or `restricted.customers` vs
   * `public.customers`) is a different exposure. A qualifier resolves
   * through its own FROM/JOIN source only; a column read from a CTE or a FROM
   * subquery takes that scope's exposure for it (masked there → nothing raw), and
   * `*` over them takes all of theirs. An unqualified column resolves through the
   * CTEs/subqueries that output it, else the single table read (several tables →
   * one combined `a|b.column` ref). A qualifier that matches no source gets a ref
   * that matches nothing on the other side. A later set-operation branch takes the
   * first branch's name at the same position. An item that wraps the column in any
   * other function or expression (`sha2(c.ssn)`, `left(c.ssn, 4)`, `case …`,
   * `a || b`) exposes nothing raw and is left out.
   */
  raw: Map<string, Set<string>>
  /** Every output name the final projection resolves. */
  names: Set<string>
  /** The final projection has a plain `*`, so it also passes through unnamed columns. */
  passthrough: boolean
  /** The `source.column` refs the final projection's plain `*` items expose raw
   *  for a column they pass through unnamed (`select * from customers` →
   *  `ssn: {customers.ssn}`; a CTE that masks it → none). */
  starRaw: (column: string) => Set<string>
  /** The database/schema prefix of every table the SQL reads (`""` for an
   *  unqualified one), for `refCovered`'s environment check. */
  prefixes: Set<string>
  /** Per output name, how each item computing it is computed, following columns
   *  and never naming a CTE, subquery, alias or qualifier: per computed item, its
   *  expression (string literals as written) with each column it reads replaced
   *  by the records of that column (for a CTE or subquery column, its own
   *  `lineage`, through a plain `*` the source column the `*` passes on; for a
   *  table column, the column read as is), paired with the `source.column` refs
   *  it reads (`lineageCovered` compares them); a column read as is keeps the
   *  records of what it reads. A record also carries the full refs of each
   *  column read, in reading order (its slots), so two tables with one name in
   *  different schemas cannot change places unnoticed; text inside `over (…)`,
   *  `filter (…)` and `within group (…)` counts as written, without qualifiers
   *  that name a source. Qualifying a column, another column, a filter, a
   *  `*` wrapper or a new name for that CTE leaves it unchanged; unmasking the
   *  column there (`md5(ssn) as ssn` → `ssn`), or moving `md5(…)` to another
   *  table's column, does not. */
  lineage: Map<string, Set<string>>
  /** Per output name, every `source.column` ref its value is computed from, raw
   *  or not, resolved like `raw` (`lower(s.ssn) as email` with `spouses s` →
   *  `email: {spouses.ssn}`; through a CTE, what that CTE's column reads). */
  reads: Map<string, Set<string>>
  /** The `lineage` records of later UNION branch items whose output name cannot
   *  be told (past a `*` whose columns are unknown): such an item may compute
   *  any output. */
  unmapped: Set<string>
  /** Per CTE and nested query the SQL defines (a CTE's name, a nested query's
   *  scope key), a digest of its body:
   *  `lineageCovered` tells a read moved to another of them (new) from an
   *  edit to the one it read (not a change by itself). */
  bodies: Map<string, string>
  /** Per body digest, the body's text as digested (see `pathMoved`). */
  bodyTexts: Map<string, string>
  /** The final query's text, digested the same way. */
  rootText: string
  /** The final query is a UNION with a `*` whose columns cannot be placed (in a
   *  later branch, or over a table in the first): its branches' columns
   *  cannot be matched by name. */
  unionStar: boolean
  /** How many UNION branches the final query has (1 without a set operator). */
  unionBranches: number
  /** The SQL is in a shape the parser does not follow (see
   *  `ParsedSelects.unmodelled`, `misread` and `unknownSources`): its outputs
   *  may be incomplete. */
  unfollowed: boolean
  /** The final projection's output names in column order, with a `*` (plain,
   *  qualified, or with `exclude` / `except` / `replace` / `rename`) expanded
   *  over CTEs and subqueries whose columns are all known; `undefined` for an
   *  unnamed column. The whole list is `undefined` when it cannot be told: a
   *  `*` over a table, a `ref()` or an unknown layout, or a query the parser
   *  does not model. A source it cannot name (`(values …) m(id, label)`) does
   *  not matter when the projection names its columns. */
  columns?: Array<string | undefined>
}

interface ScopeOutputs
  extends Omit<
    FinalOutputs,
    "passthrough" | "starRaw" | "prefixes" | "bodies" | "bodyTexts" | "rootText" | "unfollowed" | "unionStar" | "unionBranches" | "columns"
  > {
  /** `*` items, whose columns pass through unnamed (`select * from customers`). */
  stars: Array<{ branch: number; qualifier?: string }>
  /** The output names in column order (`undefined` for an unnamed one), when
   *  every column is known: no `*` over a table, a `ref()` or a scope whose
   *  columns are themselves not all known. */
  layout?: Array<string | undefined>
}

let unresolvedRefs = 0

const splitRef = (ref: string) => {
  const dot = ref.lastIndexOf(".")
  return { tables: ref.slice(0, dot).split("|"), column: ref.slice(dot + 1) }
}

/** A table name split into its database/schema prefix and its unqualified name. A Jinja
 *  `{{ ref(…) }}` name has no prefix. */
function splitTable(table: string): { prefix: string; name: string } {
  const dot = table.startsWith("{{") ? -1 : table.lastIndexOf(".")
  return dot < 0 ? { prefix: "", name: table } : { prefix: table.slice(0, dot), name: table.slice(dot + 1) }
}

/** The database/schema prefixes the base's SQL reads tables under: `sameTable`
 *  asks only whether the base already read tables under the head's prefix. */
export interface RelationPrefixes {
  base: Set<string>
  /** The compiled table's unqualified name may differ by prefix as an environment
   *  change: the RAW (uncompiled) model code reads it the same way on both
   *  sides (`rawRelationsMatch`). Without it, a prefix difference is always a
   *  different table. */
  sameRelation?: (table: string) => boolean
}

/** Whether a prefix difference is an environment change (`same`), a change in
 *  the model's code (`different`), or cannot be told from the raw code. */
export type RelationMatch = "same" | "different" | "unknown"

/** A relation as the raw code writes it, for comparing two sides: a Jinja call
 *  without white space, its strings in one quote style (`{{ ref("a") }}` =
 *  `{{ref('a')}}`), a quoted identifier as spelled (`"Customers"` is not
 *  `"customers"`), and anything else lowercased without white space. */
function normalizeRelation(text: string): string {
  return text.replace(/\{\{[\s\S]*?\}\}|"(?:[^"]|"")*"|`[^`]*`|[^{"`]+/g, (m) => {
    if (m.startsWith('"') || m.startsWith("`")) return m
    if (!m.startsWith("{{")) return m.replace(/\s+/g, "").toLowerCase()
    const call = m.replace(/^\{\{[-+]?/, "").replace(/[-+]?\}\}$/, "")
    const flat = call.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|\s+/g, (t) =>
      t.startsWith("'") || t.startsWith('"') ? `'${t.slice(1, -1)}'` : "",
    )
    // `version=2` is spelled `v=2` too.
    return `{{${flat.replace(/'[^']*'|(?<![\w$])version=/g, (t) => (t.startsWith("'") ? t : "v="))}}}`
  })
}

/** A normalised relation's unqualified table name, lowercased to compare with a compiled
 *  name: the last positional string argument of `{{ ref(…) }}` / `{{ source(…) }}`,
 *  else its last dot-separated segment outside Jinja and quotes. */
function relationTableName(text: string): string {
  const call = /^\{\{(?:ref|source)\((.*)\)\}\}$/.exec(text)
  if (call) {
    const args = [...call[1].matchAll(/(?<!=)'([^']*)'/g)]
    if (args.length) return args[args.length - 1][1].toLowerCase()
  }
  let dot = -1
  for (let i = 0; i < text.length; i++) {
    if (text.startsWith("{{", i)) {
      const end = text.indexOf("}}", i)
      if (end < 0) break
      i = end + 1
    } else if (text[i] === '"' || text[i] === "`") {
      const end = text.indexOf(text[i], i + 1)
      if (end < 0) break
      i = end
    } else if (text[i] === ".") dot = i
  }
  return unquote(text.slice(dot + 1))
}

/** Per unqualified table name, the normalised relation texts `sql` reads tables by, and
 *  whether they are all of them (`complete`): every source was named, and the
 *  parse modelled the whole query (no shape `parseSelects` marks `unmodelled`
 *  or `misread`). */
function relationTexts(sql: string): { byName: Map<string, Set<string>>; all: Set<string>; complete: boolean } {
  const { items, sources, unknownSources, unmodelled, misread } = parseSelects(sql)
  const scopes = new Set(items.map((i) => i.scope))
  const byName = new Map<string, Set<string>>()
  const all = new Set<string>()
  for (const list of sources.values())
    for (const src of list) {
      if (scopes.has(src.name) || src.text === undefined) continue
      // The original text, not the parser's name: that masks Jinja to `_`, so two
      // prefixes of one length (`var('masked')`, `var('raw_db')`) would look alike.
      const text = normalizeRelation(src.text)
      const tableName = relationTableName(text)
      all.add(text)
      const texts = byName.get(tableName)
      if (texts) texts.add(text)
      else byName.set(tableName, new Set([text]))
    }
  // A query the parser does not model (a macro that emits the whole query, say) may read
  // relations it never lists: the relation set then proves nothing.
  return { byName, all, complete: unknownSources.size === 0 && !unmodelled && !misread }
}

/** Whether a compiled table's unqualified name may differ by prefix between
 *  base and head as an environment change, judged from the raw model code. A
 *  name the raw code reads (`ref('customers')`, `analytics.customers`) is
 *  `same` when the same single relation text reads it on both sides,
 *  `different` only when every text for it was replaced (none shared, a
 *  package argument aside: `ref('core', 'customers')` may be what
 *  `ref('customers')` resolves to), and `unknown` otherwise: two texts for it
 *  (two `source()` calls for `customers`: which one the compiled table is
 *  cannot be told), one added or removed beside an unchanged one, or a side
 *  that does not read it. A name it never writes (a model with an `alias`,
 *  a version, a source `identifier:`: `ref('customers', v=2)` compiles to
 *  `customers_v2`) cannot be tied to one call. Only the FROM/JOIN relations
 *  are evidence: a replacement (one removed and one added) is `different`;
 *  with a complete parse, relations only removed or none changed is `same`;
 *  anything else (relations only added, an incomplete parse, a query whose
 *  relations the parser cannot list, such as a macro that emits it) is
 *  `unknown`. A `source()` read while the pull request edits a source YAML
 *  (`sourcesEdited`) is at best `unknown`: the swap may be there. A relation
 *  built from a `{% set %}` variable (`{{ s }}.customers`) reads the same text
 *  whatever the variable holds: it is `different` only when every assignment
 *  of a variable it names stayed in place and the changed ones replaced one
 *  plain string literal by another (`'masked'` → `"raw"`), and `unknown` when
 *  any other `set` changed (an expression, a block, an assignment added or
 *  removed, or a variable it does not name). A missing side proves nothing. */
export function rawRelationsMatch(
  oldSql: string | undefined,
  newSql: string | undefined,
  sourcesEdited = false,
): (table: string) => RelationMatch {
  if (!oldSql || !newSql) return () => "different"
  const base = relationTexts(oldSql)
  const head = relationTexts(newSql)
  // A package argument (`ref('core', 'm')`) may name the model an unqualified
  // `ref('m')` resolves to, so the two only overlap (two packages do not).
  const unpackaged = (t: string) => t.replace(/^\{\{ref\('[^']*',('[^']*'.*)\)\}\}$/, "{{ref($1)}}")
  const overlaps = (a: Set<string>, b: Set<string>) => {
    for (const t of a) for (const u of b) if (t === u || unpackaged(t) === u || t === unpackaged(u)) return true
    return false
  }
  const unchangedMatch = (texts: Set<string>): RelationMatch =>
    sourcesEdited && [...texts].some((t) => t.startsWith("{{source(")) ? "unknown" : "same"
  const setsWas = setAssignments(oldSql)
  const setsNow = setAssignments(newSql)
  const changedSets = [...new Set([...setsWas.keys(), ...setsNow.keys()])].filter(
    (n) => JSON.stringify(setsWas.get(n) ?? []) !== JSON.stringify(setsNow.get(n) ?? []),
  )
  // Every assignment in place, each changed one a plain literal on both sides.
  const literalReplaced = (n: string) => {
    const was = setsWas.get(n) ?? []
    const now = setsNow.get(n) ?? []
    return was.length === now.length && was.every((v, i) => v === now[i] || (v.startsWith(SET_LITERAL) && now[i].startsWith(SET_LITERAL)))
  }
  const setChange = (texts: Iterable<string>): RelationMatch | undefined => {
    if (!changedSets.length) return undefined
    // A `ref` / `source` call names its table unless an argument is a variable.
    const exprs = [...texts]
      .flatMap((t) => [...t.matchAll(/\{\{([\s\S]*?)\}\}/g)].map((m) => m[1]))
      .filter((e) => !/^(?:ref|source)\(/.test(e) || VARIABLE_ARGUMENT.test(`{{${e}}}`))
    if (!exprs.length) return undefined
    const named = changedSets.filter((n) => exprs.some((e) => new RegExp(`(?<![\\w$'.])${n}(?![\\w$'])`).test(e)))
    return named.length && named.every(literalReplaced) ? "different" : "unknown"
  }
  const removed = [...base.all].some((t) => !head.all.has(t))
  const added = [...head.all].some((t) => !base.all.has(t))
  let untied: RelationMatch = "unknown"
  if (removed && added) untied = "different"
  else if (base.complete && head.complete && !added) untied = unchangedMatch(base.all)
  // A name the code does not write is tied to no relation, so a changed `set`
  // leaves it undecided at most.
  if (untied !== "different" && setChange([...base.all, ...head.all])) untied = "unknown"
  // Relation texts that do not say which table they read: a replaced text
  // holding Jinja other than a `ref` or `source` call with literal arguments
  // (a variable, a subscript, a concatenation: it may render the same name),
  // and a macro call in the place of a relation (it may produce a table
  // of any name, also the one a replaced relation was read by). A replacement
  // beside one of them is not known to be a swap.
  const changed = [...base.all, ...head.all].filter((t) => !base.all.has(t) || !head.all.has(t))
  const setNames = [...new Set([...setsWas.keys(), ...setsNow.keys()])].filter((n) => n !== SET_UNREAD)
  // A Jinja expression that computes its text: it names a `set` variable or
  // the target (`target.schema`), or joins or looks up strings
  // (`'mas' ~ 'ked'`, `rels['c']`).
  const computed = (text: string) =>
    [...text.matchAll(/\{\{([\s\S]*?)\}\}/g)].some((m) => {
      const code = m[1].replace(/'[^']*'/g, "''")
      return /[~[]|(?<![\w$.])target\./.test(code) || setNames.some((n) => new RegExp(`(?<![\\w$.])${n}(?![\\w$])`).test(code))
    })
  const unnamed =
    changed.some((t) => VARIABLE_ARGUMENT.test(t) || computed(t)) || [...base.all, ...head.all].some((t) => MACRO_RELATION.test(t))
  // A `{% if %}` or `{% for %}` right after `from` / `join` chooses the relation:
  // the parser lists one of them, so a change there decides nothing.
  const conditional = (sql: string) => (sql.match(CONDITIONAL_RELATION) ?? []).map((t) => t.replace(/\s+/g, " ")).join("\n")
  const conditionalChanged = conditional(oldSql) !== conditional(newSql)
  const decide = (table: string): RelationMatch => {
    const a = base.byName.get(table)
    const b = head.byName.get(table)
    if (!a && !b) return untied === "different" && unnamed ? "unknown" : untied
    const set = setChange([...(a ?? []), ...(b ?? [])])
    if (set === "different") return set
    // Only a replacement (every text for the name changed) is a swap.
    if (!a || !b || overlaps(a, b)) {
      const same = !!a && !!b && a.size === b.size && [...a].every((t) => b.has(t))
      return same && a!.size === 1 && !set ? unchangedMatch(a!) : "unknown"
    }
    // A changed `set` the texts may name leaves the replacement undecided too.
    return unnamed || set ? "unknown" : "different"
  }
  return conditionalChanged ? () => "unknown" : decide
}

/** A normalised `ref` / `source` call with an argument that is not a string
 *  literal or a version (`{{source(sch,'customers')}}`, `{{ref(model_name)}}`). */
const VARIABLE_ARGUMENT = {
  test: (text: string) => {
    const call = /^\{\{(?:ref|source)\((.*)\)\}\}$/.exec(text)
    return !!call && !/^[\s,]*$/.test(call[1].replace(/'[^']*'/g, "").replace(/(?<![\w$])(?:v|version)=\d+/g, ""))
  },
}
/** A normalised relation that is one Jinja call other than `ref` / `source`. */
const MACRO_RELATION = /^\{\{(?!(?:ref|source)\()[\w.]+\([\s\S]*\)\}\}$/
/** The text from a `from` / `join` followed by a control tag to its closing tag. */
const CONDITIONAL_RELATION = /\b(?:from|join)\s+\{%[-+]?\s*(?:if|for)\b[\s\S]*?\{%[-+]?\s*end(?:if|for)\s*[-+]?%\}/gi

/** Marks a `set` value that is one plain string literal (see `setAssignments`). */
const SET_LITERAL = "\u0001"
// `{% set name = value %}` (whose string literals may hold `%}`) or
// `{% set name %}…{% endset %}`.
const SET_TAG =
  /\{%[-+]?\s*set\s+([A-Za-z_]\w*)\s*(?:=((?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|[^'"%]|%(?!\}))*?)[-+]?%\}|[-+]?%\}([\s\S]*?)\{%[-+]?\s*endset)/g
/** Any `set` tag, whatever its target (`{% set (a, b) = … %}`, `{% set ns.x = … %}`). */
const ANY_SET_TAG = /\{%[-+]?\s*set\b(?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|[^'"%]|%(?!\}))*%\}/g
/** The key for the `set` tags `SET_TAG` cannot read: no variable has this name. */
const SET_UNREAD = "\u0001"
/** A tag that opens or closes a block under which an assignment may not run,
 *  or may run more than once. */
const CONTROL_TAG = /\{%[-+]?\s*(end)?(if|for|macro|call|filter|block)\b[\s\S]*?%\}/g

/** Per `{% set %}` variable, the values it may hold, in order, outside
 *  `{# … #}`: a plain string literal as `SET_LITERAL` plus its text (the quote
 *  style aside), anything else with white space outside literals dropped and
 *  each literal in one quote style. Of the assignments outside every
 *  `CONTROL_TAG` block only the last counts (the earlier ones are always
 *  overwritten); one inside such a block may or may not run, so each counts. */
function setAssignments(sql: string): Map<string, string[]> {
  const out = new Map<string, string[]>()
  const top = new Map<string, number>()
  const commentless = sql.replace(/\{#[\s\S]*?#\}/g, " ")
  // Offsets where the nesting depth changes, in order.
  const steps = [...commentless.matchAll(CONTROL_TAG)].map((m) => ({ at: m.index, by: m[1] ? -1 : 1 }))
  const depthAt = (at: number) => steps.filter((step) => step.at < at).reduce((d, step) => Math.max(0, d + step.by), 0)
  for (const m of commentless.matchAll(SET_TAG)) {
    const plain = m[2] === undefined ? undefined : /^\s*(?:'([^'\\]*)'|"([^"\\]*)")\s*$/.exec(m[2])
    const value = plain
      ? `${SET_LITERAL}${plain[1] ?? plain[2]}`
      : (m[2] ?? m[3]).replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|\s+/g, (t) => (/^['"]/.test(t) ? `'${t.slice(1, -1)}'` : ""))
    const values = out.get(m[1]) ?? []
    const entry = m[3] === undefined ? value : `{%set%}${value}`
    const previous = top.get(m[1])
    if (depthAt(m.index) > 0) values.push(entry)
    else if (previous === undefined) top.set(m[1], values.push(entry) - 1)
    else values[previous] = entry
    out.set(m[1], values)
  }
  // A `set` tag in a form `SET_TAG` does not read is kept as written, so a
  // change to it is a change to a variable no relation is known to name.
  const code = sql.replace(/\{#[\s\S]*?#\}/g, " ")
  const read = new Set([...code.matchAll(SET_TAG)].map((m) => m.index))
  const unread = [...code.matchAll(ANY_SET_TAG)].filter((m) => !read.has(m.index)).map((m) => m[0].replace(/\s+/g, " "))
  if (unread.length) out.set(SET_UNREAD, unread)
  return out
}

/**
 * Head table `h` and base table `b` are the same table. Equal names are. With
 * the same unqualified name, a prefix difference is an environment difference (a base
 * compiled into `dbt_prod` and a head into `dbt_ci_pr_42`, or a `+schema`
 * change) only when the raw model code reads that table the same way on both
 * sides (`env.sameRelation`, see `rawRelationsMatch`): compiled SQL alone cannot tell a
 * remap from a real swap (`masked.customers` → `raw.customers`, or
 * `source('masked', …)` → `source('raw', …)`). Even then, an unqualified side
 * matches a qualified one, and two different prefixes are different tables
 * when the base already read tables under the head's prefix (that prefix
 * exists in the base's environment, so the head chose another schema): base
 * `restricted.customers` + `public.orders` → head `public.customers` is a
 * swap. Without `env`, names must be equal.
 */
function sameTable(h: string, b: string, env?: RelationPrefixes): boolean {
  if (h === b) return true
  if (!env) return false
  const x = splitTable(h)
  const y = splitTable(b)
  if (x.name !== y.name) return false
  if (!env.sameRelation?.(x.name)) return false
  if (!x.prefix || !y.prefix) return true
  return !env.base.has(x.prefix)
}

/**
 * `ref` is one of the `exposed` source columns. An unqualified column read over
 * several tables (`customers|orders.email`, see `FinalOutputs.raw`) comes from
 * exactly one of them (the query would be ambiguous otherwise; a column merged
 * by `using`/`natural` resolves to one ref per source instead), so it is
 * covered by a single-table ref to one of its members. The reverse is not: a
 * base combined ref does not say which table the column came from, so a head
 * read pinned to one of them (`s.ssn`) may be new. Two combined refs match only
 * when they read the same tables, member by member. Tables compare as in
 * `sameTable` (database/schema only within one environment).
 */
export function refCovered(ref: string, exposed: Set<string>, env?: RelationPrefixes): boolean {
  if (exposed.has(ref)) return true
  const r = splitRef(ref)
  for (const e of exposed) {
    const x = splitRef(e)
    if (x.column !== r.column) continue
    if (x.tables.length === 1) {
      if (r.tables.some((t) => sameTable(t, x.tables[0], env))) return true
      continue
    }
    // Two combined refs: the same tables, member by member.
    if (r.tables.length === x.tables.length && r.tables.every((t) => x.tables.some((b) => sameTable(t, b, env))))
      return true
  }
  return false
}

/** A `lineage` record has three parts separated by `LINEAGE_PARTS`: a digest of
 *  the item's computation (including the unqualified table name of each column
 *  it reads); its full refs, separated by `LINEAGE_REF`; and its slots,
 *  separated by `LINEAGE_SLOT`. A slot is the full refs of one source column
 *  read, in the order the computation reads them, so two tables with the same
 *  name in different schemas cannot change places unnoticed. A fourth part,
 *  when present, holds the CTEs and nested queries the value passed through
 *  (each a body digest, `VIA_NAME` and its name), separated by `LINEAGE_REF`. */
const LINEAGE_PARTS = "\u0006"
const LINEAGE_REF = "\u0007"
const LINEAGE_SLOT = "\u0008"
/** Between the inputs hashed into a `lineage` digest. */
const LINEAGE_HASH_INPUT = "\u0001"
/** Around the upstream digests that replace one column read in a computation's
 *  text, and between those digests. */
const READ_MARK = "\u0004"
const READ_DIGEST_SEPARATOR = "\u0005"
/** Past this many slots a record hashes them into its digest instead, each
 *  table by its unqualified name: two same-named tables are then one. */
const LINEAGE_MAX_SLOTS = 64
const splitRefs = (refs: string | undefined) => (refs ? refs.split(LINEAGE_REF) : [])
/** Between a body digest and the name it is defined under, in a record's fourth part. */
const VIA_NAME = "\u000b"
interface ViaEntry {
  digest: string
  name: string
  /** The body keeps or combines rows its own way (a filter, a join, a grouping). */
  shapes: boolean
  /** A row clause reads a column through it, and it has rows of its own. */
  rows: boolean
}
const viaEntry = (entry: string): ViaEntry => {
  const [digest, name = "", flags = ""] = entry.split(VIA_NAME)
  return { digest, name, shapes: flags.includes("s"), rows: flags.includes("r") }
}
/** The CTE and nested-query bodies of one side, for `pathMoved`. */
type PathBodies = Pick<FinalOutputs, "bodies" | "bodyTexts" | "rootText">

/** `narrower` keeps the rows of `wider` or fewer, and the same values: the same
 *  body text with `select distinct`, or with a trailing `where` / `qualify` /
 *  `having` / `limit` / `order by`, or one more `and` condition on its final
 *  `where`. Never when the added text may widen (`or`, a set operator), nor
 *  when `wider` computes over its rows (a window or an aggregate picks other
 *  values from fewer rows). */
function onlyNarrows(narrower: string, wider: string): boolean {
  if (narrower === wider) return true
  const flat = (text: string) => text.replace(/'(?:[^']|'')*'/g, "''")
  if (/\bover\b|\bgroup\s+by\b|\b(?:min|max|sum|avg|count|any_value|first_value|last_value|listagg|string_agg|array_agg)\s*\(/.test(flat(wider))) return false
  if (narrower === wider.replace(/^select\s+/, "select distinct ")) return true
  if (!narrower.startsWith(`${wider} `)) return false
  const rest = narrower.slice(wider.length + 1)
  if (/\b(?:or|union|intersect|except|minus)\b/.test(flat(rest))) return false
  if (/^(?:where|qualify|having|limit|order\s+by)\b/.test(rest)) return true
  // `and …` extends the body's own final clause only when that is its `where`.
  let depth = 0
  let outer = ""
  for (const c of flat(wider)) {
    if (c === "(") depth++
    else if (c === ")") depth--
    else if (depth === 0) outer += c
  }
  const clauses = outer.match(/\b(?:where|group\s+by|having|qualify|order\s+by|limit|union|join|on)\b/g) ?? []
  return /^and\b/.test(rest) && clauses[clauses.length - 1] === "where"
}

/**
 * The value's way through CTEs and nested queries changed its rows: the head
 * reads it through other bodies than the base did. A body under the same name
 * (edited in place) or with the same text (renamed) is the same step. Then:
 * a new step with nothing left behind is a layer on top, not a move (unless a
 * row clause reads through it and it has rows of its own); a step left behind
 * with nothing new is a move when that step shaped the rows (a skipped
 * filter); with both, it is a move unless every step left behind is narrowed
 * by a new one (`onlyNarrows`), or it is one CTE renamed and edited at once
 * (its old name and old text are gone, its new name is new).
 */
function pathMoved(passed: ViaEntry[], passes: ViaEntry[], base: PathBodies, head: PathBodies): boolean {
  const same = (list: ViaEntry[]) => {
    const digests = new Set(list.map((e) => e.digest))
    const names = new Set(list.map((e) => e.name))
    return (e: ViaEntry) => digests.has(e.digest) || names.has(e.name)
  }
  const left = passed.filter((e) => !same(passes)(e))
  const entered = passes.filter((e) => !same(passed)(e))
  if (!left.length) return entered.some((e) => e.rows)
  const text = (side: PathBodies, e: ViaEntry) => side.bodyTexts.get(e.digest)
  // A step left behind is made up for by a new step that narrows it, or by
  // the final query itself doing so (a CTE inlined as the final query).
  const narrowed = (l: ViaEntry) => {
    const was = text(base, l)
    if (was === undefined) return false
    return onlyNarrows(head.rootText, was) || entered.some((e) => text(head, e) !== undefined && onlyNarrows(text(head, e)!, was))
  }
  if (!entered.length) return left.some((e) => e.shapes && !narrowed(e))
  if (left.every(narrowed)) return false
  const headDigests = new Set(head.bodies.values())
  const renamedAndEdited =
    left.length === 1 &&
    entered.length === 1 &&
    !head.bodies.has(left[0].name) &&
    !headDigests.has(left[0].digest) &&
    !base.bodies.has(entered[0].name)
  return !renamedAndEdited
}

/**
 * The head `record` (see `FinalOutputs.lineage`) is computed as one of the base
 * records: the same digest, every ref it reads covered by that record's refs
 * (`refCovered`, so a table compiled into another environment matches), each
 * slot's refs covered by the same slot of that record, and, given both
 * `sides`, a way through CTEs and nested queries that did not move
 * (`pathMoved`).
 */
export function lineageCovered(
  record: string,
  base: Set<string> | undefined,
  env?: RelationPrefixes,
  sides?: { base: PathBodies; head: PathBodies },
): boolean {
  if (!base) return false
  if (base.has(record)) return true
  const [digest, refs, slots = "", via = ""] = record.split(LINEAGE_PARTS)
  const headSlots = slots.split(LINEAGE_SLOT)
  for (const b of base) {
    const [baseDigest, baseRefs, baseSlotText = "", baseVia = ""] = b.split(LINEAGE_PARTS)
    if (baseDigest !== digest) continue
    if (sides && pathMoved(splitRefs(baseVia).map(viaEntry), splitRefs(via).map(viaEntry), sides.base, sides.head)) continue
    const covered = new Set(splitRefs(baseRefs))
    if (!splitRefs(refs).every((ref) => refCovered(ref, covered, env))) continue
    const baseSlots = baseSlotText.split(LINEAGE_SLOT)
    if (headSlots.length !== baseSlots.length) continue
    const slotCovered = (slot: string, i: number) => {
      const exposed = new Set(splitRefs(baseSlots[i]))
      return splitRefs(slot).every((ref) => refCovered(ref, exposed, env))
    }
    if (headSlots.every(slotCovered)) return true
  }
  return false
}

/** `sql` lowercased except inside string literals, whose case can change what
 *  an expression does (`regexp_replace(email, '[a-z]', '*')`). */
const lowerOutsideLiterals = (sql: string) =>
  sql.replace(/'(?:[^']|'')*'|[^']+/g, (m) => (m.startsWith("'") ? m : m.toLowerCase()))

/** The model's final output: every name it resolves, the source columns each
 *  exposes raw (`raw`), and how each is computed. */
export function finalOutputs(sql: string): FinalOutputs {
  const { items, sources, merged, scopeBody, rootBody, unmodelled, misread, unknownSources } = parseSelects(sql)
  const byScope = new Map<string, SelectItem[]>()
  for (const item of items) {
    const list = byScope.get(item.scope)
    if (list) list.push(item)
    else byScope.set(item.scope, [item])
  }
  // A ref no source explains: unique, so it is never "already exposed".
  const unresolved = (col: string) => new Set([`?${++unresolvedRefs}.${col}`])
  const union = (sets: Iterable<Set<string>>) => {
    const out = new Set<string>()
    for (const set of sets) for (const x of set) out.add(x)
    return out
  }
  const memo = new Map<string, ScopeOutputs>()
  const refMemo = new Map<string, { raw: Set<string>; reads: Set<string> }>()
  // `seen` plus `scope`, built once per pair: the same chain is walked for every
  // column, so copying `seen` on each step would make a deep chain quadratic.
  const innerSets = new WeakMap<Set<string>, Map<string, Set<string>>>()
  const innerOf = (seen: Set<string>, scope: string) => {
    let perScope = innerSets.get(seen)
    if (!perScope) innerSets.set(seen, (perScope = new Map()))
    let inner = perScope.get(scope)
    if (!inner) perScope.set(scope, (inner = new Set([...seen, scope])))
    return inner
  }
  const isDerived = (src: Source, scope: string, seen: Set<string>) =>
    src.name !== scope && byScope.has(src.name) && !seen.has(src.name)
  // The source a qualifier names: by alias, else by the table's last segment.
  const sourceNamed = (srcs: Source[], qualifier: string) => {
    const named = (x: Source) => x.name === qualifier || x.short === qualifier
    return srcs.find((x) => x.alias === qualifier) ?? srcs.find((x) => !x.alias && named(x)) ?? srcs.find(named)
  }
  // The `source.column` refs a column read in `scope#branch` resolves to: those
  // it exposes raw (`raw`; a column a CTE computes is none), and every one its
  // value is computed from (`reads`).
  type Refs = { raw: Set<string>; reads: Set<string> }
  const same = (set: Set<string>): Refs => ({ raw: set, reads: set })
  const unionRefs = (list: Refs[]): Refs => ({ raw: union(list.map((r) => r.raw)), reads: union(list.map((r) => r.reads)) })
  const resolveRef = (scope: string, branch: number, qualifier: string | undefined, col: string, seen: Set<string>): Refs => {
    // Memoised like `resolve`: a wide select over a deep `*` chain would
    // otherwise walk the chain once per column reference.
    const memoKey = `${scope}#${branch}\u0000${qualifier ?? ""}\u0000${col}`
    const hit = refMemo.get(memoKey)
    if (hit) return hit
    const out = resolveRefUncached(scope, branch, qualifier, col, seen)
    refMemo.set(memoKey, out)
    return out
  }
  const resolveRefUncached = (
    scope: string,
    branch: number,
    qualifier: string | undefined,
    col: string,
    seen: Set<string>,
  ): Refs => {
    const srcs = sources.get(`${scope}#${branch}`) ?? []
    const inner = innerOf(seen, scope)
    const fromSource = (src: Source): Refs => {
      if (!isDerived(src, scope, seen)) return same(byScope.has(src.name) ? unresolved(col) : new Set([`${src.name}.${col}`]))
      const out = resolve(src.name, inner)
      if (out.names.has(col)) return { raw: out.raw.get(col) ?? new Set(), reads: out.reads.get(col) ?? new Set() }
      if (out.stars.length) return unionRefs(out.stars.map((st) => resolveRef(src.name, st.branch, st.qualifier, col, inner)))
      return same(unresolved(col))
    }
    if (qualifier) {
      const src = sourceNamed(srcs, qualifier)
      return src ? fromSource(src) : same(unresolved(col))
    }
    // A column merged by `using (…)` / `natural join` takes values from every
    // joined source (`full outer`, `right`), so it resolves to one ref per
    // source that may hold it, as a `*` does, never to a combined ref.
    const mergedCols = merged.get(`${scope}#${branch}`)
    if (mergedCols === "all" || mergedCols?.has(col)) {
      const holders = srcs.filter((x) =>
        isDerived(x, scope, seen) ? resolve(x.name, inner).names.has(col) || resolve(x.name, inner).stars.length > 0 : !byScope.has(x.name),
      )
      return holders.length ? unionRefs(holders.map(fromSource)) : same(unresolved(col))
    }
    const named = srcs.filter((x) => isDerived(x, scope, seen) && resolve(x.name, inner).names.has(col))
    if (named.length) return unionRefs(named.map(fromSource))
    const open = srcs.filter((x) =>
      isDerived(x, scope, seen) ? resolve(x.name, inner).stars.length > 0 : !byScope.has(x.name),
    )
    if (open.length === 1) return fromSource(open[0])
    if (open.length > 1) return same(new Set([`${[...new Set(open.map((x) => x.name))].sort().join("|")}.${col}`]))
    return same(unresolved(col))
  }
  // A `lineage` record: a digest of the computation (its text, with each column
  // read replaced by what it reads, and the unqualified table of each source
  // column it reads, which an environment change keeps; sorted after the
  // database/schema is dropped, so their order does not depend on it), then its
  // full refs. A digest, so a column computed from several upstream columns at
  // every level of a CTE chain does not grow its key exponentially. A column
  // read as is has the empty computation over its source column.
  // `readSlots`: the slots of the columns the computation reads, in order; a
  // record without them has one slot, its refs.
  const lineageRecord = (text: string, reads: Set<string>, readSlots: string[] = [], via: string[] = []) => {
    const known = [...reads].filter((r) => !r.startsWith("?"))
    const tables = known
      .map((r) => {
        const split = splitRef(r)
        return `${split.tables.map((t) => splitTable(t).name).sort().join("|")}.${split.column}`
      })
      .sort()
    const whole = known.join(LINEAGE_REF)
    const folded = readSlots.length > LINEAGE_MAX_SLOTS
    const slots = folded || !readSlots.length ? [whole] : readSlots
    // Folded slots go into the digest by unqualified table, as `tables` do.
    const unqualifiedSlot = (slot: string) =>
      splitRefs(slot)
        .map((ref) => {
          const split = splitRef(ref)
          return `${split.tables.map((t) => splitTable(t).name).sort().join("|")}.${split.column}`
        })
        .join(LINEAGE_REF)
    const digest = createHash("sha256")
      .update([text, ...tables, ...(folded ? readSlots.map(unqualifiedSlot) : [])].join(LINEAGE_HASH_INPUT))
      .digest("base64")
    return `${digest}${LINEAGE_PARTS}${whole}${LINEAGE_PARTS}${slots.join(LINEAGE_SLOT)}${LINEAGE_PARTS}${[...new Set(via)].sort().join(LINEAGE_REF)}`
  }
  const lineageVia = (record: string) => splitRefs(record.split(LINEAGE_PARTS)[3])
  // A digest of a CTE's or nested query's body, white space and case aside,
  // with each table it reads by its unqualified name: the database and schema
  // are the environment's.
  const tableNames = [...new Set([...sources.values()].flat().filter((src) => !byScope.has(src.name)).map((src) => src.name))]
    .filter((name) => splitTable(name).prefix)
    .sort((a, b) => b.length - a.length)
  const bare = (name: string) => name.replace(/["\x60]/g, "").toLowerCase()
  // Identifier quotes are dropped first, so a quoted relation
  // (`"analytics"."prod"."customers"`) loses its prefix too.
  const unqualified = (body: string) =>
    tableNames.reduce(
      (text, name) => text.split(bare(name)).join(bare(splitTable(name).name)),
      body.replace(/'(?:[^']|'')*'|["\x60]/g, (m) => (m.startsWith("'") ? m : "")),
    )
  // A CTE the body reads stands in it by its own digest, not its name: a
  // chain renamed as a whole keeps every digest.
  const cteNames = [...scopeBody.keys()].filter((name) => /^[A-Za-z_]\w*$/.test(name))
  const named = cteNames.length ? new RegExp(`'(?:[^']|'')*'|(?<![\\w$])(?:${cteNames.join("|")})(?![\\w$])`, "gi") : undefined
  const bodyTexts = new Map<string, string>()
  const bodyDigests = new Map<string, string>()
  // CTEs whose digest is being computed: one that reads itself (a recursive
  // CTE) keeps its name there.
  const digesting = new Set<string>()
  const textOf = (raw: string): string => {
    const flat = lowerOutsideLiterals(normalizeItem(raw))
    const text = !named
      ? flat
      : flat.replace(named, (m: string): string => {
          const name = cteNames.find((n) => n.toLowerCase() === m)
          return m.startsWith("'") || !name || digesting.has(name) ? m : `\u00a7${bodyDigest(name)}`
        })
    return unqualified(text)
  }
  const bodyText = (scope: string): string => textOf(scopeBody.get(scope) ?? scope)
  function bodyDigest(scope: string): string {
    let digest = bodyDigests.get(scope)
    if (digest === undefined) {
      digesting.add(scope)
      const body = bodyText(scope)
      digesting.delete(scope)
      digest = createHash("sha256").update(body).digest("base64")
      bodyDigests.set(scope, digest)
      bodyTexts.set(digest, body)
    }
    return digest
  }
  const viaOf = (scope: string, rows = false) =>
    `${bodyDigest(scope)}${VIA_NAME}${scope}${VIA_NAME}${shapesRows(scope) ? "s" : ""}${rows ? "r" : ""}`
  // The body keeps or combines rows its own way (a filter, a join, a grouping).
  const ROW_SHAPING = /\b(?:where|join|group\s+by|having|qualify|limit|distinct|union|intersect|except|sample|tablesample)\b/i
  const shapesRows = (scope: string) => ROW_SHAPING.test((scopeBody.get(scope) ?? "").replace(/'(?:[^']|'')*'/g, "''"))
  // The select list of the CTE or nested query hides what a column is: a
  // modified `*` (`* replace (…)`, `* exclude (…)`) or unnamed columns.
  const opaqueColumns = (scope: string) =>
    (byScope.get(scope) ?? []).some((i) => (STAR_PREFIX.test(i.text) && !STAR.test(i.text)) || UNNAMED_COLUMNS.test(i.text))
  // `record` as read through the CTE or nested query `scope`.
  const through = (record: string, scope: string) => {
    const parts = record.split(LINEAGE_PARTS)
    parts[3] = [...new Set([...splitRefs(parts[3]), viaOf(scope)])].sort().join(LINEAGE_REF)
    return parts.join(LINEAGE_PARTS)
  }
  const lineageDigest = (record: string) => record.split(LINEAGE_PARTS)[0]
  const lineageSlots = (record: string) => (record.split(LINEAGE_PARTS)[2] ?? "").split(LINEAGE_SLOT)
  // The records of `column` as the CTE or subquery `src` outputs it: its own,
  // or, for a column one of its plain `*` items passes on, the source column
  // that `*` reads, as if named.
  const passedOn = (src: Source, column: string, seen: Set<string>): string[] => {
    const out = resolve(src.name, seen)
    if (out.names.has(column)) return [...(out.lineage.get(column) ?? [])].map((r) => through(r, src.name))
    return out.stars.map((st) => lineageRecord("", resolveRef(src.name, st.branch, st.qualifier, column, seen).reads, [], [viaOf(src.name)]))
  }
  const resolve = (scope: string, seen: Set<string>): ScopeOutputs => {
    const cached = memo.get(scope)
    if (cached) return cached
    const inner = innerOf(seen, scope)
    const raw = new Map<string, Set<string>>()
    const names = new Set<string>()
    const lineage = new Map<string, Set<string>>()
    const reads = new Map<string, Set<string>>()
    const stars: ScopeOutputs["stars"] = []
    const unmapped = new Set<string>()
    const addTo = (map: Map<string, Set<string>>, name: string, values: Iterable<string>) => {
      const set = map.get(name) ?? new Set<string>()
      for (const v of values) set.add(v)
      map.set(name, set)
    }
    const scopeItems = byScope.get(scope) ?? []
    const firstNames = new Map(scopeItems.filter((i) => i.branch === 0).map((i) => [i.position, i.name]))
    // The columns an item outputs, in order: one; for a `*` over CTEs or
    // subqueries whose columns are all known, theirs; else unknown (a `*` over
    // a table, `* exclude (…)`, `unnest(…)`, or over a `using`/`natural` join,
    // which outputs each merged column once).
    const columnsOf = (item: SelectItem): Array<string | undefined> | undefined => {
      if (!STAR.test(item.text)) return STAR_PREFIX.test(item.text) || UNNAMED_COLUMNS.test(item.text) ? undefined : [item.name]
      if (merged.has(`${scope}#${item.branch}`)) return undefined
      const q = /([^.]+)\.\*$/.exec(item.text)?.[1]
      const srcs = (sources.get(`${scope}#${item.branch}`) ?? []).filter((src) => !q || src.alias === unquote(q) || src.name === unquote(q))
      const parts = srcs.map((src) => (isDerived(src, scope, seen) ? resolve(src.name, inner).layout : undefined))
      return srcs.length && parts.every((p) => p) ? parts.flatMap((p) => p!) : undefined
    }
    // Each item's first output column (unknown past a `*` with unknown columns),
    // and the first branch's names by column up to its first unknown `*`.
    const ordinal = new Map<SelectItem, number>()
    const offsets = new Map<number, number | undefined>()
    const firstColumns: Array<string | undefined> = []
    let layout: Array<string | undefined> | undefined = firstColumns
    for (const item of [...scopeItems].sort((a, b) => a.branch - b.branch || a.position - b.position)) {
      const offset = offsets.has(item.branch) ? offsets.get(item.branch) : 0
      const columns = offset === undefined ? undefined : columnsOf(item)
      if (offset !== undefined) ordinal.set(item, offset)
      offsets.set(item.branch, columns && offset !== undefined ? offset + columns.length : undefined)
      if (item.branch !== 0 || !layout) continue
      if (columns) firstColumns.push(...columns)
      else layout = undefined
    }
    for (const item of scopeItems) {
      const derived = (sources.get(`${scope}#${item.branch}`) ?? []).filter((src) => isDerived(src, scope, seen))
      if (STAR.test(item.text)) {
        const qualifier = /([^.]+)\.\*$/.exec(item.text)?.[1]
        const q = qualifier ? unquote(qualifier) : undefined
        stars.push({ branch: item.branch, qualifier: q })
        for (const src of derived) {
          if (q && src.alias !== q && src.name !== q) continue
          const out = resolve(src.name, inner)
          for (const n of out.names) names.add(n)
          for (const [n, cols] of out.raw) addTo(raw, n, cols)
          for (const [n, records] of out.lineage) addTo(lineage, n, [...records].map((r) => through(r, src.name)))
          for (const [n, cols] of out.reads) addTo(reads, n, cols)
          for (const r of out.unmapped) unmapped.add(r)
        }
        continue
      }
      // A later branch's item takes the first branch's name at its column: past
      // a `*` of known columns, through them (`select *, 'web' as channel from c`
      // puts `channel` after all of `c`'s columns); where a `*`'s columns are
      // unknown (a table, a `ref()`), at its position among the select items.
      let name = item.name
      if (item.branch > 0) {
        const at = ordinal.get(item)
        name = at !== undefined && at < firstColumns.length ? firstColumns[at] : firstNames.get(item.position)
      }
      if (!name && item.branch === 0) continue
      // Each read follows only the CTE or subquery it comes from: a qualifier
      // names one source; an unqualified read may come from any that has it.
      const srcs = sources.get(`${scope}#${item.branch}`) ?? []
      const fromScopes = (qualifier: string | undefined, column: string) => {
        const named = qualifier ? sourceNamed(srcs, qualifier) : undefined
        const from = named ? [named].filter((src) => derived.includes(src)) : derived
        return from.filter((src) => named || resolve(src.name, inner).names.has(column) || resolve(src.name, inner).stars.length)
      }
      // The records of a column read: those of the CTE or subquery column it
      // reads, else the table column read as is; none when no source explains it.
      const recordsOf = (qualifier: string | undefined, column: string) => {
        const passed = fromScopes(qualifier, column).flatMap((src) => passedOn(src, column, inner))
        if (passed.length) return passed
        const read = resolveRef(scope, item.branch, qualifier, column, seen).reads
        return [...read].some((r) => !r.startsWith("?")) ? [lineageRecord("", read)] : []
      }
      const refs = item.rawColumn
        ? resolveRef(scope, item.branch, item.rawQualifier, item.rawColumn, seen)
        : {
            raw: new Set<string>(),
            reads: union((item.reads ?? []).map((r) => resolveRef(scope, item.branch, r.qualifier, r.column, seen).reads)),
          }
      // An expression whose column reads parse to nothing is not known to read
      // nothing: it is never "already exposed" by its reads (its computation may
      // still match). Only a constant reads nothing.
      if (!item.rawColumn && !item.reads?.length && !item.constant) refs.reads = unresolved(name ?? "")
      // A column read as is keeps the records of the column it reads. A computed
      // one gets one record: its expression, lowercased outside literals, with
      // each column read that a source explains replaced by that column's
      // records, so neither the qualifier (`email`, `l.email`, `leads.email`) nor
      // what a CTE, subquery or alias is called counts, while which column sits
      // in which argument does (`coalesce(m.email, r.email)` reversed).
      let records: string[]
      if (item.rawColumn) records = recordsOf(item.rawQualifier, item.rawColumn)
      else {
        const expr = splitAlias(item.text).expr
        // `exact` is `text` with literal contents kept: the same offsets.
        const aligned = item.exact.length === item.text.length
        let text = aligned ? item.exact.slice(0, expr.length) : item.text.slice(0, expr.length)
        // Each column read that a source explains becomes the digests of its
        // records, and its slots follow in reading order. Inside a row clause
        // (`over (partition by c.id)`), which does not choose the value, only
        // a qualifier naming one of the select's sources is dropped.
        // A read no source explains keeps its text, with the bodies of the
        // CTEs and nested queries whose select list hides its columns: what
        // they compute is then unknown, so any change to them counts.
        const unexplained = (qualifier: string | undefined) => {
          const named = qualifier ? sourceNamed(srcs, qualifier) : undefined
          const from = (named ? [named] : srcs).filter((src) => derived.includes(src) && opaqueColumns(src.name))
          return from.map((src) => bodyDigest(src.name)).sort().join(READ_DIGEST_SEPARATOR)
        }
        const replaced = (read: { qualifier?: string; column: string; start: number; end: number }, slotted: boolean) => {
          let upstream = recordsOf(read.qualifier, read.column).sort()
          // A qualifier that names no source may be a column holding the
          // field (`s.e` on a struct `s`): then the read is of that column.
          const field = !upstream.length && read.qualifier && !sourceNamed(srcs, read.qualifier) ? recordsOf(undefined, read.qualifier).sort() : []
          if (field.length) upstream = field
          if (!upstream.length) {
            const bodies = slotted ? unexplained(read.qualifier) : ""
            const to = bodies ? `${text.slice(read.start, read.end)}${READ_MARK}?${bodies}${READ_MARK}` : text.slice(read.start, read.end)
            return { start: read.start, end: read.end, to, slots: [] as string[], via: [] as string[] }
          }
          const digests = upstream.map(lineageDigest).join(READ_DIGEST_SEPARATOR)
          // A struct field keeps its name.
          const via = upstream.flatMap(lineageVia)
          const fieldName = field.length ? `.${read.column}` : ""
          return {
            start: read.start,
            end: read.end,
            to: `${READ_MARK}${digests}${READ_MARK}${fieldName}`,
            slots: slotted ? upstream.flatMap(lineageSlots) : [],
            via,
          }
        }
        // Each column read becomes the digests of its records, and its slots
        // follow in reading order. A column inside a row clause
        // (`over (partition by c.id)`) is replaced the same way, without a
        // slot: which source it comes from counts, how it is qualified does not.
        const valueEdits = columnReadSpans(expr).map((read) => replaced(read, true))
        // A row-clause column decides which rows meet. A CTE or nested query
        // on its way is marked when it has rows of its own: it filters, joins
        // or groups, or the value itself is not read through it (it is a
        // joined source). `lineageCovered` then tells a new one apart.
        const valueScopes = new Set(valueEdits.flatMap((e) => e.via).map((entry) => viaEntry(entry).name))
        const ownRows = (entry: string) => {
          const { name } = viaEntry(entry)
          return shapesRows(name) || !valueScopes.has(name) ? viaOf(name, true) : entry
        }
        const clauseEdits = rowClauseReads(expr)
          .map((read) => replaced(read, false))
          .map((e) => ({ ...e, via: e.via.map(ownRows) }))
        const edits = [...valueEdits, ...clauseEdits].sort((a, b) => a.start - b.start)
        for (const edit of [...edits].reverse()) text = `${text.slice(0, edit.start)}${edit.to}${text.slice(edit.end)}`
        // Where the offsets differ, the edits ran on the masked text: its
        // literals are added back as written.
        if (!aligned) text += (item.exact.match(/'(?:[^']|'')*'/g) ?? []).join(READ_DIGEST_SEPARATOR)
        records = [lineageRecord(lowerOutsideLiterals(text), refs.reads, edits.flatMap((e) => e.slots), edits.flatMap((e) => e.via))]
      }
      // A column read as is that no source explains: as for a computed read.
      if (!records.length) {
        const named = item.rawQualifier ? sourceNamed(srcs, item.rawQualifier) : undefined
        const bodies = (named ? [named] : srcs)
          .filter((src) => derived.includes(src) && opaqueColumns(src.name))
          .map((src) => bodyDigest(src.name))
          .sort()
        records = [lineageRecord(bodies.length ? `${READ_MARK}?${bodies.join(READ_DIGEST_SEPARATOR)}${READ_MARK}` : "", refs.reads)]
      }
      if (!name) {
        for (const r of records) unmapped.add(r)
        continue
      }
      names.add(name)
      addTo(lineage, name, records)
      addTo(raw, name, refs.raw)
      addTo(reads, name, refs.reads)
    }
    for (const [n, cols] of raw) if (!cols.size) raw.delete(n)
    const result = { raw, names, lineage, reads, unmapped, stars, layout }
    memo.set(scope, result)
    return result
  }
  const { raw, names, lineage, reads, unmapped, stars, layout } = resolve(ROOT_SCOPE, new Set())
  // The raw refs a `*` passes `col` through as. Unlike an unqualified column
  // read over several sources (one combined ref: it comes from exactly one of
  // them), a `*` passes every source's columns through, so each source is
  // resolved on its own: `select * from customers join spouses` exposes
  // `customers.ssn` and `spouses.ssn`, which a head `c.ssn` or `s.ssn` matches.
  // Memoised like `resolveRef`: a CTE whose `*` joins the previous one twice
  // would otherwise double the walk at every level.
  const starMemo = new Map<string, Set<string>>()
  const starRefs = (scope: string, branch: number, qualifier: string | undefined, col: string, seen: Set<string>) => {
    const memoKey = `${scope}#${branch}\u0000${qualifier ?? ""}\u0000${col}`
    const hit = starMemo.get(memoKey)
    if (hit) return hit
    const out = starRefsUncached(scope, branch, qualifier, col, seen)
    starMemo.set(memoKey, out)
    return out
  }
  const starRefsUncached = (
    scope: string,
    branch: number,
    qualifier: string | undefined,
    col: string,
    seen: Set<string>,
  ): Set<string> => {
    const srcs = sources.get(`${scope}#${branch}`) ?? []
    const named = (x: Source) => x.name === qualifier || x.short === qualifier
    const picked = qualifier
      ? [srcs.find((x) => x.alias === qualifier) ?? srcs.find((x) => !x.alias && named(x)) ?? srcs.find(named)].filter(
          (x): x is Source => !!x,
        )
      : srcs
    const inner = innerOf(seen, scope)
    const out = new Set<string>()
    for (const src of picked) {
      if (!isDerived(src, scope, seen)) {
        if (!byScope.has(src.name)) out.add(`${src.name}.${col}`)
        continue
      }
      const body = resolve(src.name, inner)
      const refs = body.names.has(col)
        ? (body.raw.get(col) ?? new Set<string>())
        : union(body.stars.map((st) => starRefs(src.name, st.branch, st.qualifier, col, inner)))
      for (const r of refs) out.add(r)
    }
    return out
  }
  const starRaw = (column: string) =>
    union(stars.map((st) => starRefs(ROOT_SCOPE, st.branch, st.qualifier, column, new Set())))
  const prefixes = new Set<string>()
  for (const list of sources.values()) for (const src of list) if (!byScope.has(src.name)) prefixes.add(splitTable(src.name).prefix)
  const bodies = new Map([...scopeBody.keys()].map((scope) => [scope, bodyDigest(scope)]))
  for (const scope of scopeBody.keys()) bodyDigest(scope)
  const rootText = textOf(rootBody.replace(/;\s*$/, ""))
  const rootBranches = new Set((byScope.get(ROOT_SCOPE) ?? []).map((i) => i.branch)).size
  const unionStar = rootBranches > 1 && stars.some((st) => st.branch > 0 || !layout)
  // The root's columns in order, from an allow-list of shapes: a scope whose
  // `*` is expanded, or that is a UNION, must have the plain shape `plainShape`
  // accepts, and each `*` must span only CTEs or subqueries whose own columns
  // are known the same way. A modified `*` applies its exclusions and renames.
  // Anything else is unknown, and stays unknown through every scope that
  // expands it.
  const strictMemo = new Map<string, Array<string | undefined> | undefined>()
  const strictLayout = (scope: string, seen: Set<string>): Array<string | undefined> | undefined => {
    if (strictMemo.has(scope)) return strictMemo.get(scope)
    strictMemo.set(scope, undefined) // a scope that reads itself has no known layout
    const result = strictLayoutOf(scope, seen)
    strictMemo.set(scope, result)
    return result
  }
  const strictLayoutOf = (scope: string, seen: Set<string>): Array<string | undefined> | undefined => {
    const all = byScope.get(scope) ?? []
    const items = all.filter((i) => i.branch === 0).sort((a, b) => a.position - b.position)
    if (!items.length) return undefined
    const body = scope === ROOT_SCOPE ? rootBody : scopeBody.get(scope)
    const expands = all.some((i) => STAR_PREFIX.test(i.text))
    if ((expands || all.some((i) => i.branch > 0)) && (body === undefined || !plainShape(body))) return undefined
    const key = `${scope}#0`
    const inner = new Set([...seen, scope])
    const out: Array<string | undefined> = []
    for (const item of items) {
      if (!STAR_PREFIX.test(item.text)) {
        if (UNNAMED_COLUMNS.test(item.text)) return undefined
        out.push(item.name)
        continue
      }
      const star = starItem(item.text)
      if (!star || star.opaque) return undefined
      const q = star.qualifier
      // A `using`/natural join outputs each merged column once for an
      // unqualified `*` only; `o.*` is exactly `o`'s columns.
      if (!q && merged.has(key)) return undefined
      // An unqualified `*` spans every source, so one the parser cannot name
      // (`(values …) m(id, label)`) makes its columns unknown.
      if (!q && unknownSources.has(key)) return undefined
      const srcs = (sources.get(key) ?? []).filter((src) => !q || src.alias === q || src.name === q)
      const parts = srcs.map((src) => (isDerived(src, scope, seen) ? strictLayout(src.name, inner) : undefined))
      if (!srcs.length || parts.some((part) => !part)) return undefined
      for (const column of parts.flatMap((part) => part!)) {
        if (column === undefined) return undefined
        out.push(...star.outputs(column))
      }
    }
    // Two outputs under one name: engines rename or reject them.
    const named = out.filter((c): c is string => !!c).map((c) => c.toLowerCase())
    if (new Set(named).size !== named.length) return undefined
    return out
  }
  const rootColumns = () => (unmodelled || misread ? undefined : strictLayout(ROOT_SCOPE, new Set()))
  return { raw, names, lineage, reads, unmapped, passthrough: stars.length > 0, starRaw, prefixes, bodies, bodyTexts, rootText, unionStar, unionBranches: rootBranches, unfollowed: unmodelled || misread || unknownSources.size > 0, columns: rootColumns() }
}

/** A Jinja statement tag that emits no text of its own: control flow and `set`. */
export const SILENT_JINJA_TAG = /^\{%[-+]?\s*(?:if|elif|else|endif|for|endfor|set|endset)\b[\s\S]*%\}$/

// Calls whose result does not reveal their argument: hashes, encryption and
// masking (by name, so a project's own `mask_ssn(…)` counts), a part of a
// string, a count or a length, a date reduced to a part or a difference, and a
// test that answers true or false (`regexp_like`, `contains`, `startswith`).
// Any other call (`coalesce`, `trim`, `max`, `replace`, a cast) keeps the value.
const MASKING_NAME =
  /hash|md5|hmac|fingerprint|surrogate_key|encrypt|cipher|mask|redact|anonymi[sz]e|pseudonymi[sz]e|tokeni[sz]e|obfuscate|scramble|(?:^|_)(?:sha|crc)(?:\d|_|$)/i
const MASKING_EXACT = new Set(
  "left right substr substring regexp_replace translate length len char_length character_length count count_if countif approx_count_distinct datediff date_diff timestampdiff timestamp_diff months_between age date_trunc datetrunc extract date_part datepart year regexp_like regexp_contains rlike contains startswith starts_with endswith ends_with".split(
    " ",
  ),
)
// `unmask(…)`, `decrypt(…)`, `try_detokenize(…)`, `reveal_masked(…)` undo one.
const isMaskingCall = (name: string) =>
  MASKING_EXACT.has(name.toLowerCase()) ||
  (MASKING_NAME.test(name) && !/(?:^|_)(?:de|un)|reveal|plain|clear|raw/i.test(name))
const NULL_TEST = new RegExp(String.raw`(?<![\w$."\x60])${COLUMN_REF}\s+is\s+(?:not\s+)?null\b`, "gi")

/**
 * An item's expression without the parts that do not pass a column's value
 * on: a masking call (`sha2(ssn)`, `right(ssn, 4)`, `ssn.md5()`), a null test
 * (`ssn is null`), a window or filter clause, and any query nested in it (its
 * own scope). What is left keeps the value of every column it names:
 * `coalesce(ssn, '')`, `max(ssn)`, `case … then ssn end`, `replace(ssn, '-',
 * '')`, `mode() within group (order by ssn)`.
 */
function unmaskedExpr(text: string): string {
  let e = splitAlias(text).expr
  for (let m = /\(\s*select\b/i.exec(e); m; m = /\(\s*select\b/i.exec(e))
    e = `${e.slice(0, m.index)} ${e.slice(closingParen(e, m.index) + 1)}`
  const clause = /\)\s*(?:over|filter)\s*\(/i
  for (let m = clause.exec(e); m; m = clause.exec(e)) {
    const open = m.index + m[0].length - 1
    e = `${e.slice(0, m.index + 1)} ${e.slice(closingParen(e, open) + 1)}`
  }
  const call = /(?<![\w$."\x60])((?:[A-Za-z_][\w$]*\s*\.\s*)*)([A-Za-z_][\w$]*)\s*\(/g
  for (let m = call.exec(e); m; m = call.exec(e)) {
    if (!isMaskingCall(m[2])) continue
    const open = m.index + m[0].length - 1
    e = `${e.slice(0, m.index)} ${e.slice(closingParen(e, open) + 1)}`
    call.lastIndex = m.index
  }
  return e.replace(NULL_TEST, " ")
}

/** Where `name` stands as a column in an unmasked expression: its qualifier
 *  (`c` in `c.ssn`), and whether a field or method follows (`ssn.number`,
 *  `ssn.lower()`). A call of that name (`ssn(…)`) is not the column. */
function columnUses(expr: string, name: string): Array<{ qualifier?: string; path: boolean; at: number }> {
  const re = new RegExp(
    String.raw`(?<![\w$])(?:(${SEGMENT})\s*\.\s*)?["\x60]?${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["\x60]?(?![\w$])(\s*\.)?(\s*\()?`,
    "gi",
  )
  const out: Array<{ qualifier?: string; path: boolean; at: number }> = []
  for (const m of expr.matchAll(re)) if (!m[3]) out.push({ qualifier: m[1] ? unquote(m[1]) : undefined, path: !!m[2], at: m.index! })
  return out
}

/** `name` (a source's alias) stands in the expression as a whole row (`select
 *  s`, `to_json(s)`): alone, and not as the date part of `dateadd(s, …)`, the
 *  prefix of a literal (`r'…'`, `e'…'`), the type of a typed literal (`date
 *  '2024-01-01'`), or a type or field name after `as` (`cast(x as date)`,
 *  `struct(o.id as o)`). */
const NOT_A_ROW_BEFORE = /(?:(?<![\w$.])(?:dateadd|timestampadd|timeadd|date_add|datetime_add|timestamp_add)\s*\(|(?<![\w$.])as\s)\s*$/i
function namesRow(expr: string, name: string): boolean {
  // Blanked in place, so the offsets still hold.
  const e = expr.replace(TYPED_LITERAL, (literal) => " ".repeat(literal.length))
  return columnUses(e, name).some(
    (use) => !use.qualifier && !use.path && !NOT_A_ROW_BEFORE.test(e.slice(0, use.at)) && !/^["\x60]?[\w$]+["\x60]?'/.test(e.slice(use.at)),
  )
}

/** Calls that output columns the SQL never names: a struct or array expanded
 *  (`unnest(payload)`, `untuple(t)`, `inline(arr)`), a name or position
 *  resolved at run time (`identifier($col)`, `$2`). */
const UNNAMED_COLUMNS = /(?<![\w$."`])(?:unnest|untuple|inline(?:_outer)?|identifier)\s*\(|(?<![\w$])\$\d+/i

/** A source whose columns go by names the SQL gives them there: an alias with
 *  a column list after a Jinja relation (`{{ ref('c') }} as t(id, e)`), a
 *  `pivot` / `unpivot`, or a `columns(…)` selector anywhere. */
const RENAMING_SOURCE =
  /\}\}\s+(?:as\s+)?(?!(?:using|on|where|group|order|limit|union|join|left|right|inner|full|cross|natural|lateral|qualify|having|window|tablesample|sample)\b)[A-Za-z_]\w*\s*\(|(?<![\w$."`])(?:un)?pivot\b|(?<![\w$."`])columns\s*\(/i

/**
 * Every output column of the final query is named by a select item the parser
 * understood: the SQL is modelled and read as written (a final query without a
 * select list, `table c` or `from c`, is unmodelled), and no item of any
 * branch of the root scope is Jinja that may stand for columns, a source as a
 * whole row (`select c`, `to_json(c)`, as `namesRow` reads it), or a call that
 * outputs unnamed columns (`UNNAMED_COLUMNS`), and no source gives its columns
 * other names (`RENAMING_SOURCE`). A `*` is left to the caller.
 */
export function explicitProjection(sql: string): boolean {
  const { items, sources, unmodelled, misread, jinjaItems } = parseSelects(sql)
  if (unmodelled || misread || RENAMING_SOURCE.test(sql)) return false
  const root = items.filter((i) => i.scope === ROOT_SCOPE)
  return (
    root.length > 0 &&
    root.every((item) => {
      if (jinjaItems.has(item) || UNNAMED_COLUMNS.test(item.text)) return false
      // A source's alias, name, and for an unaliased `ref`/`source` its model.
      const rows = (sources.get(`${ROOT_SCOPE}#${item.branch}`) ?? []).flatMap((src) => {
        const model = !src.alias && /["']([^"']+)["'][^"']*$/.exec(src.short ?? src.name)?.[1]
        return [src.alias, src.name, src.short, model || undefined].filter((x): x is string => !!x)
      })
      const { expr } = splitAlias(item.text)
      return !rows.some((row) => namesRow(expr, row))
    })
  )
}

/** What a `*` select item passes on: which source it spans and under which
 *  names it carries a column (`* exclude (a)`, `* except (a)`, `* replace (f(a)
 *  as a)`, `* rename (a as b)`, in any combination). `undefined` for an item
 *  that is not a star; `opaque` for one whose columns cannot be named
 *  (`object_construct(*)`, `struct(t.*)`, `* ilike '…'`). */
interface StarItem {
  qualifier?: string
  opaque?: boolean
  /** The names `column` leaves the star under: none when it is excluded or
   *  replaced by an expression, its new name when renamed. */
  carries: (column: string) => string[]
  /** The output column `column` becomes, raw or not: none when excluded, its
   *  new name when renamed (a `replace` keeps the slot and the name). */
  outputs: (column: string) => string[]
}

const STAR_ONLY_CALL = new RegExp(String.raw`(?<![\w$."\x60])([A-Za-z_][\w$]*)\s*\(\s*(?:${SEGMENT}\s*\.\s*)*\*\s*\)`, "g")
const STAR_HEAD = new RegExp(String.raw`^((?:${SEGMENT}\s*\.\s*)*)\*`)
const SEGMENT_ONLY = new RegExp(String.raw`^${SEGMENT}$`)

/** Words that are never a source's alias: join and clause keywords, and the
 *  FROM-item modifiers whose columns `plainShape` does not follow. */
const PLAIN_NOT_ALIAS = new Set(
  ("select from where group order by limit qualify having window offset fetch into for union intersect except minus " +
    "join inner left right full outer cross natural lateral on using as pivot unpivot match_recognize tablesample " +
    "sample at before changes asof positional semi anti view with ordinality values table unnest connect start").split(" "),
)
const CLAUSE_WORDS = new Set("where group order limit qualify having window offset fetch into for union intersect except minus".split(" "))
const JOIN_LEAD = new Set("join inner left right full cross natural lateral asof positional semi anti".split(" "))

/**
 * Whether a select's text (a CTE or subquery body, or the final query) has a
 * shape whose output columns the parser follows: `select [distinct] … from`
 * plain sources (names or parenthesised subqueries, with an optional alias
 * and no column list) joined by `,` or `[inner|left|right|full [outer]|cross]
 * join … on …|using (…)`, then only `where`, `group by`, `qualify`,
 * `order by`, `limit`, and branches joined by `union [all]`. Anything else
 * (`pivot`, `unpivot`, `match_recognize`, `lateral`, table functions,
 * `tablesample`, `at`/`changes`, `natural`/`asof`/`positional` joins,
 * `union by name`, `intersect`, `except`, `minus`, `having`, `window`, `into`,
 * …) is not followed.
 */
function plainShape(body: string): boolean {
  let text = body.replace(/'(?:[^']|'')*'/g, "''").replace(/;\s*$/, "")
  // Each parenthesised group (a subquery, a call's arguments) becomes `()`.
  let flat = ""
  for (let i = 0, depth = 0; i < text.length; i++) {
    const c = text[i]
    if (c === "(") {
      if (depth++ === 0) flat += " () "
    } else if (c === ")") depth = Math.max(0, depth - 1)
    else if (depth === 0) flat += c
  }
  text = flat
  const tokens = [...text.matchAll(/"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[A-Za-z_][\w$]*|\(\)|''|\d+(?:\.\d+)?|[^\s\w]/g)].map((m) => m[0])
  const word = (t: string | undefined) => (t && /^[A-Za-z_]/.test(t) ? t.toLowerCase() : undefined)
  const isName = (t: string | undefined) => !!t && (/^["`[]/.test(t) || (!!word(t) && !PLAIN_NOT_ALIAS.has(word(t)!)))
  let i = 0
  const at = (k = 0) => word(tokens[i + k])
  const end = () => i >= tokens.length
  // `[inner|left|right|full [outer]|cross] join`; any other join word fails.
  const join = (): boolean | undefined => {
    const w = at()
    if (w === "join") return (i += 1), true
    if (w === "inner" || w === "cross") return at(1) === "join" ? ((i += 2), true) : false
    if (w === "left" || w === "right" || w === "full") {
      if (at(1) === "join") return (i += 2), true
      if (at(1) === "outer" && at(2) === "join") return (i += 3), true
      return false
    }
    return JOIN_LEAD.has(w ?? "") ? false : undefined
  }
  const source = (): boolean => {
    if (tokens[i] === "()") i++
    else if (isName(tokens[i])) {
      i++
      while (tokens[i] === "." && isName(tokens[i + 1])) i += 2
    } else return false
    if (at() === "as") {
      if (!isName(tokens[i + 1])) return false
      i += 2
    } else if (isName(tokens[i])) i++
    // A column list after the alias, or a call (a table function), renames or
    // computes columns.
    return tokens[i] !== "()" && tokens[i] !== "."
  }
  const branch = (): boolean => {
    if (at() !== "select") return false
    i++
    if (at() === "distinct") i++
    while (!end() && at() !== "from") {
      if (CLAUSE_WORDS.has(at() ?? "")) return tail()
      i++
    }
    if (end()) return true
    i++ // from
    if (!source()) return false
    for (;;) {
      if (end()) return true
      if (tokens[i] === ",") {
        i++
        if (!source()) return false
        continue
      }
      const j = join()
      if (j === false) return false
      if (j === true) {
        if (!source()) return false
        if (at() === "using") {
          if (tokens[i + 1] !== "()") return false
          i += 2
        } else if (at() === "on") {
          i++
          while (!end() && tokens[i] !== "," && !CLAUSE_WORDS.has(at() ?? "") && !(JOIN_LEAD.has(at() ?? "") && tokens[i + 1] !== "()")) i++
        }
        continue
      }
      return tail()
    }
  }
  // `where`, `group by`, `qualify`, `order by`, `limit`, in any order, then
  // the end or `union [all]` and another branch.
  const tail = (): boolean => {
    for (;;) {
      if (end()) return true
      const w = at()
      if (w === "union") {
        i++
        if (at() === "all") i++
        return branch()
      }
      if (w === "group" || w === "order") {
        if (at(1) !== "by") return false
        i += 2
      } else if (w === "where" || w === "qualify" || w === "limit") i++
      else return false
      while (!end() && !CLAUSE_WORDS.has(at() ?? "")) i++
    }
  }
  return branch()
}

function starItem(text: string): StarItem | undefined {
  const head = STAR_HEAD.exec(text)
  if (!head) {
    // A positional column (`$2`), a column pattern (`columns('ss.')`) or a name
    // resolved at run time (`identifier('ssn')`, `identifier($col)`) names nothing.
    if (/(?<![\w$])\$\d+/.test(text) || /(?<![\w$.])(?:columns|identifier)\s*\(/i.test(text))
      return { opaque: true, carries: (c) => [c], outputs: (c) => [c] }
    // A `*` inside the item that is not a multiplication (an operand on both
    // sides): `object_construct(*)`, `struct(t.*)`, `as struct *`. `count(*)`
    // reads no column, and neither does a count or a masking call over the
    // row (`count(o.*)`, `hash(*)`, `hash_agg(c.*)`): each stands as a plain
    // operand.
    const t = text.replace(STAR_ONLY_CALL, (call, name: string) => (isMaskingCall(name) ? " 0 " : call))
    for (let i = t.indexOf("*"); i >= 0; i = t.indexOf("*", i + 1)) {
      const prev = /(\S)\s*$/.exec(t.slice(0, i))?.[1]
      const next = /^\s*(\S)/.exec(t.slice(i + 1))?.[1]
      const product = !!prev && /[\w$)"'\x60\]]/.test(prev) && !!next && /[\w$("'\x60.+-]/.test(next)
      if (!product) return { opaque: true, carries: (c) => [c], outputs: (c) => [c] }
    }
    return undefined
  }
  const segments = [...head[1].matchAll(new RegExp(SEGMENT, "g"))].map((m) => unquote(m[0]))
  const qualifier = segments.length ? segments[segments.length - 1] : undefined
  const dropped = new Set<string>()
  // Entries of `replace (…)` then `rename (…)`, in the order they apply: the
  // unmasked expression each entry's value comes from, and its name.
  const steps: Array<{ kind: "replace" | "rename"; from?: string; expr: string; to: string }> = []
  let rest = text.slice(head[0].length)
  while (rest.trim()) {
    const m = /^\s*(exclude|except|replace|rename)\b\s*/i.exec(rest)
    if (!m) return { qualifier, opaque: true, carries: (c) => [c], outputs: (c) => [c] }
    rest = rest.slice(m[0].length)
    let list: string
    if (rest.startsWith("(")) {
      const close = closingParen(rest, 0)
      list = rest.slice(1, close)
      rest = rest.slice(close + 1)
    } else {
      // One bare entry: `exclude ssn`, `rename a as b`.
      const bare = new RegExp(String.raw`^${SEGMENT}(?:\s+as\s+${SEGMENT})?`, "i").exec(rest)
      if (!bare) return { qualifier, opaque: true, carries: (c) => [c], outputs: (c) => [c] }
      list = bare[0]
      rest = rest.slice(bare[0].length)
    }
    const kind = m[1].toLowerCase()
    for (const entry of topLevelItems(list)) {
      if (!entry.trim()) continue
      if (kind === "exclude" || kind === "except") {
        if (!SEGMENT_ONLY.test(entry.trim())) return { qualifier, opaque: true, carries: (c) => [c], outputs: (c) => [c] }
        dropped.add(unquote(entry.trim()))
        continue
      }
      // `expr as name`: a raw column under `name`, or an expression that masks it.
      const item = describeItem(entry)
      const { alias } = splitAlias(item.text)
      if (!alias) return { qualifier, opaque: true, carries: (c) => [c], outputs: (c) => [c] }
      steps.push({ kind: kind as "replace" | "rename", from: item.rawColumn, expr: unmaskedExpr(item.text), to: unquote(alias) })
    }
  }
  // Each list applies to the star's own columns, not to the list before it:
  // the column keeps its slot unless it is excluded or replaced by an
  // expression that does not name it; every `replace` entry naming it holds
  // its value too; a `rename` then renames whatever name comes out.
  const carries = (column: string) => {
    const names = new Set<string>()
    const replaced = steps.filter((step) => step.kind === "replace" && step.to === column)
    if (!dropped.has(column) && (!replaced.length || replaced.some((step) => columnUses(step.expr, column).length > 0)))
      names.add(column)
    for (const step of steps)
      if (step.kind === "replace" && step.to !== column && columnUses(step.expr, column).length > 0) names.add(step.to)
    const renamed = (name: string) => steps.find((step) => step.kind === "rename" && step.from === name)?.to ?? name
    return [...new Set([...names].map(renamed))]
  }
  const outputs = (column: string) =>
    dropped.has(column) ? [] : [steps.find((step) => step.kind === "rename" && step.from === column)?.to ?? column]
  return { qualifier, carries, outputs }
}

const wordIn = (text: string | undefined, word: string, dotted = true) =>
  !!text &&
  new RegExp(
    `(?<![\\w$${dotted ? "" : "."}])["\x60]?${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["\x60]?(?![\\w$${dotted ? "" : "."}])`,
    "i",
  ).test(text)

/** Whether raw columns of a model's SQL can reach its final output raw. */
export interface RawReach {
  /** Every select item of the SQL, as `selectItems` returns them. */
  items: SelectItem[]
  /** The item's output keeps `column`'s value: it names the column outside any
   *  masking call (`ssn`, `coalesce(ssn, '')`, not `sha2(ssn)`), or outputs an
   *  unmasked value under that name (`tax_id_number as ssn`). */
  carries: (item: SelectItem, column: string) => boolean
  /** The value this item outputs may reach the model's final output unmasked. */
  reaches: (item: SelectItem) => boolean
  /** The item may pass `column`'s value on to the final output unmasked: it
   *  carries it and reaches the output, or is a `*` that does not exclude or
   *  mask it and whose name for it reaches the output. Always, when the SQL's
   *  quoting or select prefix may have been misread. */
  passes: (item: SelectItem, column: string) => boolean
  /** The final output may expose a column named `column` raw, from anywhere in
   *  the SQL: some item carries it and reaches the output (as `passes` judges
   *  an item on a changed line), or a table's columns leave a select unnamed
   *  (a `*`, the table as a whole row, a table function or `unpivot` over the
   *  column) and that reaches the output. Always, for SQL the parser does not
   *  model. */
  mayExpose: (column: string) => boolean
  /** The 1-based `line` sits in a clause that selects nothing: it is outside
   *  every FROM/JOIN source, and the nearest clause word before it, outside
   *  closed parentheses, is `where`, `group by`, `order by`, `partition by`,
   *  `having`, `qualify` or `on`. `false` when that cannot be told. */
  inClause: (line: number) => boolean
}

// Jinja expressions are masked to `_`, a word character: one glued to a clause
// word (`{{ config() }}select`, `from{{ ref('x') }}`) hides that word.
const JINJA_GLUED_KEYWORD =
  /\}\}(?=(?:select|from|join|union|intersect|except|minus|with|where|on|using|as)\b)|(?<![\w$])(?:select|from|join|union|intersect|except|minus|with|where|on|using|as)(?=\{\{)/i
const CLAUSE_WORD =
  /^(select|from|join|where|group\s+by|order\s+by|partition\s+by|having|qualify|on|using|limit|offset|window|with|union|intersect|except|minus|fetch|into|values)\b/i
const SELECTS_NOTHING = /^(?:where|group by|order by|partition by|having|qualify|on)$/i

/**
 * Follows a raw column from the select item that reads it to the model's final
 * output, on SQL that may still hold Jinja. The answer is "may reach": it is
 * `false` only when every query that can read the item's scope is known and
 * none passes the column on raw, so an unknown shape counts as reaching.
 *
 * An item of the final select reaches the output. An item of a CTE or a FROM
 * subquery reaches it when a query reading that scope (in its FROM/JOIN list,
 * or correlated from a query nested in one that does) selects the item's
 * output name raw, or through a `*` that spans the scope and neither excludes
 * nor masks it, or in an expression that keeps its value (`coalesce(x, '')`,
 * `max(x)`, a field `x.v`), and that query's own output reaches it in turn
 * (`with a as (select ssn as x …), b as (select x from a) select x from b`). A
 * column is read wherever its name stands in an item's unmasked expression
 * (`unmaskedExpr`), so no kind of expression hides one. A query that names it
 * only inside masking calls (`sha2(x)`, `right(x, 4)`), or not at all, stops it.
 *
 * Counted as reaching, because the names leaving them are unknown:
 * a nested query that is not a FROM source (a scalar subquery in a select
 * list, a `lateral` subquery, a parenthesised set-operation branch); a reader
 * whose source list names the column (`unpivot (v for k in (ssn))`,
 * `unnest(s.ssn)`); a reader selecting the scope as a whole row (`select s`,
 * `to_json(s)`), expanding it as a struct (`ssn.*`), with a `*` that cannot be
 * named (`object_construct(*)`), or with a Jinja expression that may stand for
 * columns; a reader whose sources did not parse, matched by name alone; and any
 * SQL the parser does not model as a whole (`ParsedSelects.unmodelled` and
 * `misread`: column lists on a CTE or an alias, a parenthesised `with` or
 * set-operation branch, `union by name`, a clause word used as a column name,
 * quoting it may misread), a Jinja expression glued to a clause word, or a
 * Jinja statement other than control flow. Set-operation branches that do not
 * line up item for item, and a name that came out of Jinja, count as reaching
 * too. The operand of `in` / `exists` / `any` / `some` / `all` decides a
 * condition and reaches nothing.
 */
export function rawReach(sql: string): RawReach {
  const parsed = parseSelects(sql)
  const { items, sources, sourceText, unknownSources, predicates, jinjaItems, jinjaCalls, sourceRanges, scopeOpen, scopeParent } = parsed
  // The scopes a nested query sits in, nearest first. Nesting past any real
  // model's depth is not followed.
  const MAX_DEPTH = 64
  const ancestors = (scope: string) => {
    const out: string[] = []
    for (let up = scopeParent.get(scope); up !== undefined && out.length <= MAX_DEPTH; up = scopeParent.get(up)) out.push(up)
    return out
  }
  const tooDeep = [...scopeParent.keys()].some((scope) => ancestors(scope).length > MAX_DEPTH)
  const opaque =
    tooDeep ||
    parsed.unmodelled ||
    parsed.misread ||
    JINJA_GLUED_KEYWORD.test(sql) ||
    !(sql.match(/\{%[\s\S]*?%\}/g) ?? []).every((t) => SILENT_JINJA_TAG.test(t))
  const firstNames = new Map<string, string | undefined>()
  const byKey = new Map<string, SelectItem[]>()
  for (const item of items) {
    const key = `${item.scope}#${item.branch}`
    const list = byKey.get(key)
    if (list) list.push(item)
    else byKey.set(key, [item])
    if (item.branch === 0) firstNames.set(`${item.scope}\u0000${item.position}`, item.name)
  }
  // A name that came out of Jinja (`ssn as {{ col }}`) is not known.
  const unknownName = (name: string | undefined) => !name || /_{4,}/.test(name)
  const scopes = new Set(items.map((i) => i.scope))
  const fromSubqueries = new Set<string>()
  for (const list of sources.values()) for (const src of list) if (src.name.includes(">")) fromSubqueries.add(src.name)
  // The operand of a condition, at any depth. One inside a FROM source
  // (`pivot (… for k in (select …))`) is not a condition.
  const conditions = new Set(
    [...predicates].filter((scope) => {
      const at = scopeOpen.get(scope)
      return at === undefined || !sourceRanges.some(([from, to]) => from <= at && at < to)
    }),
  )
  const inPredicate = (scope: string) => conditions.has(scope) || ancestors(scope).some((up) => conditions.has(up))
  const naming = (src: Source) => [src.alias, src.name, src.short].filter((x): x is string => !!x)
  const stars = new Map<SelectItem, StarItem | undefined>()
  const starOf = (item: SelectItem) => {
    if (!stars.has(item)) stars.set(item, starItem(item.text))
    return stars.get(item)
  }
  // A `*` over the select's sources (`*`, `t.*`, with or without modifiers),
  // as opposed to an item that reads columns it does not name
  // (`object_construct(*)`, `coalesce(a.ssn, identifier($col))`).
  const spanning = (item: SelectItem) => {
    const star = starOf(item)
    return !!star && STAR_HEAD.test(item.text)
  }
  // An item's expression without its masked parts (`unmaskedExpr`): a column it
  // still names keeps its value. A spanning `*` names no column it reads.
  const exprs = new Map<SelectItem, string>()
  const exprOf = (item: SelectItem) => {
    let expr = exprs.get(item)
    if (expr === undefined) exprs.set(item, (expr = spanning(item) ? "" : unmaskedExpr(item.text)))
    return expr
  }
  // `ssn collate "C"` reads as an implicit alias: the output name is not known.
  const namedByGuess = (item: SelectItem) => jinjaItems.has(item) || /\bcollate\s+\S+$/i.test(item.text)

  // Every select whose rows can reach an output (not the operand of a
  // condition): its own sources, those of the selects it is nested in, the
  // words of its source list, and its items by the identifiers they name.
  interface Select {
    key: string
    scope: string
    items: SelectItem[]
    own: Source[]
    outer: Source[]
    /** Sources that did not parse, here or in an enclosing select. */
    blind: boolean
    /** Every identifier in the source list (`s.tags` → `s`, `tags`). */
    words: Set<string>
    /** Identifiers of the source list that stand alone (no dot beside them). */
    bare: Set<string>
    stars: SelectItem[]
    jinja: SelectItem[]
    calls: SelectItem[]
    /** Non-star items by each identifier their unmasked expression names. */
    byWord: Map<string, SelectItem[]>
  }
  const WORD = /["\x60]?([A-Za-z_][\w$]*)["\x60]?/g
  const BARE = /(?<![\w$."\x60])["\x60]?([A-Za-z_][\w$]*)["\x60]?(?![\w$."\x60])/g
  const keyed = tooDeep ? [] : [...sources.keys()].map((key) => ({ key, scope: key.slice(0, key.lastIndexOf("#")) }))
  const keysOfScope = new Map<string, Array<{ key: string; scope: string }>>()
  for (const sel of keyed) {
    const list = keysOfScope.get(sel.scope)
    if (list) list.push(sel)
    else keysOfScope.set(sel.scope, [sel])
  }
  const selects: Select[] = keyed
    .filter((sel) => !inPredicate(sel.scope))
    .map((sel) => {
      const enclosing = ancestors(sel.scope).flatMap((up) => keysOfScope.get(up) ?? [])
      const text = sourceText.get(sel.key) ?? ""
      const out: Select = {
        ...sel,
        items: byKey.get(sel.key) ?? [],
        own: sources.get(sel.key) ?? [],
        outer: enclosing.flatMap((o) => sources.get(o.key) ?? []),
        blind: unknownSources.has(sel.key) || enclosing.some((o) => unknownSources.has(o.key)),
        words: new Set([...text.matchAll(WORD)].map((m) => m[1].toLowerCase())),
        bare: new Set([...text.matchAll(BARE)].map((m) => m[1].toLowerCase())),
        stars: [],
        jinja: [],
        calls: [],
        byWord: new Map(),
      }
      for (const item of out.items) {
        if (jinjaItems.has(item)) out.jinja.push(item)
        if (jinjaCalls.has(item)) out.calls.push(item)
        if (starOf(item)) out.stars.push(item)
        if (spanning(item)) continue
        for (const word of new Set([...exprOf(item).matchAll(WORD)].map((m) => m[1].toLowerCase()))) {
          const list = out.byWord.get(word)
          if (list) list.push(item)
          else out.byWord.set(word, [item])
        }
      }
      return out
    })
  // The items of a select that may name `name`. A quoted name that is not one
  // word (`"Tax Ref"`, `"a.b"`) is in no word index: every item is looked at.
  const itemsNaming = (sel: Select | undefined, name: string) =>
    !sel ? [] : /^[A-Za-z_][\w$]*$/.test(name) ? (sel.byWord.get(name) ?? []) : sel.items.filter((i) => !spanning(i))
  const selectsOfScope = new Map<string, Select[]>()
  const selectByKey = new Map<string, Select>()
  for (const sel of selects) {
    selectByKey.set(sel.key, sel)
    const list = selectsOfScope.get(sel.scope)
    if (list) list.push(sel)
    else selectsOfScope.set(sel.scope, [sel])
  }
  // The names an item's value leaves its select under: its own output name,
  // and that of any item of the same select reading it by its alias (`ssn as
  // raw, raw as tax_ref`), which some engines allow.
  const leaving = new Map<SelectItem, Array<string | undefined>>()
  const leavesAs = (item: SelectItem) => {
    let out = leaving.get(item)
    if (out) return out
    const sel = selectByKey.get(`${item.scope}#${item.branch}`)
    const names = new Set<string | undefined>()
    const seen = new Set([item])
    for (const queue = [item]; queue.length; ) {
      const cur = queue.pop()!
      names.add(namedByGuess(cur) ? undefined : outName(cur))
      if (!cur.name) continue
      for (const other of itemsNaming(sel, cur.name)) {
        if (seen.has(other) || !columnUses(exprOf(other), cur.name).some((use) => !use.qualifier)) continue
        seen.add(other)
        queue.push(other)
      }
    }
    leaving.set(item, (out = [...names]))
    return out
  }
  // The columns a select outputs, in order, when the SQL gives them: each item
  // is one column, and a plain `*` over one CTE or subquery is that scope's
  // columns. Not known for a `*` over a table, over a join, with modifiers, or
  // for a Jinja list.
  interface Layout {
    names: Array<string | undefined>
    /** The output position each item starts at. */
    offsets: Map<SelectItem, number>
    /** For a `*` item, the columns it expands to. */
    spans: Map<SelectItem, Array<string | undefined>>
  }
  const layouts = new Map<Select, Layout | undefined>()
  const layoutOf = (sel: Select): Layout | undefined => {
    if (layouts.has(sel)) return layouts.get(sel)
    layouts.set(sel, undefined) // a scope that reads itself has no known layout
    const out: Layout = { names: [], offsets: new Map(), spans: new Map() }
    for (const item of sel.items) {
      out.offsets.set(item, out.names.length)
      const star = starOf(item)
      if (!star) {
        if (jinjaItems.has(item)) return undefined
        out.names.push(namedByGuess(item) ? undefined : item.name)
        continue
      }
      if (star.opaque || !STAR.test(item.text) || sel.blind) return undefined
      const spanned = star.qualifier ? sel.own.filter((src) => naming(src).includes(star.qualifier!)) : sel.own
      const source = spanned.length === 1 && sel.own.length === (star.qualifier ? sel.own.length : 1) ? spanned[0] : undefined
      const first = source && source.name !== sel.scope ? selectsOfScope.get(source.name)?.[0] : undefined
      const columns = first && layoutOf(first)?.names
      if (!columns) return undefined
      out.spans.set(item, columns)
      out.names.push(...columns)
    }
    layouts.set(sel, out)
    return out
  }
  // Set-operation branches pair their columns by position. A scope's branches
  // line up when every branch's columns are known and as many. A union of bare
  // `select *` over tables only is followed by name: nothing this file names
  // enters it. Otherwise the name a column leaves the scope under is unknown.
  const misaligned = new Map<string, boolean>()
  const branchesMisaligned = (scope: string) => {
    let out = misaligned.get(scope)
    if (out === undefined) {
      const branches = selectsOfScope.get(scope) ?? []
      const tableStar = (sel: Select) =>
        sel.items.length === 1 &&
        STAR.test(sel.items[0].text) &&
        !sel.blind &&
        sel.own.length > 0 &&
        sel.own.every((src) => !scopes.has(src.name))
      const widths = branches.map((sel) => layoutOf(sel)?.names.length)
      out = branches.length > 1 && !branches.every(tableStar) && widths.some((w) => w === undefined || w !== widths[0])
      misaligned.set(scope, out)
    }
    return out
  }
  // The name the column at `position` of a select leaves its scope under: a
  // later set-operation branch outputs under the first branch's names.
  const nameAt = (sel: Select | undefined, position: number | undefined, own: string | undefined) => {
    const first = sel && selectsOfScope.get(sel.scope)?.[0]
    if (!sel || !first || first === sel) return own
    const names = layoutOf(first)?.names
    return names && position !== undefined ? names[position] : own
  }
  const outName = (item: SelectItem) => {
    if (item.branch === 0) return item.name
    const sel = selectByKey.get(`${item.scope}#${item.branch}`)
    const layout = sel && layoutOf(sel)
    if (!layout) return firstNames.get(`${item.scope}\u0000${item.position}`) ?? item.name
    return nameAt(sel, layout.offsets.get(item), item.name)
  }
  // The name a `*` item passes `carried` on under (`column` being its name in
  // the scope the `*` spans).
  const starName = (sel: Select, item: SelectItem, column: string, carried: string) => {
    const layout = layoutOf(sel)
    const at = layout?.spans.get(item)?.indexOf(column)
    return layout && at !== undefined && at >= 0 ? nameAt(sel, layout.offsets.get(item)! + at, carried) : carried
  }
  // The selects that can read a scope: those naming it in FROM/JOIN, those
  // nested in one that does (a correlated read), those whose source list names
  // it without parsing it as a source, and those whose sources did not parse.
  const readersByName = new Map<string, Set<Select>>()
  const blindSelects = selects.filter((sel) => sel.blind)
  for (const sel of selects) {
    for (const name of new Set([...sel.own.map((src) => src.name), ...sel.outer.map((src) => src.name), ...sel.bare])) {
      const set = readersByName.get(name)
      if (set) set.add(sel)
      else readersByName.set(name, new Set([sel]))
    }
  }
  const readers = new Map<string, Select[]>()
  const readersOf = (scope: string) => {
    let out = readers.get(scope)
    if (!out) readers.set(scope, (out = [...new Set([...(readersByName.get(scope) ?? []), ...blindSelects])]))
    return out
  }

  const reach = (scope: string, given: string | undefined, seen: Set<string>): boolean => {
    if (scope === ROOT_SCOPE) return true
    if (scope.includes(">")) {
      if (inPredicate(scope)) return false
      // Not a FROM source: a scalar subquery, a lateral or a set-operation branch.
      if (!fromSubqueries.has(scope)) return true
    }
    if (unknownName(given) || branchesMisaligned(scope)) return true
    const name = given!
    const visit = `${scope}\u0000${name}`
    if (seen.has(visit)) return false
    seen.add(visit)
    for (const sel of readersOf(scope)) {
      const own = sel.own.filter((src) => src.name === scope)
      const outer = sel.outer.filter((src) => src.name === scope)
      const blind = sel.blind || (!own.length && !outer.length)
      // A table function, `unpivot` or array join over the column moves its
      // values under another name.
      if (sel.words.has(name) || (!/^[A-Za-z_][\w$]*$/.test(name) && wordIn(sourceText.get(sel.key), name))) return true
      if (sel.jinja.length) return true
      const scopeNames = new Set([...own, ...outer].flatMap(naming))
      let others: Set<string> | undefined
      const otherNames = () =>
        (others ??= new Set([...sel.own, ...sel.outer].filter((src) => src.name !== scope).flatMap(naming)))
      // A qualifier names the scope, or no source the parser knows: an alias it
      // did not read (`src pivot (…) p`) may still be the scope, so that counts.
      const fromScope = (qualifier?: string) =>
        !qualifier || blind || scopeNames.has(qualifier) || !otherNames().has(qualifier)
      const carriedOn = (item: SelectItem) => leavesAs(item).some((as) => reach(sel.scope, as, seen))
      // A macro call naming the column may emit it raw (`dbt.safe_cast("ssn", …)`).
      for (const item of sel.calls) if (wordIn(jinjaCalls.get(item), name) && carriedOn(item)) return true
      for (const item of sel.stars) {
        const star = starOf(item)!
        // An unqualified `*` spans the select's own sources only; an item that
        // cannot be named (`identifier($col)`) may read the selects around it.
        if (star.qualifier ? !fromScope(star.qualifier) : !own.length && !blind && (spanning(item) || !outer.length)) continue
        // `x.*` over a struct column named like the output expands its fields.
        if (star.qualifier === name && !scopeNames.has(name)) return true
        if (star.opaque) return true
        if (star.carries(name).some((carried) => reach(sel.scope, starName(sel, item, name, carried), seen))) return true
      }
      // The name read where its value is kept: raw, in an expression outside
      // masking calls, or as the head of a field or method (`tax.v`,
      // `tax.lower()`) when it is not itself a source's name.
      const isSource = scopeNames.has(name) || otherNames().has(name)
      for (const item of itemsNaming(sel, name))
        if (columnUses(exprOf(item), name).some((use) => (use.path ? !isSource : fromScope(use.qualifier))) && carriedOn(item))
          return true
      // The scope as a whole row: `select s from src s`, `to_json(s)`. A reader
      // whose sources did not parse may read it under its own name.
      for (const alias of blind ? new Set([...scopeNames, scope]) : scopeNames)
        for (const item of itemsNaming(sel, alias))
          if (namesRow(exprOf(item), alias) && carriedOn(item)) return true
    }
    return false
  }
  const memo = new Map<string, boolean>()
  const reachMemo = (scope: string, name: string | undefined) => {
    const key = `${scope}\u0000${name ?? "\u0000"}`
    let out = memo.get(key)
    if (out === undefined) memo.set(key, (out = reach(scope, name, new Set())))
    return out
  }
  // The item's output keeps `column`'s value: its unmasked expression still
  // names the column, or it outputs some unmasked value under that name
  // (`tax_id_number as ssn`), or Jinja in it may stand for it.
  const carries = (item: SelectItem, column: string) => {
    if (jinjaItems.has(item) || wordIn(jinjaCalls.get(item), column)) return true
    const expr = exprOf(item)
    // As the PII rule reads a word: `$` ends one there (`ssn$raw`).
    if (columnUses(expr, column).length > 0 || new RegExp(`\\b${column.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(expr)) return true
    // Some other column, unmasked, under the PII name: an identifier that is
    // neither a call nor a keyword is left in the expression.
    // The type of a cast or of a typed literal is not one (`cast(null as
    // varchar) as ssn`, `md5(x)::varchar as ssn`, `date '1900-01-01' as dob`).
    const values = expr.replace(TYPED_LITERAL, " ").replace(/::\s*["\x60]?[\w$]+["\x60]?(?:\s*\([\d\s,]*\))?/g, " ").replace(/(?<![\w$.])as\s+[\w$]+(?:\s*\([\d\s,]*\))?\s*(?=\))/gi, " ")
    return (
      item.name === column &&
      [...values.matchAll(/(?<![\w$])["\x60]?([A-Za-z_][\w$]*)["\x60]?(?![\w$])(\s*\()?/g)].some(
        (m) => !m[2] && !EXPR_KEYWORDS.has(m[1].toLowerCase()),
      )
    )
  }
  const reaches = (item: SelectItem) => opaque || leavesAs(item).some((as) => reachMemo(item.scope, as))
  const passes = (item: SelectItem, column: string) => {
    // The item's own text cannot be trusted: nothing shows the column masked.
    if (parsed.misread) return true
    const star = starOf(item)
    if (!star) return carries(item, column) && reaches(item)
    const sel = selectByKey.get(`${item.scope}#${item.branch}`)
    // `ssn.*` expands a struct column's fields under names of their own.
    if (star.opaque || (star.qualifier === column && !sel?.own.some((src) => naming(src).includes(column))))
      return opaque || reachMemo(item.scope, undefined)
    return star.carries(column).some((name) => opaque || reachMemo(item.scope, sel ? starName(sel, item, column, name) : name))
  }
  const exposeMemo = new Map<string, boolean>()
  const mayExpose = (column: string) => {
    if (opaque) return true
    let out = exposeMemo.get(column)
    if (out !== undefined) return out
    out =
      // Any item of the model, judged as `passes` judges one on the changed line.
      items.some((i) => !spanning(i) && carries(i, column) && reaches(i)) ||
      // A table's columns that leave a select without being named: the SQL
      // does not list them, so the table may hold the column.
      selects.some((sel) => {
        // A CTE that reads its own name reads the table of that name.
        const isTable = (src: Source) => !scopes.has(src.name) || src.name === sel.scope
        const tables = sel.own.filter(isTable)
        // A nested query also reads the tables of the selects around it.
        const around = ancestors(sel.scope)
        const outerTables = sel.outer.filter((src) => !scopes.has(src.name) || around.includes(src.name))
        // A table as a whole row (`to_json(c) as payload`): the column leaves
        // under the item's name. A `ref` or `source` read without an alias is
        // also named by its model.
        const rows = [...tables, ...outerTables].flatMap((src) => {
          const jinja = src.short ?? src.name
          const model = !src.alias && jinja.startsWith("{{") && /["']([^"']+)["'][^"']*$/.exec(jinja)?.[1]
          return model ? [...naming(src), model] : naming(src)
        })
        if (rows.some((t) => itemsNaming(sel, t).some((item) => namesRow(exprOf(item), t) && reaches(item)))) return true
        // An item that cannot be named may read a table of the selects around it.
        if (outerTables.length && sel.stars.some((item) => !spanning(item))) return true
        if (!tables.length && !unknownSources.has(sel.key)) return false
        // A table function, `unpivot` or array join over the column in the
        // source list moves its values under a name of its own.
        if (sel.words.has(column)) return true
        // A Jinja column list, alone or glued to a `*` (`a.* {{ extra() }}`).
        if (sel.jinja.length && reachMemo(sel.scope, column)) return true
        const tableNames = new Set(tables.flatMap(naming))
        const derivedNames = new Set(sel.own.filter((src) => !isTable(src)).flatMap(naming))
        return sel.stars.some((item) => {
          const star = starOf(item)!
          // A `*` qualified by a CTE or subquery passes that scope's columns only.
          if (star.qualifier && derivedNames.has(star.qualifier) && !tableNames.has(star.qualifier)) return false
          // An item that reads columns it does not name (`object_construct(*) as
          // payload`, `$2 as v`) carries the column under the item's own name.
          return star.opaque && !spanning(item) ? reaches(item) : star.carries(column).some((c) => reachMemo(sel.scope, c))
        })
      })
    exposeMemo.set(column, out)
    return out
  }
  let masked: string | undefined
  let lineStarts: number[] | undefined
  const inClause = (line: number) => {
    if (opaque) return false
    masked ??= maskSql(sql)
    if (!lineStarts) {
      lineStarts = [0]
      for (let i = 0; i < sql.length; i++) if (sql[i] === "\n") lineStarts.push(i + 1)
    }
    const start = lineStarts[line - 1]
    if (start === undefined) return false
    // A FROM/JOIN source (`unnest([\n ssn\n])`, `unpivot (v for k in (\n ssn\n))`)
    // can put the column in the output under another name.
    const stop = lineStarts[line] ?? masked.length
    if (sourceRanges.some(([from, to]) => from < stop && start < to)) return false
    // The line may open with the clause word itself (`on a.ssn = b.ssn`).
    const opens = CLAUSE_WORD.exec(masked.slice(start, stop).trimStart().slice(0, 24))
    if (opens) return SELECTS_NOTHING.test(opens[1].replace(/\s+/g, " "))
    // Backwards from the line, skipping parentheses that closed before it.
    let depth = 0
    for (let i = start - 1; i >= 0; i--) {
      const c = masked[i]
      if (c === ")") depth++
      else if (c === "(") depth = Math.max(0, depth - 1)
      else if (depth === 0 && !isWordChar(masked[i - 1]) && /[a-z]/i.test(c)) {
        const word = CLAUSE_WORD.exec(masked.slice(i, i + 24))
        if (word) return SELECTS_NOTHING.test(word[1].replace(/\s+/g, " "))
      }
    }
    return false
  }
  return { items, carries, reaches, passes, mayExpose, inClause }
}

/** A diff line with comments and whitespace normalised (and a leading/trailing
 *  select-list comma dropped), so a reindented line compares equal to its base. */
export function normalizeSelectLine(line: string): string {
  return stripComments(line)
    .replace(/\s+/g, " ")
    .replace(/\s*([(),])\s*/g, "$1")
    .trim()
    .replace(/^,|,$/g, "")
}

/** Column tokens (with aliases) of `rule.capturesColumns` over the added lines `rule.added` matches. */
function capturedColumns(rule: Rule, added: string[]): SelectItemColumn[] {
  const out: SelectItemColumn[] = []
  for (const l of added) {
    const s = stripComments(l)
    if (!rule.capturesColumns || !rule.added?.test(s) || rule.unless?.test(s)) continue
    out.push(...selectItemColumns(l, rule.capturesColumns))
  }
  return out
}

/** Evidence for a column-capturing rule: distinct columns plus each (column, alias, line) item. */
function capturedEvidence(items: SelectItemColumn[]) {
  return { columns: [...new Set(items.map((i) => i.column))], items }
}

const ON_END = /^(?:join|where|group\s+by|order\s+by|qualify|having|union|limit|window|left|right|inner|full|cross|natural|lateral|select|from)\b|^;|^\{%/i
const BEFORE_ON = /\b(join|on|where|select|from|group|having|qualify|order|merge|using|into)\b/gi


/** Blank everything inside nested parentheses, keeping the top level of `s`. */
export function topLevel(s: string): string {
  let depth = 0
  let out = ""
  for (const ch of s) {
    if (ch === "(") depth++
    out += depth > 0 ? " " : ch
    if (ch === ")") depth = Math.max(0, depth - 1)
  }
  return out
}

/** Text inside the parentheses that open at `start` (exclusive), or the rest of `s` if unbalanced. */
export function parenBody(s: string, start: number): string {
  let depth = 0
  for (let i = start; i < s.length; i++) {
    if (s[i] === "(") depth++
    else if (s[i] === ")" && --depth === 0) return s.slice(start + 1, i)
  }
  return s.slice(start + 1)
}

/** Top level of each CTE body (`name as ( select … )`). */
export function cteBodies(sql: string): string[] {
  const out: string[] = []
  for (const m of sql.matchAll(/\bas\s*(\()\s*select\b/gi)) out.push(topLevel(parenBody(sql, m.index! + m[0].indexOf("("))))
  return out
}

/** Each SELECT block at one paren level: whether its FROM joins, and whether its select list has a bare column. */
/** Bare column names (lowercased) in the select lists of SELECTs whose FROM joins. */
export function joinedBareColumns(sql: string): Set<string> {
  const s = stripStrings(stripComments(sql))
  const out = new Set<string>()
  const scopes = [topLevel(s), ...[...s.matchAll(/\(\s*select\b/gi)].map((m) => topLevel(parenBody(s, m.index!)))]
  for (const scope of scopes)
    for (const blk of scope.split(/\bunion(?:\s+all|\s+distinct)?\b/i)) {
      const m = /\bselect\b(?:\s+distinct\b)?([\s\S]*?)\bfrom\b([\s\S]*?)(?=\b(?:where|group\s+by|having|qualify|order\s+by|limit|window)\b|$)/i.exec(blk)
      if (!m || !/\bjoin\b/i.test(m[2])) continue
      for (const item of m[1].split(",")) {
        const bare = /^\s*([a-z_]\w*)(?:\s+as\s+([a-z_]\w*))?\s*$/i.exec(item)
        if (bare) for (const n of [bare[1], bare[2]]) if (n) out.add(n.toLowerCase())
      }
    }
  return out
}

export function selectBlocks(sql: string): { joins: boolean; bareColumns: boolean }[] {
  const scopes = [topLevel(sql), ...[...sql.matchAll(/\(\s*select\b/gi)].map((m) => topLevel(parenBody(sql, m.index!)))]
  const out: { joins: boolean; bareColumns: boolean }[] = []
  for (const scope of scopes) {
    for (const blk of scope.split(/\bunion(?:\s+all|\s+distinct)?\b/i)) {
      const m = /\bselect\b(?:\s+distinct\b)?([\s\S]*?)\bfrom\b([\s\S]*?)(?=\b(?:where|group\s+by|having|qualify|order\s+by|limit|window)\b|$)/i.exec(blk)
      if (!m) continue
      const items = m[1].split(",").map((x) => x.trim())
      out.push({
        joins: /\bjoin\b/i.test(m[2]),
        bareColumns: items.some((x) => /^[a-z_]\w*(\s+as\s+[a-z_]\w*)?$/i.test(x) && !/^(\*|true|false|null)$/i.test(x)),
      })
    }
  }
  return out
}

/** The text of every JOIN's ON clause (comments and strings blanked), up to the next clause keyword at the same paren depth. */
export function onClauses(sql: string): string[] {
  const s = stripStrings(stripComments(sql))
  const out: string[] = []
  for (const m of s.matchAll(/\bon\b/gi)) {
    const at = m.index!
    const prior = [...s.slice(Math.max(0, at - 2000), at).matchAll(BEFORE_ON)].pop()
    if (prior?.[1].toLowerCase() !== "join") continue
    let depth = 0
    let i = at + 2
    for (; i < s.length; i++) {
      const ch = s[i]
      if (ch === "(") depth++
      else if (ch === ")") {
        if (depth === 0) break
        depth--
      } else if (depth === 0 && /\W/.test(s[i - 1]) && ON_END.test(s.slice(i, i + 12))) break
    }
    out.push(s.slice(at, i))
  }
  return out
}

/** The span `[start, end]` of each outermost subquery that holds `minDepth` levels of nested subqueries. */
export function deepSubqueryRegions(sql: string, minDepth = 3): Array<[number, number]> {
  const stack: Array<{ sub: boolean; at: number; depth: number; max: number }> = []
  let depth = 0
  const out: Array<[number, number]> = []
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]
    if (ch === "(") {
      const sub = /^\(\s*select\b/i.test(sql.slice(i, i + 40))
      if (sub) depth++
      stack.push({ sub, at: i, depth, max: depth })
    } else if (ch === ")") {
      const top = stack.pop()
      if (!top) continue
      if (stack.length) stack[stack.length - 1].max = Math.max(stack[stack.length - 1].max, top.max)
      if (top.sub) {
        if (top.depth === 1 && top.max >= minDepth) out.push([top.at, i])
        depth--
      }
    }
  }
  return out
}

/** Head line numbers of a diff's added lines; undefined when it has no hunk headers. */
function addedLineNumbers(diff: string | undefined): Set<number> | undefined {
  const out = new Set<number>()
  let right = 0
  let inHunk = false
  for (const line of (diff ?? "").split("\n")) {
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
    if (h) {
      right = Number(h[1])
      inHunk = true
    } else if (!inHunk || line.startsWith("-") || line.startsWith("\\")) continue
    else if (line.startsWith("+")) out.add(right++)
    else right++
  }
  return inHunk ? out : undefined
}

/** For a diff without hunk headers that still lists every head line (context and added),
 *  the added lines' positions; undefined when it does not cover the whole file. */
function wholeFileAddedLines(diff: string | undefined, newSql: string): Set<number> | undefined {
  if (!diff) return undefined
  const head = diff.replace(/\n$/, "").split("\n").filter((l) => !l.startsWith("-"))
  if (head.length !== newSql.replace(/\n$/, "").split("\n").length) return undefined
  if (!head.every((l) => l.startsWith("+") || l.startsWith(" ") || l === "")) return undefined
  return new Set(head.flatMap((l, i) => (l.startsWith("+") ? [i + 1] : [])))
}

/** Whether a changed line overlaps a deep subquery (inside it, or the line that opens it).
 *  With hunk headers, decided by the added lines' numbers in the head file; without them,
 *  by finding the added lines' text among the file's lines. */
function changeInDeepSubquery(sql: string, added: string[], input: RuleInput): boolean {
  const numbers = addedLineNumbers(input.file.diff) ?? wholeFileAddedLines(input.file.diff, input.newSql)
  if (numbers) {
    // Comments blanked with their line breaks kept, so line numbers hold.
    const text = input.newSql.replace(/\/\*[\s\S]*?\*\/|\{#[\s\S]*?#\}|--[^\n]*/g, (c) => c.replace(/[^\n]/g, " "))
    const regions = deepSubqueryRegions(text)
    const lineAt = (offset: number) => text.slice(0, offset).split("\n").length
    // A line removed and re-added unchanged (moved or reindented) is not a change there.
    const flat = (l: string) => l.replace(/\s+/g, " ").trim()
    const removed = new Set(input.removed.map(flat))
    const headLines = input.newSql.split("\n")
    const changedNumbers = [...numbers].filter((n) => !removed.has(flat(headLines[n - 1] ?? "")))
    return regions.some(([a, b]) => {
      const [from, last] = [lineAt(a), lineAt(b)]
      // The line that only closes the region (`)`, `),`) is not a change inside it.
      const closesOnly = /^\s*$/.test(text.slice(text.lastIndexOf("\n", b - 1) + 1, b))
      const to = closesOnly && last > from ? last - 1 : last
      for (const n of changedNumbers) if (n >= from && n <= to) return true
      return false
    })
  }
  const regions = deepSubqueryRegions(sql)
  if (!regions.length) return false
  const changed = new Set(added.map((l) => l.trim()).filter((l) => /\w{2}|\(/.test(l)))
  let at = 0
  for (const line of sql.split("\n")) {
    const [start, end] = [at, at + line.length]
    at = end + 1
    if (changed.has(line.trim()) && regions.some(([a, b]) => start <= b && end >= a)) return true
  }
  return false
}

/** Deepest stack of parenthesised subqueries: `(select … (select …))` is 2; sibling CTEs are 1 each. */
export function subqueryDepth(sql: string): number {
  const stack: boolean[] = []
  let depth = 0
  let max = 0
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]
    if (ch === "(") {
      const sub = /^\(\s*select\b/i.test(sql.slice(i, i + 40))
      stack.push(sub)
      if (sub) max = Math.max(max, ++depth)
    } else if (ch === ")") {
      if (stack.pop()) depth--
    }
  }
  return max
}

/** True when a CASE or END sits inside a Jinja `{% if %}`/`{% for %}` block, where branches can emit different counts. */
export function caseOrEndInJinjaBranch(sql: string): boolean {
  let depth = 0
  let start = 0
  for (const m of sql.matchAll(/\{%-?\s*(if|for|endif|endfor)\b/gi)) {
    if (/^(if|for)$/i.test(m[1])) {
      if (depth++ === 0) start = m.index!
    } else if (depth > 0 && --depth === 0 && /\b(case|end)\b/i.test(sql.slice(start, m.index!))) return true
  }
  return depth > 0 && /\b(case|end)\b/i.test(sql.slice(start))
}

/** CASE…END nesting depth, or -1 when CASE and END don't balance. */
export function caseDepth(sql: string): number {
  let depth = 0
  let max = 0
  for (const m of sql.matchAll(/\b(case|end)\b/gi)) {
    if (m[1].toLowerCase() === "case") max = Math.max(max, ++depth)
    else if (depth > 0) depth--
  }
  return depth === 0 ? max : -1
}

/** The model's last top-level SELECT: its select list and FROM target, Jinja blocks blanked. */
function finalSelect(sql: string): { items: string; from?: string; ctes: Set<string> } | undefined {
  const s = stripStrings(stripComments(sql)).replace(/\{%[\s\S]*?%\}/g, " ")
  let depth = 0
  let last = -1
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (ch === "(") depth++
    else if (ch === ")") depth = Math.max(0, depth - 1)
    else if (depth === 0 && /^select\b/i.test(s.slice(i, i + 7)) && !/\w/.test(s[i - 1] ?? " ")) last = i
  }
  if (last < 0) return undefined
  const m = /^select\s+(?:distinct\s+)?([\s\S]*?)\bfrom\s+([\w."`]+|\{\{[^}]*\}\})/i.exec(s.slice(last))
  const ctes = new Set([...s.matchAll(/\b(\w+)\s+as\s*\(/gi)].map((c) => c[1].toLowerCase()))
  return { items: m?.[1] ?? s.slice(last + 6), from: m?.[2].replace(/["`]/g, "").toLowerCase(), ctes }
}

/** The PR replaced the base's explicit final column list with a `select *` that reads a
 *  relation (a ref, a source or a table, not a CTE of the file). A model that was already a
 *  `select *`, or is new, is not this case. */
export function starReplacedColumnList(input: Pick<RuleInput, "newSql" | "oldSql">): boolean {
  if (input.oldSql === undefined) return false
  const head = finalSelect(input.newSql)
  const base = finalSelect(input.oldSql)
  if (!head || !base || !head.from) return false
  // A star item: `*`, `alias.*`, with `exclude (…)` / `except (…)` / `replace (…)`.
  const STAR_ITEM = /^\s*(?:\w+\.)?\*(?:\s+(?:exclude|except|replace)\b[\s\S]*)?\s*$/i
  const items = (list: string) => topLevel(list).split(",").map((i) => i.trim()).filter(Boolean)
  const headItems = items(head.items)
  const star = headItems.length === 1 && STAR_ITEM.test(headItems[0])
  const explicit = items(base.items).length > 0 && !items(base.items).some((i) => STAR_ITEM.test(i))
  return star && explicit && !head.ctes.has(head.from)
}

/** True when the last top-level SELECT is `select *` reading a relation that is not a CTE of this
 *  file, other than a lone `ref()`/`source()` pass-through. */
export function finalSelectStarFromRelation(sql: string): boolean {
  const s = sql.replace(/\{%[\s\S]*?%\}/g, " ")
  let depth = 0
  let last = -1
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (ch === "(") depth++
    else if (ch === ")") depth = Math.max(0, depth - 1)
    else if (depth === 0 && /^select\b/i.test(s.slice(i, i + 7)) && !/\w/.test(s[i - 1] ?? " ")) last = i
  }
  if (last < 0) return false
  const m = /^select\s+(?:distinct\s+)?\*\s+from\s+([\w."`]+|\{\{[^}]*\}\})/i.exec(s.slice(last))
  if (!m) return false
  const target = m[1].replace(/["`]/g, "").toLowerCase()
  // `select * from {{ ref(…) }}` / `{{ source(…) }}` alone is the dbt pass-through
  // idiom (staging, a public view): only a `*` across a join pulls in another model's columns.
  const rest = topLevel(s.slice(last + m[0].length))
  if (target.startsWith("{{")) return /\bjoin\b|^\s*(?:(?:as\s+)?\w+\s*)?,/i.test(rest)
  const ctes = new Set([...s.matchAll(/\b(\w+)\s+as\s*\(/gi)].map((c) => c[1].toLowerCase()))
  return !ctes.has(target)
}

/** The project's engine, for engine-dependent rules. Omitted = unknown. */
export interface CatalogContext {
  dialect: string
  /** False when the dialect is a default guess, not read from config or the manifest. */
  dialectKnown: boolean
  /** The file's base version, when the PR modifies it. */
  oldSql?: string
}

/** The body an engine-dependent rule reports for this project, or null to stay silent. */
function gatedBody(rule: Rule, ctx: CatalogContext | undefined): string | null {
  if (!rule.dialectGate || !ctx?.dialectKnown) return rule.body
  const cap = capabilityFor(ctx.dialect)
  if (!cap) return rule.body
  if (cap[rule.dialectGate]) return rule.body
  return rule.portabilityBody?.replace("{dialect}", ctx.dialect) ?? null
}

const PACK_ENGINE: Record<string, string> = {
  BigQuery: "bigquery",
  Snowflake: "snowflake",
  Redshift: "redshift",
  Databricks: "databricks",
  // Spark SQL runs on the Databricks/Spark adapters (the `spark` adapter maps to `databricks`).
  Spark: "databricks",
  "Spark/Databricks": "databricks",
}

/** The engine a dialect-pack rule is about (from its `Engine:` title prefix), if any. */
export function ruleEngine(rule: Rule): string | undefined {
  const m = /^(BigQuery|Snowflake|Redshift|Databricks|Spark\/Databricks|Spark):/.exec(rule.title)
  return m ? PACK_ENGINE[m[1]] : undefined
}

/** Engines a portability rule's construct runs on, for this file. */
function worksOn(rule: Rule, newSql: string): string[] | undefined {
  const p = rule.portability
  if (!p?.worksOn || !p.alsoWorksOn?.check(stripStrings(stripComments(newSql)))) return p?.worksOn
  return [...p.worksOn, ...p.alsoWorksOn.engines]
}

/** Evaluate the catalog against a changed file. */
export function evaluateCatalog(
  file: ChangedFile,
  newSql: string,
  added: string[],
  removed: string[],
  rubric: Rubric,
  ctx?: CatalogContext,
): Finding[] {
  const input: RuleInput = { file, newSql, added, removed, oldSql: ctx?.oldSql }
  const model = modelName(file.path)
  const matched: { rule: Rule; finding: Finding }[] = []
  for (const rule of CATALOG) {
    // A dialect pack (BigQuery partition filters, Snowflake VARIANT…) only
    // applies to its own engine once the project's engine is known.
    const engine = ruleEngine(rule)
    if (engine && ctx?.dialectKnown && ctx.dialect.toLowerCase().replace(/^spark$/, "databricks") !== engine) continue
    if (rule.knownDialectOnly && !ctx?.dialectKnown) continue
    const match = matchRule(rule, input)
    if (!match) continue
    const body = gatedBody(rule, ctx)
    if (body === null) continue
    const f = makeFinding({
      severity: clampSeverity(rule.category, rule.severity, "high"),
      category: rule.category,
      title: `${model}: ${rule.title}`,
      body,
      file: file.path,
      model,
      confidence: "high",
      evidence: {
        tool: "rule-catalog",
        result: {
          rule: rule.id,
          ...(rule.portability || body !== rule.body
            ? {
                portability: true,
                // A dialect-gated body is the portability advice for the
                // project's own engine, where the construct works as written.
                worksOn: worksOn(rule, newSql) ?? (body !== rule.body && ctx ? [ctx.dialect.toLowerCase()] : undefined),
              }
            : rule.capturesColumns
              ? capturedEvidence(capturedColumns(rule, added))
              : {}),
          ...(match.line !== undefined ? { line: match.line } : {}),
        },
      },
      ruleKey: `${rule.category}:${rule.id}`,
    })
    if (!exclusionReason(f, rubric)) matched.push({ rule, finding: f })
  }

  // The generated `fn-<name>` rules (rule-generators.ts) are a long-tail
  // portability net. When a dedicated hand-written rule already flags the same
  // function on this file, drop the generic one so the reviewer doesn't repeat
  // the same advice. We treat a function as "already covered" if a non-generated
  // finding mentions it in call form `NAME(` or backticked `NAME`.
  const covered = new Set<string>()
  for (const { rule, finding } of matched) {
    if (rule.id.startsWith("fn-")) continue
    const text = `${finding.title} ${finding.body}`
    for (const m of text.matchAll(/`([A-Za-z_][A-Za-z0-9_.]*)`|\b([A-Za-z_][A-Za-z0-9_]+)\s*\(/g)) {
      covered.add((m[1] ?? m[2]).toLowerCase())
    }
  }
  // A `lower()`/`upper()` on one side of a join is reported by the more specific
  // `join-case-folded-one-side`; `join-on-cast` stays only for another wrapper.
  const ids = new Set(matched.map(({ rule }) => rule.id))
  const castOnlyFolded =
    ids.has("join-on-cast") &&
    ids.has("join-case-folded-one-side") &&
    !ruleMatches({ ...CATALOG.find((r) => r.id === "join-on-cast")!, onClause: JOIN_KEY_WRAPPED_NOT_FOLDED }, input)
  return matched
    .filter(({ rule }) => !(rule.id.startsWith("fn-") && covered.has(rule.id.slice(3))))
    .filter(({ rule }) => !(castOnlyFolded && rule.id === "join-on-cast"))
    .map(({ finding }) => finding)
}

/** Build a RuleInput from an example (for the catalog self-test). */
export function inputFromExample(ex: RuleExample, kind: RuleKind = "model_sql"): RuleInput {
  const defaultPath =
    kind === "schema_yml"
      ? "models/marts/_models.yml"
      : kind === "snapshot"
        ? "snapshots/s.sql"
        : kind === "macro"
          ? "macros/m.sql"
          : "models/marts/m.sql"
  const file: ChangedFile = { path: ex.path ?? defaultPath, status: "modified" }
  const added = ex.add ? ex.add.split("\n") : []
  const removed = ex.remove ? ex.remove.split("\n") : []
  const newSql = ex.newSql ?? ex.add ?? ""
  return { file, newSql, added, removed }
}

// ===========================================================================
// RULE CATALOG — grouped by concern. Each entry is a real-world review catch.
// ===========================================================================

/** `from a, b`: two relations listed with a comma. */
const COMMA_JOIN = /\bfrom\s+[\w.`{}']+(\s+\w+)?\s*,\s*[\w.`{}']+/i

const r = (
  id: string,
  category: ReviewCategory,
  severity: Severity,
  title: string,
  body: string,
  match: Pick<
    Rule,
      | "added"
      | "removed"
      | "newSql"
      | "absentNewSql"
      | "unless"
      | "kind"
      | "pathGlob"
      | "portability"
      | "capturesColumns"
      | "dialectGate"
      | "portabilityBody"
      | "ignoreStrings"
      | "check"
      | "onClause"
      | "macros"
      | "checkKeepsStrings"
      | "skipMoved"
      | "knownDialectOnly"
  >,
  example: RuleExample,
  counter?: RuleExample,
): Rule => ({ id, category, severity, title, body, ...match, example, counter })


/** Columns named in a comma list, lowercased; qualifiers are kept so `a.id` and `b.id` stay distinct. */
const colList = (s: string) =>
  s.split(",").map((c) => c.trim().replace(/\s+(asc|desc)(\s+nulls\s+(first|last))?$/i, "").toLowerCase()).filter(Boolean)

/** An OVER clause whose ORDER BY repeats a PARTITION BY column (constant within each partition). */
function windowOrderRepeatsPartition(sql: string): boolean {
  for (const m of sql.matchAll(/\bover\s*\(/gi)) {
    const body = topLevel(parenBody(sql, m.index! + m[0].length - 1))
    const pm = /\bpartition\s+by\b([\s\S]*?)(?=\border\s+by\b|\brows\b|\brange\b|$)/i.exec(body)
    const om = /\border\s+by\b([\s\S]*?)(?=\brows\b|\brange\b|$)/i.exec(body)
    if (!pm || !om) continue
    const parts = new Set(colList(pm[1]))
    if (colList(om[1]).some((c) => /^\w+(\.\w+)?$/.test(c) && parts.has(c))) return true
  }
  return false
}

/** A CASE with two WHEN branches whose conditions are identical: the second is unreachable. */
function duplicateCaseWhen(sql: string): boolean {
  for (const m of sql.matchAll(/\bcase\b/gi)) {
    // The CASE's own level: nested CASEs and calls are blanked by parens only, so cut at the matching END.
    let depth = 0
    const conds: string[] = []
    const re = /\b(case|end|when)\b([\s\S]*?)(?=\b(?:case|end|when|then)\b)/gi
    re.lastIndex = m.index!
    for (let x = re.exec(sql); x; x = re.exec(sql)) {
      const kw = x[1].toLowerCase()
      if (kw === "case") depth++
      else if (kw === "end") {
        if (--depth === 0) break
      } else if (depth === 1) conds.push(normalizeCondition(x[2]))
    }
    if (new Set(conds).size < conds.length) return true
  }
  return false
}

/** Condition text for comparison: case and spacing folded outside string literals and quoted
 *  identifiers, which are kept verbatim ('A' is not 'a'; "Col" is case-sensitive). */
function normalizeCondition(cond: string): string {
  return cond
    .split(/('(?:[^']|'')*'|"(?:[^"]|"")*")/)
    .map((part, i) =>
      i % 2
        ? part
        : part
            .toLowerCase()
            .replace(/\s+/g, " ")
            .replace(/\s*([^\w\s])\s*/g, "$1"),
    )
    .join("")
    .trim()
}

const NAVIGATION_WINDOW_FN = /^(first_value|last_value|nth_value|lead|lag)$/i

/** Calls written `f(x IGNORE NULLS [ORDER BY …] [LIMIT n])`, with whether an OVER follows. */
function ignoreNullsInCall(sql: string): { fn: string; over: boolean }[] {
  const re = /\b(\w+)\s*\(\s*[^()]*?\bignore\s+nulls(?:\s+(?:order\s+by|limit)\b[^()]*)?\s*\)(\s*over\b)?/gi
  return [...sql.matchAll(re)].map((m) => ({ fn: m[1], over: !!m[2] }))
}

/** A LEFT JOIN whose right side is filtered in the WHERE of the same SELECT: the join behaves as INNER.
 *  With `added`, only when an added line references that right side (its columns or its join). */
export function leftJoinNullifiedByWhere(sql: string, added?: string[]): boolean {
  const scopes = [topLevel(sql), ...[...sql.matchAll(/\(\s*select\b/gi)].map((m) => topLevel(parenBody(sql, m.index!)))]
  for (const scope of scopes) {
    for (const blk of scope.split(/\bunion(?:\s+all|\s+distinct)?\b/i)) {
      const where = /\bwhere\b([\s\S]*?)(?=\b(?:group\s+by|having|qualify|order\s+by|limit|window)\b|$)/i.exec(blk)?.[1]
      if (!where) continue
      // The alias, or the relation's own name when it has none.
      const aliases = [...blk.matchAll(/\bleft\s+(?:outer\s+)?join\s+(\{\{[^}]*\}\}|[\w."`]+)\s*(?:as\s+)?(\w+)?/gi)]
        .map((m) => (m[2] && !/^(on|using|where|left|right|inner|full|cross|join)$/i.test(m[2]) ? m[2] : /^[\w."`]+$/.test(m[1]) ? m[1].replace(/[`"]/g, "").split(".").pop() : undefined))
        .filter((a): a is string => !!a)
      const conjuncts = where.split(/\band\b/i)
      for (const a of aliases) {
        const ref = new RegExp(`\\b${a}\\.\\w+`, "i")
        if (
          conjuncts.some(
            // `is distinct from` is true for NULL, so it keeps the unmatched rows.
            (c) =>
              ref.test(c) &&
              !/\bor\b|coalesce|ifnull|nvl|\bis\s+distinct\s+from\b/i.test(c) &&
              !new RegExp(`\\b${a}\\.\\w+\\s+is\\s+null\\b`, "i").test(c),
          ) &&
          (!added || added.some((l) => ref.test(l) || new RegExp(`\\bleft\\s+(?:outer\\s+)?join\\b.*\\b${a}\\b`, "i").test(l)))
        )
          return true
      }
    }
  }
  return false
}

/** Functions that wrap a join key (`join-on-cast`); `lower`/`upper` are added to it there. */
const JOIN_KEY_WRAPPERS = "cast|try_cast|safe_cast|date|datetime|timestamp|to_date|to_timestamp|to_char|to_varchar|date_trunc|trim|ltrim|rtrim|substr|substring"
const JOIN_KEY_WRAPPED_ARG = String.raw`\s*\(\s*(?:''\s*,\s*)?[a-z_]\w*(?:\.[a-z_]\w*)?\s*(?:\)|,|\bas\b)`
const JOIN_KEY_WRAPPED_NOT_FOLDED = new RegExp(String.raw`\b(?:${JOIN_KEY_WRAPPERS})${JOIN_KEY_WRAPPED_ARG}`, "i")

/** One `<col> is [not] null` test, or several joined by AND. */
const NULL_TESTS = String.raw`[\w.]+\s+is\s+(?:not\s+)?null(?:\s+and\s+[\w.]+\s+is\s+(?:not\s+)?null)*`
/** An OR in an ON clause whose disjunct on neither side is exactly IS [NOT] NULL tests. */
const JOIN_OR_NOT_NULL_GUARD = new RegExp(
  String.raw`(?<!(?:^|\(|\bor\b)\s*\(?\s*${NULL_TESTS}\s*\)?\s*)\bor\b(?!\s*\(?\s*${NULL_TESTS}\s*(?:\)|$|\bor\b))`,
  "i",
)

const FEASIBLE: Rule[] = [
  r(
    "left-join-filtered-in-where",
    "join_risk",
    "warning",
    "LEFT JOIN filtered in WHERE acts as an INNER JOIN",
    "A WHERE predicate on the right side of a LEFT JOIN drops the rows where that side is NULL, so the LEFT JOIN behaves as an INNER JOIN. Move the predicate into the ON clause to keep unmatched rows, or write INNER JOIN if dropping them is intended.",
    { added: /\b(where|and)\b|\bleft\s+(outer\s+)?join\b/i, check: leftJoinNullifiedByWhere },
    { add: "select a.id, b.x\nfrom a\nleft join b on a.id = b.id\nwhere b.status = 'active'" },
    { add: "select a.id, b.x\nfrom a\nleft join b on a.id = b.id and b.status = 'active'\nwhere a.kind = 'x'" },
  ),
  r(
    "join-case-folded-one-side",
    "sql_correctness",
    "suggestion",
    "join compares a case-folded key to a raw one",
    "`lower()`/`upper()` on one side of the join only: values on the other side with different casing never match. Fold both sides, or normalize the key upstream.",
    {
      onClause: /\b(lower|upper)\s*\(\s*[\w.]+\s*\)\s*=\s*(?!\s*(lower|upper)\s*\()[a-z_][\w.]*|(?:^|[\s(])(?<![(\w.])[a-z_]\w*\.\w+\s*=\s*(lower|upper)\s*\(/i,
      macros: true,
    },
    { add: "join u\n  on lower(c.email) = u.email" },
    { add: "join u\n  on lower(c.email) = lower(u.email)" },
  ),
  r(
    "null-safe-join-removed",
    "sql_correctness",
    "warning",
    "null-safe comparison replaced by `=`",
    "This change removes `IS NOT DISTINCT FROM` (or `<=>`). With `=`, rows whose key is NULL on both sides no longer match, so a join drops them and a comparison treats them as different.",
    { removed: /\bis\s+not\s+distinct\s+from\b|<=>/i, absentNewSql: /\bis\s+not\s+distinct\s+from\b|<=>/i, added: /=/ },
    { remove: "on a.k is not distinct from b.k", add: "on a.k = b.k", newSql: "select 1 from a join b on a.k = b.k" },
    { remove: "on a.k is not distinct from b.k", add: "on a.k is not distinct from b.k and a.x = b.x" },
  ),
  r(
    "window-order-repeats-partition",
    "warehouse_cost",
    "suggestion",
    "window ORDER BY repeats a PARTITION BY column",
    "Within a partition the PARTITION BY columns are constant, so ordering by them changes nothing and only adds sort keys. Order by the columns that actually vary within the partition.",
    { added: /\border\s+by\b|\bpartition\s+by\b/i, check: windowOrderRepeatsPartition },
    { add: "sum(x) over (partition by account_id, source_relation order by account_id, source_relation, d) as r" },
    { add: "sum(x) over (partition by account_id order by d) as r" },
  ),
  r(
    "case-duplicate-when",
    "sql_correctness",
    "suggestion",
    "CASE has a duplicate WHEN condition",
    "Two WHEN branches test the same condition; CASE returns the first match, so the later branch never runs. Merge them, or fix the condition that was meant.",
    { added: /\bwhen\b/i, check: duplicateCaseWhen, checkKeepsStrings: true },
    { add: "case\n  when spend = 0 then 'no spend'\n  when clicks = 0 then 'no clicks'\n  when spend = 0 then 'zero'\nend" },
    { add: "case\n  when spend = 0 then 'no spend'\n  when clicks = 0 then 'no clicks'\nend" },
  ),
  r(
    "qualify-unsupported",
    "sql_correctness",
    "warning",
    "QUALIFY isn't supported on every engine",
    "Trino, Athena and Postgres have no QUALIFY clause, so the model fails to parse there. Filter on the window result in an outer SELECT instead.",
    {
      added: /\bqualify\b/i,
      macros: true,
      knownDialectOnly: true,
      portability: { worksOn: ["snowflake", "bigquery", "databricks", "spark", "duckdb", "redshift", "clickhouse", "teradata", "exasol"] },
    },
    { add: "qualify row_number() over (partition by id order by d desc) = 1" },
    { add: "where rn = 1" },
  ),
  r(
    "ignore-nulls-inside-call",
    "sql_correctness",
    "warning",
    "IGNORE NULLS inside the function call is BigQuery syntax",
    "`f(x IGNORE NULLS)` parses on BigQuery, and on DuckDB for window functions only. Trino, Snowflake and others take it after the call: `last_value(x) IGNORE NULLS OVER (…)`.",
    {
      added: /\bignore\s+nulls\b/i,
      check: (sql) => ignoreNullsInCall(sql).length > 0,
      macros: true,
      // DuckDB takes the in-call form on navigation window functions only; on an aggregate it is a parse error.
      portability: {
        worksOn: ["bigquery"],
        alsoWorksOn: {
          engines: ["duckdb"],
          check: (sql) => ignoreNullsInCall(sql).every((m) => m.over && NAVIGATION_WINDOW_FN.test(m.fn)),
        },
      },
    },
    { add: "last_value(x ignore nulls) over (partition by k order by d)" },
    { add: "last_value(x) ignore nulls over (partition by k order by d)" },
  ),
  r(
    "min-max-by-portability",
    "sql_correctness",
    "suggestion",
    "MIN_BY/MAX_BY don't exist on Postgres or Redshift",
    "`min_by`/`max_by` run on BigQuery, Snowflake, Databricks, Trino and DuckDB but not on Postgres or Redshift. In a package that supports those adapters, use a dispatched macro or a `row_number()` pick.",
    { added: /\b(min_by|max_by)\s*\(/i, macros: true, portability: { worksOn: ["bigquery", "snowflake", "databricks", "spark", "trino", "athena", "duckdb"] } },
    { add: "max_by(status, updated_at) as latest_status" },
    { add: "max(updated_at) as latest_at" },
  ),
  r(
    "clickhouse-mutation-async",
    "sql_correctness",
    "suggestion",
    "ClickHouse ALTER … UPDATE/DELETE runs asynchronously",
    "A ClickHouse mutation returns before it is applied unless `mutations_sync` is set, so the next statement can read the old rows. Add `SETTINGS mutations_sync = 2` (or 1) when later steps depend on the result.",
    { added: /\balter\s+table\b[^;]*\b(update|delete)\b/i, absentNewSql: /mutations_sync/i, macros: true },
    { add: "alter table {{ relation }} update col = null where col = ''" },
    { add: "alter table {{ relation }} update col = null where col = '' settings mutations_sync = 2", newSql: "alter table t update col = null where col = '' settings mutations_sync = 2" },
  ),
  r(
    "datename-language-dependent",
    "sql_correctness",
    "suggestion",
    "DATENAME depends on the session language",
    "SQL Server's `DATENAME(weekday|month, …)` returns names in the session's language, so comparisons against English names break on servers with another default. Use `DATEPART` with `@@DATEFIRST`-safe arithmetic.",
    { added: /\bdatename\s*\(\s*(weekday|dw|month|mm|m)\b/i, macros: true },
    { add: "datename(weekday, created_at) = 'Monday'" },
    { add: "datepart(weekday, created_at) = 2" },
  ),
  r(
    "hardcoded-year-filter",
    "sql_correctness",
    "suggestion",
    "hardcoded year in a filter won't roll forward",
    "A literal year in the filter freezes the model to that year. Read it from a var or derive it from the current date, or say in a comment why it is fixed.",
    { added: /\b(where|and|or|on|having)\s+\(?\s*[\w.]*?(year|yr)\w*\s*(=|>=|<=|<|>)\s*20\d\d\b/i, unless: /var\s*\(/i },
    { add: "where academic_year = 2024" },
    { add: "where academic_year = {{ var('current_academic_year') }}" },
  ),
]

export const CATALOG: Rule[] = []

const CORRECTNESS: Rule[] = [
  r(
    "not-exists-suggested",
    "sql_correctness",
    "suggestion",
    "consider NOT EXISTS over NOT IN",
    "Prefer NOT EXISTS / LEFT JOIN … IS NULL; NOT IN breaks on NULLs and is slower.",
    { added: /\bnot\s+in\s*\(/i },
    { add: "where id not in (1,2,3)" },
    { add: "where id in (1,2,3)" },
  ),
  r(
    "in-subquery-large",
    "warehouse_cost",
    "suggestion",
    "IN (subquery) — consider a semi-join",
    "A correlated/large IN-subquery is often better as an EXISTS or JOIN for the optimizer.",
    { added: /\bin\s*\(\s*select\b/i },
    { add: "where id in (select id from x)" },
    { add: "where id in (1,2)" },
  ),
  r(
    "scalar-subquery-select",
    "warehouse_cost",
    "suggestion",
    "scalar subquery in SELECT runs per row",
    "A `(select …)` in the SELECT list can execute per output row; a JOIN is usually cheaper.",
    { added: /select[^;]*,\s*\(\s*select\b/i },
    { add: "select a, (select max(b) from t) from x" },
    { add: "select a, b from x" },
  ),
  r(
    "union-not-all",
    "warehouse_cost",
    "suggestion",
    "UNION dedups — use UNION ALL if disjoint",
    "`UNION` adds a distinct pass; if inputs can't overlap, `UNION ALL` is far cheaper.",
    { added: /\bunion\b(?!\s+all)/i },
    { add: "select 1 union select 2" },
    { add: "select 1 union all select 2" },
  ),
  r(
    "intersect-perf",
    "warehouse_cost",
    "suggestion",
    "INTERSECT/EXCEPT can be expensive",
    "Set operators sort/hash both sides; confirm a join wouldn't be clearer and cheaper.",
    { added: /\b(intersect|except|minus)\b/i },
    { add: "select a from x except select a from y" },
    { add: "select a from x" },
  ),
  r(
    "having-row-filter",
    "sql_correctness",
    "suggestion",
    "row predicate in HAVING belongs in WHERE",
    "Filtering non-aggregated columns in HAVING is slower and often a bug; move to WHERE.",
    { added: /\bhaving\b.*(=|<|>|like)/i, unless: /\b(count|sum|avg|min|max)\s*\(/i },
    { add: "having status = 'x'" },
    { add: "having count(*) > 1" },
  ),
  r(
    "distinct-and-group-by",
    "sql_correctness",
    "suggestion",
    "DISTINCT together with GROUP BY is redundant",
    "Using DISTINCT on an already-grouped query is redundant and signals confusion about grain.",
    { newSql: /select\s+distinct[\s\S]*\bgroup\s+by\b/i },
    { add: "select distinct a, count(*) from t group by a" },
    { add: "select a, count(*) from t group by a" },
  ),
  r(
    "count-star-nullable",
    "sql_correctness",
    "suggestion",
    "COUNT(col) skips NULLs — confirm intent",
    "`COUNT(col)` ignores NULLs while `COUNT(*)` counts rows; make sure the right one is used.",
    { added: /\bcount\s*\(\s*(?!distinct|\*)[a-z_]/i },
    { add: "select count(amount) from t" },
    { add: "select count(*) from t" },
  ),
  r(
    "nested-aggregate",
    "sql_correctness",
    "warning",
    "nested aggregate is invalid / needs a subquery",
    "Aggregates can't be nested directly (e.g. SUM(COUNT(...))); pre-aggregate in a CTE.",
    { added: /\b(sum|avg|min|max)\s*\(\s*(count|sum|avg|min|max)\s*\(/i },
    { add: "select sum(count(id)) from t" },
    { add: "select sum(amount) from t" },
  ),
  r(
    "group-by-positional",
    "sql_quality",
    "suggestion",
    "GROUP BY positional refs are fragile",
    "`GROUP BY 1,2` breaks silently when the SELECT list reorders; group by explicit names.",
    { added: /\bgroup\s+by\s+\d+(\s*,\s*\d+)+/i, macros: true },
    { add: "group by 1, 2" },
    { add: "group by customer_id" },
  ),
  r(
    "jinja-concat-missing-space",
    "sql_correctness",
    "suggestion",
    "SQL text concatenated in Jinja without a space",
    "A string of SQL is joined with `~` to a macro call or variable with no space at the seam, so the rendered SQL runs the two together (`ticket_id` + `, source_relation` works, `ticket_id` + `source_relation` does not). Put a space inside the string next to `~`.",
    {
      // A literal holding SQL (it has whitespace) that ends, or starts, with a word character right at the `~`,
      // inside an open `{{`/`{%` on the line (a bare `col ~ 'a b'` is a Postgres regex match, not Jinja).
      // Single- or double-quoted; an escape (`\n`) at the seam is not a word.
      added:
        // The whitespace check is a lookahead so the literal is scanned once (no split backtracking on long lines).
        /\{[{%](?:(?![}%]\}).)*?(?:'(?=[^'\n]*\s)[^'\n]*(?<!\\)[A-Za-z0-9]'\s*~\s*[A-Za-z_][\w.]*|[\w)]\s*~\s*'[A-Za-z0-9](?=[^'\n]*\s)[^'\n]*'|"(?=[^"\n]*\s)[^"\n]*(?<!\\)[A-Za-z0-9]"\s*~\s*[A-Za-z_][\w.]*|[\w)]\s*~\s*"[A-Za-z0-9](?=[^"\n]*\s)[^"\n]*")/,
      // Messages are not SQL.
      unless: /\b(?:log|print|raise_compiler_error|warn)\s*\(/,
      macros: true,
    },
    { add: "{{ dbt.datediff('a', 'lead(a) over (partition by ticket_id' ~ pkg.partition_cols() ~ ' order by a)', 'second') }}" },
    { add: "{{ dbt.datediff('a', 'lead(a) over (partition by ticket_id ' ~ pkg.partition_cols() ~ ' order by a)', 'second') }}" },
  ),
  r(
    "macro-group-by-ordinal",
    "sql_quality",
    "suggestion",
    "GROUP BY a column position in macro SQL",
    "The SELECT list before this position is built by Jinja (a loop, a condition, or an expression that renders a column list), so the column at that position depends on the caller. `GROUP BY <n>` then groups by whichever column lands there. Group by the column name or expression.",
    // A single position on the line; two or more on one line are `group-by-positional`.
    { added: /\bgroup\s+by\s+\d+\b(?!\s*,)/i, kind: "macro", check: (sql, added) => groupByOrdinalOverJinja(sql, added) },
    { add: "    SELECT {% for d in dims %}{{ d }}, {% endfor %} count(*) AS n\n    FROM t\n    GROUP BY 1" },
    { add: "    SELECT cast({{ date_column }} as date) AS day, count(*) AS n\n    FROM t\n    GROUP BY 1" },
  ),
  r(
    "order-by-positional",
    "sql_quality",
    "suggestion",
    "ORDER BY positional refs are fragile",
    "`ORDER BY 1` breaks when columns reorder; order by explicit names.",
    { added: /\border\s+by\s+\d+/i },
    { add: "order by 1" },
    { add: "order by created_at" },
  ),
  r(
    "select-into",
    "sql_correctness",
    "critical",
    "SELECT INTO / CREATE TABLE inside a model",
    "Models must be a single SELECT — dbt owns materialization. Remove the DDL.",
    { added: /\b(select\s+[^;]*\binto\b|create\s+table)\b/i },
    { add: "select * into new_t from t" },
    { add: "select * from t" },
  ),
  r(
    "temp-table",
    "sql_correctness",
    "warning",
    "temp table created in a model",
    "Creating #temp/temporary tables in a model bypasses dbt's DAG and materialization.",
    { added: /\bcreate\s+(temp|temporary|#)/i },
    { add: "create temp table tmp as select 1" },
    { add: "with tmp as (select 1)" },
  ),
  // reserved-word-alias removed: the compiled core's `review_lexical_scan` owns
  // reserved-word detection (308-word curated list in the binary).
]

const NULLS: Rule[] = [
  r(
    "coalesce-mismatched-type",
    "sql_correctness",
    "suggestion",
    "COALESCE with mismatched types",
    "`coalesce(num, 'n/a')` mixes types and errors or implicitly casts; keep branches same-typed.",
    { added: /coalesce\s*\(\s*(\d+\s*,\s*'|'[^']*'\s*,\s*\d)/i },
    { add: "coalesce(0, 'none')" },
    { add: "coalesce(amount, 0)" },
  ),
  // NOTE: division-without-guard is handled by the literal-safe
  // `detectDivisionNoGuard` detector and (once shipped) core's AST rule L032 —
  // a regex catalog twin here would double-report and trip on `/` inside string
  // literals, so it is intentionally omitted.
  // isnull/nvl portability is owned by core L033 (dialect-aware: silent on
  // Snowflake/Redshift/etc. that support NVL). A non-dialect-aware TS regex twin
  // here false-flagged NVL on its native warehouses (measured FP).
  r(
    "null-concat",
    "sql_correctness",
    "suggestion",
    "string concat with a possibly-NULL operand",
    "In many dialects `'x' || null` is NULL; concatenating a nullable column can blank the result.",
    { added: /\|\|/ },
    { add: "select first_name || last_name" },
    { add: "select a + b" },
  ),
]

const DATETIME: Rule[] = [
  r(
    "now-in-filter",
    "idempotency",
    "warning",
    "current date/time in a filter — sliding window",
    "A `now()`/`current_date` predicate makes the result depend on run time (non-idempotent).",
    { added: /\bwhere\b[^;]*\b(current_date|current_timestamp|now|getdate|sysdate)\b/i },
    { add: "where created_at > current_date - 7" },
    { add: "where created_at > '2024-01-01'" },
  ),
  r(
    "dateadd-from-now",
    "idempotency",
    "warning",
    "DATEADD/INTERVAL from current time",
    "Computing windows from `now()` shifts row membership every run; anchor to a var/column.",
    { added: /(dateadd|date_add|date_sub|interval)[^;]*\b(current_date|current_timestamp|now|getdate)\b/i },
    { add: "where ts > dateadd(day,-7,current_date)" },
    { add: "where ts > dateadd(day,-7,'2024-01-01')" },
  ),
  r(
    "timezone-naive-now",
    "sql_correctness",
    "suggestion",
    "naive now() ignores timezone",
    "Bare `now()`/`current_timestamp` uses session TZ; be explicit for cross-region correctness.",
    { added: /\bcurrent_timestamp\b(?!\s*\(\s*\))/i },
    { add: "select current_timestamp" },
    { add: "select current_timestamp() as _loaded_at" },
  ),
  r(
    "string-date-compare",
    "sql_correctness",
    "suggestion",
    "comparing a date column to a string literal",
    "Relying on implicit string→date casts is fragile; cast explicitly to date/timestamp.",
    { added: /\b\w*(date|_at|_ts)\b\s*(=|>|<|>=|<=)\s*'\d{4}\/\d/i },
    { add: "where order_date >= '2024/01/01'" },
    { add: "where order_date >= date '2024-01-01'" },
  ),
  r(
    "extract-on-partition",
    "warehouse_cost",
    "suggestion",
    "EXTRACT/DATE_PART on a date column in WHERE",
    "Wrapping the date column in EXTRACT/DATE_PART defeats partition pruning; use a range.",
    { added: /\bwhere\b[^;]*\b(extract|date_part)\s*\(/i },
    { add: "where extract(month from d) = 1" },
    { add: "where d >= '2024-01-01'" },
  ),
  r(
    "datediff-arg-order",
    "sql_correctness",
    "suggestion",
    "verify DATEDIFF argument order",
    "DATEDIFF arg order differs by warehouse (start,end vs end,start) — sign bugs are common.",
    { added: /\bdatediff\s*\(/i },
    { add: "select datediff(day, a, b)" },
    { add: "select date_diff_safe(a,b)" },
  ),
]

const TYPES: Rule[] = [
  r(
    "implicit-cast-compare",
    "sql_correctness",
    "suggestion",
    "implicit type cast in comparison",
    "Comparing a string column to a number (or vice-versa) forces an implicit cast and can mis-match.",
    { added: /\b\w+_(id|code|zip)\b\s*=\s*\d+/i },
    { add: "where zip_code = 90210" },
    { add: "where zip_code = '90210'" },
  ),
  r(
    "cast-float-to-int",
    "sql_correctness",
    "suggestion",
    "cast to INT truncates, not rounds",
    "`cast(x as int)` truncates toward zero; use round()/floor() if rounding is intended.",
    { added: /cast\s*\([^)]*\bas\s+(int|integer|int64|smallint)\b/i },
    { add: "cast(amount as int)" },
    { add: "cast(amount as numeric)" },
  ),
  r(
    "varchar-fixed-size",
    "contract_violation",
    "suggestion",
    "fixed VARCHAR(n) can truncate",
    "`varchar(n)` silently truncates longer strings on some warehouses; prefer unbounded string.",
    { added: /\b(varchar|char)\s*\(\s*\d+\s*\)/i },
    { add: "cast(name as varchar(20))" },
    { add: "cast(name as string)" },
  ),
  r(
    "boolean-as-int",
    "sql_quality",
    "suggestion",
    "boolean stored as 0/1 int",
    "Encoding booleans as 0/1 loses type safety; use a real boolean.",
    { added: /\bcase\s+when\b[^;]*\bthen\s+1\b[^;]*\belse\s+0\b/i },
    { add: "case when x then 1 else 0 end" },
    { add: "case when x then 'a' else 'b' end" },
  ),
  r(
    "string-trim-missing",
    "sql_quality",
    "suggestion",
    "join/compare on un-trimmed string",
    "Comparing raw strings without trim()/lower() causes silent mismatches on whitespace/case.",
    { added: /\bon\s+\w+\.\w*(name|email|code)\b\s*=\s*\w+\.\w/i },
    { add: "on a.email = b.email" },
    { add: "on lower(a.email) = lower(b.email)" },
  ),
]

const JOINS: Rule[] = [
  r(
    "right-join",
    "sql_quality",
    "suggestion",
    "RIGHT JOIN is hard to read — prefer LEFT",
    "RIGHT JOINs are error-prone to reason about; reorder tables and use LEFT JOIN.",
    { added: /\bright\s+(outer\s+)?join\b/i },
    { add: "right join orders o on o.id = c.id" },
    { add: "left join orders o on o.id = c.id" },
  ),
  r(
    "full-outer-join",
    "join_risk",
    "suggestion",
    "FULL OUTER JOIN — verify both-null rows handled",
    "FULL OUTER JOINs produce rows with NULLs on either side; coalesce keys and confirm grain.",
    { added: /\bfull\s+(outer\s+)?join\b/i },
    { add: "full outer join b on a.id=b.id" },
    { add: "inner join b on a.id=b.id" },
  ),
  r(
    "join-no-on",
    "join_risk",
    "critical",
    "JOIN without ON / USING — cartesian product",
    "A JOIN with no ON clause is a cross join; add the join key.",
    { added: /\bjoin\s+[\w.`'{}() ]+\s+(where|group|order|having|;|$)/i },
    { add: "join orders where x = 1" },
    { add: "join orders on a=b" },
  ),
  r(
    "using-join",
    "join_risk",
    "suggestion",
    "JOIN USING can hide NULL/ambiguity",
    "`USING(col)` joins on equality and merges columns; an explicit `ON` is clearer and safer.",
    { added: /\bjoin\b[^;]*\busing\s*\(/i },
    { add: "join b using (id)" },
    { add: "join b on a.id=b.id" },
  ),
  r(
    "multiple-left-joins",
    "fanout",
    "suggestion",
    "several LEFT JOINs to detail tables — fan-out risk",
    "Chaining LEFT JOINs to one-to-many tables multiplies rows; pre-aggregate before joining.",
    { newSql: /left\s+join[\s\S]*left\s+join[\s\S]*left\s+join/i },
    { add: "a left join b on x left join c on y left join d on z" },
    { add: "a left join b on x" },
  ),
  r(
    "join-on-cast",
    "join_risk",
    "suggestion",
    "join key wrapped in CAST/function",
    "A CAST or function around a column in the ON clause defeats partition and cluster pruning on that side and usually signals a type mismatch; convert once upstream, or on the smaller side.",
    {
      macros: true,
      onClause: new RegExp(String.raw`\b(?:${JOIN_KEY_WRAPPERS}|lower|upper)${JOIN_KEY_WRAPPED_ARG}`, "i"),
    },
    { add: "left join b\n  on a.id = b.id\n  and a.code = cast(b.code as string)" },
    { add: "join b on a.id = b.id and b.day >= cast('2024-01-01' as date)" },
  ),
  r(
    "join-or-condition",
    "join_risk",
    "warning",
    "OR in a join condition — explosive/slow",
    "An OR in the ON clause can match one row through more than one alternative (duplicates downstream), and an OR between join keys leaves no single key to hash on. Add a uniqueness test on the output grain, or split into a UNION of one join per alternative.",
    // An open-ended interval guard (`b.valid_to is null or a.d < b.valid_to`) or a null-safe
    // key (`a.k = b.k or (a.k is null and b.k is null)`) matches each row once by design, so an
    // OR is excluded when the disjunct next to it is exactly IS [NOT] NULL tests. A disjunct that
    // only starts with one (`or b.email is null and a.phone = b.phone`) is a second key.
    { onClause: JOIN_OR_NOT_NULL_GUARD, macros: true },
    { add: "join b\n  on a.id = b.id\n  and (\n    a.d between b.s and b.e\n    or a.d2 between b.s and b.e\n  )" },
    { add: "join b\n  on a.id = b.id\n  and a.d >= b.valid_from\n  and (b.valid_to is null\n    or a.d < b.valid_to)" },
  ),
  r(
    "lateral-join",
    "warehouse_cost",
    "suggestion",
    "LATERAL/CROSS APPLY runs per row",
    "Lateral joins execute the subquery per outer row; verify it's necessary and bounded.",
    { added: /\b(cross\s+apply|outer\s+apply|lateral)\b/i },
    { add: "cross apply (select 1) x" },
    { add: "join x on 1=1" },
  ),
  r(
    "unqualified-column-multi-table",
    "sql_quality",
    "suggestion",
    "unqualified column with multiple tables",
    "With joins present, unqualified columns are ambiguous and break when both sides add the name.",
    // A changed line that is a bare column in a select list, in a model where some
    // query block selects a bare column from a FROM that joins.
    { added: /^\s*,?\s*[a-z_]\w*\s*,?\s*$/i, skipMoved: "joinedColumns", unless: /^\s*,?\s*(select|from|where|and|or|on|as|end|else|then|union|all|distinct|group|order|by|having|qualify|limit|with|join)\b/i, check: (sql) => selectBlocks(sql).some((b) => b.joins && b.bareColumns) },
    { add: "select\n  a.id,\n  name\nfrom a\njoin b on a.k = b.k" },
    { add: "select\n  a.id,\n  b.name\nfrom a\njoin b on a.k = b.k" },
  ),
  r(
    "self-join-no-inequality",
    "fanout",
    "suggestion",
    "self-join without an inequality may duplicate",
    "Self-joining on equality alone yields mirror/self pairs; add `a.id < b.id` to dedupe.",
    { newSql: /from\s+(\w+)\s+\w+[\s\S]*join\s+\1\s+/i },
    { add: "from t a join t b on a.k=b.k" },
    { add: "from t a join u b on a.k=b.k" },
  ),
]

const NOT_EQUAL_FILTER = /(^\s*(where|and|or|on|having)\b|\bwhere\b).*\b[\w.]+\s*(<>|!=)\s*'/i

/** A line with its CASE … END spans and `if(…)`/`iff(…)` calls blanked. */
function withoutConditionals(line: string): string {
  let out = stripStrings(line)
  for (let m = /\biff?\s*\(/i.exec(out); m; m = /\biff?\s*\(/i.exec(out)) {
    const open = m.index + m[0].length - 1
    const end = Math.min(out.length, open + parenBody(out, open).length + 2)
    out = out.slice(0, m.index) + " ".repeat(end - m.index) + out.slice(end)
  }
  let depth = 0
  return out.replace(/\b(?:case|end)\b|[\s\S]/gi, (tok) => {
    if (/^case$/i.test(tok)) return depth++, " ".repeat(tok.length)
    if (/^end$/i.test(tok) && depth > 0) return depth--, " ".repeat(tok.length)
    return depth > 0 ? " " : tok
  })
}

const AGG: Rule[] = [
  r(
    "avg-of-avg",
    "sql_correctness",
    "warning",
    "AVG of an AVG is statistically wrong",
    "Averaging pre-averaged values isn't the overall average; aggregate from the base grain.",
    { added: /\bavg\s*\(\s*avg_/i },
    { add: "select avg(avg_order_value)" },
    { add: "select avg(order_value)" },
  ),
  r(
    "sum-of-ratio",
    "sql_correctness",
    "suggestion",
    "SUM of a ratio/percentage is meaningless",
    "Summing rates/percentages double-counts; sum numerator and denominator then divide.",
    { added: /\bsum\s*\(\s*\w*(rate|pct|percent|ratio)\b/i },
    { add: "select sum(conversion_rate)" },
    { add: "select sum(amount)" },
  ),
  r(
    "count-distinct-multiple-cols",
    "sql_correctness",
    "suggestion",
    "COUNT(DISTINCT a, b) portability",
    "Multi-column COUNT(DISTINCT) isn't supported on all warehouses; concat or use a subquery.",
    { added: /count\s*\(\s*distinct\s+[^),]+,/i, portability: { worksOn: ["mysql", "snowflake", "databricks"] } },
    { add: "count(distinct a, b)" },
    { add: "count(distinct a)" },
  ),
  r(
    "agg-without-group",
    "sql_correctness",
    "suggestion",
    "mixing aggregate and non-aggregate without GROUP BY",
    "Selecting a bare column alongside an aggregate with no GROUP BY errors or picks an arbitrary row.",
    { newSql: /select\s+\w+\s*,\s*(sum|count|avg|max|min)\s*\([\s\S]*\bfrom\b/i, absentNewSql: /\bgroup\s+by\b/i },
    { add: "select customer_id, sum(amount) from t" },
    { add: "select sum(amount) from t" },
  ),
  r(
    "string-agg-no-order",
    "sql_correctness",
    "suggestion",
    "STRING_AGG/LISTAGG without ORDER BY",
    "Aggregating strings without an ORDER BY gives non-deterministic concatenation order.",
    { added: /\b(string_agg|listagg|group_concat|array_agg)\s*\(/i, unless: /order\s+by/i },
    { add: "string_agg(name)" },
    { add: "string_agg(name order by name)" },
  ),
  r(
    "min-max-on-string-date",
    "sql_correctness",
    "suggestion",
    "MIN/MAX on a string date compares lexically",
    "MIN/MAX over a string-typed date compares text, not chronology; cast to date first.",
    { added: /\b(min|max)\s*\(\s*\w*date_str/i },
    { add: "max(date_str)" },
    { add: "max(order_date)" },
  ),
  r(
    "filter-after-agg",
    "sql_correctness",
    "suggestion",
    "aggregate filtered in WHERE instead of HAVING",
    "You can't filter an aggregate in WHERE; aggregate conditions belong in HAVING.",
    { added: /\bwhere\b[^;]*\b(count|sum|avg)\s*\(/i },
    { add: "where sum(x) > 10" },
    { add: "having sum(x) > 10" },
  ),
  r(
    "percentile-no-within",
    "sql_correctness",
    "suggestion",
    "PERCENTILE_CONT without WITHIN GROUP",
    "Ordered-set aggregates need `WITHIN GROUP (ORDER BY …)`; missing it errors or misorders.",
    { added: /percentile_(cont|disc)\s*\(/i, unless: /within\s+group/i },
    { add: "percentile_cont(0.5)" },
    { add: "percentile_cont(0.5) within group (order by x)" },
  ),
]

const WINDOWS: Rule[] = [
  r(
    "running-total-no-order",
    "sql_correctness",
    "warning",
    "running aggregate window with no ORDER BY",
    "A cumulative `sum() over (partition by …)` without ORDER BY isn't a running total — add ORDER BY.",
    { added: /\b(sum|count|avg)\s*\([^)]*\)\s*over\s*\(\s*partition[^)]*\)/i, unless: /order\s+by/i },
    { add: "sum(x) over (partition by id)" },
    { add: "sum(x) over (partition by id order by d)" },
  ),
  r(
    "rows-vs-range",
    "sql_correctness",
    "suggestion",
    "RANGE frame with ties double-counts — use ROWS",
    "`RANGE BETWEEN` includes peer rows with equal ORDER BY values; use `ROWS` for true running totals.",
    { added: /\brange\s+between\b/i },
    { add: "over (order by d range between unbounded preceding and current row)" },
    { add: "over (order by d rows between unbounded preceding and current row)" },
  ),
  r(
    "lag-lead-no-default",
    "sql_correctness",
    "suggestion",
    "LAG/LEAD without a default yields NULL at edges",
    "First/last rows get NULL from LAG/LEAD; pass a default if downstream math can't handle NULL.",
    { added: /\b(lag|lead)\s*\(\s*[^,)]+\s*\)/i },
    { add: "lag(amount) over (order by d)" },
    { add: "lag(amount, 1, 0) over (order by d)" },
  ),
  r(
    "qualify-without-window",
    "sql_quality",
    "suggestion",
    "QUALIFY without a window function",
    "`QUALIFY` filters window results; without a window function it's likely a misplaced WHERE/HAVING.",
    { newSql: /\bqualify\b/i, absentNewSql: /\bover\s*\(/i },
    { add: "select a from t qualify x = 1" },
    { add: "select a from t qualify row_number() over (order by d) = 1" },
  ),
  r(
    "distinct-with-window",
    "sql_correctness",
    "warning",
    "DISTINCT with a window function",
    "DISTINCT runs after window functions, so it dedupes post-computation — usually not intended.",
    { newSql: /select\s+distinct[\s\S]*\bover\s*\(/i },
    { add: "select distinct a, row_number() over (order by d) from t" },
    { add: "select a, row_number() over (order by d) from t" },
  ),
]

const PERF: Rule[] = [
  r(
    "count-distinct-large",
    "warehouse_cost",
    "suggestion",
    "COUNT(DISTINCT) is expensive at scale",
    "Exact distinct counts need a global sort/hash; use APPROX_COUNT_DISTINCT/HLL when tolerable.",
    { added: /count\s*\(\s*distinct/i },
    { add: "count(distinct user_id)" },
    { add: "count(user_id)" },
  ),
  r(
    "order-by-in-cte",
    "warehouse_cost",
    "suggestion",
    "ORDER BY inside a CTE/subquery is ignored",
    "Ordering inside a CTE has no guaranteed effect downstream and just adds a sort cost.",
    // ORDER BY at a CTE's own top level (window/aggregate ORDER BYs sit in nested parens),
    // and not a top-N, where the order decides which rows are kept.
    { added: /\border\s+by\b/i, check: (sql) => cteBodies(sql).some((b) => /\border\s+by\b/i.test(b) && !/\b(limit|top|qualify|fetch\s+first)\b/i.test(b)) },
    { add: "with x as (select a from t order by a) select * from x" },
    { add: "with x as (select a from t) select * from x" },
  ),
  r(
    "function-on-join-key",
    "warehouse_cost",
    "suggestion",
    "function on a filter column blocks pruning",
    "Wrapping a filtered column in lower()/upper()/substr defeats clustering/partition pruning.",
    { added: /\bwhere\b[^;]*\b(lower|upper|substr|substring|trim|replace)\s*\(/i },
    { add: "where lower(email) = 'x'" },
    { add: "where email = 'x'" },
  ),
  r(
    "implicit-cross-join-comma",
    "join_risk",
    "warning",
    "comma-separated tables in FROM (implicit cross join)",
    "`from a, b` cross-joins unless a WHERE ties them — fragile; use explicit JOIN … ON.",
    // A comma that only expands rows (`, unnest(arr)`, `, lateral flatten(…)`) is not a join.
    { added: { test: (s: string) => COMMA_JOIN.test(s) && !commaItemsAreBounded(s) } },
    { add: "from orders o, customers c" },
    { add: "from orders o" },
  ),
  r(
    "select-star-in-cte-final",
    "warehouse_cost",
    "suggestion",
    "SELECT * in final projection",
    "The model's final `select *` reads straight from another relation, so every upstream column (including ones added later) lands in this model.",
    { added: /\bselect\s+(distinct\s+)?(\w+\.)?\*/i, check: (sql, _added, input) => finalSelectStarFromRelation(sql) || starReplacedColumnList(input) },
    { add: "select * from {{ ref('orders') }} o\njoin {{ ref('customers') }} c on o.customer_id = c.id" },
    { add: "select * from {{ ref('orders') }}" },
  ),
  r(
    "large-in-list",
    "warehouse_cost",
    "suggestion",
    "very large literal IN-list",
    "A huge `IN (… , … , …)` literal list is slow and unmaintainable; join to a seed/ref instead.",
    { added: /\bin\s*\([^)]*,[^)]*,[^)]*,[^)]*,[^)]*,/i },
    { add: "where id in (1,2,3,4,5,6)" },
    { add: "where id in (1,2)" },
  ),
  r(
    "nested-subqueries-deep",
    "warehouse_cost",
    "suggestion",
    "deeply nested subqueries hurt readability/plans",
    "Several nested `(select … (select …))` levels are hard to optimize; flatten into CTEs.",
    // dbt formatting puts `(` at the end of one line and `select` on the next.
    // Only when the change is in the deep nesting, not an edit elsewhere in a model that has it.
    { added: /\(\s*(?:select\b|$)|^\s*select\b/i, skipMoved: true, check: (s, added, input) => changeInDeepSubquery(s, added, input) },
    { add: "select (select (select (select 1)))" },
    { add: "with a as (select 1), b as (select 2), c as (select 3)\nselect * from a" },
  ),
  r(
    "distinct-star",
    "warehouse_cost",
    "warning",
    "SELECT DISTINCT * scans + sorts everything",
    "`select distinct *` reads all columns and sorts the whole set — almost always the wrong fix.",
    { added: /select\s+distinct\s+\*/i },
    { add: "select distinct * from t" },
    { add: "select distinct id from t" },
  ),
  r(
    "regexp-heavy",
    "warehouse_cost",
    "suggestion",
    "regex function on a filtered/large column",
    "REGEXP_* over big tables is CPU-heavy; prefer LIKE/anchored patterns where possible.",
    { added: /\b(regexp_contains|regexp_like|rlike|regexp_extract|regexp_matches)\s*\(/i },
    { add: "where regexp_contains(name, 'x')" },
    { add: "where name like 'x%'" },
  ),
  r(
    "cartesian-via-union-subquery",
    "warehouse_cost",
    "suggestion",
    "scalar aggregate cross-joined to every row",
    "Cross-joining a 1-row aggregate to a big table is fine, but verify it isn't an accidental fan-out.",
    { added: /\bcross\s+join\s*\(\s*select\b/i },
    { add: "cross join (select max(d) from t)" },
    { add: "join (select id from t) x on x.id=a.id" },
  ),
]

const MATERIALIZATION: Rule[] = [
  r(
    "ephemeral-with-joins",
    "materialization",
    "suggestion",
    "ephemeral model with heavy joins is inlined everywhere",
    "An `ephemeral` model is inlined into every consumer; with joins that's repeated recompute. Prefer view/table.",
    { newSql: /materialized\s*[=:]\s*['"]?ephemeral[\s\S]*\bjoin\b/i },
    { add: "{{ config(materialized='ephemeral') }} select * from a join b on a.k=b.k" },
    { add: "{{ config(materialized='view') }} select * from a join b on a.k=b.k" },
  ),
  r(
    "staging-as-table",
    "materialization",
    "suggestion",
    "staging model materialized as table",
    "Staging models are usually views/ephemeral; a `table` here adds storage + a full rebuild each run.",
    { newSql: /materialized\s*[=:]\s*['"]?table/i, pathGlob: /(^|\/)stg_|(^|\/)staging\//i },
    {
      add: "{{ config(materialized='table') }} select 1",
      newSql: "{{ config(materialized='table') }} select 1",
      path: "models/staging/stg_x.sql",
    },
    {
      add: "{{ config(materialized='view') }} select 1",
      newSql: "{{ config(materialized='view') }} select 1",
      path: "models/staging/stg_x.sql",
    },
  ),
  r(
    "on-schema-change-ignore",
    "contract_violation",
    "warning",
    "incremental on_schema_change='ignore'",
    "With `on_schema_change='ignore'`, added/reordered columns silently misalign on append. Use 'sync_all_columns' or 'append_new_columns'.",
    { added: /on_schema_change\s*[=:]\s*['"]ignore/i },
    { add: "on_schema_change='ignore'" },
    { add: "on_schema_change='sync_all_columns'" },
  ),
  r(
    "delete-insert-no-key",
    "dedup",
    "warning",
    "delete+insert incremental without unique_key",
    "`incremental_strategy='delete+insert'` with no `unique_key` can't delete matched rows — duplicates accrue.",
    { newSql: /delete\s*\+\s*insert/i, absentNewSql: /unique_key/i },
    { add: "incremental_strategy='delete+insert' select 1", newSql: "incremental_strategy='delete+insert' select 1" },
    {
      add: "incremental_strategy='delete+insert' unique_key='id'",
      newSql: "incremental_strategy='delete+insert' unique_key='id'",
    },
  ),
  r(
    "merge-no-key",
    "dedup",
    "warning",
    "merge incremental without unique_key",
    "`incremental_strategy='merge'` needs a `unique_key` to match rows; without it it appends and duplicates.",
    { newSql: /incremental_strategy\s*[=:]\s*['"]merge/i, absentNewSql: /unique_key/i },
    { add: "incremental_strategy='merge' select 1", newSql: "incremental_strategy='merge' select 1" },
    { add: "incremental_strategy='merge' unique_key='id'", newSql: "incremental_strategy='merge' unique_key='id'" },
  ),
  r(
    "values-inline-seed",
    "sql_quality",
    "suggestion",
    "inline VALUES list should be a seed",
    "A hardcoded `(values …)` lookup belongs in a `seeds/` CSV, not inline in a model.",
    { added: /\bfrom\s*\(\s*values\b/i },
    { add: "from (values (1),(2)) as t(x)" },
    { add: "from {{ ref('seed_x') }}" },
  ),
  r(
    "pre-hook-dml",
    "sql_correctness",
    "warning",
    "destructive pre/post-hook",
    "A `pre_hook`/`post_hook` running DELETE/TRUNCATE/DROP runs every build and can destroy data.",
    { added: /(pre_hook|post_hook)[\s\S]*\b(delete|truncate|drop)\b/i },
    { add: "post_hook='truncate table x'" },
    { add: "post_hook='grant select on x to role'" },
  ),
  r(
    "table-no-cluster-large",
    "warehouse_cost",
    "suggestion",
    "large table materialization without clustering/partitioning",
    "A `table`/incremental over a big source with no partition_by/cluster_by scans fully on read. Add partitioning.",
    {
      newSql: /materialized\s*[=:]\s*['"]?(table|incremental)/i,
      absentNewSql: /(partition_by|cluster_by|partitioned\s+by|clustered\s+by)/i,
      pathGlob: /(^|\/)(marts|fct_|fact_)/i,
    },
    {
      add: "{{ config(materialized='incremental') }} select 1 from fct",
      newSql: "{{ config(materialized='incremental') }} select 1 from fct",
    },
    {
      add: "{{ config(materialized='incremental', partition_by={'field':'d'}) }} select 1",
      newSql: "{{ config(materialized='incremental', partition_by={'field':'d'}) }} select 1",
    },
  ),
]

const DBT_CONV: Rule[] = [
  r(
    "information-schema",
    "sql_quality",
    "warning",
    "querying INFORMATION_SCHEMA directly",
    "Reading INFORMATION_SCHEMA/SVV_* in a model bypasses the dbt DAG and is environment-fragile.",
    { added: /\bfrom\s+[`"]?information_schema\b|\bfrom\s+svv_/i },
    { add: "from information_schema.tables" },
    { add: "from {{ ref('x') }}" },
  ),
  r(
    "run-query-parse",
    "sql_quality",
    "warning",
    "run_query()/statement at parse time",
    "`run_query`/`statement` execute against the warehouse during compile — slow, fragile, and needs a live DB.",
    { added: /\b(run_query|statement)\s*\(/i },
    { add: "{% set r = run_query('select 1') %}" },
    { add: "{{ ref('x') }}" },
  ),
  r(
    "adapter-call",
    "sql_quality",
    "suggestion",
    "adapter.* introspection in a model",
    "`adapter.get_columns_in_relation`/`adapter.dispatch` hit the warehouse at compile; isolate in macros.",
    { added: /\{\{[^}]*adapter\.\w+/i },
    { add: "{{ adapter.get_columns_in_relation(this) }}" },
    { add: "{{ ref('x') }}" },
  ),
  r(
    "dbt-utils-star",
    "warehouse_cost",
    "suggestion",
    "dbt_utils.star() expands to all columns",
    "`dbt_utils.star()` selects every column (like SELECT *), bloating the model and needing a DB at parse.",
    { added: /dbt_utils\.star\s*\(/i },
    { add: "{{ dbt_utils.star(from=ref('x')) }}" },
    { add: "select id, name" },
  ),
  r(
    "env-var-in-model",
    "pii_exposure",
    "suggestion",
    "env_var() inside a model",
    "`{{ env_var(...) }}` in model SQL couples logic to the environment and can leak secrets into compiled code.",
    { added: /\{\{\s*env_var\s*\(/i },
    { add: "where token = '{{ env_var('API_KEY') }}'" },
    { add: "where d > {{ var('cutoff', 0) }}" },
  ),
  r(
    "magic-number",
    "sql_quality",
    "suggestion",
    "magic numeric constant",
    "An unexplained constant (e.g. `* 86400`, `/ 1000000`) hurts readability; name it via a var/CTE.",
    { added: /[*\/]\s*(86400|3600|1000000|604800|1048576)\b/ },
    { add: "select seconds / 86400 as days" },
    { add: "select a / b as r" },
  ),
  r(
    "hardcoded-fx-multiplier",
    "sql_quality",
    "suggestion",
    "hardcoded conversion/multiplier",
    "A literal rate like `* 1.1` (tax/fx) drifts out of date; source it from a seed/var.",
    { added: /[*]\s*1\.\d{1,3}\b/ },
    { add: "select amount * 1.08 as with_tax" },
    { add: "select amount * qty as total" },
  ),
  r(
    "ref-to-source-table",
    "lineage_breakage",
    "warning",
    "ref() pointing at a raw/source table name",
    "Using `ref()` on a source-style name (raw_/src_) suggests a missing `source()`; lineage will be wrong.",
    { added: /\{\{\s*ref\(\s*['"](raw_|src_|source_)/i },
    { add: "from {{ ref('raw_orders') }}" },
    { add: "from {{ source('app','orders') }}" },
  ),
  r(
    "limit-in-subquery-dev",
    "sql_correctness",
    "warning",
    "LIMIT inside a CTE/subquery",
    "A `LIMIT` buried in a CTE caps rows for everything downstream — usually a debugging leftover.",
    { newSql: /\bas\s*\(\s*select[\s\S]*\blimit\s+\d+[\s\S]*\)/i },
    { add: "with x as (select a from t limit 100) select * from x" },
    { add: "with x as (select a from t) select * from x" },
  ),
  r(
    "sample-clause",
    "sql_correctness",
    "warning",
    "TABLESAMPLE / SAMPLE left in model",
    "A `tablesample`/`sample` clause returns a random subset every run — non-deterministic and lossy.",
    { added: /\b(tablesample|sample)\s*\(/i },
    { add: "from t tablesample (10 percent)" },
    { add: "from t" },
  ),
]

const TESTS_CONTRACTS: Rule[] = [
  r(
    "enforced-contract-removed",
    "contract_violation",
    "warning",
    "enforced contract removed",
    "Dropping `enforced: true` removes the schema guarantee downstream consumers rely on.",
    { kind: "schema_yml", removed: /enforced:\s*true/i },
    { remove: "      enforced: true" },
    { remove: "      some_other: true" },
  ),
  r(
    "accepted-values-removed",
    "test_coverage",
    "suggestion",
    "accepted_values test removed",
    "Removing an `accepted_values` test lets unexpected enum values flow through silently.",
    { kind: "schema_yml", removed: /accepted_values/i },
    { remove: "          - accepted_values:" },
    { remove: "          - not_null" },
  ),
  r(
    "yml-data-type-narrowed",
    "contract_violation",
    "warning",
    "contract column data_type narrowed",
    "A contracted `data_type` was changed to a narrower type — truncation/overflow + contract break.",
    {
      kind: "schema_yml",
      removed: /data_type:\s*(numeric|string|bignumeric|float64)/i,
      added: /data_type:\s*(int|smallint|varchar\(|number\(\d)/i,
    },
    { add: "        data_type: int64", remove: "        data_type: numeric" },
    { add: "        data_type: numeric", remove: "        data_type: string" },
  ),
  r(
    "yml-column-removed",
    "contract_violation",
    "warning",
    "column removed from schema.yml",
    "Removing a column entry from a contracted model breaks the contract and any downstream ref to it.",
    { kind: "schema_yml", removed: /^\s*-\s*name:\s*\w+/i },
    { remove: "      - name: order_id" },
    { remove: "    description: docs" },
  ),
  r(
    "test-severity-warn",
    "test_coverage",
    "suggestion",
    "test downgraded to severity: warn",
    "Setting a test to `severity: warn` stops it failing CI — it no longer guards the merge.",
    { kind: "schema_yml", added: /severity:\s*warn/i },
    { add: "          severity: warn" },
    { add: "          severity: error" },
  ),
  r(
    "test-disabled",
    "test_coverage",
    "warning",
    "test disabled (enabled: false)",
    "Disabling a test (`enabled: false`) silently removes its guarantee; confirm it's truly obsolete.",
    { kind: "schema_yml", added: /enabled:\s*false/i },
    { add: "          enabled: false" },
    { add: "          enabled: true" },
  ),
  r(
    "yml-description-removed",
    "sql_quality",
    "suggestion",
    "model/column description removed",
    "Removing documentation reduces discoverability and breaks docs/exposure references.",
    { kind: "schema_yml", removed: /^\s*description:/i },
    { remove: "    description: revenue per day" },
    { remove: "    name: x" },
  ),
  r(
    "source-freshness-removed",
    "freshness",
    "warning",
    "source freshness check removed",
    "Deleting a source `freshness:` block stops stale-data alerts; downstream silently serves old data.",
    { kind: "schema_yml", removed: /freshness:/i },
    { remove: "    freshness:" },
    { remove: "    description: orders" },
  ),
  r(
    "loaded-at-field-removed",
    "freshness",
    "warning",
    "source loaded_at_field removed",
    "Removing `loaded_at_field` disables freshness measurement on the source.",
    { kind: "schema_yml", removed: /loaded_at_field:/i },
    { remove: "    loaded_at_field: _loaded_at" },
    { remove: "    database: prod" },
  ),
  r(
    "relationship-test-removed-yml",
    "test_coverage",
    "warning",
    "relationships (FK) test removed",
    "Dropping a `relationships` test removes referential-integrity checking between models.",
    { kind: "schema_yml", removed: /relationships:/i },
    { remove: "          - relationships:" },
    { remove: "          - not_null" },
  ),
]

const SNAPSHOTS: Rule[] = [
  r(
    "snapshot-select-star",
    "freshness",
    "warning",
    "snapshot uses SELECT * — breaks on schema change",
    "A `select *` snapshot errors or mis-tracks when the source adds/changes a column; select explicit columns.",
    { kind: "snapshot", added: /select\s+\*/i },
    { add: "select * from {{ source('a','b') }}" },
    { add: "select id, status from {{ source('a','b') }}" },
  ),
  r(
    "snapshot-check-no-cols",
    "freshness",
    "warning",
    "check-strategy snapshot without check_cols",
    "A `strategy='check'` snapshot needs `check_cols`; without it changes aren't detected.",
    { kind: "snapshot", newSql: /strategy\s*[=:]\s*['"]check/i, absentNewSql: /check_cols/i },
    { add: "{{ config(strategy='check') }}", newSql: "{{ config(strategy='check') }}" },
    {
      add: "{{ config(strategy='check', check_cols=['status']) }}",
      newSql: "{{ config(strategy='check', check_cols=['status']) }}",
    },
  ),
  r(
    "snapshot-timestamp-no-updated",
    "freshness",
    "warning",
    "timestamp-strategy snapshot without updated_at",
    "A `strategy='timestamp'` snapshot requires `updated_at`; missing it breaks SCD tracking.",
    { kind: "snapshot", newSql: /strategy\s*[=:]\s*['"]timestamp/i, absentNewSql: /updated_at/i },
    { add: "{{ config(strategy='timestamp') }}", newSql: "{{ config(strategy='timestamp') }}" },
    {
      add: "{{ config(strategy='timestamp', updated_at='modified_at') }}",
      newSql: "{{ config(strategy='timestamp', updated_at='modified_at') }}",
    },
  ),
  r(
    "snapshot-hard-deletes",
    "freshness",
    "suggestion",
    "snapshot without invalidate_hard_deletes",
    "Without `invalidate_hard_deletes=true`, rows deleted at source stay 'current' forever in the snapshot.",
    { kind: "snapshot", newSql: /\{%\s*snapshot\b/i, absentNewSql: /invalidate_hard_deletes/i },
    {
      add: "{% snapshot s %}{{ config(strategy='timestamp', updated_at='u') }}",
      newSql: "{% snapshot s %}{{ config(strategy='timestamp', updated_at='u') }}",
    },
    {
      add: "{% snapshot s %}{{ config(invalidate_hard_deletes=true) }}",
      newSql: "{% snapshot s %}{{ config(invalidate_hard_deletes=true) }}",
    },
  ),
]

const SECURITY_PII: Rule[] = [
  r(
    "hardcoded-credential",
    "pii_exposure",
    "critical",
    "hardcoded credential/secret in SQL",
    "A literal password/secret/api_key/token in model SQL leaks into compiled artifacts and git. Use env/secret manager.",
    { added: /\b(password|secret|api_key|apikey|access_token|private_key)\s*[=:]\s*['"][^'"]{4,}/i },
    { add: "where api_key = 'sk-12345abc'" },
    { add: "where d > {{ var('cutoff', 0) }}" },
  ),
  r(
    "select-pii-columns",
    "pii_exposure",
    "warning",
    "PII columns selected",
    "Email/SSN/phone/DOB pulled into a model widens PII exposure; confirm it's needed and masked.",
    {
      added: /^\s*[\w.]*\b(ssn|social_security|email|phone_number|date_of_birth|passport)\b/i,
      capturesColumns: /\b(ssn|social_security|email|phone_number|date_of_birth|passport)\b/i,
    },
    { add: "        c.ssn," },
    { add: "        c.country," },
  ),
  r(
    "pii-concat",
    "pii_exposure",
    "suggestion",
    "concatenating PII fields",
    "Joining first/last name or email into a new field creates derived PII that needs governance.",
    { added: /(first_name\s*\|\||concat\s*\(\s*first_name)/i },
    { add: "first_name || last_name as full_name" },
    { add: "a || b as k" },
  ),
  r(
    "masking-removed",
    "pii_exposure",
    "warning",
    "masking macro/post-hook removed",
    "Removing a masking macro/post-hook re-exposes raw PII on the next rebuild.",
    { removed: /(apply_masking|mask_column|masking_policy)/i },
    { remove: "post_hook=\"{{ apply_masking('email') }}\"" },
    { remove: 'post_hook="grant select"' },
  ),
  r(
    "weak-pii-hash",
    "pii_exposure",
    "suggestion",
    "weak hash (MD5) of PII",
    "MD5/SHA1 of PII is reversible/brute-forceable; use a keyed hash or proper tokenization for anonymization.",
    { added: /\bmd5\s*\(\s*\w*(email|ssn|phone|name)/i },
    { add: "md5(email) as email_hash" },
    { add: "md5(order_id) as k" },
  ),
  r(
    "plaintext-pii-key",
    "pii_exposure",
    "suggestion",
    "surrogate key built from raw PII",
    "Hashing PII into a join key still derives from PII and can correlate individuals; prefer a tokenized id.",
    { added: /generate_surrogate_key\s*\(\s*\[[^\]]*\b(email|ssn|phone)\b/i },
    { add: "{{ dbt_utils.generate_surrogate_key(['email']) }}" },
    { add: "{{ dbt_utils.generate_surrogate_key(['order_id']) }}" },
  ),
]

const BIGQUERY: Rule[] = [
  r(
    "bq-no-partition-filter",
    "warehouse_cost",
    "warning",
    "BigQuery: query on a partitioned table with no partition filter",
    "Without a `_PARTITIONTIME`/partition-column predicate, BigQuery scans the whole table (full cost).",
    {
      added: /from\s+[^;\n]*(events|logs|fct_|fact_|_fct|_fact)/i,
      absentNewSql: /(_partitiontime|_partitiondate|\bwhere\b[\s\S]*(date|_at|created|partition))/i,
    },
    { add: "from `proj`.`ds`.`events_fct`", newSql: "from `proj`.`ds`.`events_fct`" },
    {
      add: "from `proj`.`ds`.`events_fct` where created_at > '2024-01-01'",
      newSql: "from `proj`.`ds`.`events_fct` where created_at > '2024-01-01'",
    },
  ),
  r(
    "bq-wildcard-no-suffix",
    "warehouse_cost",
    "warning",
    "BigQuery: wildcard table without _TABLE_SUFFIX filter",
    "Wildcard tables (`events_*`) scan every shard unless filtered on `_TABLE_SUFFIX`.",
    { added: /from\s+[`"][^`"]*\*[`"]/i, absentNewSql: /_table_suffix/i },
    { add: "from `proj.ds.events_*`", newSql: "from `proj.ds.events_*`" },
    {
      add: "from `proj.ds.events_*` where _table_suffix between '2024' and '2025'",
      newSql: "from `proj.ds.events_*` where _table_suffix between '2024' and '2025'",
    },
  ),
  r(
    "bq-legacy-sql",
    "sql_quality",
    "warning",
    "BigQuery: legacy-SQL syntax",
    "Legacy SQL (`[proj:ds.table]`, `TABLE_DATE_RANGE`) is deprecated; use Standard SQL.",
    { added: /(\[[\w-]+:[\w.]+\]|table_date_range|table_query)/i },
    { add: "from [my-proj:ds.table]" },
    { add: "from `my-proj`.`ds`.`table`" },
  ),
  // bq-cross-join-unnest removed: `CROSS JOIN UNNEST(arr)` is how Trino, Presto,
  // Athena and BigQuery expand an array, so the rule flagged every correct use of
  // the idiom. An UNNEST fed by a whole relation is still a cross-join finding.
  // bq-safe-cast-missing removed: it flagged EVERY numeric/date CAST as "consider
  // SAFE_CAST", which is a false-positive on the overwhelmingly common case of a
  // clean cast. The genuine dirty-data concern is too context-dependent for a
  // blanket regex; flagging all casts erodes trust (measured FP in value eval).
  r(
    "bq-float64-money",
    "sql_correctness",
    "suggestion",
    "BigQuery: FLOAT64 for money loses precision",
    "Use `NUMERIC`/`BIGNUMERIC` for currency; `FLOAT64` introduces rounding error.",
    { added: /cast\s*\(\s*\w*(amount|price|revenue|cost|total)\w*\s+as\s+float64/i },
    { add: "cast(amount as float64)" },
    { add: "cast(amount as numeric)" },
  ),
  r(
    "bq-select-star-replace",
    "sql_quality",
    "suggestion",
    "BigQuery: prefer SELECT * EXCEPT/REPLACE over bare *",
    "If you must use `*`, BigQuery's `* EXCEPT(...)`/`* REPLACE(...)` is safer than a bare star.",
    { added: /select\s+\*\s+from/i, unless: /except\s*\(|replace\s*\(|\{\{/i },
    { add: "select * from t" },
    { add: "select * except(x) from t" },
  ),
  r(
    "bq-generate-array-large",
    "warehouse_cost",
    "suggestion",
    "BigQuery: GENERATE_ARRAY/DATE_ARRAY can be huge",
    "A wide `GENERATE_ARRAY`/`GENERATE_DATE_ARRAY` materializes every element; bound the range.",
    { added: /generate_(date_|timestamp_)?array\s*\(/i },
    { add: "generate_date_array('2000-01-01', current_date)" },
    { add: "from {{ ref('date_spine') }}" },
  ),
  r(
    "bq-datetime-vs-timestamp",
    "sql_correctness",
    "suggestion",
    "BigQuery: DATETIME vs TIMESTAMP confusion",
    "`DATETIME` has no timezone; mixing it with `TIMESTAMP` in comparisons shifts results.",
    { added: /cast\s*\(\s*\w*\s+as\s+datetime\b/i },
    { add: "cast(ts as datetime)" },
    { add: "cast(ts as timestamp)" },
  ),
  r(
    "bq-array-no-offset",
    "sql_correctness",
    "suggestion",
    "BigQuery: array access needs OFFSET/ORDINAL",
    "Indexing an array as `arr[0]` errors in BigQuery; use `arr[OFFSET(0)]` or `[ORDINAL(1)]`.",
    { added: /\b\w+\[\s*\d+\s*\]/ },
    { add: "select items[0]" },
    { add: "select items[offset(0)]" },
  ),
  r(
    "bq-approx-good",
    "warehouse_cost",
    "suggestion",
    "BigQuery: large exact COUNT(DISTINCT) — APPROX is cheaper",
    "On BigQuery, `APPROX_COUNT_DISTINCT` is dramatically cheaper than exact distinct at scale.",
    { added: /count\s*\(\s*distinct/i, pathGlob: /(marts|reporting)/i },
    { add: "count(distinct user_id)", path: "models/marts/m.sql" },
    { add: "count(user_id)", path: "models/marts/m.sql" },
  ),
  r(
    "bq-string-comparison-collation",
    "sql_correctness",
    "suggestion",
    "BigQuery: case-sensitive string join",
    "BigQuery string comparison is case-sensitive by default; normalize with LOWER or set collation.",
    { added: /\bon\s+\w+\.\w*(name|code|sku)\b\s*=\s*\w+\./i },
    { add: "on a.sku = b.sku" },
    { add: "on lower(a.sku) = lower(b.sku)" },
  ),
]

const SNOWFLAKE: Rule[] = [
  r(
    "sf-variant-no-cast",
    "sql_correctness",
    "suggestion",
    "Snowflake: VARIANT path used without explicit cast",
    "Reading `col:field` from a VARIANT returns VARIANT; cast (`::string`) so downstream types are stable.",
    { added: /\w+:[a-z_]\w*(?!\s*::)/i, unless: /::|http|case\s+when/i },
    { add: "select payload:user_id from t" },
    { add: "select payload:user_id::int from t" },
  ),
  r(
    "sf-flatten-explosion",
    "fanout",
    "suggestion",
    "Snowflake: LATERAL FLATTEN multiplies rows",
    "`LATERAL FLATTEN(input => arr)` produces one row per element; verify the fan-out is intended.",
    { added: /lateral\s+flatten\s*\(/i },
    { add: "from t, lateral flatten(input => t.items)" },
    { add: "from t" },
  ),
  r(
    "sf-time-travel",
    "sql_correctness",
    "warning",
    "Snowflake: time-travel (AT/BEFORE) in a model",
    "`AT(TIMESTAMP …)`/`BEFORE(STATEMENT …)` reads historical data — non-reproducible in a model.",
    { added: /\b(at|before)\s*\(\s*(timestamp|offset|statement)\s*=>/i },
    { add: "from t at(offset => -60)" },
    { add: "from t" },
  ),
  r(
    "sf-result-scan",
    "sql_correctness",
    "warning",
    "Snowflake: RESULT_SCAN in a model",
    "`RESULT_SCAN(LAST_QUERY_ID())` depends on session state and can't be reproduced by dbt.",
    { added: /result_scan\s*\(/i },
    { add: "from table(result_scan(last_query_id()))" },
    { add: "from {{ ref('x') }}" },
  ),
  // zeroifnull/iff/decode/nvl2 portability owned by core L033 (dialect-aware).
  // sf-array-agg-no-order removed: redundant with `string-agg-no-order` (which
  // covers array_agg AND guards on `order by`), and buggy here — its `unless`
  // only matched `within group`, so it false-fired on the standard
  // `array_agg(x order by x)` form (measured FP in the value eval).
  r(
    "sf-transient-loss",
    "materialization",
    "suggestion",
    "Snowflake: transient table has no fail-safe",
    "A `transient` materialization saves storage but loses Fail-safe recovery; confirm that's acceptable.",
    { added: /transient\s*[=:]\s*true|materialized\s*[=:]\s*['"]?transient/i },
    { add: "{{ config(transient=true) }}" },
    { add: "{{ config(materialized='table') }}" },
  ),
  r(
    "sf-copy-into",
    "sql_correctness",
    "critical",
    "Snowflake: COPY INTO / PUT inside a model",
    "`COPY INTO`/`PUT`/`GET` are loading commands, not transforms — they don't belong in a model.",
    { added: /\b(copy\s+into|put\s+file|get\s+@)\b/i },
    { add: "copy into t from @stage" },
    { add: "select * from t" },
  ),
  r(
    "sf-ilike-perf",
    "warehouse_cost",
    "suggestion",
    "Snowflake: ILIKE is case-insensitive scan",
    "`ILIKE` can't use search-optimization the way an anchored equality can; prefer LOWER(col)=… where possible.",
    { added: /\bilike\b/i },
    { add: "where name ilike '%shirt%'" },
    { add: "where lower(name) = 'shirt'" },
  ),
  // getdate/sysdate portability owned by core L033 (dialect-aware: silent on
  // Redshift/SQL Server). The idempotency concern (clock in a transform) is a
  // SEPARATE rule (rs-getdate) and is kept.
  r(
    "sf-sample-clause",
    "sql_correctness",
    "warning",
    "Snowflake: SAMPLE/TABLESAMPLE returns random subset",
    "`SAMPLE (n)` returns a different random subset each run — non-deterministic and lossy in a model.",
    { added: /\bsample\s*\(\s*\d/i },
    { add: "from t sample (10)" },
    { add: "from t" },
  ),
]

const REDSHIFT: Rule[] = [
  r(
    "rs-no-distkey-sortkey",
    "warehouse_cost",
    "suggestion",
    "Redshift: large table without dist/sort keys",
    "A Redshift `table` over a big source with no `dist`/`sort` config redistributes on every join — slow.",
    {
      newSql: /materialized\s*[=:]\s*['"]?table/i,
      absentNewSql: /(dist\s*[=:]|sort\s*[=:]|diststyle|sortkey)/i,
      pathGlob: /(marts|fct_|fact_)/i,
    },
    {
      add: "{{ config(materialized='table') }} select 1 from fct",
      newSql: "{{ config(materialized='table') }} select 1 from fct",
      path: "models/marts/fct_x.sql",
    },
    {
      add: "{{ config(materialized='table', sort='id') }} select 1",
      newSql: "{{ config(materialized='table', sort='id') }} select 1",
      path: "models/marts/fct_x.sql",
    },
  ),
  r(
    "rs-varchar-default",
    "contract_violation",
    "suggestion",
    "Redshift: VARCHAR without length defaults to 256",
    "Redshift `VARCHAR` defaults to 256 chars and truncates silently; size it explicitly for long text.",
    { added: /cast\s*\(\s*\w+\s+as\s+varchar\s*\)/i },
    { add: "cast(notes as varchar)" },
    { add: "cast(notes as varchar(4096))" },
  ),
  r(
    "rs-listagg-limit",
    "sql_correctness",
    "suggestion",
    "Redshift: LISTAGG overflows past 64KB",
    "Redshift `LISTAGG` errors when the result exceeds 64KB; bound or pre-truncate the inputs.",
    { added: /\blistagg\s*\(/i },
    { add: "listagg(comment, ',')" },
    { add: "array_agg(comment)" },
  ),
  r(
    "rs-leader-node-fn",
    "sql_correctness",
    "warning",
    "Redshift: leader-node-only function on a table",
    "`GENERATE_SERIES`/some functions run only on the leader node and error when used with table data.",
    { added: /\bgenerate_series\s*\(/i },
    { add: "select generate_series(1, n) from t" },
    { add: "from {{ ref('numbers') }}" },
  ),
  r(
    "rs-getdate",
    "idempotency",
    "suggestion",
    "Redshift: GETDATE()/SYSDATE in transform",
    "`GETDATE()`/`SYSDATE` bake run time into output (non-idempotent); pass an as-of var.",
    { added: /\b(getdate|sysdate)\b/i },
    { add: "where d > getdate() - 7" },
    { add: "where d > '2024-01-01'" },
  ),
  r(
    "rs-super-no-cast",
    "sql_correctness",
    "suggestion",
    "Redshift: SUPER path without cast",
    "Reading from a SUPER column without casting yields SUPER; cast for stable downstream types.",
    { added: /\w+\.\w+\s*::\s*super\b|\bjson_extract_path_text\s*\(/i },
    { add: "select json_extract_path_text(data, 'id')" },
    { add: "select id from t" },
  ),
]

const DATABRICKS: Rule[] = [
  r(
    "dbx-explode-fanout",
    "fanout",
    "suggestion",
    "Spark/Databricks: explode() multiplies rows",
    "`explode(array)`/`posexplode` emits one row per element — a fan-out; verify downstream grain.",
    { added: /\b(explode|posexplode|explode_outer)\s*\(/i },
    { add: "select explode(items)" },
    { add: "select items" },
  ),
  r(
    "dbx-collect-list-no-sort",
    "sql_correctness",
    "suggestion",
    "Spark: collect_list/collect_set ordering is non-deterministic",
    "`collect_list`/`collect_set` produce arrays in arbitrary order; sort explicitly if order matters.",
    { added: /\bcollect_(list|set)\s*\(/i, unless: /sort_array/i },
    { add: "collect_list(id)" },
    { add: "sort_array(collect_list(id))" },
  ),
  r(
    "dbx-merge-no-condition",
    "join_risk",
    "warning",
    "Databricks: MERGE INTO without a selective condition",
    "A `MERGE` whose `ON` is too broad (or `1=1`) rewrites the whole Delta table each run.",
    { added: /merge\s+into[\s\S]*\bon\s+(1\s*=\s*1|true)\b/i },
    { add: "merge into t using s on 1=1" },
    { add: "merge into t using s on t.id=s.id" },
  ),
  r(
    "dbx-no-partition-large",
    "warehouse_cost",
    "suggestion",
    "Databricks: large Delta table without partitioning/Z-ORDER",
    "A big Delta `table` with no `partition_by`/Z-ORDER scans all files; add partitioning for prune-ability.",
    {
      newSql: /materialized\s*[=:]\s*['"]?(table|incremental)/i,
      absentNewSql: /(partition_by|zorder|z_order|liquid)/i,
      pathGlob: /(marts|fct_|fact_)/i,
    },
    {
      add: "{{ config(materialized='table') }} select 1 from fct",
      newSql: "{{ config(materialized='table') }} select 1 from fct",
      path: "models/marts/fct_x.sql",
    },
    {
      add: "{{ config(materialized='table', partition_by=['d']) }} select 1",
      newSql: "{{ config(materialized='table', partition_by=['d']) }} select 1",
      path: "models/marts/fct_x.sql",
    },
  ),
  r(
    "dbx-cache-in-model",
    "sql_quality",
    "suggestion",
    "Spark: CACHE/UNCACHE TABLE in a model",
    "`CACHE TABLE`/`REFRESH` are session/runtime ops, not transforms — remove from model SQL.",
    { added: /\b(cache\s+table|uncache\s+table|refresh\s+table)\b/i },
    { add: "cache table t" },
    { add: "select * from t" },
  ),
  r(
    "dbx-string-to-date-fmt",
    "sql_correctness",
    "suggestion",
    "Spark: to_date/to_timestamp without format",
    "`to_date(str)` without an explicit format guesses and silently NULLs unparseable values.",
    { added: /\bto_(date|timestamp)\s*\(\s*[a-z_][\w.]*\s*\)/i },
    { add: "to_date(order_date)" },
    { add: "to_date(order_date, 'yyyy-MM-dd')" },
  ),
]

const STYLE: Rule[] = [
  r(
    "where-1-eq-1",
    "sql_quality",
    "suggestion",
    "no-op WHERE 1=1 / WHERE true",
    "`where 1=1`/`where true` is a no-op (often a leftover scaffold); remove or add the real predicate.",
    { added: /\bwhere\s+(1\s*=\s*1|true)\b/i },
    { add: "where 1=1" },
    { add: "where status = 'x'" },
  ),
  r(
    "trailing-semicolon",
    "sql_quality",
    "suggestion",
    "trailing semicolon in a model",
    "dbt models shouldn't end in `;` — it can break wrapping/CTAS on some adapters.",
    { added: /;\s*$/ },
    { add: "select 1;" },
    { add: "select 1" },
  ),
  r(
    "multiple-statements",
    "sql_correctness",
    "critical",
    "multiple statements in one model",
    "A model must be a single statement; two `;`-separated statements won't materialize correctly.",
    { added: /;\s*\S+[\s\S]*;/ },
    { add: "select 1; select 2;" },
    { add: "select 1" },
  ),
  r(
    "implicit-alias-no-as",
    "sql_quality",
    "suggestion",
    "column alias without AS",
    "Aliasing as `col x` (no `AS`) is ambiguous and easy to misread as a missing comma.",
    { added: /select\s+\w+\s+\w+\s*,/i, unless: /\bas\b|distinct|\*/i },
    { add: "select amount total," },
    { add: "select amount as total," },
  ),
  r(
    "generic-cte-name",
    "sql_quality",
    "suggestion",
    "non-descriptive CTE name",
    "CTE names like `tmp`/`t1`/`cte`/`final2` hide intent; name them for what they compute.",
    { added: /\bwith\s+(tmp|temp|t1|t2|cte|x|foo|test|final2)\s+as\b/i },
    { add: "with tmp as (select 1)" },
    { add: "with daily_revenue as (select 1)" },
  ),
  r(
    "nested-case",
    "sql_quality",
    "suggestion",
    "deeply nested CASE expression",
    "Nested `CASE WHEN … CASE WHEN` is hard to verify; flatten with combined conditions or a mapping.",
    { added: /\bcase\b/i, check: (s) => caseDepth(s) >= 2 },
    { add: "case when a then case when b then 1 end end" },
    { add: "case when a then 1 end as x,\ncase when b then 2 end as y" },
  ),
  r(
    "hardcoded-env-name",
    "sql_quality",
    "warning",
    "hardcoded environment/schema name",
    "A literal `'prod'`/`'production'`/`analytics.` in SQL breaks across environments; use target/var.",
    { added: /['"](prod|production|staging|dev)['"]/i },
    { add: "where env = 'production'" },
    { add: "where env = '{{ target.name }}'" },
  ),
  r(
    "like-no-wildcard",
    "sql_quality",
    "suggestion",
    "LIKE without a wildcard — use =",
    "`like 'exact'` with no `%`/`_` is just equality; `=` is clearer and faster.",
    { added: /\blike\s+'[^%_']+'/i },
    { add: "where code like 'ABC'" },
    { add: "where code like 'ABC%'" },
  ),
  r(
    "recursive-cte",
    "sql_quality",
    "suggestion",
    "recursive CTE — verify termination",
    "`WITH RECURSIVE` can loop infinitely or blow up; confirm a base case and depth bound.",
    { added: /\bwith\s+recursive\b/i },
    { add: "with recursive r as (select 1)" },
    { add: "with r as (select 1)" },
  ),
  r(
    "pivot-portability",
    "sql_quality",
    "suggestion",
    "PIVOT/UNPIVOT is dialect-specific",
    "`PIVOT`/`UNPIVOT` syntax varies by warehouse and is hard to test; consider conditional aggregation.",
    {
      added: /\b(pivot|unpivot)\s*\(/i,
      // No PIVOT/UNPIVOT on Postgres, MySQL, Trino or Athena.
      portability: { worksOn: ["snowflake", "bigquery", "databricks", "redshift", "tsql", "oracle", "duckdb"] },
    },
    { add: "from t pivot(sum(x) for k in ('a'))" },
    { add: "sum(case when k='a' then x end)" },
  ),
  r(
    "top-n-no-order",
    "sql_correctness",
    "suggestion",
    "TOP n without ORDER BY",
    "`SELECT TOP n` without `ORDER BY` returns arbitrary rows; add an explicit order.",
    { added: /select\s+top\s+\d+/i, unless: /order\s+by/i, macros: true },
    { add: "select top 10 * from t" },
    { add: "select top 10 * from t order by d" },
  ),
  r(
    "group-by-alias",
    "sql_quality",
    "suggestion",
    "GROUP BY on a SELECT alias",
    "Grouping by a select-list alias isn't portable (errors on some warehouses); repeat the expression.",
    { added: /\bgroup\s+by\s+\w+_(amt|amount|total|cnt|count)\b/i, portability: { worksOn: ["snowflake", "bigquery", "postgres", "redshift", "databricks", "duckdb", "mysql", "clickhouse"] } },
    { add: "group by total_amount" },
    { add: "group by customer_id" },
  ),
  r(
    "interval-string-literal",
    "sql_quality",
    "suggestion",
    "string interval literal portability",
    "`interval '1 day'` literal syntax differs across warehouses; prefer dateadd/date_add functions.",
    {
      // The unit inside the quotes (`'1 day'`), not the ANSI `interval '30' day`.
      added: /interval\s+'\d+\s+[a-z]+'/i,
      // BigQuery, MySQL, T-SQL, Oracle, Trino and Athena need `INTERVAL 1 DAY` /
      // `INTERVAL '1' DAY` (or have no interval literal).
      portability: { worksOn: ["postgres", "redshift", "snowflake", "duckdb", "databricks"] },
    },
    { add: "d + interval '1 day'" },
    { add: "d - interval '30' day" },
  ),
  r(
    "date-plus-int",
    "sql_correctness",
    "suggestion",
    "integer arithmetic on a date",
    "`date + 7` (bare int) isn't portable and is ambiguous (days? seconds?); use dateadd/interval.",
    { added: /\b\w*(date|_dt)\b\s*[+\-]\s*\d+\b/i, portability: { worksOn: ["postgres", "redshift", "snowflake", "duckdb", "oracle"] } },
    { add: "select order_date + 7" },
    { add: "select dateadd(day, 7, order_date)" },
  ),
  // Split from date-plus-int: `timestamp + integer` has no operator on most
  // engines that accept `date + integer` (Postgres, Snowflake, DuckDB).
  r(
    "timestamp-plus-int",
    "sql_correctness",
    "suggestion",
    "integer arithmetic on a timestamp",
    "`updated_at + 1` (bare int on a timestamp) fails on most warehouses and is ambiguous (days? seconds?); use dateadd/interval.",
    { added: /\b\w*_at\b\s*[+\-]\s*\d+\b/i, portability: { worksOn: ["oracle"] } },
    { add: "select updated_at + 1" },
    { add: "select dateadd(day, 1, updated_at)" },
  ),
]

const MISC: Rule[] = [
  r(
    "order-by-rand",
    "idempotency",
    "warning",
    "ORDER BY RANDOM() is non-deterministic + costly",
    "Ordering by a random value gives different output each run and forces a full sort.",
    { added: /order\s+by\s+(rand|random)\s*\(/i },
    { add: "order by random()" },
    { add: "order by created_at" },
  ),
  r(
    "limit-no-order",
    "sql_correctness",
    "suggestion",
    "LIMIT without ORDER BY returns arbitrary rows",
    "`LIMIT n` with no `ORDER BY` picks non-deterministic rows that vary run-to-run.",
    { newSql: /\blimit\s+\d+/i, absentNewSql: /order\s+by/i },
    { add: "select a from t limit 10", newSql: "select a from t limit 10" },
    { add: "select a from t order by a limit 10", newSql: "select a from t order by a limit 10" },
  ),
  r(
    "nullif-self",
    "sql_correctness",
    "warning",
    "NULLIF(x, x) is always NULL",
    "`nullif(x, x)` always returns NULL — almost certainly a typo.",
    { added: /nullif\s*\(\s*(\w[\w.]*)\s*,\s*\1\s*\)/i },
    { add: "nullif(amount, amount)" },
    { add: "nullif(amount, 0)" },
  ),
  r(
    "coalesce-single-arg",
    "sql_quality",
    "suggestion",
    "COALESCE with one argument is a no-op",
    "`coalesce(x)` does nothing; remove it or add the fallback value.",
    { added: /coalesce\s*\(\s*[\w.]+\s*\)/i },
    { add: "coalesce(amount)" },
    { add: "coalesce(amount, 0)" },
  ),
  r(
    "uncorrelated-exists",
    "sql_correctness",
    "warning",
    "EXISTS subquery not correlated",
    "`exists (select 1 from t)` with no link to the outer query is constant (all-or-nothing).",
    { added: /\bexists\s*\(\s*select\b[^)]*\bfrom\b[^)]*\)/i, unless: /where[\s\S]*\b\w+\.\w+\s*=\s*\w+\./i },
    { add: "where exists (select 1 from orders)" },
    { add: "where exists (select 1 from orders o where o.cid = c.id)" },
  ),
  r(
    "in-with-null",
    "sql_correctness",
    "suggestion",
    "NULL inside an IN-list",
    "A `NULL` in an IN-list never matches and is dead; in a NOT IN it empties the result.",
    { added: /\bin\s*\([^)]*\bnull\b[^)]*\)/i },
    { add: "where x in (1, null, 3)" },
    { add: "where x in (1, 2, 3)" },
  ),
  r(
    "integer-division",
    "sql_correctness",
    "suggestion",
    "integer division truncates",
    "`7 / 2` returns 3, not 3.5, on Postgres, Redshift, Trino/Athena and SQL Server (`count(…) / count(…)` too): " +
      "integer division drops the fraction. Cast one side to numeric for a real ratio.",
    {
      // A count ratio already made numeric (`100.0 * count(…) / …`, a trailing
      // `::float` cast on the divisor) does not truncate; an integer cast
      // (`::int`, `::bigint`) on either side still does.
      added:
        /(?<![\w.])\d[\d_]*\s*\/\s*\d[\d_]*(?![\d.])|(?<!\d*\.\d*\s*\*\s*)\bcount\s*\([^()]*\)(?:\s*::\s*(?:big|small|tiny)?int(?:eger|\d)?\b)?\s*\/\s*(?:nullif\s*\(\s*count\s*\([^()]*\)\s*,\s*\d+\s*\)|count\s*\([^()]*\))(?!\s*::(?!\s*(?:big|small|tiny)?int(?:eger|\d)?\b))/i,
      dialectGate: "integerDivisionTruncates",
      ignoreStrings: true,
      portabilityBody:
        "Not portable: `int / int` (including `count(…) / count(…)`) returns a decimal on {dialect} but truncates on " +
        "Postgres, Redshift, Trino/Athena and SQL Server. In a package that supports several adapters, cast one side to numeric.",
    },
    { add: "select count(*) / count(distinct user_id) as r" },
    { add: "select count(*) * 1.0 / count(distinct user_id) as r" },
  ),
  r(
    "mod-by-zero",
    "sql_correctness",
    "warning",
    "modulo / division by a literal zero",
    "`mod(x, 0)` / `x % 0` errors at runtime.",
    { added: /(mod\s*\(\s*[^,]+,\s*0\s*\)|%\s*0\b)/i },
    { add: "select mod(x, 0)" },
    { add: "select mod(x, 7)" },
  ),
  r(
    "not-equal-drops-null",
    "sql_correctness",
    "suggestion",
    "<>/!= silently excludes NULL rows",
    "`col <> 'x'` drops rows where col IS NULL; add `or col is null` if those should remain.",
    // Only a filter drops rows: in a CASE or a select-list expression `<>` yields NULL, not fewer rows.
    // A CASE or IF elsewhere on the line does not hide a real filter.
    {
      added: NOT_EQUAL_FILTER,
      check: (_sql, added) => added.some((l) => NOT_EQUAL_FILTER.test(withoutConditionals(l))),
    },
    { add: "where status <> 'cancelled'" },
    { add: "where status is distinct from 'cancelled'" },
  ),
  r(
    "boolean-eq-literal",
    "sql_quality",
    "suggestion",
    "comparing boolean to true/'true'",
    "`is_active = true` is redundant; use the boolean directly. `= 'true'` (string) is a type bug.",
    { added: /\b\w+\s*=\s*('true'|'false')/i },
    { add: "where active = 'true'" },
    { add: "where active" },
  ),
  r(
    "redundant-subquery",
    "sql_quality",
    "suggestion",
    "redundant wrapping subquery",
    "`from (select * from t)` adds a pointless nesting level; select from the table directly.",
    { added: /from\s*\(\s*select\s+\*\s+from\s+[\w.]+\s*\)/i },
    { add: "from (select * from raw_orders)" },
    { add: "from {{ ref('t') }}" },
  ),
  r(
    "distinct-on",
    "sql_quality",
    "suggestion",
    "DISTINCT ON is Postgres-specific",
    "`DISTINCT ON (…)` isn't portable; use `qualify row_number()` for first-row-per-group.",
    { added: /distinct\s+on\s*\(/i, portability: { worksOn: ["postgres", "duckdb"] } },
    { add: "select distinct on (id) * from t" },
    { add: "qualify row_number() over (partition by id order by d) = 1" },
  ),
  r(
    "fetch-first",
    "sql_quality",
    "suggestion",
    "FETCH FIRST portability",
    "`FETCH FIRST n ROWS` isn't supported everywhere; `LIMIT` (with ORDER BY) is more portable.",
    { added: /fetch\s+first\s+\d+/i, portability: { worksOn: ["postgres", "snowflake", "oracle", "trino", "duckdb"] } },
    { add: "fetch first 10 rows only" },
    { add: "limit 10" },
  ),
  r(
    "string-truncate-left",
    "sql_correctness",
    "suggestion",
    "LEFT/SUBSTR truncation may cut data",
    "`left(x, n)`/`substr(x,1,n)` silently truncates longer values; confirm n covers real lengths.",
    { added: /\b(left|substr|substring)\s*\(\s*[\w.]+\s*,\s*\d/i },
    { add: "left(description, 50)" },
    { add: "description" },
  ),
  r(
    "concat-number-string",
    "sql_correctness",
    "suggestion",
    "implicit number→string in concat",
    "Concatenating a number with `||`/concat relies on an implicit cast; cast explicitly.",
    { added: /\b\d+\s*\|\|\s*'|'\s*\|\|\s*\d/i },
    { add: "select 5 || ' items'" },
    { add: "select cast(5 as string) || ' items'" },
  ),
  r(
    "redundant-distinct-count",
    "sql_quality",
    "suggestion",
    "COUNT(DISTINCT <constant>)",
    "`count(distinct 1)` is just `min(1)`/`sign(count(*))`; almost certainly a mistake.",
    { added: /count\s*\(\s*distinct\s+\d+\s*\)/i },
    { add: "count(distinct 1)" },
    { add: "count(distinct id)" },
  ),
  r(
    "in-empty-list",
    "sql_correctness",
    "warning",
    "empty IN () list",
    "`in ()` is invalid or always-false; likely a templating bug that emptied the list.",
    { added: /\bin\s*\(\s*\)/i },
    { add: "where id in ()" },
    { add: "where id in (1)" },
  ),
  r(
    "cast-chain",
    "sql_quality",
    "suggestion",
    "chained casts",
    "`cast(cast(x as string) as int)` round-trips types and hides intent; cast once.",
    { added: /cast\s*\(\s*cast\s*\(/i },
    { add: "cast(cast(x as string) as int)" },
    { add: "cast(x as int)" },
  ),
  r(
    "union-select-star",
    "sql_correctness",
    "warning",
    "SELECT * in a UNION",
    "`select *` on either side of a UNION breaks (column count/order) the moment a column is added.",
    // A UNION branch that is itself `select *` (not a `select *` elsewhere in the model).
    { newSql: /\bselect\s+\*\s+from\s+(?:(?!\bselect\b|\bunion\b)[\s\S])*?\bunion\b|\bunion(?:\s+all|\s+distinct)?\s*\(?\s*select\s+\*/i },
    { add: "select * from a union all select * from b" },
    { add: "select id from a union all select id from b" },
  ),
  r(
    "group-by-all-ordinal",
    "sql_quality",
    "suggestion",
    "GROUP BY ALL hides grain",
    "`GROUP BY ALL` is convenient but obscures the grain and silently changes when you add a column.",
    { added: /\bgroup\s+by\s+all\b/i },
    { add: "group by all" },
    { add: "group by customer_id, order_date" },
  ),
  r(
    "where-not-null-or",
    "sql_correctness",
    "suggestion",
    "OR with IS NULL can defeat an index/prune",
    "`where a = x or a is null` is hard to optimize; consider coalesce or a UNION.",
    { added: /\bwhere\b[\s\S]*=\s*[^;]*\bor\b[\s\S]*\bis\s+null\b/i },
    { add: "where status = 'x' or status is null" },
    { add: "where coalesce(status,'x') = 'x'" },
  ),
  r(
    "timestamp-string-format",
    "sql_correctness",
    "suggestion",
    "parsing date from string without format",
    "`to_date`/`parse_date` without an explicit format guesses and NULLs unparseable rows.",
    { added: /\b(to_date|to_timestamp|parse_date|parse_timestamp)\s*\(\s*[\w.]+\s*\)/i },
    { add: "to_date(order_date)" },
    { add: "to_date('%Y-%m-%d', order_date)" },
  ),
  r(
    "bool-and-or-mix-3",
    "sql_correctness",
    "suggestion",
    "three-way AND/OR mix needs parentheses",
    "Long `a and b or c and d` chains are precedence traps; parenthesize the intended grouping.",
    { added: AND_OR_AND, unless: /\(/ },
    { add: "where a and b or c and d" },
    { add: "where (a and b) or (c and d)" },
  ),
  r(
    "count-of-nullable-pct",
    "sql_correctness",
    "suggestion",
    "rate from COUNT(col) over COUNT(*)",
    "`count(col)/count(*)` mixes NULL-skipping and row counts — usually a denominator bug.",
    { added: /count\s*\(\s*[\w.]+\s*\)\s*\/\s*count\s*\(\s*\*\s*\)/i },
    { add: "count(converted)/count(*)" },
    { add: "countif(converted)/count(*)" },
  ),
  r(
    "hardcoded-row-id",
    "sql_quality",
    "suggestion",
    "hardcoded id literal in a predicate",
    "Filtering on a specific id (`where id = 12345`) is usually leftover debugging.",
    { added: /\bwhere\b[\s\S]*\b\w*id\s*=\s*\d{3,}/i },
    { add: "where customer_id = 12345" },
    { add: "where customer_id = c.id" },
  ),
  r(
    "select-now-column",
    "idempotency",
    "suggestion",
    "now() materialized as a column value",
    "Storing `current_timestamp` as a data column (not an audit field) bakes run time into the data.",
    { added: /\b(current_timestamp|now|current_date)\s*\(\s*\)\s+as\s+(?!_)/i },
    { add: "current_timestamp() as snapshot_time" },
    { add: "current_timestamp() as _loaded_at" },
  ),
  r(
    "string-in-numeric-agg",
    "sql_correctness",
    "suggestion",
    "SUM/AVG over a string-typed column",
    "Aggregating a column that looks string-typed (`_str`/`_code`) implies a missing cast.",
    { added: /\b(sum|avg)\s*\(\s*\w*(_str|_code|_text)\b/i },
    { add: "sum(amount_str)" },
    { add: "sum(cast(amount_str as numeric))" },
  ),
  r(
    "join-without-schema-prefix",
    "sql_quality",
    "suggestion",
    "join target not via ref()/source()",
    "A join to a bare table name (not `ref`/`source`) drops the lineage edge.",
    { added: /\bjoin\s+[a-z_]\w*\s+\w+\s+on\b/i, unless: /\{\{|unnest|lateral|flatten/i },
    { add: "join orders o on o.id = c.id" },
    { add: "join {{ ref('orders') }} o on o.id = c.id" },
  ),
  r(
    "subquery-in-select-count",
    "warehouse_cost",
    "suggestion",
    "correlated COUNT subquery in SELECT",
    "A `(select count(*) …)` per row is O(n²); rewrite as a GROUP BY join.",
    { added: /,\s*\(\s*select\s+count\s*\(/i },
    { add: "select id, (select count(*) from o where o.cid=c.id)" },
    { add: "select id, order_count from c" },
  ),
  r(
    "case-when-no-end",
    "sql_correctness",
    "warning",
    "CASE without END",
    "The model has more `CASE` than `END` keywords, which is a syntax error.",
    // Whole-file balance, not per line: a CASE whose END sits on a later line is fine.
    // Jinja branches can emit different CASE/END counts per branch, so a CASE or END inside one abstains.
    { added: /\bcase\s+when\b/i, check: (s) => caseDepth(s) === -1 && !caseOrEndInJinjaBranch(s) },
    { add: "case when x > 0 then 1" },
    { add: "case when x > 0\n  then 1\n  else 0\nend as flag" },
  ),
  r(
    "double-aggregation-alias",
    "sql_correctness",
    "suggestion",
    "aggregate of an aggregate alias",
    "Referencing an aggregate alias inside another aggregate needs a subquery/CTE, not the same SELECT.",
    { added: /\b(sum|avg|max|min)\s*\(\s*\w*(total|sum|count|avg)_/i },
    { add: "avg(total_revenue)" },
    { add: "avg(revenue)" },
  ),
  r(
    "where-cast-column",
    "warehouse_cost",
    "suggestion",
    "CAST on a filtered column blocks pruning",
    "Casting a column in WHERE (e.g. `cast(d as date) = …`) prevents partition/cluster pruning.",
    { added: /\bwhere\b[^;]*\bcast\s*\(/i },
    { add: "where cast(created_at as date) = '2024-01-01'" },
    { add: "where created_at >= '2024-01-01'" },
  ),
  r(
    "inequality-join",
    "warehouse_cost",
    "suggestion",
    "inequality / range join is expensive",
    "`join … on a.d between b.start and b.end` can't hash-join and may explode; bound it carefully.",
    { added: /\bon\b[^;]*\bbetween\b/i },
    { add: "on a.d between b.start and b.end" },
    { add: "on a.id = b.id" },
  ),
  r(
    "string-concat-key-no-sep",
    "dedup",
    "suggestion",
    "key built by concatenation without a separator",
    "`a || b` as a key collides (`'1'||'23'` == `'12'||'3'`); add a delimiter or use generate_surrogate_key.",
    { added: /\b\w+\s*\|\|\s*\w+\s+as\s+\w*(key|id|sk)\b/i },
    { add: "a || b as customer_key" },
    { add: "a || '-' || b as customer_key" },
  ),
  r(
    "count-star-with-left-join",
    "fanout",
    "suggestion",
    "COUNT(*) after a LEFT JOIN counts unmatched rows",
    "`count(*)` after a LEFT JOIN counts the 1 NULL-filled row for non-matches; use count(child.key).",
    { newSql: /count\s*\(\s*\*\s*\)[\s\S]*left\s+join/i },
    { add: "select a.id, count(*) from a left join b on a.id=b.aid group by 1" },
    { add: "select a.id, count(b.id) from a left join b on a.id=b.aid group by 1" },
  ),
  r(
    "string-length-no-trim",
    "sql_correctness",
    "suggestion",
    "length() on un-trimmed string",
    "`length(x) = 0` misses whitespace-only values; trim first or check for blanks explicitly.",
    { added: /\blength\s*\(\s*[\w.]+\s*\)\s*=\s*0/i },
    { add: "where length(name) = 0" },
    { add: "where trim(name) = ''" },
  ),
  r(
    "update-from-in-model",
    "sql_correctness",
    "critical",
    "UPDATE … FROM in a model",
    "An `UPDATE` statement mutates data directly, bypassing dbt's rebuild model — not allowed in a model.",
    { added: /\bupdate\s+\w+\s+set\b/i },
    { add: "update t set x = 1" },
    { add: "select 1 as x" },
  ),
  r(
    "truncate-in-model",
    "sql_correctness",
    "critical",
    "TRUNCATE inside a model",
    "`TRUNCATE` empties a table on every build — destructive and not a transform.",
    { added: /\btruncate\s+(table\s+)?\w/i },
    { add: "truncate table staging" },
    { add: "select * from staging" },
  ),
  r(
    "ddl-grant",
    "pii_exposure",
    "warning",
    "GRANT/REVOKE statement in a model",
    "Access-control DDL (`GRANT`/`REVOKE`) doesn't belong in transform SQL; manage grants via config/hooks.",
    { added: /\b(grant|revoke)\s+\w/i },
    { add: "grant select on t to role analyst" },
    { add: "select 1" },
  ),
  r(
    "create-or-replace",
    "sql_correctness",
    "critical",
    "CREATE OR REPLACE in a model",
    "dbt issues the CREATE; a hand-written `CREATE OR REPLACE` conflicts with materialization.",
    { added: /\bcreate\s+or\s+replace\b/i },
    { add: "create or replace table t as select 1" },
    { add: "select 1" },
  ),
  r(
    "group-by-count-mismatch",
    "sql_quality",
    "suggestion",
    "many GROUP BY positions — verify against SELECT",
    "Long positional `group by 1,2,3,4,5` is fragile; one reorder silently changes the grain.",
    { added: /\bgroup\s+by\s+\d+(\s*,\s*\d+){3,}/i },
    { add: "group by 1,2,3,4,5" },
    { add: "group by customer_id" },
  ),
  r(
    "ilike-anywhere",
    "warehouse_cost",
    "suggestion",
    "ILIKE with surrounding wildcards",
    "`ilike '%x%'` is a case-insensitive full scan; consider a search index or normalized column.",
    { added: /\bilike\s+'%[^']*%'/i },
    { add: "where name ilike '%shirt%'" },
    { add: "where name = 'shirt'" },
  ),
]

const MISC2: Rule[] = [
  r(
    "coalesce-all-null",
    "sql_correctness",
    "warning",
    "COALESCE(NULL, NULL) is always NULL",
    "Every COALESCE branch is a NULL literal — the expression can only be NULL.",
    { added: /coalesce\s*\(\s*null\s*,\s*null/i },
    { add: "coalesce(null, null)" },
    { add: "coalesce(a, 0)" },
  ),
  r(
    "self-equality",
    "sql_correctness",
    "warning",
    "predicate compares a column to itself",
    "`where x = x` is true for non-NULL rows and silently drops NULLs — almost always a typo.",
    { added: /\bwhere\s+(\w[\w.]*)\s*=\s*\1\b/i },
    { add: "where status = status" },
    { add: "where status = active" },
  ),
  r(
    "join-self-column",
    "join_risk",
    "warning",
    "join condition compares a column to itself",
    "`on a.x = a.x` doesn't relate the tables (cartesian on that key). Reference both sides.",
    { added: /\bon\s+(\w+\.\w+)\s*=\s*\1\b/i },
    { add: "on a.id = a.id" },
    { add: "on a.id = b.id" },
  ),
  r(
    "count-distinct-star",
    "sql_correctness",
    "warning",
    "COUNT(DISTINCT *) is invalid/ambiguous",
    "`count(distinct *)` isn't valid SQL on most warehouses; count distinct explicit columns.",
    { added: /count\s*\(\s*distinct\s*\*/i },
    { add: "count(distinct *)" },
    { add: "count(distinct id)" },
  ),
  r(
    "empty-string-eq",
    "sql_correctness",
    "suggestion",
    "comparing to empty string '' ",
    "`= ''` treats empty and NULL differently across warehouses; decide and handle both explicitly.",
    { added: /=\s*''/ },
    { add: "where name = ''" },
    { add: "where name is null" },
  ),
  r(
    "decimal-no-scale",
    "sql_correctness",
    "suggestion",
    "money cast to NUMERIC without scale",
    "`cast(amount as numeric)` (no precision/scale) may default to integer rounding on some engines.",
    { added: /cast\s*\(\s*\w*(amount|price|revenue|total|cost)\w*\s+as\s+(numeric|decimal)\s*\)/i },
    { add: "cast(amount as numeric)" },
    { add: "cast(amount as numeric(38,4))" },
  ),
  r(
    "substr-zero-index",
    "sql_correctness",
    "suggestion",
    "SUBSTR starting at position 0",
    "SQL string positions are 1-based; `substr(x, 0, n)` behaves inconsistently across warehouses.",
    { added: /\bsubstr(ing)?\s*\(\s*[\w.]+\s*,\s*0\b/i },
    { add: "substr(code, 0, 3)" },
    { add: "substr(code, 1, 3)" },
  ),
  r(
    "current-user",
    "idempotency",
    "suggestion",
    "CURRENT_USER/SESSION_USER in a model",
    "Session identity functions vary by who runs the build, making output non-reproducible.",
    { added: /\b(current_user|session_user|current_role)\b/i },
    { add: "select current_user as u" },
    { add: "select '{{ target.name }}' as env" },
  ),
  r(
    "greatest-least-null",
    "sql_correctness",
    "suggestion",
    "GREATEST/LEAST NULL behavior varies",
    "Some warehouses return NULL if any GREATEST/LEAST argument is NULL — guard nullable inputs.",
    { added: /\b(greatest|least)\s*\(/i, unless: /coalesce|nvl|ifnull/i, macros: true },
    { add: "greatest(a, b)" },
    { add: "greatest(coalesce(a,0), coalesce(b,0))" },
  ),
  r(
    "json-extract-no-cast",
    "sql_correctness",
    "suggestion",
    "JSON extraction without a cast",
    "`json_extract`/`json_value` returns JSON/string; cast so downstream types are stable.",
    { added: /json_(extract|value|query)\s*\(/i, unless: /::|cast/i },
    { add: "json_extract(payload, '$.id')" },
    { add: "cast(json_extract(payload, '$.id') as int)" },
  ),
  r(
    "where-leading-and",
    "sql_correctness",
    "warning",
    "WHERE immediately followed by AND/OR",
    "`where and …` is a syntax error — usually a templating bug that dropped the first predicate.",
    { added: /\bwhere\s+(and|or)\b/i },
    { add: "where and status = 'x'" },
    { add: "where status = 'x'" },
  ),
  r(
    "nested-coalesce",
    "sql_quality",
    "suggestion",
    "nested COALESCE",
    "`coalesce(coalesce(a,b),c)` flattens to `coalesce(a,b,c)`; simplify.",
    { added: /coalesce\s*\(\s*coalesce\s*\(/i },
    { add: "coalesce(coalesce(a,b),c)" },
    { add: "coalesce(a,b,c)" },
  ),
  r(
    "cast-as-text",
    "sql_quality",
    "suggestion",
    "non-portable type name (TEXT)",
    "`cast(x as text)` isn't supported on all warehouses; use `string`/`varchar`.",
    { added: /\bas\s+text\b/i, portability: { worksOn: ["postgres", "redshift", "duckdb", "snowflake"] } },
    { add: "cast(x as text)" },
    { add: "cast(x as string)" },
  ),
  // order-desc-no-nulls removed: flagged EVERY `order by x desc` for a missing
  // NULLS LAST/FIRST — noise on the overwhelmingly common case (warehouses have
  // sane default NULL ordering). Measured FP in the real-world corpus.
  r(
    "power-caret",
    "sql_correctness",
    "suggestion",
    "`^` is XOR, not power, on some warehouses",
    "`a ^ b` is bitwise XOR in BigQuery/Snowflake (power in Postgres); use POW()/POWER() for exponent.",
    { added: /[\w.)]\s*\^\s*\d/ },
    { add: "select value ^ 2" },
    { add: "select power(value, 2)" },
  ),
  r(
    "approx-in-financial",
    "sql_correctness",
    "suggestion",
    "approximate function in a financial model",
    "`APPROX_*`/`HLL` trade accuracy for speed — never use them where exact counts/sums are required.",
    {
      added: /\b(approx_count_distinct|approx_quantiles|hll_count)\b/i,
      pathGlob: /(revenue|finance|billing|fct_revenue)/i,
    },
    { add: "approx_count_distinct(id)", path: "models/marts/fct_revenue.sql" },
    { add: "count(distinct id)", path: "models/marts/fct_revenue.sql" },
  ),
]

CATALOG.push(
  ...CORRECTNESS,
  ...NULLS,
  ...DATETIME,
  ...TYPES,
  ...JOINS,
  ...AGG,
  ...WINDOWS,
  ...PERF,
  ...MATERIALIZATION,
  ...DBT_CONV,
  ...TESTS_CONTRACTS,
  ...SNAPSHOTS,
  ...SECURITY_PII,
  ...BIGQUERY,
  ...SNOWFLAKE,
  ...REDSHIFT,
  ...DATABRICKS,
  ...STYLE,
  ...MISC,
  ...MISC2,
  ...FEASIBLE,
)
// NOTE: the large generated families (dialect-specific functions, reserved
// words, non-portable types, operators) used to live in `rule-generators.ts`.
// That curated knowledge now ships in the compiled core (L033 functions, L035
// types, `review_lexical_scan` for reserved-words/operators) — see
// orchestrate.ts. This catalog keeps only the hand-written structural / dbt
// rules; the engine owns the bulk and runs over parsed ASTs.
