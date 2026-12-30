// The project's column resolver: each model's (or snapshot's) column lineage from the manifest's
// compiled SQL and the lineage engine, and each node's columns, shared by dbt_lineage and the
// column impact answer so both read a model against the same parent columns. Without a dbt process
// or a warehouse:
// - relations keyed `database.schema.name`, so two parents sharing a table name stay apart;
// - ephemeral parents expanded to their own parents (the child's SQL inlines them as CTEs);
// - a parent's columns are its documented ones, the targets of its own lineage and its SELECT list,
//   resolved in DAG order, so `select *` over an undocumented parent still resolves;
// - aggregate `FILTER (WHERE …)` clauses dropped before analysis (the engine loses every aggregate
//   column of a SELECT that has one);
// - a WITH nested inside a CTE reported unresolved (the engine loses it and attaches outputs to any
//   parent with a column of the same name);
// - SQL that reads tables but yields no edge reported unresolved, never as "not affected".
import * as fs from "fs"
import * as path from "path"
import { createHash } from "crypto"
import * as core from "@altimateai/altimate-core"
import { loadRawManifest, detectDialect } from "./helpers"

/** = same · ~ renamed · ƒ calculated · Σ aggregated · ? unknown */
export type How = "=" | "~" | "ƒ" | "Σ" | "?"
/** "engine": the engine's own label; "name": inferred from matching names. */
export type HowFrom = "engine" | "name" | null
export type ShapeFlag = "unnest" | "pivot" | "except" | "nested_with" | "filter_rewritten"

export interface LineageEdge {
  from: string
  fromCol: string
  to: string
  how: How
  howFrom: HowFrom
}

export interface ModelLineage {
  edges: LineageEdge[]
  /** Why the engine's answer for this model can't be used, when it can't. */
  unresolved?: string
  /** The engine read only part of the SQL: its edges stand, and what it missed may carry a value. */
  partial?: string
  flags: ShapeFlag[]
}

// ---------------------------------------------------------------------------------------------
// SQL rewrites and shape checks

/**
 * `agg(x) filter (where c)` reads like `agg(x)` for lineage: drop the clause (parenthesis-matched,
 * quote-aware) so the engine keeps the aggregate columns.
 */
export function stripAggFilter(sql: string): string {
  let out = ""
  let at = 0
  const re = /\)\s*filter\s*\(\s*where\b/gi
  for (let m = re.exec(sql); m; m = re.exec(sql)) {
    const open = sql.indexOf("(", m.index + 1)
    let depth = 0
    let quote: string | null = null
    let j = open
    for (; j < sql.length; j++) {
      const ch = sql[j]
      if (quote) {
        if (ch === quote) quote = null
        continue
      }
      if (ch === "'" || ch === '"') quote = ch
      else if (ch === "(") depth++
      else if (ch === ")" && --depth === 0) break
    }
    out += sql.slice(at, m.index + 1)
    at = j + 1
    re.lastIndex = at
  }
  return out + sql.slice(at)
}

// A quoted name ("a--b", `c/*d`, [e--f]) is kept whole, so comment marks inside it start no comment.
const QUOTED_NAMES = /"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[(?:[^\]]|\]\])*\]/.source
// Postgres's escape string (E'it\'s') ends at an unescaped quote, not at a backslash-escaped one.
const ESCAPE_STRING = /[eE]'(?:[^'\\]|\\[\s\S]|'')*'/.source
const STRINGS_AND_COMMENTS = /'(?:[^']|'')*'|\$([A-Za-z_]\w*)?\$[\s\S]*?\$\1\$|--[^\r\n]*|\/\*[\s\S]*?\*\//.source
/** The lexer; with `nameChar`, it reads escape strings too, whose `E` starts a token: it follows no `nameChar`. */
const lexer = (nameChar?: string) =>
  new RegExp(nameChar ? `${QUOTED_NAMES}|(?<!${nameChar})${ESCAPE_STRING}|${STRINGS_AND_COMMENTS}` : `${QUOTED_NAMES}|${STRINGS_AND_COMMENTS}`, "g")
// As in Postgres's scanner, every non-ASCII character continues a name, so `ée'…'` and `€e'…'` are a name and a string.
// The class reads one UTF-16 unit at a time, so a character outside the BMP counts too.
const POSTGRES_NAME_CHAR = String.raw`[\w$\u0080-\uffff]`
// DuckDB reads these Unicode spaces as spaces before it tokenizes, so one of them ends a name.
const DUCKDB_NAME_CHAR = String.raw`(?![\u00a0\u2000-\u200b\u202f\u205f\u2060\u3000\ufeff])${POSTGRES_NAME_CHAR}`
const LITERALS = lexer()
/**
 * The engine's dialects with escape strings, by lowercase name: Postgres and those that read strings as it does. In the
 * others, `e'x'` is the column `e` and a string.
 */
const ESCAPE_STRING_LEXERS = new Map([
  ...["postgres", "postgresql", "redshift", "materialize", "cockroachdb", "risingwave", "datafusion"].map(
    (name) => [name, lexer(POSTGRES_NAME_CHAR)] as const,
  ),
  ["duckdb", lexer(DUCKDB_NAME_CHAR)],
])

/**
 * SQL with comments blanked and string literals (quoted or dollar-quoted) emptied, in one pass so
 * none can swallow another.
 */
export function stripSql(sql: string, dialect: string): string {
  return sql.replace(
    ESCAPE_STRING_LEXERS.get(dialect.toLowerCase()) ?? LITERALS,
    (match) =>
      match.startsWith('"') || match.startsWith("`") || match.startsWith("[")
        ? match
        : /^(?:[eE]?'|\$)/.test(match)
          ? "''"
          : " ",
  )
}

/** A WITH opened inside a parenthesis: a CTE (or subquery) with its own WITH. */
export function hasNestedWith(sql: string, dialect: string): boolean {
  return /\(\s*with\s+(?:recursive\s+)?[a-z_][a-z0-9_]*\s+as\s*\(/i.test(stripSql(sql, dialect))
}

const ENGINE_NAME = /^_(?:col_)?\d+$/i
const COLUMNS_CALL = /(?<![\p{L}\p{N}_$])columns\s*\(/iu

/**
 * The engine's own name for an unaliased expression in a SELECT list (`_1`, `_col_1`): not the warehouse's
 * name for it. A name a SELECT list writes, in any SELECT of the SQL (`amount as _1`, `select _1 from q`), is a
 * real column; the same name elsewhere (a table alias `from orders _1`, a WHERE column) is not.
 */
export function engineMade(name: string, stripped: string): boolean {
  return ENGINE_NAME.test(name) && !writtenNames(stripped).has(name.toLowerCase())
}

const writtenCache = new Map<string, Set<string>>()

/** The output names the SELECT lists of literal- and comment-stripped SQL write (aliases and bare columns), lower-cased. */
function writtenNames(stripped: string): Set<string> {
  return remember(writtenCache, hash("written", stripped), () => {
    const names = everySelectItems(stripped).flat().map(itemName)
    return new Set(names.filter((name): name is string => !!name && name !== "*"))
  })
}

/**
 * Whether a SELECT list's output names are the columns the warehouse makes. The engine lists no outputs for an
 * unaliased expression or a `*`, so an empty list doesn't settle; neither does a repeated name, which the
 * warehouse renames.
 */
function namesItsOutputs(outputs: string[]): boolean {
  const names = outputs.map((name) => name.toLowerCase())
  return names.length > 0 && new Set(names).size === names.length
}

// A bracketed name holds no `]`: brackets are also array literals and subscripts (`a[b[1]]`), where `]]` closes two.
const QUOTED = '"(?:[^"]|"")*"|`(?:[^`]|``)*`|\\[[^\\]]*\\]'
/** A name's text, lower-cased; a quoted one loses its quotes, and a `"` or `` ` `` one unescapes its own doubled quote (`"a""b"` is a"b). */
function unquoteName(name: string): string {
  const q = name[0]
  if (q === '"' || q === "`") return name.slice(1, -1).replaceAll(q + q, q).toLowerCase()
  if (q === "[") return name.slice(1, -1).toLowerCase()
  return name.toLowerCase()
}
/** A name's characters, unquoted: letters and digits in any script, `_` and `$`. */
const NAME = "[\\p{L}\\p{N}_$]"
/** One name character, tested on a whole code point (`charBefore`). */
const NAME_CHAR = new RegExp(NAME, "u")
/** `select` as a whole name: followed by no name character, in any script. */
const SELECT_KEYWORD = new RegExp(`^select(?!${NAME})`, "iu")

/** The character before index `i`, a whole code point even outside the BMP (`𐐨` is two UTF-16 units); "" at the start. */
function charBefore(text: string, i: number): string {
  if (i <= 0) return ""
  const unit = text.charCodeAt(i - 1)
  if (unit >= 0xdc00 && unit <= 0xdfff && i >= 2) return String.fromCodePoint(text.codePointAt(i - 2)!)
  return text[i - 1]!
}

/** Literal- and comment-stripped SQL with each quoted name blanked whole, so `"from"` or `"a,b"` ends no item. */
const blankQuoted = (stripped: string) => stripped.replace(new RegExp(QUOTED, "g"), (q) => " ".repeat(q.length))

/** The word that ends before `end` in quote-blanked text, past whitespace and `(`, and where it starts. */
function wordBefore(text: string, end: number): { word: string; start: number } {
  let j = end - 1
  while (j >= 0 && /[\s(]/.test(text[j]!)) j--
  // A whole name in any script: `éunion` is no set operator.
  let k = j + 1
  for (let c = charBefore(text, k); c !== "" && NAME_CHAR.test(c); c = charBefore(text, k)) k -= c.length
  return { word: text.slice(k, j + 1), start: k }
}

/**
 * Where each `select` keyword starts in quote-blanked text, how deep in parentheses it sits, and whether it starts a
 * later branch of a set operation (`… union all select …`), whose names the result doesn't take.
 */
function selectKeywords(text: string): { at: number; depth: number; later: boolean }[] {
  const found: { at: number; depth: number; later: boolean }[] = []
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (ch === "(") depth++
    else if (ch === ")") depth--
    else if ((ch === "s" || ch === "S") && SELECT_KEYWORD.test(text.slice(i, i + 8)) && !NAME_CHAR.test(charBefore(text, i))) {
      // A set operator is the word before, past whitespace and `(`, or the one before an `all` or `distinct`.
      let before = wordBefore(text, i)
      if (/^(?:all|distinct)$/i.test(before.word)) before = wordBefore(text, before.start)
      const later = /^(?:union|intersect|except|minus)$/i.test(before.word)
      found.push({ at: i, depth, later })
    }
  }
  return found
}

/**
 * The items of the SELECT list whose `select` starts at `at` in quote-blanked text, split at its own top-level commas.
 * The list ends at a word that ends a SELECT list, in any case, or at the `)` that closes the parentheses around it.
 */
function listAt(text: string, stripped: string, at: number): { items: string[]; end: number } {
  const start = at + 6 + modifierLength(text, at + 6)
  const items: string[] = []
  let from = start
  let depth = 0
  let i = start
  for (; i < text.length; i++) {
    const ch = text[i]!
    if (ch === "(") depth++
    else if (ch === ")") {
      if (depth === 0) break
      depth--
    }
    if (depth !== 0) continue
    if (ch === ",") {
      items.push(stripped.slice(from, i).trim())
      from = i + 1
    } else if (LIST_ENDS.test(wordAt(text, i))) break
  }
  items.push(stripped.slice(from, i).trim())
  return { items: items.filter((one) => one !== ""), end: i }
}

/**
 * Words that end a FROM clause. (`relationUse`'s list is another set: words that aren't a relation's name, such as
 * `join` and `on`, which sit inside a FROM clause.) Words that can also be an alias (`offset`, `start`) are left out:
 * running on past `offset 5` reads no alias, and cutting a FROM clause at an alias would lose it.
 */
const FROM_ENDS = /^(?:where|group|order|limit|qualify|having|window|union|intersect|except|minus)$/i

const WORD = new RegExp(`${NAME}+`, "yu")

/** The whole name that starts at `i` in quote-blanked text, read in place (no copy of the rest); "" when none starts there. */
function wordAt(text: string, i: number): string {
  // A keyword is a whole name in any script: `from` inside `éfrom` or `𐐨from` ends nothing.
  if (NAME_CHAR.test(charBefore(text, i))) return ""
  WORD.lastIndex = i
  return WORD.exec(text)?.[0] ?? ""
}

/**
 * The FROM clause that follows a SELECT list ending at `end`, from literal- and comment-stripped SQL, with anything
 * inside its parentheses (a subquery, a function's arguments) blanked, so only this SELECT's own relations and
 * aliases show; "" when none follows.
 */
function fromClauseAt(text: string, stripped: string, end: number): string {
  if (!/^from(?![\w$])/i.test(text.slice(end, end + 5))) return ""
  let out = ""
  let depth = 0
  for (let i = end; i < text.length; i++) {
    const ch = text[i]!
    if (ch === ")" && depth === 0) break
    if (depth === 0 && FROM_ENDS.test(wordAt(text, i))) break
    if (ch === "(") depth++
    out += depth > 0 ? " " : stripped[i]
    if (ch === ")") depth--
  }
  return out
}

/**
 * The items of the SQL's outermost SELECT list (the first one outside parentheses, so after any WITH), split at
 * top-level commas, from literal- and comment-stripped SQL; [] when there is none.
 */
export function selectItems(stripped: string): string[] {
  const text = blankQuoted(stripped)
  const outer = selectKeywords(text).find((k) => k.depth === 0)
  return outer ? listAt(text, stripped, outer.at).items : []
}

/** A SELECT item that is a bare column reference (`id`, `t.id`, `"T"."Id"`). */
const BARE_REF = new RegExp(`^(?:(?:${QUOTED}|[\\w$]+)\\.)*(?:${QUOTED}|[\\w$]+)$`)

/** Words that end a SELECT list. */
const LIST_ENDS = /^(?:from|into|where|union|intersect|except|group|order|limit|qualify|having|window)$/i

/**
 * The items of every SELECT list that names outputs in literal- and comment-stripped SQL, in text order (so CTEs and
 * subqueries before the outer list that reads them), each read as `selectItems` reads the outer one. A later branch of
 * a set operation names nothing (the result takes the first branch's names), so it is left out.
 */
export function everySelectItems(stripped: string): string[][] {
  return everySelectList(stripped).map((list) => list.items)
}

/** Each SELECT list `everySelectItems` reads, with the FROM clause of its own SELECT (`fromClauseAt`). */
function everySelectList(stripped: string): { items: string[]; from: string }[] {
  const text = blankQuoted(stripped)
  return selectKeywords(text)
    .filter((k) => !k.later)
    .map((k) => {
      const list = listAt(text, stripped, k.at)
      return { items: list.items, from: fromClauseAt(text, stripped, list.end) }
    })
}

/** The relation a star's qualifier names, lower-cased (`f` for `f.*` or `"F".*`, `t` for `s.t.*`); "" for a bare `*`; null for no star. */
export function starQualifier(item: string): string | null {
  const name = `(?:${QUOTED}|${NAME}+)`
  const m = new RegExp(`^((?:${name}\\.)*)\\*(?:\\s|$)`, "u").exec(item)
  if (!m) return null
  const parts = [...m[1]!.matchAll(new RegExp(`(${name})\\.`, "gu"))].map((part) => unquoteName(part[1]!))
  return parts.at(-1) ?? ""
}

/** Words that follow a relation in FROM or JOIN without being its alias. */
const NOT_ALIAS = /^(?:join|left|right|inner|outer|full|cross|natural|lateral|on|using|where|group|order|limit|union|intersect|except|minus|qualify|having|window|sample|tablesample|pivot|unpivot)$/i

/** Words that join, compare or qualify operands (`a and b`, `x is null`, `sum(x) over w`): never an alias. */
const OPERATOR_WORDS = ["and", "or", "not", "is", "isnull", "notnull", "in", "like", "ilike", "rlike", "regexp", "similar",
  "between", "case", "when", "then", "else", "over", "filter", "collate", "escape", "div", "mod", "xor", "any", "all", "some", "exists"]
/** Literal words: they end an expression (`x is null`, `case … end`), and a bare one is no column. */
const LITERAL_WORDS = ["null", "true", "false", "end"]
const wordList = (list: string[]) => new RegExp(`^(?:${list.join("|")})$`, "i")
/** Words that end an expression rather than alias it. */
const ENDS_EXPRESSION = wordList(LITERAL_WORDS)
/**
 * Words after which the next word is an operand, not an alias: the operators, and words that take one (`interval`,
 * `at time zone`). `isnull` and `notnull` end an expression, and `filter` is followed by `(` (`count(*) filter (where …)`),
 * so the word right after any of them is an alias (`x isnull flag`, `filter _1`).
 */
const NO_OPERAND = ["isnull", "notnull", "filter"]
const TAKES_OPERAND = wordList([...OPERATOR_WORDS.filter((word) => !NO_OPERAND.includes(word)), "to", "interval", "distinct", "by", "as", "at", "zone"])
/**
 * Words a type name never holds: an item with one after `::` is more than a cast (`amount::numeric is not null`).
 * `regexp` and `rlike` are operators that can also name a user-defined type (`amount::public.regexp`).
 */
const TYPE_NAMES_TOO = ["regexp", "rlike"]
const NOT_TYPE = wordList([...OPERATOR_WORDS.filter((word) => !TYPE_NAMES_TOO.includes(word)), ...LITERAL_WORDS, "as", "at"])
/** An interval's fields: after a complete interval literal (`interval '1' day`) the word is part of it, not an alias. */
const INTERVAL_FIELD = /^(?:year|month|week|day|hour|minute|second|millisecond|microsecond|quarter|decade|century|millennium)s?$/i

/**
 * A SELECT item's output name when the SQL gives one (`x as name`, `x name`, a bare `t.col`), `*` for a star,
 * else null.
 */
export function itemName(item: string): string | null {
  const part = `(?:${QUOTED}|${NAME}+)`
  if (starQualifier(item) !== null) return "*"
  const as = new RegExp(`\\s+as\\s+(${part})$`, "iu").exec(item)
  if (as) return unquoteName(as[1]!)
  const bare = new RegExp(`^(?:${part}\\.)*(${part})$`, "u").exec(item)
  if (bare) return unquoteName(bare[1]!)
  // An alias without AS: the last word, after an expression that ends in a name, a `)`, a quote or a literal.
  const plain = new RegExp(`^([\\s\\S]*?(?:${NAME}|[)"\`\\]']))\\s+(${part})$`, "u").exec(item)
  if (!plain) return null
  const [, expression, alias] = plain as unknown as [string, string, string]
  // The word before: an operator takes the next word as its operand, unless it is a column after a dot (`t.mod id`).
  const before = new RegExp(`(\\.)?(${NAME}+)\\s*$`, "u").exec(expression)
  if (before && !before[1] && TAKES_OPERAND.test(before[2]!)) return null
  // After a complete interval literal (`interval '1' day`), a field is part of it; any other word is an alias.
  if (new RegExp(`(?<!${NAME})interval\\s+(?:''|[\\d.]+)$`, "iu").test(expression) && INTERVAL_FIELD.test(alias)) return null
  return ENDS_EXPRESSION.test(alias) ? null : unquoteName(alias)
}

/**
 * The length of the modifier a SELECT list starts with at `at` in quote-blanked text: `distinct on (…)` up to its
 * matching `)`, `top N`, or the whole word `distinct` or `all` (`allocation` and `distinct_users` are names); 0 when
 * there is none.
 */
function modifierLength(text: string, at: number): number {
  const rest = text.slice(at)
  const on = /^\s+distinct\s+on\s*\(/i.exec(rest)
  if (on) {
    const end = closingParen(rest, on[0].length - 1)
    return end < 0 ? 0 : end + 1
  }
  // The same name characters as the cast reader's, so `allé` is a name too.
  return /^\s+(?:top\s+\d+|(?:distinct|all)(?![\p{L}\p{N}_$]))/iu.exec(rest)?.[0].length ?? 0
}

/** The index of the `)` that closes the `(` at `open` in quote-blanked text, -1 when it isn't closed. */
function closingParen(text: string, open: number): number {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    if (text[i] === "(") depth++
    else if (text[i] === ")" && --depth === 0) return i
  }
  return -1
}

/** A token of a SELECT item for the cast reader. `other` is any character the reader never accepts (`+`, `-`, `|`, …). */
type CastToken = { kind: "name" | "quoted" | "number" | "string" | "punct" | "other"; text: string }

const CAST_TOKEN =
  /\s+|("(?:[^"]|"")*"|`(?:[^`]|``)*`)|('(?:[^']|'')*')|(\d+(?:\.\d*)?(?:e[+-]?\d+)?|\.\d+(?:e[+-]?\d+)?)|([\p{L}_$][\p{L}\p{N}_$]*)|(::|[().,[\]])|([^])/iuy

/** The tokens of a literal- and comment-stripped SELECT item, whitespace dropped. */
function castTokens(item: string): CastToken[] {
  const out: CastToken[] = []
  CAST_TOKEN.lastIndex = 0
  for (let m = CAST_TOKEN.exec(item); m; m = CAST_TOKEN.exec(item)) {
    const kind = m[1] ? "quoted" : m[2] ? "string" : m[3] ? "number" : m[4] ? "name" : m[5] ? "punct" : m[6] ? "other" : undefined
    if (kind) out.push({ kind, text: m[0] })
  }
  return out
}

/** How deep `castColumn` follows parentheses and casts inside one another before it reads the item as no cast. */
const CAST_NESTING = 64

/**
 * The column a SELECT item casts, unaliased; null otherwise. It reads the item as tokens, in this grammar, and the
 * whole item must match:
 *
 *   item    = operand { "::" type } [ "collate" name { "." name } ]   (at least one cast, collate or pair of parentheses)
 *   operand = column | "(" item ")" | "cast" "(" item "as" type ")"
 *   column  = name { "." name }              (a bare `null`, `true`, `false` or `end` is a literal)
 *   type    = word { word | "." | "(" mod { "," mod } ")" | "[" [ number ] "]" }   (mod = number | name)
 *
 * So `amount::numeric`, `(amount)::numeric`, `cast((amount)as numeric)`, `cast(amount as numeric)::int`, `q.end::int`
 * and `amount::text collate "C"` name a column; `amount::numeric + 1`, `coalesce(amount)::numeric`, `(1.5)::numeric` and
 * `(null)::int` don't. Parentheses nested deeper than CAST_NESTING read as no cast.
 *
 * A type may be several words (`double precision`), so an alias without AS after a cast (`amount::numeric total`) reads
 * as part of the type. The caller asks only about the engine's `_col_N` labels, and the engine names an aliased item
 * itself, so that item never reaches it.
 */
export function castColumn(item: string): string | null {
  const t = castTokens(item)
  let at = 0
  let shaped = false
  let nesting = 0
  const punct = (k: number, text: string) => t[k]?.kind === "punct" && t[k]!.text === text
  const word = (k: number, text: string) => t[k]?.kind === "name" && t[k]!.text.toLowerCase() === text
  const named = (k: number) => t[k]?.kind === "quoted" || t[k]?.kind === "name"
  // A type modifier: a number (`numeric(10, 2)`) or a name (`varchar(max)`, `geometry(Point, 4326)`).
  const modifier = (k: number) => t[k]?.kind === "number" || named(k)

  const type = (): boolean => {
    let words = 0
    for (;;) {
      const k = t[at]
      if (k && (k.kind === "quoted" || (k.kind === "name" && !NOT_TYPE.test(k.text)))) at++, words++
      else if (words && punct(at, ".")) at++
      else if (words && punct(at, "(") && modifier(at + 1)) {
        at += 2
        while (punct(at, ",") && modifier(at + 1)) at += 2
        if (!punct(at, ")")) return false
        at++
      } else if (words && punct(at, "[")) {
        at += t[at + 1]?.kind === "number" ? 2 : 1
        if (!punct(at, "]")) return false
        at++
      } else return words > 0
    }
  }
  const column = (): string | null => {
    if (!named(at)) return null
    const start = at++
    while (punct(at, ".") && named(at + 1)) at += 2
    const last = t[at - 1]!
    if (last.kind === "quoted") return unquoteName(last.text)
    return at - start === 1 && ENDS_EXPRESSION.test(last.text) ? null : unquoteName(last.text)
  }
  const operand = (): string | null => {
    if ((punct(at, "(") || word(at, "cast")) && nesting >= CAST_NESTING) return null
    if (punct(at, "(")) {
      at++
      nesting++
      const name = chain()
      nesting--
      if (name === null || !punct(at, ")")) return null
      at++
      shaped = true
      return name
    }
    if (word(at, "cast") && punct(at + 1, "(")) {
      at += 2
      nesting++
      const name = chain()
      nesting--
      if (name === null || !word(at, "as")) return null
      at++
      if (!type() || !punct(at, ")")) return null
      at++
      shaped = true
      return name
    }
    return column()
  }
  const chain = (): string | null => {
    const name = operand()
    if (name === null) return null
    while (punct(at, "::")) {
      at++
      if (!type()) return null
      shaped = true
    }
    // A collation keeps the operand's name (`amount::text collate "C"` is amount).
    if (word(at, "collate") && named(at + 1)) {
      at += 2
      while (punct(at, ".") && named(at + 1)) at += 2
      shaped = true
    }
    return name
  }

  const name = chain()
  return name !== null && shaped && at === t.length ? name : null
}

/**
 * The alias templates `COLUMNS(...) AS "…"` items give (DuckDB's `"col_\0"`, which hold a `\N` marker), lower-cased.
 * An alias without a marker is the output's own name.
 */
function columnsTemplates(stripped: string): Set<string> {
  const out = new Set<string>()
  const call = new RegExp(COLUMNS_CALL.source, "giu")
  // A quoted name is blanked whole, so a `)` or `columns(` inside one neither ends nor starts a call.
  const text = stripped.replace(new RegExp(QUOTED, "g"), (q) => " ".repeat(q.length))
  for (let m = call.exec(text); m; m = call.exec(text)) {
    let depth = 0
    let i = m.index + m[0].length - 1
    for (; i < text.length; i++) {
      if (text[i] === "(") depth++
      else if (text[i] === ")" && --depth === 0) break
    }
    const alias = new RegExp(`^\\s*as\\s+(${QUOTED}|${NAME}+)`, "iu").exec(stripped.slice(i + 1))
    if (alias && /\\\d/.test(alias[1]!)) out.add(unquoteName(alias[1]!))
  }
  return out
}

/**
 * The names DuckDB gives a SELECT list's repeated outputs, in list order: an output whose name is already used takes
 * the first free `_N` (`val, val, val` is `val, val_1, val_2`; `id, id, amount as id_1` is `id, id_1, id_1_1`).
 */
function duckdbRepeats(outputs: string[]): string[] {
  const used = new Set<string>()
  const out: string[] = []
  for (const raw of outputs) {
    const name = raw.toLowerCase()
    if (!used.has(name)) {
      used.add(name)
      continue
    }
    let k = 1
    while (used.has(`${name}_${k}`)) k++
    used.add(`${name}_${k}`)
    out.push(`${name}_${k}`)
  }
  return out
}

/**
 * Whether stripping the SQL's literals and comments left nothing it can't account for: no stray quote,
 * backslash, bracket, dollar-quote or unclosed comment. Fail-closed: when this is false, the text checks
 * below can't be sure what the SQL names, so the model gets that as its reason.
 */
export function quotingIsClear(sql: string, dialect: string): boolean {
  if (/\$[A-Za-z_]*\$/.test(sql)) return false
  const rest = stripSql(sql, dialect)
    .replace(/''/g, " ")
    .replace(/"(?:[^"]|"")*"|`(?:[^`]|``)*`/g, " ")
  return !/['"`\\[\]]|\/\*|\*\//.test(rest)
}

/**
 * How the SQL's FROM lists read: "row" when a relation or its alias is used as a value anywhere other than
 * `alias.column` (`to_json(t)`, `select t from t`, `t as row`, `t::text`); "unclear" when a FROM list holds
 * something other than a named relation, a parenthesised subquery or a parenthesised join of these, each
 * with an optional alias (a table function, TABLESAMPLE, PIVOT, an unquoted dash, …); null otherwise.
 * Fail-closed: anything it can't classify is "unclear". A column that shares a table's name counts as a row,
 * which only adds doubt.
 */
export function relationUse(sql: string, dialect: string): "row" | "unclear" | null {
  const code = stripSql(sql, dialect).toLowerCase()
  const word = '"[^"]+"|`[^`]+`|\\[[^\\]]+\\]|[\\p{L}_][\\p{L}\\p{N}_$]*'
  const punct = /^[.,()=<>+\-*/:;]$/
  const isWord = (t: string | undefined) => !!t && !punct.test(t) && !/^\d/.test(t)
  const unquote = (t: string) => t.replace(/^["`[]|["`\]]$/g, "")
  const tokens = [...code.matchAll(new RegExp(String.raw`${word}|\d[\w.]*|[.,()=<>+\-*/:;]`, "gu"))].map((m) => m[0])
  // A FROM list ends only at one of these, at a closing parenthesis of its level, or at the end.
  const ends = /^(where|group|having|qualify|window|order|limit|offset|fetch|union|intersect|except)$/
  const joins = /^(join|left|right|full|inner|outer|cross|natural)$/
  // Functions whose arguments use FROM as syntax, not as a list of tables (`extract(year from d)`).
  const fromSyntax = /^(extract|trim|substring|overlay)$/
  // Words that can't be an alias: anything after an item that isn't one of the shapes below is unclear.
  const reserved = /^(on|using|join|left|right|full|inner|outer|cross|natural|lateral|as|select|where|group|having|qualify|window|order|limit|offset|fetch|union|intersect|except|tablesample|pivot|unpivot|match_recognize|at|before|changes|for|start|connect|sample)$/
  const close = (open: number) => {
    let depth = 0
    for (let k = open; k < tokens.length; k++) {
      if (tokens[k] === "(") depth++
      else if (tokens[k] === ")" && --depth === 0) return k
    }
    return -1
  }
  // An ON condition: read through, nested parentheses whole, up to what ends it at this level.
  const condition = (k: number) => {
    while (k < tokens.length) {
      const t = tokens[k]!
      if (t === "(") {
        const end = close(k)
        if (end < 0) return -1
        k = end + 1
        continue
      }
      // A clause or join word ends the condition, but not as a qualified name (`on a.offset = b.offset`).
      if (t === ")" || t === "," || t === ";" || ((ends.test(t) || joins.test(t)) && tokens[k - 1] !== ".")) return k
      k++
    }
    return k
  }
  const names = new Set<string>()
  const named = new Set<number>()
  /** Reads one FROM list, item by item: the index it ends at, or -1 when something in it can't be placed. */
  const readList = (from: number): number => {
    let k = from + 1
    for (;;) {
      if (tokens[k] === "lateral") k++
      if (tokens[k] === "(") {
        const end = close(k)
        if (end < 0) return -1
        // A subquery's own FROM is read where the scan below meets it; a parenthesised join is read here.
        if (!/^(select|with|from)$/.test(tokens[k + 1] ?? "") && readList(k) !== end) return -1
        k = end + 1
      } else {
        let last = -1
        while (isWord(tokens[k]) && !reserved.test(unquote(tokens[k]!))) {
          last = k
          if (tokens[k + 1] !== ".") break
          k += 2
        }
        if (last < 0) return -1
        names.add(unquote(tokens[last]!))
        named.add(last)
        k = last + 1
        // A table function (unnest(…), flatten(…), table(…)): what it reads isn't a named column.
        if (tokens[k] === "(") return -1
      }
      if (tokens[k] === "as") k++
      if (isWord(tokens[k]) && !reserved.test(unquote(tokens[k]!))) {
        names.add(unquote(tokens[k]!))
        named.add(k)
        k++
      }
      // After an item: the next one, a join condition, or the end of the list.
      for (;;) {
        const t = tokens[k]
        if (t === undefined || t === ";" || t === ")" || ends.test(t)) return k
        if (t === ",") {
          k++
          break
        }
        if (joins.test(t)) {
          while (k < tokens.length && tokens[k] !== "join" && joins.test(tokens[k]!)) k++
          if (tokens[k] !== "join") return -1
          k++
          break
        }
        if (t === "on") {
          k = condition(k + 1)
          if (k < 0) return -1
          continue
        }
        if (t === "using") {
          const end = tokens[k + 1] === "(" ? close(k + 1) : -1
          if (end < 0) return -1
          k = end + 1
          continue
        }
        return -1
      }
    }
  }
  const opener: string[] = [""]
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!
    if (t === "(") opener.push(tokens[i - 1] ?? "")
    else if (t === ")") {
      if (opener.length > 1) opener.pop()
    } else if (t === "from") {
      // FROM as syntax: extract(year from d), trim(both from s), a is distinct from b.
      if (fromSyntax.test(opener[opener.length - 1]!) || tokens[i - 1] === "distinct") continue
      if (readList(i) < 0) return "unclear"
    }
  }
  for (const [i, raw] of tokens.entries()) {
    if (named.has(i) || !names.has(unquote(raw))) continue
    const prev = tokens[i - 1] ?? ""
    const next = tokens[i + 1] ?? ""
    // `t.x` or `db.s.t`, or a CTE being defined (`with t as (`, `, t as (`).
    if (next === "." || prev === "." || prev === "with" || (next === "as" && tokens[i + 2] === "(")) continue
    return "row"
  }
  return null
}


/**
 * Whether the SQL selects `*` or `t.*` in any form (DISTINCT ON, TOP n, AS STRUCT, multi-part or
 * quoted qualifiers, EXCLUDE/EXCEPT/REPLACE/RENAME modifiers). Every `*` counts except count(*) and
 * multiplication, which has an operand on both sides that is not a keyword ending the projection.
 */
export function selectsStar(sql: string, dialect: string): boolean {
  const code = stripSql(sql, dialect)
  const ends = /^(from|exclude|except|replace|rename|ilike|columns)\b/i
  for (let at = code.indexOf("*"); at !== -1; at = code.indexOf("*", at + 1)) {
    const before = code.slice(0, at).trimEnd()
    const after = code.slice(at + 1).trimStart()
    const prev = before.at(-1) ?? ""
    const next = after[0] ?? ""
    // count(*) reads no column; hash(*), object_construct(*), struct(*) read them all.
    if (prev === "(" && next === ")" && /\bcount(?:_big|_if)?\s*\($/i.test(before)) continue
    if (prev === "." || next === "" || next === "," || next === ")" || ends.test(after)) return true
    const operand = /[\w"'`\])]/
    // A sign on the right operand (`revenue * -1`) belongs to it.
    const right = after.replace(/^[+-]\s*/, "")[0] ?? ""
    if (operand.test(prev) && (operand.test(right) || right === "(" || /\d/.test(right))) {
      // An operand before the `*` that is itself a keyword (SELECT, DISTINCT, ALL, STRUCT) is no operand.
      if (/\b(select|distinct|all|struct)$/i.test(before)) return true
      continue
    }
    return true
  }
  return false
}

export function shapeFlags(sql: string, dialect: string): ShapeFlag[] {
  const code = stripSql(sql, dialect)
  const flags: ShapeFlag[] = []
  if (/\b(?:unnest|flatten|explode(?:_outer)?|posexplode)\s*\(/i.test(code)) flags.push("unnest")
  if (/\b(?:un)?pivot\b/i.test(code)) flags.push("pivot")
  if (/\bexcept\b/i.test(code)) flags.push("except")
  return flags
}

const AGGREGATE =
  /\b(?:sum|count|avg|min|max|median|approx_\w+|array_agg|listagg|string_agg|stddev\w*|variance|var_\w+|any_value|bool_and|bool_or|count_if|arbitrary|max_by|min_by|percentile\w*)\s*\(/i

/** The engine's lens when it gives one; otherwise "=" by matching names, or "?". */
export function howOf(lens: unknown, code: unknown, source: string, target: string): { how: How; howFrom: HowFrom } {
  if (lens === "Original") return { how: "=", howFrom: "engine" }
  if (lens === "Alias") return { how: "~", howFrom: "engine" }
  if (lens === "Transformation") {
    const steps = Array.isArray(code) ? code.map((s: any) => String(s?.expression ?? "")).join(" ") : ""
    return { how: AGGREGATE.test(steps) ? "Σ" : "ƒ", howFrom: "engine" }
  }
  return source === target ? { how: "=", howFrom: "name" } : { how: "?", howFrom: null }
}

export const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** Quoted or bare parts of `"db"."schema"."table"."col"` or `orders.col`. */
function idents(text: string): string[] {
  return [...text.matchAll(/"((?:[^"]|"")*)"|([^."]+)/g)].map((m) => (m[1] ?? m[2] ?? "").replace(/""/g, '"'))
}

// ---------------------------------------------------------------------------------------------
// Caches: engine results keyed by a hash of the SQL and the schema it was read against, so a
// recompiled manifest reuses every model whose SQL and parents' columns did not change.

const CACHE_LIMIT = 20_000
const lineageCache = new Map<string, any>()
const outputColumnsCache = new Map<string, string[]>()
const readsCache = new Map<string, Set<string> | null>()

function remember<T>(cache: Map<string, T>, key: string, make: () => T): T {
  const hit = cache.get(key)
  if (hit !== undefined) return hit
  const value = make()
  if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value!)
  cache.set(key, value)
  return value
}

const hash = (...parts: string[]) => createHash("sha1").update(parts.join("\0")).digest("hex")

/** Clears the engine result caches (tests). */
export function clearLineageCaches() {
  lineageCache.clear()
  outputColumnsCache.clear()
  readsCache.clear()
  writtenCache.clear()
}

// ---------------------------------------------------------------------------------------------
// Per-manifest lineage

const TRACED = new Set(["model", "snapshot"])

export class ProjectLineage {
  readonly nodes: Record<string, any>
  readonly sources: Record<string, any>
  /** Model and snapshot children of each node, from depends_on. */
  readonly children: Record<string, string[]> = {}
  private readonly columnMemo = new Map<string, { name: string; type: string }[]>()
  private readonly lineageMemo = new Map<string, ModelLineage>()
  private readonly settledMemo = new Map<string, Set<string> | undefined>()
  private readonly busy = new Set<string>()

  constructor(
    readonly manifest: any,
    readonly dialect: string,
    readonly projectDir: string | null,
  ) {
    this.nodes = manifest.nodes ?? {}
    this.sources = manifest.sources ?? {}
    for (const [id, node] of Object.entries<any>(this.nodes)) {
      if (!TRACED.has(node?.resource_type)) continue
      for (const parent of node.depends_on?.nodes ?? []) (this.children[parent] ??= []).push(id)
    }
  }

  node(id: string): any {
    return this.nodes[id] ?? this.sources[id]
  }

  traced(id: string): boolean {
    return TRACED.has(this.nodes[id]?.resource_type)
  }

  ephemeral(id: string): boolean {
    return this.nodes[id]?.config?.materialized === "ephemeral"
  }

  /** Parents with ephemeral ones replaced by their own parents. */
  parents(id: string): string[] {
    const out: string[] = []
    const queue = [...(this.node(id)?.depends_on?.nodes ?? [])]
    const seen = new Set<string>()
    while (queue.length) {
      const p = queue.shift()!
      if (seen.has(p)) continue
      seen.add(p)
      if (!this.node(p)) continue
      if (this.ephemeral(p)) queue.push(...(this.node(p).depends_on?.nodes ?? []))
      else out.push(p)
    }
    return out
  }

  /** Children, and the children reached through ephemeral children (they read this node inlined). */
  readers(id: string): string[] {
    const out: string[] = []
    const queue = [...(this.children[id] ?? [])]
    const seen = new Set<string>()
    while (queue.length) {
      const c = queue.shift()!
      if (seen.has(c)) continue
      seen.add(c)
      out.push(c)
      if (this.ephemeral(c)) queue.push(...(this.children[c] ?? []))
    }
    return out
  }

  /** Every model and snapshot downstream, at model level. */
  descendants(id: string): Set<string> {
    const seen = new Set<string>()
    const queue = [id]
    while (queue.length)
      for (const c of this.children[queue.shift()!] ?? []) if (!seen.has(c)) (seen.add(c), queue.push(c))
    return seen
  }

  /** The nodes that read this one directly. */
  childrenOf(id: string): string[] {
    return this.children[id] ?? []
  }

  /** The nodes this one reads directly, at model level. */
  parentsOf(id: string): string[] {
    return (this.node(id)?.depends_on?.nodes ?? []).filter((p: string) => !!this.node(p))
  }

  /** Every node upstream, at model level. */
  ancestors(id: string): Set<string> {
    const seen = new Set<string>()
    const queue = [id]
    while (queue.length)
      for (const p of this.node(queue.shift()!)?.depends_on?.nodes ?? [])
        if (this.node(p) && !seen.has(p)) (seen.add(p), queue.push(p))
    return seen
  }

  private relationKey(n: any): string {
    const name = n.resource_type === "source" ? n.identifier || n.name : n.alias || n.name
    return [n.database, n.schema, name]
      .filter((p) => typeof p === "string" && p !== "")
      .join(".")
      .toLowerCase()
  }

  sqlOf(id: string): string {
    const n = this.nodes[id]
    return String(n?.compiled_code || n?.compiled_sql || "")
  }

  private outputColumns(sql: string): string[] {
    return remember(outputColumnsCache, hash(this.dialect, sql), () => {
      try {
        return (core.extractOutputColumns(sql, this.dialect) as string[]).map(String)
      } catch {
        return []
      }
    })
  }

  /** Columns the SQL names anywhere (filters, joins, groupings included), lower-cased; null when the engine can't list them. */
  reads(id: string): Set<string> | null {
    const sql = this.sqlOf(id)
    if (!sql) return new Set()
    return remember(readsCache, hash(this.dialect, sql), () => {
      try {
        return new Set(
          ((core.extractMetadata(sql, this.dialect) as any).columns ?? []).map((c: string) => String(c).toLowerCase()),
        )
      } catch {
        return null
      }
    })
  }

  seedHeader(n: any): string[] {
    if (!this.projectDir || !n.original_file_path) return []
    try {
      const first = fs.readFileSync(path.join(this.projectDir, n.original_file_path), "utf8").split(/\r?\n/)[0] ?? ""
      return first.split(",").map((c) => c.trim().replace(/^"|"$/g, ""))
    } catch {
      return []
    }
  }

  /** A node's columns: documented, plus (models) its own lineage targets and SELECT list, (seeds) its CSV header. */
  columns(id: string): { name: string; type: string }[] {
    const memo = this.columnMemo.get(id)
    if (memo) return memo
    const n = this.node(id)
    const found = new Map<string, { name: string; type: string }>()
    const add = (name: unknown, type?: unknown) => {
      if (typeof name !== "string" || !name || name === "*") return
      const k = name.toLowerCase()
      const t = typeof type === "string" ? type : ""
      const had = found.get(k)
      if (!had || (!had.type && t)) found.set(k, { name: k, type: t })
    }
    for (const [k, c] of Object.entries<any>(n?.columns ?? {})) add(c?.name || k, c?.data_type || c?.type)
    if (n?.resource_type === "seed") for (const c of this.seedHeader(n)) add(c)
    if (this.traced(id) && !this.busy.has(id)) {
      // Names from the SQL that aren't the warehouse's: the engine's own name for an unaliased expression
      // (`_1`, `_col_1`), and the alias template a COLUMNS(...) item gives (`as "col_\0"`). A documented name is
      // kept as it is.
      const sql = this.sqlOf(id)
      const stripped = sql ? stripSql(sql, this.dialect) : ""
      const templates = columnsTemplates(stripped)
      const edges = this.lineage(id).edges
      // A name a parent column of the same name passes on (`select * from r` over r's real `_1`) is that column.
      const passed = new Set(edges.filter((e) => e.fromCol === e.to).map((e) => e.to))
      const real = (name: string) => !templates.has(name.toLowerCase()) && (passed.has(name) || !engineMade(name, stripped))
      for (const e of edges) if (real(e.to)) add(e.to)
      const outputs = sql ? this.outputColumns(sql).filter(real) : []
      for (const c of outputs) add(c)
      // DuckDB keeps a repeated output under a new name (`val`, `val_1`): a `select *` over it reads both. Only
      // the SELECT list decides the names; a documented `val_1` is that rename.
      if (this.dialect === "duckdb") for (const c of duckdbRepeats(outputs)) add(c)
    }
    const out = [...found.values()]
    this.columnMemo.set(id, out)
    return out
  }

  /** Parents (ephemeral ones expanded) for which the docs, a seed header and their own SQL give no column. */
  unknownParents(id: string): string[] {
    return this.parents(id).filter((p) => this.columns(p).length === 0)
  }

  /**
   * The node's columns, lower-cased, when nothing can be missing from them; undefined otherwise.
   * A model's are settled by a SELECT list with no `*`, no column named at run time (IDENTIFIER(),
   * COLUMNS()), no unaliased expression and no repeated name (the warehouse names or renames those), or,
   * with a `*`, by lineage that resolved over parents whose own columns are settled.
   * A seed's are its header, when it can be read; a source's are never settled.
   */
  settledColumns(id: string): Set<string> | undefined {
    if (this.settledMemo.has(id)) return this.settledMemo.get(id)
    this.settledMemo.set(id, undefined)
    const names = new Set(this.columns(id).map((c) => c.name))
    let settled = names.size > 0
    // A source's docs often list only some of its columns; a seed's header lists them all.
    if (settled && !this.traced(id))
      settled = this.node(id)?.resource_type === "seed" && this.seedHeader(this.node(id)).some((c) => c.trim() !== "")
    if (settled && this.traced(id)) {
      const sql = this.sqlOf(id)
      settled = !!sql && !/(?<![\w$])(?:identifier|columns)\s*\(/i.test(stripSql(sql, this.dialect)) && (selectsStar(sql, this.dialect)
        ? !this.lineage(id).unresolved && this.parents(id).every((p) => this.settledColumns(p) !== undefined) &&
          !this.renamesBesideStar(id, stripSql(sql, this.dialect))
        : namesItsOutputs(this.outputColumns(sql)))
    }
    const out = settled ? names : undefined
    this.settledMemo.set(id, out)
    return out
  }

  /**
   * Whether a SELECT list with a star, the outer one or one in a CTE or subquery, names an output twice or gives two
   * outputs one name (`select *, val as id`, `select f.*, f.id`, `select o.*, c.*` over a shared column): the warehouse
   * renames the repeat. A bare `*` brings every parent's columns; a qualified `t.*` brings the columns of the parent
   * `t` names (the parent itself, or the relation an alias names in FROM or JOIN). A qualifier that names no parent (a
   * CTE, a subquery) brings a name when the model passes a column of that name on unchanged from more sources than the
   * list's own bare references to it.
   */
  private renamesBesideStar(id: string, stripped: string): boolean {
    const parentColumns = new Set(this.parents(id).flatMap((p) => [...(this.settledColumns(p) ?? [])]))
    const unchanged = new Map<string, Set<string>>()
    for (const e of this.lineage(id).edges)
      if (e.how === "=" && e.fromCol === e.to) unchanged.set(e.to, (unchanged.get(e.to) ?? new Set()).add(`${e.from}|${e.fromCol}`))
    for (const { items, from } of everySelectList(stripped)) {
      const stars = items.map(starQualifier)
      if (stars.every((star) => star === null)) continue
      const names = items.map(itemName)
      const explicit = names.filter((name): name is string => !!name && name !== "*")
      if (new Set(explicit).size !== explicit.length) return true
      // What each star brings: every parent's columns, one parent's, or unknown.
      const brought = stars.flatMap((star): (Set<string> | undefined)[] => {
        if (star === null) return []
        if (star === "") return [parentColumns]
        const parent = this.qualifiedParent(id, star, from)
        return [parent ? this.settledColumns(parent) : undefined]
      })
      const known = brought.filter((set): set is Set<string> => !!set)
      if (explicit.some((name) => known.some((set) => set.has(name)))) return true
      for (const [i, a] of known.entries()) for (const b of known.slice(i + 1)) for (const name of a) if (b.has(name)) return true
      if (known.length < brought.length)
        for (const name of explicit)
          if ((unchanged.get(name)?.size ?? 0) > items.filter((item, i) => names[i] === name && BARE_REF.test(item)).length) return true
    }
    return false
  }

  /**
   * The parent a star's qualifier names, if one, read in the FROM clause of the star's own SELECT. An alias there in
   * FROM or JOIN names its relation (`from shop.main.orders o`) and hides a table of the same name, as in SQL; with no
   * such alias, a parent called that (its alias or name). A qualifier whose alias names two relations, or names no
   * parent, gives none.
   */
  private qualifiedParent(id: string, qualifier: string, scope: string): string | undefined {
    const part = `(?:${QUOTED}|[\\w$]+)`
    // The one parent a relation's parts name: its own name last, then its schema and database where written; two
    // parents of one name in different schemas stay apart.
    const parentOf = (parts: string[]): string | undefined => {
      const [name, schema, database] = [...parts].reverse()
      const lower = (value: unknown) => String(value ?? "").toLowerCase()
      const found = this.parents(id).filter((p) => {
        const n = this.node(p)
        return lower(n?.alias || n?.name) === name && (!schema || lower(n?.schema) === schema) && (!database || lower(n?.database) === database)
      })
      return found.length === 1 ? found[0] : undefined
    }
    const relation = new RegExp(`(?<![\\w$])(?:from|join)\\s+((?:${part}\\.)*${part})\\s+(?:as\\s+)?(${part})(?![\\w$.])`, "gi")
    const aliased = new Map<string, string[]>()
    for (const m of scope.matchAll(relation)) {
      if (NOT_ALIAS.test(m[2]!) || unquoteName(m[2]!) !== qualifier) continue
      const parts = [...m[1]!.matchAll(new RegExp(part, "g"))].map((p) => unquoteName(p[0]))
      aliased.set(parts.join("\0"), parts)
    }
    if (aliased.size) return aliased.size === 1 ? parentOf([...aliased.values()][0]!) : undefined
    return parentOf([qualifier])
  }

  lineage(id: string): ModelLineage {
    const memo = this.lineageMemo.get(id)
    if (memo) return memo
    this.busy.add(id)
    try {
      const result = this.computeLineage(id)
      this.lineageMemo.set(id, result)
      return result
    } finally {
      this.busy.delete(id)
    }
  }

  private computeLineage(id: string): ModelLineage {
    const raw = this.sqlOf(id)
    if (!raw) return { edges: [], unresolved: "no compiled SQL: run `dbt compile`", flags: [] }
    const sql = stripAggFilter(raw)
    const flags = shapeFlags(raw, this.dialect)
    if (sql !== raw) flags.push("filter_rewritten")
    if (hasNestedWith(sql, this.dialect)) {
      flags.push("nested_with")
      return { edges: [], unresolved: "a WITH nested inside a CTE: the engine's columns here are unreliable", flags }
    }

    const tables: Record<string, any> = {}
    const byKey: Record<string, string> = {}
    const parents = this.parents(id)
    for (const p of parents) {
      const pn = this.node(p)
      const k = this.relationKey(pn)
      byKey[k] = p
      const cols = this.columns(p)
      if (!cols.length) continue
      tables[k] = {
        ...(pn.database && { database: pn.database }),
        ...(pn.schema && { schema: pn.schema }),
        columns: cols,
      }
    }
    const schemaJson = JSON.stringify({ version: "1", tables })
    const result = remember(lineageCache, hash(this.dialect, sql, schemaJson), () => {
      try {
        const schema = Object.keys(tables).length ? core.Schema.fromJson(schemaJson) : undefined
        return JSON.parse(JSON.stringify(core.columnLineage(sql, this.dialect, schema)))
      } catch (e) {
        return { exception: String(e instanceof Error ? e.message : e).slice(0, 200) }
      }
    })
    if (result.exception) return { edges: [], unresolved: result.exception, flags }

    const edges: LineageEdge[] = []
    const seen = new Set<string>()
    const keyOf = (text: string): [string, string] => {
      const parts = idents(text)
      const col = parts.pop() ?? ""
      return [parts.join(".").toLowerCase(), col]
    }
    // The engine's edge order changes from process to process. A fixed order keeps the answer the same
    // between runs, and settles which of two entries for one edge is used.
    const ordered = (result.column_lineage ?? [])
      .map((e: any) => ({ e, key: [e?.source, e?.target, e?.lens_type, JSON.stringify(e?.lens_code)].join("\0") }))
      .sort((a: { key: string }, b: { key: string }) => compareText(a.key, b.key))
    for (const { e } of ordered) {
      const text = String(e?.source ?? "")
      let [k, col] = keyOf(text)
      // A column the schema doesn't list comes back as ""db"".""schema"".""table"".col.
      if (!byKey[k] && text.startsWith('""')) [k, col] = keyOf(text.replace(/""/g, '"'))
      const from = byKey[k]
      if (!from || !col) continue
      const fromCol = col.toLowerCase()
      const to = String(e.target ?? "").toLowerCase()
      if (!to) continue
      const dedupe = `${from}|${fromCol}|${to}`
      if (seen.has(dedupe)) continue
      seen.add(dedupe)
      edges.push({ from, fromCol, to, ...howOfEdge(e, fromCol, to) })
    }
    const names = warehouseNames(edges.map((e) => ({ source: `${e.from}|${e.fromCol}`, to: e.to })), stripSql(raw, this.dialect), this.dialect)
    for (let i = edges.length - 1; i >= 0; i--) {
      const name = names[i]
      if (name === null) edges.splice(i, 1)
      else edges[i]!.to = name!
    }
    const errors: unknown[] = Array.isArray(result.errors) ? result.errors : []
    const firstError = (): string => {
      const first: any = errors[0]
      return String(first?.message ?? first).slice(0, 200)
    }
    if (!edges.length && errors.length) return { edges, unresolved: firstError(), flags }
    if (!edges.length && parents.length)
      return {
        edges,
        unresolved: `reads ${parents.length} table${parents.length === 1 ? "" : "s"} but the engine traced no column (select * over columns it can't see?)`,
        flags,
      }
    return { edges, flags, ...(errors.length && { partial: firstError() }) }
  }
}

/**
 * The warehouse's names for edges the engine labels, given each edge's source and target (lower-cased): null drops the
 * edge. The engine names an unaliased expression twice: `_N`, as if the value passed through unchanged, and `_col_N`,
 * how unknown. The `_N` of a `_col_N` from the same source goes; the warehouse picks the real name. On Postgres and
 * Redshift a `_col_N` that is an unaliased cast of a column (`amount::numeric`) takes the column's name, unless that
 * source already reaches the name. A `_N` or `_col_N` a SELECT list writes (`amount as _1`) is the output's name.
 */
export function warehouseNames(edges: { source: string; to: string }[], stripped: string, dialect: string): (string | null)[] {
  const twins = new Set(edges.filter((e) => /^_col_\d+$/.test(e.to)).map((e) => `${e.source}|${e.to.slice(5)}`))
  const casts = dialect === "postgres" || dialect === "redshift"
  const items = casts ? selectItems(stripped) : []
  const out: (string | null)[] = edges.map((e) => (/^_\d+$/.test(e.to) && engineMade(e.to, stripped) && twins.has(`${e.source}|${e.to.slice(1)}`) ? null : e.to))
  for (const [i, e] of edges.entries()) {
    const n = casts && out[i] !== null && engineMade(e.to, stripped) ? /^_col_(\d+)$/.exec(e.to)?.[1] : undefined
    const name = n === undefined ? null : castColumn(items[Number(n)] ?? "")
    if (name && !edges.some((o, j) => o.source === e.source && out[j] === name)) out[i] = name
  }
  return out
}

function howOfEdge(e: any, fromCol: string, to: string) {
  return howOf(e?.lens_type, e?.lens_code, fromCol, to)
}

/**
 * Why a model can't have the column, when its columns are settled and don't include it (any case);
 * undefined when it has it or its columns may be incomplete.
 */
export function missingColumn(p: ProjectLineage, id: string, column: string): string | undefined {
  const settled = p.settledColumns(id)
  if (!settled || settled.has(column.toLowerCase())) return undefined
  const names = [...settled].sort(compareText)
  const shown = names.length > 12 ? `${names.slice(0, 12).join(", ")} and ${names.length - 12} more` : names.join(", ")
  return `${String(p.node(id)?.name ?? id)} has no column ${column}; its columns are ${shown}`
}

const projects = new WeakMap<object, Map<string, ProjectLineage>>()

export function projectLineage(manifestPath: string, dialect?: string): ProjectLineage {
  const manifest = loadRawManifest(manifestPath)
  if (!manifest) throw new Error(`Manifest not found at ${manifestPath}`)
  const d = dialect || detectDialect(manifest)
  let byDialect = projects.get(manifest)
  if (!byDialect) projects.set(manifest, (byDialect = new Map()))
  let p = byDialect.get(d)
  if (!p) {
    const target = path.dirname(path.resolve(manifestPath))
    byDialect.set(d, (p = new ProjectLineage(manifest, d, path.dirname(target))))
  }
  return p
}
