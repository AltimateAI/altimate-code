import { test, expect, describe, afterEach } from "bun:test"
import { createServer } from "net"
import { McpOAuthCallback } from "../../src/mcp/oauth-callback"
// altimate_change start — upstream_fix: accept MCP OAuth callbacks rewritten from 127.0.0.1 to localhost (anomalyco/opencode#63403)
import {
  McpOAuthProvider,
  OAUTH_CALLBACK_PATH,
  parseRedirectUri,
  resetCallbackHost,
} from "../../src/mcp/oauth-provider"
import type { McpAuth } from "../../src/mcp/auth"
// altimate_change end

// altimate_change — find a free loopback port at runtime. The ensureRunning tests previously hardcoded
// ports (18000/18001/…), which collide with whatever else is listening on the dev machine (the server
// silently no-ops when the port is already in use, leaving isRunning() false and fetches hitting the
// other process). Binding port 0 lets the OS hand us a guaranteed-free port for each test.
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.unref()
    srv.on("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address()
      const port = typeof address === "object" && address ? address.port : 0
      srv.close(() => resolve(port))
    })
  })
}

describe("parseRedirectUri", () => {
  test("returns defaults when no URI provided", () => {
    const result = parseRedirectUri()
    expect(result.port).toBe(19876)
    expect(result.path).toBe("/mcp/oauth/callback")
  })

  test("parses port and path from URI", () => {
    const result = parseRedirectUri("http://127.0.0.1:8080/oauth/callback")
    expect(result.port).toBe(8080)
    expect(result.path).toBe("/oauth/callback")
  })

  test("returns defaults for invalid URI", () => {
    const result = parseRedirectUri("not-a-valid-url")
    expect(result.port).toBe(19876)
    expect(result.path).toBe("/mcp/oauth/callback")
  })
})

describe("McpOAuthCallback.ensureRunning", () => {
  afterEach(async () => {
    await McpOAuthCallback.stop()
  })

  test("starts server with custom redirectUri port and path", async () => {
    await McpOAuthCallback.ensureRunning(`http://127.0.0.1:${await freePort()}/custom/callback`)
    expect(McpOAuthCallback.isRunning()).toBe(true)
  })

  test("stops after the callback completes", async () => {
    const redirectUri = `http://127.0.0.1:${await freePort()}/custom/callback`
    await McpOAuthCallback.ensureRunning(redirectUri)
    const callback = McpOAuthCallback.waitForCallback("success")

    const response = await fetch(`${redirectUri}?code=code&state=success`)

    expect(response.status).toBe(200)
    expect(await callback).toBe("code")
    expect(McpOAuthCallback.isRunning()).toBe(false)
  })

  // altimate_change start — upstream_fix: accept MCP OAuth callbacks rewritten from 127.0.0.1 to localhost (anomalyco/opencode#63403)
  test("records a callback that reached localhost so the token exchange uses that redirect", async () => {
    const port = await freePort()
    await McpOAuthCallback.ensureRunning(`http://127.0.0.1:${port}${OAUTH_CALLBACK_PATH}`)
    const provider = new McpOAuthProvider(
      "test-server",
      "https://mcp.example.com/mcp",
      { callbackPort: port },
      { onRedirect: async () => {} },
      {} as McpAuth.Interface,
    )
    const callback = McpOAuthCallback.waitForCallback("rewritten")
    expect(provider.redirectUrl).toBe(`http://127.0.0.1:${port}${OAUTH_CALLBACK_PATH}`)

    const response = await fetch(`http://localhost:${port}${OAUTH_CALLBACK_PATH}?code=code&state=rewritten`)

    expect(response.status).toBe(200)
    expect(await callback).toBe("code")
    expect(provider.redirectUrl).toBe(`http://localhost:${port}${OAUTH_CALLBACK_PATH}`)
    resetCallbackHost(port)
  })
  // altimate_change end

  test("escapes provider error markup in callback HTML", async () => {
    const redirectUri = `http://127.0.0.1:${await freePort()}/custom/callback`
    await McpOAuthCallback.ensureRunning(redirectUri)

    const error = `<script>alert("xss" & 'more')</script>`
    const response = await fetch(
      `${redirectUri}?state=test&error=access_denied&error_description=${encodeURIComponent(error)}`,
    )
    const body = await response.text()

    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8")
    expect(body).toContain("&lt;script&gt;alert(&quot;xss&quot; &amp; &#39;more&#39;)&lt;/script&gt;")
    expect(body).not.toContain(error)
  })

  test("keeps normal provider errors readable", async () => {
    const redirectUri = `http://127.0.0.1:${await freePort()}/custom/callback`
    await McpOAuthCallback.ensureRunning(redirectUri)

    const response = await fetch(
      `${redirectUri}?state=test&error=access_denied&error_description=${encodeURIComponent("The user denied access")}`,
    )

    expect(await response.text()).toContain('<div class="error">The user denied access</div>')
  })
})
