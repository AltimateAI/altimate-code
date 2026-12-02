import { describe, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import path from "node:path"
import { createDispatcherRunner } from "../../src/altimate/review/runner"
import { tmpdir } from "../fixture/fixture"

describe("declaredUniqueKeys", () => {
  test("a model-level unique test that names its column in kwargs counts as a declared key", async () => {
    await using tmp = await tmpdir()
    const manifestPath = path.join(tmp.path, "manifest.json")
    const model = "model.demo.orders"
    writeFileSync(
      manifestPath,
      JSON.stringify({
        metadata: { adapter_type: "duckdb" },
        nodes: {
          [model]: { resource_type: "model", name: "orders", depends_on: { nodes: [] }, columns: {} },
          "test.demo.unique_orders_id": {
            resource_type: "test",
            attached_node: model,
            column_name: "id",
            test_metadata: { name: "unique", kwargs: { column_name: "id" } },
          },
          "test.demo.unique_orders_key": {
            resource_type: "test",
            attached_node: model,
            column_name: null,
            test_metadata: { name: "unique", kwargs: { column_name: "order_key", model: "{{ ref('orders') }}" } },
          },
        },
        sources: {},
      }),
    )
    const runner = createDispatcherRunner({ manifestPath })
    expect(await runner.declaredUniqueKeys?.("orders")).toEqual([["id"], ["order_key"]])
  })
})

describe("engine faults on calls that do not parse SQL", () => {
  test("a lexical-scan fault whose text looks like a parse error is recorded, while an SQL parse error still abstains", async () => {
    const { spyOn } = await import("bun:test")
    const { Dispatcher } = await import("../../src/altimate/native")
    await using tmp = await tmpdir()
    const manifestPath = path.join(tmp.path, "manifest.json")
    writeFileSync(manifestPath, JSON.stringify({ metadata: { adapter_type: "duckdb" }, nodes: {}, sources: {} }))
    const spy = spyOn(Dispatcher, "call").mockImplementation((async (method: string) => {
      if (method === "altimate_core.review_lexical_scan") return { success: false, error: "JSON Parse error: Unexpected token" }
      // A shape core's SQL parser emits (a generic "syntax error at or near" is not one).
      if (method === "altimate_core.grade") return { success: false, error: "sql parser error: Expected: end of statement, found: QUALIFY" }
      return { success: true, data: {} }
    }) as any)
    try {
      const runner = createDispatcherRunner({ manifestPath })
      expect(await runner.lexicalScan?.(["select 1"])).toEqual([])
      await runner.grade("select 1 qualify x", "duckdb")
      const failed = (runner.failures?.() ?? []).map((f) => f.method)
      expect(failed).toContain("lexicalScan")
      expect(failed).not.toContain("grade")
    } finally {
      spy.mockRestore()
    }
  })
})

describe("detectPii", () => {
  test("runs the check in the project dialect, sharing the quality lane's call", async () => {
    const { spyOn } = await import("bun:test")
    const { Dispatcher } = await import("../../src/altimate/native")
    await using tmp = await tmpdir()
    const manifestPath = path.join(tmp.path, "manifest.json")
    writeFileSync(manifestPath, JSON.stringify({ metadata: { adapter_type: "duckdb" }, nodes: {}, sources: {} }))
    const calls: any[] = []
    const spy = spyOn(Dispatcher, "call").mockImplementation((async (method: string, params: any) => {
      if (method === "altimate_core.check") calls.push(params)
      return { success: true, data: {} }
    }) as any)
    try {
      const runner = createDispatcherRunner({ manifestPath })
      await runner.check("select 1", "bigquery")
      await runner.detectPii("select 1", "bigquery")
      expect(calls).toHaveLength(1)
      expect(calls[0].schema_context?.dialect).toBe("bigquery")
    } finally {
      spy.mockRestore()
    }
  })
})
