// altimate_change - new file
//
// Runs in a child process (see test/mcp/error-structured-content.test.ts) so the
// real SDK client is used: other test files mock the SDK modules process-wide.
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import {
  CallToolRequestSchema,
  CompatibilityCallToolResultSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js"
import { Effect } from "effect"
import * as McpCatalog from "../../src/mcp/catalog"

const outputSchema = {
  type: "object" as const,
  properties: { answer: { type: "string" } },
  required: ["answer"],
  additionalProperties: false,
}
type CallToolResult = { isError?: boolean; content: { type: "text"; text: string }[]; structuredContent: object }
const mismatched = { code: "forbidden", message: "not allowed" }

const results: Record<string, CallToolResult> = {
  refused: {
    isError: true,
    content: [{ type: "text", text: "Access denied." }, { type: "text", text: "Ask an admin for access." }],
    structuredContent: mismatched,
  },
  mismatched: { content: [{ type: "text", text: "{}" }], structuredContent: mismatched },
  ok: { content: [{ type: "text", text: "{}" }], structuredContent: { answer: "42" } },
  // Sent with `isError: "false"` (see below): only `isError: true` skips validation.
  legacyFalse: { content: [{ type: "text", text: "{}" }], structuredContent: { ...mismatched, legacy: true } },
}

const server = new Server({ name: "fake", version: "1" }, { capabilities: { tools: {} } })
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: Object.keys(results).map((name) => ({ name, inputSchema: { type: "object" as const }, outputSchema })),
}))
server.setRequestHandler(CallToolRequestSchema, async (request) => results[request.params.name])

const client = new Client({ name: "test", version: "1" })
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
// The SDK server rejects a non-boolean `isError`, so send a legacy-shaped result with one, as a non-SDK server could.
const send = serverTransport.send.bind(serverTransport)
serverTransport.send = (message, options) => {
  const result = (message as { result?: Record<string, unknown> & { structuredContent?: { legacy?: boolean } } }).result
  if (result?.structuredContent?.legacy) Object.assign(result, { isError: "false", toolResult: {} })
  return send(message, options)
}

try {
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  const defs = await Effect.runPromise(McpCatalog.defs(client))
  const outcomes: Record<string, unknown> = {}
  for (const def of (defs ?? []).filter((d) => d.name !== "legacyFalse")) {
    const tool = McpCatalog.convertTool(def, client)
    try {
      const value = (await tool.execute!({}, { toolCallId: def.name, messages: [] })) as {
        content: { text: string }[]
      }
      outcomes[def.name] = { ok: value.content.map((item) => item.text) }
    } catch (error) {
      outcomes[def.name] = { error: error instanceof Error ? error.message : String(error) }
    }
  }
  try {
    await client.callTool({ name: "legacyFalse", arguments: {} }, CompatibilityCallToolResultSchema)
    outcomes.legacyFalse = { ok: true }
  } catch (error) {
    outcomes.legacyFalse = { error: error instanceof Error ? error.message : String(error) }
  }
  process.stdout.write(JSON.stringify(outcomes))
} finally {
  await client.close()
  await server.close()
}
