import { test, expect, describe } from "bun:test"
import {
  McpOAuthProvider,
  OAUTH_CALLBACK_PORT,
  OAUTH_CALLBACK_PATH,
  noteCallbackHost,
  resetCallbackHost,
} from "../../src/mcp/oauth-provider"
import type { McpAuth } from "../../src/mcp/auth"

// Stub auth — only synchronous getters are exercised in these tests
const stubAuth = {} as McpAuth.Interface

const makeProvider = (config: ConstructorParameters<typeof McpOAuthProvider>[2]) =>
  new McpOAuthProvider("test-server", "https://mcp.example.com/mcp", config, { onRedirect: async () => {} }, stubAuth)

describe("McpOAuthProvider.redirectUrl", () => {
  test("defaults to 127.0.0.1:19876/mcp/oauth/callback", () => {
    const provider = makeProvider({})
    expect(provider.redirectUrl).toBe(`http://127.0.0.1:${OAUTH_CALLBACK_PORT}${OAUTH_CALLBACK_PATH}`)
  })

  test("uses callbackPort when set", () => {
    const provider = makeProvider({ callbackPort: 6620 })
    expect(provider.redirectUrl).toBe(`http://127.0.0.1:6620${OAUTH_CALLBACK_PATH}`)
  })

  test("redirectUri takes precedence over callbackPort", () => {
    const provider = makeProvider({
      callbackPort: 6620,
      redirectUri: "http://127.0.0.1:9999/custom/callback",
    })
    expect(provider.redirectUrl).toBe("http://127.0.0.1:9999/custom/callback")
  })

  test("uses explicit redirectUri when set without callbackPort", () => {
    const provider = makeProvider({ redirectUri: "http://127.0.0.1:8080/oauth/callback" })
    expect(provider.redirectUrl).toBe("http://127.0.0.1:8080/oauth/callback")
  })
})

describe("McpOAuthProvider.clientMetadata", () => {
  // altimate_change start — upstream_fix: accept MCP OAuth callbacks rewritten from 127.0.0.1 to localhost (anomalyco/opencode#63403)
  test("registers both loopback hosts for the default callback", () => {
    const provider = makeProvider({ callbackPort: 6620 })
    expect(provider.clientMetadata.redirect_uris).toEqual([
      `http://127.0.0.1:6620${OAUTH_CALLBACK_PATH}`,
      `http://localhost:6620${OAUTH_CALLBACK_PATH}`,
    ])
  })

  test("registers only an explicit redirectUri", () => {
    const provider = makeProvider({ redirectUri: "http://127.0.0.1:9999/custom/callback" })
    expect(provider.clientMetadata.redirect_uris).toEqual(["http://127.0.0.1:9999/custom/callback"])
  })
  // altimate_change end

  test("includes scope when set in config", () => {
    const provider = makeProvider({ scope: "openid offline_access" })
    expect(provider.clientMetadata.scope).toBe("openid offline_access")
  })

  test("omits scope when not set in config", () => {
    const provider = makeProvider({})
    expect(provider.clientMetadata.scope).toBeUndefined()
  })

  test("sets token_endpoint_auth_method to client_secret_post when clientSecret provided", () => {
    const provider = makeProvider({ clientSecret: "secret" })
    expect(provider.clientMetadata.token_endpoint_auth_method).toBe("client_secret_post")
  })

  test("sets token_endpoint_auth_method to none when no clientSecret", () => {
    const provider = makeProvider({})
    expect(provider.clientMetadata.token_endpoint_auth_method).toBe("none")
  })
})

// altimate_change start — upstream_fix: accept MCP OAuth callbacks rewritten from 127.0.0.1 to localhost (anomalyco/opencode#63403)
describe("McpOAuthProvider.redirectUrl after a callback", () => {
  test("uses the loopback host the callback actually reached", () => {
    const provider = makeProvider({ callbackPort: 6621 })
    try {
      noteCallbackHost(6621, "localhost:6621")
      expect(provider.redirectUrl).toBe(`http://localhost:6621${OAUTH_CALLBACK_PATH}`)
      noteCallbackHost(6621, "127.0.0.1:6621")
      expect(provider.redirectUrl).toBe(`http://127.0.0.1:6621${OAUTH_CALLBACK_PATH}`)
    } finally {
      resetCallbackHost(6621)
    }
  })

  test("ignores non-loopback hosts and explicit redirectUri", () => {
    try {
      noteCallbackHost(6622, "evil.example.com:6622")
      expect(makeProvider({ callbackPort: 6622 }).redirectUrl).toBe(`http://127.0.0.1:6622${OAUTH_CALLBACK_PATH}`)
      noteCallbackHost(6622, "localhost:6622")
      expect(makeProvider({ callbackPort: 6622, redirectUri: "http://127.0.0.1:6622/cb" }).redirectUrl).toBe(
        "http://127.0.0.1:6622/cb",
      )
    } finally {
      resetCallbackHost(6622)
    }
  })

  test("a new flow starts from 127.0.0.1 again", () => {
    noteCallbackHost(6623, "localhost:6623")
    resetCallbackHost(6623)
    expect(makeProvider({ callbackPort: 6623 }).redirectUrl).toBe(`http://127.0.0.1:6623${OAUTH_CALLBACK_PATH}`)
  })
})
// altimate_change end
