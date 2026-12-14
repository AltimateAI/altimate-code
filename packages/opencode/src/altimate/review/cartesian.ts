/**
 * Whether the right-hand side of a `CROSS JOIN` (or of a comma in `FROM`) can
 * make the join a cartesian product.
 *
 * Three operand shapes are bounded by the SQL text itself and are never a
 * product of two relations:
 *
 *  - a table function that expands the current row: `UNNEST(arr)`,
 *    `FLATTEN(input => …)`, `TABLE(FLATTEN(…))`, `EXPLODE(…)`, … (the only way
 *    to expand an array in Trino, Presto, Athena and BigQuery);
 *  - a `LATERAL` subquery that returns at most one row per outer row;
 *  - a CTE or derived table that returns at most one row: an aggregate with no
 *    `GROUP BY`, `LIMIT 1`, or a `SELECT` with no `FROM`.
 *
 * Every check is one-sided: a shape it cannot read is treated as a possible
 * cartesian product, never as a bounded one.
 */

/** Blank comments (`--`, `/* *\/`, `{# #}`) and string-literal contents, keeping
 *  every newline and every offset so positions map back to the source. */
export function maskSql(sql: string): string {
  let out = ""
  let i = 0
  const blank = (s: string) => s.replace(/[^\n]/g, " ")
  while (i < sql.length) {
    const two = sql.slice(i, i + 2)
    let end = -1
    if (two === "--") {
      end = sql.indexOf("\n", i)
      if (end === -1) end = sql.length
    } else if (two === "/*") {
      end = sql.indexOf("*/", i + 2)
      end = end === -1 ? sql.length : end + 2
    } else if (two === "{#") {
      end = sql.indexOf("#}", i + 2)
      end = end === -1 ? sql.length : end + 2
    } else if (sql[i] === "'") {
      let j = i + 1
      while (j < sql.length && !(sql[j] === "'" && sql[j + 1] !== "'")) j += sql[j] === "'" ? 2 : 1
      // `j` is the closing quote, or the end of an unterminated literal.
      out += "'" + blank(sql.slice(i + 1, Math.min(j, sql.length))) + (j < sql.length ? "'" : "")
      i = j + 1
      continue
    }
    if (end !== -1) {
      out += blank(sql.slice(i, end))
      i = end
      continue
    }
    out += sql[i++]
  }
  return out
}

/** Index of the `)` matching the `(` at `open`, or -1. */
function closeParen(s: string, open: number): number {
  let depth = 0
  for (let i = open; i < s.length; i++) {
    if (s[i] === "(") depth++
    else if (s[i] === ")" && --depth === 0) return i
  }
  return -1
}

/** `s` with the contents of every parenthesised group blanked (the parens stay). */
function topLevel(s: string): string {
  let depth = 0
  let out = ""
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (ch === "(") out += depth++ === 0 ? "(" : " "
    else if (ch === ")") {
      depth = Math.max(0, depth - 1)
      out += depth === 0 ? ")" : " "
    } else out += depth > 0 && ch !== "\n" ? " " : ch
  }
  return out
}

/** `s` with every nested `( select … )` / `( with … )` blanked. */
function withoutSubqueries(s: string): string {
  let out = s
  const opens = /\(\s*(select|with)\b/iy
  for (let i = 0; i < out.length; i++) {
    opens.lastIndex = i
    if (out[i] !== "(" || !opens.test(out)) continue
    const end = closeParen(out, i)
    if (end === -1) return out
    out = out.slice(0, i + 1) + " ".repeat(end - i - 1) + out.slice(end)
  }
  return out
}

const AGGREGATE =
  /\b(count|count_if|sum|min|max|avg|any_value|arbitrary|array_agg|listagg|string_agg|group_concat|approx_distinct|approx_count_distinct|bool_and|bool_or|max_by|min_by|median|stddev|variance)\s*\(/gi
/** Functions that return several rows from one: a SELECT that calls one is not single-row. */
const SET_RETURNING =
  /\b(unnest|explode|explode_outer|posexplode|inline|flatten|generate_series|json_each|jsonb_each|json_array_elements|jsonb_array_elements|regexp_split_to_table|stack)\s*\(/i
/** The Jinja a single-row body may contain: relation and variable lookups only. */
const PLAIN_JINJA = /^\{\{-?\s*(ref|source|var|this)\b/

/**
 * True when a `select` body (masked, without its outer parens) returns at most
 * one row: `LIMIT 1`, an aggregate that is not a window with no `GROUP BY`, or
 * a `SELECT` with no `FROM`. A body with a set operator, Jinja control flow or
 * a macro call is never accepted (a macro may render a `GROUP BY`).
 */
export function isSingleRowSelect(body: string): boolean {
  const b = body.trim()
  if (!/^select\b/i.test(b) || /\{%/.test(b)) return false
  for (const m of b.matchAll(/\{\{-?[^}]*\}\}/g)) if (!PLAIN_JINJA.test(m[0])) return false
  const top = topLevel(b)
  if (/\b(union|intersect|except|minus)\b/i.test(top)) return false
  const flat = withoutSubqueries(b)
  if (SET_RETURNING.test(flat)) return false
  if (/\blimit\s+1\b(?!\s*,)/i.test(top)) return true
  if (/\bgroup\s+by\b/i.test(top)) return false
  if (!/\bfrom\b/i.test(top)) return true
  for (const m of flat.matchAll(AGGREGATE)) {
    const open = m.index! + m[0].length - 1
    const end = closeParen(flat, open)
    if (end === -1) return false
    const after = flat.slice(end + 1)
    if (!/^\s*(?:(?:ignore|respect)\s+nulls\s*)?(?:(?:filter|within\s+group)\s*\([^)]*\)\s*)*over\b/i.test(after)) return true
  }
  return false
}

/** CTE bodies by lower-cased name (masked text, without the outer parens). The
 *  first binding of a name wins; an unbalanced body is skipped. */
export function cteBodies(masked: string): Map<string, string> {
  const out = new Map<string, string>()
  const re = /(?:^|[\s,(])([A-Za-z_]\w*)\s+as\s*(?:(?:not\s+)?materialized\s*)?\(/gi
  for (let m = re.exec(masked); m; m = re.exec(masked)) {
    const open = m.index + m[0].length - 1
    const end = closeParen(masked, open)
    re.lastIndex = open + 1
    if (end === -1) continue
    const name = m[1].toLowerCase()
    if (!out.has(name)) out.set(name, masked.slice(open + 1, end))
  }
  return out
}

const ROW_EXPANSION =
  /^(?:lateral\s+)?(unnest|flatten|table|explode|explode_outer|posexplode|json_table|openjson|json_each|jsonb_each|json_array_elements|jsonb_array_elements|generate_series)\s*\(/i

/**
 * True when `operand` (masked text starting at the relation after `CROSS JOIN`
 * or a `FROM` comma) cannot multiply the left side by an unbounded relation.
 * `ctes` resolves a bare name to its CTE body.
 */
export function isBoundedOperand(operand: string, ctes: Map<string, string> = new Map()): boolean {
  const s = operand.replace(/^\s+/, "")
  const fn = ROW_EXPANSION.exec(s)
  if (fn) {
    // The argument must be the current row's own data: an array built by a
    // subquery (or a model reference) is a whole relation.
    const open = fn[0].length - 1
    const end = closeParen(s, open)
    return end !== -1 && !/\bselect\b|\{\{/i.test(s.slice(open, end))
  }
  const paren = /^(?:lateral\s*)?\(/i.exec(s)
  if (paren) {
    const open = paren[0].length - 1
    const end = closeParen(s, open)
    return end !== -1 && isSingleRowSelect(s.slice(open + 1, end))
  }
  const name = /^([A-Za-z_]\w*)\b(?!\s*[.(])/.exec(s)?.[1]?.toLowerCase()
  const body = name ? ctes.get(name) : undefined
  return body !== undefined && isSingleRowSelect(body)
}

const FROM_LIST_END =
  /^(where|group|having|order|limit|join|inner|left|right|full|cross|natural|on|using|qualify|union|except|intersect|window|lateral\s+view)\b/i

/** The text of a `FROM` list starting at `start`, up to the clause that ends it. */
function fromList(s: string, start: number): string {
  let depth = 0
  for (let i = start; i < s.length; i++) {
    const ch = s[i]
    if (ch === "(") depth++
    else if (ch === ")" && depth-- === 0) return s.slice(start, i)
    else if (depth === 0 && (ch === ";" || (/\s/.test(ch) && FROM_LIST_END.test(s.slice(i + 1))))) return s.slice(start, i)
  }
  return s.slice(start)
}

/** `s` split at its top-level commas. */
function topLevelItems(s: string): string[] {
  const top = topLevel(s)
  const items: string[] = []
  let last = 0
  for (let i = 0; i < top.length; i++) {
    if (top[i] !== ",") continue
    items.push(s.slice(last, i))
    last = i + 1
  }
  items.push(s.slice(last))
  return items
}

/**
 * True when a line has a top-level `FROM a, b, …` list and every item after the
 * first is bounded (see `isBoundedOperand`), i.e. its commas only expand rows.
 */
export function commaItemsAreBounded(line: string): boolean {
  const s = maskSql(line)
  const from = /\bfrom\b/i.exec(topLevel(s))
  if (!from) return false
  const items = topLevelItems(fromList(s, from.index + 4))
  return items.length > 1 && items.slice(1).every((item) => isBoundedOperand(item))
}
