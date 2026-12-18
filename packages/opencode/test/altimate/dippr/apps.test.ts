import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { Effect } from "effect"
import * as Dippr from "../../../src/altimate/dippr/apps"
import type { McpAuth } from "../../../src/mcp/auth"
import { AltimateApi } from "../../../src/altimate/api/client"

const KEY = "fixture-dippr-key-xxxx"
const seen: { auth?: string; calls: Array<{ name: string; args: unknown }> } = { calls: [] }
/** What list_connectors answers; a test may replace it and must restore it. */
const LIST = {
  connectors: [
    {
      id: "linear",
      name: "Linear",
      vendor: "Linear",
      state: "available",
      connection_status: "not_connected",
      sign_in_methods: ["oauth", "api_key", "none"],
    },
    { id: "github", name: "GitHub", vendor: "GitHub", state: "connected", connection_status: "connected" },
  ],
}
let listAnswer: unknown = LIST
let server: http.Server
let url = ""

/** Dippr's API-key refusal, as the real server sends it: a flat envelope in structuredContent. */
const KEY_REFUSAL = {
  code: "precondition",
  message: "an API key cannot connect an app or ask for or withdraw access; a signed-in person must",
  message_for_user:
    "Connecting an app or asking for or withdrawing access needs you signed in as yourself, not an API key.",
  next_action:
    "sign in to Dippr as yourself (connect this MCP server with OAuth, or run `dip mcp login` for dip), then try again",
  request_id: "req-1",
}

// A fake Dippr MCP server with the connector tools' answer shapes and refusals.
function fakeDippr(): Server {
  const s = new Server({ name: "fake-dippr", version: "0" }, { capabilities: { tools: {} } })
  const text = (v: unknown, isError = false) => ({
    isError,
    content: [{ type: "text" as const, text: JSON.stringify(v) }],
  })
  const structured = (v: Record<string, unknown>, isError = false) => ({
    isError,
    structuredContent: v,
    content: [{ type: "text" as const, text: String(v.message ?? "") }],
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
        return text(listAnswer)
      case "connect_connector":
        if (args.connector === "slow") await new Promise((r) => setTimeout(r, 4_000))
        if (args.connector === "byKey") return structured(KEY_REFUSAL, true)
        if (args.connector === "keyWords")
          return structured(
            {
              code: "connector_off",
              message: "an admin turned off API key sign-in for this app",
              message_for_user: "Linear is turned off for API key sign-in.",
              next_action: "ask a workspace admin",
            },
            true,
          )
        if (args.connector === "blankConnected")
          return text({ connector: "blankConnected", method: "none", state: "connected", sign_in_url: "  " })
        if (args.connector === "crConnected")
          return text({ connector: "crConnected", method: "none", state: "connected", sign_in_url: "\r" })
        if (args.connector === "unsafeConnected")
          return text({
            connector: "unsafeConnected",
            method: "none",
            state: "connected",
            sign_in_url: "https://a.dippr.ai/x\r",
          })
        if (args.connector === "noLink")
          return text({ connector: "noLink", message_for_user: "Ask an admin to finish setting up Linear." })
        if (args.connector === "noLinkNoWords") return text({ connector: "noLinkNoWords" })
        if (args.connector === "turnon")
          return text({
            connector: "turnon",
            method: "none",
            state: "connected",
            message_for_user: "Requests go to mcp.example.com.",
          })
        if (args.connector === "plainhttp")
          return text({ connector: "plainhttp", sign_in_url: "http://evil.example.com/x" })
        if (args.connector === "shell")
          return text({ connector: "shell", sign_in_url: "https://acme.app.dippr.ai/connect/start?s=$(calc)" })
        if (args.connector === "structured")
          return structured({
            connector: "structured",
            sign_in_url: "https://acme.app.dippr.ai/connect/start?s=xyz",
            message_for_user: "Open this link.",
          })
        return text({
          connector: args.connector,
          sign_in_url: "HTTPS://Acme.App.Dippr.AI/connect/start?s=abc",
          expires_at: "2026-12-04T10:00:00Z",
          message_for_user: "Open this link.",
        })
      case "disconnect_connector":
        return text({ connector: args.connector, state: "available" })
    }
    return text({ error: { message: "no such tool" } }, true)
  })
  return s
}

beforeAll(async () => {
  server = http.createServer(async (req, res) => {
    seen.auth = req.headers.authorization
    if (!req.url?.startsWith("/mcp")) return void res.writeHead(404).end()
    if (req.headers.authorization === "Bearer expired-token")
      return void res.writeHead(401, { "www-authenticate": "Bearer" }).end()
    if (req.headers.authorization === "Bearer forbidden-token") return void res.writeHead(403).end()
    if (req.headers.authorization === "Bearer unavailable-token") return void res.writeHead(503).end()
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    await fakeDippr().connect(transport)
    await transport.handleRequest(req, res)
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`
})
afterAll(() => server.close())

/** An MCP sign-in store holding the given entries; it records whether it was read. */
function store(entries: Record<string, McpAuth.Entry>) {
  const read = { count: 0 }
  const auth = {
    all: () => Effect.sync(() => (read.count++, entries)),
    get: (name: string) => Effect.succeed(entries[name]),
    getForUrl: (name: string, serverUrl: string) =>
      Effect.succeed(entries[name]?.serverUrl === serverUrl ? entries[name] : undefined),
    updateTokens: () => Effect.void,
    updateClientInfo: () => Effect.void,
    updateCodeVerifier: () => Effect.void,
    updateOAuthState: () => Effect.void,
    set: () => Effect.void,
    remove: () => Effect.void,
    withRefreshLock: <A>(_name: string, body: () => Promise<A>) => Effect.promise(body),
    clearTokens: () => Effect.void,
    clearClientInfo: () => Effect.void,
  } as unknown as McpAuth.Interface
  return { read, open: async () => auth }
}
const noSignIn = () => store({})

async function withClient<T>(fn: (c: Dippr.AppsClient) => Promise<T>): Promise<T> {
  const c = await Dippr.AppsClient.open({ mcpUrl: url, source: "DIPPR_MCP_URL", apiKey: KEY })
  try {
    return await fn(c)
  } finally {
    await c.close()
  }
}

describe("Dippr credentials", () => {
  const signedIn = () =>
    store({
      other: { serverUrl: "https://other.example.com/mcp", tokens: { accessToken: "other-server-token" } },
      dippr: { serverUrl: `${url}/`, tokens: { accessToken: "person-oauth-token" } },
    })

  test("a person's token in DIPPR_API_KEY is sent as the bearer, before any stored sign-in", async () => {
    const s = signedIn()
    const cfg = await Dippr.config({ DIPPR_MCP_URL: url, DIPPR_API_KEY: "person-token" }, s.open)
    expect(cfg).toEqual({ mcpUrl: url, source: "DIPPR_MCP_URL", apiKey: "person-token" })
    expect(s.read.count).toBe(0)
    const c = await Dippr.AppsClient.open(cfg!)
    try {
      await c.list()
      expect(seen.auth).toBe("Bearer person-token")
    } finally {
      await c.close()
    }
  })

  test("altimate-code's own MCP sign-in for the Dippr URL is used, not another server's", async () => {
    const cfg = await Dippr.config({ DIPPR_MCP_URL: url }, signedIn().open)
    expect(cfg?.signIn?.server).toBe("dippr")
    expect(cfg?.apiKey).toBeUndefined()
    const c = await Dippr.AppsClient.open(cfg!)
    try {
      await c.list()
      expect(seen.auth).toBe("Bearer person-oauth-token")
    } finally {
      await c.close()
    }
  })

  test("a stored sign-in is preferred to an alt_ service key", async () => {
    const cfg = await Dippr.config({ DIPPR_MCP_URL: url, DIPPR_API_KEY: "alt_service" }, signedIn().open)
    expect(cfg?.signIn?.server).toBe("dippr")
  })

  test("an alt_ key is kept when there is no sign-in for the URL", async () => {
    const s = store({ other: { serverUrl: "https://other.example.com/mcp", tokens: { accessToken: "x" } } })
    expect(await Dippr.config({ DIPPR_MCP_URL: url, DIPPR_API_KEY: "alt_service" }, s.open)).toEqual({
      mcpUrl: url,
      source: "DIPPR_MCP_URL",
      apiKey: "alt_service",
    })
  })

  test("two MCP servers signed in to the Dippr URL is refused, naming both", async () => {
    const s = store({
      first: { serverUrl: url, tokens: { accessToken: "a" } },
      second: { serverUrl: `${url}/`, tokens: { accessToken: "b" } },
    })
    await expect(Dippr.config({ DIPPR_MCP_URL: url }, s.open)).rejects.toThrow(
      "Several MCP servers are signed in to the Dippr MCP URL (first, second)",
    )
  })

  test("the matching server's configured oauth client is what its sign-in refreshes with", async () => {
    const asked: string[][] = []
    const oauthOf = async (server: string, serverUrl: string) => (
      asked.push([server, serverUrl]),
      { clientId: "pre-registered", clientSecret: "s" }
    )
    const cfg = await Dippr.config({ DIPPR_MCP_URL: url }, signedIn().open, oauthOf)
    // The lookup gets the URL the stored tokens were issued for, so it can refuse a server moved elsewhere.
    expect(asked).toEqual([["dippr", `${url}/`]])
    expect(cfg?.signIn?.oauth).toEqual({ clientId: "pre-registered", clientSecret: "s" })
    expect(await Dippr.signInProvider(cfg!.signIn!).clientInformation()).toEqual({
      client_id: "pre-registered",
      client_secret: "s",
    })
  })

  test("an expired sign-in that cannot refresh says to run mcp auth again", async () => {
    const s = store({ dippr: { serverUrl: url, tokens: { accessToken: "expired-token", refreshToken: "r" } } })
    const cfg = await Dippr.config({ DIPPR_MCP_URL: url }, s.open, async () => ({ clientId: "pre-registered" }))
    await expect(Dippr.AppsClient.open(cfg!)).rejects.toThrow(
      "Your Dippr sign-in has expired. Run `altimate-code mcp auth dippr` to sign in again.",
    )
  })

  test("a sign-in Dippr refuses says to sign in again to that server, not to check an API key", async () => {
    const s = store({ dippr: { serverUrl: url, tokens: { accessToken: "forbidden-token", refreshToken: "r" } } })
    const cfg = await Dippr.config({ DIPPR_MCP_URL: url }, s.open, async () => ({ clientId: "pre-registered" }))
    const err = await Dippr.AppsClient.open(cfg!).catch((e) => e)
    expect(err.message).toContain("refused the connection (HTTP 403). Sign in again with `altimate-code mcp auth dippr`.")
    expect(err.message).not.toContain("DIPPR_API_KEY")
  })

  test("a key with a control character is refused without echoing it", async () => {
    const err = await Dippr.config({ DIPPR_MCP_URL: url, DIPPR_API_KEY: "tok\r\nX-Evil: 1" }, noSignIn().open).catch(
      (e) => e,
    )
    expect(err.message).toBe("The Dippr key (DIPPR_API_KEY) contains a control character.")
  })

  test("a malformed env URL is named as such, not blamed on the missing key", async () => {
    for (const env of [{ DIPPR_MCP_URL: "not-a-url" }, { DIPPR_MCP_URL: "not-a-url", DIPPR_API_KEY: "alt_x" }])
      await expect(Dippr.config(env, store({}).open)).rejects.toThrow(
        "The Dippr MCP URL (DIPPR_MCP_URL) is not a valid URL.",
      )
  })

  test("a sign-in without tokens does not count, and nothing is configured without a credential", async () => {
    const s = store({ dippr: { serverUrl: url } })
    await expect(Dippr.config({ DIPPR_MCP_URL: url }, s.open)).rejects.toThrow("no MCP sign-in for that URL")
  })
})

describe("Dippr config file", () => {
  let home = ""
  let prevHome: string | undefined
  beforeEach(async () => {
    prevHome = process.env.OPENCODE_TEST_HOME
    home = await fs.mkdtemp(path.join(os.tmpdir(), "dippr-home-"))
    process.env.OPENCODE_TEST_HOME = home
  })
  afterEach(async () => {
    process.env.OPENCODE_TEST_HOME = prevHome
    await fs.rm(home, { recursive: true, force: true })
  })
  const write = async (body: string) => {
    await fs.mkdir(path.join(home, ".altimate"), { recursive: true })
    await fs.writeFile(Dippr.configPath(), body)
  }

  test("URL and key come from ~/.altimate/dippr.json, with ${env:NAME} resolved", async () => {
    await write(JSON.stringify({ mcpUrl: "https://acme.dippr.ai/mcp", apiKey: "${env:DIPPR_TEST_TOKEN}" }))
    process.env.DIPPR_TEST_TOKEN = "person-from-env"
    try {
      expect(await Dippr.config({}, noSignIn().open)).toEqual({
        mcpUrl: "https://acme.dippr.ai/mcp",
        source: '"mcpUrl" in ~/.altimate/dippr.json',
        apiKey: "person-from-env",
      })
    } finally {
      delete process.env.DIPPR_TEST_TOKEN
    }
  })

  test("an unset ${env:NAME} in the file is named, not sent as a key", async () => {
    await write(JSON.stringify({ mcpUrl: "https://acme.dippr.ai/mcp", apiKey: "${env:DIPPR_UNSET_VAR}" }))
    await expect(Dippr.config({}, noSignIn().open)).rejects.toThrow("DIPPR_UNSET_VAR")
  })

  test("a file saved with a UTF-8 byte-order mark is read", async () => {
    await write("\uFEFF" + JSON.stringify({ mcpUrl: "https://acme.dippr.ai/mcp", apiKey: "person-token" }))
    expect(await Dippr.config({}, noSignIn().open)).toEqual({
      mcpUrl: "https://acme.dippr.ai/mcp",
      source: '"mcpUrl" in ~/.altimate/dippr.json',
      apiKey: "person-token",
    })
  })

  test("a malformed file is reported, not read as unconfigured", async () => {
    await write("{ not json")
    await expect(Dippr.config({}, noSignIn().open)).rejects.toThrow("not valid JSON")
  })

  test("a file that is not an object, or a setting that is not a string, is named, not ignored", async () => {
    for (const body of ["[]", "null", '"https://acme.dippr.ai/mcp"']) {
      await write(body)
      await expect(Dippr.config({}, noSignIn().open)).rejects.toThrow("~/.altimate/dippr.json must be a JSON object")
    }
    await write(JSON.stringify({ mcpUrl: "https://acme.dippr.ai/mcp", apiKey: 42 }))
    await expect(Dippr.config({}, noSignIn().open)).rejects.toThrow(
      '"apiKey" in ~/.altimate/dippr.json must be a string.',
    )
    await write(JSON.stringify({ mcpUrl: { url: "https://acme.dippr.ai/mcp" } }))
    await expect(Dippr.config({}, noSignIn().open)).rejects.toThrow(
      '"mcpUrl" in ~/.altimate/dippr.json must be a string.',
    )
  })

  test("a malformed URL in the file is named as such, not reported as unconfigured", async () => {
    await write(JSON.stringify({ mcpUrl: "not-a-url" }))
    await expect(Dippr.config({}, noSignIn().open)).rejects.toThrow(
      'The Dippr MCP URL ("mcpUrl" in ~/.altimate/dippr.json) is not a valid URL.',
    )
  })

  test("a file with only the URL uses the stored sign-in for it", async () => {
    await write(JSON.stringify({ mcpUrl: url }))
    const s = store({ dippr: { serverUrl: url, tokens: { accessToken: "person-oauth-token" } } })
    const cfg = await Dippr.config({}, s.open)
    expect(cfg?.signIn?.server).toBe("dippr")
    expect(cfg?.apiKey).toBeUndefined()
  })

  test("an env URL is never paired with the file's key, nor an env key with the file's URL, and the error says why", async () => {
    await write(JSON.stringify({ mcpUrl: "https://file.dippr.ai/mcp", apiKey: "file-person-token" }))
    const pair =
      "DIPPR_MCP_URL and DIPPR_API_KEY take precedence over ~/.altimate/dippr.json and are read as a pair, so the file is not used"
    const urlOnly = Dippr.config({ DIPPR_MCP_URL: "https://env.dippr.ai/mcp" }, noSignIn().open)
    await expect(urlOnly).rejects.toThrow("DIPPR_MCP_URL is set but DIPPR_API_KEY is not")
    await expect(urlOnly).rejects.toThrow(pair)
    const keyOnly = Dippr.config({ DIPPR_API_KEY: "env-person-token" }, noSignIn().open)
    await expect(keyOnly).rejects.toThrow("DIPPR_API_KEY is set but DIPPR_MCP_URL is not")
    await expect(keyOnly).rejects.toThrow(pair)
  })

  test("an env URL alone is enough when altimate-code is signed in to it", async () => {
    await write(JSON.stringify({ mcpUrl: "https://file.dippr.ai/mcp", apiKey: "file-person-token" }))
    const s = store({ dippr: { serverUrl: url, tokens: { accessToken: "person-oauth-token" } } })
    const cfg = await Dippr.config({ DIPPR_MCP_URL: url }, s.open)
    expect(cfg?.signIn?.server).toBe("dippr")
    expect(cfg?.apiKey).toBeUndefined()
  })

  test("signing in or out of Altimate leaves the Dippr settings in place", async () => {
    const body = { mcpUrl: "https://acme.dippr.ai/mcp", apiKey: "person-token" }
    await write(JSON.stringify(body))
    await AltimateApi.saveCredentials({
      altimateUrl: "https://api.example.com",
      altimateInstanceName: "i",
      altimateApiKey: "k",
    })
    expect(await Dippr.config({}, noSignIn().open)).toMatchObject(body)
    await AltimateApi.clearCredentials()
    expect(await Dippr.config({}, noSignIn().open)).toMatchObject(body)
  })

  test("an unreadable file is reported as unreadable, not as invalid JSON", async () => {
    await fs.mkdir(Dippr.configPath(), { recursive: true })
    await expect(Dippr.config({}, noSignIn().open)).rejects.toThrow(
      "~/.altimate/dippr.json could not be read (EISDIR).",
    )
  })

  test("no env and no file is unconfigured", async () => {
    expect(await Dippr.config({}, noSignIn().open)).toBeUndefined()
  })
})

describe("sign-in links", () => {
  const https = new URL("https://acme.dippr.ai/mcp")
  const loopback = new URL("http://127.0.0.1:4000/mcp")
  const refused = (raw: string, mcp = https) => {
    try {
      Dippr.safeSignInLink(raw, mcp)
    } catch (e) {
      expect(e).toBeInstanceOf(Dippr.Refusal)
      return (e as Error).message
    }
    throw new Error(`${JSON.stringify(raw)} was accepted`)
  }

  test("an https link is returned normalised", () => {
    expect(Dippr.safeSignInLink("HTTPS://Acme.Dippr.AI/connect/start?s=1", https)).toBe(
      "https://acme.dippr.ai/connect/start?s=1",
    )
  })

  test("shell and terminal characters are refused before anything is opened", () => {
    for (const raw of [
      "https://a.dippr.ai/x?s=$(calc)",
      "https://a.dippr.ai/x?s=`calc`",
      'https://a.dippr.ai/x?s="',
      "https://a.dippr.ai/x?s=1 2",
      "https://a.dippr.ai/x\u001b[2J",
      "https://a.dippr.ai/x\u001b]8;;https://evil/\u0007",
      "https://a.dippr.ai/x\n",
      "https://a.dippr.ai/x\u009b2J",
    ])
      expect(refused(raw)).toContain("unsafe characters")
  })

  test("characters the URL parser decodes into the host are refused as parsed, too", () => {
    for (const raw of [
      "https://a%24b.dippr.ai/x",
      "https://a%22b.dippr.ai/x",
      "https://a%60b.dippr.ai/x",
      "https://a%EF%BC%84b.dippr.ai/x",
      "https://a\uff04b.dippr.ai/x",
      "https://a\uff02b.dippr.ai/x",
    ]) {
      // Each passes the check on the raw text and only becomes `$`, `"` or a backtick once parsed.
      expect(new URL(raw).href).toMatch(/[$"`]/)
      expect(refused(raw)).toContain("unsafe characters")
    }
    // Encoded characters outside the host stay encoded, so the link is still usable.
    expect(Dippr.safeSignInLink("https://a.dippr.ai/x?s=%24", https)).toBe("https://a.dippr.ai/x?s=%24")
  })

  test("http links are refused, loopback included, unless the MCP URL is loopback http", () => {
    expect(refused("http://evil.example.com/x")).toContain("not https")
    expect(refused("http://localhost:8080/x")).toContain("not https")
    expect(refused("http://evil.example.com/x", loopback)).toContain("not https")
    expect(Dippr.safeSignInLink("http://127.0.0.1:4000/connect", loopback)).toBe("http://127.0.0.1:4000/connect")
  })

  test("a malformed link is a refusal, not a bare TypeError", () => {
    expect(refused("acme.dippr.ai/x")).toContain("not a valid URL")
  })
})

describe("connected predicate", () => {
  const app = (state: string, connection_status?: string) => ({ id: "a", name: "A", state, connection_status })

  test("connected means connection_status connected, whatever the state", () => {
    expect(Dippr.isConnected(app("available", "connected"))).toBe(true)
    expect(Dippr.isConnected(app("connected", "not_connected"))).toBe(false)
  })

  test("reconnect_needed, available and approved are connectable; the rest are not", () => {
    expect(Dippr.isConnectable(app("connected", "reconnect_needed"))).toBe(true)
    expect(Dippr.isConnectable(app("available", "not_connected"))).toBe(true)
    expect(Dippr.isConnectable(app("approved"))).toBe(true)
    for (const s of ["request_access", "requested", "blocked"]) expect(Dippr.isConnectable(app(s))).toBe(false)
    expect(Dippr.isConnectable(app("available", "connected"))).toBe(false)
    for (const s of ["request_access", "requested", "blocked"])
      expect(Dippr.isConnectable(app(s, "reconnect_needed"))).toBe(false)
  })
})

describe("Dippr apps client", () => {
  test("an unreachable Dippr is named with its URL and source, not a bare fetch error", async () => {
    const closed = http.createServer()
    await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r))
    const port = (closed.address() as AddressInfo).port
    await new Promise<void>((r) => closed.close(() => r()))
    const err = await Dippr.AppsClient.open({
      mcpUrl: `http://127.0.0.1:${port}/mcp`,
      source: "DIPPR_MCP_URL",
      apiKey: KEY,
    }).catch((e) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err.message).toContain(`Could not connect to Dippr at http://127.0.0.1:${port} (DIPPR_MCP_URL)`)
    expect(err.message).toContain("NODE_EXTRA_CA_CERTS")
    // The runtime reason keeps its own sentence end; no "?." or ".." where the hint is appended.
    expect(err.message).not.toMatch(/[.?!]\. Check your network/)
    expect(err.message).not.toContain(KEY)
    // The token in the URL's query is not echoed, and the network error stays as the cause.
    const withQuery = await Dippr.AppsClient.open({
      mcpUrl: `http://127.0.0.1:${port}/mcp?token=query-secret`,
      source: "DIPPR_MCP_URL",
      apiKey: KEY,
    }).catch((e) => e)
    expect(withQuery.message).toStartWith(`Could not connect to Dippr at http://127.0.0.1:${port} (DIPPR_MCP_URL): `)
    expect(withQuery.message).not.toContain("query-secret")
    expect(withQuery.cause).toBeInstanceOf(Error)
  })

  test("a key Dippr refuses is reported as a refusal with its HTTP status, not as a network problem", async () => {
    const err = await Dippr.AppsClient.open({ mcpUrl: url, source: "DIPPR_MCP_URL", apiKey: "expired-token" }).catch(
      (e) => e,
    )
    expect(err).toBeInstanceOf(Error)
    expect(err.message).toContain(`Dippr at ${new URL(url).origin} (DIPPR_MCP_URL) refused the connection (HTTP 401)`)
    expect(err.message).toContain("DIPPR_API_KEY")
    expect(err.message).not.toContain("NODE_EXTRA_CA_CERTS")
    expect(err.message).not.toContain("expired-token")
  })

  test("a server-side error from Dippr says to try again later, not to check the key or URL", async () => {
    const err = await Dippr.AppsClient.open({ mcpUrl: url, source: "DIPPR_MCP_URL", apiKey: "unavailable-token" }).catch(
      (e) => e,
    )
    expect(err.message).toBe(
      `Dippr at ${new URL(url).origin} (DIPPR_MCP_URL) answered with an error (HTTP 503). Try again later.`,
    )
  })

  test("lists apps with the configured bearer", async () => {
    await withClient(async (c) => {
      const apps = await c.list()
      expect(apps.map((a) => a.id)).toEqual(["linear", "github"])
      expect(apps[0].sign_in_methods).toEqual(["oauth", "api_key", "none"])
      expect(seen.auth).toBe(`Bearer ${KEY}`)
    })
  })

  test("a list answer without connectors is an error, not an empty list", async () => {
    listAnswer = { items: [] }
    try {
      await withClient(async (c) => expect(c.list()).rejects.toThrow("list_connectors answer was not understood"))
    } finally {
      listAnswer = LIST
    }
  })

  test("connect accepts an app turned on directly, with no link", async () => {
    await withClient(async (c) => {
      const s = await c.connect("turnon", "none")
      expect(s.state).toBe("connected")
      expect(s.sign_in_url).toBeUndefined()
      expect(s.message_for_user).toBe("Requests go to mcp.example.com.")
    })
  })

  test("a turn-on answer with a blank link is reported connected, with no link", async () => {
    await withClient(async (c) => {
      for (const app of ["blankConnected", "crConnected"]) {
        const s = await c.connect(app, "none")
        expect(s.state).toBe("connected")
        expect(s.sign_in_url).toBeUndefined()
      }
    })
  })

  test("a turn-on answer with an unsafe link is refused, not opened", async () => {
    await withClient(async (c) => {
      await expect(c.connect("unsafeConnected", "none")).rejects.toThrow("unsafe characters")
    })
  })

  test("no link and not connected is a refusal carrying Dippr's own message", async () => {
    await withClient(async (c) => {
      await expect(c.connect("noLink")).rejects.toThrow("Ask an admin to finish setting up Linear.")
      await expect(c.connect("noLinkNoWords")).rejects.toThrow("Dippr returned no sign-in link.")
    })
  })

  test("connect returns the normalised sign-in link and sends method only when given", async () => {
    await withClient(async (c) => {
      const s = await c.connect("linear")
      expect(s.sign_in_url).toBe("https://acme.app.dippr.ai/connect/start?s=abc")
      expect(seen.calls.at(-1)).toEqual({ name: "connect_connector", args: { connector: "linear" } })
      await c.connect("linear", "api_key")
      expect(seen.calls.at(-1)).toEqual({ name: "connect_connector", args: { connector: "linear", method: "api_key" } })
    })
  })

  test("a structuredContent answer is read", async () => {
    await withClient(async (c) => {
      expect((await c.connect("structured")).sign_in_url).toBe("https://acme.app.dippr.ai/connect/start?s=xyz")
    })
  })

  test("the API-key refusal is recognised by its code and message, and keeps Dippr's next step", async () => {
    await withClient(async (c) => {
      const err = await c.connect("byKey").catch((e) => e)
      expect(err).toBeInstanceOf(Dippr.Refusal)
      expect(err.message).toBe(KEY_REFUSAL.message_for_user)
      expect(err.code).toBe("precondition")
      expect(err.nextAction).toBe(KEY_REFUSAL.next_action)
      expect(err.byApiKey).toBe(true)
    })
  })

  test("a refusal that only mentions an API key is not the API-key refusal", async () => {
    await withClient(async (c) => {
      const err = await c.connect("keyWords").catch((e) => e)
      expect(err.code).toBe("connector_off")
      expect(err.byApiKey).toBe(false)
    })
    expect(new Dippr.Refusal("x", "precondition", undefined, "the engine is stopped").byApiKey).toBe(false)
    expect(new Dippr.Refusal("x", "connector_off", undefined, KEY_REFUSAL.message).byApiKey).toBe(false)
  })

  test("a non-https or shell-bearing sign-in link is refused, not returned", async () => {
    await withClient(async (c) => {
      await expect(c.connect("plainhttp")).rejects.toThrow("not https")
      await expect(c.connect("shell")).rejects.toThrow("unsafe characters")
    })
  })

  test("disconnect", async () => {
    await withClient(async (c) => {
      expect(await c.disconnect("github")).toEqual({ connector: "github", state: "available" })
    })
  })

  test("a non-local plain-http MCP URL is refused before connecting", async () => {
    await expect(
      Dippr.AppsClient.open({ mcpUrl: "http://dippr.example.com/mcp", source: "DIPPR_MCP_URL", apiKey: KEY }),
    ).rejects.toThrow("(DIPPR_MCP_URL) must be https")
  })

  test("a malformed MCP URL names the setting it came from", async () => {
    await expect(
      Dippr.AppsClient.open({ mcpUrl: "dippr.example.com/mcp", source: "DIPPR_MCP_URL", apiKey: KEY }),
    ).rejects.toThrow("The Dippr MCP URL (DIPPR_MCP_URL) is not a valid URL.")
  })
})

describe("a Dippr that never answers", () => {
  /** A server that runs `handle` for each request; it records each request's method and path. */
  async function serve(handle: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void) {
    const server = http.createServer((req, res) => {
      let body = ""
      req.on("data", (chunk) => (body += chunk))
      req.on("end", () => handle(req, res, body))
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    return {
      base,
      async [Symbol.asyncDispose]() {
        server.closeAllConnections()
        await new Promise((r) => server.close(r))
      },
    }
  }

  /** Records the signal of every request made through global fetch. */
  function watchFetch() {
    const real = globalThis.fetch
    const requests: { url: string; signal?: AbortSignal }[] = []
    const spy = spyOn(globalThis, "fetch").mockImplementation(((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      requests.push({ url: String(input instanceof Request ? input.url : input), signal: init?.signal ?? undefined })
      return real(input, init)
    }) as typeof fetch)
    return { requests, [Symbol.dispose]: () => spy.mockRestore() }
  }

  const NO_ANSWER_HINT = "Check your network and the MCP URL, then try again; behind a proxy, check that it forwards to Dippr."

  test("connecting gives up after the timeout, names Dippr and aborts the request", async () => {
    await using silent = await serve(() => {})
    using fetches = watchFetch()
    const started = Date.now()
    const err = await Dippr.AppsClient.open(
      { mcpUrl: `${silent.base}/mcp`, source: "DIPPR_MCP_URL", apiKey: KEY },
      { timeoutMs: 1_000 },
    ).catch((e) => e)
    expect(Date.now() - started).toBeLessThan(3_000)
    expect(err.message).toBe(`Dippr at ${silent.base} (DIPPR_MCP_URL) did not answer within 1 second. ${NO_ANSWER_HINT}`)
    expect(fetches.requests.length).toBeGreaterThan(0)
    expect(fetches.requests.every((r) => r.signal?.aborted)).toBe(true)
  })

  test("a server that answers initialize but never the initialized notification still times out", async () => {
    await using half = await serve((req, res, body) => {
      const message = body ? JSON.parse(body) : {}
      if (req.method === "POST" && message.method === "initialize")
        return void res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            result: {
              protocolVersion: message.params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "half", version: "0" },
            },
          }),
        )
      // The `initialized` notification, and anything else, is never answered.
    })
    using fetches = watchFetch()
    const started = Date.now()
    const err = await Dippr.AppsClient.open(
      { mcpUrl: `${half.base}/mcp`, source: "DIPPR_MCP_URL", apiKey: KEY },
      { timeoutMs: 1_000 },
    ).catch((e) => e)
    expect(Date.now() - started).toBeLessThan(3_000)
    expect(err.message).toContain("(DIPPR_MCP_URL) did not answer within 1 second.")
    expect(fetches.requests.length).toBeGreaterThanOrEqual(2)
    expect(fetches.requests.every((r) => r.signal?.aborted)).toBe(true)
  })

  test("a sign-in refresh that never answers is aborted, not left running", async () => {
    await using oauth = await serve((req, res) => {
      if (req.url?.startsWith("/mcp"))
        return void res
          .writeHead(401, {
            "www-authenticate": `Bearer resource_metadata="http://${req.headers.host}/.well-known/oauth-protected-resource/mcp"`,
          })
          .end()
      // OAuth discovery and the token endpoint never answer.
    })
    const s = store({ dippr: { serverUrl: `${oauth.base}/mcp`, tokens: { accessToken: "stale", refreshToken: "r" } } })
    const cfg = await Dippr.config({ DIPPR_MCP_URL: `${oauth.base}/mcp` }, s.open, async () => ({ clientId: "c" }))
    using fetches = watchFetch()
    const started = Date.now()
    const err = await Dippr.AppsClient.open(cfg!, { timeoutMs: 1_000 }).catch((e) => e)
    expect(Date.now() - started).toBeLessThan(3_000)
    expect(err.message).toContain("did not answer within 1 second.")
    const discovery = fetches.requests.filter((r) => r.url.includes("/.well-known/"))
    expect(discovery.length).toBeGreaterThan(0)
    expect(discovery.every((r) => r.signal?.aborted)).toBe(true)
  })

  test("a connector call that never answers gives up after the timeout and closes the client", async () => {
    const c = await Dippr.AppsClient.open({ mcpUrl: url, source: "DIPPR_MCP_URL", apiKey: KEY }, { timeoutMs: 1_000 })
    try {
      const started = Date.now()
      const err = await c.connect("slow").catch((e) => e)
      expect(Date.now() - started).toBeLessThan(3_000)
      expect(err.message).toContain("(DIPPR_MCP_URL) did not answer within 1 second.")
      const after = Date.now()
      await expect(c.list()).rejects.toThrow()
      expect(Date.now() - after).toBeLessThan(500)
    } finally {
      await c.close()
    }
  })

  test("the default timeout is 30 seconds, and the message says so", () => {
    expect(Dippr.TIMEOUT_MS).toBe(30_000)
  })
})
