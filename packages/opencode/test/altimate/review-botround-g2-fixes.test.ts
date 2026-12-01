import { describe, test, expect } from "bun:test"
import { chmodSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "../fixture/fixture"
import {
  dbtProjectFindings,
  docRefFindings,
  jinjaFindings,
  literalNullColumns,
  modelConfigFindings,
  testWindowFindings,
} from "../../src/altimate/review/project-rules"
import { CATALOG, evaluateCatalog, leftJoinNullifiedByWhere, ruleMatches, selectItems } from "../../src/altimate/review/rule-catalog"
import { DEFAULT_RUBRIC, exclusionReason } from "../../src/altimate/review/rubric"
import { ruleTier } from "../../src/altimate/review/rule-tiers"
import { capabilityFor } from "../../src/altimate/review/adapter-capabilities"
import { extractColumnLists, loadConsumerLists } from "../../src/altimate/review/consumer-lists"
import { DEFAULT_REVIEW_CONFIG, headPolicyChanges } from "../../src/altimate/review/config"
import { makeFinding } from "../../src/altimate/review/finding"
import type { ChangedFile } from "../../src/altimate/review/diff-filter"

const plus = (s: string) => s.split("\n").map((l) => "+" + l).join("\n")
const rule = (id: string) => CATALOG.find((r) => r.id === id)!
const fires = (id: string, sql: string, added = sql.split("\n"), removed: string[] = []) =>
  ruleMatches(rule(id), { file: { path: "models/m.sql", status: "modified" }, newSql: sql, added, removed })

describe("rubric: a missing ref() breaks the whole project", () => {
  test("not excused in a dev/sandbox/scratch folder; other rules still are", () => {
    const f = (r: string) =>
      makeFinding({ severity: "warning", category: "sql_correctness", title: "t", body: "b", file: "models/dev/x.sql", confidence: "high", evidence: { tool: "dbt-project-rules", result: { rule: r } }, ruleKey: r })
    expect(exclusionReason(f("ref-target-missing"), DEFAULT_RUBRIC)).toBeNull()
    expect(exclusionReason(f("jinja-unbalanced"), DEFAULT_RUBRIC)).not.toBeNull()
  })
})

describe("rule tiers: an override key with trailing space", () => {
  test("is still a glob; the floor still holds for globs", () => {
    expect(ruleTier("altimate-core.check:non-deterministic-dedup", { "altimate_core.check:* ": "summary" })).toBe("summary")
    expect(ruleTier("altimate-core.classify-pii:exposes", { "altimate_core.classify_pii:* ": "off" })).toBe("summary")
  })
})

describe("adapter capabilities: an explicit spark dialect", () => {
  test("uses the databricks entry, so integer division gets the portability body", () => {
    expect(capabilityFor("spark")).toBe(capabilityFor("databricks"))
    const file: ChangedFile = { path: "models/m.sql", status: "modified", diff: "+select a / b, 7 / 2 as r" }
    const body = (dialect: string) =>
      evaluateCatalog(file, "select 7 / 2 as r", ["select 7 / 2 as r"], [], DEFAULT_RUBRIC, { dialect, dialectKnown: true }).find((f) => f.rule === "rule-catalog:integer-division")?.body
    expect(body("spark")).toContain("Not portable")
    expect(body("postgres")).toContain("returns 3")
  })
})

describe("consumer column lists", () => {
  const re = /COLUMNS\s*=\s*\[([^\]]*)\]/g
  test("an explicitly empty list is kept; a capture with no identifier is not", () => {
    expect(extractColumnLists("COLUMNS = []", re)).toEqual([[]])
    expect(extractColumnLists("COLUMNS = [*]", re)).toEqual([])
    expect(extractColumnLists("COLUMNS = ['a', 'b']", re)).toEqual([["a", "b"]])
  })
  const warnings = async (pattern: string, dir: string) => {
    const write0 = process.stderr.write
    let err = ""
    ;(process.stderr as any).write = (s: string) => ((err += s), true)
    try {
      await loadConsumerLists({ configs: [{ files: "*.py", pattern }], gitRoot: dir, read: async () => undefined })
    } finally {
      ;(process.stderr as any).write = write0
    }
    return err
  }
  test("a named capture group is not reported as missing; a non-capturing group is", async () => {
    await using tmp = await tmpdir()
    expect(await warnings("COLUMNS = \\[(?<cols>[^\\]]*)\\]", tmp.path)).not.toContain("no capture group")
    expect(await warnings("COLUMNS = \\[(?:[^\\]]*)\\]", tmp.path)).toContain("no capture group")
    expect(await warnings("(?<=x)COLUMNS", tmp.path)).toContain("no capture group")
  })
  test("a working-tree review reads an untracked loader; an ignored one stays out", async () => {
    await using repo = await tmpdir({ git: true })
    writeFileSync(join(repo.path, ".gitignore"), "ignored.py\n")
    writeFileSync(join(repo.path, "loader.py"), "COLUMNS = ['id', 'amount']\n")
    writeFileSync(join(repo.path, "ignored.py"), "COLUMNS = ['x']\n")
    const lists = await loadConsumerLists({
      configs: [{ files: "*.py", pattern: "COLUMNS = \\[([^\\]]*)\\]", model: "orders" }],
      gitRoot: repo.path,
      read: async (p) => Bun.file(join(repo.path, p)).text(),
    })
    expect(lists.map((l) => l.path)).toEqual(["loader.py"])
  })
})

describe("review policy note", () => {
  test("an unreadable PR policy is reported as unreadable, not as a reset to the defaults", async () => {
    if (process.getuid?.() === 0) return
    await using tmp = await tmpdir()
    mkdirSync(join(tmp.path, ".altimate"))
    const p = join(tmp.path, ".altimate", "review.yml")
    writeFileSync(p, "mode: gate\n")
    chmodSync(p, 0o000)
    try {
      const applied = { ...DEFAULT_REVIEW_CONFIG, mode: "gate" as const }
      expect(await headPolicyChanges(tmp.path, applied, "mode: gate\n")).toEqual(["(the PR's .altimate/review file could not be read: EACCES)"])
    } finally {
      chmodSync(p, 0o644)
    }
  })
  test("a deleted policy still compares against the defaults", async () => {
    await using tmp = await tmpdir()
    const applied = { ...DEFAULT_REVIEW_CONFIG, mode: "gate" as const }
    expect(await headPolicyChanges(tmp.path, applied, "mode: gate\n")).toEqual(["mode"])
  })
})

describe("project rules", () => {
  test("macro parameters swapped after a default that holds a call are reported", () => {
    const oldSql = "{% macro f(a=g(1, 2), b=3, c=4) %}{{ a }}{% endmacro %}"
    const newSql = "{% macro f(a=g(1, 2), c=4, b=3) %}{{ a }}{% endmacro %}"
    const file: ChangedFile = { path: "macros/f.sql", status: "modified", diff: `@@ -1 +1 @@\n-${oldSql}\n+${newSql}\n` }
    const fs = jinjaFindings(file, oldSql, newSql).filter((f) => f.rule === "dbt-project-rules:macro-param-shifted")
    expect(fs).toHaveLength(1)
    expect(fs[0].startLine).toBe(1)
    // Twin: the same signature unchanged.
    expect(jinjaFindings(file, oldSql, oldSql).filter((f) => f.rule === "dbt-project-rules:macro-param-shifted")).toHaveLength(0)
  })

  test("re-enabling one resource while disabling another still reports the disable", () => {
    const before = "models:\n  shop:\n    legacy_a:\n      +enabled: false\n    legacy_b:\n      +materialized: view\n"
    const after = "models:\n  shop:\n    legacy_a:\n      +materialized: view\n    legacy_b:\n      +enabled: false\n"
    const file: ChangedFile = { path: "dbt_project.yml", status: "modified", diff: plus("      +materialized: view\n      +enabled: false") }
    expect(dbtProjectFindings(file, before, after).map((f) => f.rule)).toContain("dbt-project-rules:models-disabled")
    // Twin: the same disable moved nowhere (re-indented only) is silent.
    expect(dbtProjectFindings({ ...file, diff: plus("      +enabled: false") }, before, before).map((f) => f.rule)).not.toContain("dbt-project-rules:models-disabled")
  })

  test("two missing doc() names in one file get distinct finding ids", async () => {
    const yml = "models:\n  - name: a\n    description: '{{ doc(\"ok\") }}'\n    columns:\n      - name: x\n        description: '{{ doc(\"gone_1\") }}'\n      - name: y\n        description: '{{ doc(\"gone_2\") }}'\n"
    const file: ChangedFile = { path: "models/a.yml", status: "modified", diff: plus("        description: '{{ doc(\"gone_1\") }}'\n        description: '{{ doc(\"gone_2\") }}'") }
    const fs = await docRefFindings(file, "models:\n  - name: a\n    description: '{{ doc(\"ok\") }}'\n", yml, async (n) => n === "ok")
    expect(fs).toHaveLength(2)
    expect(new Set(fs.map((f) => f.id)).size).toBe(2)
  })

  test("lookback windows pair within their own change block", () => {
    const pred = (n: number) => `where ts >= current_date - interval '${n}' day`
    const diff = `@@ -1,5 +1,5 @@\n-${pred(30)}\n+${pred(31)}\n ctx\n ctx2\n-${pred(7)}\n+${pred(8)}\n`
    expect(testWindowFindings({ path: "tests/t.sql", status: "modified", diff })).toHaveLength(0)
    // A real shrink in its own block still reports.
    const shrink = `@@ -1,5 +1,5 @@\n-${pred(30)}\n+${pred(7)}\n ctx\n`
    expect(testWindowFindings({ path: "tests/t.sql", status: "modified", diff: shrink })).toHaveLength(1)
    // Two identical lines both shrunk in one block report.
    const twice = `@@ -1,4 +1,4 @@\n-${pred(30)}\n-${pred(30)}\n+${pred(7)}\n+${pred(7)}\n`
    expect(testWindowFindings({ path: "tests/t.sql", status: "modified", diff: twice })).toHaveLength(1)
  })

  test("NULL inside a string literal is not a NULL projection", () => {
    expect([...literalNullColumns("select 'example null as code' as label, 42 as code from t")]).toEqual([])
    expect([...literalNullColumns("select 'x' as label, null as code from t")]).toEqual(["code"])
    // A quote inside a comment pairs with nothing.
    expect([...literalNullColumns("select -- don't\n  null as code\nfrom t")]).toEqual(["code"])
  })

  test("microbatch granularity inherited from the manifest is checked against an inline batch_size", () => {
    const sql = "{{ config(materialized='incremental', incremental_strategy='microbatch', batch_size='day') }}\nselect 1"
    const file: ChangedFile = { path: "models/m.sql", status: "modified", diff: plus("{{ config(materialized='incremental', incremental_strategy='microbatch', batch_size='day') }}") }
    const manifest = { partition_by: { field: "created_at", data_type: "timestamp", granularity: "month" } }
    expect(modelConfigFindings(file, sql, "bigquery", manifest, true).map((f) => f.rule)).toContain("dbt-project-rules:microbatch-granularity-mismatch")
    // Inline partition_by stays authoritative.
    const inline = "{{ config(materialized='incremental', incremental_strategy='microbatch', batch_size='day', partition_by={'field': 'd', 'granularity': 'day'}) }}\nselect 1"
    expect(modelConfigFindings({ ...file, diff: plus(inline.split("\n")[0]) }, inline, "bigquery", manifest, true).map((f) => f.rule)).not.toContain("dbt-project-rules:microbatch-granularity-mismatch")
  })

  test("manifest partition_by and unique_key feed the merge-key check", () => {
    const sql = "{{ config(materialized='incremental', incremental_strategy='merge') }}\nselect 1"
    const file: ChangedFile = { path: "models/m.sql", status: "modified", diff: plus(sql.split("\n")[0]) }
    const rules = (m: Record<string, unknown>) => modelConfigFindings(file, sql, "databricks", m, true).map((f) => f.rule)
    expect(rules({ partition_by: ["event_date"], unique_key: "id" })).toContain("dbt-project-rules:partition-not-in-merge-key")
    expect(rules({ partition_by: ["event_date"], unique_key: ["id", "event_date"] })).not.toContain("dbt-project-rules:partition-not-in-merge-key")
  })
})

describe("rule catalog", () => {
  test("integer division: a numeric cast on the literal divisor does not truncate", () => {
    expect(fires("integer-division", "select 7 / 2::numeric as r")).toBe(false)
    expect(fires("integer-division", "select 7 / 2 as r")).toBe(true)
  })

  test("join-on-cast sees a join written on one added line", () => {
    const sql = "select a.id\nfrom a\njoin b on lower(a.email) = b.email"
    expect(fires("join-on-cast", sql, ["join b on lower(a.email) = b.email"])).toBe(true)
    // Twin: the join is unchanged, an unrelated line was added.
    expect(fires("join-on-cast", sql, ["select a.id"])).toBe(false)
  })

  test("CASE keywords inside literals do not make a duplicate WHEN", () => {
    const sql = "select case when status = 'when A' then 1 when status = 'when B' then 2 end as x from t"
    expect(fires("case-duplicate-when", sql)).toBe(false)
    expect(fires("case-duplicate-when", "select case when s = 'A' then 1 when s = 'A' then 2 end as x from t")).toBe(true)
  })

  test("ORDER BY added to the outer query or a window does not pair with an unchanged CTE", () => {
    const sql = "with x as (\n  select a from t\n  order by a\n)\nselect a, row_number() over (order by b) as rn from x\norder by rn"
    expect(fires("order-by-in-cte", sql, ["order by rn"])).toBe(false)
    expect(fires("order-by-in-cte", sql, ["select a, row_number() over (order by b) as rn from x"])).toBe(false)
    expect(fires("order-by-in-cte", sql, ["  order by a"])).toBe(true)
    expect(fires("order-by-in-cte", "with x as (select a from t order by a) select * from x")).toBe(true)
  })

  test("IS DISTINCT FROM on the right side keeps the unmatched rows", () => {
    const sql = (pred: string) => `select a.id\nfrom a\nleft join b on a.id = b.id\nwhere ${pred}`
    expect(leftJoinNullifiedByWhere(sql("b.id is distinct from 1"))).toBe(false)
    expect(leftJoinNullifiedByWhere(sql("b.status = 'active'"))).toBe(true)
  })

  test("a comma inside a quoted identifier does not split the select item", () => {
    expect(selectItems('select "account, id" as customer_key from customers').length).toBe(1)
    expect(selectItems('select "a", b from customers').length).toBe(2)
  })

  test("join-or-condition no longer recommends a UNION rewrite", () => {
    expect(rule("join-or-condition").body).not.toContain("UNION")
  })
})
