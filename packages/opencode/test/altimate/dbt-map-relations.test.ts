/**
 * dbt_map_relations: maps the tables of a raw SQL query to ref() and source() calls.
 *
 * The first block pins what altimate-core's extractMetadata returns for quoted, upper-case and
 * qualified names: it keeps only the last name part (quotes removed, case kept) and merges tables
 * that share it, so the matching rules read the qualifiers back from the SQL text.
 */
import { describe, test, expect, afterEach, beforeAll, spyOn } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { Effect } from "effect"
import type { Tool } from "@/tool/tool"
import { SessionID, MessageID } from "@/session/schema"
import { Dispatcher } from "../../src/altimate/native"
import { registerAll as registerAltimateCore } from "../../src/altimate/native/altimate-core"
import { initTool } from "./tool-fixture"
import {
  DbtMapRelationsTool,
  manifestRelations,
  mapRelations,
  matchParts,
  scanTableReferences,
  splitQualified,
} from "../../src/altimate/tools/dbt-map-relations"

// Other test files reset the dispatcher; register the parser handlers this file depends on.
beforeAll(() => registerAltimateCore())

async function tablesOf(sql: string, dialect: string): Promise<string[]> {
  const result = await Dispatcher.call("altimate_core.metadata", { sql, dialect })
  expect(result.success).toBe(true)
  return ((result.data ?? {}) as { tables?: string[] }).tables ?? []
}

describe("altimate-core extractMetadata table names", () => {
  test("Snowflake: last name part only, quotes removed, case kept, one entry per bare name", async () => {
    expect(
      await tablesOf(
        'select * from RAW.JAFFLE.Customers c join "raw"."jaffle"."orders" o on 1=1 join analytics.stg_x x on 1=1',
        "snowflake",
      ),
    ).toEqual(["Customers", "orders", "stg_x"])
    expect(await tablesOf("select * from db.sch.orders o join other.orders o2 on 1=1", "snowflake")).toEqual(["orders"])
    expect(
      await tablesOf("select * from RAW.JAFFLE.CUSTOMERS a join raw.jaffle.customers b on 1=1", "snowflake"),
    ).toEqual(["CUSTOMERS", "customers"])
    expect(await tablesOf('select * from "My Schema"."My Table" t', "snowflake")).toEqual(["My Table"])
  })

  test("BigQuery: a single backtick path comes back whole, a split one by its last part", async () => {
    expect(
      await tablesOf(
        "select * from `proj.ds.Customers` a join `proj`.`ds`.`Orders` b on 1=1 join ds.x c on 1=1",
        "bigquery",
      ),
    ).toEqual(["Orders", "proj.ds.Customers", "x"])
    expect(await tablesOf("select * from proj-1.ds.Customers a", "bigquery")).toEqual(["Customers"])
  })

  test("Databricks: three-part and backticked names reduce to the last part", async () => {
    expect(
      await tablesOf(
        "select * from main.raw.Customers a join raw.orders b on 1=1 join `main`.`raw`.`items` c on 1=1",
        "databricks",
      ),
    ).toEqual(["Customers", "items", "orders"])
  })

  test("CTE names are not tables", async () => {
    expect(await tablesOf("with a as (select * from raw.customers) select * from a", "snowflake")).toEqual([
      "customers",
    ])
  })
})

describe("splitQualified", () => {
  test("splits on dots outside quotes", () => {
    expect(splitQualified('"RAW"."JAFFLE"."CUSTOMERS"')).toEqual(["RAW", "JAFFLE", "CUSTOMERS"])
    expect(splitQualified('"a.b"."c"')).toEqual(["a.b", "c"])
    expect(splitQualified("`proj`.`ds`.`t`")).toEqual(["proj", "ds", "t"])
    expect(splitQualified("[db].[dbo].[t]")).toEqual(["db", "dbo", "t"])
  })
  test("backtick dots split only when asked", () => {
    expect(splitQualified("`proj.ds.t`", true)).toEqual(["proj", "ds", "t"])
    expect(splitQualified("`proj.ds.t`")).toEqual(["proj.ds.t"])
  })
})

describe("scanTableReferences", () => {
  const raws = (sql: string, dialect = "snowflake") => scanTableReferences(sql, dialect).refs.map((r) => r.raw)

  test("reads qualified names from FROM, JOIN and comma lists, written as in the SQL", () => {
    const { refs } = scanTableReferences(
      'select * from raw.jaffle.customers c, "RAW"."JAFFLE"."orders" as o left join other.payments p on 1=1',
      "snowflake",
    )
    expect(refs.map((r) => r.raw)).toEqual(["raw.jaffle.customers", '"RAW"."JAFFLE"."orders"', "other.payments"])
    expect(refs[1].parts).toEqual(["RAW", "JAFFLE", "orders"])
  })
  test("ignores table functions, subqueries, comments and strings", () => {
    expect(
      raws(
        "select 'from fake.t' as s from table(flatten(x)) f join (select 1) q on 1=1 /* from c.d */ -- from e.f\n join real.t t on 1=1",
      ),
    ).toEqual(["real.t"])
  })
  test("reads hyphenated BigQuery project ids", () => {
    expect(scanTableReferences("select * from my-proj.ds.tbl", "bigquery").refs[0].parts).toEqual([
      "my-proj",
      "ds",
      "tbl",
    ])
  })
  test("whitespace or a comment around a dot does not drop the qualifier", () => {
    expect(raws("select * from db . right . orders")).toEqual(["db . right . orders"])
    expect(scanTableReferences("select * from other/*gap*/.marts.customers", "snowflake").refs[0].parts).toEqual([
      "other",
      "marts",
      "customers",
    ])
  })
  test("a table after a subquery or table function in a comma list is still read", () => {
    expect(raws("select * from (select 1) x, db.right.orders")).toEqual(["db.right.orders"])
    expect(raws("select * from table(generator(rowcount => 1)) x, db.right.orders")).toEqual(["db.right.orders"])
    expect(raws("select * from (select * from db.wrong.orders) x, db.right.orders")).toEqual([
      "db.wrong.orders",
      "db.right.orders",
    ])
  })
  test("brackets quote names for SQL Server dialects only; ClickHouse double quotes are identifiers", () => {
    expect(raws("select * from [db].[s].[t]", "tsql")).toEqual(["[db].[s].[t]"])
    expect(raws('select * from "db"."orders"', "clickhouse")).toEqual(['"db"."orders"'])
  })
  test("a hyphenated BigQuery project id is read after a comma and `insert into table` names its table", () => {
    expect(raws("select * from a, my-proj.ds.t", "bigquery")).toEqual(["a", "my-proj.ds.t"])
    expect(raws("insert into table db.t select 1", "databricks")).toEqual(["db.t"])
  })
  test("clause words inside quoted names, strings and dollar quotes are not clauses", () => {
    expect(raws('select "from orders", "join orders" as "using orders" from db.right.orders')).toEqual([
      "db.right.orders",
    ])
    expect(raws("select $$from orders $$ as s from db.right.orders")).toEqual(["db.right.orders"])
    expect(raws("select $q1$from orders $q1$ as s from db.right.orders", "postgres")).toEqual(["db.right.orders"])
    expect(raws('select "from orders", r"from orders " from db.right.orders', "bigquery")).toEqual(["db.right.orders"])
    expect(raws('select "from orders" from db.right.orders', "databricks")).toEqual(["db.right.orders"])
  })
  test("EXTRACT, TRIM and IS DISTINCT FROM are not table clauses", () => {
    expect(raws("select extract(year from d), trim(both 'x' from s) from t where a is distinct from orders")).toEqual([
      "t",
    ])
  })
  test("a backslash ends a string in dialects where it does not escape", () => {
    expect(raws("select 'C:\\' as p from db.right.orders", "postgres")).toEqual(["db.right.orders"])
    expect(raws("select 'it\\'s' as p from db.right.orders", "snowflake")).toEqual(["db.right.orders"])
  })
  test("CTE names are collected, and a table named like a CTE keeps its qualifiers", () => {
    const { refs, ctes } = scanTableReferences(
      "with orders as (select * from db.raw.orders), b(x) as materialized (select 1) select * from orders",
      "snowflake",
    )
    // Snowflake folds an unquoted name to upper case, so that is the name a CTE is known by.
    expect([...ctes.keys()]).toEqual(["ORDERS", "B"])
    expect(refs.map((r) => r.raw)).toEqual(["db.raw.orders", "orders"])
  })
})

describe("matchParts", () => {
  const rel = ["RAW", "JAFFLE", "CUSTOMERS"]
  test("exact, case_insensitive, partial and no match", () => {
    expect(matchParts(["RAW", "JAFFLE", "CUSTOMERS"], rel)).toBe("exact")
    expect(matchParts(["raw", "jaffle", "customers"], rel)).toBe("case_insensitive")
    expect(matchParts(["jaffle", "customers"], rel)).toBe("partial")
    expect(matchParts(["customers"], rel)).toBe("partial")
    expect(matchParts(["other", "jaffle", "customers"], rel)).toBeNull()
    expect(matchParts(["x", "raw", "jaffle", "customers"], rel)).toBeNull()
  })
})

const MANIFEST = {
  metadata: { adapter_type: "snowflake", project_name: "shop" },
  nodes: {
    "model.shop.customers": {
      resource_type: "model",
      name: "customers",
      package_name: "shop",
      relation_name: '"ANALYTICS"."MARTS"."CUSTOMERS"',
      config: { materialized: "table" },
    },
    "model.shop.stg_orders": {
      resource_type: "model",
      name: "stg_orders",
      package_name: "shop",
      relation_name: '"ANALYTICS"."STAGING"."STG_ORDERS"',
      config: { materialized: "view" },
    },
    "model.shop.inlined": {
      resource_type: "model",
      name: "inlined",
      package_name: "shop",
      relation_name: null,
      config: { materialized: "ephemeral" },
    },
    "model.utils.date_spine": {
      resource_type: "model",
      name: "date_spine",
      package_name: "utils",
      relation_name: '"ANALYTICS"."UTILS"."DATE_SPINE"',
      config: { materialized: "table" },
    },
    "seed.shop.countries": {
      resource_type: "seed",
      name: "countries",
      package_name: "shop",
      relation_name: '"ANALYTICS"."SEEDS"."COUNTRIES"',
    },
    "test.shop.not_null": { resource_type: "test", name: "not_null", relation_name: '"X"."Y"."Z"' },
  },
  sources: {
    "source.shop.jaffle.customers": {
      resource_type: "source",
      source_name: "jaffle",
      name: "customers",
      relation_name: '"RAW"."JAFFLE"."CUSTOMERS"',
    },
    "source.shop.jaffle.payments": {
      resource_type: "source",
      source_name: "jaffle",
      name: "payments",
      relation_name: '"RAW"."JAFFLE"."PAYMENTS"',
    },
  },
}

describe("mapRelations", () => {
  const relations = manifestRelations(MANIFEST)
  const map = (sql: string, tables: string[], dialect = "snowflake") => mapRelations(tables, sql, relations, dialect)

  test("manifestRelations skips ephemeral models and non-relations, and names other packages' models", () => {
    const names = relations.map((r) => r.uniqueId).sort()
    expect(names).not.toContain("model.shop.inlined")
    expect(names).not.toContain("test.shop.not_null")
    expect(relations.find((r) => r.name === "date_spine")?.call).toBe("{{ ref('utils', 'date_spine') }}")
  })

  test("exact: every part written, same case", () => {
    const [row] = map('select * from "RAW"."JAFFLE"."PAYMENTS"', ["PAYMENTS"])
    expect(row.match).toBe("exact")
    expect(row.replaceWith).toBe("{{ source('jaffle', 'payments') }}")
    expect(row.raw).toBe('"RAW"."JAFFLE"."PAYMENTS"')
    expect(row.candidates).toHaveLength(1)
  })

  test("case_insensitive: every part written, different case", () => {
    const [row] = map("select * from raw.jaffle.payments", ["payments"])
    expect(row.match).toBe("case_insensitive")
    expect(row.replaceWith).toBe("{{ source('jaffle', 'payments') }}")
  })

  test("partial: a missing database or schema, a model preferred over a source of the same name", () => {
    const [row] = map("select * from customers", ["customers"])
    expect(row.match).toBe("partial")
    expect(row.replaceWith).toBe("{{ ref('customers') }}")
    expect(row.candidates.map((c) => c.kind)).toEqual(["model", "source"])
  })

  test("a written schema narrows the match to one relation", () => {
    const [row] = map("select * from jaffle.customers", ["customers"])
    expect(row.match).toBe("partial")
    expect(row.replaceWith).toBe("{{ source('jaffle', 'customers') }}")
    expect(row.candidates).toHaveLength(1)
  })

  test("a fully written name picks the source, not the model that shares its last part", () => {
    const [row] = map("select * from raw.jaffle.customers", ["customers"])
    expect(row.match).toBe("case_insensitive")
    expect(row.replaceWith).toBe("{{ source('jaffle', 'customers') }}")
  })

  test("a better match beats a preferred kind", () => {
    const [row] = map('select * from "RAW"."JAFFLE"."CUSTOMERS"', ["CUSTOMERS"])
    expect(row.match).toBe("exact")
    expect(row.replaceWith).toBe("{{ source('jaffle', 'customers') }}")
    expect(row.candidates).toHaveLength(1)
  })

  test("none: keeps the table as written, no candidates", () => {
    const [row] = map("select * from legacy.orders_v1", ["orders_v1"])
    expect(row).toEqual({ raw: "legacy.orders_v1", replaceWith: "legacy.orders_v1", match: "none", candidates: [] })
  })

  test("a seed is matched with ref()", () => {
    const [row] = map("select * from analytics.seeds.countries", ["countries"])
    expect(row.replaceWith).toBe("{{ ref('countries') }}")
    expect(row.candidates[0].kind).toBe("seed")
  })

  test("tables that share a last part in different schemas stay separate", () => {
    const rows = map("select * from raw.jaffle.customers a join analytics.marts.customers b on 1=1", ["customers"])
    expect(rows.map((r) => [r.raw, r.replaceWith, r.match])).toEqual([
      ["raw.jaffle.customers", "{{ source('jaffle', 'customers') }}", "case_insensitive"],
      ["analytics.marts.customers", "{{ ref('customers') }}", "case_insensitive"],
    ])
  })

  test("BigQuery: a backtick path in one piece is split into its parts", () => {
    const bq = manifestRelations({
      metadata: { adapter_type: "bigquery", project_name: "shop" },
      nodes: {},
      sources: {
        "source.shop.raw.orders": {
          resource_type: "source",
          source_name: "raw",
          name: "orders",
          relation_name: "`proj`.`ds`.`orders`",
        },
      },
    })
    const [row] = mapRelations(["proj.ds.orders"], "select * from `proj.ds.orders`", bq, "bigquery")
    expect(row.match).toBe("exact")
    expect(row.replaceWith).toBe("{{ source('raw', 'orders') }}")
  })

  test("a table the text scan does not find is matched by its bare name", () => {
    const [row] = map("select 1", ["stg_orders"])
    expect(row.match).toBe("partial")
    expect(row.replaceWith).toBe("{{ ref('stg_orders') }}")
  })

  test("a CTE named like a table is not mapped, and the physical table it reads keeps its mapping", () => {
    const sql = "with customers as (select * from raw.jaffle.customers) select * from customers"
    expect(map(sql, []).map((r) => [r.raw, r.match])).toEqual([["raw.jaffle.customers", "case_insensitive"]])
    expect(map(sql, ["customers"]).map((r) => [r.raw, r.match])).toEqual([["raw.jaffle.customers", "case_insensitive"]])
  })

  test("a table named like its own CTE, read inside that CTE, is the real table; a recursive CTE's own name is not", () => {
    const sql = "with orders as (select * from orders) select * from orders"
    expect(mapRelations([], sql, [], "postgres").map((r) => r.raw)).toEqual(["orders"])
    expect(
      map("with recursive customers as (select 1 union all select * from customers) select * from customers", []),
    ).toEqual([])
  })

  test("differently written forms of one table stay separate rows; an identical repeat does not", () => {
    const sql =
      'select * from raw.jaffle.payments a join "RAW"."JAFFLE"."PAYMENTS" b on 1=1 join raw.jaffle.payments c on 1=1'
    expect(map(sql, ["PAYMENTS"]).map((r) => r.raw)).toEqual(["raw.jaffle.payments", '"RAW"."JAFFLE"."PAYMENTS"'])
  })

  test("a versioned model is referenced by its version", () => {
    const versioned = manifestRelations({
      metadata: { project_name: "shop" },
      nodes: {
        "model.shop.orders.v1": {
          resource_type: "model",
          name: "orders",
          package_name: "shop",
          version: 1,
          relation_name: '"A"."B"."ORDERS_V1"',
          config: {},
        },
        "model.shop.orders.v2": {
          resource_type: "model",
          name: "orders",
          package_name: "shop",
          version: "2",
          relation_name: '"A"."B"."ORDERS"',
          config: {},
        },
        "model.pkg.dim.v3": {
          resource_type: "model",
          name: "dim",
          package_name: "pkg",
          version: 3,
          relation_name: '"A"."B"."DIM"',
          config: {},
        },
      },
    })
    const rows = mapRelations(
      ["ORDERS_V1", "ORDERS", "DIM"],
      'select * from "A"."B"."ORDERS_V1", "A"."B"."ORDERS", "A"."B"."DIM"',
      versioned,
      "snowflake",
    )
    expect(rows.map((r) => r.replaceWith)).toEqual([
      "{{ ref('orders', v=1) }}",
      "{{ ref('orders', v=\"2\") }}",
      "{{ ref('pkg', 'dim', v=3) }}",
    ])
  })

  test("a name altimate-core did not report is not a table", () => {
    expect(map("with customers as (select 1) select * from customers", [])).toEqual([])
  })
})

const ctx: Tool.Context = {
  sessionID: SessionID.make("ses_map_relations"),
  messageID: MessageID.make("msg_map_relations"),
  agent: "analyst",
  abort: new AbortController().signal,
  messages: [],
  metadata: () => Effect.void,
  ask: () => Effect.void,
  extra: { forceReadOnly: true },
}

describe("dbt_map_relations tool", () => {
  let dirs: string[] = []
  afterEach(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true })
    dirs = []
  })
  function manifestPath(manifest: unknown = MANIFEST): string {
    const dir = mkdtempSync(join(tmpdir(), "map-relations-"))
    dirs.push(dir)
    const p = join(dir, "manifest.json")
    writeFileSync(p, JSON.stringify(manifest))
    return p
  }
  /** Runs `fn` with a temp dir as the working directory and HOME and no DBT_TARGET_PATH, all restored after; a dbt project with a manifest is written there when `manifest` is given. */
  async function inTempProject<T>(manifest: unknown | null, fn: (dir: string) => Promise<T>): Promise<T> {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "map-relations-project-")))
    dirs.push(dir)
    if (manifest) {
      writeFileSync(join(dir, "dbt_project.yml"), "name: jaffle\n")
      mkdirSync(join(dir, "target"))
      writeFileSync(join(dir, "target", "manifest.json"), JSON.stringify(manifest))
    }
    const cwd = process.cwd()
    const home = process.env.HOME
    const target = process.env.DBT_TARGET_PATH
    delete process.env.DBT_TARGET_PATH
    process.env.HOME = dir
    process.chdir(dir)
    try {
      return await fn(dir)
    } finally {
      process.chdir(cwd)
      if (home === undefined) delete process.env.HOME
      else process.env.HOME = home
      if (target === undefined) delete process.env.DBT_TARGET_PATH
      else process.env.DBT_TARGET_PATH = target
    }
  }

  async function run(args: Record<string, unknown>) {
    const tool = await initTool(DbtMapRelationsTool)
    return tool.execute(args, ctx)
  }

  test("BigQuery SQL with a dataset-qualified function call maps its tables", async () => {
    const sql =
      "select persistent_functions_temp.date_diff_function( LEAST(CURRENT_DATE(), a.d), b.d) from ds.t1 a join ds.t2 b on a.id=b.id"
    const result = await run({ sql, dialect: "bigquery", manifest_path: manifestPath() })
    expect(result.metadata.success).toBe(true)
    expect((result.metadata.mappings as { raw: string }[]).map((r) => r.raw)).toEqual(["ds.t1", "ds.t2"])
  })

  test("BigQuery pipe syntax the parser rejects falls back to the scanned tables, marked partial", async () => {
    const sql = "select * from ( FROM calendar_days |> LEFT JOIN events USING (day) )"
    const result = await run({ sql, dialect: "bigquery", manifest_path: manifestPath() })
    expect(result.metadata.success).toBe(true)
    expect(result.metadata.partial).toBe(true)
    expect((result.metadata.mappings as { raw: string }[]).map((r) => r.raw)).toEqual(["calendar_days", "events"])
    expect(result.output).toContain("could not be fully parsed")
  })

  test("tables the fallback scan finds are still matched to the manifest", async () => {
    const sql = "select * from ( FROM payments |> WHERE amount > 0 )"
    const result = await run({ sql, dialect: "bigquery", manifest_path: manifestPath() })
    expect(result.metadata.partial).toBe(true)
    const [row] = result.metadata.mappings as { raw: string; match: string; candidates: unknown[] }[]
    expect(row.raw).toBe("payments")
    expect(row.match).not.toBe("none")
    expect(row.candidates.length).toBeGreaterThan(0)
  })

  test("SQL the parser rejects whose only reference is a CTE still fails", async () => {
    const sql = "with c as (select 1 as day) select * from ( FROM c |> SELECT day )"
    const result = await run({ sql, dialect: "bigquery", manifest_path: manifestPath() })
    expect(result.metadata.success).toBe(false)
    expect(result.metadata.error).toContain("Could not read the tables of the SQL")
  })

  test("an engine error that is not a parse failure is reported, not scanned around", async () => {
    const call = spyOn(Dispatcher, "call").mockResolvedValue({ success: false, data: {}, error: "JSON Parse error: Unexpected token" } as any)
    try {
      const result = await run({ sql: "select * from payments", manifest_path: manifestPath() })
      expect(result.metadata.success).toBe(false)
      expect(result.metadata.error).toContain("JSON Parse error")
    } finally {
      call.mockRestore()
    }
  })

  test("a missing manifest carries its reason", async () => {
    const result = await run({ sql: "select 1", manifest_path: manifestPath() + ".absent" })
    expect(result.metadata.reason).toBe("no_manifest")
  })

  test("fully parsed SQL is not marked partial", async () => {
    const result = await run({ sql: "select * from payments", manifest_path: manifestPath() })
    expect(result.metadata.partial).toBeUndefined()
    expect(result.output).not.toContain("could not be fully parsed")
  })

  test("maps every table, takes the dialect from the manifest, returns rows in metadata", async () => {
    const result = await run({
      sql: 'select * from raw.jaffle.customers c join "ANALYTICS"."STAGING"."STG_ORDERS" o on 1=1 join legacy.thing t on 1=1 join payments p on 1=1',
      manifest_path: manifestPath(),
    })
    expect(result.metadata.success).toBe(true)
    expect(result.metadata.dialect).toBe("snowflake")
    const rows = result.metadata.mappings as { raw: string; replaceWith: string; match: string }[]
    expect(rows.map((r) => [r.raw, r.match])).toEqual([
      ["raw.jaffle.customers", "case_insensitive"],
      ['"ANALYTICS"."STAGING"."STG_ORDERS"', "exact"],
      ["legacy.thing", "none"],
      ["payments", "partial"],
    ])
    expect(result.output.split("\n")[0]).toBe("none: legacy.thing -> no model or source")
    expect(result.title).toContain("1 unmatched")
  })

  test("a missing manifest is an error that names the path", async () => {
    const result = await run({ sql: "select * from t", manifest_path: "/nonexistent/manifest.json" })
    expect(result.metadata.success).toBe(false)
    expect(result.output).toContain("/nonexistent/manifest.json")
  })

  test("without manifest_path the dbt project around the working directory supplies target/manifest.json", async () => {
    await inTempProject(MANIFEST, async (dir) => {
      const result = await run({ sql: "select * from legacy.thing" })
      expect(result.metadata.success).toBe(true)
      expect(result.metadata.manifest_path).toBe(join(dir, "target", "manifest.json"))
    })
  })

  test("project_dir names the project, and its manifest is found as dbt finds it: DBT_TARGET_PATH first, then a templated target-path at its env_var default", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "map-relations-pd-")))
    dirs.push(dir)
    writeFileSync(join(dir, "dbt_project.yml"), "name: jaffle\ntarget-path: \"{{ env_var('MAP_REL_TARGET', 'built') }}\"\n")
    for (const folder of ["built", "ci_out"]) {
      mkdirSync(join(dir, folder))
      writeFileSync(join(dir, folder, "manifest.json"), JSON.stringify(MANIFEST))
    }
    const saved = { target: process.env.DBT_TARGET_PATH, own: process.env.MAP_REL_TARGET }
    try {
      delete process.env.DBT_TARGET_PATH
      delete process.env.MAP_REL_TARGET
      expect((await run({ sql: "select * from legacy.thing", project_dir: dir })).metadata.manifest_path).toBe(join(dir, "built", "manifest.json"))
      process.env.MAP_REL_TARGET = "ci_out"
      expect((await run({ sql: "select * from legacy.thing", project_dir: dir })).metadata.manifest_path).toBe(join(dir, "ci_out", "manifest.json"))
      process.env.DBT_TARGET_PATH = "built"
      expect((await run({ sql: "select * from legacy.thing", project_dir: dir })).metadata.manifest_path).toBe(join(dir, "built", "manifest.json"))
    } finally {
      for (const [key, value] of [["DBT_TARGET_PATH", saved.target], ["MAP_REL_TARGET", saved.own]] as const) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })

  test("an empty or blank project_dir is absent: the project around the working directory is found", async () => {
    await inTempProject(MANIFEST, async (dir) => {
      for (const blank of ["", "  "]) {
        const result = await run({ sql: "select * from legacy.thing", project_dir: blank })
        expect(result.metadata.success).toBe(true)
        expect(result.metadata.manifest_path).toBe(join(dir, "target", "manifest.json"))
      }
    })
  })

  test("outside a dbt project, without manifest_path, the error says so", async () => {
    await inTempProject(null, async () => {
      const result = await run({ sql: "select * from t" })
      expect(result.metadata.success).toBe(false)
      expect(result.metadata.reason).toBe("no_dbt_project")
      expect(result.output).toBe("No dbt project found here. Run from a dbt project or pass manifest_path.")
    })
  })

  test("a manifest that is still being written returns manifest_busy", async () => {
    const path = manifestPath()
    let text = '{"nodes": {"a": "unterminated'
    writeFileSync(path, text)
    const writer = setInterval(() => writeFileSync(path, (text += "x")), 40)
    try {
      const result = await run({ sql: "select * from payments", manifest_path: path })
      expect(result.metadata.success).toBe(false)
      expect(result.metadata.reason).toBe("manifest_busy")
    } finally {
      clearInterval(writer)
    }
  })

  test("a damaged manifest that never changes fails with no reason", async () => {
    const path = manifestPath()
    writeFileSync(path, '{"nodes": {"a": "unterminated')
    const result = await run({ sql: "select * from payments", manifest_path: path })
    expect(result.metadata.success).toBe(false)
    expect(result.metadata.reason).toBeUndefined()
  })

  test("a call cancelled while it waits for the manifest rejects with an abort", async () => {
    const path = manifestPath()
    writeFileSync(path, '{"nodes": {"a": "unterminated')
    const call = new AbortController()
    const timer = setTimeout(() => call.abort(), 30)
    const tool = await initTool(DbtMapRelationsTool)
    try {
      await expect(tool.execute({ sql: "select * from payments", manifest_path: path }, { ...ctx, abort: call.signal })).rejects.toThrow(/abort/i)
    } finally {
      clearTimeout(timer)
    }
  })

  test("with the real parser, a table a CTE shares its name with and a dot spaced out are both mapped", async () => {
    const result = await run({
      sql: "with customers as (select * from raw.jaffle.customers) select * from customers c join analytics . staging . stg_orders o on 1=1",
      manifest_path: manifestPath(),
    })
    const rows = result.metadata.mappings as { raw: string; match: string }[]
    expect(rows.map((r) => [r.raw, r.match])).toEqual([
      ["raw.jaffle.customers", "case_insensitive"],
      ["analytics . staging . stg_orders", "case_insensitive"],
    ])
  })

  test("SQL that does not parse is an error", async () => {
    const result = await run({ sql: "select * from {{ ref('x') }}", manifest_path: manifestPath() })
    expect(result.metadata.success).toBe(false)
    expect(result.output).toContain("Could not read the tables")
  })

  test("SQL without tables returns no rows", async () => {
    const result = await run({ sql: "select 1", manifest_path: manifestPath() })
    expect(result.metadata.success).toBe(true)
    expect(result.metadata.mappings).toEqual([])
    expect(result.output).toBe("No tables found in the SQL.")
  })
})

describe("review regressions", () => {
  test("a name with a quote or backslash is escaped in the generated call", () => {
    const rel = manifestRelations({
      nodes: { "model.p.o'x": { resource_type: "model", name: "o'x", schema: "s", database: "d", package_name: "p" } },
      sources: { "source.p.a.b": { source_name: "a\\b", name: "b'c", schema: "s", database: "d" } },
    })
    expect(rel.find((r) => r.kind === "model")?.call).toBe("{{ ref('o\\'x') }}")
    expect(rel.find((r) => r.kind === "source")?.call).toBe("{{ source('a\\\\b', 'b\\'c') }}")
  })

  test("a dot inside backticks is split for BigQuery manifests only", () => {
    const node = { resource_type: "model", name: "orders", relation_name: "`main`.`raw`.`orders.v1`", schema: "raw" }
    const dbx = manifestRelations({ metadata: { adapter_type: "databricks" }, nodes: { "model.p.orders": node } })
    expect(dbx[0].parts).toEqual(["main", "raw", "orders.v1"])
    const bq = manifestRelations({ metadata: { adapter_type: "bigquery" }, nodes: { "model.p.orders": node } })
    expect(bq[0].parts).toEqual(["main", "raw", "orders", "v1"])
  })

  test("an explicit dialect decides the backtick split, and a null manifest does not throw", () => {
    const node = { resource_type: "model", name: "orders", relation_name: "`p.ds.orders`", schema: "ds" }
    const rel = manifestRelations({ nodes: { "model.p.orders": node } }, "bigquery")
    expect(rel[0].parts).toEqual(["p", "ds", "orders"])
    expect(manifestRelations(null)).toEqual([])
  })

  test("the table list goes on after LATERAL", () => {
    const { refs } = scanTableReferences(
      "select * from db.one.orders a, lateral flatten(input => a.items) f, db.two.orders b",
      "snowflake",
    )
    expect(refs.map((r) => r.raw)).toEqual(["db.one.orders", "db.two.orders"])
  })

  test("quoted names that differ only in inner whitespace are different tables", () => {
    const rows = mapRelations(["A  B", "A B"], 'select * from "A  B", "A B"', [], "snowflake")
    expect(rows.map((r) => r.raw)).toEqual(['"A  B"', '"A B"'])
  })
  test("a CTE that names itself is the recursion in Snowflake and T-SQL without the RECURSIVE keyword", () => {
    const sql = "with c as (select 0 n union all select n + 1 from c where n < 5) select * from c"
    for (const dialect of ["snowflake", "tsql"]) {
      expect(mapRelations(["c"], sql, [], dialect)).toEqual([])
    }
    expect(mapRelations(["c"], sql, [], "postgres").map((r) => r.raw)).toEqual(["c"])
  })

  test("a model of the project outranks a same-named model of an installed package", () => {
    const node = (pkg: string) => ({
      resource_type: "model",
      name: "date_spine",
      package_name: pkg,
      relation_name: `"db"."s"."date_spine"`,
      schema: "s",
    })
    const manifest = {
      metadata: { project_name: "shop" },
      nodes: { "model.dbt_utils.date_spine": node("dbt_utils"), "model.shop.date_spine": node("shop") },
    }
    const rows = mapRelations(["date_spine"], "select * from date_spine", manifestRelations(manifest, "snowflake"), "snowflake")
    expect(rows[0].replaceWith).toBe("{{ ref('date_spine') }}")
    expect(rows[0].candidates.length).toBe(2)
    expect(Object.keys(rows[0].candidates[0])).not.toContain("root")
  })

  test("# and // line comments are skipped where the dialect has them", () => {
    const bq = scanTableReferences("select * from a.orders # don't remove\njoin a.payments", "bigquery")
    expect(bq.refs.map((r) => r.raw)).toEqual(["a.orders", "a.payments"])
    const sf = scanTableReferences("select * from a.orders // it's here\njoin a.payments", "snowflake")
    expect(sf.refs.map((r) => r.raw)).toEqual(["a.orders", "a.payments"])
  })

  test("a backticked path and a bare name of the same table add no row the SQL cannot show", () => {
    const rows = mapRelations(["orders", "proj.ds.orders"], "select * from orders o join `proj.ds.orders`", [], "bigquery")
    expect(rows.map((r) => r.raw)).toEqual(["orders", "`proj.ds.orders`"])
  })
})

describe("table lists after a join condition, a sample clause or ONLY", () => {
  const raws = (sql: string, dialect = "snowflake") => scanTableReferences(sql, dialect).refs.map((r) => r.raw)

  test("a comma after a join's ON condition goes on with the list", () => {
    expect(raws("select * from db.z.items i join db.a.orders a on i.id = a.id, db.z.orders z")).toEqual([
      "db.z.items",
      "db.a.orders",
      "db.z.orders",
    ])
    expect(raws("select * from a join b on f(a.x, b.y) = 1, c where c.k = 1")).toEqual(["a", "b", "c"])
    expect(raws("select * from a join b using (id), c")).toEqual(["a", "b", "c"])
  })

  test("a join condition ends at the next join or clause, not at a comma inside the select list", () => {
    expect(raws("select * from a join b on a.id = b.id join c on c.id = b.id where a.x in (1, 2)")).toEqual(["a", "b", "c"])
  })

  test("the first table of a parenthesized join is read; a subquery is not a table", () => {
    expect(raws("select * from (raw.jaffle.a x join raw.jaffle.b y on x.id = y.id)")).toEqual(["raw.jaffle.a", "raw.jaffle.b"])
    expect(raws("select * from (select * from raw.s.t) q, raw.s.u")).toEqual(["raw.s.t", "raw.s.u"])
  })

  test("a table after a parenthesized join is still read, however deep the group", () => {
    expect(raws("select * from (a join b on a.id = b.id), c")).toEqual(["a", "b", "c"])
    expect(raws("select * from (a join b on a.id = b.id) j, c")).toEqual(["a", "b", "c"])
    expect(raws("select * from ((a join b on a.id = b.id) join c on c.id = a.id), d")).toEqual(["a", "b", "c", "d"])
  })

  test("a group that starts with a subquery or ONLY, and a CASE in a join condition, do not cut the list", () => {
    expect(raws("select * from ((select * from x) q join b on 1=1), c")).toEqual(["x", "b", "c"])
    expect(raws("select * from (only a join b on 1=1), c", "postgres")).toEqual(["a", "b", "c"])
    expect(raws("select * from a join b on case when a.x = 1 then 1 else 0 end = 1, c")).toEqual(["a", "b", "c"])
  })

  test("a join condition does not run on into MERGE, ON CONFLICT or later statements", () => {
    expect(raws("merge into t using s on t.id = s.id when matched then update set a = s.a, b = s.b", "snowflake")).toEqual(["t", "s"])
    expect(raws("insert into t select * from s on conflict (id) do update set a = excluded.a, b = excluded.b", "postgres")).toEqual(["t", "s"])
    expect(raws("select * from a join b on a.id = b.id; select x, y from c")).toEqual(["a", "b", "c"])
  })

  test("ONLY is skipped for PostgreSQL only", () => {
    expect(raws("select * from only join b on 1=1", "snowflake")).toEqual(["only", "b"])
  })

  test("a sample clause does not end the list", () => {
    expect(raws("select * from db.z.items tablesample (10), db.z.orders")).toEqual(["db.z.items", "db.z.orders"])
    expect(raws("select * from db.z.items i tablesample bernoulli (10) repeatable (3), db.z.orders", "postgres")).toEqual([
      "db.z.items",
      "db.z.orders",
    ])
  })

  test("PostgreSQL's ONLY is not a table name", () => {
    expect(raws("select * from only db.z.orders", "postgres")).toEqual(["db.z.orders"])
    expect(raws("select * from only orders o, only db.z.items", "postgres")).toEqual(["orders", "db.z.items"])
  })

  test("a parenthesized join after a comma, a USING group and a bare SAMPLE clause keep every table", () => {
    expect(raws("select * from s.items i, (one.orders a join two.orders b on a.id = b.id)")).toEqual(["s.items", "one.orders", "two.orders"])
    expect(raws("merge into t using (one.s a join two.s b on a.id = b.id) on 1=1")).toEqual(["t", "one.s", "two.s"])
    expect(raws("select * from db.z.items sample (10), db.z.orders")).toEqual(["db.z.items", "db.z.orders"])
    expect(raws("select * from db.z.items sample join db.z.orders on 1=1")).toEqual(["db.z.items", "db.z.orders"])
  })

  test("ClickHouse comments, and the mssql and redshift spellings, follow their dialect", () => {
    expect(raws("select * from a.orders # it's fine\n join a.payments", "clickhouse")).toEqual(["a.orders", "a.payments"])
    expect(raws("select * from a.orders // from legacy.x\n join a.payments", "clickhouse")).toEqual(["a.orders", "a.payments"])
    expect(mapRelations(["c"], "with c as (select 0 union all select n + 1 from c) select * from c", [], "mssql")).toEqual([])
    expect(raws("select * from [db].[s].[t]", "mssql")).toEqual(["[db].[s].[t]"])
    expect(mapRelations(["orders"], 'with "Orders" as (select 1) select * from orders', [], "redshift").map((r) => r.raw)).toEqual(["orders"])
  })

  test("a CTE hides a table only inside its own statement", () => {
    const rows = mapRelations(["orders"], "with orders as (select 1) select * from orders; select * from orders", [], "postgres")
    expect(rows.map((r) => r.raw)).toEqual(["orders"])
    expect(mapRelations(["orders"], "with orders as (select 1) select * from orders", [], "postgres")).toEqual([])
  })

  test("a CTE hides a table only after its own definition", () => {
    expect(mapRelations(["orders"], "with a as (select * from orders), orders as (select 1) select * from a", [], "postgres").map((r) => r.raw)).toEqual(["orders"])
    expect(mapRelations(["orders"], "with recursive orders as (select 1 union all select * from orders) select * from orders", [], "postgres")).toEqual([])
    expect(
      mapRelations(["orders"], "with recursive orders as (select 1 union all select * from orders) select 1; with orders as (select * from orders) select * from orders", [], "postgres").map((r) => r.raw),
    ).toEqual(["orders"])
  })

  test("an escape string, a parenthesized ONLY, an omitted schema and non-ASCII names are read as written", () => {
    expect(raws("select E'it\\'s from wrong.orders' as s from real.orders", "postgres")).toEqual(["real.orders"])
    expect(raws("select * from only (raw.orders) a join other.orders b on true", "postgres")).toEqual(["raw.orders", "other.orders"])
    expect(raws("select * from db..orders a join other.orders b on 1=1", "mssql")).toEqual(["db..orders", "other.orders"])
    expect(raws("select * from public.café", "postgres")).toEqual(["public.café"])
  })

  test("a recursive WITH sees every CTE of its list; MySQL index hints and STRAIGHT_JOIN keep their qualifiers", () => {
    expect(mapRelations(["orders"], "with recursive a as (select * from orders), orders as (select 1) select * from a", [], "postgres")).toEqual([])
    expect(raws("select * from raw.items use index (idx_id), archive.orders", "mysql")).toEqual(["raw.items", "archive.orders"])
    expect(raws("select * from raw.items a force index for join (i) straight_join correct.orders b on a.id = b.id", "mysql")).toEqual(["raw.items", "correct.orders"])
  })

  test("an unquoted name is matched as the dialect folds it", () => {
    const rel = (name: string, id: string) => ({ parts: ["DB", "S", name], call: `{{ ref('${id}') }}`, kind: "model" as const, name: id, uniqueId: id, relationName: `"DB"."S"."${name}"`, root: true })
    const rows = mapRelations(["orders"], "select * from DB.S.orders", [rel("orders", "a_lower"), rel("ORDERS", "b_upper")], "snowflake")
    expect(rows[0].replaceWith).toBe("{{ ref('b_upper') }}")
    const mixed = mapRelations(["orders"], 'select * from "DB"."S".orders', [rel("orders", "a_lower"), rel("ORDERS", "b_upper")], "snowflake")
    expect(mixed[0].replaceWith).toBe("{{ ref('b_upper') }}")
  })

  test("the target of INSERT OVERWRITE TABLE and CREATE TABLE keeps its qualifiers", () => {
    expect(raws("insert overwrite table main.live.orders select * from main.raw.input", "databricks")).toEqual(["main.live.orders", "main.raw.input"])
    expect(raws("insert overwrite main.live.orders select * from main.raw.input", "databricks")).toEqual(["main.live.orders", "main.raw.input"])
    expect(raws("create or replace table main.live.orders as select * from main.raw.input", "snowflake")).toEqual(["main.live.orders", "main.raw.input"])
    expect(raws("create table if not exists main.live.orders as select * from main.raw.input", "postgres")).toEqual(["main.live.orders", "main.raw.input"])
  })

  test("INSERT OVERWRITE skips DIRECTORY, LOCAL DIRECTORY and INTO, and only follows INSERT", () => {
    expect(raws("insert overwrite directory '/tmp/x' using parquet select * from main.raw.input", "databricks")).toEqual(["main.raw.input"])
    expect(raws("insert overwrite local directory '/tmp/x' select * from main.raw.input", "databricks")).toEqual(["main.raw.input"])
    expect(raws("insert overwrite into main.live.orders select * from main.raw.input", "snowflake")).toEqual(["main.live.orders", "main.raw.input"])
    expect(raws("select * from main.raw.input order by overwrite desc", "databricks")).toEqual(["main.raw.input"])
  })

  test("SELECT STRAIGHT_JOIN is an option and a bare STRAIGHT_JOIN joins a table", () => {
    expect(raws("select straight_join orders, count(*) from db.orders", "mysql")).toEqual(["db.orders"])
    expect(raws("select distinct straight_join orders from db.orders", "mysql")).toEqual(["db.orders"])
    expect(raws("select * from db.one.orders o straight_join db.two.payments p on o.id = p.id", "mysql")).toEqual(["db.one.orders", "db.two.payments"])
  })

  test("BigQuery hyphenated project ids survive in a CREATE TABLE target", () => {
    expect(raws("create table my-proj.ds.orders as select * from my-proj.ds.input", "bigquery")).toEqual(["my-proj.ds.orders", "my-proj.ds.input"])
    expect(raws("create table if not exists my-proj.ds.orders as select 1", "bigquery")).toEqual(["my-proj.ds.orders"])
  })

  test("a name with a combining mark stays one name", () => {
    expect(raws("select * from raw.cafe\u0301", "snowflake")).toEqual(["raw.cafe\u0301"])
  })

  test("E strings with an escaped quote hide nothing in DuckDB; block comments nest as sql-tokenize says", () => {
    expect(raws("select E'it\\'s' as p from db.right.orders", "duckdb")).toEqual(["db.right.orders"])
    expect(raws("select * from db.a.orders /* outer /* nested */ from db.wrong.orders */", "spark")).toEqual(["db.a.orders"])
    expect(raws("select * from db.a.orders /* outer /* nested */ from db.wrong.orders */", "clickhouse")).toEqual(["db.a.orders"])
  })

  test("Trino folds an unquoted name to lower case, so a quoted CTE of another case hides nothing", () => {
    expect(mapRelations(["orders"], 'with "Orders" as (select 1) select * from orders', [], "trino").map((r) => r.raw)).toEqual(["orders"])
  })

  test("T-SQL db..table matches the relation of any schema as a partial match", () => {
    const rel = { parts: ["db", "dbo", "orders"], call: "{{ ref('orders') }}", kind: "model" as const, name: "orders", uniqueId: "model.p.orders", relationName: "db.dbo.orders", root: true }
    const rows = mapRelations(["orders"], "select * from db..orders", [rel], "mssql")
    expect(rows.map((r) => [r.raw, r.match])).toEqual([["db..orders", "partial"]])
    expect(matchParts(["db", "", "orders"], ["other", "dbo", "orders"])).toBeNull()
  })

  test("an unquoted manifest relation outranks a quoted one of another case when the match is otherwise the same", () => {
    const rel = (relationName: string, parts: string[], id: string) => ({ parts, call: `{{ ref('${id}') }}`, kind: "model" as const, name: id, uniqueId: id, relationName, root: true })
    // Both are a case-insensitive match for `db.s.orders`; Snowflake reads that as ORDERS, which only the unquoted relation is.
    const rows = mapRelations(
      ["orders"],
      "select * from db.s.orders",
      [rel('"DB"."S"."orders"', ["DB", "S", "orders"], "a_quoted_lower"), rel("DB.S.orders", ["DB", "S", "orders"], "b_unquoted")],
      "snowflake",
    )
    expect(rows[0].replaceWith).toBe("{{ ref('b_unquoted') }}")
  })

  test("T-SQL table hints and PIVOT do not end the list", () => {
    expect(raws("select * from db.a.orders with (nolock), db.z.orders", "mssql")).toEqual(["db.a.orders", "db.z.orders"])
    expect(raws("select * from db.a.orders pivot (sum(x) for y in ([a])) p, db.z.orders", "mssql")).toEqual(["db.a.orders", "db.z.orders"])
  })

  test("block comments nest where the dialect says so", () => {
    expect(raws("select * from db.a.orders /* outer /* nested */ from db.wrong.orders */", "postgres")).toEqual(["db.a.orders"])
    expect(raws("select /* a /* b */ from fake.orders */ * from real.orders", "mssql")).toEqual(["real.orders"])
    expect(raws("select * from a.orders /* x /* y */ join a.payments", "mysql")).toEqual(["a.orders", "a.payments"])
  })

  test("each of them reaches the mapped rows with the schema as written", () => {
    const relations = manifestRelations(MANIFEST)
    const rows = mapRelations(
      ["items", "orders"],
      "select * from db.z.items i join db.a.orders a on i.id = a.id, db.z.orders z",
      relations,
      "snowflake",
    )
    expect(rows.map((r) => r.raw)).toEqual(["db.z.items", "db.a.orders", "db.z.orders"])
  })
})

describe("a quoted CTE name and a table that differs only in case", () => {
  const rows = (sql: string, dialect: string) => mapRelations(["orders"], sql, [], dialect).map((r) => r.raw)

  test("Snowflake: a quoted lower-case CTE is not the unquoted table", () => {
    expect(rows('with "orders" as (select 1) select * from ORDERS', "snowflake")).toEqual(["ORDERS"])
    expect(rows('with "orders" as (select 1) select * from "orders"', "snowflake")).toEqual([])
    expect(rows("with orders as (select 1) select * from ORDERS", "snowflake")).toEqual([])
  })

  test("PostgreSQL: a quoted upper-case CTE is not the unquoted table", () => {
    expect(rows('with "ORDERS" as (select 1) select * from orders', "postgres")).toEqual(["orders"])
    expect(rows("with orders as (select 1) select * from ORDERS", "postgres")).toEqual([])
  })

  test("with the real parser: a quoted CTE name beside a physical table of another case", async () => {
    // altimate-core reports the table list the mapper starts from; the physical table must survive both steps.
    const sql = 'with "orders" as (select * from raw."orders") select * from ORDERS o join "orders" x on 1=1'
    const tables = await tablesOf(sql, "snowflake")
    expect(mapRelations(tables, sql, [], "snowflake").map((r) => r.raw)).toEqual(expect.arrayContaining(["ORDERS"]))
  })

  test("elsewhere quoting does not change the case a name is compared in", () => {
    expect(rows("with `Orders` as (select 1) select * from orders", "databricks")).toEqual([])
    expect(rows("with [Orders] as (select 1) select * from orders", "tsql")).toEqual([])
  })
})
