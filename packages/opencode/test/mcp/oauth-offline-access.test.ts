import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { auth, type OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js"
import { McpOAuthProvider } from "../../src/mcp/oauth-provider"
import type { McpAuth } from "../../src/mcp/auth"

const SERVER = "https://mcp.example.test/mcp"
const ISSUER = "https://auth.example.test"

/** An in-memory `McpAuth.Interface`: nothing is written to disk. */
function memoryAuth(): McpAuth.Interface {
  const data: Record<string, McpAuth.Entry> = {}
  const entry = (name: string) => (data[name] ??= {})
  return {
    all: () => Effect.sync(() => data),
    get: (name) => Effect.sync(() => data[name]),
    getForUrl: (name, url) => Effect.sync(() => (data[name]?.serverUrl === url ? data[name] : undefined)),
    set: (name, value, url) => Effect.sync(() => void (data[name] = url ? { ...value, serverUrl: url } : value)),
    remove: (name) => Effect.sync(() => void delete data[name]),
    updateTokens: (name, tokens, url) =>
      Effect.sync(() => void Object.assign(entry(name), { tokens }, url ? { serverUrl: url } : {})),
    updateClientInfo: (name, clientInfo, url) =>
      Effect.sync(() => void Object.assign(entry(name), { clientInfo }, url ? { serverUrl: url } : {})),
    updateCodeVerifier: (name, codeVerifier) => Effect.sync(() => void (entry(name).codeVerifier = codeVerifier)),
    clearCodeVerifier: (name) => Effect.sync(() => void delete entry(name).codeVerifier),
    updateOAuthState: (name, oauthState) => Effect.sync(() => void (entry(name).oauthState = oauthState)),
    getOAuthState: (name) => Effect.sync(() => data[name]?.oauthState),
    clearOAuthState: (name) => Effect.sync(() => void delete entry(name).oauthState),
    isTokenExpired: () => Effect.succeed(null),
    withRefreshLock: (_name, body) => Effect.promise(body),
    clearTokens: (name) => Effect.sync(() => void delete entry(name).tokens),
    clearClientInfo: (name) => Effect.sync(() => void delete entry(name).clientInfo),
  }
}

function provider(onRedirect: (url: URL) => void) {
  return new McpOAuthProvider("srv", SERVER, {}, { onRedirect }, memoryAuth())
}

function discovery(scopesSupported?: string[]): OAuthDiscoveryState {
  return {
    authorizationServerUrl: ISSUER,
    authorizationServerMetadata: {
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      response_types_supported: ["code"],
      ...(scopesSupported ? { scopes_supported: scopesSupported } : {}),
    },
  }
}

async function redirectWith(state: OAuthDiscoveryState | undefined, url: string): Promise<URL> {
  let seen: URL | undefined
  const p = provider((u) => void (seen = u))
  if (state) p.saveDiscoveryState(state)
  await p.redirectToAuthorization(new URL(url))
  if (!seen) throw new Error("onRedirect was not called")
  return seen
}

describe("McpOAuthProvider adds offline_access to the authorization request", () => {
  const AUTHORIZE = `${ISSUER}/authorize?client_id=c&scope=read+write`

  test("adds it, with prompt=consent, when the authorization server lists it and the scope lacks it", async () => {
    const url = await redirectWith(discovery(["read", "write", "offline_access"]), AUTHORIZE)
    expect(url.searchParams.get("scope")).toBe("read write offline_access")
    expect(url.searchParams.getAll("prompt")).toEqual(["consent"])
    expect(url.searchParams.get("client_id")).toBe("c")
  })

  test("leaves the URL alone when the authorization server does not list it", async () => {
    const url = await redirectWith(discovery(["read", "write"]), AUTHORIZE)
    expect(url.searchParams.get("scope")).toBe("read write")
    expect(url.searchParams.has("prompt")).toBe(false)
  })

  test("leaves the URL alone when the authorization server metadata has no scopes_supported", async () => {
    const url = await redirectWith(discovery(), AUTHORIZE)
    expect(url.searchParams.get("scope")).toBe("read write")
    expect(url.searchParams.has("prompt")).toBe(false)
  })

  test("does not add it twice when the scope already has it", async () => {
    const url = await redirectWith(
      discovery(["read", "offline_access"]),
      `${ISSUER}/authorize?scope=read+offline_access&prompt=consent`,
    )
    expect(url.searchParams.get("scope")).toBe("read offline_access")
    expect(url.searchParams.getAll("prompt")).toEqual(["consent"])
  })

  test("adds consent to an existing prompt instead of a second prompt parameter", async () => {
    const state = discovery(["read", "write", "offline_access"])
    const login = await redirectWith(state, `${AUTHORIZE}&prompt=login`)
    expect(login.searchParams.get("scope")).toBe("read write offline_access")
    expect(login.searchParams.getAll("prompt")).toEqual(["login consent"])
    const consent = await redirectWith(state, `${AUTHORIZE}&prompt=consent`)
    expect(consent.searchParams.getAll("prompt")).toEqual(["consent"])
  })

  test("leaves the URL alone when no discovery state was saved", async () => {
    const url = await redirectWith(undefined, AUTHORIZE)
    expect(url.searchParams.get("scope")).toBe("read write")
    expect(url.searchParams.has("prompt")).toBe(false)
  })

  test("does not add a scope to a URL that has none", async () => {
    const url = await redirectWith(discovery(["offline_access"]), `${ISSUER}/authorize?client_id=c`)
    expect(url.searchParams.has("scope")).toBe(false)
    expect(url.searchParams.has("prompt")).toBe(false)
  })
})

describe("the SDK's auth() through McpOAuthProvider", () => {
  /** A fake server whose 401 challenge omits offline_access while both metadata documents list it. */
  function fakeServer(asScopes: string[]) {
    const registrations: Array<Record<string, unknown>> = []
    const fetchFn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : input)
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource"))
        return json({ resource: SERVER, authorization_servers: [ISSUER], scopes_supported: ["read", "offline_access"] })
      if (url.origin === ISSUER && url.pathname === "/.well-known/oauth-authorization-server")
        return json({
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/authorize`,
          token_endpoint: `${ISSUER}/token`,
          registration_endpoint: `${ISSUER}/register`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
          scopes_supported: asScopes,
        })
      if (url.origin === ISSUER && url.pathname === "/register") {
        const body = JSON.parse(String(init?.body))
        registrations.push(body)
        return json({ ...body, client_id: "registered-client" })
      }
      return new Response("not found", { status: 404 })
    }
    return { fetchFn, registrations }
  }

  test("requests offline_access when the challenge omits it and the authorization server lists it", async () => {
    let seen: URL | undefined
    const { fetchFn } = fakeServer(["read", "offline_access"])
    const result = await auth(
      provider((u) => void (seen = u)),
      { serverUrl: SERVER, scope: "read", fetchFn },
    )
    expect(result).toBe("REDIRECT")
    expect(seen?.searchParams.get("scope")).toBe("read offline_access")
    expect(seen?.searchParams.getAll("prompt")).toEqual(["consent"])
  })

  test("requests only the challenged scope when the authorization server does not list offline_access", async () => {
    let seen: URL | undefined
    const { fetchFn } = fakeServer(["read"])
    const result = await auth(
      provider((u) => void (seen = u)),
      { serverUrl: SERVER, scope: "read", fetchFn },
    )
    expect(result).toBe("REDIRECT")
    expect(seen?.searchParams.get("scope")).toBe("read")
    expect(seen?.searchParams.has("prompt")).toBe(false)
  })
})
