import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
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

  // The engine reports a missing column only once every relation resolved; the
  // error stands when it holds against the relation's complete column list (read
  // from its SQL; `review-partial-docs.test.ts` covers partial yml).
  test("manifest-only schema: a column missing from a relation whose columns are known is still reported", async () => {
    await using tmp = await tmpdir()
    const manifestPath = path.join(tmp.path, "manifest.json")
    writeFileSync(
      manifestPath,
      JSON.stringify({
        nodes: {
          "model.d.fct": {
            resource_type: "model",
            name: "fct",
            depends_on: { nodes: [] },
            columns: { id: { name: "id", data_type: "int" } },
            compiled_code: "select id, extra from raw",
          },
        },
        sources: {},
      }),
    )
    const colNotFound = { data: { validation: { errors: [{ message: "Column 'name' not found in table 'fct'" }] } } }
    const schemas: any[] = []
    dispatcherSpy = spyOn(Dispatcher, "call").mockImplementation((async (_m: string, params: any) => {
      schemas.push(params.schema_context)
      return colNotFound
    }) as any)
    const runner = createDispatcherRunner({ manifestPath })
    const res = await runner.check("select id, name from fct", "duckdb")
    // The first check reads the yml columns, the second the columns its SQL selects.
    expect(schemas.map((s) => s.tables.fct.columns.map((c: any) => c.name))).toEqual([["id"], ["id", "extra"]])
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

describe("planner errors over yml columns with no data_type", () => {
  const SUM_UTF8 =
    "Error during planning: Execution error: Function 'sum' user-defined coercion failed with \"Sum not supported for Utf8\""
  const NONAGG = "Error during planning: Projection references non-aggregate values: Expression stg.status could not be resolved"
  const errors = (...messages: string[]) => ({ data: { validation: { errors: messages.map((message) => ({ code: "E099", message })) } } })
  // `stg.amount` documented without `data_type`.
  const manifestAt = (dir: string) => {
    const manifestPath = path.join(dir, "manifest.json")
    const model = (name: string, columns: Record<string, unknown>) => ({ resource_type: "model", name, depends_on: { nodes: [] }, columns })
    writeFileSync(
      manifestPath,
      JSON.stringify({
        nodes: {
          "model.d.stg": model("stg", {
            id: { name: "id", data_type: "int" },
            status: { name: "status", data_type: "varchar" },
            amount: { name: "amount" },
          }),
        },
        sources: {},
      }),
    )
    return manifestPath
  }
  const engine = (answer: unknown) => {
    const calls: any[] = []
    dispatcherSpy = spyOn(Dispatcher, "call").mockImplementation((async (_m: string, params: any) => {
      calls.push(params)
      return answer
    }) as any)
    return calls
  }

  test("every planner message is the engine's validate error, as on main: one check call, nothing abstains", async () => {
    await using tmp = await tmpdir()
    for (const [sql, message] of [
      ["select sum(amount) from stg", SUM_UTF8],
      ["select status, sum(amount) from stg group by id", NONAGG],
      ["select upper(status), sum(amount) from stg group by upper(status)", SUM_UTF8],
    ] as const) {
      const calls = engine(errors(message))
      const runner = createDispatcherRunner({ manifestPath: manifestAt(tmp.path) })
      const res = await runner.check(sql, "snowflake")
      expect(res.issues?.filter((i) => i.rule === "validate").map((i) => i.message)).toEqual([message])
      expect(Object.keys(res).sort()).toEqual(["issues", "piiAbstained", "piiColumns", "ran"])
      expect(calls).toHaveLength(1)
      expect(runner.failures?.()).toEqual([])
      dispatcherSpy?.mockRestore()
    }
  })

  test("a PII pass that fails with a planner type error is an engine fault, as on main", async () => {
    await using tmp = await tmpdir()
    const calls = engine({ data: { pii: { parse_error: SUM_UTF8 } } })
    const runner = createDispatcherRunner({ manifestPath: manifestAt(tmp.path) })
    const res = await runner.check("select sum(amount) from stg", "snowflake")
    expect(res.piiAbstained).toBe(true)
    expect(calls).toHaveLength(1)
    expect(runner.failures?.().map((f) => f.method)).toEqual(["check"])
  })

  test("the review keeps a type error over an untyped column as main's warning and lists nothing", async () => {
    const { runReview } = await import("../../src/altimate/review/orchestrate")
    const { DEFAULT_REVIEW_CONFIG } = await import("../../src/altimate/review/config")
    const { DEFAULT_RUBRIC } = await import("../../src/altimate/review/rubric")
    const sql = "select customer_id, sum(amount) as revenue from stg group by customer_id"
    for (const message of [NONAGG, SUM_UTF8]) {
      const warned = await runReview({
        changedFiles: [{ path: "models/rpt.sql", status: "modified", diff: "@@ -1 +1,2 @@\n+-- revenue\n " + sql }],
        config: { ...DEFAULT_REVIEW_CONFIG, dialect: "snowflake" },
        rubric: DEFAULT_RUBRIC,
        mode: "gate",
        runner: {
          grade: async () => ({ score: 1, issues: [] }),
          check: async () => ({ ran: true, piiColumns: [], issues: [{ rule: "validate", message, severity: "error" }] }),
          equivalence: async () => ({ decided: true, equivalent: true }),
          impact: async () => ({ hasManifest: true, severity: "SAFE", directCount: 0, transitiveCount: 0, testCount: 0 }),
          detectPii: async () => ({ columns: [] }),
        } as any,
        getContent: async (_f: string, side: "old" | "new") => (side === "old" ? sql : "-- revenue\n" + sql),
      } as any)
      expect(warned.engineErrors ?? []).toEqual([])
      expect(warned.scope?.unverified ?? []).toEqual([])
      expect(warned.verdict).toBe("COMMENT")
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

describe("advisory AI work and engine failures", () => {
  test("a failure of an engine call started by advisory work is the lane's, even when it settles after the work returned", async () => {
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true)
    const call = spyOn(Dispatcher, "call").mockImplementation(
      (async () => {
        await new Promise((r) => setTimeout(r, 30))
        throw new Error("engine went away")
      }) as any,
    )
    try {
      const r = createDispatcherRunner({ manifestPath: path.join(path.sep, "nonexistent", "manifest.json") })
      let late: Promise<unknown> | undefined
      await r.advisory!(async () => {
        late = r.equivalence("select 1", "select 2", "postgres")
      })
      // The work has returned; the call fails afterwards.
      expect(r.advisoryFailures!().size).toBe(0)
      await late
      expect(r.failures!()).toEqual([])
      expect(r.advisoryFailures!().get("equivalence")).toBe(1)
      // Outside advisory work the same failure is an engine error of the review.
      await r.equivalence("select 1", "select 2", "postgres")
      expect(r.failures!().map((f) => f.method)).toEqual(["equivalence"])
    } finally {
      call.mockRestore()
      stderr.mockRestore()
    }
  })
})

// dbt allows SQL expressions in uniqueness-test keys; the engine rejects the
// whole schema when a primary key names anything but one of the table's columns.
describe("uniqueness-test keys that reach the engine as primary keys (real engine)", () => {
  const model = (name: string, columns: string[], extra: Record<string, unknown> = {}) => ({
    resource_type: "model",
    name,
    schema: "marts",
    database: "analytics",
    original_file_path: `models/${name}.sql`,
    config: { materialized: "table" },
    depends_on: { nodes: [] },
    columns: Object.fromEntries(columns.map((c) => [c, { name: c, data_type: "int" }])),
    ...extra,
  })
  const uniqueTest = (owner: string, test_metadata: Record<string, unknown>) => ({
    resource_type: "test",
    name: `unique_${owner}`,
    attached_node: `model.d.${owner}`,
    depends_on: { nodes: [`model.d.${owner}`] },
    test_metadata,
  })
  const write = (dir: string, nodes: Record<string, unknown>) => {
    const manifestPath = path.join(dir, "manifest.json")
    writeFileSync(manifestPath, JSON.stringify({ metadata: { adapter_type: "snowflake" }, nodes, sources: {} }))
    return manifestPath
  }
  // The reported shape: a model the PR does not touch carries the expression key.
  const reported = (dir: string) =>
    write(dir, {
      "model.d.fct_sessions": model("fct_sessions", ["session_id", "started_at", "user_id"]),
      "test.d.uc": uniqueTest("fct_sessions", {
        name: "unique_combination_of_columns",
        kwargs: { combination_of_columns: ["session_id", "date_trunc('day', started_at)"] },
      }),
      "model.d.stg_orders": model("stg_orders", ["id", "amount"]),
    })
  const fanOut = (dir: string, key: string[]) =>
    write(dir, {
      "model.d.fact": model("fact", ["k", "amt", "uid"]),
      "model.d.events": model("events", ["event_id", "user_id"]),
      "test.d.uc": uniqueTest("events", { name: "unique_combination_of_columns", kwargs: { combination_of_columns: key } }),
    })
  const FAN_OUT_SQL = "select f.k, sum(f.amt) as s from fact f join events e on e.user_id = f.uid group by f.k"
  const lintCodes = (res: { issues?: Array<{ rule: string; message: string }> }) => (res.issues ?? []).map((i) => i.rule)

  test("an expression key on an untouched model: check and column lineage of another model run, no engine error", async () => {
    await using tmp = await tmpdir()
    const runner = createDispatcherRunner({ manifestPath: reported(tmp.path) })
    const res = await runner.check("select id, amount from stg_orders", "snowflake")
    expect(res.ran).toBe(true)
    expect(res.faulted).toBeUndefined()
    expect(await runner.columnLineage!("select id, amount from analytics.marts.stg_orders", "snowflake")).not.toEqual([])
    expect(await runner.declaredPrimaryKey!("fct_sessions")).toBeUndefined()
    expect(runner.failures!()).toEqual([])
  })

  test("the review of a PR touching another model completes with no engine error", async () => {
    const { runReview } = await import("../../src/altimate/review/orchestrate")
    const { DEFAULT_REVIEW_CONFIG } = await import("../../src/altimate/review/config")
    const { DEFAULT_RUBRIC } = await import("../../src/altimate/review/rubric")
    await using tmp = await tmpdir()
    const sql = "select id, amount from analytics.marts.raw_orders"
    const result = await runReview({
      changedFiles: [{ path: "models/stg_orders.sql", status: "modified", diff: "@@ -1 +1,2 @@\n+-- orders\n " + sql }],
      config: { ...DEFAULT_REVIEW_CONFIG, dialect: "snowflake" },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: createDispatcherRunner({ manifestPath: reported(tmp.path) }),
      getContent: async (_f: string, side: "old" | "new") => (side === "old" ? sql : "-- orders\n" + sql),
    } as any)
    expect(result.engineErrors ?? []).toEqual([])
  })

  test("a new model whose only uniqueness test has an expression key is not reported as untested", async () => {
    const { runReview } = await import("../../src/altimate/review/orchestrate")
    const { DEFAULT_REVIEW_CONFIG } = await import("../../src/altimate/review/config")
    const { DEFAULT_RUBRIC } = await import("../../src/altimate/review/rubric")
    const sql = "select session_id, started_at from analytics.marts.raw_sessions"
    const titles = async (uniqueKeys: string[][]) =>
      (
        await runReview({
          changedFiles: [{ path: "models/marts/fct_sessions.sql", status: "added", diff: "@@ -0,0 +1 @@\n+" + sql }],
          config: { ...DEFAULT_REVIEW_CONFIG, dialect: "snowflake" },
          rubric: DEFAULT_RUBRIC,
          mode: "gate",
          runner: {
            grade: async () => ({ score: 1, issues: [] }),
            check: async () => ({ ran: true, piiColumns: [], issues: [] }),
            equivalence: async () => ({ decided: true, equivalent: true }),
            impact: async () => ({ hasManifest: true, severity: "SAFE", directCount: 0, transitiveCount: 0, testCount: 0 }),
            detectPii: async () => ({ columns: [] }),
            declaredPrimaryKey: async () => undefined,
            declaredUniqueKeys: async () => uniqueKeys,
          } as any,
          getContent: async (_f: string, side: "old" | "new") => (side === "old" ? undefined : sql),
        } as any)
      ).findings.map((f) => f.title)
    const untested = "fct_sessions: new model has no uniqueness/grain test"
    expect(await titles([["session_id", "date_trunc('day', started_at)"]])).not.toContain(untested)
    expect(await titles([])).toContain(untested)
  })

  test("the same with catalog columns: no expression key is merged onto the catalog table", async () => {
    await using tmp = await tmpdir()
    const runner = createDispatcherRunner({
      manifestPath: reported(tmp.path),
      schemaContext: {
        tables: {
          fct_sessions: { columns: ["SESSION_ID", "STARTED_AT", "USER_ID"].map((name) => ({ name, type: "varchar" })) },
          stg_orders: { columns: ["ID", "AMOUNT"].map((name) => ({ name, type: "varchar" })) },
        },
        version: "1",
      },
    })
    expect((await runner.check("select id, amount from stg_orders", "snowflake")).ran).toBe(true)
    expect(await runner.columnLineage!("select id, amount from stg_orders", "snowflake")).not.toEqual([])
    expect(await runner.declaredPrimaryKey!("fct_sessions")).toBeUndefined()
    expect(runner.failures!()).toEqual([])
  })

  test("a unique test on an expression column_name never reaches the engine", async () => {
    await using tmp = await tmpdir()
    const manifestPath = write(tmp.path, {
      "model.d.fct_sessions": model("fct_sessions", ["session_id", "started_at"]),
      "test.d.u": uniqueTest("fct_sessions", { name: "unique", kwargs: { column_name: "session_id || '-' || started_at" } }),
      "model.d.stg_orders": model("stg_orders", ["id", "amount"]),
    })
    const runner = createDispatcherRunner({ manifestPath })
    expect((await runner.check("select id from stg_orders", "snowflake")).ran).toBe(true)
    expect(runner.failures!()).toEqual([])
  })

  test("a plain multi-column key is the primary key and the fan-out lint still fires", async () => {
    await using tmp = await tmpdir()
    const runner = createDispatcherRunner({ manifestPath: fanOut(tmp.path, ["event_id", "user_id"]) })
    expect(await runner.declaredPrimaryKey!("events")).toEqual(["event_id", "user_id"])
    expect(lintCodes(await runner.check(FAN_OUT_SQL, "snowflake"))).toContain("join_fan_out")
    expect(runner.failures!()).toEqual([])
  })

  test("a quoted identifier key is the listed column, and the fan-out lint fires on it", async () => {
    await using tmp = await tmpdir()
    const runner = createDispatcherRunner({ manifestPath: fanOut(tmp.path, ['"event_id"']) })
    expect(await runner.declaredPrimaryKey!("events")).toEqual(["event_id"])
    expect(lintCodes(await runner.check(FAN_OUT_SQL, "snowflake"))).toContain("join_fan_out")
    expect(runner.failures!()).toEqual([])
  })

  test("a key on catalog columns is spelled as the catalog lists them", async () => {
    await using tmp = await tmpdir()
    const runner = createDispatcherRunner({
      manifestPath: fanOut(tmp.path, ["event_id"]),
      schemaContext: {
        tables: {
          fact: { columns: ["K", "AMT", "UID"].map((name) => ({ name, type: "int" })) },
          events: { columns: ["EVENT_ID", "USER_ID"].map((name) => ({ name, type: "int" })) },
        },
        version: "1",
      },
    })
    expect(await runner.declaredPrimaryKey!("events")).toEqual(["EVENT_ID"])
    expect(lintCodes(await runner.check(FAN_OUT_SQL, "snowflake"))).toContain("join_fan_out")
    expect(runner.failures!()).toEqual([])
  })

  test("a key on a column only the catalog lists is kept on the catalog path, and the fan-out lint fires", async () => {
    await using tmp = await tmpdir()
    // The yml documents only `user_id`; the `unique` test is on `event_id`.
    const manifestPath = write(tmp.path, {
      "model.d.fact": model("fact", ["k", "amt", "uid"]),
      "model.d.events": model("events", ["user_id"]),
      "test.d.u": uniqueTest("events", { name: "unique", kwargs: { column_name: "event_id" } }),
    })
    for (const upper of [false, true]) {
      const cols = (names: string[]) => names.map((name) => ({ name: upper ? name.toUpperCase() : name, type: "int" }))
      const runner = createDispatcherRunner({
        manifestPath,
        schemaContext: { tables: { fact: { columns: cols(["k", "amt", "uid"]) }, events: { columns: cols(["event_id", "user_id"]) } }, version: "1" },
      })
      expect(await runner.declaredPrimaryKey!("events")).toEqual([upper ? "EVENT_ID" : "event_id"])
      expect(lintCodes(await runner.check(FAN_OUT_SQL, "snowflake"))).toContain("join_fan_out")
      expect(runner.failures!()).toEqual([])
    }
  })

  test("a quoted column name with a space becomes the key end to end, and the fan-out lint fires", async () => {
    await using tmp = await tmpdir()
    const runner = createDispatcherRunner({
      manifestPath: write(tmp.path, {
        "model.d.fact": model("fact", ["k", "amt", "uid"]),
        "model.d.events": model("events", ["order id", "user_id"]),
        "test.d.u": uniqueTest("events", { name: "unique", kwargs: { column_name: '"order id"' } }),
      }),
    })
    expect(await runner.declaredPrimaryKey!("events")).toEqual(["order id"])
    expect(lintCodes(await runner.check(FAN_OUT_SQL, "snowflake"))).toContain("join_fan_out")
    expect(runner.failures!()).toEqual([])
  })

  test("a new model whose only uniqueness test is a model-level expression `unique` is not reported as untested", async () => {
    const { runReview } = await import("../../src/altimate/review/orchestrate")
    const { DEFAULT_REVIEW_CONFIG } = await import("../../src/altimate/review/config")
    const { DEFAULT_RUBRIC } = await import("../../src/altimate/review/rubric")
    const sql = "select session_id, started_at from analytics.marts.raw_sessions"
    const expr = "session_id || '-' || started_at"
    // dbt stores a model-level test's column only in the kwargs (1.10: under `arguments`).
    for (const kwargs of [{ column_name: expr }, { arguments: { column_name: expr } }]) {
      await using tmp = await tmpdir()
      const runner = createDispatcherRunner({
        manifestPath: write(tmp.path, {
          "model.d.fct_sessions": model("fct_sessions", ["session_id", "started_at"]),
          "test.d.u": { ...uniqueTest("fct_sessions", { name: "unique", kwargs }), column_name: null },
        }),
      })
      expect(await runner.declaredUniqueKeys!("fct_sessions")).toEqual([[expr]])
      const result = await runReview({
        changedFiles: [{ path: "models/marts/fct_sessions.sql", status: "added", diff: "@@ -0,0 +1 @@\n+" + sql }],
        config: { ...DEFAULT_REVIEW_CONFIG, dialect: "snowflake" },
        rubric: DEFAULT_RUBRIC,
        mode: "gate",
        runner,
        getContent: async (_f: string, side: "old" | "new") => (side === "old" ? undefined : sql),
      } as any)
      expect(result.findings.map((f) => f.title)).not.toContain("fct_sessions: new model has no uniqueness/grain test")
    }
  })

  test("a model-level `unique` with a `where:` filter is no primary key, and the new model is reported as untested", async () => {
    const { runReview } = await import("../../src/altimate/review/orchestrate")
    const { DEFAULT_REVIEW_CONFIG } = await import("../../src/altimate/review/config")
    const { DEFAULT_RUBRIC } = await import("../../src/altimate/review/rubric")
    const sql = "select session_id, started_at from analytics.marts.raw_sessions"
    const review = async (test: Record<string, unknown>) => {
      await using tmp = await tmpdir()
      const runner = createDispatcherRunner({
        manifestPath: write(tmp.path, { "model.d.fct_sessions": model("fct_sessions", ["session_id", "started_at"]), "test.d.u": test }),
      })
      const result = await runReview({
        changedFiles: [{ path: "models/marts/fct_sessions.sql", status: "added", diff: "@@ -0,0 +1 @@\n+" + sql }],
        config: { ...DEFAULT_REVIEW_CONFIG, dialect: "snowflake" },
        rubric: DEFAULT_RUBRIC,
        mode: "gate",
        runner,
        getContent: async (_f: string, side: "old" | "new") => (side === "old" ? undefined : sql),
      } as any)
      return { pk: await runner.declaredPrimaryKey!("fct_sessions"), titles: result.findings.map((f) => f.title) }
    }
    const untested = "fct_sessions: new model has no uniqueness/grain test"
    const unique = uniqueTest("fct_sessions", { name: "unique", kwargs: { column_name: "session_id" } })
    const filtered = await review({ ...unique, column_name: null, config: { where: "is_current" } })
    expect(filtered.pk).toBeUndefined()
    expect(filtered.titles).toContain(untested)
    // A column-level test with the same filter is a key, as the docs say.
    const columnLevel = await review({ ...unique, column_name: "session_id", config: { where: "is_current" } })
    expect(columnLevel.pk).toEqual(["session_id"])
    expect(columnLevel.titles).not.toContain(untested)
  })

  // The incremental unique_key lane and the LEFT JOIN key lane compare column sets.
  const rulesOf = async (manifestPath: string, path: string, sql: string) => {
    const { runReview } = await import("../../src/altimate/review/orchestrate")
    const { DEFAULT_REVIEW_CONFIG } = await import("../../src/altimate/review/config")
    const { DEFAULT_RUBRIC } = await import("../../src/altimate/review/rubric")
    const env = await runReview({
      changedFiles: [{ path, status: "added", diff: "@@ -0,0 +1 @@\n" + sql.split("\n").map((l) => "+" + l).join("\n") }],
      config: { ...DEFAULT_REVIEW_CONFIG, dialect: "snowflake", reviewers: ["dbt_patterns"] },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: createDispatcherRunner({ manifestPath }),
      getContent: async (_f: string, side: "old" | "new") => (side === "old" ? undefined : sql),
    } as any)
    return env.findings.map((f) => f.rule)
  }
  const MISMATCH = "dbt.manifest:unique-key-differs-from-test"
  const JOIN_KEY = "dbt.manifest:left-join-key-not-unique"
  // A model-level `unique` test: dbt keeps its column (or expression) only in the kwargs.
  const modelLevelUnique = (owner: string, column_name: string) => ({
    ...uniqueTest(owner, { name: "unique", kwargs: { column_name } }),
    column_name: null,
  })
  const incremental = (dir: string, uniqueKey: string[], test: Record<string, unknown>) =>
    write(dir, {
      "model.d.fct_sessions": model("fct_sessions", ["session_id", "started_at", "user_id"], {
        config: { materialized: "incremental", unique_key: uniqueKey, incremental_strategy: "merge" },
      }),
      "test.d.u": test,
    })
  const INCREMENTAL_SQL = "{{ config(materialized='incremental', unique_key=['session_id', 'user_id'], incremental_strategy='merge') }}\nselect session_id, started_at, user_id from raw_sessions"

  const combo = (owner: string, columns: string[]) =>
    uniqueTest(owner, { name: "unique_combination_of_columns", kwargs: { combination_of_columns: columns } })

  test("a model-level expression `unique` is not compared with an incremental merge key", async () => {
    await using tmp = await tmpdir()
    const manifestPath = incremental(tmp.path, ["session_id", "user_id"], modelLevelUnique("fct_sessions", "session_id || '-' || user_id"))
    expect(await rulesOf(manifestPath, "models/fct_sessions.sql", INCREMENTAL_SQL)).not.toContain(MISMATCH)
  })

  test("a combination key with an expression entry is compared as written with the merge key", async () => {
    await using tmp = await tmpdir()
    const key = ["session_id", "date_trunc('day', started_at)"]
    // The test says session_id repeats across days, so merging on session_id alone collapses rows.
    const narrower = incremental(tmp.path, ["session_id"], combo("fct_sessions", key))
    expect(await rulesOf(narrower, "models/fct_sessions.sql", INCREMENTAL_SQL)).toContain(MISMATCH)
    // A merge key holding the same expression is the same key.
    const same = incremental(tmp.path, ["session_id", "date_trunc('day',  started_at)"], combo("fct_sessions", key))
    expect(await rulesOf(same, "models/fct_sessions.sql", INCREMENTAL_SQL)).not.toContain(MISMATCH)
  })

  test("a plain uniqueness key still drives the incremental merge-key comparison", async () => {
    await using tmp = await tmpdir()
    const differs = incremental(tmp.path, ["session_id", "user_id"], modelLevelUnique("fct_sessions", "session_id"))
    expect(await rulesOf(differs, "models/fct_sessions.sql", INCREMENTAL_SQL)).toContain(MISMATCH)
    const same = incremental(tmp.path, ["session_id", "user_id"], uniqueTest("fct_sessions", {
      name: "unique_combination_of_columns",
      kwargs: { combination_of_columns: ['"session_id"', "user_id"] },
    }))
    expect(await rulesOf(same, "models/fct_sessions.sql", INCREMENTAL_SQL)).not.toContain(MISMATCH)
  })

  test("a quoted incremental merge key matches the same quoted uniqueness key", async () => {
    await using tmp = await tmpdir()
    const quoted = incremental(tmp.path, ['"session_id"', "user_id"], uniqueTest("fct_sessions", {
      name: "unique_combination_of_columns",
      kwargs: { combination_of_columns: ['"session_id"', "user_id"] },
    }))
    expect(await rulesOf(quoted, "models/fct_sessions.sql", INCREMENTAL_SQL)).not.toContain(MISMATCH)
  })

  test("a quoted mixed-case uniqueness key keeps its case when compared with a merge key", async () => {
    await using tmp = await tmpdir()
    const key = (first: string) =>
      uniqueTest("fct_sessions", { name: "unique_combination_of_columns", kwargs: { combination_of_columns: [first, "user_id"] } })
    // `"Session_Id"` is another column than `session_id`.
    expect(await mismatch(incrementalOn(tmp.path, ["session_id", "user_id"], key('"Session_Id"')))).toContain(
      MISMATCH,
    )
    // Unquoted, or quoted in all upper case, it is the same column.
    for (const first of ["Session_Id", '"SESSION_ID"'])
      expect(await mismatch(incrementalOn(tmp.path, ["session_id", "user_id"], key(first)))).not.toContain(
        MISMATCH,
      )
  })

  const joined = (dir: string, column_name: string) =>
    write(dir, {
      "model.d.events": model("events", ["id", "name"]),
      "model.d.dim": model("dim", ["id", "name"]),
      "test.d.u": modelLevelUnique("dim", column_name),
    })
  const joinSql = (key: string) => `select f.id, d.name\nfrom {{ ref('events') }} as f\nleft join {{ ref('dim') }} as d on d.${key} = f.${key}`

  test("a quoted uniqueness key is the column it names when compared with a LEFT JOIN key", async () => {
    await using tmp = await tmpdir()
    expect(await rulesOf(joined(tmp.path, '"id"'), "models/fct.sql", joinSql("id"))).not.toContain(JOIN_KEY)
  })

  test("a plain uniqueness key still drives the LEFT JOIN key check", async () => {
    await using tmp = await tmpdir()
    expect(await rulesOf(joined(tmp.path, "id"), "models/fct.sql", joinSql("name"))).toContain(JOIN_KEY)
    expect(await rulesOf(joined(tmp.path, "id"), "models/fct.sql", joinSql("id"))).not.toContain(JOIN_KEY)
  })

  const joinedOn = (dir: string, test: Record<string, unknown>) =>
    write(dir, {
      "model.d.events": model("events", ["id", "name"]),
      "model.d.dim": model("dim", ["id", "name", "email"]),
      "test.d.u": test,
    })

  test("a uniqueness key with an expression entry never covers a LEFT JOIN on columns", async () => {
    await using tmp = await tmpdir()
    // `md5(email)` is what keeps the key unique: `id` alone may repeat.
    expect(await rulesOf(joinedOn(tmp.path, combo("dim", ["id", "md5(email)"])), "models/fct.sql", joinSql("id"))).toContain(JOIN_KEY)
    // `unique` skips NULLs, so `nullif(email, '')` leaves blank emails free to repeat.
    const nullif = { ...uniqueTest("dim", { name: "unique", kwargs: { column_name: "nullif(email, '')" } }), column_name: "nullif(email, '')" }
    expect(await rulesOf(joinedOn(tmp.path, nullif), "models/fct.sql", joinSql("email"))).toContain(JOIN_KEY)
  })

  test("a model-level `unique` with a `where:` filter is not a key for the LEFT JOIN check", async () => {
    await using tmp = await tmpdir()
    // SCD2: `id` is unique only among current rows; the full key is [id, code].
    const manifestPath = write(tmp.path, {
      "model.d.events": model("events", ["id", "name"]),
      "model.d.dim": model("dim", ["id", "code"]),
      "test.d.current": { ...modelLevelUnique("dim", "id"), config: { where: "is_current" } },
      "test.d.scd": combo("dim", ["id", "code"]),
    })
    expect(await rulesOf(manifestPath, "models/fct.sql", joinSql("id"))).toContain(JOIN_KEY)
  })

  // A column-level test: dbt sets the node's `column_name`.
  const columnUnique = (owner: string, column_name: string, extra: Record<string, unknown> = {}) => ({
    ...uniqueTest(owner, { name: "unique", kwargs: { column_name } }),
    column_name,
    ...extra,
  })
  const CURRENT = { config: { where: "is_current" } }

  // A filtered test is the usual SCD2 current-row key, joined with the same filter.
  test("a column-level `unique` with a `where:` filter is a key for the LEFT JOIN check, as on main", async () => {
    await using tmp = await tmpdir()
    const filtered = joinedOn(tmp.path, columnUnique("dim", "id", CURRENT))
    const current = "select f.id, d.name\nfrom {{ ref('events') }} as f\nleft join {{ ref('dim') }} as d on d.id = f.id and d.is_current"
    expect(await rulesOf(filtered, "models/fct.sql", current)).not.toContain(JOIN_KEY)
    expect(await rulesOf(filtered, "models/fct.sql", joinSql("name"))).toContain(JOIN_KEY)
  })

  test("a `unique_combination_of_columns` with a `where:` filter is a key for the LEFT JOIN check, as on main", async () => {
    await using tmp = await tmpdir()
    const manifestPath = joinedOn(tmp.path, { ...combo("dim", ["id", "name"]), ...CURRENT })
    const sql = "select f.id, d.email\nfrom {{ ref('events') }} as f\nleft join {{ ref('dim') }} as d on d.id = f.id and d.name = f.name"
    expect(await rulesOf(manifestPath, "models/fct.sql", sql)).not.toContain(JOIN_KEY)
  })

  test("a uniqueness test with a `where:` filter is a key for the merge-key check, as on main", async () => {
    await using tmp = await tmpdir()
    const filtered = incremental(tmp.path, ["session_id", "user_id"], { ...combo("fct_sessions", ["session_id", "user_id"]), ...CURRENT })
    expect(await rulesOf(filtered, "models/fct_sessions.sql", INCREMENTAL_SQL)).not.toContain(MISMATCH)
  })

  // Each manifest in its own directory: the manifest cache keys on path and mtime.
  let manifests = 0
  const incrementalOn = (dir: string, uniqueKey: unknown, test: Record<string, unknown>) =>
    write(mkdirSync(path.join(dir, String(++manifests)), { recursive: true })!, {
      "model.d.fct_sessions": model("fct_sessions", ["session_id", "started_at", "user_id"], {
        config: { materialized: "incremental", unique_key: uniqueKey, incremental_strategy: "merge" },
      }),
      "test.d.u": test,
    })
  const mismatch = (manifestPath: string) => rulesOf(manifestPath, "models/fct_sessions.sql", INCREMENTAL_SQL)

  test("a string merge key splits only on top-level commas", async () => {
    await using tmp = await tmpdir()
    const expr = "date_trunc('day', started_at)"
    expect(await mismatch(incrementalOn(tmp.path, expr, columnUnique("fct_sessions", expr)))).not.toContain(MISMATCH)
    expect(await mismatch(incrementalOn(tmp.path, "session_id, user_id", combo("fct_sessions", ["session_id", "user_id"])))).not.toContain(
      MISMATCH,
    )
  })

  test("string literals and quoted identifiers in an expression key are compared exactly", async () => {
    await using tmp = await tmpdir()
    const differs = async (uk: string, tested: string) =>
      (await mismatch(incrementalOn(tmp.path, ["session_id", uk], combo("fct_sessions", ["session_id", tested])))).includes(MISMATCH)
    expect(await differs("coalesce(user_id, 'a b')", "coalesce(user_id, 'a  b')")).toBe(true)
    expect(await differs("iff(status = 'a', 1, 0)", "iff(status = 'A', 1, 0)")).toBe(true)
    expect(await differs('lower("name")', 'lower("Name")')).toBe(true)
    // Case and spacing outside them are ignored.
    expect(await differs("COALESCE(user_id,  'a b')", "coalesce(user_id, 'a b')")).toBe(false)
  })

  test("an expression entry never equals a quoted column with the same text", async () => {
    await using tmp = await tmpdir()
    // `a-b` subtracts two columns; `"a-b"` is one column.
    expect(await mismatch(incrementalOn(tmp.path, ["session_id", "a-b"], combo("fct_sessions", ["session_id", '"a-b"'])))).toContain(MISMATCH)
    expect(await mismatch(incrementalOn(tmp.path, ["session_id", '"a-b"'], combo("fct_sessions", ["session_id", '"a-b"'])))).not.toContain(
      MISMATCH,
    )
  })

  test("a plain key on a column the model does not document is not passed to the engine", async () => {
    await using tmp = await tmpdir()
    const runner = createDispatcherRunner({ manifestPath: fanOut(tmp.path, ["event_id", "session_id"]) })
    expect(await runner.declaredPrimaryKey!("events")).toBeUndefined()
    expect((await runner.check(FAN_OUT_SQL, "snowflake")).ran).toBe(true)
    expect(runner.failures!()).toEqual([])
  })
})
