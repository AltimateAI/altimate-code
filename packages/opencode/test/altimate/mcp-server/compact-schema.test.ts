import { expect, test } from "bun:test"
import { compactSchema, createAdapter } from "../../../src/altimate/mcp-server/adapter"

const fillers = [
  { type: "null" },
  { type: "string", const: "" },
  { minItems: 0, maxItems: 0, type: "array", items: { not: {} } },
  { type: "object", properties: {}, additionalProperties: false },
]

test("collapses optional-property filler unions but keeps nullable array members", () => {
  const schema = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {
      note: { description: "kept", anyOf: [{ type: "string" }, ...fillers] },
      cells: { type: "array", items: { anyOf: [{ type: "string" }, { type: "number" }, { type: "null" }] } },
      size: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
    },
    required: ["cells"],
    additionalProperties: false,
  }
  expect(compactSchema("none", schema) as unknown).toEqual({
    type: "object",
    properties: {
      note: { type: "string", description: "kept" },
      cells: { type: "array", items: { anyOf: [{ type: "string" }, { type: "number" }, { type: "null" }] } },
      size: { type: "integer", minimum: 0 },
    },
    required: ["cells"],
  })
  // The input is not mutated.
  expect(schema.properties.note.anyOf).toHaveLength(5)
})

test("a description table naming a missing property or a required one to drop fails loudly", () => {
  const schema = {
    type: "object",
    properties: { warehouse: { type: "string" }, check: { type: "string" } },
    required: ["warehouse", "check"],
  }
  // sql_check's table lists properties this schema lacks.
  expect(() => compactSchema("sql_check", schema)).toThrow(/has no property/)
  const names = [
    "sql",
    "columns",
    "column",
    "pattern",
    "left_sql",
    "right_sql",
    "on",
    "join",
    "left_col",
    "right_col",
    "left_warehouse",
    "right_warehouse",
    "query_timeout_ms",
  ]
  const complete = {
    type: "object",
    properties: Object.fromEntries(names.map((name) => [name, { type: "string" }])),
    required: ["left_warehouse"],
  }
  expect(() => compactSchema("sql_check", complete)).toThrow(/cannot drop required property left_warehouse/)
})

test("the sql_execute schema MCP clients get says only one of its query inputs may be given", async () => {
  const { tools, close } = await createAdapter()
  try {
    const properties = (tools.get("sql_execute")!.jsonSchema as any).properties
    expect(properties.query.description).toContain("only one of query, query_from and queries")
  } finally {
    await close()
  }
})
