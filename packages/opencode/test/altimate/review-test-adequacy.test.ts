import { describe, test, expect, spyOn } from "bun:test"
import YAML from "yaml"
import { detectTestAdequacy, detectThresholdLoosening, inheritedThresholds, testKeys } from "../../src/altimate/review/test-adequacy"
import { runReview, type ReviewRunner } from "../../src/altimate/review/orchestrate"
import { DEFAULT_REVIEW_CONFIG } from "../../src/altimate/review/config"
import { DEFAULT_RUBRIC } from "../../src/altimate/review/rubric"
import { renderSummary } from "../../src/altimate/review/format"
import { emitReviewRun } from "../../src/altimate/review/telemetry"
import { Telemetry } from "../../src/altimate/telemetry"

/** Data tests that can't do their job, from yml alone (any adapter). */

const file = { path: "models/marts/_fct.yml", status: "modified" as const }
const rule = (fs: { evidence?: { result?: unknown } }[]) => fs.map((f) => (f.evidence?.result as { rule: string }).rule)

describe("tests that compare a model with itself", () => {
  const yml = (compare: string) => `models:
  - name: fct_orders
    data_tests:
      - dbt_utils.equal_rowcount:
          compare_model: ${compare}
    columns:
      - name: customer_id
        data_tests:
          - relationships:
              to: ref('fct_orders')
              field: customer_id
`
  test("own-ref comparisons and self relationships pass by construction", () => {
    const out = detectTestAdequacy({ file, newContent: yml("ref('fct_orders')") })
    expect(rule(out)).toEqual(["test-compares-model-with-itself", "test-compares-model-with-itself"])
  })

  test("a comparison with another model is fine; unchanged tests are skipped", () => {
    const other = yml("ref('stg_orders')").replace("to: ref('fct_orders')", "to: ref('dim_customers')")
    expect(detectTestAdequacy({ file, newContent: other })).toEqual([])
    expect(detectTestAdequacy({ file, oldContent: yml("ref('fct_orders')"), newContent: yml("ref('fct_orders')") })).toEqual([])
  })

  test("fewer_rows_than against itself, or an aggregation with a different expression, is not flagged", () => {
    const y = `models:
  - name: fct_orders
    data_tests:
      - dbt_utils.fewer_rows_than:
          compare_model: ref('fct_orders')
      - dbt_expectations.expect_table_aggregation_to_equal_other_table:
          expression: sum(line_total)
          compare_model: ref('fct_orders')
          compare_expression: sum(order_total)
`
    expect(detectTestAdequacy({ file, newContent: y })).toEqual([])
    const same = y.replace("sum(order_total)", "sum( line_total )")
    expect(rule(detectTestAdequacy({ file, newContent: same }))).toEqual(["test-compares-model-with-itself"])
  })

  test("dbt 1.8+ `arguments:` form is read too", () => {
    const y = `models:\n  - name: m\n    data_tests:\n      - dbt_utils.equality:\n          arguments:\n            compare_model: ref("m")\n`
    expect(rule(detectTestAdequacy({ file: { path: "models/_m.yml", status: "added" }, newContent: y }))).toEqual(["test-compares-model-with-itself"])
  })
})

describe("thresholds inherited from dbt_project.yml", () => {
  const project = `name: shop
data_tests:
  shop:
    marts:
      +severity: warn
    staging:
      +error_if: ">100"
`
  const newTests = (own = "") => `models:
  - name: fct_orders
    columns:
      - name: id
        data_tests:
          - not_null${own}
`
  test("the effective value walks project → folders, deeper wins", () => {
    const doc = YAML.parse(project)
    expect(inheritedThresholds(doc, ["marts"])).toEqual({ severity: "warn", path: ["shop", "marts"] })
    expect(inheritedThresholds(doc, ["staging", "x"])).toEqual({ error_if: ">100", path: ["shop", "staging"] })
    expect(inheritedThresholds(doc, ["core"])).toEqual({ path: [] })
  })

  test("new tests under a warn folder are reported; a test with its own severity is not", () => {
    const out = detectTestAdequacy({ file, newContent: newTests(), projectYml: project })
    expect(rule(out)).toEqual(["test-inherits-warn"])
    expect(out[0].body).toContain("`shop` → `marts`")
    const own = newTests(":\n              config:\n                severity: error")
    expect(detectTestAdequacy({ file, newContent: own, projectYml: project })).toEqual([])
  })

  test("an inherited error_if threshold is reported", () => {
    const out = detectTestAdequacy({ file: { path: "models/staging/_stg.yml", status: "modified" }, newContent: newTests(), projectYml: project })
    expect(rule(out)).toEqual(["test-inherits-threshold"])
  })

  test("a dbt_project.yml change that loosens thresholds is reported", () => {
    const before = "name: shop\ndata_tests:\n  shop:\n    marts:\n      +severity: error\n"
    const after = "name: shop\ndata_tests:\n  shop:\n    marts:\n      +severity: warn\n"
    const out = detectThresholdLoosening({ path: "dbt_project.yml", status: "modified" }, before, after)
    expect(out.map((f) => f.title)).toEqual(["test thresholds loosened for `shop → marts`"])
    expect(detectThresholdLoosening({ path: "dbt_project.yml", status: "modified" }, after, after)).toEqual([])
  })

  test("error_if: only a bound that tolerates more failures loosens; strict forms are the default", () => {
    const at = (cond: string) => `name: shop\ndata_tests:\n  shop:\n    marts:\n      +error_if: "${cond}"\n`
    const loosened = (from: string, to: string) =>
      detectThresholdLoosening({ path: "dbt_project.yml", status: "modified" }, at(from), at(to)).length > 0
    expect(loosened(">100", ">10")).toBe(false)
    expect(loosened(">10", ">100")).toBe(true)
    expect(loosened("!= 0", "> 0")).toBe(false)
    expect(loosened("!= 0", ">=1")).toBe(false)
    expect(loosened("!= 0", ">5")).toBe(true)
  })

  test("loosening is judged on effective values: a deleted stricter override is reported, a redundant warn is not", () => {
    const yml = (body: string) => `name: shop\ndata_tests:\n  +severity: warn\n  shop:\n${body}`
    const ch = (a: string, b: string) => detectThresholdLoosening({ path: "dbt_project.yml", status: "modified" }, a, b)
    // Root warn, marts override to error deleted: every marts test now warns.
    const deleted = ch(yml("    marts:\n      +severity: error\n"), yml("    marts:\n      +materialized: view\n"))
    expect(deleted.map((f) => f.title)).toEqual(["test thresholds loosened for `shop → marts`"])
    // A redundant warn under an already-warn root changes nothing.
    expect(ch(yml("    marts:\n      +enabled: true\n"), yml("    marts:\n      +severity: warn\n"))).toEqual([])
    // Loosening at the root is reported once, not again for each folder below it.
    const root = ch("data_tests:\n  shop:\n    marts:\n      x:\n        +enabled: true\n", "data_tests:\n  +severity: warn\n  shop:\n    marts:\n      x:\n        +enabled: true\n")
    expect(root.map((f) => f.title)).toEqual(["test thresholds loosened for `(all tests)`"])
  })

  test("a local warn_if or error_if leaves severity inherited", () => {
    const withCfg = (cfg: string) => newTests(`:\n              config:\n                ${cfg}`)
    expect(rule(detectTestAdequacy({ file, newContent: withCfg("warn_if: '>10'"), projectYml: project }))).toEqual(["test-inherits-warn"])
    expect(rule(detectTestAdequacy({ file, newContent: withCfg("error_if: '!= 0'"), projectYml: project }))).toEqual(["test-inherits-warn"])
    // Under an inherited threshold, a local severity: error still inherits error_if.
    const stg = { path: "models/staging/_stg.yml", status: "modified" as const }
    expect(rule(detectTestAdequacy({ file: stg, newContent: withCfg("severity: error"), projectYml: project }))).toEqual(["test-inherits-threshold"])
    expect(detectTestAdequacy({ file: stg, newContent: withCfg("error_if: '!= 0'"), projectYml: project })).toEqual([])
  })

  test("a seed yml is resolved below the seed path, not as a `seeds` folder", () => {
    const proj = "name: shop\ndata_tests:\n  shop:\n    +severity: warn\n    seeds:\n      +severity: error\n"
    const seedYml = "seeds:\n  - name: countries\n    columns:\n      - name: code\n        data_tests:\n          - not_null\n"
    const out = detectTestAdequacy({ file: { path: "seeds/_seeds.yml", status: "added" }, newContent: seedYml, projectYml: proj })
    expect(rule(out)).toEqual(["test-inherits-warn"])
  })
})

describe("cardinality_equality against the same model", () => {
  const y = (field: string) => `models:
  - name: m
    columns:
      - name: a
        data_tests:
          - dbt_utils.cardinality_equality:
              to: ref('m')
              field: ${field}
`
  test("a different field is a real check; the same field is circular", () => {
    expect(detectTestAdequacy({ file, newContent: y("b") })).toEqual([])
    expect(rule(detectTestAdequacy({ file, newContent: y("a") }))).toEqual(["test-compares-model-with-itself"])
  })
})

const stubRunner = {
  async impact() {
    return { hasManifest: true, severity: "SAFE", directCount: 0, transitiveCount: 0, testCount: 0 }
  },
  async grade() {
    return {}
  },
  async check() {
    return { issues: [], ran: true }
  },
  async equivalence() {
    return { decided: false }
  },
  async detectPii() {
    return { columns: [] }
  },
  async columnLineage() {
    return []
  },
} as unknown as ReviewRunner

const review = (changedFiles: Parameters<typeof runReview>[0]["changedFiles"], getContent: (f: string, side: "old" | "new") => Promise<string | undefined>) =>
  runReview({ config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["dbt_patterns"] }, rubric: DEFAULT_RUBRIC, mode: "comment", runner: stubRunner, changedFiles, getContent })

describe("names and values from the repository are code spans in the summary", () => {
  test("a backtick, a team mention, a line break with a heading or an HTML comment never leaves its span", async () => {
    // Each hostile value carries a backtick, `@acme/team`, a newline + heading and `<!--`.
    const H = (tag: string) => `${tag}\` @acme/team\n# pwn ${tag} <!--z`
    const folder = `${H("seg")}`.replace(/\//g, "-")
    const ymlPath = `models/${folder}/_m.yml`
    const model = H("model")
    const column = H("col")
    const yml = YAML.stringify({
      models: [
        {
          name: model,
          data_tests: [{ [`${H("pkg").replace(/\./g, "-")}.equal_rowcount`]: { compare_model: `ref('${model}')` } }],
          columns: [{ name: column, data_tests: [{ relationships: { to: `ref('${model}')`, field: column } }] }],
        },
      ],
    })
    const head = YAML.stringify({ name: "shop", data_tests: { shop: { [folder]: { "+error_if": H("threshold") } } } })
    const base = "name: shop\n"
    const env = await review(
      [
        { path: ymlPath, status: "added", diff: yml.split("\n").map((l) => `+${l}`).join("\n") },
        { path: "dbt_project.yml", status: "modified", diff: "@@ -1 +1,4 @@\n name: shop\n+data_tests:\n" },
      ],
      async (f, side) => (f === ymlPath ? (side === "new" ? yml : undefined) : side === "new" ? head : base),
    )
    // The two circular tests on one yml are merged into one finding (same rule, same file).
    expect(rule(env.findings).sort()).toEqual([
      "test-compares-model-with-itself",
      "test-inherits-threshold",
      "test-thresholds-loosened",
    ])
    // The second instance survives inside the merged finding.
    const merged = env.findings.find((f) => (f.evidence?.result as { rule?: string })?.rule === "test-compares-model-with-itself")
    expect(merged?.title).toMatch(/\(\+1 more\)$/)
    expect(merged?.body).toContain("Same rule, also here:")
    expect(env.summary.warning + env.summary.suggestion + env.summary.critical).toBe(4)
    const md = renderSummary(env, { maxChars: 100_000 })
    expect(md).toContain("@acme/team")
    const prose = md.replace(/(`+)[\s\S]*?\1/g, "")
    expect(prose).not.toContain("@acme")
    expect(prose).not.toContain("pwn")
    expect(prose).not.toContain("<!--z")
    expect(md).not.toMatch(/^#+\s*pwn/m)
  })
})

describe("grouped bullets keep every name in a code span", () => {
  const H = "q`a`r`@acme/eng"
  const check = (md: string) => {
    expect(md).toContain("@acme/eng")
    const prose = md.replace(/(`+)[\s\S]*?\1/g, "")
    expect(prose).not.toContain("@acme")
  }
  test("three files under the same hostile folder", async () => {
    const yml = "models:\n  - name: m\n    columns:\n      - name: id\n        data_tests: [not_null]\n"
    const paths = ["a", "b", "c"].map((x) => `models/${H}/${x}/_m.yml`)
    const env = await review(
      paths.map((p) => ({ path: p, status: "added" as const, diff: yml.split("\n").map((l) => `+${l}`).join("\n") })),
      async (f, side) => (f === "dbt_project.yml" ? "name: shop\ndata_tests:\n  +severity: warn\n" : side === "new" ? yml : undefined),
    )
    const md = renderSummary(env, { maxChars: 20_000 })
    expect(md).toContain("3 findings across 3 model(s)")
    check(md)
  })
  test("members that differ list each file and value, all spanned", async () => {
    const yml = "models:\n  - name: m\n    columns:\n      - name: id\n        data_tests: [not_null]\n"
    const paths = ["a", "b", "c"].map((x) => `models/${H}/${x}/_m.yml`)
    const tree = Object.fromEntries(["a", "b", "c"].map((x, i) => [x, { "+error_if": `> ${i + 1}\` @acme/val` }]))
    const project = YAML.stringify({ name: "shop", data_tests: { shop: { "q`a`r`@acme": { eng: tree } } } })
    const env = await review(
      paths.map((p) => ({ path: p, status: "added" as const, diff: yml.split("\n").map((l) => `+${l}`).join("\n") })),
      async (f, side) => (f === "dbt_project.yml" ? project : side === "new" ? yml : undefined),
    )
    const md = renderSummary(env, { maxChars: 20_000 })
    expect(md).toContain("3 findings across 3 model(s)")
    expect(md).toContain("@acme/val")
    check(md)
  })

  test("three files with the same hostile model name", async () => {
    const model = `o\`@acme/eng`
    const yml = YAML.stringify({ models: [{ name: model, data_tests: [{ "dbt_utils.equal_rowcount": { compare_model: `ref('${model}')` } }] }] })
    const paths = ["a", "b", "c"].map((x) => `models/${x}/_m.yml`)
    const env = await review(
      paths.map((p) => ({ path: p, status: "added" as const, diff: yml.split("\n").map((l) => `+${l}`).join("\n") })),
      async (f, side) => (f === "dbt_project.yml" ? "name: shop\n" : side === "new" ? yml : undefined),
    )
    const md = renderSummary(env, { maxChars: 20_000 })
    expect(md).toContain("3 findings across 3 model(s)")
    check(md)
  })
})

describe("same-model comparisons that do real work", () => {
  const added = { path: "models/marts/orders.yml", status: "added" as const }
  const run = (y: string) => rule(detectTestAdequacy({ file: added, newContent: y }))
  test("different row conditions, group-bys or a `where` on one side are not circular", () => {
    const rowCount = (extra: string) =>
      `models:\n  - name: orders\n    data_tests:\n      - dbt_expectations.expect_table_row_count_to_equal_other_table:\n          compare_model: ref('orders')\n${extra}`
    expect(run(rowCount("          row_condition: \"status = 'completed'\"\n          compare_row_condition: \"completed_at is not null\"\n"))).toEqual([])
    const agg = `models:\n  - name: orders\n    data_tests:\n      - dbt_expectations.expect_table_aggregation_to_equal_other_table:\n          expression: sum(amount)\n          compare_model: ref('orders')\n          group_by: [region]\n          compare_group_by: [country]\n`
    expect(run(agg)).toEqual([])
    const where = `models:\n  - name: orders\n    data_tests:\n      - dbt_utils.equal_rowcount:\n          compare_model: ref('orders')\n          config:\n            where: "status = 'completed'"\n`
    expect(run(where)).toEqual([])
    // The same condition on both sides is still circular.
    expect(run(rowCount("          row_condition: \"x = 1\"\n          compare_row_condition: \"x = 1\"\n"))).toEqual(["test-compares-model-with-itself"])
  })

  test("a model with several versions is compared across versions; a single pinned version is circular", () => {
    const y = (versions: string, ref: string) =>
      `models:\n  - name: dim_customers\n    latest_version: 1\n    versions:\n${versions}    data_tests:\n      - dbt_utils.equality:\n          compare_model: ${ref}\n`
    expect(run(y("      - v: 1\n      - v: 2\n", "ref('dim_customers')"))).toEqual([])
    expect(run(y("      - v: 1\n      - v: 2\n", "ref('dim_customers', v=1)"))).toEqual([])
    expect(run(y("      - v: 1\n", "ref('dim_customers', v=1)"))).toEqual(["test-compares-model-with-itself"])
    // With one version, a plain ref resolves to it as well.
    expect(run(y("      - v: 1\n", "ref('dim_customers')"))).toEqual(["test-compares-model-with-itself"])
  })
})

describe("project-level thresholds apply only under the project's own name", () => {
  const newYml = "models:\n  - name: stripe__revenue\n    columns:\n      - name: customer_id\n        data_tests: [unique, not_null]\n"
  test("a top-level key other than the project name scopes a package, and is not inherited", () => {
    const pkg = YAML.parse("name: analytics\ndata_tests:\n  stripe:\n    +severity: warn\n")
    expect(inheritedThresholds(pkg, ["stripe"])).toEqual({ path: [] })
    const out = detectTestAdequacy({
      file: { path: "models/stripe/_stripe__models.yml", status: "added" },
      newContent: newYml,
      projectYml: "name: analytics\ndata_tests:\n  stripe:\n    +severity: warn\n",
    })
    expect(out).toEqual([])
    // A folder key with no project level is an unused path in dbt.
    expect(inheritedThresholds(YAML.parse("name: analytics\ndata_tests:\n  marts:\n    +severity: warn\n"), ["marts"])).toEqual({ path: [] })
    // The root level still applies to every test.
    expect(inheritedThresholds(YAML.parse("name: analytics\ndata_tests:\n  +severity: warn\n"), ["stripe"])).toEqual({
      severity: "warn",
      path: ["(all tests)"],
    })
  })
})

describe("a moved, migrated or reconfigured test is not new", () => {
  const project = "name: shop\ndata_tests:\n  +severity: warn\n"
  const before = "models:\n  - name: stg_orders\n    columns:\n      - name: status\n        data_tests:\n          - unique\n          - accepted_values:\n              values: [a, b]\n"
  const file = { path: "models/staging/stg_orders.yml", status: "modified" as const }
  test("dbt 1.10 `arguments:` and an added `config:` keep the test's identity", () => {
    const migrated = before.replace("values: [a, b]", "arguments:\n                values: [a, b]")
    expect(detectTestAdequacy({ file, oldContent: before, newContent: migrated, projectYml: project })).toEqual([])
    const configured = before.replace("- unique", "- unique:\n              config:\n                where: \"x > 1\"")
    expect(detectTestAdequacy({ file, oldContent: before, newContent: configured, projectYml: project })).toEqual([])
    expect(testKeys(migrated)).toEqual(testKeys(before))
  })

  test("splitting a schema.yml across files reports nothing new", async () => {
    const env = await review(
      [
        { path: "models/staging/schema.yml", status: "deleted", diff: before.split("\n").map((l) => `-${l}`).join("\n") },
        { path: "models/staging/_stg_orders.yml", status: "added", diff: before.split("\n").map((l) => `+${l}`).join("\n") },
      ],
      async (f, side) => (f === "dbt_project.yml" ? project : f.endsWith("schema.yml") ? (side === "old" ? before : undefined) : side === "new" ? before : undefined),
    )
    expect(env.findings.filter((f) => f.evidence?.tool === "test-adequacy")).toEqual([])
  })
})

describe("files the test checks cannot read are listed, not skipped", () => {
  test("an unparseable yml or dbt_project.yml is listed as not fully verified and does not prevent approval", () => {
    const reasons: string[] = []
    const out = detectTestAdequacy({ file, newContent: "models: [\n", abstain: (r) => reasons.push(r) })
    expect(out).toEqual([])
    expect(reasons).toEqual(["the yml does not parse, so its data tests were not checked"])
    const r2: string[] = []
    detectTestAdequacy({ file, newContent: "models:\n  - name: m\n    data_tests: [unique]\n", projectYml: "name: [\n", abstain: (r) => r2.push(r) })
    expect(r2[0]).toContain("`dbt_project.yml` could not be read or parsed")
    const r3: string[] = []
    detectThresholdLoosening({ path: "dbt_project.yml", status: "modified" }, "name: shop\n", "data_tests: [\n", (r) => r3.push(r))
    expect(r3[0]).toContain("the head version of `dbt_project.yml`")
  })

  test("a dbt_project.yml read that throws neither aborts the review nor reads as checked: the file holds back approval", async () => {
    const env = await review([{ path: "dbt_project.yml", status: "modified", diff: "@@ -1 +1,2 @@\n name: shop\n+data_tests: {}\n" }], async () => {
      throw new Error("read failed")
    })
    expect(env.verdict).not.toBe("REQUEST_CHANGES")
    expect(env.verdict).not.toBe("APPROVE")
    expect(env.scope?.unverified?.filter((u) => u.path === "dbt_project.yml").map((u) => [u.kind, u.category])).toEqual([
      ["failed", "file_unreadable"],
      ["failed", "file_unreadable"],
    ])
    expect(env.internalFailure).toBeUndefined()
  })
})

describe("no error text from these checks reaches the comment, the envelope or telemetry; the job log has it", () => {
  // A unique string per run: if it shows up in public output, error text leaked.
  const marker = () => ["leak", "marker", Math.random().toString(36).slice(2, 10)].join("-")

  /** Runs `fn` with stderr and telemetry captured. */
  async function captured(fn: () => Promise<any>) {
    const log: string[] = []
    const events: unknown[] = []
    const stderr = spyOn(process.stderr, "write").mockImplementation(((chunk: any) => {
      log.push(String(chunk))
      return true
    }) as any)
    const track = spyOn(Telemetry, "track").mockImplementation(((e: unknown) => {
      events.push(e)
    }) as any)
    try {
      const env = await fn()
      emitReviewRun({ invocation: "cli", durationMs: 1, sessionID: "", envelope: env })
      return { env, log: log.join(""), events: JSON.stringify(events) }
    } finally {
      stderr.mockRestore()
      track.mockRestore()
    }
  }
  const publicText = (env: any) => JSON.stringify(env) + renderSummary(env) + renderSummary(env, { maxChars: Infinity })
  const projectChange = [{ path: "dbt_project.yml", status: "modified" as const, diff: "@@ -1 +1,2 @@\n name: shop\n+data_tests: {}\n" }]
  const ymlChange = [{ path: "models/_m.yml", status: "modified" as const, diff: "+    data_tests: [unique]\n" }]

  const failures: Record<string, { run: (m: string) => Promise<any>; category: string }> = {
    "a dbt_project.yml read that throws": {
      category: "file_unreadable",
      run: (m) =>
        review(projectChange, async () => {
          throw new Error(`fs said ${m}`)
        }),
    },
    "a schema yml read that throws": {
      category: "internal_error",
      run: (m) =>
        review(ymlChange, async () => {
          throw new Error(`git said ${m}`)
        }),
    },
  }
  for (const [kind, { run, category }] of Object.entries(failures))
    test(kind, async () => {
      const m = marker()
      const { env, log, events } = await captured(() => run(m))
      expect(env.scope?.unverified?.some((u: any) => u.kind === "failed" && u.category === category)).toBe(true)
      expect(publicText(env)).not.toContain(m)
      expect(events).not.toContain(m)
      expect(events.length).toBeGreaterThan(2)
      expect(log).toContain(m)
      expect(log).toContain(`altimate review: ${category} `)
    })

  // A parse failure is an abstention with a fixed sentence: the parser quotes the
  // offending line, which never reaches public output.
  const unparsed: Record<string, (m: string) => Promise<any>> = {
    "a dbt_project.yml that does not parse": (m) =>
      review(projectChange, async (_f, side) => (side === "old" ? "name: shop\n" : `data_tests: [${m}\n`)),
    "a test yml that does not parse": (m) =>
      review(ymlChange, async (_f, side) => (side === "old" ? "models: []\n" : `models: [{name: ${m}\n`)),
  }
  for (const [kind, run] of Object.entries(unparsed))
    test(kind, async () => {
      const m = marker()
      const { env, events } = await captured(() => run(m))
      expect(env.scope?.unverified?.some((u: any) => u.kind === "abstained" && /(could not be read or parsed|does not parse)/.test(u.reason))).toBe(true)
      expect(publicText(env)).not.toContain(m)
      expect(events).not.toContain(m)
    })
})
