import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { Effect, Layer } from "effect"
import path from "node:path"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Agent } from "@/agent/agent"
import { Truncate } from "@/tool/truncate"
import type { Tool } from "@/tool/tool"
import { TRUNCATION_DIR } from "@/tool/truncation-dir"
import { SessionID, MessageID } from "@/session/schema"
import * as Dispatcher from "@/altimate/native/dispatcher"
import * as Registry from "@/altimate/native/connections/registry"
import { dbtAdapterInternals, registerAll, resetDbtAdapter } from "@/altimate/native/connections/register"
import type { Connector, ExecuteOptions } from "@altimateai/drivers/types"
import { SqlExecuteTool } from "@/altimate/tools/sql-execute"
import { unparsedWriteMessage } from "@/altimate/tools/sql-classify"
import * as SqlResultLint from "@/altimate/tools/sql-result-lint"
import { PostConnectSuggestions } from "@/altimate/tools/post-connect-suggestions"
import * as Precedence from "@/altimate/workspace/precedence"
import { denied } from "@/altimate/tool-cli/permissions"
import { PermissionNext } from "../../../src/permission/next"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { initTool } from "../tool-fixture"
import { testEffect } from "../../lib/effect"
import { TestConfig } from "../../fixture/config"

const ctx: Tool.Context = {
  sessionID: SessionID.make("ses_sql_contract"),
  messageID: MessageID.make("msg_sql_contract"),
  agent: "build",
  abort: new AbortController().signal,
  messages: [],
  metadata: () => Effect.void,
  ask: () => Effect.void,
}

let dispatch: ReturnType<typeof spyOn<typeof Dispatcher, "call">>
let suggestion: ReturnType<typeof spyOn<typeof PostConnectSuggestions, "getProgressiveSuggestion">>
let precedence: ReturnType<typeof spyOn<typeof Precedence, "check">>
beforeEach(() => {
  dispatch = spyOn(Dispatcher, "call").mockResolvedValue({
    columns: ["answer"],
    rows: [[42]],
    row_count: 1,
    truncated: false,
  } as never)
  suggestion = spyOn(PostConnectSuggestions, "getProgressiveSuggestion").mockReturnValue(null)
  precedence = spyOn(Precedence, "check").mockResolvedValue({})
})
afterEach(() => {
  dispatch.mockRestore()
  suggestion.mockRestore()
  precedence.mockRestore()
})

describe("sql_execute result guidance", () => {
  test("omits progressive and small-result hints for the analyst", async () => {
    dispatch.mockResolvedValue({ columns: ["region"], rows: [["North"]], row_count: 1, truncated: false } as never)
    suggestion.mockReturnValue("Tip: Use sql_analyze to check this query.")
    const tool = await initTool(SqlExecuteTool)
    const output = await tool.execute({ query: "SELECT region FROM sales WHERE region = 'North'" }, { ...ctx, agent: "analyst" })

    expect(output.output).toBe("region\n------\nNorth\n\n(1 rows)")
    expect(suggestion).not.toHaveBeenCalled()
  })

  test("retains progressive and small-result hints for other agents", async () => {
    dispatch.mockResolvedValue({ columns: ["region"], rows: [["North"]], row_count: 1, truncated: false } as never)
    suggestion.mockReturnValue("Tip: Use sql_analyze to check this query.")
    const tool = await initTool(SqlExecuteTool)
    const output = await tool.execute({ query: "SELECT region FROM sales WHERE region = 'North'" }, ctx)

    expect(output.output).toContain("Tip: Use sql_analyze")
    expect(output.output).toContain("Hint: only 1 row(s).")
  })

  test("suggests the dbt profile when a named connection is missing from an empty registry", async () => {
    dispatch.mockRestore()
    registerAll()
    const getConfig = spyOn(Registry, "getConfig").mockReturnValue(undefined)
    const get = spyOn(Registry, "get").mockRejectedValue(new Error('Connection "missing" not found. Available: (none)'))
    try {
      const tool = await initTool(SqlExecuteTool)
      const output = await tool.execute({ query: "SELECT 1", warehouse: "missing" }, ctx)
      expect(output.output).toContain("altimate-dbt execute --query")
      expect(output.output).toContain("dbt profile")
    } finally {
      get.mockRestore()
      getConfig.mockRestore()
    }
  })

  test.each([
    [{}, true],
    [{ read_only: true }, false],
    [{ forceReadOnly: true }, false],
  ] as const)("no warehouse and no dbt adapter: dbt guidance only where dbt may run (%o)", async (mode, hinted) => {
    dispatch.mockRestore()
    registerAll()
    resetDbtAdapter()
    dbtAdapterInternals.readConfig = async () => null
    const list = spyOn(Registry, "list").mockReturnValue({ warehouses: [] } as never)
    try {
      const { forceReadOnly, ...params } = { forceReadOnly: false, ...mode }
      const result = (await Dispatcher.call("sql.execute", { sql: "SELECT 1", ...params } as never, { forceReadOnly } as never)) as { error?: string }
      expect(result.error).toContain("No warehouse configured")
      if (hinted) expect(result.error).toContain("altimate-dbt execute --query")
      else expect(result.error).not.toContain("altimate-dbt execute")
    } finally {
      list.mockRestore()
      dbtAdapterInternals.readConfig = undefined
      resetDbtAdapter()
    }
  })

  test("preserves binder errors without dispatcher startup advice", async () => {
    const error = 'Binder Error: Referenced column "missing" not found'
    dispatch.mockResolvedValue({ columns: [], rows: [], row_count: 0, truncated: false, error } as never)
    const tool = await initTool(SqlExecuteTool)
    const output = await tool.execute({ query: "SELECT missing FROM items" }, ctx)

    expect(output.output).toBe(`Failed to execute SQL: ${error}`)
  })

  test("does not suggest starting a separate dispatcher for native handler errors", async () => {
    dispatch.mockRejectedValue(new Error("No native handler for sql.execute"))
    const tool = await initTool(SqlExecuteTool)
    const output = await tool.execute({ query: "SELECT 1" }, ctx)

    expect(output.output).toBe("Failed to execute SQL: No native handler for sql.execute")
  })
})

describe("sql_execute parser read boundary", () => {
  test("asks for write approval with the parse error for parser failures", async () => {
    const tool = await initTool(SqlExecuteTool)
    const ask = spyOn(ctx, "ask").mockImplementation(() => Effect.die(new Error("write denied by test")))
    try {
      await expect(tool.execute({ query: "SELECT (" }, ctx)).rejects.toThrow("write denied by test")
      expect(ask).toHaveBeenCalledTimes(1)
      expect(ask.mock.calls[0][0]).toMatchObject({
        permission: "sql_execute_write",
        metadata: { queryType: "write", parseError: "Parse error at line 1, column 9: Unexpected token: LParen" },
      })
      expect(dispatch).not.toHaveBeenCalled()
      expect(precedence).not.toHaveBeenCalled()
    } finally {
      ask.mockRestore()
    }
  })

  test("a rule that refuses unparseable SQL also says where the SQL stopped parsing", async () => {
    const tool = await initTool(SqlExecuteTool)
    const denials = [
      new PermissionV1.DeniedError({ ruleset: [{ permission: "sql_execute_write", pattern: "*", action: "deny" }] }),
      new PermissionNext.DeniedError([{ permission: "sql_execute_write", pattern: "*", action: "deny" }]),
      denied("sql_execute_write"),
    ]
    for (const denial of denials) {
      const ask = spyOn(ctx, "ask").mockImplementation(() => Effect.die(denial))
      try {
        const error = await tool.execute({ query: "SELECT (" }, ctx).catch((error) => error)
        expect(error.message).toContain("could not be parsed, so it was treated as a write")
        expect(error.message).toContain("line 1, column 9")
        expect(error.message).toContain(denial.message)
        // SQL that parses as a write gets the rule alone.
        const write = await tool.execute({ query: "DELETE FROM items" }, ctx).catch((error) => error)
        expect(write.message).toBe(denial.message)
        expect(dispatch).not.toHaveBeenCalled()
      } finally {
        ask.mockRestore()
      }
    }
  })

  test("a user's rejection of unparseable SQL keeps its type", async () => {
    const tool = await initTool(SqlExecuteTool)
    const rejection = new PermissionV1.RejectedError()
    const ask = spyOn(ctx, "ask").mockImplementation(() => Effect.die(rejection))
    try {
      expect(await tool.execute({ query: "SELECT (" }, ctx).catch((error) => error)).toBe(rejection)
    } finally {
      ask.mockRestore()
    }
  })

  test("the parse error in a refusal carries none of the SQL", async () => {
    const tool = await initTool(SqlExecuteTool)
    const denial = denied("sql_execute_write")
    const ask = spyOn(ctx, "ask").mockImplementation(() => Effect.die(denial))
    try {
      for (const [query, reason] of [
        ["SELECT a FROM t WHERE x IN (1 'it''s Jane Doe''s record')", "line 1, column 57: Expected RParen, got String)"],
        ["SELECT a FROM t WHERE x IN (1 'Jane near [Doe')", "Expected RParen, got String)"],
        ["SELECT Jane WHERE THEN Doe", "line 1, column"],
        ["SELECT 'Jane Doe", "(SQL contains unterminated or unsupported quoted text or comments)"],
      ]) {
        const error = await tool.execute({ query }, ctx).catch((error) => error)
        expect(error.message).toContain(reason)
        expect(error.message).not.toMatch(/Jane|Doe/)
      }
    } finally {
      ask.mockRestore()
    }
    // A message in a form the parser does not use today is dropped rather than repeated.
    for (const other of [
      "Parse error at line 1, column 3: Invalid number: Jane",
      "Parse error at line 1, column 3: Unexpected token: Jane Doe",
      "Jane Doe",
    ]) expect(unparsedWriteMessage(other)).not.toMatch(/Jane|Doe/)
  })

  test("a batched query that cannot be parsed says so", async () => {
    const tool = await initTool(SqlExecuteTool)
    const result = await tool.execute({ queries: [{ query: "SELECT (" }, { query: "DELETE FROM items" }] }, ctx)
    const [unparsed, write] = result.metadata.queries as { error: string }[]
    expect(unparsed.error).toContain("could not be parsed")
    expect(write.error).toBe("Batched queries must be read-only; run a write as its own sql_execute call.")
  })

  test.each([
    ["duckdb", "SELECT 9 // 2"],
    ["sqlite", "SELECT 'article' NOT GLOB 'a*'"],
    ["duckdb", "SELECT TIMESTAMPTZ '2024-02-03 00:00:00+00'"],
    ["duckdb", "SELECT * FROM items match"],
  ])("accepts %s read syntax the parser now supports: %s", async (type, query) => {
    const config = spyOn(Registry, "getConfig").mockReturnValue({ type })
    const tool = await initTool(SqlExecuteTool)
    const ask = spyOn(ctx, "ask").mockImplementation(() => Effect.die(new Error("write denied by test")))
    try {
      const result = await tool.execute({ query, warehouse: "source" }, ctx)
      expect(result.metadata.error).toBeUndefined()
      expect(ask).not.toHaveBeenCalled()
      expect(dispatch).toHaveBeenCalledTimes(1)
      expect(dispatch).toHaveBeenCalledWith(
        "sql.execute",
        expect.objectContaining({ sql: query, warehouse: "source" }),
        expect.anything(),
      )
    } finally {
      ask.mockRestore()
      config.mockRestore()
    }
  })

  test("executes parser-rejected SQL only after write approval", async () => {
    const tool = await initTool(SqlExecuteTool)
    const ask = spyOn(ctx, "ask").mockImplementation(() => Effect.void)
    try {
      await tool.execute({ query: "SELECT (" }, ctx)
      expect(ask).toHaveBeenCalledTimes(1)
      expect(dispatch).toHaveBeenCalledTimes(1)
    } finally {
      ask.mockRestore()
    }
  })

  test.each([
    "SELECT 'unclosed",
    "/* unclosed",
    "EXPLAIN ANALYZE DELETE FROM victim",
    "SELECT $tag$'--$tag$ AS a; DELETE FROM victim",
    String.raw`SELECT E'\'--' AS a) x) y; DELETE FROM victim; SELECT * FROM (SELECT * FROM (SELECT ''`,
  ])("requires write approval for parser-rejected statements: %s", async (query) => {
    const tool = await initTool(SqlExecuteTool)
    const ask = spyOn(ctx, "ask").mockImplementation(() => Effect.die(new Error("write denied by test")))
    try {
      await expect(tool.execute({ query }, ctx)).rejects.toThrow("write denied by test")
      expect(ask).toHaveBeenCalledTimes(1)
      expect(dispatch).not.toHaveBeenCalled()
      expect(precedence).not.toHaveBeenCalled()
    } finally {
      ask.mockRestore()
    }
  })

  for (const type of ["postgres", "postgresql", "sqlite"]) {
    test(`enforces read-only execution for ${type} reads without restricting approved writes`, async () => {
      dispatch.mockRestore()
      registerAll()
      const calls: { sql: string; options?: ExecuteOptions }[] = []
      const connector: Connector = {
        connect: async () => {},
        execute: async (sql, _limit, _binds, options) => {
          calls.push({ sql, options })
          return { columns: ["answer"], rows: [[42]], row_count: 1, truncated: false }
        },
        listSchemas: async () => [],
        listTables: async () => [],
        describeTable: async () => [],
        close: async () => {},
      }
      const config = spyOn(Registry, "getConfig").mockReturnValue({ type })
      const get = spyOn(Registry, "get").mockResolvedValue(connector)
      const ask = spyOn(ctx, "ask")
      try {
        const tool = await initTool(SqlExecuteTool)
        const result = await tool.execute({ query: "SELECT * FROM writing_view", warehouse: "source" }, ctx)
        expect(result.metadata.error).toBeUndefined()
        expect(calls).toHaveLength(1)
        expect(calls[0].options?.readOnly).toBe(type === "sqlite" ? undefined : true)
        expect(ask).not.toHaveBeenCalled()

        await tool.execute({ query: "INSERT INTO target VALUES (42)", warehouse: "source" }, ctx)
        expect(calls).toHaveLength(2)
        expect(calls[1].options?.readOnly).toBeUndefined()
        expect(ask).toHaveBeenCalledTimes(1)
      } finally {
        await new Promise<void>((resolve) => setImmediate(resolve))
        ask.mockRestore()
        get.mockRestore()
        config.mockRestore()
      }
    })
  }

  for (const dialect of ["mysql", undefined]) {
    test(`refuses dollar-delimited writes under read-only permission for ${dialect ?? "unknown"} dialect`, async () => {
      const config = spyOn(Registry, "getConfig").mockReturnValue(dialect ? { type: dialect } : undefined)
      const tool = await initTool(SqlExecuteTool)
      const ask = spyOn(ctx, "ask").mockImplementation(() => Effect.die(new Error("write denied by read-only analyst")))
      try {
        for (const query of ["SELECT 1; DELETE FROM t", "SELECT $x$; DELETE FROM t; $x$"]) {
          ask.mockClear()
          await expect(tool.execute({ query, warehouse: "source" }, { ...ctx, agent: "analyst" })).rejects.toThrow(
            /write denied by read-only analyst/,
          )
          expect(ask).toHaveBeenCalledTimes(1)
          expect(ask).toHaveBeenCalledWith({
            permission: "sql_execute_write",
            patterns: [query],
            always: ["*"],
            metadata: { queryType: "write", warehouse: "source", hardDenyChecked: true },
          })
          expect(dispatch).not.toHaveBeenCalled()
          expect(precedence).not.toHaveBeenCalled()
        }
      } finally {
        ask.mockRestore()
        config.mockRestore()
      }
    })
  }

  for (const [dialect, query] of [
    ["postgres", "SELECT $x$ a; b $x$"],
    ["postgres", "SELECT $$ ; DROP TABLE t $$"],
    ["postgresql", "SELECT $$ ; DROP TABLE t $$"],
    ["duckdb", "SELECT $x$ a; b $x$"],
    ["duckdb", "SELECT $$ ; DROP TABLE t $$"],
    ["snowflake", "SELECT $$ ; DROP TABLE t $$"],
  ]) {
    test(`accepts ${dialect} dollar-quoted single reads: ${query}`, async () => {
      const config = spyOn(Registry, "getConfig").mockReturnValue({ type: dialect })
      const tool = await initTool(SqlExecuteTool)
      const ask = spyOn(ctx, "ask")
      try {
        const result = await tool.execute({ query, warehouse: "source" }, ctx)
        expect(result.metadata.error).toBeUndefined()
        expect(ask).not.toHaveBeenCalled()
        expect(dispatch).toHaveBeenCalledTimes(1)
      } finally {
        ask.mockRestore()
        config.mockRestore()
      }
    })
  }

  test("VALUES and quoted write keywords remain ordinary reads", async () => {
    const tool = await initTool(SqlExecuteTool)
    const ask = spyOn(ctx, "ask")
    try {
      await tool.execute({ query: "VALUES (1)" }, ctx)
      await tool.execute({ query: "SELECT 'DELETE INTO' AS \"UPDATE\"" }, ctx)
      expect(ask).not.toHaveBeenCalled()
      expect(dispatch).toHaveBeenCalledTimes(2)
    } finally {
      ask.mockRestore()
    }
  })

  for (const query of [
    "WITH removed AS (DELETE FROM victim RETURNING *) SELECT * FROM removed",
    "SELECT 1 INTO victim",
    String.raw`SELECT E'\'--' AS a; DELETE FROM victim`,
    "SELECT $$--$$ AS a; DELETE FROM victim",
    "SELECT 1; CHECKPOINT",
  ]) {
    test(`requires write permission for query-shaped writes: ${query}`, async () => {
      const tool = await initTool(SqlExecuteTool)
      const ask = spyOn(ctx, "ask").mockImplementation(() => Effect.die(new Error("write denied by test")))
      try {
        await expect(tool.execute({ query }, ctx)).rejects.toThrow(/write denied by test/)
        expect(ask).toHaveBeenCalledTimes(1)
        expect(dispatch).not.toHaveBeenCalled()
        expect(precedence).not.toHaveBeenCalled()
      } finally {
        ask.mockRestore()
      }
    })
  }

  for (const query of [
    "SHOW TABLES",
    "DESCRIBE orders",
    "EXPLAIN SELECT 1",
    "EXPLAIN ANALYZE SELECT 1",
    "PRAGMA table_info(orders)",
    "PRAGMA storage_info('orders')",
    "PRAGMA integrity_check(orders)",
    "SELECT ';--/*' AS a",
  ]) {
    test(`accepts parser-verified reads without write permission: ${query}`, async () => {
      const tool = await initTool(SqlExecuteTool)
      const ask = spyOn(ctx, "ask")
      try {
        const result = await tool.execute({ query }, ctx)
        expect(result.metadata.error).toBeUndefined()
        expect(ask).not.toHaveBeenCalled()
        expect(dispatch).toHaveBeenCalledTimes(1)
      } finally {
        ask.mockRestore()
      }
    })
  }

  test("refuses multiple reads with a clear driver support message", async () => {
    const tool = await initTool(SqlExecuteTool)
    await expect(tool.execute({ query: "SELECT 1; SELECT 2" }, ctx)).rejects.toThrow(
      /multi-statement reads.*not supported/i,
    )
    expect(dispatch).not.toHaveBeenCalled()
    expect(precedence).not.toHaveBeenCalled()
  })
})

describe("sql_execute MongoDB commands", () => {
  test.each([
    "SELECT 1",
    "{not json",
    "[]",
    "{}",
    '{"collection":"articles","find":3}',
    '{"command":"fin","collection":"articles"}',
  ])(
    "reports a MongoDB shape error before permissions: %s",
    async (query) => {
      const config = spyOn(Registry, "getConfig").mockReturnValue({ type: "mongodb" })
      const ask = spyOn(ctx, "ask").mockImplementation(() => Effect.die(new Error("write denied by test")))
      try {
        const tool = await initTool(SqlExecuteTool)
        await expect(tool.execute({ query, warehouse: "source" }, ctx)).rejects.toThrow(/MongoDB.*JSON command/)
        expect(ask).not.toHaveBeenCalled()
        expect(dispatch).not.toHaveBeenCalled()
        expect(precedence).not.toHaveBeenCalled()
      } finally {
        ask.mockRestore()
        config.mockRestore()
      }
    },
  )

  test.each([
    [
      { collection: "articles", find: { published: true } },
      { command: "find", collection: "articles", filter: { published: true } },
    ],
    [
      { collection: "articles", aggregate: [{ $match: { published: true } }] },
      { command: "aggregate", collection: "articles", pipeline: [{ $match: { published: true } }] },
    ],
    [{ listCollections: 1 }, { command: "listCollections" }],
    [{ estimatedDocumentCount: "articles" }, { command: "estimatedDocumentCount", collection: "articles" }],
  ])("dispatches MongoDB reads in normalized form: %j", async (query, normalized) => {
    const config = spyOn(Registry, "getConfig").mockReturnValue({ type: "mongodb" })
    const ask = spyOn(ctx, "ask").mockImplementation(() => Effect.die(new Error("write denied by test")))
    try {
      const tool = await initTool(SqlExecuteTool)
      await tool.execute({ query: JSON.stringify(query), warehouse: "source" }, ctx)
      expect(ask).not.toHaveBeenCalled()
      expect(dispatch).toHaveBeenCalledTimes(1)
      expect(dispatch.mock.calls[0][0]).toBe("sql.execute")
      expect(JSON.parse((dispatch.mock.calls[0][1] as { sql: string }).sql)).toEqual(normalized)
    } finally {
      ask.mockRestore()
      config.mockRestore()
    }
  })
})

describe("sql_execute limit validation", () => {
  for (const limit of [-1, 1.5, NaN, Infinity, -Infinity]) {
    test(`rejects ${limit} before querying`, async () => {
      const tool = await initTool(SqlExecuteTool)
      await expect(tool.execute({ query: "SELECT 42", limit }, ctx)).rejects.toThrow(
        "limit must be a finite positive integer",
      )
      expect(dispatch).not.toHaveBeenCalled()
    })
  }

  test("keeps default 100 for omitted and filler limits and accepts both bounds without extra queries", async () => {
    const tool = await initTool(SqlExecuteTool)
    for (const limit of [undefined, 0, 1, 10_000]) {
      const output = await tool.execute({ query: "SELECT 42", limit }, ctx)
      expect(output.output).toBe("answer\n------\n42\n\n(1 rows)")
    }
    expect(dispatch.mock.calls).toEqual([
      ["sql.execute", { sql: "SELECT 42", warehouse: undefined, limit: 100 }, { signal: ctx.abort, sessionID: ctx.sessionID }],
      ["sql.execute", { sql: "SELECT 42", warehouse: undefined, limit: 100 }, { signal: ctx.abort, sessionID: ctx.sessionID }],
      ["sql.execute", { sql: "SELECT 42", warehouse: undefined, limit: 1 }, { signal: ctx.abort, sessionID: ctx.sessionID }],
      ["sql.execute", { sql: "SELECT 42", warehouse: undefined, limit: 10_000 }, { signal: ctx.abort, sessionID: ctx.sessionID }],
    ])
  })

  test("clamps oversized row limits before querying", async () => {
    const tool = await initTool(SqlExecuteTool)
    await tool.execute({ query: "SELECT 42", limit: 1e9 }, ctx)
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(dispatch).toHaveBeenCalledWith("sql.execute", {
      sql: "SELECT 42",
      warehouse: undefined,
      limit: 10_000,
      query_timeout_ms: undefined,
    }, { signal: ctx.abort, sessionID: ctx.sessionID })
  })
})

describe("sql_execute query timeout", () => {
  for (const query_timeout_ms of [-1, 0.5, 3_600_001, NaN, Infinity, -Infinity]) {
    test(`rejects ${query_timeout_ms} before querying`, async () => {
      const tool = await initTool(SqlExecuteTool)
      await expect(tool.execute({ query: "SELECT 42", query_timeout_ms }, ctx)).rejects.toThrow()
      expect(dispatch).not.toHaveBeenCalled()
    })
  }

  test("passes positive deadlines to the native dispatcher", async () => {
    const tool = await initTool(SqlExecuteTool)
    for (const query_timeout_ms of [1, 600_000, 3_600_000]) {
      await tool.execute({ query: "SELECT 42", warehouse: "analytics", query_timeout_ms }, ctx)
      expect(dispatch).toHaveBeenLastCalledWith("sql.execute", {
        sql: "SELECT 42",
        warehouse: "analytics",
        limit: 100,
        query_timeout_ms,
      }, { signal: ctx.abort, sessionID: ctx.sessionID })
    }
    expect(dispatch).toHaveBeenCalledTimes(3)
  })

  test("leaves omitted and filler deadlines undefined so native defaults still apply", async () => {
    const tool = await initTool(SqlExecuteTool)
    for (const query_timeout_ms of [undefined, 0, [], "", null]) {
      await tool.execute({ query: "SELECT 42", query_timeout_ms }, ctx)
      expect(dispatch).toHaveBeenLastCalledWith("sql.execute", {
        sql: "SELECT 42",
        warehouse: undefined,
        limit: 100,
        query_timeout_ms: undefined,
      }, { signal: ctx.abort, sessionID: ctx.sessionID })
    }
    expect(dispatch).toHaveBeenCalledTimes(5)
  })
})

const agents = Layer.mock(Agent.Service, {})
const it = testEffect(
  Layer.mergeAll(
    Truncate.defaultLayer,
    FSUtil.defaultLayer,
    agents,
    TestConfig.layer({ get: () => Effect.succeed({ tool_output: { max_bytes: 1024, max_lines: 2000 } }) }),
  ),
)

it.live("sql_execute uses configured limits and the real retained tool-output spill service", () =>
  Effect.gen(function* () {
    suggestion.mockReturnValue("Tip: Inspect the saved result as needed.")
    precedence.mockResolvedValue({ notice: "Routing was unavailable; ran locally.", precedence: "undetermined" })
    const cell = "😀\n".repeat(20_000)
    const rows = [[cell], ["last fetched row"]]
    dispatch.mockResolvedValue({ columns: ["value"], rows, row_count: 2, truncated: false } as never)
    const tool = yield* SqlExecuteTool
    const initialized = yield* tool.init()
    const output = yield* initialized.execute({ query: "SELECT value FROM entries", limit: 100 }, ctx)

    expect(output.output).toStartWith("Preview: 1 of 2 returned rows shown.")
    expect(output.output).toContain("…[cell clipped,")
    expect(output.output).toContain("Routing was unavailable; ran locally.")
    expect(output.output).toContain("Tip: Inspect the saved result as needed.")
    expect(Buffer.byteLength(output.output, "utf8")).toBeLessThanOrEqual(1024)
    expect(output.metadata).toMatchObject({
      rowCount: 2,
      rows_returned: 2,
      preview_rows: 1,
      row_limited: false,
      output_truncated: true,
      truncated: true,
    })
    const resultPath = output.metadata.result_path as string
    expect(path.isAbsolute(resultPath)).toBe(true)
    expect(path.dirname(resultPath)).toBe(TRUNCATION_DIR)
    expect(path.basename(resultPath)).toStartWith("tool_")
    expect(output.output).toContain(`All 2 returned rows saved to ${resultPath}`)
    const fs = yield* FSUtil.Service
    const saved = yield* fs.readFileString(resultPath)
    expect(
      saved
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual(rows.map((values) => ({ columns: ["value"], values })))
    expect(dispatch).toHaveBeenCalledTimes(1)
    yield* fs.remove(resultPath)
  }),
)

const failedSpill = testEffect(
  Layer.mergeAll(
    agents,
    Layer.mock(Truncate.Service, {
      limits: () => Effect.succeed({ maxBytes: 1024, maxLines: 2000 }),
      write: () => Effect.die(new Error("disk full")),
    }),
  ),
)

failedSpill.live("a spill service defect keeps SQL success, preview and clipping metadata", () =>
  Effect.gen(function* () {
    dispatch.mockResolvedValue({
      columns: ["value"],
      rows: [["x".repeat(20_000)]],
      row_count: 1,
      truncated: false,
    } as never)
    const tool = yield* SqlExecuteTool
    const initialized = yield* tool.init()
    const output = yield* initialized.execute({ query: "SELECT value FROM entries" }, ctx)

    expect(output.output).toStartWith("Preview: 1 of 1 returned rows shown.")
    expect(output.output).toContain("Spill failed")
    expect(output.output).toContain("…[cell clipped,")
    expect(output.metadata.error).toBeUndefined()
    expect(output.metadata.result_path).toBeUndefined()
    expect(output.metadata.output_truncated).toBe(true)
  }),
)

describe("sql_execute full text selection", () => {
  test.each([{ full_text_columns: [] }, { full_text_columns: null }, { full_text_columns: undefined }])(
    "treats full_text_columns %j like a plain query",
    async ({ full_text_columns }) => {
      const tool = await initTool(SqlExecuteTool)
      for (const limit of [undefined, 50]) {
        const plain = await tool.execute({ query: "SELECT 42", limit }, ctx)
        const output = await tool.execute({ query: "SELECT 42", full_text_columns, limit }, ctx)
        expect(output).toEqual(plain)
        expect(dispatch).toHaveBeenLastCalledWith(
          "sql.execute",
          expect.objectContaining({ sql: "SELECT 42", limit: limit ?? 100 }),
          { signal: ctx.abort, sessionID: ctx.sessionID },
        )
      }
    },
  )

  test("defaults an active full text query to 20 rows", async () => {
    const tool = await initTool(SqlExecuteTool)
    const output = await tool.execute({ query: "SELECT 42", full_text_columns: ["answer"] }, ctx)
    expect(dispatch).toHaveBeenCalledWith(
      "sql.execute",
      expect.objectContaining({ sql: "SELECT 42", limit: 20 }),
      { signal: ctx.abort, sessionID: ctx.sessionID },
    )
    expect(output.output).toContain("42")
    expect(output.output).not.toContain("clamped")
    expect(output.metadata.error).toBeUndefined()
  })

  test.each([50, 10_001])("clamps an active full text limit of %i to 20 with a result note", async (limit) => {
    const tool = await initTool(SqlExecuteTool)
    const output = await tool.execute({ query: "SELECT 42", full_text_columns: ["answer"], limit }, ctx)
    expect(dispatch).toHaveBeenCalledWith(
      "sql.execute",
      expect.objectContaining({ sql: "SELECT 42", limit: 20 }),
      { signal: ctx.abort, sessionID: ctx.sessionID },
    )
    expect(output.output).toContain("42")
    expect(output.output).toMatch(new RegExp(`Note:.*limit.*${limit}.*clamped.*20`, "i"))
    expect(output.metadata.error).toBeUndefined()
  })

  test("prioritizes named text within the preview cap without changing the executed query", async () => {
    const text = "Complete body condition.\n".repeat(3000)
    dispatch.mockResolvedValue({
      columns: ["id", "title", "body"],
      rows: [[17, "Policy title", text]],
      row_count: 1,
      truncated: false,
    } as never)
    const tool = await initTool(SqlExecuteTool)
    const output = await tool.execute(
      { query: "SELECT id, title, body FROM rules", limit: 1, full_text_columns: ["body"] },
      ctx,
    )
    expect(output.output).toContain("id | title | body")
    expect(output.output).toContain("Complete body condition.")
    expect(output.output).toMatch(/continued in (?:the )?spill/i)
    expect(Buffer.byteLength(output.output, "utf8")).toBeLessThanOrEqual(16 * 1024)
    expect(output.metadata).toMatchObject({ preview_columns: 3, output_truncated: true, truncated: true })
    expect(output.metadata.result_path).toBeDefined()
    expect(dispatch).toHaveBeenCalledWith(
      "sql.execute",
      expect.objectContaining({ sql: "SELECT id, title, body FROM rules", limit: 1 }),
      { signal: ctx.abort, sessionID: ctx.sessionID },
    )
  })

  test("notes missing full text columns and available columns while returning rows", async () => {
    const tool = await initTool(SqlExecuteTool)
    const output = await tool.execute({ query: "SELECT 42", full_text_columns: ["missing"] }, ctx)
    expect(output.output).toContain("42")
    expect(output.output).toMatch(/Note:.*missing.*available columns: answer/i)
    expect(output.metadata.error).toBeUndefined()
    expect(output.metadata.rows_returned).toBe(1)
  })

  test("describes full text behavior without advertising a literal default limit", async () => {
    const tool = await initTool(SqlExecuteTool)
    const schema = tool.jsonSchema as { properties: Record<string, { description?: string; default?: unknown }> }
    expect(schema.properties.limit.description).toContain("omit to use the default")
    expect(schema.properties.limit.description).not.toMatch(/default\s+\d+/i)
    expect(schema.properties.limit.default).toBeUndefined()
    expect(tool.description).toContain("all selected columns")
    expect(tool.description).toContain("[]")
    expect(tool.description).toContain("null")
    expect(tool.description).toContain("clamp")
    expect(tool.description).toContain("priorit")
    expect(tool.description).toContain("char_offset")
    expect(schema.properties.full_text_columns.description).toContain("max_chars")
    expect(tool.description).not.toContain("without preview or spill cuts")
  })
})

const fullText = testEffect(
  Layer.mergeAll(
    Truncate.defaultLayer,
    FSUtil.defaultLayer,
    agents,
    TestConfig.layer({ get: () => Effect.succeed({ tool_output: { max_bytes: 16 * 1024, max_lines: 2000 } }) }),
  ),
)

fullText.live("full text clips a 50 KiB named cell and retains its complete spill", () =>
  Effect.gen(function* () {
    const body = "x".repeat(50 * 1024)
    dispatch.mockResolvedValue({ columns: ["body"], rows: [[body]], row_count: 1, truncated: false } as never)
    const tool = yield* SqlExecuteTool
    const initialized = yield* tool.init()
    const output = yield* initialized.execute({ query: "SELECT body FROM rules", full_text_columns: ["body"] }, ctx)

    expect(Buffer.byteLength(output.output, "utf8")).toBeLessThanOrEqual(16 * 1024)
    expect(output.output).toMatch(/continued in (?:the )?spill/i)
    expect(output.output).toContain("char_offset")
    expect(output.output).toContain("max_chars")
    expect(output.metadata).toMatchObject({ output_truncated: true, truncated: true })
    const resultPath = output.metadata.result_path as string
    expect(path.isAbsolute(resultPath)).toBe(true)
    const fs = yield* FSUtil.Service
    const saved = yield* fs.readFileString(resultPath)
    expect(JSON.parse(saved.trimEnd())).toEqual({ columns: ["body"], values: [body] })
    yield* fs.remove(resultPath)
  }),
)

fullText.live("full text saves unclipped named cells for later recovery", () =>
  Effect.gen(function* () {
    const tool = yield* SqlExecuteTool
    const initialized = yield* tool.init()
    const output = yield* initialized.execute({ query: "SELECT 42", full_text_columns: ["answer"] }, ctx)

    expect(output.metadata).toMatchObject({ output_truncated: false, truncated: false })
    const resultPath = output.metadata.result_path as string
    expect(path.isAbsolute(resultPath)).toBe(true)
    expect(output.output).toContain(resultPath)
    expect(output.output).toContain("char_offset")
    const fs = yield* FSUtil.Service
    expect(JSON.parse((yield* fs.readFileString(resultPath)).trimEnd())).toEqual({ columns: ["answer"], values: [42] })
    yield* fs.remove(resultPath)
  }),
)

fullText.live("full text limits a connector's 40 returned rows to 20 preview rows and saves all rows", () =>
  Effect.gen(function* () {
    const rows = Array.from({ length: 40 }, (_, index) => [`entry-${index + 1}`])
    dispatch.mockResolvedValue({ columns: ["body"], rows, row_count: 40, truncated: false } as never)
    const tool = yield* SqlExecuteTool
    const initialized = yield* tool.init()
    const output = yield* initialized.execute({ query: "SELECT body FROM rules", full_text_columns: ["body"] }, ctx)

    expect(dispatch).toHaveBeenCalledWith(
      "sql.execute",
      expect.objectContaining({ sql: "SELECT body FROM rules", limit: 20 }),
      { signal: ctx.abort, sessionID: ctx.sessionID },
    )
    expect(output.metadata).toMatchObject({ rows_returned: 40, preview_rows: 20, row_limited: true, truncated: true })
    expect(output.output).toContain("entry-20")
    expect(output.output).not.toContain("entry-21")
    expect(output.output).toMatch(/(?:connector.*40.*20|40.*returned.*20|20.*40.*returned)/i)
    const resultPath = output.metadata.result_path as string
    const fs = yield* FSUtil.Service
    expect(
      (yield* fs.readFileString(resultPath))
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual(rows.map((values) => ({ columns: ["body"], values })))
    yield* fs.remove(resultPath)
  }),
)

it.live("full text includes lint and suggestion notes in the configured output budget", () =>
  Effect.gen(function* () {
    const lint = spyOn(SqlResultLint, "lintSqlResult").mockResolvedValue({
      output: "Checks:\n" + "Review this query. ".repeat(1000),
      rules: ["limit_without_order_by"],
    })
    suggestion.mockReturnValue("Tip: " + "Inspect the saved result. ".repeat(1000))
    try {
      const tool = yield* SqlExecuteTool
      const initialized = yield* tool.init()
      const output = yield* initialized.execute({ query: "SELECT 42", full_text_columns: ["answer"], limit: 50 }, ctx)

      expect(Buffer.byteLength(output.output, "utf8")).toBeLessThanOrEqual(1024)
      expect(output.metadata).toMatchObject({ output_truncated: true, truncated: true })
      expect(output.metadata.error).toBeUndefined()
      const fs = yield* FSUtil.Service
      yield* fs.remove(output.metadata.result_path as string)
    } finally {
      lint.mockRestore()
    }
  }),
)

const shortFullText = testEffect(
  Layer.mergeAll(
    Truncate.defaultLayer,
    FSUtil.defaultLayer,
    agents,
    TestConfig.layer({ get: () => Effect.succeed({ tool_output: { max_bytes: 1024, max_lines: 10 } }) }),
  ),
)

shortFullText.live("full text preserves the routing notice with a ten-line output limit", () =>
  Effect.gen(function* () {
    const notice = "Not routed through the selected workspace: routing was unavailable, so the query ran locally."
    precedence.mockResolvedValue({ notice, precedence: "undetermined" })
    suggestion.mockReturnValue("Tip: " + "Inspect the saved result. ".repeat(1000))
    const lint = spyOn(SqlResultLint, "lintSqlResult").mockResolvedValue({
      output: "Checks:\n" + "Review this query. ".repeat(1000),
      rules: ["limit_without_order_by"],
    })
    try {
      const tool = yield* SqlExecuteTool
      const initialized = yield* tool.init()
      const output = yield* initialized.execute({ query: "SELECT 42", full_text_columns: ["answer"], limit: 50 }, ctx)

      expect(output.output).toStartWith(notice)
      expect(output.output.split("\n").length).toBeLessThanOrEqual(10)
      expect(Buffer.byteLength(output.output, "utf8")).toBeLessThanOrEqual(1024)
      expect(output.metadata.precedence).toBe("undetermined")
      expect(output.metadata.error).toBeUndefined()
      expect(dispatch).toHaveBeenCalledTimes(1)
      const fs = yield* FSUtil.Service
      yield* fs.remove(output.metadata.result_path as string)
    } finally {
      lint.mockRestore()
    }
  }),
)

test("full text selection retains write permission checks", async () => {
  const tool = await initTool(SqlExecuteTool)
  const ask = spyOn(ctx, "ask").mockImplementation(() => Effect.die(new Error("write denied")))
  try {
    await expect(
      tool.execute({ query: "DELETE FROM rules RETURNING policy", limit: 1, full_text_columns: ["policy"] }, ctx),
    ).rejects.toThrow("write denied")
    expect(ask).toHaveBeenCalledTimes(1)
    expect(dispatch).not.toHaveBeenCalled()
  } finally {
    ask.mockRestore()
  }
})
