// Differential tests for the hand-written quote and parenthesis scanners rewritten in the last
// round (macro signatures in project-rules.ts, `wrapsColumn` in dbt-patterns.ts): each runs
// against its previous implementation (copied below as it was) over a corpus of tricky inputs.
// A difference is allowed only where the corpus says the previous answer was wrong.
import { describe, expect, test } from "bun:test"
import { jinjaFindings, signatures } from "../../src/altimate/review/project-rules"
import { wrapsColumn } from "../../src/altimate/review/dbt-patterns"
import { parenBody } from "../../src/altimate/review/rule-catalog"
import type { ChangedFile } from "../../src/altimate/review/diff-filter"

// --- previous implementations ------------------------------------------------------------------

/** project-rules.ts `macroSignatures` before the rewrite. */
const oldMacroSignatures = (sql: string) => {
  const out = new Map<string, string[]>()
  for (const m of sql.matchAll(/\{%-?\s*macro\s+([\w.]+)\s*\(([^)]*)\)/g))
    out.set(m[1], m[2].split(",").map((p) => p.split("=")[0].trim()).filter(Boolean))
  return out
}

/** project-rules.ts `signatures` before the rewrite (parameter names and line range). */
function oldSignatures(text: string) {
  const out = new Map<string, { params: string[]; last: number }>()
  for (const m of text.matchAll(/\{%-?\s*(macro|test)\s+([\w.]+)\s*\(/g)) {
    const open = m.index! + m[0].length - 1
    const body = parenBody(text, open)
    const params: string[] = []
    let depth = 0
    let cur = ""
    for (const ch of body + ",") {
      if ("([{".includes(ch)) depth++
      else if (")]}".includes(ch)) depth--
      if (ch === "," && depth === 0) {
        const name = /^\s*(\w+)/.exec(cur)?.[1]
        if (name) params.push(name)
        cur = ""
      } else cur += ch
    }
    const first = text.slice(0, m.index).split("\n").length
    out.set(m[2], { params, last: first + (m[0] + body).split("\n").length - 1 })
  }
  return out
}

const OLD_NOT_COLUMN = new Set([
  "year", "month", "day", "week", "quarter", "hour", "minute", "second", "epoch", "dow", "doy", "from", "as", "date", "timestamp",
  "timestamp_ntz", "timestamp_tz", "datetime", "time", "boolean", "bool", "int", "integer", "bigint", "smallint", "numeric", "decimal",
  "float", "double", "real", "varchar", "char", "string", "text", "current_date", "current_timestamp", "now", "null", "true", "false",
  "interval", "with", "zone", "at", "precision",
])

/** dbt-patterns.ts `wrapsColumn` before the rewrite. */
function oldWrapsColumn(line: string): boolean {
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
    const args = s.slice(start, i - 1)
    const idents = [...args.matchAll(/(?<![\w.'])([a-z_][\w]*(?:\.[a-z_][\w]*)*)(?!\s*\()/gi)].map((x) => x[1].toLowerCase())
    if (idents.some((x) => !OLD_NOT_COLUMN.has(x.split(".").pop()!))) return true
  }
  return false
}

// --- macro signatures --------------------------------------------------------------------------

/** [signature, expected parameter names, whether the previous parser got them right]. */
const SIGNATURES: Array<[string, string[], boolean]> = [
  ["{% macro demo(a, label='it\\'s', b=1) %}", ["a", "label", "b"], true],
  ['{% macro demo(a, s="say \\"hi\\", ok", b) %}', ["a", "s", "b"], false],
  ["{% macro demo(a, re='\\\\', b) %}", ["a", "re", "b"], true],
  ["{% macro demo(a, s='it''s, ok', b) %}", ["a", "s", "b"], false],
  ["{% macro demo(a, sep=')', b=1) %}", ["a", "sep", "b"], false],
  ["{% macro demo(a, cols='x,y', b) %}", ["a", "cols", "b"], false],
  ["{% macro demo(a, d=fn(1, 2), b=[1, 2]) %}", ["a", "d", "b"], true],
  ["{% macro demo(a, d=var('x', 'y'), b=none) %}", ["a", "d", "b"], true],
  ["{% macro demo(a, d={'k': 'v, w'}, b) %}", ["a", "d", "b"], true],
  ["{%- macro demo(\n    a,\n    b='--x, y',\n    c=adapter.quote('z')\n) -%}", ["a", "b", "c"], false],
  ["{% macro demo() %}", [], true],
  ["{% macro demo(a, s='é, ü', b) %}", ["a", "s", "b"], true],
  ["{% test t(model, column_name, values=['a', 'b']) %}", ["model", "column_name", "values"], true],
  ["{% macro demo(a, b) %}{# default (x, y) #}", ["a", "b"], true],
]

describe("macro signatures against the previous parser", () => {
  for (const [sql, want, oldRight] of SIGNATURES)
    test(JSON.stringify(sql), () => {
      const name = /(?:macro|test)\s+(\w+)/.exec(sql)![1]
      const now = signatures(sql).get(name)!
      expect(now.params.map((p) => p.name)).toEqual(want)
      const before = oldSignatures(sql).get(name)!
      // The line range matches the previous one wherever its parenthesis scan was right.
      if (oldRight) {
        expect(before.params).toEqual(want)
        expect(now.last).toBe(before.last)
      } else expect(before.params).not.toEqual(want)
      // `macroSignatures` (shifted-parameter rule) agrees with the previous regex where that was right.
      if (!sql.includes("{% test")) {
        const regexOld = oldMacroSignatures(sql).get(name)
        if (regexOld && JSON.stringify(regexOld) === JSON.stringify(want)) expect(now.params.map((p) => p.name)).toEqual(regexOld)
      }
    })

  test("an unterminated quote never throws and keeps the parameters before it", () => {
    expect(signatures("{% macro demo(a, s='x, b) %}").get("demo")!.params[0].name).toBe("a")
  })

  test("an escaped quote in a default followed by more parameters: inserting one before them is a shifted-parameter finding", () => {
    const oldSql = "{% macro demo(a, label='it\\'s', b=1) %}\n{{ a }}\n{% endmacro %}\n"
    const newSql = "{% macro demo(a, label='it\\'s', x=0, b=1) %}\n{{ a }}\n{% endmacro %}\n"
    const file: ChangedFile = { path: "macros/demo.sql", status: "modified", diff: "@@ -1,3 +1,3 @@\n-{% macro demo(a, label='it\\'s', b=1) %}\n+{% macro demo(a, label='it\\'s', x=0, b=1) %}\n {{ a }}\n {% endmacro %}\n" }
    const shifted = jinjaFindings(file, oldSql, newSql).filter((f) => String(f.rule).endsWith("macro-param-shifted"))
    expect(shifted.length).toBe(1)
    expect(shifted[0].body).toContain("`b`")
  })
})

// --- wrapsColumn --------------------------------------------------------------------------------

/** [WHERE line, expected, whether the previous scanner agreed]. */
const WHERES: Array<[string, boolean, boolean]> = [
  ["where date(created_at) = '2024-01-01'", true, true],
  ["where cast(ts as date) > '2024-01-01'", true, true],
  ["where cast('2024-01-01' as date) = d", false, true],
  ["where cast(date as timestamp) > x", true, false],
  ["where date(date) = '2024-01-01'", true, false],
  ["where extract(year from ts) = 2024", true, true],
  // Unchanged by the rewrite (both flag it): the identifier scan backtracks into `no` of `now()`.
  ["where extract(epoch from now()) > 0", true, true],
  ["where extract(dow from current_date) = 1", false, true],
  ["where cast(null as int) is null", false, true],
  ["where date(current_date) = d", false, true],
  ["where date_trunc('day', col) = d", true, true],
  ["where date_trunc(day, current_timestamp) = d", false, true],
  ["where cast(case when y then 1 end as int) = 1", true, true],
  ["where date({{ var('run_date') }}) = d", false, true],
  ["where cast('a (b' as date) = d", false, true],
  ["where cast('it''s, (x' as date) = d", false, true],
  ["where trunc(coalesce(a.ts, b.ts)) = d", true, true],
  ["where date(timestamp) = d", true, false],
  ["where year(t.order_date) = 2024", true, true],
  ["where cast(x as timestamp with time zone) > y", true, true],
]

describe("wrapsColumn against the previous scanner", () => {
  for (const [line, want, oldAgrees] of WHERES)
    test(line, () => {
      expect(wrapsColumn(line)).toBe(want)
      expect(oldWrapsColumn(line) === want).toBe(oldAgrees)
    })

  test("the rewrite only adds positives: nothing the previous scanner flagged is lost", () => {
    for (const [line] of WHERES) if (oldWrapsColumn(line)) expect([line, wrapsColumn(line)]).toEqual([line, true])
  })
})
