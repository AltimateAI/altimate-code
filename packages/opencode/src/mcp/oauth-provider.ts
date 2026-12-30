import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js"
import type {
  OAuthClientMetadata,
  OAuthTokens,
  OAuthClientInformation,
  OAuthClientInformationFull,
} from "@modelcontextprotocol/sdk/shared/auth.js"
import { Effect } from "effect"
import { McpAuth } from "./auth"
// altimate_change start — see `oauthConfigOf`
import type { ConfigMCPV1 } from "@opencode-ai/core/v1/config/mcp"
// altimate_change end

const OAUTH_CALLBACK_PORT = 19876
const OAUTH_CALLBACK_PATH = "/mcp/oauth/callback"

// altimate_change start — upstream_fix: accept MCP OAuth callbacks rewritten from 127.0.0.1 to localhost (anomalyco/opencode#63403)
// Some authorization servers rewrite a loopback redirect from 127.0.0.1 to localhost. Both hosts are
// registered, and the token exchange uses whichever one the browser actually reached.
const LOOPBACK_HOSTS = ["127.0.0.1", "localhost"] as const
const callbackHosts = new Map<number, (typeof LOOPBACK_HOSTS)[number]>()

/** Record the loopback host (from the request's Host header) a callback arrived on for `port`. */
export function noteCallbackHost(port: number, hostHeader: string | undefined): void {
  const host = hostHeader?.replace(/:\d+$/, "").toLowerCase()
  const match = LOOPBACK_HOSTS.find((item) => item === host)
  if (match) callbackHosts.set(port, match)
}

/** Forget the host a previous flow reached, so a new flow starts from 127.0.0.1. */
export function resetCallbackHost(port: number): void {
  callbackHosts.delete(port)
}
// altimate_change end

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
    // altimate_change start — upstream_fix: accept MCP OAuth callbacks rewritten from 127.0.0.1 to localhost (anomalyco/opencode#63403)
    return `http://${callbackHosts.get(port) ?? "127.0.0.1"}:${port}${OAUTH_CALLBACK_PATH}`
    // altimate_change end
  }

  get clientMetadata(): OAuthClientMetadata {
    // altimate_change start — upstream_fix: accept MCP OAuth callbacks rewritten from 127.0.0.1 to localhost (anomalyco/opencode#63403)
    const port = this.config.callbackPort ?? OAUTH_CALLBACK_PORT
    const redirectUris = this.config.redirectUri
      ? [this.config.redirectUri]
      : LOOPBACK_HOSTS.map((host) => `http://${host}:${port}${OAUTH_CALLBACK_PATH}`)
    // altimate_change end
    return {
      redirect_uris: redirectUris,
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

  async tokens(): Promise<OAuthTokens | undefined> {
    // Use getForUrl to validate tokens are for the current server URL
    const entry = await Effect.runPromise(this.auth.getForUrl(this.mcpName, this.serverUrl))
    if (!entry?.tokens) return undefined

    return {
      access_token: entry.tokens.accessToken,
      token_type: "Bearer",
      refresh_token: entry.tokens.refreshToken,
      expires_in: entry.tokens.expiresAt
        ? Math.max(0, Math.floor(entry.tokens.expiresAt - Date.now() / 1000))
        : undefined,
      scope: entry.tokens.scope,
    }
  }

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

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    await this.callbacks.onRedirect(authorizationUrl)
  }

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
        delete entry.clientInfo
        await Effect.runPromise(this.auth.set(this.mcpName, entry))
        break
      case "tokens":
        delete entry.tokens
        await Effect.runPromise(this.auth.set(this.mcpName, entry))
        break
    }
  }
}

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
