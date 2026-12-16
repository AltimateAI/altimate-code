import YAML from "yaml"
import { makeFinding, normalizeRuleId, type Finding } from "./finding"
import type { ChangedFile } from "./diff-filter"
import { capabilityFor } from "./adapter-capabilities"
import { codeSpan } from "./format"

/**
 * dbt incremental, table-replace and snapshot semantics. These rules follow
 * dbt-core behavior, which is the same on every adapter; where the outcome
 * depends on the adapter (atomic table replace) they read
 * the capability table and stay silent for adapters it doesn't cover.
 *
 * Config comes from the manifest (dbt_project.yml + yml + inline, merged by
 * dbt) overlaid by the head's inline `{{ config() }}` (inline wins in dbt, and
 * the manifest may predate the PR). Change detection compares the inline
 * config of the two sides; an inline value that moved to yml with the same
 * value (per the manifest) is not a change.
 *
 * All findings are advisory (`dbt-semantics` evidence → catalog origin).
 */

// ---------------------------------------------------------------------------
// Inline config parsing
// ---------------------------------------------------------------------------

/** Text with `--` and block comments blanked, same length. Quoted strings and
 *  quoted identifiers are skipped first, so `'x--y'` is not a comment. */
function blankComments(sql: string): string {
  let out = ""
  let i = 0
  while (i < sql.length) {
    const c = sql[i]
    if (c === "'" || c === '"' || c === "`") {
      // A doubled quote inside a string is an escaped quote.
      let j = i + 1
      while (j < sql.length && !(sql[j] === c && sql[j + 1] !== c)) j += sql[j] === c ? 2 : 1
      out += sql.slice(i, j + 1)
      i = j + 1
    } else if (c === "-" && sql[i + 1] === "-") {
      const end = sql.indexOf("\n", i)
      const stop = end < 0 ? sql.length : end
      out += " ".repeat(stop - i)
      i = stop
    } else if (c === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2)
      const stop = end < 0 ? sql.length : end + 2
      out += sql.slice(i, stop).replace(/[^\n]/g, " ")
      i = stop
    } else {
      out += c
      i++
    }
  }
  return out
}

/** Jinja comments (`{# … #}`) blanked: a commented-out `config()` sets nothing. */
const stripJinjaComments = (sql: string) => sql.replace(/\{#[\s\S]*?#\}/g, " ")

/** Index of the bracket closing the one at `open`, skipping quoted strings. */
function closing(s: string, open: number): number {
  const pairs: Record<string, string> = { "(": ")", "[": "]", "{": "}" }
  const stack: string[] = []
  let quote: string | null = null
  for (let i = open; i < s.length; i++) {
    const c = s[i]
    if (quote) {
      if (c === "\\") i++
      else if (c === quote) quote = null
      continue
    }
    if (c === "'" || c === '"') quote = c
    else if (pairs[c]) stack.push(pairs[c])
    else if (c === stack.at(-1)) {
      stack.pop()
      if (!stack.length) return i
    }
  }
  return -1
}

/** Split on commas at nesting depth 0, outside quotes. */
export function topLevelSplit(s: string): string[] {
  const out: string[] = []
  let depth = 0
  let quote: string | null = null
  let start = 0
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (quote) {
      if (c === "\\") i++
      else if (c === quote) quote = null
      continue
    }
    if (c === "'" || c === '"') quote = c
    else if ("([{".includes(c)) depth++
    else if (")]}".includes(c)) depth--
    else if (c === "," && depth === 0) {
      out.push(s.slice(start, i))
      start = i + 1
    }
  }
  out.push(s.slice(start))
  return out
}

/** `key → raw value text` from every `{{ config(...) }}` in the SQL. */
export function inlineConfig(sql: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!sql) return out
  sql = stripJinjaComments(sql)
  for (const m of sql.matchAll(/\{\{-?\s*config\s*\(/g)) {
    const open = m.index! + m[0].length - 1
    const close = closing(sql, open)
    if (close < 0) continue
    for (const part of topLevelSplit(sql.slice(open + 1, close))) {
      // The value is the rest, trimmed (a lazy match against `\s*$` is quadratic in a long value).
      const kv = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(part)
      if (kv) out[kv[1]] = part.slice(kv[0].length).trim()
    }
  }
  return out
}

const unquote = (v: string) => v.trim().replace(/^['"]|['"]$/g, "")

/** An inline config value (Jinja/Python literal text) as data, so it compares
 *  with the manifest's parsed value; unparseable text stays a string. */
function inlineValue(raw: string): unknown {
  // A trailing comma (`['a', 'b',]`) is legal in Jinja and Python, not in JSON.
  const t = raw.trim().replace(/,(\s*[\]}])/g, "$1")
  try {
    return JSON.parse(
      t.replace(/'/g, '"').replace(/\bTrue\b/g, "true").replace(/\bFalse\b/g, "false").replace(/\bNone\b/g, "null"),
    )
  } catch {
    // Not a literal (a `var()` inside, say): compare its text without the
    // whitespace outside quotes, in one quote style.
    return unquote(t.replace(/('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")|\s+/g, (m, q) => q ?? "").replace(/"/g, "'"))
  }
}

/** Canonical, case-insensitive form of a config value (object keys sorted). */
function canonValue(v: unknown): string {
  // `10` and `'10'` are the same config value.
  if (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v.trim())) return JSON.stringify(Number(v))
  if (v === null || typeof v !== "object") return JSON.stringify(typeof v === "string" ? v.toLowerCase() : v) ?? "null"
  if (Array.isArray(v)) return "[" + v.map(canonValue).join(",") + "]"
  const o = v as Record<string, unknown>
  return "{" + Object.keys(o).filter((k) => o[k] !== undefined && o[k] !== null).sort().map((k) => `${JSON.stringify(k)}:${canonValue(o[k])}`).join(",") + "}"
}

/** Keys whose list value is a set: `check_cols=['a','b']` equals `['b','a']`. */
const SET_KEYS = new Set(["check_cols"])

/**
 * Canonical form of a config value for change detection: dict key order and
 * case ignored, a scalar equal to its one-element list (`'d'` = `['d']`), and
 * the set-valued keys compared as sets.
 */
function canonConfig(key: string, v: unknown): string {
  const list = Array.isArray(v) && v.length === 1 ? v[0] : v
  if (Array.isArray(list) && SET_KEYS.has(key)) return "[" + list.map(canonValue).sort().join(",") + "]"
  return canonValue(list)
}

/**
 * Whether the effective value of `key` changed between the two sides' inline
 * config. An inline value removed while the (head) manifest carries the same
 * value moved to yml or `dbt_project.yml`: unchanged. A value only the new side
 * sets inline can't be compared without the base's effective config, so it is
 * not reported.
 */
function inlineConfigChanged(
  key: string,
  before: Record<string, string>,
  after: Record<string, string>,
  manifest?: Record<string, unknown>,
): boolean {
  const o = before[key]
  const n = after[key]
  if (o === undefined) return false
  if (n !== undefined) return canonConfig(key, inlineValue(o)) !== canonConfig(key, inlineValue(n))
  const m = manifest?.[key]
  return m === undefined || m === null || canonConfig(key, inlineValue(o)) !== canonConfig(key, m)
}

function asList(v: unknown): string[] | undefined {
  if (v === undefined || v === null) return undefined
  if (Array.isArray(v)) return v.map((x) => String(x).toLowerCase())
  const s = String(v).trim()
  if (s.startsWith("[")) return [...s.matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1].toLowerCase())
  return [unquote(s).toLowerCase()]
}

export interface ModelSemantics {
  materialized?: string
  strategy?: string
  uniqueKey?: string[]
  onSchemaChange?: string
  contractEnforced?: boolean
  onTableExists?: string
}

/** Effective config: manifest `config` overlaid by the inline `{{ config() }}`. */
export function modelSemantics(inline: Record<string, string>, manifest?: Record<string, unknown>): ModelSemantics {
  const m = manifest ?? {}
  const str = (k: string) => (inline[k] !== undefined ? unquote(inline[k]).toLowerCase() : typeof m[k] === "string" ? (m[k] as string).toLowerCase() : undefined)
  const contractInline = inline.contract !== undefined ? /['"]?enforced['"]?\s*:\s*true/i.test(inline.contract) : undefined
  const contractManifest = (m.contract as { enforced?: boolean } | undefined)?.enforced
  return {
    materialized: str("materialized"),
    strategy: str("incremental_strategy"),
    uniqueKey: asList(inline.unique_key ?? m.unique_key),
    onSchemaChange: str("on_schema_change"),
    contractEnforced: contractInline ?? contractManifest,
    onTableExists: str("on_table_exists"),
  }
}

/** The SQL with config blocks, comments and whitespace removed: what the model computes. */
export function modelBody(sql: string): string {
  let s = blankComments(stripJinjaComments(sql))
  for (;;) {
    const m = /\{\{-?\s*config\s*\(/.exec(s)
    if (!m) break
    const close = closing(s, m.index + m[0].length - 1)
    const end = close < 0 ? -1 : s.indexOf("}}", close)
    if (end < 0) break
    s = s.slice(0, m.index) + s.slice(end + 2)
  }
  // Lowercase everything but string literals: `'paid'` → `'PAID'` is a change.
  return s
    .replace(/\s+/g, " ")
    .trim()
    .split(/('(?:[^']|'')*')/)
    .map((part, k) => (k % 2 ? part : part.toLowerCase()))
    .join("")
}

/** The body as a token stream, so formatting (spaces, line breaks, case) never counts as a change. */
export function bodyTokens(sql: string): string {
  return (modelBody(sql).match(/[a-z0-9_$]+|'(?:[^']|'')*'|[^\s\w]/gi) ?? []).join(" ")
}

const CLAUSE_END = /^(group\s+by|order\s+by|select|union|limit|qualify|window|from|join|left|right|inner|full|cross|where|having|on|\{%)\b/i

/**
 * The predicates inside a block: `where`/`having`/`on` clauses, or the whole
 * block when it is a bare predicate fragment (`and updated_at > …`). Select
 * lists and CTE bodies in the block are not filters.
 */
function predicates(block: string): string[] {
  const s = modelBody(block)
  if (/^(and|or|where|having|on)\b/.test(s)) return [s]
  const out: string[] = []
  for (const m of s.matchAll(/\b(where|having|on)\b/g)) {
    let depth = 0
    let i = (m.index ?? 0) + m[0].length
    const start = i
    for (; i < s.length; i++) {
      if (s[i] === "(") depth++
      else if (s[i] === ")") { if (depth === 0) break; depth-- }
      else if (depth === 0 && /\s/.test(s[i - 1] ?? " ") && CLAUSE_END.test(s.slice(i, i + 12))) break
    }
    out.push(m[1] + " " + s.slice(start, i).trim())
  }
  return out
}

/** The predicates of the `{% if is_incremental() %}` branch(es): what each incremental run picks up. */
export function incrementalFilter(sql: string): string {
  const blocks = [...sql.matchAll(/\{%-?\s*if\s+is_incremental\(\)[^%]*-?%\}([\s\S]*?)\{%-?\s*endif\s*-?%\}/gi)].map(
    (m) => m[1].split(/\{%-?\s*(?:else|elif)\b/i)[0],
  )
  return blocks.flatMap((b) => predicates(b).map((p) => bodyTokens(p))).join(" | ")
}

/**
 * Columns compared to one of the named vars: the slice one run processes. Only
 * vars the project lists (`incrementalSliceVars`) count, so a filter like
 * `currency = '{{ var("reporting_currency") }}'` is not mistaken for a slice.
 */
export function varScopedColumns(sql: string, sliceVars: string[]): string[] {
  if (!sliceVars.length) return []
  const names = new Set(sliceVars.map((v) => v.toLowerCase()))
  const out = new Set<string>()
  const re = /(?:\b[A-Za-z_][\w]*\.)?\b([A-Za-z_][\w]*)\s*(?:=|\bin\b)\s*\(?\s*['"]?\{\{\s*var\s*\(\s*['"]([^'"]+)['"]/gi
  for (const m of modelBody(sql).matchAll(re)) if (names.has(m[2].toLowerCase())) out.add(m[1].toLowerCase())
  return [...out]
}

/**
 * PR text that mentions a plan. The text is not parsed ("No backfill needed"
 * mentions one too), so a match never removes a warning: it lowers it to a
 * suggestion that asks to confirm the plan, unless the project blocks on the
 * rule. The history-plan suggestion asks for a plan, so a named one answers it.
 */
const PLAN_RE = /full[- _]?refresh|backfill|forward[- ]only|rebuild|re-?run (the )?history|history (is|stays|will)/i
const FULL_REFRESH_RE = /full[- _]?refresh/i
const CONFIRM_PLAN = " The PR text mentions a plan for history: confirm it covers this change."

/** Whether the rubric's `blockingRules` names `rule`: PR text never weakens such a rule. */
const blocks = (rule: string, blockingRules: string[] = []) =>
  blockingRules.some((r) => normalizeRuleId(r) === normalizeRuleId(rule))
const CONFIRM_FULL_REFRESH = " The PR text mentions a full refresh: confirm it is planned for the deploy."

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

export interface IncrementalInput {
  file: ChangedFile
  model: string
  newSql: string
  oldSql?: string
  /** The model's `config` from the manifest, when it is there. */
  manifestConfig?: Record<string, unknown>
  /** Added diff lines (raw). */
  added: string[]
  dialect: string
  dialectKnown: boolean
  /** PR title + description; empty outside a PR run. */
  prText: string
  /** Exposures (readers outside dbt) depend on this model. */
  hasExposures: boolean
  /** Vars that select the slice one run processes (`incrementalSliceVars`); empty = rule off. */
  sliceVars: string[]
  /** Output columns added/removed by the change; `unknown` when either side's
   *  column list could not be listed, so nothing can be said about columns. */
  columnDelta: () => { added: string[]; removed: string[]; unknown: boolean }
  /** The head's output column names (lowercased); undefined when not listed. */
  outputColumns: () => string[] | undefined
  /** Lists the model as not fully verified (kind `abstained`). */
  abstain: (reason: string) => void
  /** The rubric's `blockingRules`. */
  blockingRules?: string[]
}

/** A name from the repository (model, column, yml entry) as a code span that a
 *  backtick, `@`, `#` or a control character inside cannot break out of. */
const inlineCode = (x: string) => codeSpan(x.replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim())
const ticks = (xs: string[]) => xs.map(inlineCode).join(", ")
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/

function finding(
  input: { file: ChangedFile; model: string },
  rule: string,
  severity: Finding["severity"],
  category: Finding["category"],
  title: string,
  body: string,
  /** The raw added line the rule matched, when it matches one. */
  line?: string,
): Finding {
  // A plain identifier stays bare (the summary drops the `model: ` prefix);
  // any other name, such as a yml snapshot's free-text `name`, is a code span.
  const plain = IDENT.test(input.model)
  return makeFinding({
    severity,
    category,
    // Backticks become `'`, so no nested fence is left for later rendering to mis-pair.
    title: `${plain ? input.model : inlineCode(input.model.replace(/`/g, "'"))}: ${title}`,
    body,
    file: input.file.path,
    model: plain ? input.model : undefined,
    confidence: "high",
    evidence: { tool: "dbt-semantics", result: line === undefined ? { rule } : { rule, line } },
    ruleKey: `${category}:${rule}`,
  })
}

/** The select item that ends at `end` (exclusive): back to a comma, an open
 *  parenthesis or `select` at the same depth, skipping quoted text. */
function itemBefore(body: string, end: number): string {
  let depth = 0
  let i = end - 1
  for (; i >= 0; i--) {
    const c = body[i]
    if (c === "'" || c === '"') {
      const open = body.lastIndexOf(c, i - 1)
      if (open < 0) break
      i = open
    } else if (c === ")") depth++
    else if (c === "(") {
      if (!depth) break
      depth--
    } else if (c === "," && !depth) break
    else if (!depth && /(^|[^\w$])select$/.test(body.slice(Math.max(0, i - 6), i + 1))) break
  }
  return body.slice(i + 1, end).trim().replace(/^(distinct|all)\s+/, "")
}

/**
 * Whether the model computes `key` rather than passing a column through: an
 * expression entry, or `key` aliased from any select item other than
 * `[qualifier.]column` (a concatenation, a `case`, a function, a macro).
 */
function computedKey(sql: string, key: string): boolean {
  if (!IDENT.test(key)) return true
  const body = modelBody(sql)
  const column = /^"?[a-z_][\w$]*"?(\."?[a-z_][\w$]*"?)*$/
  for (const m of body.matchAll(new RegExp(`\\s+as\\s+"?${key}"?(?![\\w$])`, "g")))
    if (!column.test(itemBefore(body, m.index))) return true
  // An alias without `as` (`a || b order_sk`): the item ends in the key, at a
  // comma, `from` or the end, after something that is not a qualifier dot.
  for (const m of body.matchAll(new RegExp(`(?<=[\\w$)'"\\]])\\s+"?${key}"?(?=\\s*(,|\\bfrom\\b|$))`, "g"))) {
    const item = itemBefore(body, m.index)
    if (item && !/\bas$/.test(item) && !column.test(item)) return true
  }
  return false
}

export async function incrementalFindings(input: IncrementalInput): Promise<Finding[]> {
  const inlineNew = inlineConfig(input.newSql)
  const inlineOld = inlineConfig(input.oldSql)
  const cfg = modelSemantics(inlineNew, input.manifestConfig)
  const isNew = input.file.status === "added"
  const addedText = input.added.join("\n")
  const addedLine = (re: RegExp) => input.added.find((l) => re.test(l))
  const out: Finding[] = []
  const cap = input.dialectKnown ? capabilityFor(input.dialect) : undefined

  if (cfg.materialized === "incremental") {
    const logicChanged = !isNew && !!input.oldSql && bodyTokens(input.oldSql) !== bodyTokens(input.newSql)
    // The column delta, read once; a side whose columns could not be listed
    // lists the model as not fully verified instead of guessing.
    let delta: ReturnType<IncrementalInput["columnDelta"]> | undefined
    const columns = () => {
      if (!delta) {
        delta = input.columnDelta()
        if (delta.unknown)
          input.abstain(
            "the model's output columns could not be listed (a `*`, an unnamed expression or SQL the parser does not follow), so the incremental column rules were not checked",
          )
      }
      return delta.unknown ? { added: [], removed: [] } : delta
    }
    const onFail = cfg.onSchemaChange === "fail"

    // History diverges from new rows when the incremental filter changes or a
    // column is added. Formatting-only edits never count. Under
    // `on_schema_change='fail'` column changes have their own finding below,
    // so only a filter change is reported here.
    if (logicChanged && !PLAN_RE.test(input.prText)) {
      const filterChanged = incrementalFilter(input.oldSql!) !== incrementalFilter(input.newSql)
      const added = onFail ? [] : columns().added
      if (filterChanged || added.length) {
        const one = added.length === 1
        const newCols = !added.length
          ? ""
          : !cfg.onSchemaChange || cfg.onSchemaChange === "ignore"
            ? `${ticks(added)} ${one ? "is" : "are"} new: with \`on_schema_change='ignore'\`${cfg.onSchemaChange ? "" : " (the default)"}, ` +
              `incremental runs don't add ${one ? "it" : "them"} to the existing table, so ${one ? "it appears" : "they appear"} only after a \`--full-refresh\`.`
            : `${ticks(added)} ${one ? "is" : "are"} new: rows built before this change get NULL unless backfilled.`
        const why = [
          newCols,
          filterChanged ? "The `is_incremental()` filter changed, so what a run picks up differs from what is already loaded." : "",
        ].filter(Boolean).join(" ")
        out.push(
          finding(input, "incremental-history-plan", "suggestion", "materialization", "incremental change without a plan for existing rows",
            `${why} Say in the PR how history is handled: \`--full-refresh\` on deploy, a backfill of the affected range, or that the change is forward-only.`),
        )
      }
    }

    if (!isNew && inlineConfigChanged("partition_by", inlineOld, inlineNew, input.manifestConfig))
      out.push(
        finding(input, "incremental-partition-change", "warning", "materialization", "`partition_by` changed on an incremental model",
          "Incremental runs don't rebuild the existing table: depending on the adapter, the next incremental run fails or the table keeps its old partitioning. Run `--full-refresh` on deploy.",
          // The `partition_by` key, else an added line inside its value.
          addedLine(/\bpartition_by\b/) ??
            input.added.find((l) => /\w{2}/.test(l) && (inlineNew.partition_by ?? "").includes(l.trim()))),
      )

    // A full refresh rebuilds the table, so the first run can't fail: PR text
    // mentioning one lowers the finding to a suggestion (not a blocking rule).
    if (onFail && logicChanged) {
      const { added, removed } = columns()
      if (added.length || removed.length) {
        const what = [added.length ? `adds ${ticks(added)}` : "", removed.length ? `removes ${ticks(removed)}` : ""].filter(Boolean).join(" and ")
        const mentioned = FULL_REFRESH_RE.test(input.prText) && !blocks("on-schema-change-fail", input.blockingRules)
        out.push(
          finding(input, "on-schema-change-fail", mentioned ? "suggestion" : "warning", "materialization", "`on_schema_change='fail'` with changed columns",
            `This change ${what}, and \`on_schema_change='fail'\` stops the first incremental run after merge. ` +
              "Run `--full-refresh` on deploy, or use `append_new_columns` / `sync_all_columns`." + (mentioned ? CONFIRM_FULL_REFRESH : "")),
        )
      }
    }

    // A per-slice run (filtered by a var) whose key doesn't contain the slice
    // column. No strategy with a `unique_key` runs the adapter's default.
    const strategy = cfg.strategy ?? (cfg.uniqueKey?.length ? cap?.keyedDefaultStrategy : undefined)
    if ((strategy === "delete+insert" || strategy === "merge") && cfg.uniqueKey?.length &&
        (isNew || /unique_key|incremental_strategy|var\s*\(/i.test(addedText))) {
      const missing = varScopedColumns(input.newSql, input.sliceVars).filter((c) => !cfg.uniqueKey!.includes(c))
      if (missing.length) {
        const effect = strategy === "delete+insert" ? "deletes" : "overwrites"
        // Only a key made of columns the model passes through is known not to
        // cover the slice; a computed or unlisted key (a hash, an expression, a
        // column from upstream) may already include it.
        const outputs = input.outputColumns()
        const plain = !!outputs && cfg.uniqueKey.every((k) => outputs.includes(k) && !computedKey(input.newSql, k))
        out.push(
          !plain
            ? finding(input, "unique-key-missing-slice-column", "suggestion", "dedup", `\`unique_key\` may not include ${ticks(missing)}`,
                `Each run processes the slice selected by ${ticks(missing)} (a \`var()\` filter), and \`unique_key\` is ${ticks(cfg.uniqueKey)}, ` +
                  `which is not a column the model passes through, so whether it covers ${ticks(missing)} could not be told. If it doesn't, a run for one slice ${effect} ` +
                  `other slices' rows that share a key; add ${ticks(missing)} to \`unique_key\`.`,
                addedLine(/\bunique_key\b/))
            : finding(input, "unique-key-missing-slice-column", "warning", "dedup", `\`unique_key\` doesn't include ${ticks(missing)}`,
                `Each run processes the slice selected by ${ticks(missing)} (a \`var()\` filter), but \`unique_key\` is ${ticks(cfg.uniqueKey)}. ` +
                  `A run for one slice ${effect} other slices' rows that share a key. Add ${ticks(missing)} to \`unique_key\`.`,
                addedLine(/\bunique_key\b/)),
        )
      }
    }
  }

  // Non-atomic table rebuild on an adapter that runs create-then-insert or drop-then-create.
  const gap =
    cfg.materialized === "table" && cap?.contractTableReplaceAtomic === false
      ? cfg.onTableExists === "drop"
        ? "drops the table and then builds it, so it doesn't exist during each build"
        : cfg.onTableExists === "replace" && cfg.contractEnforced
          ? "runs `create or replace table` and then `insert` as two statements (enforced contract), so readers see an empty table during each build"
          : undefined
      : undefined
  if (gap && (isNew || /contract|on_table_exists|materialized/i.test(addedText)))
    out.push(
      finding(input, "non-atomic-table-replace", "suggestion", "materialization", "table is unavailable while it rebuilds",
        `On ${input.dialect}, ${inlineCode(`on_table_exists='${cfg.onTableExists}'`)} ${gap}. ` +
          `Readers outside dbt${input.hasExposures ? " (this model has exposures)" : ""} can hit that window; ` +
          "`on_table_exists='rename'` swaps the table in at the end.",
        addedLine(/on_table_exists|contract|materialized/i)),
    )

  return out
}

const TRACKING_BODY =
  "Changing what an existing snapshot compares can version every row on the next run (a column new to the snapshot compares " +
  "NULL with its value), recording history that never happened. Check on a copy first, or start a new snapshot table."

/**
 * Snapshot definitions: a changed `check_cols`/strategy, or a changed SELECT on
 * an existing `check` snapshot. A `timestamp` snapshot versions a row only when
 * its `updated_at` moves, so a query change there is not reported; neither is
 * one whose strategy can't be read.
 */
export function snapshotFindings(input: {
  file: ChangedFile
  model: string
  newSql: string
  oldSql?: string
  prText: string
  /** The snapshot's `config` from the manifest, to tell a move to yml from a change. */
  manifestConfig?: Record<string, unknown>
  /** The rubric's `blockingRules`. */
  blockingRules?: string[]
}): Finding[] {
  if (input.file.status === "added" || !input.oldSql) return []
  const before = inlineConfig(input.oldSql)
  const after = inlineConfig(input.newSql)
  const out: Finding[] = []
  const changed = ["check_cols", "strategy"].filter((k) => inlineConfigChanged(k, before, after, input.manifestConfig))
  const strategy = (after.strategy !== undefined ? unquote(after.strategy) : String(input.manifestConfig?.strategy ?? "")).toLowerCase()
  if (changed.length)
    out.push(
      finding(input, "snapshot-tracking-change", "warning", "materialization", `snapshot ${changed.map(inlineCode).join(" and ")} changed`, TRACKING_BODY),
    )
  else if (strategy === "check" && bodyTokens(input.oldSql) !== bodyTokens(input.newSql)) {
    const mentioned = PLAN_RE.test(input.prText) && !blocks("snapshot-logic-no-plan", input.blockingRules)
    out.push(
      finding(input, "snapshot-logic-no-plan", mentioned ? "suggestion" : "warning", "materialization",
        mentioned ? "snapshot query changed: confirm the plan for history" : "snapshot query changed without a plan for history",
        "This is a `check` snapshot: rows already captured keep the old query's values, and the next run versions every row whose checked " +
          "columns the new query computes differently. Say in the PR how history is handled (backfill, a new snapshot, or accepted as forward-only)." +
          (mentioned ? CONFIRM_PLAN : "")),
    )
  }
  return out
}

/** Reason recorded when a changed yml with snapshots could not be parsed. */
const YML_UNPARSED = "the YAML could not be parsed, so its snapshot configs (`check_cols`, `strategy`) were not checked"

/**
 * dbt 1.9+ snapshots defined in yml (`snapshots:` with `config.check_cols`/`strategy`).
 * A side that declares `snapshots:` but does not parse is reported through
 * `abstain` (not fully verified) instead of read as "nothing changed".
 */
export function snapshotYmlFindings(
  file: ChangedFile,
  oldContent: string | undefined,
  newContent: string | undefined,
  abstain: (reason: string) => void = () => {},
): Finding[] {
  if (file.status === "added" || file.status === "deleted" || !oldContent || !newContent) return []
  let unparsed = false
  const configs = (text: string) => {
    const out = new Map<string, Record<string, unknown>>()
    let doc: unknown
    try {
      doc = YAML.parse(text)
    } catch {
      if (/^snapshots\s*:/m.test(text)) unparsed = true
      return out
    }
    const list = (doc as { snapshots?: unknown })?.snapshots
    if (!Array.isArray(list)) return out
    for (const snap of list)
      if (snap && typeof snap === "object" && typeof (snap as any).name === "string")
        out.set((snap as any).name, ((snap as any).config ?? {}) as Record<string, unknown>)
    return out
  }
  const before = configs(oldContent)
  const after = configs(newContent)
  if (unparsed) {
    abstain(YML_UNPARSED)
    return []
  }
  const out: Finding[] = []
  for (const [name, cfg] of after) {
    const prev = before.get(name)
    if (!prev) continue
    const changed = ["check_cols", "strategy"].filter(
      (k) => prev[k] !== undefined && canonConfig(k, prev[k]) !== canonConfig(k, cfg[k]),
    )
    if (changed.length)
      out.push(
        finding({ file, model: name }, "snapshot-tracking-change", "warning", "materialization",
          `snapshot ${changed.map(inlineCode).join(" and ")} changed`, TRACKING_BODY),
      )
  }
  return out
}
