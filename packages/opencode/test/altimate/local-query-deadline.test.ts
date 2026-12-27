/**
 * Deadline accounting for SQLite and DuckDB when the run has a time budget, against the
 * real engines. The run cutoff must not turn a query's execution deadline into a limit
 * on the time it waits behind another query on the same connection.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import type { Connector, ExecuteOptions } from "@altimateai/drivers/types"
import { QueryExecution } from "../../src/altimate/native/query-execution"
import * as RunBudget from "../../src/altimate/run-budget"

const SESSION = "local-deadline-session"
const FOREVER = {
  sqlite: "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c",
  duckdb: "SELECT count(*) FROM range(100000000000) a, range(1000) b WHERE a.range % 7 = b.range % 5",
}
type Engine = keyof typeof FOREVER

let directory: string
let connector: Connector | undefined
let dispose: (() => void) | undefined

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "local-deadline-"))
  dispose = RunBudget.registerQueryDeadline(SESSION, Date.now() + 60_000)
})
afterEach(async () => {
  dispose?.()
  await connector?.close()
  connector = undefined
  fs.rmSync(directory, { recursive: true, force: true })
})

async function open(type: Engine) {
  const config = { type, path: path.join(directory, "store.db"), create: true }
  const { connect } = await import(`@altimateai/drivers/${type}`)
  const seed: Connector = await connect(config)
  await seed.connect()
  await seed.execute("CREATE TABLE committed AS SELECT 1 AS x")
  await seed.close()
  // A connection that has only read holds no session state a restart could lose.
  const connection: Connector = await connect(config)
  connector = connection
  await connection.connect()
  return (sql: string, queryTimeoutMs: number, options: Partial<ExecuteOptions> = {}) =>
    QueryExecution.executeQuery(config, { queryTimeoutMs, ...options }, { sessionID: SESSION }, (bounded) =>
      connection.execute(sql, undefined, undefined, { ...bounded, ...options }),
    )
}

describe.each<Engine>(["sqlite", "duckdb"])("%s deadline inside a run budget", (type) => {
  test("time queued behind another query does not count", async () => {
    const run = await open(type)
    const dispatched = Promise.withResolvers<void>()
    const slow = run(FOREVER[type], 2_000, { onDispatch: dispatched.resolve }).catch((error) => error)
    await dispatched.promise
    // Needs almost no time itself, but waits longer than its own deadline.
    const queued = await run("SELECT x FROM committed", 700)
    expect(queued.rows).toEqual([[1]])
    expect((await slow).code).toBe("QUERY_TIMEOUT")
  }, 30_000)

  test("a timeout says what was discarded and the next statement runs", async () => {
    const run = await open(type)
    await run("CREATE TEMP TABLE staged AS SELECT 1 AS x", 5_000)
    const error = await run(FOREVER[type], 700).catch((error) => error)
    expect(error.code).toBe("QUERY_TIMEOUT")
    expect(error.message).toContain("temporary tables, session settings and any open transaction were discarded")
    expect(error.message).toContain("already committed to the store is unaffected")
    expect((await run("SELECT x FROM committed", 5_000)).rows).toEqual([[1]])
    await expect(run("SELECT x FROM staged", 5_000)).rejects.toThrow(/staged/)
  }, 30_000)

  test("a run budget longer than a timer can hold does not cancel the query", async () => {
    const run = await open(type)
    dispose?.()
    dispose = RunBudget.registerQueryDeadline(SESSION, Date.now() + 40 * 24 * 60 * 60 * 1000)
    const error = await run(FOREVER[type], 700).catch((error) => error)
    // The query's own deadline stopped it, not an overflowed run timer.
    expect(error.message).toContain("700")
  }, 30_000)

  test("a query that arrives after the budget is spent says it was never sent", async () => {
    const run = await open(type)
    dispose?.()
    dispose = RunBudget.registerQueryDeadline(SESSION, Date.now() - 1)
    const error = await run("SELECT 1", 60_000).catch((error) => error)
    expect(error).toMatchObject({ code: "QUERY_TIMEOUT", unsent: true, cancelled: false, stateLost: false })
    expect(error.message).toContain("before it was sent, so it did not run")
    expect(error.message).toContain("time budget is used up")
    expect(error.message).not.toContain("query_timeout_ms")
  }, 30_000)

  test("the run cutoff still stops queued work before it executes", async () => {
    const run = await open(type)
    dispose?.()
    dispose = RunBudget.registerQueryDeadline(SESSION, Date.now() + 4_000)
    const dispatched = Promise.withResolvers<void>()
    const slow = run(FOREVER[type], 60_000, { onDispatch: dispatched.resolve }).catch((error) => error)
    await Promise.race([dispatched.promise, slow])
    const queued = await run("INSERT INTO committed VALUES (2)", 60_000).catch((error) => error)
    expect(queued.code).toBe("QUERY_TIMEOUT")
    const stopped = await slow
    expect(stopped.code).toBe("QUERY_TIMEOUT")
    expect(stopped.message).toContain("Temporary tables, session settings and any open transaction may have been discarded")
    expect(stopped.message).toContain("time budget is used up")
    expect(stopped.message).not.toContain("query_timeout_ms")
    dispose?.()
    dispose = undefined
    const rows = await connector!.execute("SELECT x FROM committed").catch(() => connector!.execute("SELECT x FROM committed"))
    expect(rows.rows).toEqual([[1]])
  }, 30_000)
})
