import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import * as Dippr from "../../../src/altimate/dippr/apps"

const KEY = "fixture-dippr-key-xxxx"
const seen: { auth?: string; calls: Array<{ name: string; args: unknown }> } = { calls: [] }
let server: http.Server
let url = ""

// A fake Dippr MCP server with the connector tools' answer shapes and refusals.
function fakeDippr(): Server {
  const s = new Server({ name: "fake-dippr", version: "0" }, { capabilities: { tools: {} } })
  const text = (v: unknown, isError = false) => ({
    isError,
    content: [{ type: "text" as const, text: JSON.stringify(v) }],
  })
  const open = { type: "object" as const, properties: {} }
  s.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: ["list_connectors", "connect_connector", "disconnect_connector"].map((name) => ({
      name,
      inputSchema: open,
    })),
  }))
  s.setRequestHandler(CallToolRequestSchema, async (req) => {
    const args = (req.params.arguments ?? {}) as { connector?: string; method?: string }
    seen.calls.push({ name: req.params.name, args })
    switch (req.params.name) {
      case "list_connectors":
        return text({
          connectors: [
            {
              id: "linear",
              name: "Linear",
              vendor: "Linear",
              state: "available",
              connection_status: "not_connected",
              methods: ["oauth", "api_key"],
            },
            { id: "github", name: "GitHub", vendor: "GitHub", state: "connected", connection_status: "connected" },
          ],
        })
      case "connect_connector":
        if (args.connector === "byKey")
          return text(
            {
              error: {
                code: "permission_denied",
                message: "connecting an app needs you signed in as yourself, not an API key",
                next_action: "unset DIPPR_API_KEY",
              },
            },
            true,
          )
        if (args.connector === "plainhttp")
          return text({ connector: "plainhttp", sign_in_url: "http://evil.example.com/x" })
        return text({
          connector: args.connector,
          sign_in_url: "https://acme.app.dippr.ai/connect/start?s=abc",
          expires_at: "2026-12-04T10:00:00Z",
          message_for_user: "Open this link.",
        })
      case "disconnect_connector":
        return text({ connector: args.connector, state: "not_connected" })
    }
    return text({ error: { message: "no such tool" } }, true)
  })
  return s
}

beforeAll(async () => {
  server = http.createServer(async (req, res) => {
    seen.auth = req.headers.authorization
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    await fakeDippr().connect(transport)
    await transport.handleRequest(req, res)
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`
})
afterAll(() => server.close())

describe("Dippr apps client", () => {
  test("config: env wins, and nothing is configured without both values", async () => {
    expect(await Dippr.config({ DIPPR_MCP_URL: url, DIPPR_API_KEY: KEY })).toEqual({ mcpUrl: url, apiKey: KEY })
    expect(await Dippr.config({ DIPPR_MCP_URL: " ", DIPPR_API_KEY: KEY, HOME: "/nonexistent" })).toBeUndefined()
  })

  test("lists apps with the configured bearer", async () => {
    const c = await Dippr.AppsClient.open({ mcpUrl: url, apiKey: KEY })
    try {
      const apps = await c.list()
      expect(apps.map((a) => a.id)).toEqual(["linear", "github"])
      expect(apps[0].methods).toEqual(["oauth", "api_key"])
      expect(seen.auth).toBe(`Bearer ${KEY}`)
    } finally {
      await c.close()
    }
  })

  test("connect returns the sign-in link and sends method only when given", async () => {
    const c = await Dippr.AppsClient.open({ mcpUrl: url, apiKey: KEY })
    try {
      const s = await c.connect("linear")
      expect(s.sign_in_url).toBe("https://acme.app.dippr.ai/connect/start?s=abc")
      expect(seen.calls.at(-1)).toEqual({ name: "connect_connector", args: { connector: "linear" } })
      await c.connect("linear", "api_key")
      expect(seen.calls.at(-1)).toEqual({ name: "connect_connector", args: { connector: "linear", method: "api_key" } })
    } finally {
      await c.close()
    }
  })

  test("a refusal carries its code and next step; the API-key refusal is recognised", async () => {
    const c = await Dippr.AppsClient.open({ mcpUrl: url, apiKey: KEY })
    try {
      const err = await c.connect("byKey").catch((e) => e)
      expect(err).toBeInstanceOf(Dippr.Refusal)
      expect(err.code).toBe("permission_denied")
      expect(err.nextAction).toBe("unset DIPPR_API_KEY")
      expect(err.byApiKey).toBe(true)
    } finally {
      await c.close()
    }
  })

  test("a non-https sign-in link is refused, not returned", async () => {
    const c = await Dippr.AppsClient.open({ mcpUrl: url, apiKey: KEY })
    try {
      await expect(c.connect("plainhttp")).rejects.toThrow("not https")
    } finally {
      await c.close()
    }
  })

  test("disconnect", async () => {
    const c = await Dippr.AppsClient.open({ mcpUrl: url, apiKey: KEY })
    try {
      expect(await c.disconnect("github")).toEqual({ connector: "github", state: "not_connected" })
    } finally {
      await c.close()
    }
  })

  test("a non-local plain-http MCP URL is refused before connecting", async () => {
    await expect(Dippr.AppsClient.open({ mcpUrl: "http://dippr.example.com/mcp", apiKey: KEY })).rejects.toThrow(
      "https",
    )
  })
})
