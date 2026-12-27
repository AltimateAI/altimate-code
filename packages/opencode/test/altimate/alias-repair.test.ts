/**
 * DuckDB rejects a keyword used as a column alias without AS. The statement is re-run with the AS,
 * and the caller is told, against a real DuckDB file.
 *
 * The repair itself lives in altimate-core. The first group scripts it, so it runs with any pinned
 * core; the tool group needs a core that exports `repairBareAliases` and is skipped without one.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import type { Connector } from "@altimateai/drivers/types"
import { executeWithAliasRepair, type Repair } from "../../src/altimate/native/alias-repair"
import * as Registry from "../../src/altimate/native/connections/registry"
import { registerAll } from "../../src/altimate/native/connections/register"
import { closeScratch } from "../../src/altimate/native/connections/scratch"
import { SqlExecuteTool } from "../../src/altimate/tools/sql-execute"
import { SqlMaterializeTool } from "../../src/altimate/tools/sql-materialize"
import * as Precedence from "../../src/altimate/workspace/precedence"
import { initTool } from "./tool-fixture"

const ctx = {
  sessionID: "alias-session",
  messageID: "alias-message",
  callID: "alias-call",
  agent: "test",
  abort: new AbortController().signal,
  messages: [],
  metadata: () => {},
  ask: () => Effect.void,
}

let directory = ""
let prevTelemetry: string | undefined

beforeAll(async () => {
  prevTelemetry = process.env.ALTIMATE_TELEMETRY_DISABLED
  process.env.ALTIMATE_TELEMETRY_DISABLED = "true"
  registerAll()
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "alias-repair-"))
  const { connect } = await import("@altimateai/drivers/duckdb")
  const seed = await connect({ type: "duckdb", path: path.join(directory, "store.duckdb"), create: true })
  await seed.connect()
  await seed.execute("CREATE TABLE t AS SELECT * FROM (VALUES (1, 'days'), (2, 'x')) v(id, note)")
  await seed.close()
})
afterAll(() => {
  fs.rmSync(directory, { recursive: true, force: true })
  if (prevTelemetry === undefined) delete process.env.ALTIMATE_TELEMETRY_DISABLED
  else process.env.ALTIMATE_TELEMETRY_DISABLED = prevTelemetry
})

let precedence: ReturnType<typeof spyOn<typeof Precedence, "check">>
beforeEach(() => {
  precedence = spyOn(Precedence, "check").mockResolvedValue({})
  Registry.setConfigs({ store: { type: "duckdb", path: path.join(directory, "store.duckdb") } })
})
afterEach(async () => {
  precedence.mockRestore()
  await closeScratch()
  await Registry.closeAll()
  Registry.reset()
})

/** Stands in for altimate-core: puts AS before the one word DuckDB named. */
const scripted: Repair = (sql, error) => {
  const word = /at or near "(\w+)"/.exec(error)?.[1]
  const repaired = word && sql.replace(new RegExp(`(?<!AS )\\b${word}\\b`, "g"), `AS ${word}`)
  return word && repaired !== sql ? { sql: repaired!, aliases: [word] } : null
}

describe("executeWithAliasRepair", () => {
  async function run(sql: string, repair: Repair = scripted, type = "duckdb") {
    const connector: Connector = await Registry.get("store")
    const sent: string[] = []
    const result = executeWithAliasRepair(
      type,
      sql,
      (text) => {
        sent.push(text)
        return connector.execute(text)
      },
      repair,
    )
    return { sent, result }
  }

  test("adds AS for each keyword DuckDB rejects, and says so", async () => {
    const { sent, result } = await run("SELECT count(*) matched, max(id) days FROM t")
    const output = await result
    expect(output.columns).toEqual(["matched", "days"])
    expect(output.rows.map((row) => row.map(Number))).toEqual([[2, 2]])
    expect(output.sql_note).toContain("AS added before the column aliases \"matched\", \"days\"")
    expect(sent).toHaveLength(3)
  })

  test("an error that quotes the word locked is not reported as a locked database", async () => {
    const { result } = await run("SELECT count(*) locked FROM t")
    expect((await result).sql_note).toContain('column alias "locked"')
    for (const sql of ["SELECT locked FROM t", "SELECT CAST('locked' AS INT)", "SELECT * FROM locked"]) {
      const error = await (await run(sql)).result.catch((error) => error)
      expect(error.message).toMatch(/^(Binder|Conversion|Catalog) Error/)
    }
  })

  test("does not touch SQL that DuckDB accepts", async () => {
    const repair = spyOn({ scripted }, "scripted")
    const { sent, result } = await run("SELECT count(*) AS matched, 1 plain FROM t", repair)
    expect(await result).not.toHaveProperty("sql_note")
    expect(sent).toEqual(["SELECT count(*) AS matched, 1 plain FROM t"])
    expect(repair).not.toHaveBeenCalled()
  })

  test("reports the adjustment with an error the adjusted statement raises", async () => {
    const { result } = await run("SELECT absent matched FROM t")
    const error = await result.catch((error) => error)
    expect(error.message).toContain('Referenced column "absent" not found')
    expect(error.message).toContain("was retried with AS added before the column alias \"matched\"")
  })

  test.each([
    ["another engine", "SELECT 1 matched", scripted, "sqlite"],
    ["several statements", "CREATE TABLE made(i INT); SELECT 1 matched", scripted, "duckdb"],
    ["an error other than a syntax error", "SELECT absent FROM t", scripted, "duckdb"],
    ["a runtime error that quotes a syntax error", "SELECT error('syntax error at or near \"matched\"') AS a, 1 AS b, id matched_id FROM t", (() => ({ sql: "SELECT 1", aliases: ["x"] })) as Repair, "duckdb"],
    ["a repair that adds nothing", "SELECT 1 matched", ((sql) => ({ sql, aliases: [] })) as Repair, "duckdb"],
    ["a repair that fails", "SELECT 1 matched", (() => { throw new Error("repair failed") }) as Repair, "duckdb"],
  ])("returns DuckDB's own error for %s", async (_name, sql, repair, type) => {
    const { sent, result } = await run(sql, repair, type)
    const error = await result.catch((error) => error)
    expect(error.message).toMatch(/^(Parser|Binder|Invalid Input) Error/)
    expect(error.message).not.toContain("AS added")
    expect(sent).toHaveLength(1)
  })
})

describe("tools with altimate-core's repair", () => {
  test("sql_execute returns the rows and tells the caller", async () => {
    const tool = await initTool(SqlExecuteTool)
    const query = "SELECT count(*) matched, max(note) \"days\" -- days\nFROM t WHERE note = 'days'"
    const result = await tool.execute({ query, warehouse: "store" }, ctx as never)
    expect(result.metadata.error).toBeUndefined()
    expect(result.output).toContain("matched | days")
    expect(result.output).toContain("AS added before the column alias \"matched\"")
  })

  test("query_from says when the statement that generates the SQL was adjusted", async () => {
    const tool = await initTool(SqlExecuteTool)
    const result = await tool.execute({ query_from: { warehouse: "store", sql: "SELECT 'SELECT 7 AS answer' matched" }, warehouse: "store" }, ctx as never)
    expect(result.metadata.error).toBeUndefined()
    expect(result.output).toContain("answer")
    expect(result.output).toContain("query_from source: Note: the SQL ran with AS added")
  })

  test("batched queries are adjusted one by one", async () => {
    const tool = await initTool(SqlExecuteTool)
    const result = await tool.execute(
      {
        warehouse: "store",
        queries: [
          { label: "one", query: "SELECT id owner FROM t ORDER BY owner" },
          { label: "two", query: "SELECT count(*) AS years FROM t WHERE id IN ({{one.owner}})" },
          { label: "three", query: "SELECT max(id) at FROM t" },
        ],
      },
      ctx as never,
    )
    expect(result.metadata.error).toBeUndefined()
    expect(result.metadata.queries).toMatchObject([{ rowCount: 2 }, { rowCount: 1 }, { rowCount: 1 }])
    expect(result.output.match(/AS added before/g)).toHaveLength(2)
  })

  test("sql_materialize stores the adjusted source query and scratch reads are adjusted too", async () => {
    const materialize = await initTool(SqlMaterializeTool)
    const stored = await materialize.execute(
      { source_warehouse: "store", sql: "SELECT id ref, note types FROM t", target_table: "kept", mode: "create" },
      ctx as never,
    )
    expect(stored.metadata.materialized).toBe(true)
    expect(stored.output).toContain("AS added before the column aliases \"ref\", \"types\"")
    const execute = await initTool(SqlExecuteTool)
    const read = await execute.execute({ query: "SELECT sum(ref) nulls FROM kept", warehouse: "scratch" }, ctx as never)
    expect(read.metadata.error).toBeUndefined()
    expect(read.output).toContain("nulls")
  })

  test("reads the parser used to reject need no write permission", async () => {
    const tool = await initTool(SqlExecuteTool)
    const asked: string[] = []
    const ask = (input: { permission: string }) => Effect.sync(() => void asked.push(input.permission))
    for (const query of ["SELECT 1 AS both", "SELECT 1 both", "SELECT count(*) FROM t WHERE id NOT IN (FROM t SELECT id)"]) {
      const result = await tool.execute({ query, warehouse: "store" }, { ...ctx, ask } as never)
      expect(result.metadata.error).toBeUndefined()
    }
    expect(asked).toEqual([])
    const malformed = "SELECT CASE WHEN id = 1 THEN note = 'x' THEN 1 END FROM t"
    await tool.execute({ query: malformed, warehouse: "store" }, { ...ctx, ask } as never)
    expect(asked).toEqual(["sql_execute_write"])
  })
})
