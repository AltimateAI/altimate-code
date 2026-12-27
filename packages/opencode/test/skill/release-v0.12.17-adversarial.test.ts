/**
 * Adversarial coverage for the v0.12.17 release payload (v0.12.16..HEAD): the DuckDB alias retry, the
 * refusal text for SQL that cannot be parsed, the read/write split on the altimate-core 0.12.0 parser, lock
 * error detection, and run-budget errors for local engines.
 *
 * Runs the published altimate-core and real DuckDB files in a temp directory. No module mocks, no network.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import type { Connector } from "@altimateai/drivers/types"
import { executeWithAliasRepair } from "../../src/altimate/native/alias-repair"
import { QueryExecution } from "../../src/altimate/native/query-execution"
import * as RunBudget from "../../src/altimate/run-budget"
import { classifyAndCheck, unparsedWriteMessage } from "../../src/altimate/tools/sql-classify"

let directory = ""
let db: Connector
const run = (sql: string) => executeWithAliasRepair("duckdb", sql, (text) => db.execute(text))
const failure = (sql: string) => run(sql).then(() => "ran", (error: Error) => error.message)
const count = async () => Number((await db.execute("SELECT count(*) FROM t")).rows[0][0])

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "release-v0-12-17-"))
  const { connect } = await import("@altimateai/drivers/duckdb")
  db = await connect({ type: "duckdb", path: path.join(directory, "store.duckdb"), create: true })
  await db.connect()
  await db.execute("CREATE TABLE t AS SELECT 1 AS id, 'at or near \"matched\"' AS note")
})
afterAll(async () => {
  await db.close()
  fs.rmSync(directory, { recursive: true, force: true })
})

describe("DuckDB alias retry", () => {
  test("leaves the same word alone in strings, comments and quoted names", async () => {
    const result = await run(`SELECT 'x matched' AS "id matched", count(*) matched /* n matched */ FROM t -- y matched`)
    expect(result.columns).toEqual(["id matched", "matched"])
    expect(result.rows[0][0]).toBe("x matched")
  })

  test("a retried write takes effect once", async () => {
    const before = await count()
    const result = await run("INSERT INTO t SELECT id matched, note FROM t LIMIT 1")
    expect(result.sql_note).toContain('"matched"')
    expect(await count()).toBe(before + 1)
  })

  test("does not retry when an earlier statement may have run", async () => {
    const before = await count()
    expect(await failure("INSERT INTO t VALUES (9, 'n'); SELECT 1 matched")).toMatch(/^Parser Error/)
    expect(await count()).toBe(before)
  })

  test("does not turn other broken SQL into something that runs", async () => {
    for (const sql of ["", ";", "SELECT", "SELECT 1 FROM", "SELECT matched matched matched FROM t", "SELECT id FROM t matched matched", "SELECT 1 'matched' matched x"])
      expect(await failure(sql)).not.toBe("ran")
  })

  test("handles many distinct keywords and a long statement", async () => {
    const words = ["matched", "days", "owner", "types", "years", "at", "nulls", "ref"]
    const result = await run(`SELECT ${words.map((word, i) => `${i} ${word}`).join(", ")} /* ${"x".repeat(200_000)} */`)
    expect(result.columns).toEqual(words)
  })
})

describe("SQL that cannot be parsed", () => {
  test("no message repeats text from the parser's error", () => {
    for (const hostile of [
      "Parse error at line 1, column 2: Expected RParen, got String ('SECRET')",
      "Parse error at line 1, column 2: SECRET",
      "Parse error at line 1, column 2: Unexpected token: LParen near [SECRET]",
      "Parse error at line 1, column 2: Unexpected token: 'SECRET'",
      "SECRET Parse error at line 1, column 2",
      "Parse error at line 1, column 2: Invalid expression / Unexpected token near [SECRET\nSECRET]",
      "",
      "SECRET".repeat(100_000),
    ]) {
      const message = unparsedWriteMessage(hostile)
      expect(message).not.toMatch(/SECRET/)
      expect(message.length).toBeLessThan(400)
    }
  })

  test("writes stay writes in every form the new parser accepts", () => {
    for (const word of ["both", "leading", "trailing", "at", "match", "percent"])
      for (const sql of [
        `SELECT 1 ${word}; DELETE FROM t`,
        `INSERT INTO t SELECT 1 ${word}`,
        `CREATE TABLE x AS SELECT 1 ${word}`,
        `WITH c AS (DELETE FROM t RETURNING id ${word}) SELECT * FROM c`,
        `SELECT * INTO n FROM (SELECT 1 ${word}) q`,
        `SELECT id IN (FROM t) ${word}; UPDATE t SET id = 1`,
      ])
        for (const dialect of ["duckdb", "postgres"]) expect([sql, classifyAndCheck(sql, dialect).queryType]).toEqual([sql, "write"])
    expect(classifyAndCheck("SELECT id IN (FROM t); DROP SCHEMA s", "duckdb").blocked).toBe(true)
    expect(classifyAndCheck("SELECT id FROM t WHERE id NOT IN (FROM t SELECT id)", "duckdb").queryType).toBe("read")
  })
})

describe("errors for local engines", () => {
  test("only a real lock failure is reported as a locked database", async () => {
    for (const sql of ["SELECT locked FROM t", "SELECT * FROM locked", "SELECT CAST('database is locked' AS INT)", "SELECT error('SQLITE_BUSY locked')"])
      expect(await failure(sql)).not.toContain("another process")
  })

  test("a spent, expired or huge run budget behaves", async () => {
    const attempt = async (deadline: number) => {
      const dispose = RunBudget.registerQueryDeadline("release-session", deadline)
      let sent = false
      try {
        return await QueryExecution.executeQuery({ type: "duckdb" }, {}, { sessionID: "release-session" }, async () => (sent = true)).then(
          () => ({ message: "ran", sent }),
          (error: Error) => ({ message: error.message, sent }),
        )
      } finally {
        dispose()
      }
    }
    for (const spent of [1, Date.now() - 1e12, Date.now() - 1]) {
      const { message, sent } = await attempt(spent)
      expect(sent).toBe(false)
      expect(message).toContain("did not run")
      expect(message).not.toContain("query_timeout_ms")
    }
    // 0 and non-finite values mean no deadline.
    for (const open of [0, NaN, Infinity, Date.now() + 400 * 86_400_000]) expect((await attempt(open)).message).toBe("ran")
  })
})
