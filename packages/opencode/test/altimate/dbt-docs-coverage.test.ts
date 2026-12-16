/**
 * Tests for dbt_docs_coverage: output columns of the compiled SQL against the manifest's described
 * columns. Fixture manifests only; nothing here reaches a warehouse or a dbt project.
 */
import { describe, test, expect, beforeEach, afterEach, afterAll } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Telemetry } from "../../src/telemetry"
import { initTool } from "./tool-fixture"
import { DbtDocsCoverageTool, docsCoverage } from "../../src/altimate/tools/dbt-docs-coverage"
import { SessionID, MessageID } from "../../src/session/schema"

const inheritedTelemetry = process.env.ALTIMATE_TELEMETRY_DISABLED
beforeEach(() => {
  process.env.ALTIMATE_TELEMETRY_DISABLED = "true"
})
afterAll(async () => {
  // Drops any events the tool buffered while telemetry was disabled, so a later suite cannot flush them.
  await Telemetry.shutdown()
  if (inheritedTelemetry === undefined) delete process.env.ALTIMATE_TELEMETRY_DISABLED
  else process.env.ALTIMATE_TELEMETRY_DISABLED = inheritedTelemetry
})

const ctx = {
  sessionID: SessionID.make("ses_test"),
  messageID: MessageID.make("msg_test"),
  callID: "call_test",
  agent: "build",
  abort: AbortSignal.any([]),
  messages: [],
  metadata: () => {},
  ask: async () => {},
}

function manifest(nodes: Record<string, any>) {
  return { metadata: { adapter_type: "snowflake" }, nodes, sources: {} }
}

const orders = {
  resource_type: "model",
  name: "orders",
  unique_id: "model.shop.orders",
  description: "One row per order",
  compiled_code: "select o.id, o.customer_id, upper(o.status) as status, 1 as flag from raw.orders o",
  columns: {
    id: { name: "id", description: "Order key" },
    customer_id: { name: "customer_id", description: "   " },
    status: { name: "status", description: "Order status" },
  },
}

describe("docsCoverage", () => {
  test("splits output columns into described and missing, ignoring blank descriptions", () => {
    const r = docsCoverage(orders, "snowflake")
    expect(r.output_columns).toEqual(["id", "customer_id", "status", "flag"])
    expect(r.documented).toEqual(["id", "status"])
    expect(r.missing).toEqual(["customer_id", "flag"])
    expect(r.percent).toBe(50)
    expect(r.has_description).toBe(true)
    expect(r.source).toBe("compiled_sql")
  })

  test("matches column names case-insensitively", () => {
    const r = docsCoverage(
      { ...orders, columns: { ID: { name: "ID", description: "Order key" } }, compiled_code: "select id from t" },
      "snowflake",
    )
    expect(r.documented).toEqual(["id"])
    expect(r.missing).toEqual([])
  })

  test("a blank entry with the column's exact name is not overridden by another entry's description", () => {
    const r = docsCoverage(
      {
        ...orders,
        columns: { Foo: { name: "Foo", description: "described" }, foo: { name: "foo", description: "" } },
        compiled_code: 'select "foo" from t',
      },
      "snowflake",
    )
    expect(r.documented).toEqual([])
    expect(r.missing).toEqual(["foo"])
    expect(r.percent).toBe(0)
  })

  test("a model without a description reports it", () => {
    expect(docsCoverage({ ...orders, description: "" }, "snowflake").has_description).toBe(false)
  })

  test("select * falls back to the manifest's columns", () => {
    const r = docsCoverage({ ...orders, compiled_code: "select * from raw.orders" }, "snowflake")
    expect(r.source).toBe("manifest_columns")
    expect(r.output_columns).toEqual(["id", "customer_id", "status"])
    expect(r.missing).toEqual(["customer_id"])
  })

  test("quoted names that differ only by case are different columns", () => {
    const r = docsCoverage(
      {
        ...orders,
        compiled_code: 'select "Foo", "foo" from t',
        columns: { Foo: { name: "Foo", description: "Capital" } },
      },
      "snowflake",
    )
    expect(r.output_columns).toEqual(["Foo", "foo"])
    expect(r.documented).toEqual(["Foo"])
    expect(r.missing).toEqual(["foo"])
  })

  test("a literal asterisk in a column name is not a wildcard", () => {
    const r = docsCoverage({ ...orders, compiled_code: 'select "a*b" from t' }, "snowflake")
    expect(r.source).toBe("compiled_sql")
    expect(r.output_columns).toEqual(["a*b"])
    expect(r.missing).toEqual(["a*b"])
  })

  test("a column literally named * is that column, not a wildcard", () => {
    const r = docsCoverage({ ...orders, compiled_code: 'select "*" from t' }, "snowflake")
    expect(r.source).toBe("compiled_sql")
    expect(r.output_columns).toEqual(["*"])
    expect(r.missing).toEqual(["*"])
  })

  test.each([
    ["an expression with no alias", "select count(*) from raw.orders"],
    ["a UNION", "select id from a union all select id from b"],
    ["an arithmetic expression named by nothing", "select start_time + 1 from t"],
  ])("%s falls back to the manifest's columns", (_name, sql) => {
    const r = docsCoverage({ ...orders, compiled_code: sql }, "snowflake")
    expect(r.source).toBe("manifest_columns")
    expect(r.output_columns).toEqual(["id", "customer_id", "status"])
  })

  test("an unreadable select list with no columns in the manifest is a short error without the engine's debug text", () => {
    let message = ""
    try {
      docsCoverage({ ...orders, columns: {}, compiled_code: "select count(*) from t" }, "snowflake")
    } catch (e) {
      message = (e as Error).message
    }
    expect(message).toContain("its columns are not known")
    expect(message).not.toContain("CountFunc")
  })

  test("select * with no columns in the manifest is an error, not full coverage", () => {
    expect(() =>
      docsCoverage({ ...orders, columns: {}, compiled_code: "select * from raw.orders" }, "snowflake"),
    ).toThrow("its columns are not known")
  })

  test("a star beside named columns says that only the manifest's columns are counted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "docs-coverage-star-"))
    try {
      const path = join(dir, "manifest.json")
      const node = { ...orders, compiled_code: "select *, 1 as extra from raw.orders" }
      writeFileSync(path, JSON.stringify(manifest({ [orders.unique_id]: node })))
      const tool = await initTool(DbtDocsCoverageTool)
      const r = await tool.execute({ model: "orders", manifest_path: path }, ctx as any)
      expect(r.metadata.source).toBe("manifest_columns")
      expect(r.metadata.output_columns).toEqual(["id", "customer_id", "status"])
      expect(r.output).toContain("a column the SQL adds beside them is not")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a model without compiled SQL and without manifest columns raises not_compiled", () => {
    expect(() => docsCoverage({ ...orders, columns: {}, compiled_code: "" }, "snowflake")).toThrow("no compiled SQL")
  })

  test("a model without compiled SQL is answered from the manifest's columns", () => {
    const r = docsCoverage({ ...orders, compiled_code: "" }, "snowflake")
    expect(r.source).toBe("manifest_columns")
    expect(r.output_columns).toEqual(["id", "customer_id", "status"])
  })

  test("SQL the engine cannot parse is reported as unparseable, not as an unnamed select list", () => {
    let error: any
    try {
      docsCoverage({ ...orders, columns: {}, compiled_code: "select 1 as a,, from" }, "snowflake")
    } catch (e) {
      error = e
    }
    expect(error.reason).toBe("unparseable")
    expect(error.message).toContain("could not be parsed")
    expect(error.message).not.toContain("expression with no alias")
  })

  test("an unnamed select list keeps the select-list wording and columns_unknown", () => {
    let error: any
    try {
      docsCoverage({ ...orders, columns: {}, compiled_code: "select count(*) from t" }, "snowflake")
    } catch (e) {
      error = e
    }
    expect(error.reason).toBe("columns_unknown")
  })
})

describe("dbt_docs_coverage tool", () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "docs-coverage-"))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  test("reports coverage from a manifest file", async () => {
    const path = join(dir, "manifest.json")
    writeFileSync(path, JSON.stringify(manifest({ [orders.unique_id]: orders })))
    const tool = await initTool(DbtDocsCoverageTool)
    const r = await tool.execute({ model: "orders", manifest_path: path }, ctx as any)
    expect(r.metadata.success).toBe(true)
    expect(r.metadata.missing).toEqual(["customer_id", "flag"])
    expect(r.output).toContain("Missing descriptions: customer_id, flag")
  })

  test("an unknown model names the manifest", async () => {
    const path = join(dir, "manifest.json")
    writeFileSync(path, JSON.stringify(manifest({ [orders.unique_id]: orders })))
    const tool = await initTool(DbtDocsCoverageTool)
    const r = await tool.execute({ model: "nope", manifest_path: path }, ctx as any)
    expect(r.metadata.success).toBe(false)
    expect(r.metadata.reason).toBe("not_in_manifest")
    expect(r.metadata.error).toContain('Model "nope" not found')
    expect(r.output).toContain("not found")
  })

  test("a missing manifest says to compile", async () => {
    const tool = await initTool(DbtDocsCoverageTool)
    const r = await tool.execute({ model: "orders", manifest_path: join(dir, "absent.json") }, ctx as any)
    expect(r.metadata.success).toBe(false)
    expect(r.metadata.reason).toBe("no_manifest")
    expect(r.metadata.error).toContain("No manifest")
    expect(r.output).toContain("dbt compile")
  })

  test("a model without compiled SQL returns not_compiled instead of throwing", async () => {
    const path = join(dir, "manifest.json")
    writeFileSync(path, JSON.stringify(manifest({ [orders.unique_id]: { ...orders, columns: {}, compiled_code: "" } })))
    const tool = await initTool(DbtDocsCoverageTool)
    const r = await tool.execute({ model: "orders", manifest_path: path }, ctx as any)
    expect(r.metadata.success).toBe(false)
    expect(r.metadata.reason).toBe("not_compiled")
  })

  test("a model without compiled SQL but with manifest columns succeeds from them", async () => {
    const path = join(dir, "manifest.json")
    writeFileSync(path, JSON.stringify(manifest({ [orders.unique_id]: { ...orders, compiled_code: "" } })))
    const tool = await initTool(DbtDocsCoverageTool)
    const r = await tool.execute({ model: "orders", manifest_path: path }, ctx as any)
    expect(r.metadata.success).toBe(true)
    expect(r.metadata.source).toBe("manifest_columns")
  })

  test("a manifest that is still being written returns manifest_busy", async () => {
    const path = join(dir, "manifest.json")
    let text = '{"nodes": {"model.shop.orders": {"name": "ord'
    writeFileSync(path, text)
    const writer = setInterval(() => writeFileSync(path, (text += "x")), 40)
    try {
      const tool = await initTool(DbtDocsCoverageTool)
      const r = await tool.execute({ model: "orders", manifest_path: path }, ctx as any)
      expect(r.metadata.success).toBe(false)
      expect(r.metadata.reason).toBe("manifest_busy")
    } finally {
      clearInterval(writer)
    }
  })

  test("a damaged manifest is an error with no precondition reason", async () => {
    const path = join(dir, "manifest.json")
    writeFileSync(path, '{"nodes": {"model.shop.orders": {"name": "ord')
    const tool = await initTool(DbtDocsCoverageTool)
    const r = await tool.execute({ model: "orders", manifest_path: path }, ctx as any)
    expect(r.metadata.success).toBe(false)
    expect(r.metadata.reason).toBeUndefined()
  })

  test("a call cancelled while it waits for the manifest is cancelled, not a failed answer", async () => {
    const path = join(dir, "manifest.json")
    writeFileSync(path, '{"nodes": {"model.shop.orders": {"name": "ord')
    const call = new AbortController()
    const timer = setTimeout(() => call.abort(), 30)
    const tool = await initTool(DbtDocsCoverageTool)
    try {
      await expect(tool.execute({ model: "orders", manifest_path: path }, { ...(ctx as any), abort: call.signal })).rejects.toThrow(/abort/i)
    } finally {
      clearTimeout(timer)
    }
  })
})
