// dbt_cte_profile: the CTE list, and one timed count query per CTE. The dbt adapter is replaced through
// `dbtAdapterInternals`, so no warehouse, Python or dbt is needed.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import type { Tool } from "@/tool/tool"
import { SessionID, MessageID } from "@/session/schema"
import { dbtAdapterInternals, resetDbtAdapter } from "@/altimate/native/connections/register"
import { DbtCteProfileTool, dbtCteProfileInternals, dbtQueryMs } from "@/altimate/tools/dbt-cte-profile"
import { initTool } from "./tool-fixture"

const ctx: Tool.Context = {
  sessionID: SessionID.make("ses_dbt_cte_profile"),
  messageID: MessageID.make("msg_dbt_cte_profile"),
  agent: "analyst",
  abort: new AbortController().signal,
  messages: [],
  metadata: () => Effect.void,
  ask: () => Effect.void,
}

const CUSTOMERS = `{{ config(materialized='table') }}

-- orders first
with orders as (
    select * from {{ ref('stg_orders') }}
),

"Big Spenders" (customer_id, total) as (
    select customer_id, sum(amount) from orders group by 1
),

final as (
    select * from "Big Spenders"
)

select * from final
`

let project: string
let queries: { sql: string; name: string; limit: number }[]
/** The trivial queries the tool times dbt's start-up with, kept apart from the count queries. */
let baselines: { sql: string; name: string; limit: number }[]
let respond: (sql: string) => Promise<unknown>
/** The adapter's dbt target folder, where a real dbt writes run_results.json; undefined: the adapter has none. */
let adapterTarget: string | undefined

function useAdapter() {
  dbtAdapterInternals.readConfig = async () => ({
    projectRoot: project,
    pythonPath: "python3",
    dbtIntegration: "corecommand",
    queryLimit: 500,
  })
  dbtAdapterInternals.create = async () => ({
    isInitialized: () => true,
    dispose: async () => {},
    getTargetPath: () => adapterTarget,
    immediatelyExecuteSQLWithLimit: async (sql: string, name: string, limit: number) => {
      ;(sql === dbtCteProfileInternals.baselineQuery ? baselines : queries).push({ sql, name, limit })
      return respond(sql)
    },
  })
}

beforeAll(async () => {
  project = await mkdtemp(path.join(os.tmpdir(), "dbt-cte-profile-"))
  await writeFile(path.join(project, "dbt_project.yml"), "name: jaffle_shop\n")
  await mkdir(path.join(project, "models", "marts"), { recursive: true })
  await mkdir(path.join(project, "models", "staging"), { recursive: true })
  await mkdir(path.join(project, "dbt_packages", "pkg", "models"), { recursive: true })
  await writeFile(path.join(project, "models", "marts", "customers.sql"), CUSTOMERS)
  await writeFile(path.join(project, "models", "staging", "plain.sql"), "select 1 as id\n")
  await writeFile(path.join(project, "models", "marts", "dup.sql"), "with a as (select 1) select * from a")
  await writeFile(path.join(project, "models", "staging", "dup.sql"), "with b as (select 1) select * from b")
  await writeFile(
    path.join(project, "models", "marts", "twins.sql"),
    'with "Foo" as (select 1 as a), foo as (select 2 as a), keep as (select 3 as a)\nselect * from keep\n',
  )
  await writeFile(path.join(project, "models", "marts", "bracketed.sql"), "with [we]]ird] as (select 1 as a) select * from [we]]ird]\n")
  await writeFile(
    path.join(project, "models", "marts", "wrapped.sql"),
    "{% if is_incremental() %}\nwith a as (select 1 as x) select * from a\n{% else %}\nwith b as (select 2 as x) select * from b\n{% endif %}\n",
  )
  await writeFile(
    path.join(project, "models", "marts", "second.sql"),
    "with a as (select 1 as x) select * from a;\nwith b as (select 2 as x) select * from b\n",
  )
  await mkdir(path.join(project, "target"), { recursive: true })
  await writeFile(
    path.join(project, "target", "manifest.json"),
    JSON.stringify({
      nodes: {
        "model.jaffle_shop.customers": { resource_type: "model", name: "customers", original_file_path: "models/marts/customers.sql" },
        "model.jaffle_shop.gone": { resource_type: "model", name: "gone", original_file_path: "models/marts/gone.sql" },
        "model.jaffle_shop.dup.v1": { resource_type: "model", name: "sales", unique_id: "model.jaffle_shop.sales.v1", original_file_path: "models/marts/dup.sql" },
        "model.jaffle_shop.sales.v2": { resource_type: "model", name: "sales", unique_id: "model.jaffle_shop.sales.v2", original_file_path: "models/staging/dup.sql" },
        "model.pkg.customers": { resource_type: "model", name: "customers", package_name: "pkg", original_file_path: "models/marts/customers.sql" },
      },
    }),
  )
  await writeFile(path.join(project, "dbt_packages", "pkg", "models", "ignored.sql"), "with z as (select 1) select * from z")
})

afterAll(async () => {
  await rm(project, { recursive: true, force: true })
})

beforeEach(() => {
  adapterTarget = undefined
  queries = []
  baselines = []
  respond = async () => ({ columnNames: ["_PROFILE_COUNT"], data: [{ _PROFILE_COUNT: 42 }] })
  resetDbtAdapter()
  useAdapter()
})

afterEach(() => {
  resetDbtAdapter()
  delete dbtAdapterInternals.readConfig
  delete dbtAdapterInternals.create
})

describe("dbt_cte_profile list", () => {
  test("lists the CTEs in source order with their lines, without the adapter, on a read-only call", async () => {
    const tool = await initTool(DbtCteProfileTool)
    const result = await tool.execute({ model: "customers" }, { ...ctx, extra: { forceReadOnly: true } })
    expect(result.metadata.success).toBe(true)
    expect(result.metadata.file).toBe(path.join("models", "marts", "customers.sql"))
    expect(result.metadata.ctes).toEqual([
      { name: "orders", line: 4, index: 0, clause: expect.any(Number), position: 0, reads: [] },
      { name: '"Big Spenders"', line: 8, index: 1, clause: expect.any(Number), position: 1, reads: [0] },
      { name: "final", line: 12, index: 2, clause: expect.any(Number), position: 2, reads: [1] },
    ])
    expect(result.output).toContain("3 CTEs")
    // The numbers shown are the ones `position` takes: it counts from 0.
    expect(result.output).toContain("position 0: orders (line 4)")
    expect(result.output).toContain('position 2: final (line 12; reads "Big Spenders")')
    expect(queries).toEqual([])
  })

  test("a CTE whose name a Jinja expression builds ends the list, and the list says so", async () => {
    await writeFile(
      path.join(project, "models", "marts", "looped.sql"),
      "with base as (select 1 as a),\n{% for t in ['x'] %}\n{{ t }}_c as (select 1 as a),\n{% endfor %}\nfinal as (select 1 as a) select * from final\n",
    )
    const tool = await initTool(DbtCteProfileTool)
    const result = await tool.execute({ model: "looped" }, ctx)
    expect(result.metadata.ctes.map((c: { name: string }) => c.name)).toEqual(["base"])
    expect(result.metadata.incomplete).toBe(true)
    expect(result.output).toContain("The list is incomplete: the CTEs from line 1 on could not be read")
    const absent = await tool.execute({ model: "looped", cte: "final" }, ctx)
    expect(absent.metadata.success).toBe(false)
    expect(absent.output).toContain("The list is incomplete")
    await writeFile(
      path.join(project, "models", "marts", "firstloop.sql"),
      "{% if true %}\nwith a as (select 1 as x), {{ y }}_c as (select 1 as x) select * from a\n{% else %}\nwith b as (select 2 as x) select * from b\n{% endif %}\n",
    )
    const multi = await tool.execute({ model: "firstloop" }, ctx)
    expect(multi.output).toContain("the CTEs from line 2 on could not be read")
    await writeFile(path.join(project, "models", "marts", "loopfirst.sql"), "with {{ x }}_c as (select 1 as a), final as (select 1 as a) select * from final\n")
    const first = await tool.execute({ model: "loopfirst" }, ctx)
    expect(first.metadata.incomplete).toBe(true)
    expect(first.metadata.ctes).toEqual([])
    expect(first.output).toContain("No CTEs in")
    expect(first.output).toContain("the CTEs from line 1 on could not be read")
    for (const [model, sql] of [
      ["prefixed", "with recursive stg_{{ var('s') }} as (select 1 as a) select * from stg_x\n"],
      ["hierarchy", "select * from emp start with {{ root_filter() }} connect by prior id = parent_id\n"],
    ]) {
      await writeFile(path.join(project, "models", "marts", `${model}.sql`), sql)
    }
    expect((await tool.execute({ model: "prefixed" }, ctx)).metadata.incomplete).toBe(true)
    const hierarchy = await tool.execute({ model: "hierarchy" }, ctx)
    expect(hierarchy.metadata.incomplete).toBeUndefined()
    expect(hierarchy.output).toBe("No CTEs in " + path.join("models", "marts", "hierarchy.sql") + ".")
    const byPosition = await tool.execute({ model: "looped", position: 5 }, ctx)
    expect(byPosition.output).toContain("The list is incomplete")
    const whole = await tool.execute({ model: "customers" }, ctx)
    expect(whole.metadata.incomplete).toBeUndefined()
  })

  test("the query runs against the model's own name", async () => {
    const tool = await initTool(DbtCteProfileTool)
    await tool.execute({ model: "customers", cte: "orders" }, ctx)
    expect(queries[0].name).toBe("customers")
  })

  test("a CTE chain that reads is_incremental() or this is not run, since the count query would not see the model's context", async () => {
    const tool = await initTool(DbtCteProfileTool)
    for (const [model, sql] of [
      ["inc_filter", "with a as (select * from {{ ref('x') }} {% if is_incremental() %} where id > 1 {% endif %}), b as (select * from a) select * from b"],
      ["inc_this", "with a as (select max(id) m from {{ this }}), b as (select * from a) select * from b"],
      ["inc_set", "{% set rel = this %} with a as (select * from {{ rel }}), b as (select * from a) select * from b"],
    ] as const) {
      await writeFile(path.join(project, "models", "marts", `${model}.sql`), sql)
      const before = queries.length
      const result = await tool.execute({ model, cte: "b" }, ctx)
      expect(result.metadata.success).toBe(false)
      expect(result.output).toContain("is_incremental() or this")
      expect(queries.length).toBe(before)
    }
  })

  test("is_incremental() or this in a comment, a string or a ref name does not stop the run", async () => {
    const tool = await initTool(DbtCteProfileTool)
    await writeFile(
      path.join(project, "models", "marts", "quiet.sql"),
      "{# is_incremental() is unused, {{ this }} #}\n-- is_incremental()\nwith a as (select 'is_incremental()' as label from {{ ref('this_model') }}), b as (select * from a) select * from b",
    )
    const result = await tool.execute({ model: "quiet", cte: "b" }, ctx)
    expect(result.metadata.success).toBe(true)
  })

  test("a {{ this }} inside a quoted config() hook does not stop the run, a {% raw %} block is skipped, and a real this after them still does", async () => {
    const tool = await initTool(DbtCteProfileTool)
    const body = "with a as (select 1 as x), b as (select * from a) select * from b"
    for (const [model, sql, ok] of [
      ["hook_this", `{{ config(post_hook="grant select on {{ this }} to role reporter") }}\n${body}`, true],
      ["raw_this", `{% raw %}{{ this }}{% endraw %}\n${body}`, true],
      ["hook_then_this", `{{ config(post_hook="grant on {{ this }}") }}\nwith a as (select * from {{ this }}), b as (select * from a) select * from b`, false],
    ] as const) {
      await writeFile(path.join(project, "models", "marts", `${model}.sql`), sql)
      const result = await tool.execute({ model, cte: "b" }, ctx)
      expect(result.metadata.success).toBe(ok)
      if (!ok) expect(result.output).toContain("is_incremental() or this")
    }
  })

  test("a model without CTEs lists none", async () => {
    const tool = await initTool(DbtCteProfileTool)
    const result = await tool.execute({ model: "plain" }, ctx)
    expect(result.metadata.success).toBe(true)
    expect(result.metadata.ctes).toEqual([])
  })

  test("takes a project-relative path and ignores dbt_packages", async () => {
    const tool = await initTool(DbtCteProfileTool)
    const byPath = await tool.execute({ model: "models/marts/customers.sql" }, ctx)
    expect(byPath.metadata.success).toBe(true)
    const packaged = await tool.execute({ model: "ignored" }, ctx)
    expect(packaged.metadata.success).toBe(false)
    expect(packaged.output).toContain("no model named ignored")
  })

  test("an ambiguous name asks for the path; a path outside the project is refused", async () => {
    const tool = await initTool(DbtCteProfileTool)
    const dup = await tool.execute({ model: "dup" }, ctx)
    expect(dup.metadata.success).toBe(false)
    expect(dup.output).toContain("matches 2 files")
    const outside = await tool.execute({ model: "../../etc/passwd.sql" }, ctx)
    expect(outside.metadata.success).toBe(false)
    expect(outside.output).toContain("outside the dbt project")
  })
})

describe("dbt_cte_profile model lookup", () => {
  test("finds a model by unique_id through the manifest, and takes an absolute path", async () => {
    const tool = await initTool(DbtCteProfileTool)
    const byId = await tool.execute({ model: "model.jaffle_shop.customers" }, ctx)
    expect(byId.metadata.success).toBe(true)
    const absolute = await tool.execute({ model: path.join(project, "models", "marts", "customers.sql") }, ctx)
    expect(absolute.metadata.success).toBe(true)
    expect(absolute.metadata.file).toBe(path.join("models", "marts", "customers.sql"))
  })

  test("a unique_id the manifest does not hold is refused, never read as a name", async () => {
    const tool = await initTool(DbtCteProfileTool)
    const other = await tool.execute({ model: "model.other_package.customers" }, ctx)
    expect(other.metadata.success).toBe(false)
    expect(other.output).toContain("is not in target/manifest.json")
    // The manifest knows this model but its file is gone: the name search must not answer for another package's.
    const gone = await tool.execute({ model: "model.jaffle_shop.gone" }, ctx)
    expect(gone.metadata.success).toBe(false)
    // A package's model is recorded relative to its own package: never read as the project's file of that path.
    const packaged = await tool.execute({ model: "model.pkg.customers" }, ctx)
    expect(packaged.metadata.success).toBe(false)
    expect(packaged.output).toContain("belongs to the package pkg")
  })

  test("a folder, or a path that is not a .sql file, is a failure, not a crash", async () => {
    const tool = await initTool(DbtCteProfileTool)
    const folder = await tool.execute({ model: "models/marts/" }, ctx)
    expect(folder.metadata.success).toBe(false)
    expect(folder.output).toContain("not a .sql file")
    const config = await tool.execute({ model: "models/../dbt_project.yml" }, ctx)
    expect(config.metadata.success).toBe(false)
    expect(config.output).toContain("not a .sql file")
    const dirNamedSql = path.join(project, "models", "dir.sql")
    await mkdir(dirNamedSql, { recursive: true })
    const named = await tool.execute({ model: "models/dir.sql" }, ctx)
    expect(named.metadata.success).toBe(false)
    await rm(dirNamedSql, { recursive: true })
  })

  test("a symlink out of the project is refused", async () => {
    const outside = await mkdtemp(path.join(os.tmpdir(), "dbt-cte-outside-"))
    await writeFile(path.join(outside, "secret.sql"), "with s as (select 1) select * from s")
    await symlink(path.join(outside, "secret.sql"), path.join(project, "models", "link.sql"))
    const tool = await initTool(DbtCteProfileTool)
    const result = await tool.execute({ model: "models/link.sql" }, ctx)
    expect(result.metadata.success).toBe(false)
    expect(result.output).toContain("outside the dbt project")
    await rm(path.join(project, "models", "link.sql"))
    await rm(outside, { recursive: true, force: true })
  })

  test("the list is read from the session's project, not the one the adapter was set up for", async () => {
    const other = await mkdtemp(path.join(os.tmpdir(), "dbt-cte-other-"))
    await writeFile(path.join(other, "dbt_project.yml"), "name: other\n")
    await mkdir(path.join(other, "models"), { recursive: true })
    await writeFile(path.join(other, "models", "customers.sql"), "with only_here as (select 1) select * from only_here")
    const before = process.cwd()
    process.chdir(other)
    try {
      const tool = await initTool(DbtCteProfileTool)
      const result = await tool.execute({ model: "customers" }, ctx)
      expect((result.metadata.ctes as { name: string }[]).map((c) => c.name)).toEqual(["only_here"])
      const run = await tool.execute({ model: "customers", cte: "only_here" }, ctx)
      expect(run.metadata.success).toBe(false)
      expect(run.metadata.refusal).toBe("other_project")
    } finally {
      process.chdir(before)
      await rm(other, { recursive: true, force: true })
    }
  })

  test("an oversize model is refused", async () => {
    await writeFile(path.join(project, "models", "huge.sql"), "-- " + "x".repeat(4 * 1024 * 1024 + 10))
    const tool = await initTool(DbtCteProfileTool)
    const result = await tool.execute({ model: "huge" }, ctx)
    expect(result.metadata.success).toBe(false)
    expect(result.output).toContain("largest file read")
    await rm(path.join(project, "models", "huge.sql"))
  })
})

describe("dbt_cte_profile bracket-quoted names", () => {
  test("a ]] inside a bracketed name is one ], so the CTE is reachable by its plain name", async () => {
    const tool = await initTool(DbtCteProfileTool)
    for (const cte of ["we]ird", "[we]]ird]"]) {
      const run = await tool.execute({ model: "bracketed", cte }, ctx)
      expect(run.metadata.success).toBe(true)
      expect(run.metadata.position).toBe(0)
    }
  })
})

describe("dbt_cte_profile same-named CTEs", () => {
  test("two CTEs whose names differ only in case are listed apart, and each is reachable by its exact name", async () => {
    const tool = await initTool(DbtCteProfileTool)
    const list = await tool.execute({ model: "twins" }, ctx)
    expect((list.metadata.ctes as { name: string; position: number }[]).map((c) => [c.name, c.position])).toEqual([['"Foo"', 0], ["foo", 1], ["keep", 2]])
    const exact = await tool.execute({ model: "twins", cte: "foo" }, ctx)
    expect(exact.metadata.position).toBe(1)
    expect(queries[0].sql).toEndWith("FROM foo")
    const quoted = await tool.execute({ model: "twins", cte: '"Foo"' }, ctx)
    expect(quoted.metadata.position).toBe(0)
    expect(queries[1].sql).toEndWith('FROM "Foo"')
    // Letter case alone does not pick between two matches.
    const loose = await tool.execute({ model: "twins", cte: "FOO" }, ctx)
    expect(loose.metadata.success).toBe(false)
    expect(loose.output).toContain("positions 0, 1")
    expect(queries).toHaveLength(2)
  })

  test("position picks one CTE, and a name that disagrees with it is refused", async () => {
    const tool = await initTool(DbtCteProfileTool)
    const result = await tool.execute({ model: "twins", position: 2 }, ctx)
    expect(result.metadata.cte).toBe("keep")
    const cased = await tool.execute({ model: "twins", cte: "KEEP", position: 2 }, ctx)
    expect(cased.metadata.success).toBe(true)
    const wrong = await tool.execute({ model: "twins", cte: "foo", position: 2 }, ctx)
    expect(wrong.metadata.success).toBe(false)
    const shadowed = await tool.execute({ model: "twins", cte: "foo", position: 0 }, ctx)
    expect(shadowed.metadata.success).toBe(false)
    const exactAt = await tool.execute({ model: "twins", cte: "foo", position: 1 }, ctx)
    expect(exactAt.metadata.success).toBe(true)
    const missing = await tool.execute({ model: "twins", position: 9 }, ctx)
    expect(missing.metadata.success).toBe(false)
    expect(queries).toHaveLength(3)
  })

  test("a CTE of a second WITH clause has no query of its own and runs nothing", async () => {
    const tool = await initTool(DbtCteProfileTool)
    const first = await tool.execute({ model: "second", cte: "a" }, ctx)
    expect(first.metadata.success).toBe(true)
    const later = await tool.execute({ model: "second", cte: "b" }, ctx)
    expect(later.metadata.success).toBe(false)
    expect(later.output).toContain("second WITH clause")
    expect(queries).toHaveLength(1)
  })
})

describe("dbt_cte_profile run", () => {
  test("every failure carries an error, so the CLI and MCP report it as one", async () => {
    const tool = await initTool(DbtCteProfileTool)
    const results = [
      await tool.execute({ model: "nope" }, ctx),
      await tool.execute({ model: "customers", cte: "nope" }, ctx),
      await tool.execute({ model: "customers", cte: "orders" }, { ...ctx, extra: { forceReadOnly: true } }),
    ]
    for (const result of results) {
      expect(result.metadata.success).toBe(false)
      expect(typeof result.metadata.error).toBe("string")
    }
  })

  test("a query that outlives the call's abort ends the wait at the abort", async () => {
    respond = () => new Promise(() => {})
    const controller = new AbortController()
    const tool = await initTool(DbtCteProfileTool)
    const run = tool.execute({ model: "customers", cte: "orders" }, { ...ctx, abort: controller.signal })
    setTimeout(() => controller.abort(new Error("stopped")), 50)
    await expect(run).rejects.toThrow("stopped")
  })

  test("a name shared by several versions of one model is refused, not guessed", async () => {
    const tool = await initTool(DbtCteProfileTool)
    const result = await tool.execute({ model: "sales" }, ctx)
    expect(result.metadata.success).toBe(false)
    expect(result.output).toContain("matches 2 models")
  })

  test("a query that timed out is reported as timed out, since it may still be running", async () => {
    respond = async () => {
      throw Object.assign(new Error("exceeded 300000 ms"), { code: "QUERY_TIMEOUT" })
    }
    const tool = await initTool(DbtCteProfileTool)
    const result = await tool.execute({ model: "customers", cte: "orders" }, ctx)
    expect(result.metadata.success).toBe(false)
    expect(result.metadata.timedOut).toBe(true)
    expect(result.output).toContain("may still be running")
  })

  test("a CTE inside a Jinja block that the query would cut open is refused, and nothing runs", async () => {
    const tool = await initTool(DbtCteProfileTool)
    for (const cte of ["a", "b"]) {
      const result = await tool.execute({ model: "wrapped", cte }, ctx)
      expect(result.metadata.success).toBe(false)
      expect(result.output).toContain("Jinja")
    }
    expect(queries).toHaveLength(0)
  })

  test("runs one count query over the CTE and the earlier ones, limit 1, and reads the count by position", async () => {
    const tool = await initTool(DbtCteProfileTool)
    const result = await tool.execute({ model: "customers", cte: "Big Spenders" }, ctx)
    expect(result.metadata.success).toBe(true)
    expect(result.metadata.cte).toBe('"Big Spenders"')
    expect(result.metadata.rows).toBe(42)
    expect(typeof result.metadata.queryMs).toBe("number")
    expect(queries).toHaveLength(1)
    expect(queries[0].name).toBe("customers")
    expect(queries[0].limit).toBe(1)
    expect(queries[0].sql).toContain("{{ config(materialized='table') }}")
    expect(queries[0].sql).toContain("orders as (")
    expect(queries[0].sql).toContain('"Big Spenders" (customer_id, total) as (')
    expect(queries[0].sql).not.toContain("final as (")
    expect(queries[0].sql).toEndWith('SELECT COUNT(*) AS _profile_count FROM "Big Spenders"')
  })

  test("matches the CTE name ignoring case and quotes", async () => {
    const tool = await initTool(DbtCteProfileTool)
    const result = await tool.execute({ model: "customers", cte: "ORDERS" }, ctx)
    expect(result.metadata.success).toBe(true)
    expect(result.metadata.cte).toBe("orders")
    expect(queries[0].sql).toEndWith("FROM orders")
  })

  test("an unknown CTE names the ones the model has and runs nothing", async () => {
    const tool = await initTool(DbtCteProfileTool)
    const result = await tool.execute({ model: "customers", cte: "nope" }, ctx)
    expect(result.metadata.success).toBe(false)
    expect(result.output).toContain("orders")
    expect(queries).toEqual([])
  })

  test("a read-only call is refused and never starts the adapter", async () => {
    const tool = await initTool(DbtCteProfileTool)
    const result = await tool.execute({ model: "customers", cte: "orders" }, { ...ctx, extra: { forceReadOnly: true } })
    expect(result.metadata.success).toBe(false)
    expect(result.metadata.refusal).toBe("read_only")
    expect(result.output).toContain("--allow-write")
    expect(queries).toEqual([])
  })

  test("a failing query is reported as a failure, not thrown", async () => {
    respond = async () => {
      throw new Error("Object 'STG_ORDERS' does not exist")
    }
    const tool = await initTool(DbtCteProfileTool)
    const result = await tool.execute({ model: "customers", cte: "orders" }, ctx)
    expect(result.metadata.success).toBe(false)
    expect(result.output).toContain("STG_ORDERS")
  })

  test("an empty result counts as zero rows", async () => {
    respond = async () => ({ columnNames: ["_PROFILE_COUNT"], data: [] })
    const tool = await initTool(DbtCteProfileTool)
    const result = await tool.execute({ model: "customers", cte: "final" }, ctx)
    expect(result.metadata.rows).toBe(0)
  })

  test("a cancelled call throws instead of answering", async () => {
    const controller = new AbortController()
    controller.abort()
    const tool = await initTool(DbtCteProfileTool)
    await expect(tool.execute({ model: "customers", cte: "orders" }, { ...ctx, abort: controller.signal })).rejects.toMatchObject({ name: "AbortError" })
    expect(queries).toEqual([])
  })
})

/** dbt-integration's message for every dbt command of a Fusion adapter that found no dbt 2.x binary. */
const FUSION_NOT_FOUND =
  "dbt Fusion was not found. None of these report a dbt 2.x version: /venv/bin/dbt, /home/u/.local/bin/dbt, dbt. Install dbt Fusion (https://docs.getdbt.com/docs/fusion/install-fusion), or put its dbt on PATH, then reload the window."

describe("dbt_cte_profile without dbt Fusion", () => {
  /** An adapter in `dbtIntegration` mode whose Fusion integration found (`missing: false`) or didn't find a binary, and whose query fails with `error`. */
  function useFailingAdapter(dbtIntegration: string, missing: boolean, error: string) {
    dbtAdapterInternals.readConfig = async () => ({ projectRoot: project, pythonPath: "/venv/bin/python", dbtIntegration, queryLimit: 500 })
    dbtAdapterInternals.create = async () => ({
      isInitialized: () => true,
      dispose: async () => {},
      getTargetPath: () => undefined,
      currentIntegration: { fusionBinaryMissing: () => missing },
      immediatelyExecuteSQLWithLimit: async () => {
        throw new Error(error)
      },
    })
  }

  test("in Fusion mode, a count that fails for want of dbt Fusion says what Fusion needs and to run altimate-dbt doctor", async () => {
    useFailingAdapter("fusion", true, FUSION_NOT_FOUND)
    const result = await (await initTool(DbtCteProfileTool)).execute({ model: "customers", cte: "orders" }, ctx)
    const output =
      "The count query for orders failed: dbt Fusion was not found. dbt runs as dbt Fusion, which needs no Python but a dbt whose `--version` reports 2.x next to /venv/bin/python, in ~/.local/bin or on PATH. Run `altimate-dbt doctor` to check for one, install dbt Fusion, or set dbtIntegration to core in ~/.altimate-code/dbt.json, then start a new session, or run `altimate-code tool daemon stop` for the `tool run` daemon"
    expect(result).toMatchObject({ title: "dbt_cte_profile: query failed", output })
    expect(result.metadata).toEqual({ success: false, error: output, model: "customers", cte: "orders", truncated: false })
    expect(result.output).not.toContain("reload the window")
  })

  test("outside Fusion mode, a failed count keeps dbt's own message", async () => {
    for (const dbtIntegration of ["core", "corecommand", "cloud"]) {
      resetDbtAdapter()
      // Even an integration that says a Fusion binary is missing: only Fusion mode's fix is the one given.
      useFailingAdapter(dbtIntegration, true, "Object 'STG_ORDERS' does not exist")
      const result = await (await initTool(DbtCteProfileTool)).execute({ model: "customers", cte: "orders" }, ctx)
      expect(result.title).toBe("dbt_cte_profile: query failed")
      expect(result.output).toBe("The count query for orders failed: Object 'STG_ORDERS' does not exist")
    }
  })

  test("in Fusion mode with dbt Fusion found, a failed count keeps dbt's own message", async () => {
    useFailingAdapter("fusion", false, "dbt1501: Failed to resolve ref('stg_orders')")
    const result = await (await initTool(DbtCteProfileTool)).execute({ model: "customers", cte: "orders" }, ctx)
    expect(result.output).toBe("The count query for orders failed: dbt1501: Failed to resolve ref('stg_orders')")
    expect(result.output).not.toContain("altimate-dbt doctor")
  })
})

/** What dbt writes for one `dbt show --inline`: its start, and the execute step's span. */
function runResults(opts: { started: Date; executeMs: number; compiled: string; which?: string }) {
  const iso = (d: Date) => d.toISOString().replace("Z", "123Z")
  const exec0 = new Date(opts.started.getTime() + 1500)
  return JSON.stringify({
    metadata: { invocation_started_at: iso(opts.started), generated_at: iso(new Date(exec0.getTime() + opts.executeMs + 5)) },
    args: { which: opts.which ?? "show" },
    results: [
      {
        unique_id: "sql_operation.jaffle_shop.inline_query",
        execution_time: (opts.executeMs + 2) / 1000,
        compiled_code: opts.compiled,
        timing: [
          { name: "compile", started_at: iso(new Date(exec0.getTime() - 2)), completed_at: iso(exec0) },
          { name: "execute", started_at: iso(exec0), completed_at: iso(new Date(exec0.getTime() + opts.executeMs)) },
        ],
      },
    ],
  })
}

describe("dbt_cte_profile timing", () => {
  let target: string
  beforeEach(async () => {
    target = await mkdtemp(path.join(os.tmpdir(), "dbt-cte-profile-target-"))
    adapterTarget = target
  })
  afterEach(async () => {
    await rm(target, { recursive: true, force: true })
  })

  const compiledOf = (sql: string) => sql.replace(/\{\{[^}]*\}\}/g, "x").trim()
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

  test("the time is dbt's own timing of the query, without dbt's start-up", async () => {
    respond = async (sql) => {
      const started = new Date()
      // A command-line dbt spends most of the call starting up.
      await sleep(60)
      await writeFile(path.join(target, "run_results.json"), runResults({ started, executeMs: 7, compiled: compiledOf(sql) }))
      return { columnNames: ["_PROFILE_COUNT"], data: [{ _PROFILE_COUNT: 42 }] }
    }
    const tool = await initTool(DbtCteProfileTool)
    const result = await tool.execute({ model: "customers", cte: "orders" }, ctx)
    expect(result.metadata).toMatchObject({ success: true, timing: "dbt", queryMs: 7, rows: 42 })
    expect(result.metadata.totalMs).toBeGreaterThanOrEqual(60)
    expect(result.output).toContain("orders: 7 ms on the warehouse")
    expect(result.output).toContain(`${result.metadata.totalMs} ms in all`)
    expect(queries).toHaveLength(1)
    expect(queries[0].sql).toMatch(/^\/\* altimate-code cte profile [0-9a-f-]{36} \*\/\n/)
    expect(baselines).toEqual([])
  })

  test("without dbt's timing, a trivial query's time through dbt is taken off, measured once per adapter", async () => {
    respond = async (sql) => {
      await sleep(sql === dbtCteProfileInternals.baselineQuery ? 40 : 100)
      return { columnNames: ["_PROFILE_COUNT"], data: [{ _PROFILE_COUNT: 42 }] }
    }
    const tool = await initTool(DbtCteProfileTool)
    const first = await tool.execute({ model: "customers", cte: "orders" }, ctx)
    const second = await tool.execute({ model: "customers", cte: "final" }, ctx)
    for (const result of [first, second]) {
      expect(result.metadata.timing).toBe("baseline")
      expect(result.metadata.queryMs).toBe(result.metadata.totalMs - result.metadata.startupMs)
      expect(result.metadata.startupMs).toBeGreaterThanOrEqual(35)
      expect(result.metadata.queryMs).toBeLessThan(result.metadata.totalMs)
    }
    expect(baselines).toEqual([{ sql: dbtCteProfileInternals.baselineQuery, name: "", limit: 1 }])
  })

  test("a run_results.json from before the call, of another command, or without the call's tag is not this query's timing", async () => {
    const tag = "altimate-code cte profile t-1"
    const mine = `/* ${tag} */ select 1`
    const before = new Date(Date.now() - 60_000)
    await writeFile(path.join(target, "run_results.json"), runResults({ started: before, executeMs: 3, compiled: mine }))
    expect(dbtQueryMs(target, Date.now(), tag)).toBeUndefined()
    const now = Date.now()
    await writeFile(path.join(target, "run_results.json"), runResults({ started: new Date(now + 5), executeMs: 3, compiled: "/* altimate-code cte profile t-2 */ select 1" }))
    expect(dbtQueryMs(target, now, tag)).toBeUndefined()
    await writeFile(path.join(target, "run_results.json"), runResults({ started: new Date(now + 5), executeMs: 3, compiled: mine, which: "build" }))
    expect(dbtQueryMs(target, now, tag)).toBeUndefined()
    await writeFile(path.join(target, "run_results.json"), runResults({ started: new Date(now + 5), executeMs: 3, compiled: mine }))
    expect(dbtQueryMs(target, now, tag)).toBe(3)
    // Without the execute step's timing there is no warehouse time: execution_time also counts the compile.
    const noTiming = JSON.parse(runResults({ started: new Date(now + 5), executeMs: 3, compiled: mine }))
    noTiming.results[0].timing = []
    await writeFile(path.join(target, "run_results.json"), JSON.stringify(noTiming))
    expect(dbtQueryMs(target, now, tag)).toBeUndefined()
  })

  test("dbt's timestamps without a zone are read as UTC", async () => {
    const now = Date.now()
    const naive = runResults({ started: new Date(now + 5), executeMs: 9, compiled: "/* t */ select 1" }).replaceAll(/(\d{3})123Z/g, "$1123")
    await writeFile(path.join(target, "run_results.json"), naive)
    expect(dbtQueryMs(target, now, "t")).toBe(9)
  })

  test("two calls counting the same CTE at once each take only their own run's timing", async () => {
    // A's dbt writes its run_results.json, then B's overwrites it before A's call returns.
    let releaseA = () => {}
    const aWritten = new Promise<void>((resolve) => (releaseA = resolve))
    let bDone = () => {}
    const bWritten = new Promise<void>((resolve) => (bDone = resolve))
    let calls = 0
    respond = async (sql) => {
      if (sql === dbtCteProfileInternals.baselineQuery) return { columnNames: ["N"], data: [{ N: 1 }] }
      const which = calls++ === 0 ? "A" : "B"
      const started = new Date()
      await sleep(5)
      if (which === "A") {
        await writeFile(path.join(target, "run_results.json"), runResults({ started, executeMs: 500, compiled: compiledOf(sql) }))
        releaseA()
        await bWritten
      } else {
        await aWritten
        await writeFile(path.join(target, "run_results.json"), runResults({ started, executeMs: 3, compiled: compiledOf(sql) }))
        bDone()
      }
      return { columnNames: ["_PROFILE_COUNT"], data: [{ _PROFILE_COUNT: 42 }] }
    }
    const tool = await initTool(DbtCteProfileTool)
    const [a, b] = await Promise.all([
      tool.execute({ model: "customers", cte: "orders" }, ctx),
      tool.execute({ model: "customers", cte: "orders" }, ctx),
    ])
    // Whichever call ran first wrote 500 ms and saw it overwritten: it falls back to the start-up baseline
    // rather than report the other run's 3 ms, and only the run that wrote 3 ms reports it.
    const timings = [a.metadata, b.metadata].map((m) => `${m.timing}:${m.timing === "dbt" ? m.queryMs : "-"}`).sort()
    expect(timings).toEqual(["baseline:-", "dbt:3"])
    // The same CTE, but each run's SQL is its own.
    expect(queries[0].sql).not.toBe(queries[1].sql)
    expect(queries[0].sql.replace(/^\/\* .*? \*\/\n/, "")).toBe(queries[1].sql.replace(/^\/\* .*? \*\/\n/, ""))
  })

  test("a call waiting on another call's start-up measurement stops at its own abort", async () => {
    let finish = () => {}
    const held = new Promise<void>((resolve) => (finish = resolve))
    respond = async (sql) => {
      if (sql === dbtCteProfileInternals.baselineQuery) await held
      return { columnNames: ["_PROFILE_COUNT"], data: [{ _PROFILE_COUNT: 1 }] }
    }
    const tool = await initTool(DbtCteProfileTool)
    const first = tool.execute({ model: "customers", cte: "orders" }, ctx)
    while (baselines.length === 0) await sleep(1)
    const controller = new AbortController()
    const second = tool.execute({ model: "customers", cte: "final" }, { ...ctx, abort: controller.signal })
    // The second call's count has answered: it is now waiting on the first call's measurement.
    while (queries.length < 2) await sleep(1)
    await sleep(5)
    expect(baselines).toHaveLength(1)
    controller.abort(new Error("stopped"))
    await expect(second).rejects.toThrow("stopped")
    finish()
    expect((await first).metadata.timing).toBe("baseline")
    expect(baselines).toHaveLength(1)
  })

  test("a finished count waits only so long for a stalled start-up measurement", async () => {
    respond = async (sql) => {
      if (sql === dbtCteProfileInternals.baselineQuery) return new Promise(() => {})
      return { columnNames: ["_PROFILE_COUNT"], data: [{ _PROFILE_COUNT: 1 }] }
    }
    const saved = dbtCteProfileInternals.baselineWaitMs
    dbtCteProfileInternals.baselineWaitMs = 20
    try {
      const tool = await initTool(DbtCteProfileTool)
      const result = await tool.execute({ model: "customers", cte: "orders" }, ctx)
      expect(result.metadata.timing).toBe("wall")
      expect(result.metadata.queryMs).toBe(result.metadata.totalMs)
    } finally {
      dbtCteProfileInternals.baselineWaitMs = saved
    }
  })

  test("when the trivial query fails too, the call's own time is given as including start-up, and the next call measures again", async () => {
    let fail = true
    respond = async (sql) => {
      if (sql === dbtCteProfileInternals.baselineQuery && fail) throw new Error("no warehouse")
      return { columnNames: ["_PROFILE_COUNT"], data: [{ _PROFILE_COUNT: 1 }] }
    }
    const tool = await initTool(DbtCteProfileTool)
    const first = await tool.execute({ model: "customers", cte: "orders" }, ctx)
    expect(first.metadata).toMatchObject({ timing: "wall" })
    expect(first.metadata.queryMs).toBe(first.metadata.totalMs)
    expect(first.output).toContain("start-up included")
    fail = false
    const second = await tool.execute({ model: "customers", cte: "orders" }, ctx)
    expect(second.metadata.timing).toBe("baseline")
    expect(baselines).toHaveLength(2)
  })
})
