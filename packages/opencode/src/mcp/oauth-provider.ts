import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js"
import type {
  OAuthClientMetadata,
  OAuthTokens,
  OAuthClientInformation,
  OAuthClientInformationFull,
} from "@modelcontextprotocol/sdk/shared/auth.js"
import { Effect } from "effect"
import { McpAuth } from "./auth"
// altimate_change start — see `oauthConfigOf`, and `saveDiscoveryState` for the discovery state
import type { ConfigMCPV1 } from "@opencode-ai/core/v1/config/mcp"
import type { OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js"
import {
  discoverOAuthServerInfo,
  refreshAuthorization,
  selectResourceURL,
} from "@modelcontextprotocol/sdk/client/auth.js"
import { InvalidGrantError } from "@modelcontextprotocol/sdk/server/auth/errors.js"
// altimate_change end

const OAUTH_CALLBACK_PORT = 19876
const OAUTH_CALLBACK_PATH = "/mcp/oauth/callback"

export interface McpOAuthConfig {
  clientId?: string
  clientSecret?: string
  scope?: string
  callbackPort?: number
  redirectUri?: string
}

// altimate_change start — one projection of a server's configured `oauth` block, shared by connecting
// an MCP server and by `apps`, which refreshes a stored sign-in with the same client
/** The `McpOAuthConfig` a remote MCP server's configured `oauth` setting gives; `{}` when it has none. */
export function oauthConfigOf(oauth: ConfigMCPV1.OAuth | false | undefined): McpOAuthConfig {
  if (typeof oauth !== "object") return {}
  const { clientId, clientSecret, scope, callbackPort, redirectUri } = oauth
  return { clientId, clientSecret, scope, callbackPort, redirectUri }
}
// altimate_change end

export interface McpOAuthCallbacks {
  onRedirect: (url: URL) => void | Promise<void>
}

export class McpOAuthProvider implements OAuthClientProvider {
  constructor(
    private mcpName: string,
    private serverUrl: string,
    private config: McpOAuthConfig,
    private callbacks: McpOAuthCallbacks,
    private auth: McpAuth.Interface,
  ) {}

  get redirectUrl(): string {
    if (this.config.redirectUri) {
      return this.config.redirectUri
    }
    const port = this.config.callbackPort ?? OAUTH_CALLBACK_PORT
    return `http://127.0.0.1:${port}${OAUTH_CALLBACK_PATH}`
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      redirect_uris: [this.redirectUrl],
      // altimate_change start — branding (was "OpenCode" / "https://opencode.ai")
      client_name: "Altimate Code",
      client_uri: "https://altimate.ai",
      // altimate_change end
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: this.config.clientSecret ? "client_secret_post" : "none",
      ...(this.config.scope ? { scope: this.config.scope } : {}),
    }
  }

  async clientInformation(): Promise<OAuthClientInformation | undefined> {
    // Check config first (pre-registered client)
    if (this.config.clientId) {
      return {
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
      }
    }

    // Check stored client info (from dynamic registration)
    // Use getForUrl to validate credentials are for the current server URL
    const entry = await Effect.runPromise(this.auth.getForUrl(this.mcpName, this.serverUrl))
    if (entry?.clientInfo) {
      // Check if client secret has expired
      if (entry.clientInfo.clientSecretExpiresAt && entry.clientInfo.clientSecretExpiresAt < Date.now() / 1000) {
        return undefined
      }
      return {
        client_id: entry.clientInfo.clientId,
        client_secret: entry.clientInfo.clientSecret,
      }
    }

    // No client info or URL changed - will trigger dynamic registration
    return undefined
  }

  async saveClientInformation(info: OAuthClientInformationFull): Promise<void> {
    await Effect.runPromise(
      this.auth.updateClientInfo(
        this.mcpName,
        {
          clientId: info.client_id,
          clientSecret: info.client_secret,
          clientIdIssuedAt: info.client_id_issued_at,
          clientSecretExpiresAt: info.client_secret_expires_at,
        },
        this.serverUrl,
      ),
    )
  }

  // altimate_change start — an expiring token is refreshed here, under a lock shared by every
  // process, before the request goes out. A server that rotates refresh tokens and revokes the
  // whole family when one is reused would otherwise sign out two processes that refresh at once.
  private refreshing?: Promise<OAuthTokens | undefined>
  /**
   * Milliseconds the network calls of one locked refresh may take in all. The lock is held for
   * them, and must be released well within the lock's 60-second stale time.
   */
  static refreshDeadlineMs = 30_000
  /** The stored tokens this provider last handed out; see `invalidateCredentials`. */
  private lastSeen?: McpAuth.Tokens

  async tokens(): Promise<OAuthTokens | undefined> {
    // Use getForUrl to validate tokens are for the current server URL
    const entry = await Effect.runPromise(this.auth.getForUrl(this.mcpName, this.serverUrl))
    if (!entry?.tokens || !needsRefresh(entry.tokens)) return this.handOut(entry?.tokens)
    this.refreshing ??= this.refreshLocked(entry.tokens).finally(() => {
      this.refreshing = undefined
    })
    return this.refreshing
  }

  private handOut(tokens: McpAuth.Tokens | undefined): OAuthTokens | undefined {
    this.lastSeen = tokens
    if (!tokens) return undefined
    return {
      access_token: tokens.accessToken,
      token_type: "Bearer",
      refresh_token: tokens.refreshToken,
      expires_in: tokens.expiresAt ? Math.max(0, Math.floor(tokens.expiresAt - Date.now() / 1000)) : undefined,
      scope: tokens.scope,
    }
  }

  private async stored(): Promise<McpAuth.Tokens | undefined> {
    return (await Effect.runPromise(this.auth.getForUrl(this.mcpName, this.serverUrl)))?.tokens
  }

  /**
   * Refreshes `read` holding the refresh lock. Another process that refreshed while this one waited
   * is seen on the re-read, and its tokens are used without a request. A refused refresh token is
   * cleared only while it is still the stored one. Any other failure, the deadline included,
   * leaves the stored tokens as they are, for the SDK to handle on the 401.
   */
  private async refreshLocked(read: McpAuth.Tokens): Promise<OAuthTokens | undefined> {
    const refresh = async () => {
      const current = await this.stored()
      const used = current?.refreshToken
      if (!current || !used || used !== read.refreshToken || !needsRefresh(current)) return current
      const signal = AbortSignal.timeout(McpOAuthProvider.refreshDeadlineMs)
      const fetchFn = (url: string | URL, init?: RequestInit) => fetch(url, { ...init, signal })
      try {
        const discovery = this.discovery ?? (await discoverOAuthServerInfo(this.serverUrl, { fetchFn }))
        this.discovery = discovery
        const clientInformation = await this.clientInformation()
        if (!clientInformation) return current
        const fresh = await refreshAuthorization(discovery.authorizationServerUrl, {
          metadata: discovery.authorizationServerMetadata,
          clientInformation,
          refreshToken: used,
          resource: await selectResourceURL(this.serverUrl, this, discovery.resourceMetadata),
          fetchFn,
        })
        // A response without `scope` grants the scope already held (RFC 6749 section 5.1)
        await this.saveTokens({ ...fresh, scope: fresh.scope ?? current.scope })
      } catch (error) {
        if (!(error instanceof InvalidGrantError)) return current
        await Effect.runPromise(this.auth.clearTokens(this.mcpName, (tokens) => sameTokens(tokens, current)))
      }
      return this.stored()
    }
    const tokens = await Effect.runPromise(this.auth.withRefreshLock(this.mcpName, refresh)).catch(() => read)
    return this.handOut(tokens)
  }
  // altimate_change end

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    await Effect.runPromise(
      this.auth.updateTokens(
        this.mcpName,
        {
          accessToken: tokens.access_token,
          refreshToken: tokens.refresh_token,
          expiresAt: tokens.expires_in ? Date.now() / 1000 + tokens.expires_in : undefined,
          scope: tokens.scope,
        },
        this.serverUrl,
      ),
    )
  }

  // altimate_change start — ask for `offline_access` when the authorization server offers it.
  // The SDK takes its scope from the 401 challenge, and the MCP spec says servers don't challenge
  // for `offline_access`, so without this a server that issues refresh tokens only for that scope
  // never gives one and the sign-in ends when the access token expires. The spec lets a client add
  // it when the authorization server metadata lists it.
  private discovery?: OAuthDiscoveryState

  /** The SDK calls this after discovery and before `redirectToAuthorization`, in the same `auth()` call. */
  saveDiscoveryState(state: OAuthDiscoveryState): void {
    this.discovery = state
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    await this.callbacks.onRedirect(withOfflineAccess(authorizationUrl, this.discovery))
  }
  // altimate_change end

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    await Effect.runPromise(this.auth.updateCodeVerifier(this.mcpName, codeVerifier))
  }

  async codeVerifier(): Promise<string> {
    const entry = await Effect.runPromise(this.auth.get(this.mcpName))
    if (!entry?.codeVerifier) {
      throw new Error(`No code verifier saved for MCP server: ${this.mcpName}`)
    }
    return entry.codeVerifier
  }

  async saveState(state: string): Promise<void> {
    await Effect.runPromise(this.auth.updateOAuthState(this.mcpName, state))
  }

  async state(): Promise<string> {
    const entry = await Effect.runPromise(this.auth.get(this.mcpName))
    if (entry?.oauthState) {
      return entry.oauthState
    }

    // Generate a new state if none exists — the SDK calls state() as a
    // generator, not just a reader, so we need to produce a value even when
    // startAuth() hasn't pre-saved one (e.g. during automatic auth on first
    // connect).
    const newState = Array.from(crypto.getRandomValues(new Uint8Array(32)))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("")
    await Effect.runPromise(this.auth.updateOAuthState(this.mcpName, newState))
    return newState
  }

  // altimate_change start — each case is one locked write. Tokens are cleared only while they are
  // the ones this provider last handed out, so a process whose refresh lost never clears tokens
  // another process saved after it read.
  async invalidateCredentials(type: "all" | "client" | "tokens"): Promise<void> {
    const entry = await Effect.runPromise(this.auth.get(this.mcpName))
    if (!entry) {
      return
    }

    switch (type) {
      case "all":
        await Effect.runPromise(this.auth.remove(this.mcpName))
        break
      case "client":
        await Effect.runPromise(this.auth.clearClientInfo(this.mcpName))
        break
      case "tokens": {
        const seen = this.lastSeen
        await Effect.runPromise(
          this.auth.clearTokens(this.mcpName, (tokens) => seen !== undefined && sameTokens(tokens, seen)),
        )
        break
      }
    }
  }
}

// The marker block above continues: see `redirectToAuthorization` and `tokens`
const OFFLINE_ACCESS = "offline_access"
/** Seconds before expiry at which `tokens` refreshes instead of handing out the access token. */
const REFRESH_SKEW_SECONDS = 60

/** Whether stored tokens can be refreshed and expire within `REFRESH_SKEW_SECONDS`; a falsy `expiresAt` is unknown. */
function needsRefresh(tokens: McpAuth.Tokens): boolean {
  if (!tokens.refreshToken || !tokens.expiresAt) return false
  return tokens.expiresAt - Date.now() / 1000 < REFRESH_SKEW_SECONDS
}

/** Whether two stored token sets are the same: tokens, expiry and scope. */
function sameTokens(a: McpAuth.Tokens, b: McpAuth.Tokens): boolean {
  return (
    a.accessToken === b.accessToken &&
    a.refreshToken === b.refreshToken &&
    a.expiresAt === b.expiresAt &&
    a.scope === b.scope
  )
}

/**
 * The authorization URL with `offline_access` added to its scope when the authorization server
 * lists it in `scopes_supported` and the scope lacks it, plus `consent` in `prompt`, as the SDK
 * sets whenever it requests `offline_access` itself; an existing `prompt` keeps its values. A URL
 * without a scope is left alone: adding one would narrow the server's default grant to
 * `offline_access` alone.
 */
export function withOfflineAccess(authorizationUrl: URL, discovery: OAuthDiscoveryState | undefined): URL {
  const supported = discovery?.authorizationServerMetadata?.scopes_supported ?? []
  if (!supported.includes(OFFLINE_ACCESS)) return authorizationUrl
  const scope = authorizationUrl.searchParams.get("scope")?.trim()
  if (!scope) return authorizationUrl
  if (scope.split(/\s+/).includes(OFFLINE_ACCESS)) return authorizationUrl
  const url = new URL(authorizationUrl)
  url.searchParams.set("scope", `${scope} ${OFFLINE_ACCESS}`)
  const prompt = url.searchParams.get("prompt")?.trim()
  if (!prompt) url.searchParams.set("prompt", "consent")
  else if (!prompt.split(/\s+/).includes("consent")) url.searchParams.set("prompt", `${prompt} consent`)
  return url
}
// altimate_change end

export { OAUTH_CALLBACK_PORT, OAUTH_CALLBACK_PATH }

/**
 * Parse a redirect URI to extract port and path for the callback server.
 * Returns defaults if the URI can't be parsed.
 */
export function parseRedirectUri(redirectUri?: string): { port: number; path: string } {
  if (!redirectUri) {
    return { port: OAUTH_CALLBACK_PORT, path: OAUTH_CALLBACK_PATH }
  }

  try {
    const url = new URL(redirectUri)
    const port = url.port ? parseInt(url.port, 10) : url.protocol === "https:" ? 443 : 80
    const path = url.pathname || OAUTH_CALLBACK_PATH
    return { port, path }
  } catch {
    return { port: OAUTH_CALLBACK_PORT, path: OAUTH_CALLBACK_PATH }
  }
}
