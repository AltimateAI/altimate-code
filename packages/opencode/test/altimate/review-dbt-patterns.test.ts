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

describe("cross join: a row expansion of the current row is not a cartesian product", () => {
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
  const head = "select t.id, x\nfrom {{ ref('orders') }} t\n"

  // The model from #1971 (Trino), as written.
  const repair = (args: string) =>
    [
      "with scheduled_repair as (",
      "    select min(day) as recovery_start_day, max(day) as last_complete_day",
      "    from {{ ref('daily_usage') }}",
      ")",
      "select with_timezone(cast(repair_day as timestamp(6)), 'UTC') as repair_ts",
      "from scheduled_repair",
      "cross join unnest(",
      `    ${args}`,
      ") as repair(repair_day)",
    ].join("\n")
  const issueArgs = "sequence(least(recovery_start_day, last_complete_day), last_complete_day)"

  // Each input row is repeated once per element of its own value: not M×N.
  const silent: [string, string][] = [
    ["cross join unnest(t.arr) as u", head + "cross join unnest(t.arr) as u"],
    ["cross join unnest(t.arr) u(x)", head + "cross join unnest(t.arr) u(x)"],
    ["cross join lateral flatten(input => t.col) f", head + "cross join lateral flatten(input => t.col) f"],
    ["cross join table(flatten(input => o.items))", "select o.id, value\nfrom {{ ref('orders') }} o\ncross join table(flatten(input => o.items))"],
    ["`cross join` and `unnest(` on different lines", head + "cross join\n  unnest(t.arr)"],
    ["cross join explode(t.arr) e", head + "cross join explode(t.arr) e"],
    ["cross join jsonb_array_elements(t.payload -> 'items') as j", head + "cross join jsonb_array_elements(t.payload -> 'items') as j"],
    ["followed by a WHERE line", head + "cross join unnest(t.arr) as u\nwhere t.id > 0"],
    ["at the end of a CTE", "with x as (\n" + head + "cross join unnest(t.arr) as u\n)\nselect * from x"],
    ["the #1971 model: a call over three lines with unqualified columns", repair(issueArgs)],
    ["cross join unnest(arr) with an unqualified column", head + "cross join unnest(arr) as u"],
    ["a call that continues on the next line", head + "cross join unnest(\n  t.arr\n) as u"],
    ["the function name on the line after `cross join`", head + "cross join\n  unnest(\n    t.arr\n  ) as u(x)"],
    ["BigQuery: cross join unnest(items) as item", head + "cross join unnest(items) as item"],
    ["`from <name> <alias> cross join …` on one line", "select t.id\nfrom orders t cross join unnest(t.arr) as u"],
    ["`t . arr` with spaces around the dot", head + "cross join unnest(t . arr) as u"],
    ["a trailing `;` after the alias", head + "cross join unnest(t.arr) u;"],
    ["extract over a column of the row", head + "cross join generate_series(1, extract(century from t.created_at)::int) g(n)"],
    ["a qualifier that is the relation's name", "select orders.id\nfrom analytics.orders\ncross join unnest(orders.arr) as u"],
    ["a qualifier that is the relation's full name", "select 1\nfrom analytics.orders\ncross join unnest(analytics.orders.arr) as u"],
    ["a struct field of the alias's column", head + "cross join unnest(t.payload.items) as u"],
    ["a CRLF model with a `--` line between `cross join` and the call", "select t.id\r\nfrom orders t\r\ncross join\r\n-- ids\r\nunnest(t.arr) u\r\n"],
  ]
  for (const [name, sql] of silent) {
    test(`not flagged: ${name}`, () => {
      expect(crossJoin(run(sql))).toEqual([])
      expect(crossJoin(runBare(sql))).toEqual([])
    })
  }

  // A second relation, a constant expansion, or anything not read cleanly: still critical.
  const critical: [string, string][] = [
    ["cross join customers c", head + "cross join customers c"],
    ["a cross join to a ref()", head + "cross join {{ ref('customers') }} c"],
    ["unnest(array[1,2,3])", head + "cross join unnest(array[1,2,3]) as u(x)"],
    ["generate_series(1,10)", head + "cross join generate_series(1,10) as g(n)"],
    ["unnest of a dbt var", head + "cross join unnest({{ var('ids') }}) as u"],
    ["unnest(1.5)", head + "cross join unnest(1.5) as u"],
    ["unnest(:ids)", head + "cross join unnest(:ids) as u"],
    ["the #1971 model with sequence(1, 10)", repair("sequence(1, 10)")],
    ["the #1971 model with sequence(current_date, current_date)", repair("sequence(current_date, current_date)")],
    ["the #1971 model followed by `, customers c`", repair(issueArgs) + "\n, customers c"],
    ["a multi-line call that never closes", head + "cross join unnest(\n  t.arr\n  , t.b\nwhere t.id > 0"],
    ["a multi-line call whose window holds a subquery", head + "cross join unnest(\n  (select array_agg(c.id) from customers c)\n) as u"],
    ["a multi-line call with a block comment", head + "cross join unnest(\n  /* ids */ t.arr\n) as u"],
    ["a multi-line call with a Jinja tag", head + "cross join unnest(\n  {{ col }}\n) as u"],
    ["a call that closes after 20 lines", head + "cross join unnest(\n" + "  t.arr\n".repeat(20) + ") as u"],
    ["a lambda over a constant array", head + "cross join unnest(transform(array[1, 2, 3], v -> v * 2)) as u"],
    ["a cast of a literal to a type", head + "cross join unnest(cast(array[1] as array<int64>)) as u"],
    ["a constant with a typed array", head + "cross join unnest(array<int64>[1, 2, 3]) as u"],
    ["a constant array of typed structs", head + "cross join unnest(array<struct<a int64>>[(1), (2)]) as x"],
    ["a constant cast to a row type", head + "cross join unnest(cast(array[1] as array(row(a int)))) as x"],
    // Whatever follows the call must be a clause keyword, `)` or the end: an alias on the next line, a
    // join or a comma keeps the finding.
    ["an alias on the next line, then a comma join", head + "cross join unnest(t.arr)\n  u, customers c"],
    ["`as u(x)` on the next line, then a comma join", head + "cross join unnest(t.arr)\n  as u(x), customers c"],
    ["lateral flatten with its alias on the next line", head + "cross join lateral flatten(input => t.col)\n  f, customers c"],
    ["the same in upper case", "SELECT T.ID, X\nFROM ORDERS T\nCROSS JOIN UNNEST(T.ARR)\n  U, CUSTOMERS C"],
    ["a derived table aliased on the line after `)`, then a comma join", "select * from (\n" + head + "cross join unnest(t.arr) u\n)\nsub, customers c"],
    ["a derived table with `as sub` after `)`, then a comma join", "select * from (\n" + head + "cross join unnest(t.arr) u\n)\nas sub, customers c"],
    ["`join … on true` on the next line", head + "cross join unnest(t.arr) as u\njoin customers c on true"],
    ["`natural join` on the next line", head + "cross join unnest(t.arr) as u\nnatural join customers c"],
    ["`with offset` on the next line", head + "cross join unnest(t.arr) as u\nwith offset as pos"],
    ["`with ordinality` on the next line", head + "cross join unnest(t.arr)\nwith ordinality as u(x, i)"],
    ["another cross join on the next line", head + "cross join unnest(t.arr) as u\ncross join customers c"],
    // A comma join before the cross join is a cartesian product the line would otherwise hide.
    ["a leading-comma join on the line before", "select t.id\nfrom orders t\n, customers c\ncross join unnest(t.arr) u"],
    ["a comma join in the FROM line before", "select t.id\nfrom orders t, customers c\ncross join unnest(t.arr) u"],
    ["no FROM within 20 lines before", "select t.id\n" + "-- x\n".repeat(2) + "  a\n".repeat(21) + "cross join unnest(t.arr) u"],
    // Parentheses inside quotes do not close the call.
    ["a `(` inside a string, then a comma join in the CTE", "with x as (\n  select t.id from orders t\n  cross join unnest(string_to_array(t.path, '(')) as p(part)\n  , customers c\n)\nselect * from x"],
    ["a `(` inside a string, comma join on the same line", head + "cross join unnest(string_to_array(t.path, '(')) as p(part), customers c"],
    ["a `(` inside a string, then `join … on true`", "with x as (\n  select t.id from orders t\n  cross join unnest(string_to_array(t.path, '(')) as p(part)\n  join customers c on true\n)\nselect * from x"],
    ["a `(` inside a string in a derived table", "select * from (\n  select t.id from orders t\n  cross join unnest(string_to_array(t.path, '(')) as p(part)\n  , customers c\n) q"],
    ["a dollar-quoted `(`", "with x as (\n  select t.id from orders t\n  cross join unnest(string_to_array(t.path, $$($$)) as p(part)\n  , customers c\n)\nselect * from x"],
    ["a `(` inside a quoted identifier", "with x as (\n  select t.id from orders t\n  cross join unnest(t.\"b(c\") as p(part)\n  , customers c\n)\nselect * from x"],
    // Constant arguments written with words that are not columns.
    ["an interval with a plural unit", head + "cross join generate_series(date '2020-01-01', current_date, interval 1 days) as g(d)"],
    ["a lambda keyword", head + "cross join unnest(list_transform([1, 2, 3], lambda v: v * 2)) as u"],
    ["a list comprehension", head + "cross join unnest([v * 2 for v in [1, 2, 3]]) as u"],
    ["interval 1 isoweek", head + "cross join generate_series(current_date, current_date + interval 1 isoweek) as g(d)"],
    ["interval '1-2' year to month", head + "cross join generate_series(current_date, current_date + interval '1-2' year to month) as g(d)"],
    ["date(current_datetime)", head + "cross join unnest(generate_date_array(date(current_datetime), date(current_datetime))) as d"],
    ["current_path", head + "cross join unnest(split(current_path, ',')) as u"],
    ["a placeholder in braces", head + "cross join unnest(${ids}) as u"],
    ["a bare e", head + "cross join unnest(array[e, 2]) as u"],
    ["generate_series to sysdate", head + "cross join generate_series('2020-01-01'::date, sysdate, interval '1 day') as g(d)"],
    ["a qualified name only inside a string", head + "cross join unnest(split('t.a,t.b', ',')) as u"],
    ["a schema-qualified function argument", head + "cross join unnest(util.ids()) as u"],
    ["an array built by a subquery", head + "cross join unnest((select array_agg(c.id) from customers c)) as u"],
    ["table(generator(rowcount=>10))", head + "cross join table(generator(rowcount=>10)) g"],
    ["table() over a user table function", head + "cross join table(my_udtf(t.id)) u"],
    ["a comma join after the expansion", head + "cross join unnest(t.arr) u, customers c"],
    ["a comma join on the next line", head + "cross join unnest(t.arr) u\n, customers c"],
    ["a comma join after a comment line", head + "cross join unnest(t.arr) u\n-- more\n, customers c"],
    ["a comma join after a closing paren line", head + "cross join unnest(t.arr) u\n)\n, customers c"],
    ["a Jinja block on the next line", head + "cross join unnest(t.arr) u\n{% if x %}\n, customers c\n{% endif %}"],
    ["more text after the alias", head + "cross join unnest(t.arr) u join customers c on true"],
    ["a keyword where the alias goes", head + "cross join unnest(t.arr) join\n  customers c on true"],
    ["a second cross join on the line", head + "cross join unnest(t.arr) u cross join customers c"],
    ["a function not in the list", head + "cross join json_each_text(t.payload) j"],
    ["PIVOT in a derived table", head + "cross join (select * from sales pivot(sum(amt) for month in ('jan', 'feb')) p) q"],
    ["the operand line is unchanged", head + "cross join\n  customers c"],
    // A quote or comment the line-based reading does not understand cannot hide a later cross join.
    ["after a backslash-escaped quote", "select replace(a.name, '\\'', '') as n, a.id\nfrom orders a\ncross join customers b"],
    ["after 'it\\'s'", "select 'it\\'s' as n, a.id\nfrom orders a\ncross join customers b"],
    ["after a Jinja set with an escaped quote", "{% set note = 'don\\'t' %}\nselect a.id\nfrom orders a\ncross join customers b"],
    ["after a # comment", "# don't touch\nselect a.id\nfrom orders a\ncross join customers b"],
    ["after a backtick identifier with an apostrophe", "select a.id\nfrom `proj`.`ds`.`cust's` a\ncross join customers b"],
    ["after a $x$ column name", "select a.id, a.v$x$ as p\nfrom orders a\ncross join customers b"],
  ]
  for (const [name, sql] of critical) {
    test(`still critical: ${name}`, () => {
      for (const fs of [run(sql), runBare(sql)]) {
        const hits = crossJoin(fs)
        expect(hits).toHaveLength(1)
        expect(hits[0].severity).toBe("critical")
      }
    })
  }

  // Third review: real multiplications the earlier FROM read-back missed (multi-line subqueries,
  // comments, IS DISTINCT FROM, clause keywords in derived tables, set operators, outer columns).
  const review3: [string, string][] = [
    ["where derived", "select sub.id, c.name\nfrom (\n  select t.id from orders t\n  cross join unnest(t.arr) u\n  where t.id > 0\n) sub, customers c"],
    ["where derived nl", "select sub.id, c.name\nfrom (\n  select t.id from orders t\n  cross join unnest(t.arr) u\n  where t.id > 0\n) sub\n, customers c"],
    ["where derived join true", "select sub.id, c.name\nfrom (\n  select t.id from orders t\n  cross join unnest(t.arr) u\n  where t.id > 0\n) sub\njoin customers c on true"],
    ["where sameline", "select sub.id\nfrom (\n  select t.id from orders t\n  cross join unnest(t.arr) u where t.id > 0) sub, customers c"],
    ["limit derived", "select sub.id, c.name\nfrom (\n  select t.id from orders t\n  cross join unnest(t.arr) u\n  limit 10\n) sub, customers c"],
    ["group derived", "select sub.id, c.name\nfrom (\n  select t.id from orders t\n  cross join unnest(t.arr) u\n  group by t.id\n) sub, customers c"],
    ["order derived", "select sub.id, c.name\nfrom (\n  select t.id from orders t\n  cross join unnest(t.arr) u\n  order by t.id\n) sub, customers c"],
    ["qualify derived", "select sub.id, c.name\nfrom (\n  select t.id from orders t\n  cross join unnest(t.arr) u\n  qualify row_number() over (partition by t.id order by u) = 1\n) sub, customers c"],
    ["window derived", "select sub.id, c.name\nfrom (\n  select t.id from orders t\n  cross join unnest(t.arr) u\n  window w as (partition by t.id)\n) sub, customers c"],
    ["fetch derived", "select sub.id, c.name\nfrom (\n  select t.id from orders t\n  cross join unnest(t.arr) u\n  fetch first 5 rows only\n) sub, customers c"],
    ["having derived", "select sub.id, c.name\nfrom (\n  select t.id from orders t\n  cross join unnest(t.arr) u\n  group by t.id having count(*) > 1\n) sub, customers c"],
    ["where lateral paren", "select o.id\nfrom orders o\n, lateral (\n  select t.id from items t\n  cross join unnest(t.arr) u\n  where t.oid = o.id\n) sub, customers c"],
    ["scalar subq where", "select\n  (select count(*) from items i cross join unnest(i.tags) g where i.id > 0) as n,\n  t.id\nfrom orders t\n, customers c"],
    ["union comma", "select t.id from orders t\ncross join unnest(t.arr) u\nunion all\nselect o.id from orders o\n, customers c"],
    ["union comma where", "select t.id from orders t\ncross join unnest(t.arr) u\nwhere t.id > 0\nunion all\nselect o.id\nfrom orders o\n, customers c"],
    ["except comma", "select t.id from orders t\ncross join unnest(t.arr) u\nexcept\nselect o.id from orders o\n, customers c"],
    ["cte outer comma nl", "with x as (\n  select t.id from orders t\n  cross join unnest(t.arr) u\n)\nselect *\nfrom x\n, customers c"],
    ["cte where outer comma nl", "with x as (\n  select t.id from orders t\n  cross join unnest(t.arr) u\n  where t.id > 0\n)\nselect *\nfrom x\n, customers c"],
    ["cte outer comma sameline", "with x as (\n  select t.id from orders t\n  cross join unnest(t.arr) u\n)\nselect * from x, customers c"],
    ["block comment from", "select t.id\nfrom orders t\n, customers c\n/*\n  from legacy_orders\n*/\ncross join unnest(t.arr) u"],
    ["jinja comment from", "select t.id\nfrom orders t\n, customers c\n{#\n  from legacy_orders\n#}\ncross join unnest(t.arr) u"],
    ["distinct from", "select t.id\nfrom orders t\n, customers c\njoin z on t.k is not distinct from z.k\ncross join unnest(t.arr) u"],
    ["distinct from2", "select t.id\nfrom orders t\n, customers c\njoin z on t.k is distinct from z.k\ncross join unnest(t.arr) u"],
    ["distinct from sameline op", "select t.id\nfrom orders t\n, customers c\njoin z on t.k is distinct from z.k cross join unnest(t.arr) u"],
    ["qualify alias same", "select t.id\nfrom orders t\ncross join unnest(t.arr) qualify, customers c"],
    ["fetch alias same", "select t.id\nfrom orders t\ncross join unnest(t.arr) fetch, customers c"],
    ["window alias same", "select t.id\nfrom orders t\ncross join unnest(t.arr) window, customers c"],
    ["qualify alias next", "select t.id\nfrom orders t\ncross join unnest(t.arr)\n  qualify, customers c"],
    ["fetch alias next", "select t.id\nfrom orders t\ncross join unnest(t.arr)\n  fetch, customers c"],
    ["dollar alias next", "select t.id\nfrom orders t\ncross join unnest(t.arr)\n  order$x, customers c"],
    ["dollar alias next2", "select t.id\nfrom orders t\ncross join unnest(t.arr)\n  where$u, customers c"],
    ["dollar alias flatten", "select t.id\nfrom orders t\ncross join table(flatten(input => t.arr))\n  limit$f, customers c"],
    ["where id alias comma", "select t.id\nfrom orders t\ncross join unnest(t.arr)\n  where_id, customers c"],
    ["correlated scalar", "select o.id,\n  (select count(*) from products p\n   cross join unnest(o.skus) s\n   where p.active) as n\nfrom orders o"],
    ["correlated bare", "select o.id,\n  (select count(*) from products p\n   cross join unnest(skus) s\n   where p.active) as n\nfrom orders o"],
    ["cte name qualified", "with ids as (select [1,2,3] as arr)\nselect t.id\nfrom orders t\ncross join unnest(ids.arr) u"],
    ["tabs comma", "select t.id\nfrom\torders t\ncross\tjoin\tunnest(t.arr)\tu,\tcustomers c"],
    ["crlf comma next", "select t.id\r\nfrom orders t\r\ncross join unnest(t.arr) u\r\n, customers c\r\n"],
    ["crlf derived where", "select sub.id, c.name\r\nfrom (\r\n  select t.id from orders t\r\n  cross join unnest(t.arr) u\r\n  where t.id > 0\r\n) sub, customers c"],
    ["blank then comma", "select t.id\nfrom orders t\ncross join unnest(t.arr) u\n\n\n\n, customers c"],
    ["comment lines then comma", "select t.id\nfrom orders t\ncross join unnest(t.arr) u\n-- where\n-- where\n, customers c"],
    ["block comment where then comma", "select t.id\nfrom orders t\ncross join unnest(t.arr) u\n/* where */ , customers c"],
    ["block ml where then comma", "select t.id\nfrom orders t\ncross join unnest(t.arr) u\n/*\nwhere\n*/\n, customers c"],
    ["jinja ml where then comma", "select t.id\nfrom orders t\ncross join unnest(t.arr) u\n{#\nwhere\n#}\n, customers c"],
    ["unicode const", "select t.id\nfrom orders t\ncross join unnest([1, 2, 3]) as ü(x), customers c"],
    ["unicode alias comma", "select t.id\nfrom orders t\ncross join unnest(t.arr) ü, customers c"],
    ["ml derived join before", "select t.id\nfrom orders t\n, customers c\njoin (\n  select k from z\n) zz on zz.k = t.k\ncross join unnest(t.arr) u"],
    ["ml derived leftjoin before", "select t.id\nfrom orders t, customers c\nleft join (\n  select k\n  from z\n  group by k\n) zz on zz.k = t.k\ncross join unnest(t.arr) as u(x)\nwhere t.id > 0"],
    ["ml in subq on", "select t.id\nfrom orders t\n, customers c\njoin z on z.k in (\n  select k from z\n)\ncross join unnest(t.arr) u"],
    ["ml extract on", "select t.id\nfrom orders t\n, customers c\njoin z on z.k = extract(\n  day from t.d\n)\ncross join unnest(t.arr) u"],
    ["ml scalar select list from paren", "select t.id\nfrom orders t\n, customers c\njoin z on z.k = (\n  select max(k) from z\n)\ncross join unnest(t.arr) u"],
    ["a derived table with its FROM on its own line, then `where` and `) sub, c`", "select sub.id\nfrom (\n  select t.id\n  from orders t\n  cross join unnest(t.arr) u\n  where t.id > 0\n) sub, customers c"],
    ["a derived table with its FROM on its own line, then `limit` and `, c` on the next line", "select sub.id\nfrom (\n  select t.id\n  from orders t\n  cross join unnest(t.arr) u\n  limit 10\n) sub\n, customers c"],
    ["union all after the expansion", "select t.id\nfrom orders t\ncross join unnest(t.arr) u\nunion all\nselect o.id from orders o\n, customers c"],
    ["where, then union all", "select t.id\nfrom orders t\ncross join unnest(t.arr) u\nwhere t.id > 0\nunion all\nselect o.id\nfrom orders o\n, customers c"],
    ["a correlated column from the outer query", "select o.id,\n  (select count(*)\n   from products p\n   cross join unnest(o.skus) s\n   where p.active) as n\nfrom orders o"],
    ["a qualifier that is not the FROM's alias", "select t.id\nfrom orders t\ncross join unnest(c.arr) u"],
    ["a keyword followed by `(` after the call", "select t.id\nfrom orders t\ncross join unnest(t.arr) u\nwhere (t.id > 0)"],
    ["a select-list item before `from` on the FROM line", "select t.id from orders t\ncross join unnest(t.arr) u"],
    ["a quoted alias after the call", "select t.id\nfrom orders t\ncross join unnest(t.arr) \"u\""],
    ["a quoted alias on the next line", "select t.id\nfrom orders t\ncross join unnest(t.arr)\n\"u\""],
    ["`o . arr` with spaces around the dot, from an outer query", "select t.id\nfrom items t\ncross join unnest(o . arr) u"],
    ["`o . \"arr\"` with a quoted column, from an outer query", "select t.id\nfrom items t\ncross join unnest(o . \"arr\") u"],
    ["`t . \"arr\"` with a quoted column", "select t.id\nfrom items t\ncross join unnest(t . \"arr\") u"],
    ["a schema that is not the relation's", "select 1\nfrom analytics.orders\ncross join unnest(staging.orders.arr) as u"],
    ["a qualified quoted column beside a valid one", "select 1\nfrom analytics.orders\ncross join unnest(analytics.orders.arr, analytics.orders.\"more\") u(a, b)"],
    ["a quoted column of another relation beside a valid one", "select t.id\nfrom orders t\ncross join unnest(t.arr, x.\"more\") u(a, b)"],
    ["a quoted qualifier and column beside a valid one", "select t.id\nfrom orders t\ncross join unnest(t.arr, \"x\".\"more\") u(a, b)"],
    ["a bare quoted column beside a valid one", "select t.id\nfrom orders t\ncross join unnest(t.arr, \"more\") u(a, b)"],
    ["the table name when the relation has an alias", "select 1\nfrom analytics.orders o\ncross join unnest(orders.arr) as u"],
    ["an extract date part over a constant", head + "cross join generate_series(1, extract(century from date '2024-01-01')::int) g(n)"],
    ["a block comment line between `cross join` and the call", head + "cross join\n/* note */\nunnest(t.arr) u"],
    ["a line over 20,000 characters between `cross join` and the call", head + "cross join\n" + " ".repeat(20_001) + "x\nunnest(t.arr) u"],
    ["a join between the FROM and the cross join", "select t.id\nfrom orders t\njoin z on z.k = t.k\ncross join unnest(t.arr) u"],
  ]
  for (const [name, sql] of review3) {
    test(`still critical: ${name}`, () => {
      for (const fs of [run(sql), runBare(sql)]) {
        const hits = crossJoin(fs)
        expect(hits).toHaveLength(1)
        expect(hits[0].severity).toBe("critical")
      }
    })
  }

  // Fourth review: text that only looks like a comment or a FROM, a derived table without an
  // alias at the end of input, and backslash-escaped quotes after the call.
  const review4: [string, string][] = [
    ["blockcmt dashdash close", "select t.id\nfrom customers c /* legacy:\nfrom orders t\n-- */, orders t\ncross join unnest(t.arr) u"],
    ["blockcmt dashdash close join", "select t.id\nfrom orders t\njoin customers c on true /* legacy:\nfrom orders t\n-- */\ncross join unnest(t.arr) u"],
    ["jinja cmt in dashdash", "select t.id\nfrom orders t\n, customers c\n-- {#\nfrom orders t\n-- #}\ncross join unnest(t.arr) u"],
    ["jinja else in dashdash", "select t.id\n{% if is_incremental() %}\nfrom orders t\n-- {% else %} from orders t, customers c {% endif %}\ncross join unnest(t.arr) u"],
    ["string dashdash", "select t.id, 'legacy:\nfrom orders t\n--' as note from customers c, orders t\ncross join unnest(arr) u"],
    ["distinct from split", "select t.id\nfrom orders t\njoin customers c on t.k is not distinct\nfrom t.k\ncross join unnest(arr) u"],
    ["distinct from split q", "select t.id\nfrom orders t\njoin customers c on c.id is not distinct\nfrom c.id\ncross join unnest(t.arr) u"],
    ["prevline comma", "select t.id\nfrom customers c,\nfrom orders t\ncross join unnest(t.arr) u"],
    ["from date line", "select t.id\nfrom orders t\n, customers c\nfrom_date\ncross join unnest(t.arr) u"],
    ["extract line", "select extract(year from t.d)\nfrom orders t\n, customers c\ncross join unnest(t.arr) u"],
    ["jinja if before", "select t.id\nfrom orders t\n{% if x %}, customers c{% endif %}\ncross join unnest(t.arr) u"],
    ["jinja if lines", "select t.id\nfrom orders t\n{% if true %}\n, customers c\n{% endif %}\ncross join unnest(t.arr) u"],
    ["ref multiline", "select t.id\nfrom {{ ref(\n'orders') }} t, customers c\ncross join unnest(t.arr) u"],
    ["ref multiline2", "select t.id\nfrom customers c, {{ ref(\n'orders') }} t\ncross join unnest(t.arr) u"],
    ["ref tilde", "select t.id\nfrom {{ ref('orders') ~ ', customers c' }} t\ncross join unnest(t.arr) u"],
    ["duck fromfirst sub eof", "select *\nfrom customers c, (\n  from orders t\n  cross join unnest(t.arr) u\n)"],
    ["derived noalias eof", "select *\nfrom customers c, (\n  select t.id\n  from orders t\n  cross join unnest(t.arr) u\n)"],
    ["derived noalias eof lead", "select *\nfrom customers c\n, (\n  select t.id\n  from orders t\n  cross join unnest(t.arr) u\n)"],
    ["derived noalias where eof", "select *\nfrom customers c, (\n  select t.id\n  from orders t\n  cross join unnest(t.arr) u\n  where t.id > 0\n)"],
    ["derived noalias semicolon", "select *\nfrom customers c, (\n  select t.id\n  from orders t\n  cross join unnest(t.arr) u\n);"],
    ["lateral noalias eof", "select *\nfrom customers c, lateral (\n  select t.id\n  from orders t\n  cross join unnest(t.arr) u\n)"],
    ["join no on eof", "select *\nfrom customers c\njoin (\n  select t.id\n  from orders t\n  cross join unnest(t.arr) u\n)"],
    ["nested paren eof", "select *\nfrom customers c, ((\n  select t.id\n  from orders t\n  cross join unnest(t.arr) u\n))"],
    ["cap 199", "select s.id\nfrom (\n  select t.id\n  from orders t\n  cross join unnest(t.arr) u\n  where true\n    and t.id <> 1000\n    and t.id <> 1001\n    and t.id <> 1002\n    and t.id <> 1003\n    and t.id <> 1004\n    and t.id <> 1005\n    and t.id <> 1006\n    and t.id <> 1007\n    and t.id <> 1008\n    and t.id <> 1009\n    and t.id <> 1010\n    and t.id <> 1011\n    and t.id <> 1012\n    and t.id <> 1013\n    and t.id <> 1014\n    and t.id <> 1015\n    and t.id <> 1016\n    and t.id <> 1017\n    and t.id <> 1018\n    and t.id <> 1019\n    and t.id <> 1020\n    and t.id <> 1021\n    and t.id <> 1022\n    and t.id <> 1023\n    and t.id <> 1024\n    and t.id <> 1025\n    and t.id <> 1026\n    and t.id <> 1027\n    and t.id <> 1028\n    and t.id <> 1029\n    and t.id <> 1030\n    and t.id <> 1031\n    and t.id <> 1032\n    and t.id <> 1033\n    and t.id <> 1034\n    and t.id <> 1035\n    and t.id <> 1036\n    and t.id <> 1037\n    and t.id <> 1038\n    and t.id <> 1039\n    and t.id <> 1040\n    and t.id <> 1041\n    and t.id <> 1042\n    and t.id <> 1043\n    and t.id <> 1044\n    and t.id <> 1045\n    and t.id <> 1046\n    and t.id <> 1047\n    and t.id <> 1048\n    and t.id <> 1049\n    and t.id <> 1050\n    and t.id <> 1051\n    and t.id <> 1052\n    and t.id <> 1053\n    and t.id <> 1054\n    and t.id <> 1055\n    and t.id <> 1056\n    and t.id <> 1057\n    and t.id <> 1058\n    and t.id <> 1059\n    and t.id <> 1060\n    and t.id <> 1061\n    and t.id <> 1062\n    and t.id <> 1063\n    and t.id <> 1064\n    and t.id <> 1065\n    and t.id <> 1066\n    and t.id <> 1067\n    and t.id <> 1068\n    and t.id <> 1069\n    and t.id <> 1070\n    and t.id <> 1071\n    and t.id <> 1072\n    and t.id <> 1073\n    and t.id <> 1074\n    and t.id <> 1075\n    and t.id <> 1076\n    and t.id <> 1077\n    and t.id <> 1078\n    and t.id <> 1079\n    and t.id <> 1080\n    and t.id <> 1081\n    and t.id <> 1082\n    and t.id <> 1083\n    and t.id <> 1084\n    and t.id <> 1085\n    and t.id <> 1086\n    and t.id <> 1087\n    and t.id <> 1088\n    and t.id <> 1089\n    and t.id <> 1090\n    and t.id <> 1091\n    and t.id <> 1092\n    and t.id <> 1093\n    and t.id <> 1094\n    and t.id <> 1095\n    and t.id <> 1096\n    and t.id <> 1097\n    and t.id <> 1098\n    and t.id <> 1099\n    and t.id <> 1100\n    and t.id <> 1101\n    and t.id <> 1102\n    and t.id <> 1103\n    and t.id <> 1104\n    and t.id <> 1105\n    and t.id <> 1106\n    and t.id <> 1107\n    and t.id <> 1108\n    and t.id <> 1109\n    and t.id <> 1110\n    and t.id <> 1111\n    and t.id <> 1112\n    and t.id <> 1113\n    and t.id <> 1114\n    and t.id <> 1115\n    and t.id <> 1116\n    and t.id <> 1117\n    and t.id <> 1118\n    and t.id <> 1119\n    and t.id <> 1120\n    and t.id <> 1121\n    and t.id <> 1122\n    and t.id <> 1123\n    and t.id <> 1124\n    and t.id <> 1125\n    and t.id <> 1126\n    and t.id <> 1127\n    and t.id <> 1128\n    and t.id <> 1129\n    and t.id <> 1130\n    and t.id <> 1131\n    and t.id <> 1132\n    and t.id <> 1133\n    and t.id <> 1134\n    and t.id <> 1135\n    and t.id <> 1136\n    and t.id <> 1137\n    and t.id <> 1138\n    and t.id <> 1139\n    and t.id <> 1140\n    and t.id <> 1141\n    and t.id <> 1142\n    and t.id <> 1143\n    and t.id <> 1144\n    and t.id <> 1145\n    and t.id <> 1146\n    and t.id <> 1147\n    and t.id <> 1148\n    and t.id <> 1149\n    and t.id <> 1150\n    and t.id <> 1151\n    and t.id <> 1152\n    and t.id <> 1153\n    and t.id <> 1154\n    and t.id <> 1155\n    and t.id <> 1156\n    and t.id <> 1157\n    and t.id <> 1158\n    and t.id <> 1159\n    and t.id <> 1160\n    and t.id <> 1161\n    and t.id <> 1162\n    and t.id <> 1163\n    and t.id <> 1164\n    and t.id <> 1165\n    and t.id <> 1166\n    and t.id <> 1167\n    and t.id <> 1168\n    and t.id <> 1169\n    and t.id <> 1170\n    and t.id <> 1171\n    and t.id <> 1172\n    and t.id <> 1173\n    and t.id <> 1174\n    and t.id <> 1175\n    and t.id <> 1176\n    and t.id <> 1177\n    and t.id <> 1178\n    and t.id <> 1179\n    and t.id <> 1180\n    and t.id <> 1181\n    and t.id <> 1182\n    and t.id <> 1183\n    and t.id <> 1184\n    and t.id <> 1185\n    and t.id <> 1186\n    and t.id <> 1187\n    and t.id <> 1188\n    and t.id <> 1189\n    and t.id <> 1190\n    and t.id <> 1191\n    and t.id <> 1192\n    and t.id <> 1193\n    and t.id <> 1194\n    and t.id <> 1195\n    and t.id <> 1196\n    and t.id <> 1197\n) s, customers c"],
    ["cap 200", "select s.id\nfrom (\n  select t.id\n  from orders t\n  cross join unnest(t.arr) u\n  where true\n    and t.id <> 1000\n    and t.id <> 1001\n    and t.id <> 1002\n    and t.id <> 1003\n    and t.id <> 1004\n    and t.id <> 1005\n    and t.id <> 1006\n    and t.id <> 1007\n    and t.id <> 1008\n    and t.id <> 1009\n    and t.id <> 1010\n    and t.id <> 1011\n    and t.id <> 1012\n    and t.id <> 1013\n    and t.id <> 1014\n    and t.id <> 1015\n    and t.id <> 1016\n    and t.id <> 1017\n    and t.id <> 1018\n    and t.id <> 1019\n    and t.id <> 1020\n    and t.id <> 1021\n    and t.id <> 1022\n    and t.id <> 1023\n    and t.id <> 1024\n    and t.id <> 1025\n    and t.id <> 1026\n    and t.id <> 1027\n    and t.id <> 1028\n    and t.id <> 1029\n    and t.id <> 1030\n    and t.id <> 1031\n    and t.id <> 1032\n    and t.id <> 1033\n    and t.id <> 1034\n    and t.id <> 1035\n    and t.id <> 1036\n    and t.id <> 1037\n    and t.id <> 1038\n    and t.id <> 1039\n    and t.id <> 1040\n    and t.id <> 1041\n    and t.id <> 1042\n    and t.id <> 1043\n    and t.id <> 1044\n    and t.id <> 1045\n    and t.id <> 1046\n    and t.id <> 1047\n    and t.id <> 1048\n    and t.id <> 1049\n    and t.id <> 1050\n    and t.id <> 1051\n    and t.id <> 1052\n    and t.id <> 1053\n    and t.id <> 1054\n    and t.id <> 1055\n    and t.id <> 1056\n    and t.id <> 1057\n    and t.id <> 1058\n    and t.id <> 1059\n    and t.id <> 1060\n    and t.id <> 1061\n    and t.id <> 1062\n    and t.id <> 1063\n    and t.id <> 1064\n    and t.id <> 1065\n    and t.id <> 1066\n    and t.id <> 1067\n    and t.id <> 1068\n    and t.id <> 1069\n    and t.id <> 1070\n    and t.id <> 1071\n    and t.id <> 1072\n    and t.id <> 1073\n    and t.id <> 1074\n    and t.id <> 1075\n    and t.id <> 1076\n    and t.id <> 1077\n    and t.id <> 1078\n    and t.id <> 1079\n    and t.id <> 1080\n    and t.id <> 1081\n    and t.id <> 1082\n    and t.id <> 1083\n    and t.id <> 1084\n    and t.id <> 1085\n    and t.id <> 1086\n    and t.id <> 1087\n    and t.id <> 1088\n    and t.id <> 1089\n    and t.id <> 1090\n    and t.id <> 1091\n    and t.id <> 1092\n    and t.id <> 1093\n    and t.id <> 1094\n    and t.id <> 1095\n    and t.id <> 1096\n    and t.id <> 1097\n    and t.id <> 1098\n    and t.id <> 1099\n    and t.id <> 1100\n    and t.id <> 1101\n    and t.id <> 1102\n    and t.id <> 1103\n    and t.id <> 1104\n    and t.id <> 1105\n    and t.id <> 1106\n    and t.id <> 1107\n    and t.id <> 1108\n    and t.id <> 1109\n    and t.id <> 1110\n    and t.id <> 1111\n    and t.id <> 1112\n    and t.id <> 1113\n    and t.id <> 1114\n    and t.id <> 1115\n    and t.id <> 1116\n    and t.id <> 1117\n    and t.id <> 1118\n    and t.id <> 1119\n    and t.id <> 1120\n    and t.id <> 1121\n    and t.id <> 1122\n    and t.id <> 1123\n    and t.id <> 1124\n    and t.id <> 1125\n    and t.id <> 1126\n    and t.id <> 1127\n    and t.id <> 1128\n    and t.id <> 1129\n    and t.id <> 1130\n    and t.id <> 1131\n    and t.id <> 1132\n    and t.id <> 1133\n    and t.id <> 1134\n    and t.id <> 1135\n    and t.id <> 1136\n    and t.id <> 1137\n    and t.id <> 1138\n    and t.id <> 1139\n    and t.id <> 1140\n    and t.id <> 1141\n    and t.id <> 1142\n    and t.id <> 1143\n    and t.id <> 1144\n    and t.id <> 1145\n    and t.id <> 1146\n    and t.id <> 1147\n    and t.id <> 1148\n    and t.id <> 1149\n    and t.id <> 1150\n    and t.id <> 1151\n    and t.id <> 1152\n    and t.id <> 1153\n    and t.id <> 1154\n    and t.id <> 1155\n    and t.id <> 1156\n    and t.id <> 1157\n    and t.id <> 1158\n    and t.id <> 1159\n    and t.id <> 1160\n    and t.id <> 1161\n    and t.id <> 1162\n    and t.id <> 1163\n    and t.id <> 1164\n    and t.id <> 1165\n    and t.id <> 1166\n    and t.id <> 1167\n    and t.id <> 1168\n    and t.id <> 1169\n    and t.id <> 1170\n    and t.id <> 1171\n    and t.id <> 1172\n    and t.id <> 1173\n    and t.id <> 1174\n    and t.id <> 1175\n    and t.id <> 1176\n    and t.id <> 1177\n    and t.id <> 1178\n    and t.id <> 1179\n    and t.id <> 1180\n    and t.id <> 1181\n    and t.id <> 1182\n    and t.id <> 1183\n    and t.id <> 1184\n    and t.id <> 1185\n    and t.id <> 1186\n    and t.id <> 1187\n    and t.id <> 1188\n    and t.id <> 1189\n    and t.id <> 1190\n    and t.id <> 1191\n    and t.id <> 1192\n    and t.id <> 1193\n    and t.id <> 1194\n    and t.id <> 1195\n    and t.id <> 1196\n    and t.id <> 1197\n    and t.id <> 1198\n) s, customers c"],
    ["cap 201", "select s.id\nfrom (\n  select t.id\n  from orders t\n  cross join unnest(t.arr) u\n  where true\n    and t.id <> 1000\n    and t.id <> 1001\n    and t.id <> 1002\n    and t.id <> 1003\n    and t.id <> 1004\n    and t.id <> 1005\n    and t.id <> 1006\n    and t.id <> 1007\n    and t.id <> 1008\n    and t.id <> 1009\n    and t.id <> 1010\n    and t.id <> 1011\n    and t.id <> 1012\n    and t.id <> 1013\n    and t.id <> 1014\n    and t.id <> 1015\n    and t.id <> 1016\n    and t.id <> 1017\n    and t.id <> 1018\n    and t.id <> 1019\n    and t.id <> 1020\n    and t.id <> 1021\n    and t.id <> 1022\n    and t.id <> 1023\n    and t.id <> 1024\n    and t.id <> 1025\n    and t.id <> 1026\n    and t.id <> 1027\n    and t.id <> 1028\n    and t.id <> 1029\n    and t.id <> 1030\n    and t.id <> 1031\n    and t.id <> 1032\n    and t.id <> 1033\n    and t.id <> 1034\n    and t.id <> 1035\n    and t.id <> 1036\n    and t.id <> 1037\n    and t.id <> 1038\n    and t.id <> 1039\n    and t.id <> 1040\n    and t.id <> 1041\n    and t.id <> 1042\n    and t.id <> 1043\n    and t.id <> 1044\n    and t.id <> 1045\n    and t.id <> 1046\n    and t.id <> 1047\n    and t.id <> 1048\n    and t.id <> 1049\n    and t.id <> 1050\n    and t.id <> 1051\n    and t.id <> 1052\n    and t.id <> 1053\n    and t.id <> 1054\n    and t.id <> 1055\n    and t.id <> 1056\n    and t.id <> 1057\n    and t.id <> 1058\n    and t.id <> 1059\n    and t.id <> 1060\n    and t.id <> 1061\n    and t.id <> 1062\n    and t.id <> 1063\n    and t.id <> 1064\n    and t.id <> 1065\n    and t.id <> 1066\n    and t.id <> 1067\n    and t.id <> 1068\n    and t.id <> 1069\n    and t.id <> 1070\n    and t.id <> 1071\n    and t.id <> 1072\n    and t.id <> 1073\n    and t.id <> 1074\n    and t.id <> 1075\n    and t.id <> 1076\n    and t.id <> 1077\n    and t.id <> 1078\n    and t.id <> 1079\n    and t.id <> 1080\n    and t.id <> 1081\n    and t.id <> 1082\n    and t.id <> 1083\n    and t.id <> 1084\n    and t.id <> 1085\n    and t.id <> 1086\n    and t.id <> 1087\n    and t.id <> 1088\n    and t.id <> 1089\n    and t.id <> 1090\n    and t.id <> 1091\n    and t.id <> 1092\n    and t.id <> 1093\n    and t.id <> 1094\n    and t.id <> 1095\n    and t.id <> 1096\n    and t.id <> 1097\n    and t.id <> 1098\n    and t.id <> 1099\n    and t.id <> 1100\n    and t.id <> 1101\n    and t.id <> 1102\n    and t.id <> 1103\n    and t.id <> 1104\n    and t.id <> 1105\n    and t.id <> 1106\n    and t.id <> 1107\n    and t.id <> 1108\n    and t.id <> 1109\n    and t.id <> 1110\n    and t.id <> 1111\n    and t.id <> 1112\n    and t.id <> 1113\n    and t.id <> 1114\n    and t.id <> 1115\n    and t.id <> 1116\n    and t.id <> 1117\n    and t.id <> 1118\n    and t.id <> 1119\n    and t.id <> 1120\n    and t.id <> 1121\n    and t.id <> 1122\n    and t.id <> 1123\n    and t.id <> 1124\n    and t.id <> 1125\n    and t.id <> 1126\n    and t.id <> 1127\n    and t.id <> 1128\n    and t.id <> 1129\n    and t.id <> 1130\n    and t.id <> 1131\n    and t.id <> 1132\n    and t.id <> 1133\n    and t.id <> 1134\n    and t.id <> 1135\n    and t.id <> 1136\n    and t.id <> 1137\n    and t.id <> 1138\n    and t.id <> 1139\n    and t.id <> 1140\n    and t.id <> 1141\n    and t.id <> 1142\n    and t.id <> 1143\n    and t.id <> 1144\n    and t.id <> 1145\n    and t.id <> 1146\n    and t.id <> 1147\n    and t.id <> 1148\n    and t.id <> 1149\n    and t.id <> 1150\n    and t.id <> 1151\n    and t.id <> 1152\n    and t.id <> 1153\n    and t.id <> 1154\n    and t.id <> 1155\n    and t.id <> 1156\n    and t.id <> 1157\n    and t.id <> 1158\n    and t.id <> 1159\n    and t.id <> 1160\n    and t.id <> 1161\n    and t.id <> 1162\n    and t.id <> 1163\n    and t.id <> 1164\n    and t.id <> 1165\n    and t.id <> 1166\n    and t.id <> 1167\n    and t.id <> 1168\n    and t.id <> 1169\n    and t.id <> 1170\n    and t.id <> 1171\n    and t.id <> 1172\n    and t.id <> 1173\n    and t.id <> 1174\n    and t.id <> 1175\n    and t.id <> 1176\n    and t.id <> 1177\n    and t.id <> 1178\n    and t.id <> 1179\n    and t.id <> 1180\n    and t.id <> 1181\n    and t.id <> 1182\n    and t.id <> 1183\n    and t.id <> 1184\n    and t.id <> 1185\n    and t.id <> 1186\n    and t.id <> 1187\n    and t.id <> 1188\n    and t.id <> 1189\n    and t.id <> 1190\n    and t.id <> 1191\n    and t.id <> 1192\n    and t.id <> 1193\n    and t.id <> 1194\n    and t.id <> 1195\n    and t.id <> 1196\n    and t.id <> 1197\n    and t.id <> 1198\n    and t.id <> 1199\n) s, customers c"],
    ["nested derived", "select s.id\nfrom (\n  select x.id from (\n    select t.id\n    from orders t\n    cross join unnest(t.arr) u\n    where t.id > 0\n  ) x\n) s, customers c"],
    ["nested derived2", "select s.id\nfrom (\n  select x.id from (\n    select t.id\n    from orders t\n    cross join unnest(t.arr) u\n    where t.id > 0\n  ) x, customers c\n) s"],
    ["semicolon in string", "select s.id\nfrom (\n  select t.id\n  from orders t\n  cross join unnest(t.arr) u\n  where t.name <> ';'\n) s, customers c"],
    ["semicolon in comment", "select s.id\nfrom (\n  select t.id\n  from orders t\n  cross join unnest(t.arr) u\n  where t.id > 0 -- ;\n) s, customers c"],
    ["paren in string", "select s.id\nfrom (\n  select t.id\n  from orders t\n  cross join unnest(t.arr) u\n  where t.name <> ')'\n) s, customers c"],
    ["paren in comment", "select s.id\nfrom (\n  select t.id\n  from orders t\n  cross join unnest(t.arr) u\n  where t.id > 0 -- )\n) s, customers c"],
    ["paren in dqident", "select s.id\nfrom (\n  select t.id\n  from orders t\n  cross join unnest(t.arr) u\n  where t.\")\" > 0\n) s, customers c"],
    ["backslash dashdash", "select s.id\nfrom (\n  select t.id\n  from orders t\n  cross join unnest(t.arr) u\n  where t.name <> E'a\\'--' ) s, customers c"],
    ["backslash quote", "select s.id\nfrom (\n  select t.id\n  from orders t\n  cross join unnest(t.arr) u\n  where t.name <> E'a\\'' ) s, customers c where c.name <> E'z\\''"],
    ["quoted alias u", "select t.id\nfrom orders t\ncross join unnest(t.arr) \"u\", customers c"],
    ["quoted alias as u", "select t.id\nfrom orders t\ncross join unnest(t.arr) as \"u\", customers c"],
    ["quoted qual other", "select t.id\nfrom orders t\ncross join unnest(\"c\".ids) u, customers \"c\""],
    ["dq alias next line", "select t.id\nfrom orders t\ncross join unnest(t.arr)\n\"u\", customers c"],
    ["dq where then", "select s.id\nfrom (\n  select t.id\n  from orders t\n  cross join unnest(t.arr) u\n  where t.\"where\" > 0\n) \"s\", customers c"],
    ["dq alias cte", "with a as (\n  select t.id\n  from orders t\n  cross join unnest(t.arr) u\n  where t.id > 0\n), \"b\" as (select 1)\nselect * from a, customers c"],
    ["alias paren quoted", "select t.id\nfrom orders t\ncross join unnest(t.arr) u(\"x\"), customers c"],
    ["sq alias", "select t.id\nfrom orders t\ncross join unnest(t.arr) 'u', customers c"],
    ["gate line dashdash close", "select t.id\nfrom customers c /* legacy\nfrom orders t -- */, orders t\ncross join unnest(t.arr) u"],
    ["cj line dashdash close", "select t.id\nfrom customers c /* legacy\nfrom orders t\ncross join unnest(t.arr) u -- */, orders t2"],
    ["delete from", "delete from orders t\ncross join unnest(t.arr) u, customers c"],
    ["jinja set block", "{% set q %}\nfrom orders t\n{% endset %}\nselect t.id\nfrom orders t, customers c\n-- {{ q }}\ncross join unnest(t.arr) u"],
  ]
  for (const [name, sql] of review4) {
    test(`still critical (review 4): ${name}`, () => {
      for (const fs of [run(sql), runBare(sql)]) {
        const hits = crossJoin(fs)
        expect(hits).toHaveLength(1)
        expect(hits[0].severity).toBe("critical")
      }
    })
  }

  test("still critical: the operand is on a line the PR does not add", () => {
    const sql = head + "cross join\n  unnest(t.arr) as u"
    expect(crossJoin(run(sql, [0, 1, 3]))).toHaveLength(1)
  })

  test("still critical: a later unchanged line continues the FROM list with a comma", () => {
    const sql = head + "cross join unnest(t.arr) as u\n, customers c"
    expect(crossJoin(run(sql, [0, 1, 3]))).toHaveLength(1)
  })

  // The hunk numbers point at the wrong lines (the file has an extra line 2), so the added lines are
  // read on their own and then at every place they occur in the file.
  const mismatched: ChangedFile = {
    path: "models/marts/m.sql",
    status: "modified",
    diff: "@@ -1,1 +1,3 @@\n select t.id\n+from orders t\n+cross join unnest(t.arr) u",
  }
  test("still critical: hunk lines that do not match the file text, and the file continues with a comma", () => {
    const sql = "select t.id\n-- extra\nfrom orders t\ncross join unnest(t.arr) u\n, customers c"
    expect(crossJoin(detectModelPatterns(mismatched, sql, DEFAULT_RUBRIC))).toHaveLength(1)
  })

  test("not flagged: hunk lines that do not match the file text, and nothing follows in the file", () => {
    const sql = "select t.id\n-- extra\nfrom orders t\ncross join unnest(t.arr) u"
    expect(crossJoin(detectModelPatterns(mismatched, sql, DEFAULT_RUBRIC))).toEqual([])
  })

  // `nothingJoinsAfter` reads at most 200 lines after the call.
  const clause = (lines: number) =>
    head + "cross join unnest(t.arr) as u\nwhere t.id > 0" + "\n  and t.id > 0".repeat(lines - 1)
  test("not flagged: a valid clause of exactly 200 lines after the call", () => {
    expect(crossJoin(run(clause(200)))).toEqual([])
  })
  test("still critical: a valid clause one line over the 200-line cap", () => {
    expect(crossJoin(run(clause(201)))).toHaveLength(1)
  })

  test("reports the first cross join that is not a row expansion", () => {
    const sql = "with x as (\n" + head + "cross join unnest(t.arr) as u\n)\nselect * from x\ncross join customers c"
    const hits = crossJoin(run(sql))
    expect(hits).toHaveLength(1)
    expect(hits[0].evidence.result.line).toBe("cross join customers c")
  })

  test("bare diff with 8000 identical exempt lines stays linear", () => {
    // Compared with the same file where each cross join is a plain `join … on true` (the other
    // detectors' cost), so the bound holds on slow runners; a quadratic pass costs about 15x more,
    // and the exempt file takes about as long as the baseline.
    const block = "select t.id\nfrom orders t\ncross join unnest(t.arr) as u\nwhere true;"
    const sql = Array.from({ length: 8000 }, () => block).join("\n")
    const plain = sql.replaceAll("cross join unnest(t.arr) as u", "join unnest(t.arr) as u on true")
    let t0 = performance.now()
    runBare(plain)
    const baseline = performance.now() - t0
    t0 = performance.now()
    expect(crossJoin(runBare(sql))).toEqual([])
    expect(performance.now() - t0).toBeLessThan(5 * baseline)
  }, 120_000)

  test("a long dotted argument stays linear", () => {
    const sql = head + "cross join unnest(t." + Array.from({ length: 3000 }, (_, k) => "a" + k).join(".") + ") u"
    const t0 = performance.now()
    expect(crossJoin(run(sql))).toEqual([])
    expect(performance.now() - t0).toBeLessThan(2000)
  })

  test("a line over 20,000 characters is not analysed and stays critical", () => {
    const sql = head + "cross join unnest(t.arr) as u" + " ".repeat(20_001)
    expect(crossJoin(run(sql))).toHaveLength(1)
  })
})
