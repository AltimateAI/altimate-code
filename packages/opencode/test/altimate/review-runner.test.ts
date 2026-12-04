import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { writeFileSync } from "node:fs"
import path from "node:path"
import { createDispatcherRunner, isParseFailure } from "../../src/altimate/review/runner"
import { Dispatcher } from "../../src/altimate/native"
import { tmpdir } from "../fixture/fixture"

let dispatcherSpy: ReturnType<typeof spyOn> | undefined

afterEach(() => {
  dispatcherSpy?.mockRestore()
  dispatcherSpy = undefined
})

describe("review manifest loading", () => {
  test("loads a valid manifest without initializing the native dispatcher", async () => {
    await using tmp = await tmpdir()
    const manifestPath = path.join(tmp.path, "manifest.json")
    writeFileSync(
      manifestPath,
      JSON.stringify({
        metadata: { adapter_type: "duckdb" },
        nodes: {
          "model.demo.orders": {
            resource_type: "model",
            name: "orders",
            original_file_path: "models/orders.sql",
            config: { materialized: "table" },
            depends_on: { nodes: [] },
            columns: {},
          },
        },
        sources: {},
      }),
    )

    const runner = createDispatcherRunner({ manifestPath })
    expect(await runner.manifestAvailable?.()).toBe(true)
    expect(await runner.impact("orders")).toEqual({
      hasManifest: true,
      severity: "SAFE",
      directCount: 0,
      transitiveCount: 0,
      testCount: 0,
    })
  })

  test("threads adapter dialect into core equivalence", async () => {
    await using tmp = await tmpdir()
    const manifestPath = path.join(tmp.path, "manifest.json")
    writeFileSync(
      manifestPath,
      JSON.stringify({
        metadata: { adapter_type: "duckdb" },
        nodes: {
          "model.demo.orders": {
            resource_type: "model",
            name: "orders",
            original_file_path: "models/orders.sql",
            config: { materialized: "table" },
            depends_on: { nodes: [] },
            columns: { id: { name: "id", data_type: "integer" } },
          },
        },
        sources: {},
      }),
    )

    let seenParams: any
    dispatcherSpy = spyOn(Dispatcher, "call").mockImplementation((async (method: string, params: any) => {
      expect(method).toBe("altimate_core.equivalence")
      seenParams = params
      return {
        success: true,
        data: {
          equivalent: true,
          confidence: 0.95,
          differences: [],
          validation_errors: [],
        },
      }
    }) as any)

    const runner = createDispatcherRunner({ manifestPath })
    const result = await runner.equivalence("select id from orders", "select id from orders", "duckdb")

    expect(result).toEqual({ decided: true, equivalent: true, differences: [], confidence: "high" })
    expect(seenParams.dialect).toBe("duckdb")
  })
})

describe("runner honors engine `decidable` flag (core 0.5.1)", () => {
  // Manifest with a typed column so resolveSchema() yields a non-null schema
  // (the runner abstains when no schema is available, independent of decidable).
  async function runnerWithManifest() {
    const tmp = await tmpdir()
    const manifestPath = path.join(tmp.path, "manifest.json")
    writeFileSync(
      manifestPath,
      JSON.stringify({
        metadata: { adapter_type: "duckdb" },
        nodes: {
          "model.demo.orders": {
            resource_type: "model",
            name: "orders",
            original_file_path: "models/orders.sql",
            config: { materialized: "table" },
            depends_on: { nodes: [] },
            columns: { id: { name: "id", data_type: "integer" } },
          },
        },
        sources: {},
      }),
    )
    return { tmp, runner: createDispatcherRunner({ manifestPath }) }
  }

  function mockEquivalence(data: Record<string, any>) {
    dispatcherSpy = spyOn(Dispatcher, "call").mockImplementation((async () => ({
      success: true,
      data,
    })) as any)
  }

  test("decidable=false with NO validation errors → abstains (decided:false)", async () => {
    const { tmp, runner } = await runnerWithManifest()
    // The engine says equivalent=true but flags the comparison as not decidable.
    // We must NOT clear the change as safe on an authoritative abstention.
    mockEquivalence({ equivalent: true, confidence: 0.95, differences: [], validation_errors: [], decidable: false })
    const result = await runner.equivalence("select id from orders", "select id from orders", "duckdb")
    expect(result).toEqual({ decided: false })
    await tmp[Symbol.asyncDispose]?.()
  })

  test("decidable=true → decided verdict is returned", async () => {
    const { tmp, runner } = await runnerWithManifest()
    mockEquivalence({ equivalent: true, confidence: 0.95, differences: [], validation_errors: [], decidable: true })
    const result = await runner.equivalence("select id from orders", "select id from orders", "duckdb")
    expect(result).toEqual({ decided: true, equivalent: true, differences: [], confidence: "high" })
    await tmp[Symbol.asyncDispose]?.()
  })

  test("decidable absent (0.4.0 legacy shape) → still decided (backward compatible)", async () => {
    const { tmp, runner } = await runnerWithManifest()
    mockEquivalence({ equivalent: true, confidence: 0.95, differences: [], validation_errors: [] })
    const result = await runner.equivalence("select id from orders", "select id from orders", "duckdb")
    expect(result).toEqual({ decided: true, equivalent: true, differences: [], confidence: "high" })
    await tmp[Symbol.asyncDispose]?.()
  })

  test("decidable=false overrides even a non-equivalent verdict (no false block)", async () => {
    const { tmp, runner } = await runnerWithManifest()
    mockEquivalence({
      equivalent: false,
      confidence: 0.5,
      differences: [{ description: "maybe changed", severity: "semantic" }],
      validation_errors: [],
      decidable: false,
    })
    const result = await runner.equivalence("select id from orders", "select 1 as id from orders", "duckdb")
    expect(result).toEqual({ decided: false })
    await tmp[Symbol.asyncDispose]?.()
  })
})

describe("engine handlers that report failure instead of throwing", () => {
  test("a {success:false} result is an engine failure, not a clean or PII-free check", async () => {
    await using tmp = await tmpdir()
    dispatcherSpy = spyOn(Dispatcher, "call").mockImplementation((async () => ({
      success: false,
      data: {},
      error: "Error: native core not loaded",
    })) as any)
    const runner = createDispatcherRunner({ manifestPath: path.join(tmp.path, "missing.json") })
    expect((await runner.check("select 1 as id", "duckdb")).ran).toBe(false)
    expect((await runner.detectPii("select 1 as id", "duckdb")).abstained).toBe(true)
    expect(await runner.grain!("select 1 as id")).toEqual({ group_by: [], dedup_partition: [] })
    expect(await runner.dataDiff!("select 1 as id", "select 2 as id", ["id"])).toBeNull()
    const failed = runner.failures!().map((f) => f.method)
    expect(failed).toContain("dataDiff")
    expect(failed).toContain("check")
    expect(failed).toContain("grain")
    // Fixed text; the engine's message goes to the job log.
    for (const f of runner.failures!())
      expect(f).toEqual({
        method: f.method,
        reason: `The engine call ${f.method} failed${f.method === "dataDiff" ? " (unknown error)" : ""}. See the job log for details.`,
        count: f.count,
        category: "engine_error",
      })
    expect(runner.failures!().find((f) => f.method === "check")?.reason).toBe("The engine call check failed. See the job log for details.")
  })

  test("a SQL parse failure abstains (unknown result) instead of counting as an engine failure", async () => {
    await using tmp = await tmpdir()
    dispatcherSpy = spyOn(Dispatcher, "call").mockImplementation((async () => ({
      success: false,
      data: {},
      error: "sql parser error: Expected: end of statement, found: QUALIFY",
    })) as any)
    const runner = createDispatcherRunner({ manifestPath: path.join(tmp.path, "missing.json") })
    expect((await runner.check("select 1 qualify x", "snowflake")).ran).toBe(false)
    expect((await runner.detectPii("select 1 qualify x", "snowflake")).abstained).toBe(true)
    expect(await runner.equivalence("select 1", "select 1 qualify x", "snowflake")).toEqual({ decided: false })
    expect(await runner.grain!("select 1 qualify x")).toEqual({ group_by: [], dedup_partition: [] })
    expect(runner.failures!()).toEqual([])
  })
})

describe("isParseFailure", () => {
  test("separates core's SQL parser errors from engine faults", () => {
    // Shapes altimate-core 0.9 emits (check/validation, column lineage, metadata).
    for (const m of [
      "sql parser error: Expected: ), found: ::",
      "Syntax error: sql parser error: Expected: an SQL statement, found: def at Line: 1, Column: 1",
      "Parse error: Parse error at line 1, column 11: Unexpected token: Comma",
      "Error: Parse error at line 1, column 11: Invalid expression / Unexpected token",
      "Failed to parse query 1: syntax error at or near",
      "Failed to parse MERGE statement",
      "Unsupported statement FLUSH",
    ])
      expect(isParseFailure(m)).toBe(true)
    for (const m of [
      "Error: native core not loaded",
      "Failed to parse schema: missing tables",
      "TypeError: x is undefined",
      "timeout after 30000ms",
      // Generic wording that is not a SQL parse failure.
      "expected 2 arguments, got 1",
      "JSON Parse error: Unexpected token <",
      "Failed to parse JSON schema: missing field",
    ])
      expect(isParseFailure(m)).toBe(false)
  })
})

describe("column lineage and consumers from the manifest", () => {
  function manifest(dir: string) {
    const p = path.join(dir, "manifest.json")
    writeFileSync(
      p,
      JSON.stringify({
        metadata: { adapter_type: "duckdb" },
        nodes: {
          "model.demo.fct": {
            resource_type: "model",
            name: "fct",
            original_file_path: "models/fct.sql",
            config: { materialized: "table", contract: { enforced: true } },
            depends_on: { nodes: [] },
            columns: { id: { name: "id", data_type: "integer" }, amount: { name: "amount", data_type: "double" } },
          },
        },
        sources: {},
        exposures: {
          "exposure.demo.dash": { name: "dash", type: "dashboard", depends_on: { nodes: ["model.demo.fct"] } },
          "exposure.demo.other": { name: "other", type: "ml", depends_on: { nodes: ["model.demo.x"] } },
        },
      }),
    )
    return p
  }

  test("a partial schema that yields no lineage is retried without it", async () => {
    await using tmp = await tmpdir()
    const calls: unknown[] = []
    dispatcherSpy = spyOn(Dispatcher, "call").mockImplementation((async (_m: string, params: any) => {
      calls.push(params.schema_context)
      return { data: { column_lineage: params.schema_context ? [] : [{ source: '"stg"."id"', target: "id" }] } }
    }) as any)
    const runner = createDispatcherRunner({ manifestPath: manifest(tmp.path) })
    expect(await runner.columnLineage!("select id from stg", "duckdb")).toEqual([{ source: '"stg"."id"', target: "id" }])
    expect(calls).toHaveLength(2)
    expect(calls[1]).toBeUndefined()
  })

  test("exposures and the enforced contract are read for a model", async () => {
    await using tmp = await tmpdir()
    const runner = createDispatcherRunner({ manifestPath: manifest(tmp.path) })
    expect(await runner.modelConsumers!("fct")).toEqual({
      exposures: [{ name: "dash", type: "dashboard" }],
      contractEnforced: true,
      contractColumns: ["id", "amount"],
      name: "fct",
    })
    expect(await runner.modelConsumers!("missing")).toBeUndefined()
  })
})

describe("validation against a partial schema", () => {
  // The engine's real shape: the error type is under `kind`.
  const notFound = { data: { validation: { errors: [{ code: "E001", message: "Table 'stg' not found", kind: { type: "TableNotFound", table: "stg" } }] } } }

  test("manifest-only schema: an undocumented table is not reported as missing", async () => {
    await using tmp = await tmpdir()
    const manifestPath = path.join(tmp.path, "manifest.json")
    writeFileSync(
      manifestPath,
      JSON.stringify({
        nodes: {
          "model.d.fct": { resource_type: "model", name: "fct", depends_on: { nodes: [] }, columns: { id: { name: "id", data_type: "int" } } },
        },
        sources: {},
      }),
    )
    dispatcherSpy = spyOn(Dispatcher, "call").mockImplementation((async () => notFound) as any)
    const runner = createDispatcherRunner({ manifestPath })
    const res = await runner.check("select id from stg", "duckdb")
    expect(res.issues?.some((i) => i.rule === "validate")).toBe(false)
    // Not silent either: the column references of that model were not checked.
    expect(res.unresolvedColumns).toBe(true)
  })

  // The engine reports a missing column only once every relation resolved, i.e.
  // against a relation whose columns are documented: the error is real (as on main).
  test("manifest-only schema: a column missing from a documented relation is still reported", async () => {
    await using tmp = await tmpdir()
    const manifestPath = path.join(tmp.path, "manifest.json")
    writeFileSync(
      manifestPath,
      JSON.stringify({
        nodes: {
          "model.d.fct": { resource_type: "model", name: "fct", depends_on: { nodes: [] }, columns: { id: { name: "id", data_type: "int" } } },
        },
        sources: {},
      }),
    )
    const colNotFound = { data: { validation: { errors: [{ message: "Column 'name' not found in table 'fct'" }] } } }
    dispatcherSpy = spyOn(Dispatcher, "call").mockImplementation((async () => colNotFound) as any)
    const runner = createDispatcherRunner({ manifestPath })
    const res = await runner.check("select id, name from fct", "duckdb")
    expect(res.issues?.filter((i) => i.rule === "validate").map((i) => [i.message, i.severity])).toEqual([
      ["Column 'name' not found in table 'fct'", "error"],
    ])
    expect(res.unresolvedColumns).toBeUndefined()
  })

  test("manifest-only schema: a missing column next to an undocumented relation abstains, never reported or silent", async () => {
    await using tmp = await tmpdir()
    const manifestPath = path.join(tmp.path, "manifest.json")
    writeFileSync(
      manifestPath,
      JSON.stringify({
        nodes: {
          "model.d.fct": { resource_type: "model", name: "fct", depends_on: { nodes: [] }, columns: { id: { name: "id", data_type: "int" } } },
        },
        sources: {},
      }),
    )
    const both = {
      data: {
        validation: {
          errors: [notFound.data.validation.errors[0], { code: "E002", message: "Column 'x' not found", kind: { type: "ColumnNotFound", column: "x", table: null } }],
        },
      },
    }
    dispatcherSpy = spyOn(Dispatcher, "call").mockImplementation((async () => both) as any)
    const runner = createDispatcherRunner({ manifestPath })
    const res = await runner.check("select f.id, x from fct f join stg s on f.id = s.id", "duckdb")
    expect(res.issues?.some((i) => i.rule === "validate")).toBe(false)
    expect(res.unresolvedColumns).toBe(true)
  })

  test("catalog schema: a missing table is still reported", async () => {
    await using tmp = await tmpdir()
    dispatcherSpy = spyOn(Dispatcher, "call").mockImplementation((async () => notFound) as any)
    const runner = createDispatcherRunner({
      manifestPath: path.join(tmp.path, "none.json"),
      schemaContext: { tables: { fct: { columns: [{ name: "id", type: "int" }] } }, version: "1" },
    })
    expect((await runner.check("select id from stg", "duckdb")).issues?.some((i) => i.rule === "validate")).toBe(true)
  })
})

describe("a planner type error over yml columns with no data_type", () => {
  const SUM_UTF8 =
    "Error during planning: Execution error: Function 'sum' user-defined coercion failed with \"Sum not supported for Utf8\""
  const NONAGG = "Error during planning: Projection references non-aggregate values: Expression stg.status could not be resolved"
  const FLOAT_ARG = "Error during planning: Function 'upper' expects NativeType::String but received NativeType::Float64 No function matches"
  const errors = (...messages: string[]) => ({ data: { validation: { errors: messages.map((message) => ({ code: "E099", message })) } } })
  // `stg.amount` typed or not; `other.label` (a model the SQL never reads) always untyped.
  const manifestWith = async (dir: string, amountType: string | undefined) => {
    const manifestPath = path.join(dir, `manifest-${amountType ?? "untyped"}.json`)
    const model = (name: string, columns: Record<string, unknown>) => ({ resource_type: "model", name, depends_on: { nodes: [] }, columns })
    writeFileSync(
      manifestPath,
      JSON.stringify({
        nodes: {
          "model.d.stg": model("stg", {
            id: { name: "id", data_type: "int" },
            status: { name: "status", data_type: "varchar" },
            amount: { name: "amount", ...(amountType ? { data_type: amountType } : {}) },
          }),
          "model.d.other": model("other", { label: { name: "label" } }),
        },
        sources: {},
      }),
    )
    return manifestPath
  }
  /** The engine's first answer, then its answer once the untyped columns are typed as numbers. */
  const engine = (first: unknown, retyped: unknown) => {
    const calls: any[] = []
    dispatcherSpy = spyOn(Dispatcher, "call").mockImplementation((async (_m: string, params: any) => {
      calls.push(params)
      return calls.length === 1 ? first : retyped
    }) as any)
    return calls
  }
  const amountTypeIn = (params: any) =>
    params.schema_context.tables.stg.columns.find((c: any) => c.name === "amount").type

  test("an error that goes away once the untyped column is a number: dropped and marked untyped", async () => {
    await using tmp = await tmpdir()
    const calls = engine(errors(SUM_UTF8), errors())
    const res = await createDispatcherRunner({ manifestPath: await manifestWith(tmp.path, undefined) }).check("select sum(amount) from stg", "snowflake")
    expect(res.untypedColumns).toBe(true)
    expect(res.issues?.filter((i) => i.rule === "validate")).toEqual([])
    expect(calls.map(amountTypeIn)).toEqual(["", "double"])
  })

  test("an error the retyped check still finds is about the query: kept, not marked untyped", async () => {
    await using tmp = await tmpdir()
    engine(errors(SUM_UTF8), errors(NONAGG))
    const res = await createDispatcherRunner({ manifestPath: await manifestWith(tmp.path, undefined) }).check(
      "select status, sum(amount) from stg group by id",
      "snowflake",
    )
    expect(res.untypedColumns).toBeUndefined()
    expect(res.issues?.filter((i) => i.rule === "validate").map((i) => i.message)).toEqual([NONAGG])
  })

  test("a type error the new typing causes (the column is used as text too): dropped and marked untyped", async () => {
    await using tmp = await tmpdir()
    engine(errors(SUM_UTF8), errors(FLOAT_ARG))
    const res = await createDispatcherRunner({ manifestPath: await manifestWith(tmp.path, undefined) }).check(
      "select upper(amount), sum(amount) from stg",
      "snowflake",
    )
    expect(res.untypedColumns).toBe(true)
    expect(res.issues?.filter((i) => i.rule === "validate")).toEqual([])
  })

  test("a failing re-check leaves the engine's first answer standing", async () => {
    await using tmp = await tmpdir()
    engine(errors(SUM_UTF8), { success: false, error: "boom" })
    const res = await createDispatcherRunner({ manifestPath: await manifestWith(tmp.path, undefined) }).check("select sum(amount) from stg", "snowflake")
    expect(res.untypedColumns).toBeUndefined()
    expect(res.issues?.filter((i) => i.rule === "validate").map((i) => i.message)).toEqual([SUM_UTF8])
  })

  test("an untyped column elsewhere in the manifest, or a typed one here, changes nothing", async () => {
    await using tmp = await tmpdir()
    for (const [sql, amountType] of [
      ["select sum(status) from stg", "numeric"],
      ["select status, count(*) from stg group by id", "numeric"],
      // `amount` is untyped but the SQL never names it.
      ["select sum(status) from stg", undefined],
    ] as const) {
      const calls = engine(errors(sql.includes("group by") ? NONAGG : SUM_UTF8), errors())
      const res = await createDispatcherRunner({ manifestPath: await manifestWith(tmp.path, amountType) }).check(sql, "snowflake")
      expect(res.untypedColumns).toBeUndefined()
      expect(res.issues?.filter((i) => i.rule === "validate")).toHaveLength(1)
      expect(calls).toHaveLength(1)
      dispatcherSpy?.mockRestore()
    }
  })

  test("the review lists a marked model with the fix and approves; a planner error stays a warning", async () => {
    const { runReview, UNTYPED_COLUMNS_REASON } = await import("../../src/altimate/review/orchestrate")
    const { DEFAULT_REVIEW_CONFIG } = await import("../../src/altimate/review/config")
    const { DEFAULT_RUBRIC } = await import("../../src/altimate/review/rubric")
    const sql = "select customer_id, sum(amount) as revenue from stg group by customer_id"
    const review = (check: Record<string, unknown>) =>
      runReview({
        changedFiles: [{ path: "models/rpt.sql", status: "modified", diff: "@@ -1 +1,2 @@\n+-- revenue\n " + sql }],
        config: { ...DEFAULT_REVIEW_CONFIG, dialect: "snowflake" },
        rubric: DEFAULT_RUBRIC,
        mode: "gate",
        runner: {
          grade: async () => ({ score: 1, issues: [] }),
          check: async () => ({ ran: true, piiColumns: [], issues: [], ...check }),
          equivalence: async () => ({ decided: true, equivalent: true }),
          impact: async () => ({ hasManifest: true, severity: "SAFE", directCount: 0, transitiveCount: 0, testCount: 0 }),
          detectPii: async () => ({ columns: [] }),
        } as any,
        getContent: async (_f: string, side: "old" | "new") => (side === "old" ? sql : "-- revenue\n" + sql),
      } as any)
    const listed = await review({ untypedColumns: true })
    expect(listed.engineErrors ?? []).toEqual([])
    expect(listed.scope?.unverified?.filter((u) => u.reason === UNTYPED_COLUMNS_REASON).map((u) => u.path)).toEqual(["models/rpt.sql"])
    expect(listed.verdict).toBe("APPROVE")
    for (const message of [NONAGG, SUM_UTF8]) {
      const warned = await review({ issues: [{ rule: "validate", message, severity: "error" }] })
      expect(warned.engineErrors ?? []).toEqual([])
      expect(warned.findings.filter((f) => f.title === "rpt: validate").map((f) => [f.severity, f.body])).toEqual([["warning", message]])
    }
  })
})

describe("modelConsumers: which manifest node a changed file is", () => {
  const write = async (dir: string, metadata: Record<string, unknown>) => {
    const manifestPath = path.join(dir, "manifest.json")
    const node = (pkg: string) => ({
      resource_type: "model",
      name: "stg_orders",
      package_name: pkg,
      original_file_path: "models/stg_orders.sql",
      depends_on: { nodes: [] },
      config: { contract: { enforced: pkg === "shop" } },
      columns: { id: { name: "id" } },
    })
    writeFileSync(
      manifestPath,
      JSON.stringify({ metadata, nodes: { "model.shop.stg_orders": node("shop"), "model.pkg.stg_orders": node("pkg") }, sources: {}, exposures: {} }),
    )
    return manifestPath
  }

  test("the root project is told by `project_id` when `project_name` is absent", async () => {
    await using tmp = await tmpdir()
    const { createHash } = await import("node:crypto")
    const runner = createDispatcherRunner({ manifestPath: await write(tmp.path, { project_id: createHash("md5").update("shop").digest("hex") }) })
    const hit = await runner.modelConsumers!("stg_orders", "models/stg_orders.sql")
    expect(hit?.ambiguous).toBeUndefined()
    expect(hit?.contractEnforced).toBe(true)
  })

  test("a file under a local package's own directory is that package's model, not the root project's", async () => {
    await using tmp = await tmpdir()
    const runner = createDispatcherRunner({ manifestPath: await write(tmp.path, { project_name: "shop" }) })
    // `pkg`'s node has no enforced contract; the root's has.
    const pkg = await runner.modelConsumers!("stg_orders", "packages/pkg/models/stg_orders.sql")
    expect([pkg?.ambiguous, pkg?.contractEnforced]).toEqual([undefined, false])
    // A project in a subdirectory still resolves to the root project's node.
    expect((await runner.modelConsumers!("stg_orders", "dbt/models/stg_orders.sql"))?.contractEnforced).toBe(true)
    expect((await runner.modelConsumers!("stg_orders", "models/stg_orders.sql"))?.contractEnforced).toBe(true)
  })
})
