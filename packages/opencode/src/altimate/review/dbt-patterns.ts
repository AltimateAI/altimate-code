import path from "node:path"
import YAML from "yaml"
import { Log } from "@/altimate/util/log"
import { type Finding, type Severity, type ReviewCategory, makeFinding } from "./finding"
import { type ChangedFile, fileKind, walkDiffLines } from "./diff-filter"
import { type Rubric, clampSeverity, exclusionReason } from "./rubric"
import { evaluateCatalog, selectItemColumns, stripLiterals, type CatalogContext } from "./rule-catalog"
import { codeSpan } from "./format"

/** A name or value from the PR as one inline code span (whitespace and control characters folded). */
const cs = (x: unknown) => codeSpan(String(x).replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim())

/** Local copy to avoid a cycle with orchestrate.ts. */
function modelNameFromPath(p: string): string {
  return path.basename(p).replace(/\.(sql|py)$/i, "")
}

/**
 * Deterministic dbt/SQL anti-pattern detectors.
 *
 * These operate on the RAW model text + the unified diff — NOT on parsed/
 * compiled SQL — because the highest-frequency real-world review failures are
 * dbt-STRUCTURAL: Jinja config (`materialized`, `is_incremental()`), the diff
 * itself (a WHERE added on a left-joined table), and schema.yml test removal.
 * The SQL-AST engine (altimate-core) can't see any of that, so these belong
 * here in the orchestrator.
 *
 * Each detector is conservative (high precision over recall) — a false positive
 * erodes trust faster than a missed nit — and emits a finding clamped to `high`
 * confidence since the signal is a concrete textual pattern in the change.
 *
 * Scenario sources: r/dataengineering, dbt-core issues (#7597, #1256, #11766),
 * dbt Developer Blog, Datafold/Tobiko writeups. See docs/REVIEW_DEMO.md.
 */

interface DiffLines {
  added: string[]
  removed: string[]
}

/** Split a unified diff into added/removed payload lines (no +++/--- headers). */
export function splitDiff(diff: string | undefined): DiffLines {
  const added: string[] = []
  const removed: string[] = []
  for (const raw of (diff ?? "").split("\n")) {
    if (raw.startsWith("+") && !raw.startsWith("+++")) added.push(raw.slice(1))
    else if (raw.startsWith("-") && !raw.startsWith("---")) removed.push(raw.slice(1))
  }
  return { added, removed }
}

/** Strip line/block comments so detectors don't fire on commented-out code. */
function stripComments(s: string): string {
  return s
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, " ")
    .replace(/\{#[\s\S]*?#\}/g, " ")
}

/**
 * True when a line's FROM clause lists two relations separated by a comma at
 * paren-depth 0 — i.e. `FROM a, b` (an implicit cross join). Scans only after
 * the FROM keyword and stops at the next clause boundary, so a comma inside a
 * function call (`nvl(brand, x)`) or a SELECT-list column never trips it. This
 * is the (degraded-mode) fallback for core's AST `CartesianProduct` rule.
 */
function fromClauseHasTopLevelComma(line: string): boolean {
  const s = stripLiterals(stripComments(line))
  const m = /\bfrom\b/i.exec(s)
  if (!m) return false
  let depth = 0
  for (let i = m.index + 4; i < s.length; i++) {
    const ch = s[i]
    if (ch === "(") depth++
    else if (ch === ")") depth = Math.max(0, depth - 1)
    else if (depth === 0) {
      if (ch === ",") return true
      // stop at the next clause keyword (group/having/order/limit/where/join/on/qualify/union)
      const rest = s.slice(i)
      if (/^\s+(where|group|having|order|limit|join|inner|left|right|full|cross|on|qualify|union|except|intersect)\b/i.test(rest))
        return false
    }
  }
  return false
}

const CLOCK_RE = /\b(current_timestamp|current_date|getdate|sysdate|systimestamp|now)\s*\(/i
/** Audit/metadata columns where a clock value is expected and fine. */
const AUDIT_COL_RE = /\b(_?loaded_at|_?dbt_|_etl_|_ingested|_synced|audit_|_meta_|extracted_at)\b/i

function isModelSql(kind: string): boolean {
  return kind === "model_sql"
}

interface Ctx {
  file: ChangedFile
  kind: string
  newSql: string
  added: string[]
  removed: string[]
  model: string
  inMartOrReporting: boolean
}

type Detector = (c: Ctx) => Finding | Finding[] | null

// A line that is dbt Jinja / config rather than SQL — e.g. the microbatch
// `begin=(modules.datetime.datetime.now() - ...)` config kwarg, which is NOT a
// runtime clock in the transform and must not trip the idempotency rule.
const JINJA_OR_CONFIG_LINE =
  /\{\{|\{%|modules\.|^\s*(begin|event_time|lookback|batch_size|partition_by|unique_key)\s*=|config\s*\(/i

// 1. Non-idempotent clock function added to a transform (not a snapshot/audit col).
const detectClock: Detector = (c) => {
  if (c.kind === "snapshot") return null
  const hits = c.added.filter(
    (l) => CLOCK_RE.test(stripComments(l)) && !AUDIT_COL_RE.test(l) && !JINJA_OR_CONFIG_LINE.test(l),
  )
  if (!hits.length) return null
  return makeFinding({
    severity: "warning",
    category: "idempotency",
    title: `${c.model}: non-idempotent clock function in transform`,
    body:
      "A run-time clock (`current_timestamp`/`now`/`current_date`) was added to the model logic. " +
      "The same input now yields different output across runs/backfills, breaking reproducibility " +
      "and (in incremental filters) row membership. Pass an `as_of` var or use a load-time audit column instead.",
    file: c.file.path,
    model: c.model,
    confidence: "high",
    evidence: { tool: "dbt-patterns", result: { rule: "clock_in_transform", line: hits[0], lines: hits.slice(0, 3) } },
    ruleKey: "idempotency:clock",
  })
}

// 4. SELECT * — covered by the catalog's "SELECT * in final projection" rule, which
// fires only when the model's final SELECT reads straight from another relation.
// A `select *` from a CTE or an import CTE is the dbt style-guide idiom, and
// columnar engines prune the unused columns, so it is not flagged per line.

// 5. LEFT/RIGHT JOIN silently collapsed to INNER by a WHERE/AND on the outer table.

// 6. Cross join / cartesian product added.

/**
 * Table functions that turn one value of the current row into rows. A
 * `CROSS JOIN` to one of them, fed by a column of that row, repeats each row
 * once per element of its own value; it does not multiply by another relation.
 * - `unnest`: Trino, Presto, Athena, BigQuery, Postgres, DuckDB
 * - `flatten` (bare or as `table(flatten(…))`): Snowflake
 * - `explode`, `explode_outer`, `posexplode`, `posexplode_outer`, `inline`: Spark, Databricks
 * - `json_each`, `json_array_elements`, `jsonb_array_elements`: Postgres, SQLite
 * - `generate_series`: Postgres, DuckDB; `sequence`: Trino, Spark
 */
const ROW_EXPANDING_FUNCTIONS = [
  "unnest",
  "flatten",
  "explode",
  "explode_outer",
  "posexplode",
  "posexplode_outer",
  "inline",
  "json_each",
  "json_array_elements",
  "jsonb_array_elements",
  "generate_series",
  "sequence",
]
const CROSS_JOIN = /\bcross\s+join\b/gi
/** Optional `lateral`, then `table(flatten(` (group 1) or a listed function and its `(`. */
const ROW_EXPANSION_CALL = new RegExp(
  `^\\s*(?:lateral\\s+)?(?:(table\\s*\\(\\s*)flatten|(?:${ROW_EXPANDING_FUNCTIONS.join("|")}))\\s*\\(`,
  "i",
)
/** Words that end or continue a FROM clause, so cannot be a table alias. */
const NOT_AN_ALIAS = new Set(
  (
    "join inner left right full outer cross natural semi anti asof positional on using where group order having " +
    "qualify limit offset fetch window union intersect except lateral with from select and or as pivot unpivot " +
    "match_recognize tablesample for"
  ).split(" "),
)
/** Bare words in call arguments that are not a column: keywords, type names, date parts, niladic constants. */
const NOT_A_COLUMN = new Set(
  (
    "as from for in is and or not null true false unknown case when then else end cast try_cast safe_cast interval " +
    "lambda to array map struct row date time timestamp timestamptz datetime zone with without at local varchar " +
    "char character string text int integer bigint smallint tinyint int64 float64 numeric bignumeric decimal " +
    "double precision float real boolean bool bytes binary varbinary json jsonb variant object uuid distinct all " +
    "any some exists between like ilike escape over partition by order asc desc nulls first last ordinality offset " +
    "separator year years quarter quarters month months week weeks isoweek isoyear day days hour hours minute " +
    "minutes second seconds millisecond milliseconds microsecond microseconds epoch dow doy dayofweek dayofyear e " +
    "current_date current_time current_timestamp current_datetime localtime localtimestamp current_user " +
    "session_user user sysdate systimestamp now current_schema current_catalog current_role current_path"
  ).split(" "),
)
/** At most this many lines are read for one row-expansion call. */
const MAX_CALL_LINES = 20
/** Lines longer than this are not analysed: the cross join on them stays flagged. */
const MAX_LINE_CHARS = 20_000
/** Lines after the call that are scanned for a `)` closing the enclosing query. */
const MAX_SCAN_LINES = 200
/**
 * Clause keywords that may follow a row expansion (on its closing line or the
 * next line of code). A keyword followed by `,` or `(` may be an alias, so it
 * does not count.
 */
const CLAUSE_AFTER_FROM = /^(?:where|group|order|having|qualify|window|limit|fetch)(?![\w$])(?!\s*[,(])/i
/** A set operator: a later query block may add a relation, so it ends the exemption. */
const SET_OPERATOR = /(?<![\w$])(?:union|intersect|except|minus)(?![\w$])/iy
/**
 * The only FROM clause a row expansion may follow: `from <name> [[as] <alias>]`
 * and nothing else, where `<name>` is a plain or dotted name, or a
 * `{{ ref(…) }}` / `{{ source(…) }}` call.
 */
const SIMPLE_FROM =
  /^\s*from\s+(\{\{\s*(?:ref|source)\s*\([^(){}]*\)\s*\}\}|[A-Za-z_][\w$]*(?:\.[A-Za-z_][\w$]*)*)(?:\s+(as\s+)?([A-Za-z_][\w$]*))?\s*$/i

/** The relation a row expansion follows, read from its {@link SIMPLE_FROM}. */
interface SimpleFrom {
  /** Lower-cased names a qualified column may use: the alias, or else the relation's name and last part. */
  qualifiers: Set<string>
}

/** Index of the paren that closes the one at `open`, or -1 when the text does not close it. */
function closingParen(text: string, open: number): number {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    if (text[i] === "(") depth++
    else if (text[i] === ")" && --depth === 0) return i
  }
  return -1
}

/** `text` with each `'…'` and `"…"` run (on one line) blanked to spaces of the same length. */
function blankQuoted(text: string): string {
  return text.replace(/'(?:[^'\n]|'')*'|"[^"\n]*"/g, (q) => " ".repeat(q.length))
}

/**
 * True when call arguments refer to a column of the row: `alias.column` whose
 * alias is the FROM's alias or name ({@link SimpleFrom}; any other qualifier
 * makes the answer false), or a bare name that is not a function name, a `=>` label, a type after `as` /
 * `::`, a `:param` / `@var`, a keyword or a niladic constant
 * ({@link NOT_A_COLUMN}). Quoted text is skipped. Jinja, a subquery, `;`, a
 * backslash, `${`, an `interval`, a lambda (`x ->`, `(x, y) ->`, `lambda`) or a
 * comprehension (`for x in`) makes the answer false.
 */
function argsUseAColumn(args: string, from: SimpleFrom): boolean {
  if (/\{[{%#]|\$\{|\bselect\b|;|\\|\binterval\b|\blambda\b|\bfor\s+[A-Za-z_][\w$]*\s+in\b/i.test(args)) return false
  if (args.split("\n").some((l) => (l.match(/'/g) ?? []).length % 2)) return false
  // A double-quoted name (`"arr"`, `x."arr"`, `"x"."arr"`) cannot be checked against the FROM, so it keeps the finding.
  if (args.replace(/'(?:[^']|'')*'/g, "''").includes('"')) return false
  let unquoted = args.replace(/'(?:[^']|'')*'|"[^"]*"|`[^`]*`/g, "''")
  if (/["`]/.test(unquoted) || /(?:\)|(?<![\w$.])[A-Za-z_][\w$]*)\s*->/.test(unquoted)) return false
  // `o . arr` is the qualified name `o.arr` (and `o . "arr"` is `o.''`, so `o` is not read as a bare
  // column); the date part of `extract(<part> from …)` is not a column.
  unquoted = unquoted
    .replace(/([A-Za-z_][\w$]*)\s*\.\s*(?=[A-Za-z_'])/g, "$1.")
    .replace(/(?<![\w$.])extract\s*\(\s*[A-Za-z_][\w$]*(?=\s+from(?![\w$]))/gi, "extract(")
  // Type text names fields, not columns: `array<struct<a int64>>`, `as row(a int)`, `::decimal(10, 2)`.
  for (let prev = ""; prev !== unquoted; ) {
    prev = unquoted
    unquoted = unquoted.replace(/\b(?:array|struct|map|row)\s*<[^<>]*>/gi, " array ")
  }
  if (/[<>]/.test(unquoted.replace(/[<>]=|<>|->|=>/g, ""))) return false
  unquoted = unquoted.replace(/(?:\bas|::)\s*[A-Za-z_][\w$]*\s*\((?:[^()]|\([^()]*\))*\)/gi, " ")
  const typeStarts = new Set(
    [...unquoted.matchAll(/(?:\bas\s+|::\s*)(?=[A-Za-z_])/gi)].map((t) => t.index! + t[0].length),
  )
  const notAColumnAfter = /\s*(?:\(|=>|')/y
  let found = false
  for (const m of unquoted.matchAll(/(?<![\w$:@.])([A-Za-z_][\w$]*)(?:\.[A-Za-z_][\w$]*)*(?![\w$.])/g)) {
    notAColumnAfter.lastIndex = m.index! + m[0].length
    if (notAColumnAfter.test(unquoted) || typeStarts.has(m.index!)) continue
    if (m[0] === m[1]) {
      if (!NOT_A_COLUMN.has(m[1].toLowerCase())) found = true
      continue
    }
    // The qualifier is a leading part of the name: `orders.arr` or `public.orders.arr` for `from public.orders`.
    const name = m[0].toLowerCase()
    if (![...from.qualifiers].some((q) => name.startsWith(q + "."))) return false
    found = true
  }
  return found
}

/**
 * When `operand` (code on `lines[at]`, from where the operand starts) opens a
 * listed row expansion over a column of the row, returns where the call ends:
 * the closing line's index and the text after the call and its optional alias
 * (`as u`, `u(x)`) on that line. Otherwise undefined. The call may continue
 * over the next lines (at most {@link MAX_CALL_LINES} in all) when none of them
 * holds `;`, a `/*` comment, Jinja or a backslash. Parentheses inside quotes do
 * not count; a `$`, a backtick or an unterminated quote makes it unreadable.
 */
function rowExpansionEnd(
  lines: string[],
  at: number,
  operand: string,
  from: SimpleFrom,
): { end: number; rest: string } | undefined {
  const m = ROW_EXPANSION_CALL.exec(operand)
  if (!m) return undefined
  const open = m[0].length - 1
  let text = operand
  let end = at
  let close = closingParen(blankQuoted(text), open)
  while (close < 0 && end - at < MAX_CALL_LINES - 1 && end + 1 < lines.length) {
    end++
    if (lines[end].length > MAX_LINE_CHARS) return undefined
    text += "\n" + stripComments(lines[end])
    close = closingParen(blankQuoted(text), open)
  }
  if (close < 0 || /[$`'"]/.test(blankQuoted(text))) return undefined
  if (end > at && /;|\/\*|\{[{%#]|\\/.test(lines.slice(at, end + 1).join("\n"))) return undefined
  if (!argsUseAColumn(text.slice(open + 1, close), from)) return undefined
  let rest = text.slice(close + 1)
  if (m[1]) {
    const wrapper = /^\s*\)/.exec(rest)
    if (!wrapper) return undefined
    rest = rest.slice(wrapper[0].length)
  }
  const alias = /^\s*(?:(as\s+)?([A-Za-z_][\w$]*)(?:\s*\([\w$\s,]*\))?)?/i.exec(rest)!
  if (alias[2] && NOT_AN_ALIAS.has(alias[2].toLowerCase())) {
    // A keyword is not an alias: leave it for the clause check.
    if (alias[1]) return undefined
  } else rest = rest.slice(alias[0].length)
  return { end, rest }
}

/**
 * True when what follows a row expansion cannot add a relation: starting with
 * `rest` (the rest of line `end`), the next code is the end of input, a `)`,
 * or a clause keyword ({@link CLAUSE_AFTER_FROM}). After a clause keyword the
 * text is scanned (quoted text blanked) up to `;` or the end of input; a set
 * operator outside parentheses, or more than {@link MAX_SCAN_LINES} lines,
 * ends the exemption, and a `)` that closes the enclosing query is read as
 * below. After such a `)`, only another `)`, `, name as (` (the next CTE),
 * `select`, `;` or the end of input may follow. A `/*` or `{#` comment, a `$`,
 * a backtick or an unterminated quote also ends the exemption.
 */
function nothingJoinsAfter(lines: string[], end: number, rest: string): boolean {
  let state: "start" | "clause" | "afterParen" = "start"
  let depth = 0
  let pendingComma = false
  let line = end
  if (rest.includes("\\")) return false
  let text = blankQuoted(rest)
  if (/[$`'"]/.test(text) || (rest.trim() && !text.trim())) return false
  for (let read = 0; ; ) {
    if (!text.trim()) {
      line++
      // After a `)` the opener is unknown: the end of input may close a derived table.
      if (line >= lines.length) return state !== "afterParen"
      if (++read > MAX_SCAN_LINES || lines[line].length > MAX_LINE_CHARS || /\\/.test(lines[line])) return false
      if (COMMENT_MARK.test(lines[line])) return false
      const code = stripComments(lines[line])
      text = blankQuoted(code)
      // Outside a clause, a line of only quoted text is not empty: it may be an alias.
      if (/[$`'"]/.test(text) || (state !== "clause" && code.trim() && !text.trim())) return false
      if (pendingComma && text.trim()) {
        text = ", " + text.trimStart()
        pendingComma = false
      }
      continue
    }
    if (state !== "clause") {
      text = text.trimStart()
      // A top-level `;` right after the call ends the statement.
      if (state === "start" && text[0] === ";") return true
      if (state === "afterParen" && /^(?:,\s*[A-Za-z_][\w$]*\s+as\s*\(|select(?![\w$]))/i.test(text)) return true
      if (state === "afterParen" && /^,\s*$/.test(text)) {
        pendingComma = true
        text = ""
        continue
      }
      if (text[0] === ")") {
        state = "afterParen"
        text = text.slice(1)
        continue
      }
      if (state === "afterParen" || !CLAUSE_AFTER_FROM.test(text)) return false
      state = "clause"
    }
    let next = ""
    for (let k = 0; k < text.length; k++) {
      const ch = text[k]
      if (ch === "(") depth++
      else if (ch === ")") {
        if (depth === 0) {
          state = "afterParen"
          next = text.slice(k + 1)
          break
        }
        depth--
      } else if (ch === ";" && depth === 0) return true
      else if (depth === 0) {
        SET_OPERATOR.lastIndex = k
        if (SET_OPERATOR.test(text)) return false
      }
    }
    text = next
  }
}

/** A block or Jinja comment mark: the line may sit inside, or end, a comment. */
const COMMENT_MARK = /\/\*|\*\/|\{#|#\}/
/** A blank line, or a `--` line with nothing that could make it code (a comment end, Jinja or a quote). */
const PLAIN_LINE = /^\s*(?:--(?![^\n]*(?:\*\/|#\}|\{%|\{\{|['"]))[^\n]*)?$/

/**
 * Index of the nearest line before `i` that is not blank or a plain `--`
 * comment, or -1. A `--` line holding a block or Jinja comment end, `{%`,
 * `{{` or a quote may not be a comment (an open block comment, Jinja or
 * string), so it counts.
 */
function skipBack(lines: string[], i: number): number {
  let j = i - 1
  while (j >= 0 && PLAIN_LINE.test(lines[j])) j--
  return j
}

/**
 * The {@link SIMPLE_FROM} that `lines[i]`'s `CROSS JOIN` follows: `prefix` (the
 * code before `CROSS JOIN`) is itself `from <name> [[as] <alias>]`, or is blank
 * and the nearest earlier line that is not blank or a `--` comment is. Any
 * other text, or a `/*` or `{#` comment on those lines, gives undefined.
 */
function simpleFromBefore(lines: string[], i: number, prefix: string): SimpleFrom | undefined {
  if (COMMENT_MARK.test(lines[i])) return undefined
  let from = prefix
  let j = i
  if (!from.trim()) {
    j = skipBack(lines, i)
    if (j < 0 || lines[j].length > MAX_LINE_CHARS || COMMENT_MARK.test(lines[j])) return undefined
    from = stripComments(lines[j])
  }
  // `is [not] distinct` then `from <expr>` on the next line is a comparison, not a FROM; a
  // trailing comma means the line is not the start of a FROM clause either.
  const before = skipBack(lines, j)
  if (before >= 0 && /(?:(?<![\w$])distinct|,)\s*$/i.test(stripComments(lines[before]))) return undefined
  const m = SIMPLE_FROM.exec(from)
  if (!m || (m[3] && NOT_AN_ALIAS.has(m[3].toLowerCase()))) return undefined
  if (m[3]) return { qualifiers: new Set([m[3].toLowerCase()]) }
  const name = m[1].toLowerCase()
  return { qualifiers: name.startsWith("{{") ? new Set() : new Set([name, name.split(".").pop()!]) }
}

/**
 * True when the `CROSS JOIN` on `lines[i]` is the line's only one, follows a
 * {@link simpleFromBefore}, joins a row expansion of the current row
 * ({@link rowExpansionEnd}) and has nothing joined after it
 * ({@link nothingJoinsAfter}). The operand starts on the same line, or on the
 * next line when the keyword ends the line (that line must be one the PR adds).
 */
function crossJoinExpandsTheRow(lines: string[], i: number, isAdded: (j: number) => boolean): boolean {
  if (lines[i].length > MAX_LINE_CHARS) return false
  const code = stripComments(lines[i])
  const matches = [...code.matchAll(CROSS_JOIN)]
  if (matches.length !== 1) return false
  const from = simpleFromBefore(lines, i, code.slice(0, matches[0].index))
  if (!from) return false
  let operand = code.slice(matches[0].index! + matches[0][0].length)
  let at = i
  if (!operand.trim()) {
    // Only blank lines and plain `--` comments may sit between `cross join` and its operand.
    at = i + 1
    while (at < lines.length && PLAIN_LINE.test(lines[at])) at++
    if (at >= lines.length || !isAdded(at) || lines[at].length > MAX_LINE_CHARS || COMMENT_MARK.test(lines[at])) {
      return false
    }
    operand = stripComments(lines[at])
  }
  const call = rowExpansionEnd(lines, at, operand, from)
  return !!call && nothingJoinsAfter(lines, call.end, call.rest)
}

/**
 * An added line with `CROSS JOIN` (comments on that line ignored), unless it
 * joins a row expansion of a column of the current row
 * ({@link crossJoinExpandsTheRow}). When the hunk headers place the added lines
 * in the file text, the lines around it are read from the file; otherwise the
 * line must be exempt both among the added lines and at every place it occurs
 * in the file. Each decision is computed once per line.
 */
const detectCrossJoin: Detector = (c) => {
  const candidates = c.added.flatMap((l, k) => (/\bcross\s+join\b/i.test(stripComments(l)) ? [k] : []))
  if (!candidates.length) return null
  const fileLines = c.newSql.split("\n")
  const numbers = addedLineNumbers(c.file.diff)
  const placed = numbers ? [...numbers] : []
  const inFile = placed.length === c.added.length && placed.every((n, k) => fileLines[n - 1] === c.added[k])
  const fileMemo = new Map<number, boolean>()
  const inTheFile = (j: number, isAdded: (j: number) => boolean) => {
    let v = fileMemo.get(j)
    if (v === undefined) fileMemo.set(j, (v = crossJoinExpandsTheRow(fileLines, j, isAdded)))
    return v
  }
  let where: Map<string, number[]> | undefined
  const byText = new Map<string, boolean>()
  const everywhere = (text: string) => {
    let v = byText.get(text)
    if (v !== undefined) return v
    if (!where) {
      where = new Map()
      for (const [j, l] of fileLines.entries()) {
        const seen = where.get(l)
        if (seen) seen.push(j)
        else where.set(l, [j])
      }
    }
    const at = where.get(text) ?? []
    v = at.length > 0 && at.every((j) => inTheFile(j, () => true))
    byText.set(text, v)
    return v
  }
  const exempt = (k: number) => {
    if (inFile) return inTheFile(placed[k] - 1, (j) => numbers!.has(j + 1))
    return crossJoinExpandsTheRow(c.added, k, () => true) && everywhere(c.added[k])
  }
  const k = candidates.find((k) => !exempt(k))
  if (k === undefined) return null
  const hit = c.added[k]
  return makeFinding({
    severity: "critical",
    category: "join_risk",
    title: `${c.model}: CROSS JOIN creates a cartesian product`,
    body:
      "A CROSS JOIN multiplies every left row by every right row — an M×N explosion that inflates row counts, " +
      "every downstream aggregate, and warehouse cost. Confirm a join key is intended and add an `ON` clause.",
    file: c.file.path,
    model: c.model,
    confidence: "high",
    evidence: { tool: "dbt-patterns", result: { rule: "cross_join", line: hit.trim() } },
    ruleKey: "join_risk:cross-join",
  })
}

const INFLATING_AGGREGATE = /\b(sum|avg)\s*\(|\bcount\s*\(\s*(?!distinct\b)/i
const NULL_CONSUMING_CALL =
  /\b(sum|count|avg|min|max|any_value|array_agg|listagg|string_agg|count_if|bool_or|bool_and|coalesce|ifnull|nvl|nullif)\s*\(\s*(distinct\s+)?$/i

/** The SELECT bodies of a query: each CTE body and each UNION branch, split at top level. */
function selectScopes(sql: string): string[] {
  const scopes: string[] = []
  let depth = 0
  let start = 0
  const cut = (end: number) => {
    const s = sql.slice(start, end).trim()
    if (s) scopes.push(s)
  }
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]
    if (ch === "(") {
      depth++
      if (depth === 1 && /\bas\s*$/i.test(sql.slice(Math.max(0, i - 8), i))) {
        cut(i)
        start = i + 1
      }
    } else if (ch === ")") {
      if (depth === 1) {
        cut(i)
        start = i + 1
      }
      depth = Math.max(0, depth - 1)
    } else if (depth <= 1 && /^\bunion\b/i.test(sql.slice(i, i + 6)) && /\W/.test(sql[i - 1] ?? " ")) {
      cut(i)
      start = i + 5
    }
  }
  cut(sql.length)
  return scopes
}

/** True when one relation is read twice in a scope's own FROM … JOIN chain. */
function scopeJoinsItself(scope: string): boolean {
  // Mask nested parentheses so a subquery's FROM counts as its own scope.
  let depth = 0
  let flat = ""
  for (const ch of scope) {
    if (ch === "(") depth++
    if (depth === 0) flat += ch
    else flat += ch === "\n" ? "\n" : " "
    if (ch === ")") depth = Math.max(0, depth - 1)
  }
  const rels = [...flat.matchAll(/\b(?:from|join)\s+(\{\{[^}]*\}\}|[\w."`]+)/gi)].map((m) => m[1].replace(/\s+/g, "").toLowerCase())
  return /\bjoin\b/i.test(flat) && rels.some((r, i) => rels.indexOf(r) !== i)
}

// 7. A new JOIN added into a model that aggregates → likely fan-out inflating SUM/COUNT.
const detectFanout: Detector = (c) => {
  const sql = stripComments(c.newSql)
  // MIN/MAX and COUNT(DISTINCT …) return the same value however often a row repeats;
  // only SUM, AVG and a plain COUNT inflate under a fan-out join.
  const aggregates = INFLATING_AGGREGATE.test(sql) && /\bgroup\s+by\b/i.test(sql)
  if (!aggregates) return null
  const newJoins = c.added.filter((l) => /\bjoin\b/i.test(stripComments(l)) && !/\bcross\s+join\b/i.test(l))
  if (newJoins.length < 1) return null
  return makeFinding({
    // A "may": the join's cardinality is unknown here (1 partial match in 254 on replay).
    severity: "suggestion",
    category: "fanout",
    title: `${c.model}: new join before an aggregate may fan out and inflate metrics`,
    body:
      "A join was added to a model that aggregates (SUM/COUNT … GROUP BY). If the joined relation has multiple rows " +
      "per group key, the aggregate double-counts and metrics inflate — a classic, syntactically-valid bug. " +
      "Pre-aggregate the child to the group grain before joining, or verify the join is one-to-one.",
    file: c.file.path,
    model: c.model,
    confidence: "high",
    evidence: {
      tool: "dbt-patterns",
      result: { rule: "fanout_join", line: newJoins[0], joins: newJoins.map((j) => j.trim()).slice(0, 2) },
    },
    ruleKey: "fanout:join-before-agg",
  })
}

// 8. NOT IN (subquery) — empties the result when the subquery yields a NULL.
const detectNotIn: Detector = (c) => {
  const hit = c.added.find((l) => /\bnot\s+in\s*\(\s*select\b/i.test(stripComments(l)))
  if (!hit) return null
  return makeFinding({
    severity: "warning",
    category: "sql_correctness",
    title: `${c.model}: NOT IN (subquery) returns zero rows if the subquery contains NULL`,
    body:
      "`NOT IN` against a subquery evaluates to UNKNOWN for every row once the subquery returns a single NULL, " +
      "silently emptying the result. Use `NOT EXISTS`, or filter `IS NOT NULL` inside the subquery.",
    file: c.file.path,
    model: c.model,
    confidence: "high",
    evidence: { tool: "dbt-patterns", result: { rule: "not_in_nullable", line: hit.trim() } },
    ruleKey: "sql_correctness:not-in",
  })
}

/** Head-side line numbers of the added lines; undefined when the diff has no hunk headers. */
function addedLineNumbers(diff: string | undefined): Set<number> | undefined {
  if (!diff || !/^@@ /m.test(diff)) return undefined
  const out = new Set<number>()
  let right = 0
  let inHunk = false
  for (const line of diff.split("\n")) {
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
    if (h) {
      right = Number(h[1])
      inHunk = true
      continue
    }
    if (!inHunk || line.startsWith("\\")) continue
    if (line.startsWith("+")) out.add(right++)
    else if (line.startsWith(" ") || line === "") right++
    else if (!line.startsWith("-")) inHunk = false
  }
  return out
}

/**
 * `row_number() over (…)` windows in the model, read from the whole file so a
 * window split across lines is seen whole. A window counts as part of the
 * change when one of the PR's added lines falls inside its line span (by text
 * only when the diff carries no hunk headers, and then only for added lines
 * that themselves hold window syntax).
 */
function dedupWindows(c: Ctx): Array<{ spec: string; text: string; line: string }> {
  // Comments blanked with newlines kept, so offsets map to head line numbers.
  const sql = c.newSql.replace(/\/\*[\s\S]*?\*\/|--[^\n]*|\{#[\s\S]*?#\}/g, (m) => m.replace(/[^\n]/g, " "))
  const lineAt = (offset: number) => sql.slice(0, offset).split("\n").length
  // An added line that is blank once comments are gone (a new `-- note` inside
  // an existing window) does not touch the window.
  const lines = sql.split("\n")
  const headLines = c.newSql.split("\n")
  const hunkLines = addedLineNumbers(c.file.diff)
  const addedLines = hunkLines && new Set([...hunkLines].filter((n) => (lines[n - 1] ?? "").trim() !== ""))
  // Text fallback (diff without hunk headers): only added lines that are part
  // of a window spec can touch one; a bare identifier elsewhere never does.
  const squash = (t: string) => t.replace(/\s+/g, " ").trim()
  const added = c.added
    .map((raw) => ({ raw, l: squash(stripComments(raw)) }))
    .filter(({ l }) => l.length >= 3 && /\b(row_number|over|partition\s+by|order\s+by)\b/i.test(l))
  const out: Array<{ spec: string; text: string; line: string }> = []
  for (const m of sql.matchAll(/row_number\s*\(\s*\)\s*over\s*\(/gi)) {
    const open = m.index! + m[0].length - 1
    let depth = 0
    let close = -1
    for (let i = open; i < sql.length; i++) {
      if (sql[i] === "(") depth++
      else if (sql[i] === ")" && --depth === 0) {
        close = i
        break
      }
    }
    if (close < 0) continue
    const text = sql.slice(m.index!, close + 1)
    let line: string | undefined
    if (addedLines) {
      // The added line that opens the window, else the first added line inside it.
      const first = lineAt(m.index!)
      const last = lineAt(close)
      const touched = [...addedLines].filter((n) => n >= first && n <= last).sort((a, b) => a - b)
      if (!touched.length) continue
      line = headLines[(touched.includes(first) ? first : touched[0]) - 1] ?? ""
    } else {
      const inside = added.filter(({ l }) => squash(text).includes(l) || l.includes(squash(text)))
      if (!inside.length) continue
      const end = sql.indexOf("\n", m.index!)
      const opener = sql.slice(sql.lastIndexOf("\n", m.index!) + 1, end < 0 ? undefined : end).trim()
      line = (added.find(({ l }) => l === squash(opener)) ?? inside[0]).raw
    }
    out.push({ spec: sql.slice(open + 1, close).replace(/\s+/g, " ").trim(), text: text.replace(/\s+/g, " "), line })
  }
  return out
}

// 9. Dedup via ROW_NUMBER()/QUALIFY whose ORDER BY has no unique tiebreaker.
const detectDedupTie: Detector = (c) => {
  // Only flag dedup with NO ORDER BY — that is unambiguously non-deterministic.
  // A present ORDER BY (even single-column) is the developer's deterministic
  // choice and the dbt-recommended pattern; warning "it might not be unique"
  // on every dedup is noise (false positives on the common, correct case).
  const hit = dedupWindows(c).find((w) => !/order\s+by/i.test(w.spec))
  if (!hit) return null
  return makeFinding({
    severity: "warning",
    category: "dedup",
    title: `${c.model}: ROW_NUMBER() dedup has no ORDER BY`,
    body:
      "Deduplicating with `row_number() over (partition by …)` and NO `ORDER BY` makes which row survives " +
      "non-deterministic — it flaps between rebuilds. Add an `ORDER BY` (ideally with a unique tiebreaker) to pick the row deterministically.",
    file: c.file.path,
    model: c.model,
    confidence: "high",
    evidence: { tool: "dbt-patterns", result: { rule: "dedup_no_tiebreaker", line: hit.line, window: hit.text } },
    ruleKey: "dedup:no-tiebreaker",
  })
}

// 9b. Dedup ordered ONLY by a load/ingestion timestamp. Rows loaded in one batch
// share that value, so which version survives is arbitrary (SCD2 versions ranked
// by `ingestion_timestamp` alone). A business column (`updated_at`) stays
// silent, and so do loader sync columns (`_fivetran_synced`, `_airbyte_*`):
// ordering by them is the standard staging idiom and ties are rare per key.
const LOAD_TS_RE =
  /^(_?(ingest(ion|ed)?|load(ed)?|etl|extract(ed)?|batch)(_at|_ts|_time|_timestamp|_date|_dt)|_?(ingestion|load|etl|batch)_timestamp|_loaded_at)$/i
const detectDedupLoadTimestamp: Detector = (c) => {
  for (const w of dedupWindows(c)) {
    const order = /order\s+by\s+(.+)$/i.exec(w.spec)?.[1]
    if (!order) continue
    const keys = order.split(",").map((k) => k.trim().replace(/\s+(asc|desc)\b.*$/i, "").replace(/\s+nulls\s+(first|last)$/i, ""))
    if (keys.length !== 1) continue
    const col = keys[0].split(".").pop()!.replace(/["`]/g, "")
    if (!LOAD_TS_RE.test(col)) continue
    return makeFinding({
      severity: "suggestion",
      category: "dedup",
      title: `${c.model}: dedup ordered only by load timestamp ${cs(col)}`,
      body:
        `\`row_number()\` is ordered only by ${cs(col)}. Rows loaded in the same batch share it, so which version survives is ` +
        "arbitrary and can change between runs. Order by the source's own change time first and add a unique tie-breaker.",
      file: c.file.path,
      model: c.model,
      confidence: "high",
      evidence: { tool: "dbt-patterns", result: { rule: "dedup_load_timestamp_only", line: w.line, window: w.text } },
      ruleKey: "dedup:load-timestamp-only",
    })
  }
  return null
}

const NOT_COLUMN = new Set([
  "year", "month", "day", "week", "quarter", "hour", "minute", "second", "epoch", "dow", "doy", "from", "as", "date", "timestamp",
  "timestamp_ntz", "timestamp_tz", "datetime", "time", "boolean", "bool", "int", "integer", "bigint", "smallint", "numeric", "decimal",
  "float", "double", "real", "varchar", "char", "string", "text", "current_date", "current_timestamp", "now", "null", "true", "false",
  "interval", "with", "zone", "at", "precision",
])
// A whole argument that is one bare name is a column unless it is a date part or the clock;
// type names (`date`, `timestamp`) only act as syntax in the type operand of `cast`.
const BARE_NOT_COLUMN = new Set([
  "year", "month", "day", "week", "quarter", "hour", "minute", "second", "epoch", "dow", "doy",
  "current_date", "current_timestamp", "now", "null", "true", "false",
])

/** `args` with everything inside nested parentheses blanked, so offsets still line up. */
const topLevel = (args: string) => {
  let depth = 0
  return [...args].map((ch) => (ch === "(" ? (depth++, " ") : ch === ")" ? (depth--, " ") : depth > 0 ? " " : ch)).join("")
}

/** True when a partition-defeating function in the line wraps a bare column (not a literal, var or clock).
 *  Exported for tests. */
export function wrapsColumn(line: string): boolean {
  const s = line.replace(/'(?:[^']|'')*'/g, "''").replace(/\{\{[\s\S]*?\}\}/g, " ")
  for (const m of s.matchAll(/\b(extract|date_trunc|date|year|month|cast|trunc)\s*\(/gi)) {
    let depth = 1
    let i = (m.index ?? 0) + m[0].length
    const start = i
    while (i < s.length && depth > 0) {
      if (s[i] === "(") depth++
      else if (s[i] === ")") depth--
      i++
    }
    let args = s.slice(start, i - 1)
    const fn = m[1].toLowerCase()
    const cut = fn === "cast" ? topLevel(args).search(/\sas\s/i) : fn === "extract" ? topLevel(args).search(/\sfrom\s/i) : -1
    if (cut >= 0) args = fn === "cast" ? args.slice(0, cut) : args.slice(cut + 5)
    const top = topLevel(args)
    let from = 0
    for (const at of [...[...top.matchAll(/,/g)].map((x) => x.index!), args.length]) {
      const bare = /^\s*([a-z_]\w*(?:\.[a-z_]\w*)*)\s*$/i.exec(args.slice(from, at))?.[1]
      if (bare && !BARE_NOT_COLUMN.has(bare.split(".").pop()!.toLowerCase())) return true
      from = at + 1
    }
    const idents = [...args.matchAll(/(?<![\w.'])([a-z_][\w]*(?:\.[a-z_][\w]*)*)(?!\s*\()/gi)].map((x) => x[1].toLowerCase())
    if (idents.some((x) => !NOT_COLUMN.has(x.split(".").pop()!))) return true
  }
  return false
}

// 11. Function/cast wrapped around a column in an added WHERE — defeats partition pruning.
const detectPartitionFunction: Detector = (c) => {
  const hit = c.added.find((l) => {
    const s = stripComments(l)
    return /^\s*(where|and)\b/i.test(s) && wrapsColumn(s)
  })
  if (!hit) return null
  return makeFinding({
    severity: "suggestion",
    category: "warehouse_cost",
    title: `${c.model}: function on a column in WHERE can defeat partition pruning`,
    body:
      "Wrapping a column in a function/cast inside a WHERE (e.g. `year(event_date) = 2024`) prevents the warehouse " +
      "from pruning partitions, forcing a full scan. Rewrite as a range predicate on the bare column " +
      "(`event_date >= '2024-01-01' and event_date < '2025-01-01'`).",
    file: c.file.path,
    model: c.model,
    confidence: "high",
    evidence: { tool: "dbt-patterns", result: { rule: "partition_function", line: hit.trim() } },
    ruleKey: "warehouse_cost:partition-function",
  })
}

// 12. COUNT(DISTINCT x) downgraded to COUNT(x) (or vice versa) — metric meaning change.
const COUNT_RE = /count\s*\(/i
const COUNT_DISTINCT_RE = /count\s*\(\s*distinct/i
const hasCount = (l: string) => COUNT_RE.test(stripComments(l))
const hasCountDistinct = (l: string) => COUNT_DISTINCT_RE.test(stripComments(l))
const hasPlainCount = (l: string) => hasCount(l) && !hasCountDistinct(l)
const detectCountDistinct: Detector = (c) => {
  const removedDistinct = c.removed.some(hasCountDistinct)
  const addedPlain = c.added.some(hasPlainCount)
  const addedDistinct = c.added.some(hasCountDistinct)
  const removedPlain = c.removed.some(hasPlainCount)
  if (!((removedDistinct && addedPlain) || (addedDistinct && removedPlain))) return null
  const line = c.added.find(removedDistinct && addedPlain ? hasPlainCount : hasCountDistinct)
  return makeFinding({
    severity: "warning",
    category: "sql_correctness",
    title: `${c.model}: COUNT distinctness changed — metric definition shifted`,
    body:
      "A `COUNT(DISTINCT …)` ↔ `COUNT(…)` change silently redefines the metric (e.g. 'orders' becomes 'line items'), " +
      "especially dangerous combined with a fan-out join. Confirm the intended grain.",
    file: c.file.path,
    model: c.model,
    confidence: "high",
    evidence: { tool: "dbt-patterns", result: { rule: "count_distinct_change", line } },
    ruleKey: "sql_correctness:count-distinct",
  })
}

// 13. PII column pulled into a marts/reporting model.
const PII_RE =
  /\b(email|ssn|social_security|phone_number|first_name|last_name|full_name|street_address|date_of_birth|dob|passport|credit_card)\b/i
const detectPiiIntoMart: Detector = (c) => {
  if (!c.inMartOrReporting) return null
  const hits = c.added.filter((l) => {
    const s = stripComments(l)
    return (
      PII_RE.test(s) &&
      /^\s*[\w.]*\b(email|ssn|social_security|phone_number|first_name|last_name|full_name|street_address|date_of_birth|dob|passport|credit_card)\b/i.test(
        s,
      )
    )
  })
  // One finding per PII column token on each added line (`ssn, passport` is two):
  // each carries its column, `AS` alias and line in `result` so the orchestrator
  // can suppress a base-exposed column without hiding a new one beside it. They
  // share a fingerprint, so dedupe keeps the most severe survivor.
  return hits.flatMap((hit) => selectItemColumns(hit, PII_RE)).map(({ column, alias, line }) => {
    // Highly-sensitive identifiers (SSN/financial/passport/DOB) into a broadly-read
    // marts layer are critical; softer PII (email/phone/name) is a warning.
    const sev: Severity = /^(ssn|social_security|credit_card|passport|date_of_birth|dob)$/i.test(column)
      ? "critical"
      : "warning"
    return makeFinding({
      severity: sev,
      category: "pii_exposure",
      title: `${c.model}: PII column added to a marts/reporting model`,
      body:
        "A PII-named column was added to a model in `marts/`/`reporting/`, widening PII exposure into a broadly-read " +
        "layer. Confirm the column is needed here, that masking/access policy applies, and that the downstream grant is appropriate.",
      file: c.file.path,
      model: c.model,
      confidence: "high",
      evidence: { tool: "dbt-patterns", result: { rule: "pii_into_mart", line, column, alias } },
      ruleKey: "pii_exposure:into-mart",
    })
  })
}

// ---------------------------------------------------------------------------
// Extended detector battery (high-frequency real-world dbt/SQL review catches).
// Each fires on a concrete added/removed pattern; conservative by design.
// ---------------------------------------------------------------------------

const addedHit = (c: Ctx, re: RegExp) => c.added.find((l) => re.test(stripComments(l)))
function pattern(
  c: Ctx,
  category: ReviewCategory,
  severity: Severity,
  rule: string,
  title: string,
  body: string,
  line?: string,
): Finding {
  return makeFinding({
    severity,
    category,
    title: `${c.model}: ${title}`,
    body,
    file: c.file.path,
    model: c.model,
    confidence: "high",
    evidence: { tool: "dbt-patterns", result: { rule, ...(line ? { line: line.trim() } : {}) } },
    ruleKey: `${category}:${rule}`,
  })
}

// 18. DML / DDL inside a model (models must be SELECT-only).
const detectDml: Detector = (c) => {
  const hit = addedHit(
    c,
    /^\s*(delete\s+from|update\s+\w|insert\s+into|truncate\s+table|drop\s+table|merge\s+into|create\s+(or\s+replace\s+)?table|alter\s+table|grant\s+)\b/i,
  )
  if (!hit) return null
  return pattern(
    c,
    "sql_correctness",
    "critical",
    "dml-in-model",
    "DML/DDL statement inside a model",
    "dbt models must be a single `SELECT` — dbt owns materialization. A `DELETE`/`UPDATE`/`INSERT`/`TRUNCATE`/`DROP`/`MERGE`/`GRANT` here will run on every build and can corrupt or destroy data. Move it to a hook or remove it.",
    hit,
  )
}

// 19. Stray LIMIT left in a model (accidental sampling → silent data loss).
const detectLimit: Detector = (c) => {
  const hit = addedHit(c, /^\s*limit\s+\d+\s*;?\s*$/i)
  if (!hit) return null
  return pattern(
    c,
    "sql_correctness",
    "warning",
    "limit-in-model",
    "LIMIT left in a model — silently drops rows",
    "A top-level `LIMIT` in a model caps output rows on every run — usually a debugging leftover that silently loses data downstream. Remove it.",
    hit,
  )
}

// 20. Non-deterministic random functions in a transform.
const detectRandom: Detector = (c) => {
  const hit = addedHit(c, /\b(rand|random|uuid_generate_v4|gen_random_uuid|newid|uuid_string)\s*\(/i)
  if (!hit) return null
  return pattern(
    c,
    "idempotency",
    "warning",
    "random-nondeterminism",
    "non-deterministic random() in transform",
    "A random/UUID function makes the model non-idempotent — the same input yields different output across runs and backfills, breaking reproducibility and data-diffs.",
    hit,
  )
}

// 21. `= NULL` / `!= NULL` instead of IS [NOT] NULL (always UNKNOWN).
const detectEqualsNull: Detector = (c) => {
  const hit = addedHit(c, /(!=|<>|=)\s*null\b/i)
  if (!hit) return null
  return pattern(
    c,
    "sql_correctness",
    "warning",
    "equals-null",
    "comparison to NULL with =/!= is always UNKNOWN",
    "`= NULL` / `!= NULL` never matches any row (the result is UNKNOWN). Use `IS NULL` / `IS NOT NULL`.",
    hit,
  )
}

// 23. full_refresh=true hardcoded in config → rebuilds full history every run.
const detectFullRefresh: Detector = (c) => {
  const hit = addedHit(c, /full_refresh\s*[=:]\s*true/i)
  if (!hit) return null
  return pattern(
    c,
    "materialization",
    "warning",
    "full-refresh-true",
    "full_refresh=true forces a full rebuild every run",
    "`full_refresh=true` in config makes every run rebuild the entire table, defeating incremental processing — a recurring cost spike. Drop it unless you truly intend that.",
    hit,
  )
}

// 25. max()-subquery on the incremental boundary defeats partition pruning.
const detectSubqueryPruning: Detector = (c) => {
  const hit = addedHit(c, /(>=|>)\s*\(\s*select\s+max\s*\(/i)
  if (!hit) return null
  return pattern(
    c,
    "warehouse_cost",
    "suggestion",
    "subquery-pruning",
    "max() subquery boundary can defeat partition pruning",
    "`col >= (select max(col) from {{ this }})` is the canonical incremental filter, but on BigQuery/Snowflake-external tables the optimizer can't prune partitions from a dynamic subquery — each run scans everything. Inject a literal boundary computed separately.",
    hit,
  )
}

// 26. ORDER BY in a model with no LIMIT → pure cost, no effect.
const detectOrderByNoLimit: Detector = (c) => {
  const hit = c.added.find((l) => /^\s*order\s+by\b/i.test(stripComments(l)) && !/over\s*\(/i.test(l))
  if (!hit) return null
  if (/\blimit\b/i.test(c.newSql) || /over\s*\(/i.test(c.newSql)) return null
  return pattern(
    c,
    "warehouse_cost",
    "suggestion",
    "order-by-no-limit",
    "top-level ORDER BY without LIMIT — sorts for nothing",
    "A model-level `ORDER BY` with no `LIMIT` pays a full sort on every run while downstream consumers can't rely on order anyway. Remove it (use window functions if order matters).",
    hit,
  )
}

// 27. Leading-wildcard LIKE defeats indexes / scan pruning.
const detectLeadingWildcard: Detector = (c) => {
  const hit = addedHit(c, /\b(i?like)\s+'%/i)
  if (!hit) return null
  return pattern(
    c,
    "warehouse_cost",
    "suggestion",
    "leading-wildcard",
    "leading-wildcard LIKE forces a full scan",
    "`LIKE '%…'` with a leading wildcard can't use clustering/search optimization and forces a full scan. Anchor the pattern or use a search index where available.",
    hit,
  )
}

// 28. Join on a constant (1=1 / true) → cartesian product.
const detectConstantJoin: Detector = (c) => {
  const hit = addedHit(c, /\bon\s+(1\s*=\s*1|true)\b/i)
  if (!hit) return null
  return pattern(
    c,
    "join_risk",
    "warning",
    "constant-join",
    "join ON a constant is a cartesian product",
    "`JOIN … ON 1=1` (or `ON true`) joins every left row to every right row. Use a real join key unless an intentional cross join is needed.",
    hit,
  )
}

// 31. Hardcoded recent date literal in a filter → won't roll forward (staleness).
const detectHardcodedDate: Detector = (c) => {
  const hit = c.added.find((l) => {
    const s = stripComments(l)
    return /^\s*(where|and)\b/i.test(s) && /'20\d\d-\d\d-\d\d'/.test(s)
  })
  if (!hit) return null
  return pattern(
    c,
    "freshness",
    "suggestion",
    "hardcoded-date",
    "hardcoded date literal in a filter won't roll forward",
    "A filter pins a hardcoded calendar date. It silently goes stale (or drops new data) over time. Use a relative expression or a var.",
    hit,
  )
}

// 32. CAST timestamp → date (or date_trunc) — timezone truncation / off-by-one.
const detectTimestampToDate: Detector = (c) => {
  const hit = addedHit(
    c,
    /(cast\s*\(\s*[\w.]*(_at|_ts|timestamp|_time)\b[^)]*\bas\s+date\b|date_trunc\s*\(\s*'[^']+'\s*,\s*[\w.]*(_at|_ts|timestamp))/i,
  )
  if (!hit) return null
  return pattern(
    c,
    "sql_correctness",
    "suggestion",
    "timestamp-to-date",
    "truncating a TIMESTAMP to date may shift the day (timezone)",
    "Casting/truncating a timestamp to a date applies the session timezone — on a TIMESTAMP_TZ this can return the previous day, bucketing daily metrics off-by-one. Convert to the intended timezone explicitly first.",
    hit,
  )
}

// 33. HAVING without GROUP BY (or used where WHERE belongs).
const detectHavingNoGroupBy: Detector = (c) => {
  const hit = addedHit(c, /^\s*having\b/i)
  if (!hit) return null
  if (/\bgroup\s+by\b/i.test(c.newSql)) return null
  return pattern(
    c,
    "sql_correctness",
    "suggestion",
    "having-no-group-by",
    "HAVING without GROUP BY — use WHERE",
    "`HAVING` without a `GROUP BY` filters the whole result as one group; a row-level predicate belongs in `WHERE` (and prunes earlier/cheaper).",
    hit,
  )
}

// 34. CASE expression with no ELSE → silent NULLs for unmatched rows.
const detectCaseNoElse: Detector = (c) => {
  const joined = stripComments(c.added.join("\n"))
  // NULL for unmatched rows is the point of a CASE inside an aggregate or a null-handling
  // call: the `max(case when k = 'x' then v end)` pivot, `count(case when … then 1 end)`,
  // `coalesce(case … end, fallback)`. Only a bare CASE leaks NULLs unintentionally.
  const bare = [...joined.matchAll(/\bcase\b[\s\S]*?\bend\b/gi)].find(
    (m) => !/\belse\b/i.test(m[0]) && !NULL_CONSUMING_CALL.test(joined.slice(0, m.index)),
  )
  if (!bare) return null
  const head = bare[0].split("\n")[0].trim()
  return pattern(
    c,
    "sql_correctness",
    "suggestion",
    "case-no-else",
    "CASE without ELSE returns NULL for unmatched rows",
    "A `CASE` expression with no `ELSE` silently yields NULL for any unmatched row, which can skew downstream metrics. Add an explicit `ELSE`.",
    c.added.find((l) => stripComments(l).includes(head)),
  )
}

// 36. Implicit comma cross join: `from a, b`.
const detectCommaJoin: Detector = (c) => {
  const hit = c.added.find((l) => fromClauseHasTopLevelComma(l))
  if (!hit) return null
  return pattern(
    c,
    "join_risk",
    "warning",
    "comma-join",
    "comma-style join is an implicit CROSS JOIN",
    "`FROM a, b` (comma join) produces a cartesian product unless a WHERE ties them — fragile and easy to fan out. Use explicit `JOIN … ON`.",
    hit,
  )
}

// 37. NATURAL JOIN (joins on every same-named column — silently breaks on schema change).
const detectNaturalJoin: Detector = (c) => {
  const hit = addedHit(c, /\bnatural\s+join\b/i)
  if (!hit) return null
  return pattern(
    c,
    "join_risk",
    "warning",
    "natural-join",
    "NATURAL JOIN is fragile (joins on all same-named columns)",
    "`NATURAL JOIN` matches on every column the two sides share by name, so adding a column upstream silently changes the join. Use an explicit `ON`/`USING`.",
    hit,
  )
}

// 38. Self-join: same ref()/source() appears 2+ times.
const detectSelfJoin: Detector = (c) => {
  const hit = addedHit(c, /\bjoin\b/i)
  if (!hit) return null
  // A self-join reads one relation twice in the same FROM … JOIN chain. The same ref in two
  // CTEs, or in two UNION branches, is two separate reads, not a self-join.
  const sql = stripComments(c.newSql).replace(/\{\{\s*(ref|source)\s*\(([^)]*)\)\s*\}\}/gi, (_, kind, args) =>
    `__${kind}_${String(args).replace(/\W+/g, "_")}__`.toLowerCase(),
  )
  if (!selectScopes(sql).some(scopeJoinsItself)) return null
  return pattern(
    c,
    "join_risk",
    "suggestion",
    "self-join",
    "self-join detected — verify it can't fan out",
    "The same relation is joined to itself. Self-joins are easy to get wrong (missing grain predicate → fan-out). Confirm the join keys keep it one-to-one.",
    hit,
  )
}

// 39. Window function without PARTITION BY (whole-table window — often unintended).
const detectWindowNoPartition: Detector = (c) => {
  // Read each OVER clause whole: `over (` on one line and `partition by` on the next is partitioned.
  const changed = c.added.map((l) => stripComments(l).trim()).filter((l) => /\bover\s*\(/i.test(l))
  const whole = stripComments(c.newSql ?? "")
  const sql = /\bover\s*\(/i.test(whole) ? whole : changed.join("\n")
  const unpartitioned = [...sql.matchAll(/\bover\s*\(/gi)].some((m) => {
    const open = m.index! + m[0].length - 1
    let depth = 0
    let end = sql.length
    for (let i = open; i < sql.length; i++) {
      if (sql[i] === "(") depth++
      else if (sql[i] === ")" && --depth === 0) {
        end = i
        break
      }
    }
    const lineStart = sql.lastIndexOf("\n", m.index!) + 1
    const head = sql.slice(lineStart, open + 1).trim()
    return changed.some((l) => l.includes(head)) && !/partition\s+by/i.test(sql.slice(open, end))
  })
  const hit = unpartitioned ? c.added.find((l) => stripComments(l).trim() === changed[0]) : undefined
  if (!hit) return null
  return pattern(
    c,
    "sql_correctness",
    "suggestion",
    "window-no-partition",
    "window function has no PARTITION BY",
    "A window `OVER (…)` without `PARTITION BY` runs across the entire table — frequently a missing partition key that produces wrong per-group results and a full sort. Confirm whole-table is intended.",
    hit,
  )
}

// 40. BETWEEN on a timestamp/date — inclusive upper bound off-by-one.
const detectBetweenTimestamp: Detector = (c) => {
  // On a DATE column BETWEEN is the right inclusive range; the off-by-one needs a time part.
  const hit = c.added.find((l) => /\b[\w.]*(_at|_ts|timestamp|datetime|_time)\s+between\b/i.test(stripComments(l)))
  if (!hit) return null
  return pattern(
    c,
    "sql_correctness",
    "suggestion",
    "between-timestamp",
    "BETWEEN on a timestamp is inclusive — off-by-one risk",
    "`BETWEEN a AND b` includes the upper bound; on a timestamp this pulls in `b 00:00:00` and double-counts day boundaries. Use a half-open range (`>= a AND < b`).",
    hit,
  )
}

// 41. Exact equality against a float literal.
const detectFloatEquality: Detector = (c) => {
  const hit = c.added.find(
    (l) => /^\s*(where|and|,|select|case|when)\b/i.test(stripComments(l)) && /[<>]?=\s*-?\d+\.\d+/.test(l),
  )
  if (!hit) return null
  return pattern(
    c,
    "sql_correctness",
    "suggestion",
    "float-equality",
    "exact equality against a float literal",
    "Comparing a floating-point value with `=` is unreliable (representation error). Use a tolerance/range or a fixed-precision type.",
    hit,
  )
}

// 42. Division without a zero-guard (potential divide-by-zero).
const detectDivisionNoGuard: Detector = (c) => {
  const hit = c.added.find((l) => {
    const s = stripLiterals(stripComments(l))
    return /\/\s*[a-z_][\w.]*/i.test(s) && !/nullif|safe_divide|\/\s*\d/i.test(s)
  })
  if (!hit) return null
  return pattern(
    c,
    "sql_correctness",
    "suggestion",
    "division-no-guard",
    "division without a zero-guard",
    "Dividing by a column can throw (or yield NULL/Inf) when the denominator is 0. Wrap it: `x / nullif(y, 0)` or `safe_divide(x, y)`.",
    hit,
  )
}

// 43. AND/OR mixed in one predicate without parentheses (precedence bug).
const detectBooleanPrecedence: Detector = (c) => {
  const hit = c.added.find((l) => {
    const s = stripComments(l)
    return /^\s*(where|and|or)\b/i.test(s) && /\bor\b/i.test(s) && /\band\b/i.test(s) && !/\(/.test(s)
  })
  if (!hit) return null
  return pattern(
    c,
    "sql_correctness",
    "suggestion",
    "boolean-precedence",
    "AND/OR mixed without parentheses",
    "Mixing `AND` and `OR` in one predicate without parentheses relies on precedence (`AND` binds tighter) and is a classic logic bug. Parenthesize the intended grouping.",
    hit,
  )
}

// 44. OFFSET without ORDER BY (non-deterministic pagination).
const detectOffsetNoOrder: Detector = (c) => {
  const hit = addedHit(c, /\boffset\s+\d+/i)
  if (!hit || /\border\s+by\b/i.test(c.newSql)) return null
  return pattern(
    c,
    "sql_correctness",
    "suggestion",
    "offset-no-order",
    "OFFSET without ORDER BY is non-deterministic",
    "`OFFSET` without a stable `ORDER BY` returns arbitrary, run-varying rows. Add a deterministic ORDER BY.",
    hit,
  )
}

// 45. Multiple COUNT(DISTINCT …) in one query (expensive on big tables).
const detectMultiCountDistinct: Detector = (c) => {
  const count = (stripComments(c.added.join("\n")).match(/count\s*\(\s*distinct/gi) || []).length
  if (count < 2) return null
  const hit = addedHit(c, /count\s*\(\s*distinct/i)
  return pattern(
    c,
    "warehouse_cost",
    "suggestion",
    "multi-count-distinct",
    `${count} COUNT(DISTINCT …) in one query is expensive`,
    "Multiple `COUNT(DISTINCT …)` each need their own sort/hash; on large tables this is a major cost. Consider APPROX_COUNT_DISTINCT or pre-aggregation where exactness isn't required.",
    hit,
  )
}

/** A redundant join predicate as written (whitespace collapsed) and the head lines it spans. */
export interface RedundantPredicate {
  text: string
  firstLine: number
  lastLine: number
}

const JOIN_TYPE_GAP = /^\s*(?:(?:natural|inner|left|right|full|cross)\s+)?(?:outer\s+)?$/i
const JOIN_CLAUSE_END = /^(?:join|where|group\s+by|order\s+by|qualify|having|union|limit|window|left|right|inner|full|cross|natural|lateral|select|from)\b|^;/i

/**
 * Normalised equality/comparison predicate: whitespace dropped and lowercased outside quoted
 * literals (literal contents stay exact, so `'X'` and `'x'` differ), `a=b` with sides sorted.
 */
function predKey(p: string): string {
  const t = p
    .split(/('(?:[^']|'')*')/)
    .map((part, i) => (i % 2 ? part : part.replace(/\s+/g, "").toLowerCase()))
    .join("")
  const eq = /^([^=<>!]+)=([^=<>!]+)$/.exec(t)
  return eq ? [eq[1], eq[2]].sort().join("=") : t
}

/**
 * Predicates in a JOIN's ON clause that an earlier INNER join of the same join chain already states
 * and that don't reference the newly joined relation: the inner join already dropped every row they
 * would reject, so they filter nothing. (After a LEFT join the same predicate is not redundant: the
 * left join keeps the rows it rejects.) Literals are compared as written. Returns each such
 * predicate as written (whitespace collapsed).
 */
export function redundantJoinPredicates(sql: string): RedundantPredicate[] {
  // Literal text stays (`= 'a'` and `= 'b'` differ); `and`/parens inside a literal are rare enough here.
  // Every replacement keeps the line breaks it removes, so offsets map to the file's lines.
  const keepLines = (rep: string) => (m: string) => rep + m.replace(/[^\n]/g, "")
  const s = sql
    .replace(/\/\*[\s\S]*?\*\//g, keepLines(" "))
    .replace(/--[^\n]*/g, " ")
    .replace(/\{#[\s\S]*?#\}/g, keepLines(" "))
    .replace(/\{\{[\s\S]*?\}\}/g, keepLines("__jinja__"))
    .replace(/\{%[\s\S]*?%\}/g, keepLines(" "))
  const lineAt = (offset: number) => s.slice(0, offset).split("\n").length
  const joins: {
    alias?: string
    preds: { raw: string; key: string; first: number; last: number }[]
    start: number
    end: number
    inner: boolean
    /** RIGHT/FULL join: re-introduces rows an earlier inner join dropped. */
    outer: boolean
  }[] = []
  for (const m of s.matchAll(/\bjoin\b/gi)) {
    const before = s.slice(Math.max(0, m.index! - 20), m.index)
    const inner = !/\b(left|right|full|cross|natural|outer)\s+(?:outer\s+)?$/i.test(before)
    const outer = /\b(right|full)\s+(?:outer\s+)?$/i.test(before)
    let i = m.index! + 4
    const rest = s.slice(i)
    let rel = /^\s*(\S+)/.exec(rest)
    if (rest.trimStart().startsWith("(")) {
      const open = i + rest.indexOf("(")
      let depth = 0
      for (i = open; i < s.length; i++) {
        if (s[i] === "(") depth++
        else if (s[i] === ")" && --depth === 0) break
      }
      i++
      rel = null
    } else if (rel) i += rel[0].length
    const tail = /^\s+(?:as\s+)?(\w+)\s+on\b/i.exec(s.slice(i)) ?? /^\s+on\b/i.exec(s.slice(i))
    if (!tail) {
      // A join with no ON (`cross join params as p`): step over its alias so the chain continues.
      const bare = /^\s+(?:as\s+)?(?!(?:natural|inner|left|right|full|cross|outer|join|lateral|on|using|where|group|order|qualify|having|union|limit|window|select|from)\b)\w+\b/i.exec(s.slice(i))
      joins.push({ preds: [], start: m.index!, end: i + (bare?.[0].length ?? 0), inner, outer })
      continue
    }
    const fallback = rel?.[1].split(".").pop()?.toLowerCase()
    const alias = tail[1] && tail[1].toLowerCase() !== "on" ? tail[1].toLowerCase() : fallback
    // An unaliased table function (`join unnest(a.arr) on ...`) has no name to qualify columns with,
    // so which predicates reference it is unknown: abstain for this join.
    if (!alias || !/^\w+$/.test(alias)) {
      joins.push({ preds: [], start: m.index!, end: i, inner, outer })
      continue
    }
    let j = i + tail[0].length
    const onStart = j
    let depth = 0
    for (; j < s.length; j++) {
      const ch = s[j]
      if (ch === "(") depth++
      else if (ch === ")") {
        if (depth === 0) break
        depth--
      } else if (depth === 0 && /\W/.test(s[j - 1]) && JOIN_CLAUSE_END.test(s.slice(j, j + 12))) break
    }
    const clause = s.slice(onStart, j)
    const preds = /\bor\b/i.test(clause)
      ? []
      : topLevelAnd(clause)
          .map(({ text: raw, start }) => ({
            raw: raw.replace(/\s+/g, " ").trim(),
            key: predKey(raw),
            first: lineAt(onStart + start),
            last: lineAt(onStart + start + raw.length),
          }))
          .filter((p) => p.key)
    joins.push({ alias, preds, start: m.index!, end: j, inner, outer })
  }
  const out: RedundantPredicate[] = []
  let seen: Set<string> = new Set()
  for (let k = 0; k < joins.length; k++) {
    const prev = joins[k - 1]
    // A join nested inside a parenthesised relation starts before `prev.end`: not a chain link.
    const chained = prev && prev.end <= joins[k].start && JOIN_TYPE_GAP.test(s.slice(prev.end, joins[k].start))
    if (!chained || joins[k].outer) seen = new Set()
    const { alias, preds } = joins[k]
    const ownRef = alias ? new RegExp(`\\b${alias}\\.`, "i") : undefined
    for (const p of preds)
      if (chained && seen.has(p.key) && /=/.test(p.key) && !ownRef?.test(p.raw)) out.push({ text: p.raw, firstLine: p.first, lastLine: p.last })
    if (joins[k].inner) for (const p of preds) seen.add(p.key)
  }
  return out
}

/** Split a predicate list on top-level AND: each part trimmed, with its offset in `clause`. */
function topLevelAnd(clause: string): { text: string; start: number }[] {
  const parts: { text: string; start: number }[] = []
  let depth = 0
  let last = 0
  const push = (end: number) => {
    const raw = clause.slice(last, end)
    const text = raw.trim()
    if (text) parts.push({ text, start: last + raw.indexOf(text) })
  }
  for (const m of clause.matchAll(/[()]|\band\b/gi)) {
    if (m[0] === "(") depth++
    else if (m[0] === ")") depth--
    else if (depth === 0) {
      push(m.index!)
      last = m.index! + m[0].length
    }
  }
  push(clause.length)
  return parts
}

// 46. A join predicate an earlier INNER join of the same chain already states. Anchored on the
// redundant predicate's own line, which this change must add (an older redundant predicate is not
// blamed on an unrelated added line).
const detectRedundantJoinPredicate: Detector = (c) => {
  if (!c.added.some((l) => /=/.test(l))) return null
  const numbered = addedLineNumbers(c.file.diff)
  const added = [...walkDiffLines(c.file.diff)].filter((r) => r.kind === "+")
  const sqlLines = c.newSql.split("\n")
  for (const pred of redundantJoinPredicates(c.newSql)) {
    // Without hunk headers, an added line with the same text as one of the predicate's own lines.
    const own = new Set(sqlLines.slice(pred.firstLine - 1, pred.lastLine).map((l) => l.trim()))
    const hit = numbered
      ? added.find((r) => r.line >= pred.firstLine && r.line <= pred.lastLine)
      : c.added.filter((l) => own.has(l.trim())).map((text) => ({ text, line: undefined }))[0]
    if (!hit) continue
    const f = pattern(
      c,
      "sql_quality",
      "suggestion",
      "redundant-join-predicate",
      "join repeats a predicate an earlier join already applies",
      `This predicate doesn't involve the relation this join adds and is already in an earlier join's ON clause, so it filters nothing. Remove it, or compare the joined relation's own column if that was the intent.`,
      hit.text,
    )
    return hit.line === undefined ? f : { ...f, startLine: hit.line, endLine: hit.line }
  }
  return null
}

const MODEL_DETECTORS: Detector[] = [
  detectClock,
  detectCrossJoin,
  detectFanout,
  detectNotIn,
  detectDedupTie,
  detectDedupLoadTimestamp,
  detectPartitionFunction,
  detectCountDistinct,
  detectPiiIntoMart,
  // extended battery
  detectDml,
  detectLimit,
  detectRandom,
  detectEqualsNull,
  detectFullRefresh,
  detectSubqueryPruning,
  detectOrderByNoLimit,
  detectLeadingWildcard,
  detectConstantJoin,
  detectHardcodedDate,
  detectTimestampToDate,
  detectHavingNoGroupBy,
  detectCaseNoElse,
  detectCommaJoin,
  detectNaturalJoin,
  detectSelfJoin,
  detectWindowNoPartition,
  detectBetweenTimestamp,
  detectFloatEquality,
  detectDivisionNoGuard,
  detectBooleanPrecedence,
  detectOffsetNoOrder,
  detectMultiCountDistinct,
  detectRedundantJoinPredicate,
]

/**
 * A changed macro: the catalog rules marked `macros`, and `var('x')` read with no
 * default when `x` isn't set in dbt_project.yml (in a package, every project that
 * doesn't set it fails to compile).
 */
export const ADAPTERS = ["bigquery", "snowflake", "databricks", "spark", "redshift", "postgres", "trino", "athena", "duckdb", "exasol", "synapse", "sqlserver", "fabric", "oracle", "clickhouse", "presto"]

/** The adapter a macro file is specific to, from its directory or its macros' `<adapter>__` prefix. */
function macroAdapter(p: string, sql: string): string | undefined {
  const seg = p.toLowerCase().split("/").find((s) => ADAPTERS.includes(s))
  if (seg) return seg
  const names = [...sql.matchAll(/\{%-?\s*macro\s+(\w+?)__\w+/g)].map((m) => m[1].toLowerCase())
  return names.length && names.every((n) => n === names[0]) && ADAPTERS.includes(names[0]) ? names[0] : undefined
}

export function detectMacroPatterns(
  file: ChangedFile,
  newSql: string,
  rubric: Rubric,
  projectVars: Set<string>,
  catalogCtx?: CatalogContext,
): Finding[] {
  if (fileKind(file) !== "macro" || file.status === "deleted") return []
  const { added, removed } = splitDiff(file.diff)
  // An adapter's own variant (`macros/…/bigquery/x.sql`, `{% macro bigquery__x %}`) runs only on that
  // adapter, so portability advice applies only where that adapter lacks the construct.
  const adapter = macroAdapter(file.path, newSql)
  const out = evaluateCatalog(file, newSql, added, removed, rubric, catalogCtx).filter((f) => {
    if (!adapter || f.evidence?.tool !== "rule-catalog" || (f.evidence.result as { portability?: boolean })?.portability !== true) return true
    const worksOn = (f.evidence.result as { worksOn?: string[] }).worksOn
    return !!worksOn && !worksOn.includes(adapter)
  })
  const model = modelNameFromPath(file.path)
  const seen = new Set<string>()
  for (const line of added) {
    for (const m of stripComments(line).matchAll(/\bvar\(\s*['"]([\w.]+)['"]\s*\)/g)) {
      const name = m[1]
      const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      if (seen.has(name) || projectVars.has(name) || new RegExp(`var\\(\\s*['"]${esc}['"]\\s*,`).test(newSql)) continue
      seen.add(name)
      out.push(
        makeFinding({
          severity: "suggestion",
          category: "materialization",
          title: `${model}: var('${name}') read with no default in a macro`,
          body: `\`var('${name}')\` has no default and isn't set in dbt_project.yml, so any project that calls this macro without setting it fails to compile. Pass a default: \`var('${name}', <default>)\`.`,
          file: file.path,
          model,
          confidence: "high",
          evidence: { tool: "dbt-patterns", result: { rule: "macro-var-no-default", var: name, line } },
          ruleKey: `materialization:macro-var-no-default`,
        }),
      )
    }
  }
  return out.filter((f) => !exclusionReason(f, rubric))
}

/** Run the dbt anti-pattern detectors over a changed MODEL file. */
export function detectModelPatterns(
  file: ChangedFile,
  newSql: string | undefined,
  rubric: Rubric,
  catalogCtx?: CatalogContext,
): Finding[] {
  const kind = fileKind(file)
  if (!isModelSql(kind) || file.status === "deleted" || !newSql) return []
  const { added, removed } = splitDiff(file.diff)
  const ctx: Ctx = {
    file,
    kind,
    newSql,
    added,
    removed,
    model: modelNameFromPath(file.path),
    inMartOrReporting: /(^|\/)(marts|reporting)\//.test(file.path),
  }
  const out: Finding[] = []
  for (const d of MODEL_DETECTORS) {
    for (const f of [d(ctx) ?? []].flat())
      out.push({ ...f, severity: clampSeverity(f.category, f.severity, f.confidence) })
  }
  // Declarative rule catalog (data-driven checks) complements the programmatic detectors.
  out.push(...evaluateCatalog(file, newSql, added, removed, rubric, catalogCtx))
  return out.filter((f) => !exclusionReason(f, rubric))
}

/**
 * Detect removal of `unique` / `not_null` / `relationships` tests in a schema.yml
 * diff — the guardrail that catches fan-out/dupes is the thing being deleted.
 */
/**
 * Structural extraction of `(model, column?, test)` tuples from a parsed
 * schema.yml document. Handles:
 *  - Column-level tests under `models[*].columns[*].tests` / `.data_tests`
 *  - Model-level tests directly under `models[*].tests` / `.data_tests`
 *    (surrogate-key `unique`, etc. — no column)
 *  - Sources (`sources[*].tables[*].(columns[*].)tests`) since dbt supports
 *    the same test grammar there
 *  - Snapshots (`snapshots[*].(columns[*].)tests`)
 *  - Both bare (`- unique`) and block-form (`- relationships: {...}`)
 *  - Both `tests` and `data_tests` (dbt 1.8+ alias)
 *
 * Returns a Set of canonical `${modelOrSource}\x00${column}\x00${test}` keys
 * (column is empty string for model-level tests). Yields nothing when the
 * document isn't shaped like a schema.yml.
 */
/** `declared`, when given, collects every column each entity declares in the
 *  yml (tested or not), keyed like the occurrence entity. */
function extractTestOccurrences(doc: unknown, declared?: Map<string, Set<string>>): Set<string> {
  const out = new Set<string>()
  if (!doc || typeof doc !== "object") return out
  const d = doc as Record<string, unknown>

  const emitTests = (entity: string, column: string, tests: unknown): void => {
    if (!Array.isArray(tests)) return
    for (const t of tests) {
      const name =
        typeof t === "string"
          ? t
          : t && typeof t === "object"
            ? Object.keys(t as Record<string, unknown>)[0]
            : undefined
      if (!name) continue
      const n = name.toLowerCase()
      // Restrict to the guardrail tests the detector cares about; a bespoke
      // custom test being removed is not a signal at this level.
      if (n === "unique" || n === "not_null" || n === "relationships") {
        // PR #1027 consensus MINOR #4 — a column can carry MULTIPLE
        // `relationships` tests pointing at different parents (e.g. one to
        // dim_customers, one to legacy.dim_customers during a migration).
        // Keying on `(entity, column, test)` alone collapses them into a
        // single set entry, so dropping one silently doesn't surface.
        // `unique` / `not_null` are single-instance semantically (a repeat is
        // a no-op), so this discriminator only affects `relationships`.
        // Block-form: `- relationships: {to: ..., field: ...}` → append the
        // (to, field) tuple to the key. Bare string form: no discriminator
        // (the block-form is the shape dbt requires for `relationships`
        // anyway; a bare `- relationships` isn't a legal declaration).
        let discriminator = ""
        if (n === "relationships" && t && typeof t === "object") {
          const args = (t as Record<string, unknown>)[name]
          // dbt 1.10.5+ nests test args under `arguments:`; earlier versions
          // put them at the top level of the test's value map.
          const argsObj =
            args && typeof args === "object" ? (args as Record<string, unknown>) : undefined
          const nested =
            argsObj?.arguments && typeof argsObj.arguments === "object"
              ? (argsObj.arguments as Record<string, unknown>)
              : undefined
          const to = String((nested ?? argsObj)?.to ?? "")
          const field = String((nested ?? argsObj)?.field ?? "")
          if (to || field) discriminator = `\x01${to}\x02${field}`
        }
        out.add(`${entity}\x00${column}\x00${n}${discriminator}`)
      }
    }
  }

  const walkEntityWithColumns = (entityName: string | undefined, node: unknown): void => {
    if (!entityName || !node || typeof node !== "object") return
    const n = node as Record<string, unknown>
    // Model/source/snapshot-level tests: `tests:` or `data_tests:` right under the entity.
    emitTests(entityName, "", n.tests)
    emitTests(entityName, "", n.data_tests)
    if (Array.isArray(n.columns)) {
      for (const col of n.columns) {
        if (!col || typeof col !== "object") continue
        const c = col as Record<string, unknown>
        const cname = typeof c.name === "string" ? c.name : undefined
        if (!cname) continue
        if (declared) {
          if (!declared.has(entityName)) declared.set(entityName, new Set())
          declared.get(entityName)!.add(cname)
        }
        emitTests(entityName, cname, c.tests)
        emitTests(entityName, cname, c.data_tests)
      }
    }
  }

  // `models:` — array of `{ name, columns?, tests? }`
  if (Array.isArray(d.models)) {
    for (const m of d.models) {
      if (!m || typeof m !== "object") continue
      const mm = m as Record<string, unknown>
      const mname = typeof mm.name === "string" ? mm.name : undefined
      walkEntityWithColumns(mname, mm)
    }
  }
  // `snapshots:` — same shape as models
  if (Array.isArray(d.snapshots)) {
    for (const s of d.snapshots) {
      if (!s || typeof s !== "object") continue
      const ss = s as Record<string, unknown>
      const sname = typeof ss.name === "string" ? ss.name : undefined
      walkEntityWithColumns(sname, ss)
    }
  }
  // `sources:` — `[{ name, tables: [{ name, columns?, tests? }] }]`
  if (Array.isArray(d.sources)) {
    for (const src of d.sources) {
      if (!src || typeof src !== "object") continue
      const srcObj = src as Record<string, unknown>
      const srcName = typeof srcObj.name === "string" ? srcObj.name : undefined
      if (!Array.isArray(srcObj.tables)) continue
      for (const t of srcObj.tables) {
        if (!t || typeof t !== "object") continue
        const tt = t as Record<string, unknown>
        const tname = typeof tt.name === "string" ? tt.name : undefined
        const qualified = srcName && tname ? `${srcName}.${tname}` : tname || undefined
        walkEntityWithColumns(qualified, tt)
      }
    }
  }
  // `seeds:` — leaf entity, same test grammar
  if (Array.isArray(d.seeds)) {
    for (const s of d.seeds) {
      if (!s || typeof s !== "object") continue
      const ss = s as Record<string, unknown>
      const sname = typeof ss.name === "string" ? ss.name : undefined
      walkEntityWithColumns(sname, ss)
    }
  }
  return out
}

/**
 * R20 S1 — grain-key `not_null` completeness.
 *
 * A `dbt_utils.unique_combination_of_columns` test names N columns as the
 * declared grain. If any grain column lacks `not_null` coverage, a NULL
 * grain-key silently passes the uniqueness test — the guardrail is toothless.
 * `DBT_GUIDELINES.md` in the corpus repo states this as a hard rule.
 *
 * Coverage sources (either counts):
 *  - `constraints: [{type: not_null}]` on the column — enforced by the
 *    database when the model has `contract: {enforced: true}` on Trino /
 *    Databricks-with-contracts / Postgres / Snowflake.
 *  - `data_tests: [not_null]` / `tests: [not_null]` on the column —
 *    enforced by dbt test runner regardless of contract.
 *
 * Returns one gap per uncovered column per grain declaration.
 */
export interface GrainKeyGap {
  /** Model / entity name. */
  model: string
  /** Column name in the uncovered `combination_of_columns`. */
  column: string
  /** True when `config.contract.enforced == true` — coverage should be a
   *  `constraints:` entry rather than a `data_tests:` entry, since the
   *  constraint enforces at write-time and the test enforces at CI-time. */
  contractEnforced: boolean
}

/**
 * Iterate every dbt entity in a schema.yml that can carry
 * `unique_combination_of_columns` + `columns:` + `constraints:` — the shape
 * checked for grain-key not_null coverage. Models are the primary case;
 * snapshots also declare grain (SCD-2 unique_key semantics) and are a real
 * miss vector when omitted. Sources declare table-level `columns:` + tests
 * on their `tables[]` entries, so we descend one level. Seeds are covered
 * for symmetry with `extractTestOccurrences` — grain-key tests on a seed
 * are rare but legal.
 */
function iterateGrainEntities(d: Record<string, unknown>): Array<{ name: string; body: Record<string, unknown> }> {
  const out: Array<{ name: string; body: Record<string, unknown> }> = []
  for (const key of ["models", "snapshots", "seeds"] as const) {
    const arr = d[key]
    if (!Array.isArray(arr)) continue
    for (const e of arr) {
      if (!e || typeof e !== "object") continue
      const body = e as Record<string, unknown>
      const name = typeof body.name === "string" ? body.name : undefined
      if (name) out.push({ name, body })
    }
  }
  // sources nest per-table entities under `.tables[]`; each table has its own
  // `name` + `columns` + `tests`/`data_tests`, matching the model shape.
  // Qualify with the enclosing source name (`<source>.<table>`) so two
  // sources with a table of the same name don't conflate in change-scoping
  // OR finding fingerprint.
  const sources = d.sources
  if (Array.isArray(sources)) {
    for (const s of sources) {
      if (!s || typeof s !== "object") continue
      const src = s as Record<string, unknown>
      const srcName = typeof src.name === "string" ? src.name : undefined
      if (!srcName) continue
      const tables = src.tables
      if (!Array.isArray(tables)) continue
      for (const t of tables) {
        if (!t || typeof t !== "object") continue
        const body = t as Record<string, unknown>
        const tblName = typeof body.name === "string" ? body.name : undefined
        if (tblName) out.push({ name: `${srcName}.${tblName}`, body })
      }
    }
  }
  return out
}

/**
 * Extract the `combination_of_columns` set for each entity in a doc. Used to
 * scope grain-gap findings to entities whose grain declaration actually
 * changed between the base and head of the PR — otherwise a housekeeping
 * edit (adding a description, bumping a meta tag) surfaces every
 * pre-existing gap in the file and trains reviewers to suppress the rule.
 */
function extractGrainDeclarations(doc: unknown): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>()
  if (!doc || typeof doc !== "object") return out
  const d = doc as Record<string, unknown>
  for (const { name, body: mm } of iterateGrainEntities(d)) {
    const cols = new Set<string>()
    for (const testsKey of ["tests", "data_tests"] as const) {
      const tests = mm[testsKey]
      if (!Array.isArray(tests)) continue
      for (const t of tests) {
        if (!t || typeof t !== "object") continue
        for (const [k, args] of Object.entries(t as Record<string, unknown>)) {
          const bare = k.toLowerCase().replace(/^dbt_utils\./, "")
          if (bare !== "unique_combination_of_columns") continue
          if (!args || typeof args !== "object") continue
          const argsObj = args as Record<string, unknown>
          const nested =
            argsObj.arguments && typeof argsObj.arguments === "object"
              ? (argsObj.arguments as Record<string, unknown>)
              : undefined
          const combo =
            (nested?.combination_of_columns as unknown) ?? (argsObj.combination_of_columns as unknown)
          if (!Array.isArray(combo)) continue
          for (const c of combo) if (typeof c === "string") cols.add(c.toLowerCase())
        }
      }
    }
    if (cols.size) out.set(name, cols)
  }
  return out
}

/**
 * Entities whose grain declaration differs from old → new (added, removed,
 * or column set changed). Emit gap findings only for these entities so a
 * PR that doesn't touch grain declarations doesn't surface every
 * pre-existing gap.
 */
function grainDeclChangedEntities(oldDoc: unknown, newDoc: unknown): Set<string> {
  const oldMap = extractGrainDeclarations(oldDoc)
  const newMap = extractGrainDeclarations(newDoc)
  const changed = new Set<string>()
  for (const [name, cols] of newMap) {
    const prior = oldMap.get(name)
    if (!prior || prior.size !== cols.size || [...cols].some((c) => !prior.has(c))) changed.add(name)
  }
  return changed
}

/**
 * Grain-key not_null completeness gaps for every entity (model, snapshot,
 * source table, seed) in a schema.yml document. Callers filter by
 * `grainDeclChangedEntities` before emitting findings, so this returns the
 * full population and change-scoping happens above.
 */
function extractGrainKeyGaps(doc: unknown): GrainKeyGap[] {
  const gaps: GrainKeyGap[] = []
  if (!doc || typeof doc !== "object") return gaps
  const d = doc as Record<string, unknown>
  const entities = iterateGrainEntities(d)
  if (!entities.length) return gaps

  // Normalise column names for coverage comparison. dbt YAML often uses
  // adapter-cased column names (Snowflake folds unquoted identifiers to
  // uppercase; other adapters differ). Lowercase both sides so `ORDER_ID`
  // in `combination_of_columns` matches `order_id` in `columns:`. Hoisted
  // to function scope per consensus NIT #7 (was redeclared per-model).
  const norm = (s: string): string => s.toLowerCase()

  // Pull the string test-name from a YAML test entry. Consensus fixes:
  //  - MINOR #6: dbt's documented alternative object form is
  //    `{name: <alias>, test_name: not_null, ...}`. `Object.keys(t)[0]`
  //    would return `name`, missing the underlying test type. Prefer
  //    `test_name` when present.
  //  - MINOR #4: dbt 1.8+ allows namespaced names like `dbt.not_null`;
  //    strip a leading `dbt.` prefix so `dbt.not_null` matches `not_null`.
  // Bare form: `- not_null`. Block form: `- not_null: {config: ...}`.
  const testName = (t: unknown): string | undefined => {
    if (typeof t === "string") return t.toLowerCase().replace(/^dbt\./, "")
    if (t && typeof t === "object") {
      const obj = t as Record<string, unknown>
      // Alternative form: `{name: <alias>, test_name: <macro>, ...}`.
      // If both `name` and `test_name` are present, `test_name` wins.
      if (typeof obj.test_name === "string") return obj.test_name.toLowerCase().replace(/^dbt\./, "")
      const k = Object.keys(obj)[0]
      return k ? k.toLowerCase().replace(/^dbt\./, "") : undefined
    }
    return undefined
  }

  for (const { name: mname, body: mm } of entities) {

    // Contract enforcement: either at model-level `config.contract.enforced`
    // OR at top-level `contract:` (dbt supports both shapes). Consensus
    // MINOR #3 — earlier ternary short-circuited on `cfg.contract` being
    // an object (e.g. `config: {contract: {alias: ...}}` with no
    // `enforced` key), masking a top-level `contract: {enforced: true}`.
    // Evaluate `enforced === true` at both locations independently and OR
    // them so either declaration counts.
    const cfg = mm.config && typeof mm.config === "object" ? (mm.config as Record<string, unknown>) : {}
    const cfgContract =
      cfg.contract && typeof cfg.contract === "object" ? (cfg.contract as Record<string, unknown>) : undefined
    const topContract =
      mm.contract && typeof mm.contract === "object" ? (mm.contract as Record<string, unknown>) : undefined
    const contractEnforced = cfgContract?.enforced === true || topContract?.enforced === true

    // Coverage per column, split by mechanism:
    //  - constraint coverage counts ONLY when `contract.enforced == true`.
    //    On non-contracted models, `constraints: [{type: not_null}]` is
    //    documentation-only and not enforced by the database. Requiring
    //    contract-enforced means we don't miss a real gap on views.
    //  - test coverage (`tests:` / `data_tests: [not_null]`) always counts,
    //    since dbt's test runner enforces it independent of contract state.
    //
    // Consensus MAJOR #1 — also count MODEL-LEVEL constraints:
    //  - `constraints: [{type: primary_key, columns: [a, b]}]` (dbt 1.5+)
    //    inherently enforces NOT NULL on every named column on
    //    Postgres/Snowflake/BigQuery/Databricks, so grain columns declared
    //    via a model-level PK are already covered.
    //  - `constraints: [{type: not_null, columns: [...]}]` (dbt's model-
    //    level form) — same coverage, just spelled out.
    //  - Column-level `constraints: [{type: primary_key}]` — same rationale
    //    at column granularity.
    const coveredByConstraint = new Set<string>()
    const coveredByTest = new Set<string>()

    // Model-level constraints — dbt allows a `constraints:` list under
    // the model itself (not per-column) that names one or more columns.
    if (Array.isArray(mm.constraints)) {
      for (const cn of mm.constraints) {
        if (!cn || typeof cn !== "object") continue
        const cnRec = cn as Record<string, unknown>
        const type = typeof cnRec.type === "string" ? cnRec.type.toLowerCase() : ""
        // `primary_key` implies NOT NULL on every listed column across the
        // adapters dbt supports for enforced contracts; `not_null` at
        // model level is the explicit multi-column variant of the column
        // form.
        if (type !== "not_null" && type !== "primary_key") continue
        const cols = Array.isArray(cnRec.columns) ? (cnRec.columns as unknown[]) : []
        for (const c of cols) {
          if (typeof c === "string") coveredByConstraint.add(norm(c))
        }
      }
    }

    if (Array.isArray(mm.columns)) {
      for (const col of mm.columns) {
        if (!col || typeof col !== "object") continue
        const c = col as Record<string, unknown>
        const cname = typeof c.name === "string" ? c.name : undefined
        if (!cname) continue
        const key = norm(cname)
        if (Array.isArray(c.constraints)) {
          for (const cn of c.constraints) {
            if (cn && typeof cn === "object") {
              const type = (cn as Record<string, unknown>).type
              const t = typeof type === "string" ? type.toLowerCase() : ""
              // Column-level `not_null` OR `primary_key` — the latter
              // inherently enforces NOT NULL (consensus MAJOR #1).
              if (t === "not_null" || t === "primary_key") {
                coveredByConstraint.add(key)
              }
            }
          }
        }
        for (const testsKey of ["tests", "data_tests"] as const) {
          const tests = c[testsKey]
          if (!Array.isArray(tests)) continue
          for (const t of tests) {
            if (testName(t) === "not_null") coveredByTest.add(key)
          }
        }
      }
    }
    const hasCoverage = (col: string): boolean => {
      const k = norm(col)
      return coveredByTest.has(k) || (contractEnforced && coveredByConstraint.has(k))
    }

    // Find grain declarations in this model's model-level tests / data_tests.
    // Restrict to `unique_combination_of_columns` and
    // `dbt_utils.unique_combination_of_columns` exactly — `endsWith` would over-match `not_unique_combination_of_columns`
    // and third-party macros that share the suffix.
    // Supports both dbt shapes:
    //   pre-1.9: `- dbt_utils.unique_combination_of_columns: {combination_of_columns: [...]}`
    //   1.9+:    `- dbt_utils.unique_combination_of_columns: {arguments: {combination_of_columns: [...]}}`
    const isGrainTestName = (name: string): boolean => {
      const n = name.toLowerCase()
      return n === "unique_combination_of_columns" || n === "dbt_utils.unique_combination_of_columns"
    }
    for (const testsKey of ["tests", "data_tests"] as const) {
      const tests = mm[testsKey]
      if (!Array.isArray(tests)) continue
      for (const t of tests) {
        if (!t || typeof t !== "object") continue
        const entry = t as Record<string, unknown>
        for (const k of Object.keys(entry)) {
          if (!isGrainTestName(k)) continue
          const args = entry[k]
          if (!args || typeof args !== "object") continue
          const argsObj = args as Record<string, unknown>
          const nested =
            argsObj.arguments && typeof argsObj.arguments === "object"
              ? (argsObj.arguments as Record<string, unknown>)
              : undefined
          const combo =
            (nested?.combination_of_columns as unknown) ?? (argsObj.combination_of_columns as unknown)
          if (!Array.isArray(combo)) continue
          for (const col of combo) {
            if (typeof col !== "string") continue
            if (!hasCoverage(col)) {
              // Preserve original grain-column spelling in the finding.
              gaps.push({ model: mname, column: col, contractEnforced })
            }
          }
        }
      }
    }
  }

  return gaps
}

/**
 * Fallback removed-test detector for callers that supply only the diff
 * (no old/new content). Kept intentionally conservative: matches removed
 * lines that look like `- unique | not_null | relationships`, subtracts any
 * added line with the same trimmed text. Cannot distinguish "moved to
 * another column" from "removed from this column" — that requires content.
 * The old-string dedup false-negative on sibling columns is inherent to
 * diff-only input; when structural content is available we use the
 * structural path (`extractTestOccurrences` diff of old vs new).
 */
function fallbackRemovedTestLines(diff: string | undefined): string[] {
  if (!diff) return []
  const added: string[] = []
  const removed: string[] = []
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("+") && !raw.startsWith("+++")) added.push(raw.slice(1))
    else if (raw.startsWith("-") && !raw.startsWith("---")) removed.push(raw.slice(1))
  }
  const testLine = /^\s*-\s*(unique|not_null|relationships)\b/i
  const removedTests = removed.filter((l) => testLine.test(l))
  const addedTrim = new Set(added.map((l) => l.trim()))
  return removedTests.filter((l) => !addedTrim.has(l.trim()))
}

export interface SchemaYmlDetectContent {
  oldContent?: string
  newContent?: string
}

/** What the job log may say about a YAML parse error: its code and position, never its
 *  message (which quotes the source line). */
function yamlErrorFacts(err: unknown): Record<string, unknown> | undefined {
  if (!(err instanceof Error)) return undefined
  const e = err as Error & { code?: unknown; linePos?: Array<{ line?: number; col?: number }> }
  return { error: typeof e.code === "string" ? e.code : e.name, line: e.linePos?.[0]?.line, col: e.linePos?.[0]?.col }
}

/**
 * Detect removed data tests in a schema.yml diff.
 *
 * PREFERRED path (production, via orchestrator): pass full old/new content in
 * `opts` — the detector parses both YAML documents, diffs by
 * `(entity, column, test)` tuples, and emits one finding per genuine removal.
 * This captures model-level tests (no column), sibling-column edge cases
 * (unique removed from column X while column Y still declares it), quoted /
 * commented YAML names, and any layout / indent style the parser accepts.
 *
 * FALLBACK path (callers that only have the raw diff, e.g. unit tests or
 * pre-collected CI diffs without a content resolver): use the string-based
 * removed-line detection preserved from the pre-R18 detector. It cannot
 * tell "removed" from "moved to another column" for the same test type on
 * a sibling column — that limitation is inherent to diff-only input.
 */
export function detectSchemaYmlPatterns(
  file: ChangedFile,
  rubric: Rubric,
  opts: SchemaYmlDetectContent = {},
): Finding[] {
  const kind = fileKind(file)
  if (kind !== "schema_yml") return []

  const removals: Array<{
    model: string
    column: string
    test: string
    /** Extra discriminator (e.g. `to:field` for a `relationships` test) so
     *  multiple same-named tests on one column don't collapse via ruleKey.
     *  Empty for `unique` / `not_null` and for fallback (diff-only) findings. */
    testTag?: string
  }> = []
  let usedStructural = false
  // R20 S1 — populated from the structural NEW-side parse below.
  let grainGaps: GrainKeyGap[] = []

  // Deleting a whole schema.yml removes every test declared in it — arguably
  // a bigger removal than dropping a single test. Treat the new side as empty
  // and diff the old document against `{}` so every prior test surfaces as a
  // removal. Requires `oldContent` from the caller.
  const isDeletedFile = file.status === "deleted"

  // PREFERRED: structural YAML diff when we have both sides' content.
  //
  // "Added" file case (no `oldContent` supplied AND status marks the file as
  // newly-added upstream) — the old side is empty, so there's nothing to
  // remove; using the structural path with an empty old set is correct.
  //
  // "Deleted" file case — the new side is empty; use the structural path
  // with an empty new set so every old test surfaces as a removal.
  //
  // "Modified but resolver returned undefined" case (`oldContent === undefined`
  // for a file whose status is `modified` or `renamed`) — the resolver couldn't
  // read the old side. Do NOT treat this as an added file (would silently drop
  // real removals). Fall through to the diff-only fallback below.
  const isAddedFile = file.status === "added"
  const canUseStructural =
    (isDeletedFile
      ? opts.oldContent !== undefined
      : opts.newContent !== undefined &&
        // For a real modification/rename we require both sides; without oldContent
        // fall back to diff parsing so removals in the diff still surface.
        (isAddedFile || opts.oldContent !== undefined))

  if (canUseStructural) {
    let oldDoc: unknown = undefined
    let newDoc: unknown = undefined
    if (opts.newContent !== undefined) {
      try {
        newDoc = YAML.parse(opts.newContent)
      } catch (err) {
        // Debug telemetry: YAML parsers can trip on Jinja injected into a
        // schema.yml or on non-ASCII quirks; log so failures are diagnosable
        // rather than silently demoting to the fallback path. The parser's
        // message quotes the offending source line, so only its code and
        // position are logged.
        Log.create({ service: "review", tag: "detectSchemaYmlPatterns" }).warn(
          `YAML.parse failed on new content of ${file.path}; falling back to diff-only detection`,
          yamlErrorFacts(err),
        )
        newDoc = undefined
      }
    }
    if (opts.oldContent !== undefined) {
      try {
        oldDoc = YAML.parse(opts.oldContent)
      } catch (err) {
        Log.create({ service: "review", tag: "detectSchemaYmlPatterns" }).warn(
          `YAML.parse failed on old content of ${file.path}; falling back to diff-only detection`,
          yamlErrorFacts(err),
        )
        oldDoc = undefined
      }
    }
    // Only commit to the structural path when the appropriate sides parsed:
    //  - deleted → old must parse; new is treated as `{}`
    //  - added   → new must parse; old is treated as `{}`
    //  - modified/renamed → both must parse
    // This preserves "unparseable YAML" → fallback rather than
    // "structural with empty side = every test looks removed/added".
    const canCommit = isDeletedFile
      ? oldDoc !== undefined
      : newDoc !== undefined && (isAddedFile || oldDoc !== undefined)
    if (canCommit) {
      const oldCols = new Map<string, Set<string>>()
      const newCols = new Map<string, Set<string>>()
      const oldSet = extractTestOccurrences(oldDoc ?? {}, oldCols)
      const newSet = extractTestOccurrences(isDeletedFile ? {} : newDoc, newCols)
      // A test that moved with a column rename is not a removal: the old column
      // is no longer declared in the yml and exactly one newly declared column
      // on the same model carries the same test. Column existence comes from
      // the yml's `columns:` lists, not from which columns still have tests.
      // The pairing is one-to-one: the dropped column must also be the only
      // dropped column on that model that carried the test.
      const undeclaredWith = (set: Set<string>, cols: Map<string, Set<string>>, model: string, testField: string) =>
        [...set].filter((k) => {
          const [mod, col, tf] = k.split("\x00")
          return mod === model && tf === testField && !!col && !cols.get(model)?.has(col)
        }).length
      const movedTo = (model: string, column: string, testField: string) =>
        !!column &&
        !newCols.get(model)?.has(column) &&
        undeclaredWith(newSet, oldCols, model, testField) === 1 &&
        undeclaredWith(oldSet, newCols, model, testField) === 1
      for (const key of oldSet) {
        if (newSet.has(key)) continue
        const [model, column, testField] = key.split("\x00")
        if (movedTo(model, column, testField)) continue
        // `testField` may carry a `\x01<to>\x02<field>` discriminator for
        // `relationships` tests so multiple relationships on the same column
        // don't collapse to one removal (MINOR #4). Strip it for display;
        // retain the internal `\x02` separator in `testTag` for the ruleKey
        // — a colon-joined form would collide when either arg contains `:`
        // (e.g. `to='a:b'` vs `field='b:c'`).
        // ruleKey is hashed for fingerprinting; control chars survive.
        const [test, tagPayload] = testField.split("\x01")
        const testTag = tagPayload ?? ""
        removals.push({ model, column, test, testTag })
      }
      usedStructural = true
      // R20 S1 — grain-key `not_null` completeness. Only fire on
      // non-deleted files: a deleted schema.yml has no current grain to
      // guard. Change-scoped: only emit gaps for entities (models,
      // snapshots, source tables, seeds) whose grain declaration
      // (`combination_of_columns` set) actually changed between the base
      // and head of this PR. A housekeeping edit — adding a description,
      // bumping a meta tag — must not surface pre-existing gaps on
      // unrelated entities; that trains reviewers to suppress the rule.
      // When there's no old side (added file), every entity counts as
      // changed and every gap surfaces.
      if (!isDeletedFile && newDoc !== undefined) {
        const changedEntities = grainDeclChangedEntities(oldDoc, newDoc)
        grainGaps = extractGrainKeyGaps(newDoc).filter((g) => changedEntities.has(g.model))
      }
    }
  }

  // FALLBACK: line-based detection for diff-only callers (unit tests, offline
  // CI diffs) OR when the structural path couldn't parse both sides.
  //
  // No local deduplication: each entry in `removedLines` is already one match
  // per raw removed line, and model/column are always empty on this path — a
  // (model, column, test) dedup key would collapse to just `test` and silently
  // merge distinct removals of the same test type on different columns.
  //
  // Downstream, `runReview` runs a global `dedupe` step that fingerprints
  // findings by (category, file, model, column, ruleKey). Two fallback
  // findings that share `file`, empty `model`, empty `column`, and a
  // test-name-only `ruleKey` would still collapse there. We tag each fallback
  // finding with a stable occurrence-index discriminator (`#0`, `#1`, …) so
  // distinct removals in the same diff survive the global dedupe. The index
  // is per-diff, not per-file-history — sufficient for one review pass and
  // stable across dry-repeats of the same diff.
  const fallbackDiscriminators: string[] = []
  if (!usedStructural) {
    const removedLines = fallbackRemovedTestLines(file.diff)
    let idx = 0
    for (const l of removedLines) {
      const m = /^\s*-\s*(unique|not_null|relationships)\b/i.exec(l)
      if (!m) continue
      removals.push({ model: "", column: "", test: m[1].toLowerCase() })
      fallbackDiscriminators.push(`#${idx++}`)
    }
  }

  if (!removals.length && !grainGaps.length) return []

  const findings: Finding[] = []
  const isMartLayer = /(^|\/)(marts?|reporting)\//.test(file.path)
  const layerLabel = isMartLayer ? "mart-layer" : "declared"
  // Emit the "N removals across models A/B/C" summary line ONCE per file
  // (on the first finding), not once per distinct model — otherwise a diff
  // that removes tests from three models produces three copies of the same
  // global summary. A single boolean guard is enough.
  let summaryEmitted = false

  // Consumed in lock-step with the removals loop below (fallback path only).
  // Using an index avoids `shift()`, which would be O(N) per call on the
  // discriminator array — negligible on 2-3 removals but O(N²) on a large
  // schema.yml PR that drops many tests.
  let fallbackIdx = 0
  for (const r of removals) {
    const isUniquenessSignal = r.test === "unique"
    const notNullOnLikelyPK =
      r.test === "not_null" && !!r.column && /(_id$|^id$|_key$)/i.test(r.column)
    // Uniqueness OR not_null on an id/key column = warning (silent-dup / null-PK
    // risk); other not_null / relationships removals = suggestion.
    const sev: Severity = isUniquenessSignal || notNullOnLikelyPK ? "warning" : "suggestion"

    // Title / body vary based on whether structural attribution is available.
    const attributed = !!r.model && !!r.column
    const modelLevel = !!r.model && !r.column
    const filename = file.path.split("/").pop()
    const locKey = attributed ? `${r.model}.${r.column}` : modelLevel ? `${r.model} (model-level)` : "(unknown location)"
    const title = attributed
      ? `${filename}: ${r.test} test removed from ${locKey}`
      : modelLevel
        ? `${filename}: model-level ${r.test} test removed from ${cs(r.model)}`
        : `${filename}: ${r.test} data test removed`

    let bodyLead: string
    if (attributed) {
      bodyLead = `The ${cs(r.test)} data test was removed from column ${cs(r.column)} on model ${cs(r.model)}. `
    } else if (modelLevel) {
      bodyLead = `A model-level ${cs(r.test)} test was removed from ${cs(r.model)}. `
    } else {
      bodyLead = `A ${cs(r.test)} data test was removed from this schema file. `
    }
    let bodyRationale: string
    if (isUniquenessSignal) {
      bodyRationale =
        `Removing a \`unique\` test on a ${layerLabel} key is how silent duplicate rows ship — ` +
        `downstream joins fan out, aggregates double-count, and no test catches it. Restore ` +
        `the test, or explicitly document why the grain no longer needs to be unique on this column.`
    } else if (notNullOnLikelyPK) {
      bodyRationale =
        `Removing \`not_null\` on what looks like an identifier column (${cs(r.column)}) means nulls ` +
        `will slip through into downstream joins and aggregates. Restore the test unless the column ` +
        `is genuinely nullable now.`
    } else {
      bodyRationale =
        `Removing an existing data test is a silent-regression risk. Confirm the test is genuinely ` +
        `obsolete, not dropped to make CI green.`
    }
    // Emit the aggregate summary once per file, on the first finding, and
    // only when there are multiple removals to summarise. Uses the file-scoped
    // `summaryEmitted` flag rather than a per-model guard so a diff touching
    // three models emits ONE summary, not three. Distinct-models computation
    // is gated inside the branch so we don't pay for the Set/spread/map on
    // every loop iteration when the summary won't be attached.
    const shouldEmitSummary = !summaryEmitted && removals.length > 1
    let bodyTail = ""
    if (shouldEmitSummary) {
      summaryEmitted = true
      const distinctModels = [...new Set(removals.map((x) => x.model).filter(Boolean))]
      const modelClause = distinctModels.length
        ? ` on model(s) ${distinctModels.map((m) => cs(m)).join(", ")}`
        : ""
      // Scoped to THIS schema file — the removals loop counts the current
      // file's removals only, not the PR's aggregate. Wording was previously
      // "This PR removes N data tests in total" which misled reviewers on
      // multi-file diffs (per PR #1027 consensus MINOR #3). A global-PR
      // summary would need to move to orchestrate.ts.
      bodyTail = `\n\n_This schema file drops ${removals.length} data tests${modelClause}._`
    }

    // ruleKey feeds the finding fingerprint (finding.ts:107). For attributed
    // (structural) findings, `(model.column.test)` is unique per removal in
    // the file. For unattributed fallback findings, `(?.?.test)` collapses
    // distinct removals of the same test type — we append the fallback
    // discriminator so each removed line becomes a distinct finding
    // downstream of the global dedupe.
    const discriminator = attributed || modelLevel ? "" : `.${fallbackDiscriminators[fallbackIdx++] ?? "#?"}`
    findings.push(
      makeFinding({
        severity: clampSeverity("test_coverage", sev, "high"),
        category: "test_coverage",
        title,
        body: bodyLead + bodyRationale + bodyTail,
        file: file.path,
        // Surface the extracted attribution on the top-level Finding so
        // downstream consumers (dedupe, formatting, telemetry) see it —
        // not just inside `evidence.result`.
        model: r.model || undefined,
        column: r.column || undefined,
        confidence: "high",
        evidence: {
          tool: "dbt-patterns",
          result: {
            rule: "removed_tests",
            model: r.model || undefined,
            column: r.column || undefined,
            test: r.test,
            attribution: attributed ? "column" : modelLevel ? "model-level" : "diff-only",
          },
        },
        // testTag suffix (`:to:field` for `relationships`) survives the global
        // finding fingerprint dedupe so multiple relationships on the same
        // column emit distinct findings (MINOR #4).
        ruleKey: `test_coverage:removed-tests:${r.model || "?"}.${r.column || "?"}.${r.test}${
          r.testTag ? `.${r.testTag}` : ""
        }${discriminator}`,
      }),
    )
  }

  // R20 S1 — grain-key `not_null` completeness. For every column in a
  // `unique_combination_of_columns` test's `combination_of_columns` that
  // lacks `not_null` coverage on the same model, emit one finding.
  // Recommendation flips between `constraints:` (contracted model) and
  // `data_tests:` (view / non-contracted model) based on the model's
  // contract state — matches the adapter-semantics discussion in the
  // corpus study (four instances across the sample).
  for (const g of grainGaps) {
    const filename = file.path.split("/").pop()
    const recommendation = g.contractEnforced
      ? `Add \`constraints: [{type: not_null}]\` to ${cs(g.column)} on ${cs(g.model)} (contract is \`enforced: true\` so the constraint is enforced at write-time).`
      : `Add \`not_null\` to ${cs(g.column)}'s \`data_tests:\` on ${cs(g.model)} (contract is not enforced, so a \`constraints:\` entry would be inert — use a data_test).`
    findings.push(
      makeFinding({
        severity: "suggestion",
        category: "test_coverage",
        title: `${filename}: grain column ${cs(g.column)} in unique_combination_of_columns lacks \`not_null\` on ${cs(g.model)}`,
        body:
          `The \`unique_combination_of_columns\` test on ${cs(g.model)} names ${cs(g.column)} as a grain key, but no \`not_null\` ` +
          `coverage is declared for it (either as a \`constraints:\` entry on a contracted model, or as a \`data_tests: [not_null]\` ` +
          `on a view). The uniqueness test still catches duplicates (rows with NULL keys group together), but nothing stops NULL ` +
          `grain keys themselves, and as an incremental \`unique_key\` a NULL never matches on merge, so those rows are re-inserted every run. ` +
          `${recommendation}`,
        file: file.path,
        model: g.model,
        column: g.column,
        confidence: "high",
        evidence: {
          tool: "dbt-patterns",
          result: {
            rule: "grain_key_not_null_missing",
            model: g.model,
            column: g.column,
            contractEnforced: g.contractEnforced,
          },
        },
        // Per-column ruleKey so the global fingerprint dedupe keeps distinct
        // grain-column gaps on the same model as separate findings.
        ruleKey: `test_coverage:grain-key-not-null:${g.model}.${g.column}`,
      }),
    )
  }

  return findings.filter((x) => !exclusionReason(x, rubric))
}
