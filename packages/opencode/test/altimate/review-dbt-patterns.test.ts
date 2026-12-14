import { describe, test, expect } from "bun:test"
import {
  detectModelPatterns,
  detectSchemaYmlPatterns,
  DEFAULT_RUBRIC,
  type ChangedFile,
} from "../../src/altimate/review"
import { dedupe } from "../../src/altimate/review/finding"

// Build a modified-model ChangedFile from a new-SQL body + a synthetic diff
// where the given lines are "added" (prefixed with +).
function modelFile(path: string, newSql: string, addedLines: string[], removedLines: string[] = []): ChangedFile {
  const diff = [...addedLines.map((l) => "+" + l), ...removedLines.map((l) => "-" + l)].join("\n")
  return { path, status: "modified", diff }
}

const has = (fs: any[], category: string, sev?: string) =>
  fs.some((f) => f.category === category && (!sev || f.severity === sev))

describe("dbt-patterns detectors", () => {


  test("CROSS JOIN → critical join_risk", () => {
    const sql = `select * from a cross join b`
    const f = detectModelPatterns(
      modelFile("models/marts/m.sql", sql, ["cross join {{ ref('b') }} b"]),
      sql,
      DEFAULT_RUBRIC,
    )
    expect(has(f, "join_risk", "critical")).toBe(true)
  })



  test("current_timestamp() in transform → idempotency warning", () => {
    const sql = `select id, current_timestamp() as processed_at from {{ ref('x') }}`
    const f = detectModelPatterns(
      modelFile("models/staging/m.sql", sql, ["    , current_timestamp() as processed_at"]),
      sql,
      DEFAULT_RUBRIC,
    )
    expect(has(f, "idempotency", "warning")).toBe(true)
  })

  test("clock function on an audit column is NOT flagged", () => {
    const sql = `select id, current_timestamp() as _loaded_at from {{ ref('x') }}`
    const f = detectModelPatterns(
      modelFile("models/staging/m.sql", sql, ["    , current_timestamp() as _loaded_at"]),
      sql,
      DEFAULT_RUBRIC,
    )
    expect(has(f, "idempotency")).toBe(false)
  })

  test("clock in a microbatch config begin= kwarg is NOT flagged (Jinja, not transform)", () => {
    const line = "begin=(modules.datetime.datetime.now() - modules.datetime.timedelta(days=90)).isoformat()"
    const sql = `{{ config(materialized='incremental', incremental_strategy='microbatch', ${line}) }}\nselect id from {{ ref('x') }}`
    const f = detectModelPatterns(modelFile("models/intermediate/m.sql", sql, [line]), sql, DEFAULT_RUBRIC)
    expect(has(f, "idempotency")).toBe(false)
  })

  test("NOT IN (subquery) → sql_correctness warning", () => {
    const sql = `select * from a where id not in (select id from b)`
    const f = detectModelPatterns(
      modelFile("models/marts/m.sql", sql, ["where id not in (select id from {{ ref('b') }})"]),
      sql,
      DEFAULT_RUBRIC,
    )
    expect(has(f, "sql_correctness", "warning")).toBe(true)
  })

  test("a final SELECT * across a join → warehouse_cost suggestion; passthrough select * from {{ ref }} / {{ source }} is NOT flagged", () => {
    const joined = "select * from {{ ref('orders') }} o\njoin {{ ref('customers') }} c on o.customer_id = c.id"
    const flagged = detectModelPatterns(modelFile("models/marts/m.sql", joined, joined.split("\n")), joined, DEFAULT_RUBRIC)
    expect(has(flagged, "warehouse_cost")).toBe(true)
    for (const sql of ["select * from {{ ref('x') }}", "select * from {{ source('shop', 'orders') }}"]) {
      for (const path of ["models/staging/m.sql", "models/marts/m.sql"]) {
        const passthrough = detectModelPatterns(modelFile(path, sql, [sql]), sql, DEFAULT_RUBRIC)
        expect(has(passthrough, "warehouse_cost")).toBe(false)
      }
    }
  })

  test("ROW_NUMBER() dedup with NO order by → dedup warning; any order by → clean (tie-prone case is core L039)", () => {
    const bad = `qualify row_number() over (partition by id) = 1`
    const f1 = detectModelPatterns(modelFile("models/staging/m.sql", bad, [bad]), bad, DEFAULT_RUBRIC)
    expect(has(f1, "dedup", "warning")).toBe(true)
    // A present ORDER BY is the developer's deterministic choice; the "ordered only
    // by a non-unique key" sub-case is handled by the core AST rule L039, not here.
    const good = `qualify row_number() over (partition by id order by updated_at desc) = 1`
    const f2 = detectModelPatterns(modelFile("models/staging/m.sql", good, [good]), good, DEFAULT_RUBRIC)
    expect(has(f2, "dedup")).toBe(false)
  })

  test("PII column added to a marts model → pii_exposure; ssn → critical", () => {
    const sql = `select o.id, c.ssn from o join c using (id)`
    const f = detectModelPatterns(modelFile("models/marts/m.sql", sql, ["        c.ssn,"]), sql, DEFAULT_RUBRIC)
    expect(has(f, "pii_exposure", "critical")).toBe(true)
    // staging PII is flagged (catalog) but NOT as the marts-only critical exposure
    const stg = detectModelPatterns(modelFile("models/staging/m.sql", sql, ["        c.ssn,"]), sql, DEFAULT_RUBRIC)
    expect(has(stg, "pii_exposure", "critical")).toBe(false)
  })

  test("partition-pruning-defeating function in WHERE → warehouse_cost suggestion", () => {
    const sql = `select * from x where extract(year from event_date) = 2024`
    const f = detectModelPatterns(
      modelFile("models/marts/m.sql", sql, ["where extract(year from event_date) = 2024"]),
      sql,
      DEFAULT_RUBRIC,
    )
    expect(has(f, "warehouse_cost")).toBe(true)
  })

  test("COUNT(distinct) → COUNT downgrade → sql_correctness warning", () => {
    const sql = `select count(order_id) from x`
    const f = detectModelPatterns(
      modelFile(
        "models/marts/m.sql",
        sql,
        ["    count(oi.order_id) as orders,"],
        ["    count(distinct oi.order_id) as orders,"],
      ),
      sql,
      DEFAULT_RUBRIC,
    )
    expect(has(f, "sql_correctness", "warning")).toBe(true)
  })

  test("fanout: new join into an aggregating model → fanout suggestion", () => {
    const sql = `select customer_id, sum(amount) from o left join {{ ref('items') }} i on i.oid = o.id group by 1`
    const f = detectModelPatterns(
      modelFile("models/marts/m.sql", sql, ["left join {{ ref('items') }} i on i.oid = o.id"]),
      sql,
      DEFAULT_RUBRIC,
    )
    expect(has(f, "fanout", "suggestion")).toBe(true)
  })

  test("schema.yml: removed unique/not_null test → test_coverage finding", () => {
    const f = detectSchemaYmlPatterns(
      { path: "models/marts/_models.yml", status: "modified", diff: "-          - unique\n-          - not_null" },
      DEFAULT_RUBRIC,
    )
    expect(has(f, "test_coverage")).toBe(true)
  })

  test("workflow YAML is not treated as schema.yml", () => {
    const f = detectSchemaYmlPatterns(
      {
        path: ".github/workflows/dbt-pr-review.yml",
        status: "modified",
        diff: "-          - name: order_id\n-            description: One row per order",
      },
      DEFAULT_RUBRIC,
    )
    expect(f.length).toBe(0)
  })

  // ------------------------------------------------------------------------
  // Post-R18 review follow-ups: structural YAML path + sibling-column edge case
  // + model-level tests + fallback shape. The rewritten detector prefers full
  // old/new file content; these tests validate both paths.
  // ------------------------------------------------------------------------

  test("schema.yml (structural): unique removed from one column while sibling keeps it → 1 finding on the affected column", () => {
    const oldContent = `version: 2
models:
  - name: customers
    columns:
      - name: customer_id
        tests: [unique, not_null]
      - name: email
        tests: [not_null]
  - name: orders
    columns:
      - name: order_id
        tests: [unique, not_null]
`
    const newContent = `version: 2
models:
  - name: customers
    columns:
      - name: customer_id
        tests: []
      - name: email
        tests: [not_null]
  - name: orders
    columns:
      - name: order_id
        tests: [unique, not_null]
`
    const f = detectSchemaYmlPatterns(
      { path: "models/marts/_models.yml", status: "modified", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent, newContent },
    )
    // 2 removals on customers.customer_id (unique + not_null), 0 on orders/email
    expect(f.length).toBe(2)
    expect(has(f, "test_coverage", "warning")).toBe(true)
    // At least one finding names customers.customer_id specifically
    expect(f.some((x) => (x.title || "").includes("customers.customer_id"))).toBe(true)
    // No finding attributed to orders.order_id (sibling still has `unique`)
    expect(f.some((x) => (x.title || "").includes("orders.order_id"))).toBe(false)
  })

  test("schema.yml (structural): model-level unique test removed → 1 finding with model-level attribution", () => {
    const oldContent = `version: 2
models:
  - name: customers
    tests:
      - unique
    columns:
      - name: customer_id
`
    const newContent = `version: 2
models:
  - name: customers
    columns:
      - name: customer_id
`
    const f = detectSchemaYmlPatterns(
      { path: "models/marts/_models.yml", status: "modified", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent, newContent },
    )
    expect(f.length).toBe(1)
    expect(f[0].category).toBe("test_coverage")
    expect(f[0].severity).toBe("warning")
    expect((f[0].title || "").includes("model-level")).toBe(true)
    // Attribution flag in evidence lets downstream see it wasn't column-scoped
    const evResult = (f[0].evidence?.result || {}) as Record<string, unknown>
    expect(evResult.attribution).toBe("model-level")
  })

  test("schema.yml (structural): dropping BOTH of two relationships on one column emits TWO findings (PR #1027 consensus MINOR #4)", () => {
    // Regression: with `(entity, column, test)` keying alone, two
    // `relationships` tests on the same column collapsed to a single set
    // entry — dropping both produced ONE finding, and dropping either one
    // in isolation produced ZERO (because the surviving one still matched
    // the collapsed key). The extractor now discriminates by (to, field)
    // so distinct relationships on one column stay distinct.
    const oldContent = `version: 2
models:
  - name: orders
    columns:
      - name: customer_id
        tests:
          - relationships:
              to: ref('customers')
              field: customer_id
          - relationships:
              to: ref('legacy_customers')
              field: id
`
    const newContent = `version: 2
models:
  - name: orders
    columns:
      - name: customer_id
        tests: []
`
    const f = detectSchemaYmlPatterns(
      { path: "models/schema.yml", status: "modified", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent, newContent },
    )
    // Both relationships removals surface separately.
    expect(f.length).toBe(2)
    // Distinct fingerprint ids so the global dedupe keeps them.
    expect(new Set(f.map((x) => x.id)).size).toBe(2)
    // Display copy stays clean — no raw discriminator control chars leak.
    for (const finding of f) {
      expect(finding.title).toContain("relationships")
      expect(finding.title).not.toContain("\x01")
      expect(finding.title).not.toContain("\x02")
      expect(finding.body).not.toContain("\x01")
      expect(finding.body).not.toContain("\x02")
    }
  })

  test("schema.yml (structural): relationships discriminator survives colons in `to`/`field` args", () => {
    // A `:`-joined discriminator would collide when
    // either arg contains `:` (e.g. `to='a:b', field='c'` vs `to='a',
    // field='b:c'`). Discriminator now retains the internal `\x02`
    // separator inside ruleKey (hashed, not displayed) so distinct
    // (to, field) tuples never share a fingerprint.
    const oldContent = `version: 2
models:
  - name: orders
    columns:
      - name: customer_id
        tests:
          - relationships:
              to: "ref('a:b')"
              field: c
          - relationships:
              to: ref('a')
              field: "b:c"
`
    const newContent = `version: 2
models:
  - name: orders
    columns:
      - name: customer_id
        tests: []
`
    const f = detectSchemaYmlPatterns(
      { path: "models/schema.yml", status: "modified", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent, newContent },
    )
    // Two distinct removals, distinct fingerprints (would collide on a
    // colon-joined tag).
    expect(f.length).toBe(2)
    expect(new Set(f.map((x) => x.id)).size).toBe(2)
    // Display copy still stripped of raw control chars.
    for (const finding of f) {
      expect(finding.title).not.toContain("\x01")
      expect(finding.body).not.toContain("\x02")
    }
  })

  test("schema.yml (structural): dropping ONE of TWO relationships on one column surfaces (PR #1027 consensus MINOR #4 companion)", () => {
    // Companion regression: with pre-fix keying, dropping one relationship
    // while keeping the other left the collapsed key still in newSet, so
    // no removal was reported. Now the (to, field) discriminator makes the
    // dropped one distinct — a finding surfaces.
    const oldContent = `version: 2
models:
  - name: orders
    columns:
      - name: customer_id
        tests:
          - relationships:
              to: ref('customers')
              field: customer_id
          - relationships:
              to: ref('legacy_customers')
              field: id
`
    const newContent = `version: 2
models:
  - name: orders
    columns:
      - name: customer_id
        tests:
          - relationships:
              to: ref('customers')
              field: customer_id
`
    const f = detectSchemaYmlPatterns(
      { path: "models/schema.yml", status: "modified", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent, newContent },
    )
    expect(f.length).toBe(1)
    expect(f[0].title).toContain("relationships")
    expect(f[0].title).not.toContain("\x01")
    expect(f[0].body).not.toContain("\x01")
  })

  test("schema.yml (structural): block-form relationships removal is detected", () => {
    const oldContent = `version: 2
models:
  - name: orders
    columns:
      - name: customer_id
        tests:
          - relationships:
              to: ref('customers')
              field: customer_id
`
    const newContent = `version: 2
models:
  - name: orders
    columns:
      - name: customer_id
        tests: []
`
    const f = detectSchemaYmlPatterns(
      { path: "models/schema.yml", status: "modified", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent, newContent },
    )
    expect(f.length).toBe(1)
    expect((f[0].title || "").includes("relationships")).toBe(true)
  })

  test("schema.yml (structural): data_tests (dbt 1.8+ alias) is recognized", () => {
    const oldContent = `version: 2
models:
  - name: customers
    columns:
      - name: customer_id
        data_tests: [unique, not_null]
`
    const newContent = `version: 2
models:
  - name: customers
    columns:
      - name: customer_id
        data_tests: []
`
    const f = detectSchemaYmlPatterns(
      { path: "models/schema.yml", status: "modified", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent, newContent },
    )
    expect(f.length).toBe(2)
  })

  test("schema.yml (structural): source column test removal is detected", () => {
    const oldContent = `version: 2
sources:
  - name: raw
    tables:
      - name: users
        columns:
          - name: id
            tests: [unique, not_null]
`
    const newContent = `version: 2
sources:
  - name: raw
    tables:
      - name: users
        columns:
          - name: id
            tests: []
`
    const f = detectSchemaYmlPatterns(
      { path: "models/sources.yml", status: "modified", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent, newContent },
    )
    expect(f.length).toBe(2)
    // Source table gets qualified as `source.table` in the model field
    expect(f.some((x) => (x.title || "").includes("raw.users.id"))).toBe(true)
  })

  test("schema.yml (structural): added file (status=added, no oldContent) surfaces no removal findings", () => {
    const newContent = `version: 2
models:
  - name: customers
    columns:
      - name: customer_id
        tests: [unique, not_null]
`
    const f = detectSchemaYmlPatterns(
      { path: "models/schema.yml", status: "added", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent: undefined, newContent },
    )
    expect(f.length).toBe(0)
  })

  test("schema.yml (structural): renamed file with removed test still surfaces finding", () => {
    // Regression guard: earlier code only fetched oldContent when
    // status === "modified", so a rename that also dropped a guardrail test
    // silently bypassed the detector.
    const oldContent = `version: 2
models:
  - name: customers
    columns:
      - name: customer_id
        tests: [unique, not_null]
`
    const newContent = `version: 2
models:
  - name: customers
    columns:
      - name: customer_id
        tests: []
`
    const f = detectSchemaYmlPatterns(
      {
        path: "models/marts/_models.yml",
        status: "renamed",
        oldPath: "models/_models.yml",
        diff: undefined,
      },
      DEFAULT_RUBRIC,
      { oldContent, newContent },
    )
    expect(f.length).toBe(2)
    expect(has(f, "test_coverage", "warning")).toBe(true)
  })

  test("schema.yml (structural): modified file with oldContent=undefined falls back to diff detection", () => {
    // When the content resolver couldn't read the old side (e.g. transient
    // git failure) on a MODIFIED file, we must NOT treat the situation as
    // "added file, nothing removed" — the diff still contains real removed
    // lines. Fall back to line-based detection instead of silently dropping.
    const f = detectSchemaYmlPatterns(
      {
        path: "models/marts/_models.yml",
        status: "modified",
        diff: "-          - unique\n-          - not_null",
      },
      DEFAULT_RUBRIC,
      { oldContent: undefined, newContent: "version: 2\nmodels: []\n" },
    )
    expect(has(f, "test_coverage")).toBe(true)
  })

  test("schema.yml (fallback): diff-only path still surfaces removal (existing test's shape)", () => {
    // Exercises the fallback line-based detection when the orchestrator can't
    // supply file content (e.g. offline CI diffs).
    const f = detectSchemaYmlPatterns(
      {
        path: "models/marts/_models.yml",
        status: "modified",
        diff: "-          - unique\n-          - not_null",
      },
      DEFAULT_RUBRIC,
    )
    // At least one test_coverage finding surfaces so a customer isn't blind to
    // removed guardrails just because the content resolver wasn't wired.
    expect(has(f, "test_coverage")).toBe(true)
  })

  test("schema.yml (fallback): distinct removals of same test type on different columns each surface", () => {
    // Regression guard for the earlier dedup bug: (model="", column="", test)
    // key reduced to just `test` and silently collapsed distinct removals of
    // the same test type on different columns. The fallback path now emits
    // one finding per removed test-line.
    const f = detectSchemaYmlPatterns(
      {
        path: "models/marts/_models.yml",
        status: "modified",
        // Two `- unique` removed lines representing two different columns
        // losing the `unique` test in the same PR.
        diff: "-          - unique\n-          - not_null\n-          - unique\n-          - not_null",
      },
      DEFAULT_RUBRIC,
    )
    // 4 removed test-lines → 4 findings (fallback preserves per-line detail).
    expect(f.length).toBe(4)
    expect(has(f, "test_coverage", "warning")).toBe(true)
  })

  test("schema.yml (fallback): distinct removals survive the global fingerprint dedupe", () => {
    // Integration-shape guard: the detector-level test above returns 4
    // findings, but `runReview` runs a global `dedupe(findings)` step that
    // fingerprints by (category, file, model, column, ruleKey). If ruleKey
    // only varies by test-name for the fallback path, two `- unique`
    // removals share a fingerprint and get merged post-detector. This test
    // pipes the detector's output through `dedupe` to prove distinct
    // removals actually reach the user.
    const f = detectSchemaYmlPatterns(
      {
        path: "models/marts/_models.yml",
        status: "modified",
        diff: "-          - unique\n-          - not_null\n-          - unique\n-          - not_null",
      },
      DEFAULT_RUBRIC,
    )
    const deduped = dedupe(f)
    expect(deduped.length).toBe(4)
    // All 4 must be test_coverage findings; `unique` removals are `warning`,
    // and fallback `not_null` (no column attribution) is `suggestion` because
    // we can't tell if it was on an id/key column.
    expect(deduped.every((x) => x.category === "test_coverage")).toBe(true)
    // The 4 fingerprints must be distinct (was the exact regression: without
    // an occurrence-index discriminator in ruleKey, the two `- unique` and
    // two `- not_null` removals collapse to 2 findings after dedupe).
    expect(new Set(deduped.map((x) => x.id)).size).toBe(4)
    // 2 `- unique` (warning) + 2 `- not_null` (suggestion) — the exact split.
    expect(deduped.filter((x) => x.severity === "warning").length).toBe(2)
    expect(deduped.filter((x) => x.severity === "suggestion").length).toBe(2)
  })

  test("schema.yml (structural): distinct column removals also survive global dedupe", () => {
    // Structural attribution provides (model.column.test) uniqueness natively,
    // but the guard is worth codifying so future rule-key changes don't
    // silently regress into the fingerprint-collision failure mode.
    const oldContent = `version: 2
models:
  - name: customers
    columns:
      - name: customer_id
        tests: [unique]
      - name: email
        tests: [unique]
`
    const newContent = `version: 2
models:
  - name: customers
    columns:
      - name: customer_id
        tests: []
      - name: email
        tests: []
`
    const f = detectSchemaYmlPatterns(
      { path: "models/marts/_models.yml", status: "modified", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent, newContent },
    )
    const deduped = dedupe(f)
    expect(deduped.length).toBe(2)
    expect(new Set(deduped.map((x) => x.id)).size).toBe(2)
  })

  test("snapshot yml property file (structural): removed test surfaces finding", () => {
    // Regression: snapshot YAML property files were previously classified as
    // `snapshot` kind (blocking the `schema_yml` gate in the orchestrator).
    // Now `.yml` files under snapshots/ classify as `schema_yml` while `.sql`
    // snapshots stay `snapshot` (tier-forcing catalog rules unchanged).
    const oldContent = `version: 2
snapshots:
  - name: orders_snapshot
    columns:
      - name: order_id
        tests: [unique, not_null]
`
    const newContent = `version: 2
snapshots:
  - name: orders_snapshot
    columns:
      - name: order_id
        tests: []
`
    const f = detectSchemaYmlPatterns(
      { path: "snapshots/orders_snapshot.yml", status: "modified", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent, newContent },
    )
    expect(f.length).toBe(2)
    expect(has(f, "test_coverage", "warning")).toBe(true)
  })

  test("schema.yml summary: multi-model removals emit ONE aggregate summary line", () => {
    // Regression guard: the aggregate "This PR removes N tests total on
    // model(s) X, Y" summary was previously appended once per model, so a
    // diff touching two models produced two copies of the same summary in
    // separate findings. Now emitted once per FILE on the first finding.
    const oldContent = `version: 2
models:
  - name: customers
    columns:
      - name: customer_id
        tests: [unique]
  - name: orders
    columns:
      - name: order_id
        tests: [unique]
`
    const newContent = `version: 2
models:
  - name: customers
    columns:
      - name: customer_id
        tests: []
  - name: orders
    columns:
      - name: order_id
        tests: []
`
    const f = detectSchemaYmlPatterns(
      { path: "models/schema.yml", status: "modified", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent, newContent },
    )
    expect(f.length).toBe(2)
    // Only ONE finding body should contain the aggregate "N data tests"
    // summary line; the other should be plain. Wording is per-schema-file
    // scoped (PR #1027 consensus MINOR #3): "This schema file drops N data
    // tests" so reviewers don't misread it as a PR-wide total on multi-file
    // diffs.
    const summaryCount = f.filter((x) => (x.body || "").includes("This schema file drops")).length
    expect(summaryCount).toBe(1)
    const withSummary = f.find((x) => (x.body || "").includes("This schema file drops"))!
    // Explicitly reject the old ambiguous PR-wide wording.
    expect(withSummary.body).not.toContain("This PR removes")
    expect(withSummary.body).not.toContain("in total")
    // And the mentioned model list should include BOTH models it touched.
    expect(withSummary.body).toContain("`customers`")
    expect(withSummary.body).toContain("`orders`")
  })

  test("deleted schema.yml: every prior test surfaces as a removal finding", () => {
    // Regression: deleting a whole schema.yml removes every test declared in
    // it — arguably a bigger removal than dropping a single test. Previously
    // the detector early-returned `[]` for `status === "deleted"`, so the
    // deletion went unnoticed. Now the detector diffs the old document against
    // an empty new document.
    const oldContent = `version: 2
models:
  - name: customers
    columns:
      - name: customer_id
        tests: [unique, not_null]
      - name: email
        tests: [not_null]
  - name: orders
    columns:
      - name: order_id
        tests: [unique]
`
    const f = detectSchemaYmlPatterns(
      { path: "models/marts/_models.yml", status: "deleted", diff: undefined },
      DEFAULT_RUBRIC,
      // Only oldContent is available for a deleted file; newContent is undefined
      // because git-show at HEAD would fail.
      { oldContent, newContent: undefined },
    )
    // 4 removals: customers.customer_id.unique, customers.customer_id.not_null,
    // customers.email.not_null, orders.order_id.unique
    expect(f.length).toBe(4)
    expect(has(f, "test_coverage", "warning")).toBe(true)
    // Structured attribution surfaces on the top-level Finding, not just in
    // evidence.result.
    const byModel = f.filter((x) => x.model === "customers")
    expect(byModel.length).toBe(3)
    const byColumn = f.filter((x) => x.column === "email")
    expect(byColumn.length).toBe(1)
  })

  test("deleted schema.yml without oldContent: no findings (safe degrade)", () => {
    // Without the old side, we can't know what tests to flag as removed.
    // The detector should degrade to `[]` rather than fabricating findings.
    const f = detectSchemaYmlPatterns(
      { path: "models/marts/_models.yml", status: "deleted", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent: undefined, newContent: undefined },
    )
    expect(f.length).toBe(0)
  })

  test("deleted schema.yml with unparsable oldContent + deletion diff → fallback surfaces removals", () => {
    // Structural path can't commit (old YAML fails to parse), so the diff-only
    // fallback runs. Confirms: unparsable-old → fallback, not silent drop.
    const oldContent = `version: 2
models:
  - name: customers
    columns:
      - name: customer_id
        tests:
          - not_null   # <-- unterminated block below causes parse failure
    tests: [
`
    // Diff uses the block-list shape the fallback regex targets
    // (`-      - unique` / `-      - not_null`).
    const diff = `--- a/models/marts/_models.yml
+++ /dev/null
@@ -1,8 +0,0 @@
-version: 2
-models:
-  - name: customers
-    columns:
-      - name: customer_id
-        tests:
-          - unique
-          - not_null
`
    const f = detectSchemaYmlPatterns(
      { path: "models/marts/_models.yml", status: "deleted", diff },
      DEFAULT_RUBRIC,
      { oldContent, newContent: undefined },
    )
    // Diff-only fallback picks up the removed `- unique` and `- not_null`
    // lines, so we still emit at least one removal finding rather than silently
    // dropping when the structural path couldn't commit.
    expect(f.length).toBeGreaterThan(0)
    expect(has(f, "test_coverage", "warning")).toBe(true)
  })

  test("deleted empty schema.yml: no fabricated findings (locks in precision)", () => {
    // Old side parses cleanly but declares no tests. Ensures the structural
    // loop doesn't fabricate findings when oldSet is empty.
    const oldContent = `version: 2
models: []
`
    const f = detectSchemaYmlPatterns(
      { path: "models/marts/_models.yml", status: "deleted", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent, newContent: undefined },
    )
    expect(f.length).toBe(0)
  })

  // R20 S1 — grain-key `not_null` completeness. Every column named in a
  // `unique_combination_of_columns` test's `combination_of_columns` must have
  // `not_null` coverage on the same model (constraint if contracted, data_test
  // if view). Directly targets PR D×2 + PR A×2 human findings in the R20
  // corpus study; explicit rule in DBT_GUIDELINES.md.
  test("R20 S1: unique_combination_of_columns with grain col missing not_null → suggestion finding", () => {
    // `price_start_time` is grain but has no not_null coverage → gap.
    // `metastore_id` / `sku_name` have not_null via constraints on the
    // contracted model → covered. Test scoped as a newly-added model to
    // trigger the change-scoped gate (see the steady-state test below for
    // the no-change precision guarantee).
    const newContent = `version: 2
models:
  - name: mrt_x
    config:
      contract:
        enforced: true
    columns:
      - name: metastore_id
        constraints:
          - type: not_null
      - name: sku_name
        constraints:
          - type: not_null
      - name: price_start_time
    data_tests:
      - dbt_utils.unique_combination_of_columns:
          combination_of_columns:
            - metastore_id
            - sku_name
            - price_start_time
`
    // Grain declaration didn't exist on the old side — the model itself is new.
    const oldContent = "version: 2\nmodels: []\n"
    const f = detectSchemaYmlPatterns(
      { path: "models/marts/mrt_x.yml", status: "modified", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent, newContent },
    )
    const gap = f.find((x) => (x.evidence?.result as any)?.rule === "grain_key_not_null_missing")
    expect(gap).toBeDefined()
    // Suggestion: unique_combination_of_columns still catches duplicates (NULL keys group together).
    expect(gap!.severity).toBe("suggestion")
    expect(gap!.body).toContain("still catches duplicates")
    expect(gap!.model).toBe("mrt_x")
    expect(gap!.column).toBe("price_start_time")
    // Contract is enforced → recommendation should point at `constraints:`.
    expect(gap!.body).toContain("constraints: [{type: not_null}]")
    // Non-gap columns must not appear as findings.
    expect(f.filter((x) => (x.evidence?.result as any)?.rule === "grain_key_not_null_missing").length).toBe(1)
  })

  test("R20 S1: steady-state grain gap on unchanged model is NOT re-surfaced (change-scoped precision)", () => {
    // A
    // housekeeping edit (description bump, meta tag) on a file whose grain
    // declarations are identical old→new must not surface pre-existing
    // gaps on unrelated models. Otherwise reviewers suppress the rule.
    const yml = `version: 2
models:
  - name: mrt_x
    config:
      contract:
        enforced: true
    columns:
      - name: id
        constraints:
          - type: not_null
      - name: change_time   # ← pre-existing gap on a grain column
    data_tests:
      - dbt_utils.unique_combination_of_columns:
          combination_of_columns: [id, change_time]
`
    const f = detectSchemaYmlPatterns(
      { path: "models/marts/mrt_x.yml", status: "modified", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent: yml, newContent: yml },
    )
    // Same grain declaration old→new → grain-key gap should NOT fire even
    // though the not_null coverage is incomplete. Removals detector still
    // covers the case where coverage was dropped in this diff.
    expect(f.filter((x) => (x.evidence?.result as any)?.rule === "grain_key_not_null_missing").length).toBe(0)
  })

  test("R20 S1: grain declaration changed (column added to combination_of_columns) does fire gap", () => {
    // Same file, but the PR ADDS `change_time` to `combination_of_columns`
    // without adding not_null coverage. This is a real regression the
    // reviewer must catch even though the model existed before this PR.
    const oldContent = `version: 2
models:
  - name: mrt_x
    config:
      contract:
        enforced: true
    columns:
      - name: id
        constraints:
          - type: not_null
    data_tests:
      - dbt_utils.unique_combination_of_columns:
          combination_of_columns: [id]
`
    const newContent = `version: 2
models:
  - name: mrt_x
    config:
      contract:
        enforced: true
    columns:
      - name: id
        constraints:
          - type: not_null
      - name: change_time   # ← added, no not_null
    data_tests:
      - dbt_utils.unique_combination_of_columns:
          combination_of_columns: [id, change_time]
`
    const f = detectSchemaYmlPatterns(
      { path: "models/marts/mrt_x.yml", status: "modified", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent, newContent },
    )
    const gaps = f.filter((x) => (x.evidence?.result as any)?.rule === "grain_key_not_null_missing")
    expect(gaps.length).toBe(1)
    expect(gaps[0].column).toBe("change_time")
  })

  test("R20 S1: grain detector also covers snapshots (SCD-2 grain declaration)", () => {
    // Snapshots carry `unique_combination_of_columns` for SCD-2 unique_key
    // semantics — a legitimate grain-declaration site the previous
    // models-only iteration silently skipped.
    const newContent = `version: 2
snapshots:
  - name: dim_customer_snapshot
    columns:
      - name: customer_id
        data_tests: [not_null]
      - name: valid_from   # ← grain col, no not_null
    data_tests:
      - dbt_utils.unique_combination_of_columns:
          combination_of_columns: [customer_id, valid_from]
`
    const f = detectSchemaYmlPatterns(
      { path: "snapshots/dim_customer_snapshot.yml", status: "added", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent: undefined, newContent },
    )
    const gaps = f.filter((x) => (x.evidence?.result as any)?.rule === "grain_key_not_null_missing")
    expect(gaps.length).toBe(1)
    expect(gaps[0].model).toBe("dim_customer_snapshot")
    expect(gaps[0].column).toBe("valid_from")
  })

  test("R20 S1: grain detector also covers source tables (per-table `columns:` + tests)", () => {
    // Source tables declare `columns:` + `tests:` at the table level;
    // grain declarations there are legitimate and were previously missed.
    const newContent = `version: 2
sources:
  - name: raw
    tables:
      - name: orders
        columns:
          - name: order_id
            data_tests: [not_null]
          - name: event_ts   # ← grain col, no not_null
        data_tests:
          - dbt_utils.unique_combination_of_columns:
              combination_of_columns: [order_id, event_ts]
`
    const f = detectSchemaYmlPatterns(
      { path: "models/sources.yml", status: "added", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent: undefined, newContent },
    )
    const gaps = f.filter((x) => (x.evidence?.result as any)?.rule === "grain_key_not_null_missing")
    expect(gaps.length).toBe(1)
    // Source-table entity is qualified as `<source>.<table>` so two
    // sources with same-named tables don't conflate.
    expect(gaps[0].model).toBe("raw.orders")
    expect(gaps[0].column).toBe("event_ts")
  })

  test("R20 S1: same source-table name in two sources does NOT conflate", () => {
    // Two sources both containing a table named `orders`. A grain gap on
    // one must not surface / suppress gaps on the other, and the finding
    // fingerprint must distinguish them.
    const newContent = `version: 2
sources:
  - name: raw
    tables:
      - name: orders
        columns:
          - name: order_id
            data_tests: [not_null]
          - name: event_ts   # ← grain col, no not_null
        data_tests:
          - dbt_utils.unique_combination_of_columns:
              combination_of_columns: [order_id, event_ts]
  - name: legacy
    tables:
      - name: orders
        columns:
          - name: order_id
            data_tests: [not_null]
          - name: event_ts   # ← same shape, same grain gap in the OTHER source
        data_tests:
          - dbt_utils.unique_combination_of_columns:
              combination_of_columns: [order_id, event_ts]
`
    const f = detectSchemaYmlPatterns(
      { path: "models/sources.yml", status: "added", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent: undefined, newContent },
    )
    const gaps = f.filter((x) => (x.evidence?.result as any)?.rule === "grain_key_not_null_missing")
    // Two distinct entities → two distinct gaps.
    expect(gaps.length).toBe(2)
    const models = new Set(gaps.map((g) => g.model))
    expect(models).toEqual(new Set(["raw.orders", "legacy.orders"]))
  })

  test("R20 S1: grain detector also covers seeds", () => {
    // Grain-key tests on seeds are rare but legal — coverage for symmetry
    // with `extractTestOccurrences` which iterates all four entity types.
    const newContent = `version: 2
seeds:
  - name: lookup
    columns:
      - name: region_id
        data_tests: [not_null]
      - name: effective_from   # ← grain col, no not_null
    data_tests:
      - dbt_utils.unique_combination_of_columns:
          combination_of_columns: [region_id, effective_from]
`
    const f = detectSchemaYmlPatterns(
      { path: "seeds/lookup.yml", status: "added", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent: undefined, newContent },
    )
    const gaps = f.filter((x) => (x.evidence?.result as any)?.rule === "grain_key_not_null_missing")
    expect(gaps.length).toBe(1)
    expect(gaps[0].model).toBe("lookup")
    expect(gaps[0].column).toBe("effective_from")
  })

  test("R20 S1: non-contracted (view) model recommends data_tests: not_null", () => {
    const newContent = `version: 2
models:
  - name: stg_billing
    columns:
      - name: metastore_id
        data_tests:
          - not_null
      - name: sku_name
        data_tests:
          - not_null
      - name: price_start_time   # ← no not_null on this grain col
    data_tests:
      - dbt_utils.unique_combination_of_columns:
          combination_of_columns:
            - metastore_id
            - sku_name
            - price_start_time
`
    const f = detectSchemaYmlPatterns(
      { path: "models/staging/stg_billing.yml", status: "added", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent: undefined, newContent },
    )
    const gap = f.find((x) => (x.evidence?.result as any)?.rule === "grain_key_not_null_missing")
    expect(gap).toBeDefined()
    // Non-contracted model → recommendation should point at `data_tests:`.
    expect(gap!.body).toContain("data_tests:")
    expect(gap!.body).not.toContain("constraints: [{type: not_null}]")
  })

  test("R20 S1: grain col covered by column-level tests: [not_null] (dbt <1.8 alias) is not a gap", () => {
    const newContent = `version: 2
models:
  - name: mrt_x
    columns:
      - name: id
        tests:
          - not_null
    data_tests:
      - dbt_utils.unique_combination_of_columns:
          combination_of_columns: [id]
`
    const f = detectSchemaYmlPatterns(
      { path: "models/marts/mrt_x.yml", status: "added", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent: undefined, newContent },
    )
    expect(f.filter((x) => (x.evidence?.result as any)?.rule === "grain_key_not_null_missing").length).toBe(0)
  })

  test("R20 S1: SCD2-style grain (change_time) missing not_null flagged (PR D F4 shape)", () => {
    const newContent = `version: 2
models:
  - name: mrt_job_tasks_inventory
    config:
      contract:
        enforced: true
    columns:
      - name: metastore_id
        constraints: [{type: not_null}]
      - name: job_id
        constraints: [{type: not_null}]
      - name: task_key
        constraints: [{type: not_null}]
      - name: change_time   # ← temporal grain, no not_null
    data_tests:
      - dbt_utils.unique_combination_of_columns:
          combination_of_columns:
            - metastore_id
            - job_id
            - task_key
            - change_time
`
    const f = detectSchemaYmlPatterns(
      { path: "models/marts/mrt_job_tasks_inventory.yml", status: "added", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent: undefined, newContent },
    )
    const gaps = f.filter((x) => (x.evidence?.result as any)?.rule === "grain_key_not_null_missing")
    expect(gaps.length).toBe(1)
    expect(gaps[0].column).toBe("change_time")
  })

  test("R20 S1: no false positive when every grain col has not_null coverage", () => {
    const newContent = `version: 2
models:
  - name: mrt_x
    columns:
      - name: a
        data_tests: [not_null]
      - name: b
        data_tests: [not_null]
    data_tests:
      - dbt_utils.unique_combination_of_columns:
          combination_of_columns: [a, b]
`
    const f = detectSchemaYmlPatterns(
      { path: "models/marts/mrt_x.yml", status: "added", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent: undefined, newContent },
    )
    expect(f.filter((x) => (x.evidence?.result as any)?.rule === "grain_key_not_null_missing").length).toBe(0)
  })

  test("R20 S1: bare unique_combination_of_columns (no `dbt_utils.` prefix) also matches", () => {
    const newContent = `version: 2
models:
  - name: mrt_x
    columns:
      - name: id
    data_tests:
      - unique_combination_of_columns:
          combination_of_columns: [id]
`
    const f = detectSchemaYmlPatterns(
      { path: "models/marts/mrt_x.yml", status: "added", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent: undefined, newContent },
    )
    expect(f.filter((x) => (x.evidence?.result as any)?.rule === "grain_key_not_null_missing").length).toBe(1)
  })

  test("R20 S1: non-contracted model — `constraints: [not_null]` does NOT count as coverage", () => {
    // On a view / non-contracted model, `constraints:` is documentation
    // only (not enforced by the DB). Only column-level `not_null` data_tests
    // should count as coverage.
    const newContent = `version: 2
models:
  - name: stg_x   # ← no config.contract.enforced
    columns:
      - name: id
        constraints:
          - type: not_null   # ← doesn't count on non-contracted model
    data_tests:
      - dbt_utils.unique_combination_of_columns:
          combination_of_columns: [id]
`
    const f = detectSchemaYmlPatterns(
      { path: "models/staging/stg_x.yml", status: "added", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent: undefined, newContent },
    )
    const gaps = f.filter((x) => (x.evidence?.result as any)?.rule === "grain_key_not_null_missing")
    expect(gaps.length).toBe(1)
    expect(gaps[0].body).toContain("data_tests:")
  })

  test("R20 S1: top-level `contract: {enforced: true}` (not nested under config:) is recognised", () => {
    // dbt supports declaring contract enforcement either at model.config.contract
    // or at model.contract directly. Both must count as contract-enforced so
    // the recommendation correctly suggests `constraints:`.
    const newContent = `version: 2
models:
  - name: mrt_x
    contract:
      enforced: true
    columns:
      - name: id
        constraints: [{type: not_null}]
      - name: change_time   # ← grain col, no not_null
    data_tests:
      - dbt_utils.unique_combination_of_columns:
          combination_of_columns: [id, change_time]
`
    const f = detectSchemaYmlPatterns(
      { path: "models/marts/mrt_x.yml", status: "added", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent: undefined, newContent },
    )
    const gaps = f.filter((x) => (x.evidence?.result as any)?.rule === "grain_key_not_null_missing")
    expect(gaps.length).toBe(1)
    expect(gaps[0].column).toBe("change_time")
    // Contract IS enforced (via top-level `contract:`) → recommendation should
    // point at `constraints:`, not data_tests.
    expect(gaps[0].body).toContain("constraints: [{type: not_null}]")
  })

  test("R20 S1: test-name match is exact, not endsWith (false-positive guard)", () => {
    // `not_unique_combination_of_columns` (fictional but plausible) or a
    // third-party macro ending in the same suffix must NOT trigger the rule.
    const newContent = `version: 2
models:
  - name: mrt_x
    columns:
      - name: id
    data_tests:
      - some_package.not_unique_combination_of_columns:
          combination_of_columns: [id]
`
    const f = detectSchemaYmlPatterns(
      { path: "models/marts/mrt_x.yml", status: "added", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent: undefined, newContent },
    )
    expect(f.filter((x) => (x.evidence?.result as any)?.rule === "grain_key_not_null_missing").length).toBe(0)
  })

  test("R20 S1: adapter case-folding — SNOWFLAKE_ID grain col matches snowflake_id column coverage", () => {
    // Snowflake folds unquoted identifiers to uppercase. If someone writes
    // `combination_of_columns: [WORKSPACE_ID]` while the column is declared
    // as `- name: workspace_id`, the coverage should still match.
    const newContent = `version: 2
models:
  - name: mrt_x
    columns:
      - name: workspace_id
        data_tests: [not_null]
    data_tests:
      - dbt_utils.unique_combination_of_columns:
          combination_of_columns: [WORKSPACE_ID]
`
    const f = detectSchemaYmlPatterns(
      { path: "models/marts/mrt_x.yml", status: "added", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent: undefined, newContent },
    )
    expect(f.filter((x) => (x.evidence?.result as any)?.rule === "grain_key_not_null_missing").length).toBe(0)
  })

  test("R20 S1: MODEL-level primary_key constraint covers every listed grain column (consensus MAJOR #1)", () => {
    // Consensus MAJOR #1 — dbt 1.5+ supports model-level constraints via
    // `constraints: [{type: primary_key, columns: [a, b]}]`. A primary key
    // inherently enforces NOT NULL on Postgres/Snowflake/BigQuery/
    // Databricks. Grain columns declared via a model-level PK constraint
    // must not be flagged as missing not_null.
    const newContent = `version: 2
models:
  - name: mrt_x
    config:
      contract:
        enforced: true
    constraints:
      - type: primary_key
        columns: [metastore_id, sku_name, price_start_time]
    columns:
      - name: metastore_id
      - name: sku_name
      - name: price_start_time
      - name: currency
    data_tests:
      - dbt_utils.unique_combination_of_columns:
          arguments:
            combination_of_columns: [metastore_id, sku_name, price_start_time]
`
    const f = detectSchemaYmlPatterns(
      { path: "models/marts/mrt_x.yml", status: "added", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent: undefined, newContent },
    )
    expect(f.filter((x) => (x.evidence?.result as any)?.rule === "grain_key_not_null_missing").length).toBe(0)
  })

  test("R20 S1: MODEL-level not_null constraint with `columns:` list covers each named column", () => {
    // Explicit multi-column form of the model-level constraint. Same
    // coverage effect as the primary_key case.
    const newContent = `version: 2
models:
  - name: mrt_x
    config:
      contract:
        enforced: true
    constraints:
      - type: not_null
        columns: [a, b]
    columns:
      - name: a
      - name: b
      - name: c
    data_tests:
      - dbt_utils.unique_combination_of_columns:
          arguments:
            combination_of_columns: [a, b]
`
    const f = detectSchemaYmlPatterns(
      { path: "models/marts/mrt_x.yml", status: "added", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent: undefined, newContent },
    )
    expect(f.filter((x) => (x.evidence?.result as any)?.rule === "grain_key_not_null_missing").length).toBe(0)
  })

  test("R20 S1: COLUMN-level primary_key constraint also counts as not_null coverage", () => {
    const newContent = `version: 2
models:
  - name: mrt_x
    config:
      contract:
        enforced: true
    columns:
      - name: id
        constraints:
          - type: primary_key
    data_tests:
      - dbt_utils.unique_combination_of_columns:
          arguments:
            combination_of_columns: [id]
`
    const f = detectSchemaYmlPatterns(
      { path: "models/marts/mrt_x.yml", status: "added", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent: undefined, newContent },
    )
    expect(f.filter((x) => (x.evidence?.result as any)?.rule === "grain_key_not_null_missing").length).toBe(0)
  })

  test("R20 S1: model-level primary_key still misses columns NOT in its list", () => {
    // Precision guard — a PK that names only some grain cols must still
    // leave the OTHER grain cols flagged.
    const newContent = `version: 2
models:
  - name: mrt_x
    config:
      contract:
        enforced: true
    constraints:
      - type: primary_key
        columns: [a]   # only covers a
    columns:
      - name: a
      - name: b
    data_tests:
      - dbt_utils.unique_combination_of_columns:
          arguments:
            combination_of_columns: [a, b]
`
    const f = detectSchemaYmlPatterns(
      { path: "models/marts/mrt_x.yml", status: "added", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent: undefined, newContent },
    )
    const gaps = f.filter((x) => (x.evidence?.result as any)?.rule === "grain_key_not_null_missing")
    expect(gaps.length).toBe(1)
    expect(gaps[0].column).toBe("b")
  })

  test("R20 S1: model-level constraints on NON-CONTRACTED model do NOT count as coverage (documentation-only)", () => {
    // Consistent with column-level rule — model-level constraints without
    // contract enforcement are documentation, not enforcement, on most
    // adapters.
    const newContent = `version: 2
models:
  - name: stg_x
    constraints:
      - type: primary_key
        columns: [a, b]
    columns:
      - name: a
      - name: b
    data_tests:
      - dbt_utils.unique_combination_of_columns:
          combination_of_columns: [a, b]
`
    const f = detectSchemaYmlPatterns(
      { path: "models/staging/stg_x.yml", status: "added", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent: undefined, newContent },
    )
    const gaps = f.filter((x) => (x.evidence?.result as any)?.rule === "grain_key_not_null_missing")
    // Both columns flagged (no test-level not_null, no contract).
    expect(gaps.length).toBe(2)
  })

  test("R20 S1: `config.contract` object without `enforced` does NOT mask a top-level `contract: {enforced: true}` (MINOR #3)", () => {
    // Consensus MINOR #3 — an earlier ternary short-circuited when
    // `cfg.contract` was any object. `config: {contract: {alias: X}}`
    // with no `enforced` key hid a top-level `contract: {enforced: true}`.
    // Now both locations are OR'd; either declaration counts.
    const newContent = `version: 2
models:
  - name: mrt_x
    config:
      contract:
        alias: SOMETHING_ELSE   # no enforced key here
    contract:
      enforced: true            # ← must still count as contracted
    columns:
      - name: id
        constraints:
          - type: not_null
      - name: change_time       # ← grain col, no not_null
    data_tests:
      - dbt_utils.unique_combination_of_columns:
          combination_of_columns: [id, change_time]
`
    const f = detectSchemaYmlPatterns(
      { path: "models/marts/mrt_x.yml", status: "added", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent: undefined, newContent },
    )
    const gaps = f.filter((x) => (x.evidence?.result as any)?.rule === "grain_key_not_null_missing")
    expect(gaps.length).toBe(1)
    expect(gaps[0].column).toBe("change_time")
    // Contract IS enforced — recommendation must point at constraints.
    expect(gaps[0].body).toContain("constraints: [{type: not_null}]")
  })

  test("R20 S1: `dbt.not_null` namespaced test alias counts as coverage (MINOR #4)", () => {
    // Consensus MINOR #4 — dbt 1.8+ allows namespaced test names. Column
    // covered by `data_tests: [dbt.not_null]` must not be flagged.
    const newContent = `version: 2
models:
  - name: mrt_x
    columns:
      - name: id
        data_tests: [dbt.not_null]
    data_tests:
      - unique_combination_of_columns:
          combination_of_columns: [id]
`
    const f = detectSchemaYmlPatterns(
      { path: "models/marts/mrt_x.yml", status: "added", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent: undefined, newContent },
    )
    expect(f.filter((x) => (x.evidence?.result as any)?.rule === "grain_key_not_null_missing").length).toBe(0)
  })

  test("R20 S1: `{name:, test_name: not_null}` alternative test form counts as coverage (MINOR #6)", () => {
    // Consensus MINOR #6 — dbt's documented alternative object form is
    // `{name: my_test, test_name: not_null, ...}`. Reading only the first
    // key returns `name` (an alias), missing the underlying test type. The
    // `test_name` field is authoritative when present.
    const newContent = `version: 2
models:
  - name: mrt_x
    columns:
      - name: id
        data_tests:
          - name: id_never_null
            test_name: not_null
    data_tests:
      - unique_combination_of_columns:
          combination_of_columns: [id]
`
    const f = detectSchemaYmlPatterns(
      { path: "models/marts/mrt_x.yml", status: "added", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent: undefined, newContent },
    )
    expect(f.filter((x) => (x.evidence?.result as any)?.rule === "grain_key_not_null_missing").length).toBe(0)
  })

  test("R20 S1: dbt 1.9+ `arguments:` nesting is recognised (real corpus shape)", () => {
    // The real internal corpus PRs use the dbt 1.9+ shape:
    // `- dbt_utils.unique_combination_of_columns: {arguments: {combination_of_columns: [...]}}`
    // Detector must recognise both nested (`arguments:`) and pre-1.9 flat forms.
    const newContent = `version: 2
models:
  - name: mrt_x
    config:
      contract:
        enforced: true
    columns:
      - name: a
        constraints: [{type: not_null}]
      - name: b   # ← missing not_null
    data_tests:
      - dbt_utils.unique_combination_of_columns:
          arguments:
            combination_of_columns: [a, b]
`
    const f = detectSchemaYmlPatterns(
      { path: "models/marts/mrt_x.yml", status: "added", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent: undefined, newContent },
    )
    const gaps = f.filter((x) => (x.evidence?.result as any)?.rule === "grain_key_not_null_missing")
    expect(gaps.length).toBe(1)
    expect(gaps[0].column).toBe("b")
  })

  test("R20 S1: does not fire when there's no unique_combination_of_columns test", () => {
    const newContent = `version: 2
models:
  - name: mrt_x
    columns:
      - name: a
      - name: b
`
    const f = detectSchemaYmlPatterns(
      { path: "models/marts/mrt_x.yml", status: "added", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent: undefined, newContent },
    )
    expect(f.filter((x) => (x.evidence?.result as any)?.rule === "grain_key_not_null_missing").length).toBe(0)
  })

  test("R20 S1: does not fire on deleted schema.yml (no current grain to guard)", () => {
    const oldContent = `version: 2
models:
  - name: mrt_x
    columns:
      - name: id
    data_tests:
      - dbt_utils.unique_combination_of_columns:
          combination_of_columns: [id]
`
    const f = detectSchemaYmlPatterns(
      { path: "models/marts/mrt_x.yml", status: "deleted", diff: undefined },
      DEFAULT_RUBRIC,
      { oldContent, newContent: undefined },
    )
    expect(f.filter((x) => (x.evidence?.result as any)?.rule === "grain_key_not_null_missing").length).toBe(0)
  })

  test("benign additive column produces NO dbt-pattern finding (precision)", () => {
    const sql = `select id, upper(status) as status_upper from {{ ref('x') }}`
    const f = detectModelPatterns(
      modelFile("models/staging/m.sql", sql, ["    upper(status) as status_upper,"]),
      sql,
      DEFAULT_RUBRIC,
    )
    expect(f.length).toBe(0)
  })
})

describe("dbt-patterns extended battery", () => {
  const M = "models/marts/m.sql"
  const fire = (newSql: string, added: string[], removed: string[] = []) =>
    detectModelPatterns(modelFile(M, newSql, added, removed), newSql, DEFAULT_RUBRIC)

  // NOTE: the base-vs-head `*_change` rules (COALESCE removed, DISTINCT/UNION flip,
  // GROUP BY change, type narrowing, removed predicate, surrogate-key change) moved to
  // the core AST `structural_diff` (tested in altimate-core + structuralChangeLane).
  test("DML in model → critical sql_correctness", () =>
    expect(has(fire("delete from t", ["delete from t where 1=1"]), "sql_correctness", "critical")).toBe(true))
  test("LIMIT in model → sql_correctness", () => expect(has(fire("x", ["limit 100"]), "sql_correctness")).toBe(true))
  test("random() → idempotency", () => expect(has(fire("x", ["select rand() as r"]), "idempotency")).toBe(true))
  test("= NULL → sql_correctness", () => expect(has(fire("x", ["where a = null"]), "sql_correctness")).toBe(true))
  test("full_refresh=true → materialization", () =>
    expect(has(fire("{{ config(full_refresh=true) }}", ["{{ config(full_refresh=true) }}"]), "materialization")).toBe(
      true,
    ))
  test("max() subquery boundary → warehouse_cost", () =>
    expect(has(fire("x", ["where ts >= (select max(ts) from {{ this }})"]), "warehouse_cost")).toBe(true))
  test("ORDER BY no LIMIT → warehouse_cost", () =>
    expect(has(fire("select a from t order by 1", ["order by 1"]), "warehouse_cost")).toBe(true))
  test("leading-wildcard LIKE → warehouse_cost", () =>
    expect(has(fire("x", ["where name like '%x'"]), "warehouse_cost")).toBe(true))
  test("constant join ON 1=1 → join_risk", () => expect(has(fire("x", ["join t on 1=1"]), "join_risk")).toBe(true))
  // hardcoded relation moved to core DBT006 (dbt_config_lint over raw Jinja).
  test("hardcoded date literal → freshness", () =>
    expect(has(fire("x", ["where created_at >= '2024-01-01'"]), "freshness")).toBe(true))
  test("timestamp→date cast → sql_correctness", () =>
    expect(has(fire("x", ["cast(order_at as date)"]), "sql_correctness")).toBe(true))
  test("HAVING without GROUP BY → sql_correctness", () =>
    expect(has(fire("select a from t having count(*) > 1", ["having count(*) > 1"]), "sql_correctness")).toBe(true))
  test("CASE without ELSE → sql_correctness", () =>
    expect(has(fire("x", ["case when a > 0 then 1 end"]), "sql_correctness")).toBe(true))
  test("comma join → join_risk", () => expect(has(fire("x", ["from a, b"]), "join_risk")).toBe(true))
  test("NATURAL JOIN → join_risk", () => expect(has(fire("x", ["natural join t"]), "join_risk")).toBe(true))
  test("self-join (same ref twice) → join_risk", () =>
    expect(
      has(
        fire("from {{ ref('o') }} a join {{ ref('o') }} b on a.id=b.id", ["join {{ ref('o') }} b on a.id=b.id"]),
        "join_risk",
      ),
    ).toBe(true))
  test("window without PARTITION BY → sql_correctness", () =>
    expect(has(fire("x", ["sum(a) over (order by b) as r"]), "sql_correctness")).toBe(true))
  test("BETWEEN on timestamp → sql_correctness", () =>
    expect(has(fire("x", ["where created_at between '2024-01-01' and '2024-12-31'"]), "sql_correctness")).toBe(true))
  test("float equality → sql_correctness", () =>
    expect(has(fire("x", ["where price = 9.99"]), "sql_correctness")).toBe(true))
  test("division no guard → sql_correctness", () =>
    expect(has(fire("x", ["select a / b as r"]), "sql_correctness")).toBe(true))
  test("AND/OR no parens → sql_correctness", () =>
    expect(has(fire("x", ["where a = 1 and b = 2 or c = 3"]), "sql_correctness")).toBe(true))
  test("OFFSET no ORDER BY → sql_correctness", () =>
    expect(has(fire("select a from t offset 5", ["offset 5"]), "sql_correctness")).toBe(true))
  test("multiple COUNT(DISTINCT) → warehouse_cost", () =>
    expect(has(fire("x", ["count(distinct a), count(distinct b)"]), "warehouse_cost")).toBe(true))

  // precision: a benign additive change fires NONE of the new detectors
  test("benign additive column → 0 findings (precision)", () =>
    expect(
      fire("select id, upper(name) as name_upper from {{ ref('x') }}", ["    upper(name) as name_upper,"]).length,
    ).toBe(0))
  test("division by literal is NOT flagged", () =>
    expect(has(fire("x", ["select amount / 100 as dollars"]), "sql_correctness")).toBe(false))
  test("safe_divide is NOT flagged", () =>
    expect(has(fire("x", ["select safe_divide(a, b) as r"]), "sql_correctness")).toBe(false))
})

describe("join predicate repeated from an earlier join", () => {
  const sql = (extra: string) =>
    [
      "select e.member_id, s.score",
      "from {{ ref('accounts') }} as e",
      "inner join",
      "    {{ ref('expected') }} as a",
      "    on e.region = a.target_region",
      "    and e.level = a.target_level",
      "inner join",
      "    scores as s",
      "    on a.target_metric = s.metric",
      `    ${extra}`,
    ].join("\n")
  const redundant = (body: string, added: string[]) =>
    detectModelPatterns(modelFile("models/m.sql", body, added), body, DEFAULT_RUBRIC).filter((f) => f.rule === "dbt-patterns:redundant-join-predicate")
  test("a later join restating an earlier join's predicate: fires on that added line", () => {
    const body = sql("and a.target_region = e.region")
    const fs = redundant(body, ["    and a.target_region = e.region"])
    expect(fs).toHaveLength(1)
    expect((fs[0].evidence?.result as { line?: string }).line?.trim()).toBe("and a.target_region = e.region")
  })
  test("twin: a predicate on the newly joined relation is silent", () => {
    const body = sql("and s.region = e.region")
    expect(redundant(body, ["    and s.region = e.region"])).toHaveLength(0)
  })
  test("after a LEFT JOIN the repeated predicate still filters: silent", () => {
    const body = sql("and a.target_region = e.region").replace("inner join\n    {{ ref('expected') }}", "left join\n    {{ ref('expected') }}")
    expect(redundant(body, ["    and a.target_region = e.region"])).toHaveLength(0)
  })
  test("predicates comparing to different literals are different predicates", () => {
    const body = [
      "select * from p",
      "inner join a on a.id = p.id and p.platform = 'web'",
      "inner join b on b.id = p.id and p.platform = 'app'",
    ].join("\n")
    expect(redundant(body, ["inner join b on b.id = p.id and p.platform = 'app'"])).toHaveLength(0)
    const same = body.replace("'app'", "'web'")
    expect(redundant(same, ["inner join b on b.id = p.id and p.platform = 'web'"])).toHaveLength(1)
  })
  test("a cross join with an alias in the chain keeps the chain", () => {
    const body = [
      "select * from claims as c",
      "inner join months as m on c.month_id = m.month_id",
      "cross join params as p",
      "left join assigned as a",
      "    on a.person_id = c.person_id",
      "    and m.month_id = c.month_id",
    ].join("\n")
    expect(redundant(body, ["    and m.month_id = c.month_id"])).toHaveLength(1)
    const bare = body.replace("cross join params as p", "cross join params")
    expect(redundant(bare, ["    and m.month_id = c.month_id"])).toHaveLength(1)
  })
  test("twin: after a cross join, a predicate on the new relation is silent", () => {
    const body = [
      "select * from claims as c",
      "inner join months as m on c.month_id = m.month_id",
      "cross join params as p",
      "left join assigned as a",
      "    on a.person_id = c.person_id",
      "    and a.month_id = c.month_id",
    ].join("\n")
    expect(redundant(body, ["    and a.month_id = c.month_id"])).toHaveLength(0)
  })
  test("the same predicate in a separate query (another CTE) is not the same join chain", () => {
    const body = [
      "with x as (select * from e join a on e.region = a.target_region),",
      "y as (select * from e join s on e.id = s.id where 1 = 1)",
      "select * from y join a on e.region = a.target_region",
    ].join("\n")
    expect(redundant(body, ["select * from y join a on e.region = a.target_region"])).toHaveLength(0)
  })
  test("an unaliased table-function join does not crash the detector and abstains", () => {
    for (const rel of ["unnest(a.arr)", "table(flatten(a.arr))"]) {
      const body = `select * from a inner join b on a.id = b.id inner join ${rel} on a.id = b.id`
      expect(() => redundant(body, [body])).not.toThrow()
      expect(redundant(body, [body])).toHaveLength(0)
    }
  })
  test("literal case is significant: 'X' and 'x' are different predicates", () => {
    const body = "select * from a inner join b on a.flag = 'X' inner join c on b.id = c.id and a.flag = 'x'"
    expect(redundant(body, [body])).toHaveLength(0)
    expect(redundant(body.replace("'x'", "'X'"), [body.replace("'x'", "'X'")])).toHaveLength(1)
  })
  test("a RIGHT or FULL join re-introduces rows: an earlier predicate repeated after it is silent", () => {
    for (const kind of ["right", "full outer"]) {
      const body = `select * from a inner join b on a.id = b.id ${kind} join c on b.id = c.id inner join d on c.id = d.id and a.id = b.id`
      expect(redundant(body, [body])).toHaveLength(0)
    }
    const inner = "select * from a inner join b on a.id = b.id inner join c on b.id = c.id inner join d on c.id = d.id and a.id = b.id"
    expect(redundant(inner, [inner])).toHaveLength(1)
  })
})

describe("cross join: flagged only when it can be a cartesian product", () => {
  // A diff with hunk headers, the shape a real PR carries: every line of `sql` is
  // added unless `context` lists it (0-based), in which case it is unchanged.
  function hunkFile(sql: string, context: number[] = []): ChangedFile {
    const lines = sql.split("\n")
    const old = lines.filter((_, i) => context.includes(i)).length
    const body = lines.map((l, i) => (context.includes(i) ? " " : "+") + l)
    return { path: "models/marts/m.sql", status: "modified", diff: [`@@ -1,${old} +1,${lines.length} @@`, ...body].join("\n") }
  }
  const run = (sql: string, context: number[] = []) => detectModelPatterns(hunkFile(sql, context), sql, DEFAULT_RUBRIC)
  // The same SQL as a diff without hunk headers (every line added).
  const runBare = (sql: string) => detectModelPatterns(modelFile("models/marts/m.sql", sql, sql.split("\n")), sql, DEFAULT_RUBRIC)
  const crossJoin = (fs: any[]) => fs.filter((f) => f.rule === "dbt-patterns:cross-join")
  const commaJoin = (fs: any[]) => fs.filter((f) => f.rule === "rule-catalog:implicit-cross-join-comma")
  const joinRisk = (fs: any[]) => fs.filter((f) => f.category === "join_risk")

  // Expansion of each row's own array: one input row becomes N rows of ITSELF, not M×N.
  const notCartesian: [string, string][] = [
    [
      "Trino: cross join unnest(sequence(...)) from a one-row CTE",
      [
        "with scheduled_repair as (",
        "    select min(day) as recovery_start_day, max(day) as last_complete_day",
        "    from {{ ref('daily_usage') }}",
        ")",
        "select with_timezone(cast(repair_day as timestamp(6)), 'UTC') as repair_ts",
        "from scheduled_repair",
        "cross join unnest(",
        "    sequence(least(recovery_start_day, last_complete_day), last_complete_day)",
        ") as repair(repair_day)",
      ].join("\n"),
    ],
    ["BigQuery: cross join unnest(arr) as x", "select o.id, item\nfrom {{ ref('orders') }} o\ncross join unnest(o.items) as item"],
    ["cross join unnest ... with ordinality", "select t.id, x, i\nfrom {{ ref('m') }} t\ncross join unnest(t.arr) with ordinality as u(x, i)"],
    ["`cross join` and `unnest(` on different lines", "select t.id, x\nfrom {{ ref('m') }} t\ncross join\n    unnest(t.arr) as u(x)"],
    ["Snowflake: cross join table(flatten(...))", "select t.id, f.value\nfrom {{ ref('m') }} t\ncross join table(flatten(input => t.payload)) f"],
    ["Snowflake: , lateral flatten(input => ...)", "select t.id, f.value\nfrom events t, lateral flatten(input => t.payload) f"],
    ["BigQuery: , unnest(arr) as x", "select t.id, x\nfrom events t, unnest(t.arr) as x"],
    ["Databricks: lateral view explode", "select t.id, x\nfrom {{ ref('m') }} t\nlateral view explode(t.arr) e as x"],
    ["Postgres: cross join lateral single-row subquery", "select a.id, x.b\nfrom {{ ref('m') }} a\ncross join lateral (select a.v + 1 as b) x"],
    [
      "cross join to an aggregate CTE with no GROUP BY",
      "with bounds as (\n    select max(day) as hi, coalesce(min(day), current_date) as lo\n    from {{ ref('daily_usage') }}\n)\nselect u.*, b.hi\nfrom {{ ref('daily_usage') }} u\ncross join bounds b",
    ],
    ["cross join to a LIMIT 1 CTE", "with latest as (\n    select * from {{ ref('m') }} order by d desc limit 1\n)\nselect a.id, l.d\nfrom {{ ref('m') }} a\ncross join latest l"],
    ["cross join to a one-row aggregate subquery", "select u.id, m.hi\nfrom {{ ref('daily_usage') }} u\ncross join (select max(day) as hi from {{ ref('daily_usage') }}) m"],
    ["cross join to a constant one-row subquery", "select u.id, p.rate\nfrom {{ ref('daily_usage') }} u\ncross join (select 0.2 as rate) p"],
    ["`cross join` inside a multi-line block comment", "select a.id\n/* the old version did\n   a cross join b here,\n   now removed */\nfrom {{ ref('m') }} a"],
    ["`cross join` inside a string literal", "select a.id, 'avoid a cross join b' as note\nfrom {{ ref('m') }} a"],
  ]
  for (const [name, sql] of notCartesian) {
    test(`not flagged: ${name}`, () => {
      expect(joinRisk(run(sql))).toEqual([])
      expect(joinRisk(runBare(sql))).toEqual([])
    })
  }

  test("not flagged: only the `cross join` line is added, the operand line is unchanged", () => {
    const sql = "select t.id, x\nfrom {{ ref('m') }} t\ncross join\n    unnest(t.arr) as u(x)"
    expect(crossJoin(run(sql, [0, 1, 3]))).toEqual([])
  })

  // Two relations whose row counts are not bounded by the text: still critical.
  const cartesian: [string, string][] = [
    ["two relations", "select * from a cross join b"],
    ["a cross join to a ref()", "select a.id, b.id\nfrom {{ ref('a') }} a\ncross join {{ ref('b') }} b"],
    ["a cross join to a multi-row CTE", "with days as (\n    select day from {{ ref('daily_usage') }} where day > '2026-01-01'\n)\nselect a.id, d.day\nfrom {{ ref('m') }} a\ncross join days d"],
    ["a cross join to a GROUP BY CTE", "with per_day as (\n    select day, max(v) as v from {{ ref('daily_usage') }} group by day\n)\nselect a.id, p.v\nfrom {{ ref('m') }} a\ncross join per_day p"],
    ["a cross join to a window-aggregate CTE (no GROUP BY, many rows)", "with w as (\n    select id, sum(v) over () as total from {{ ref('daily_usage') }}\n)\nselect a.id, w.total\nfrom {{ ref('m') }} a\ncross join w"],
    ["a cross join to a LIMIT 10 CTE", "with top10 as (\n    select * from {{ ref('m') }} order by d desc limit 10\n)\nselect a.id\nfrom {{ ref('m') }} a\ncross join top10"],
    ["a cross join to a multi-row constant subquery", "select a.id, k.k\nfrom {{ ref('m') }} a\ncross join (select 1 as k union all select 2) k"],
    ["a cross join to a subquery over a relation", "select a.id, b.id\nfrom {{ ref('a') }} a\ncross join (select id from {{ ref('b') }}) b"],
    ["unnest of an array built from a whole table", "select a.id, x\nfrom {{ ref('a') }} a\ncross join unnest((select array_agg(id) from {{ ref('b') }})) as u(x)"],
    ["a lateral subquery that reads a relation", "select a.id, x.v\nfrom {{ ref('a') }} a\ncross join lateral (select v from {{ ref('b') }}) x"],
    ["a model with an UNNEST and a real cross join", "select t.id, x, b.id\nfrom {{ ref('m') }} t\ncross join unnest(t.arr) as u(x)\ncross join {{ ref('b') }} b"],
  ]
  for (const [name, sql] of cartesian) {
    test(`flagged critical: ${name}`, () => {
      for (const fs of [run(sql), runBare(sql)]) {
        const hits = crossJoin(fs)
        expect(hits).toHaveLength(1)
        expect(hits[0].severity).toBe("critical")
      }
    })
  }

  test("flagged: a comma join to a relation after an UNNEST item", () => {
    const sql = "select m.id, l.x\nfrom members m, unnest(m.tags) t with offset pos, leak l"
    expect(commaJoin(run(sql))).toHaveLength(1)
    expect(commaJoin(run("select * from orders o, customers c"))).toHaveLength(1)
  })
})
