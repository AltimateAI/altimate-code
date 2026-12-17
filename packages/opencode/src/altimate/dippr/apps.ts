// altimate_change - new file
//
// Connecting a person's apps (Linear, GitHub, Jira, ...) through their Dippr workspace.
// Dippr's MCP server owns the whole flow: `list_connectors`, `connect_connector` (a one-use sign-in
// link the person opens in their browser) and `disconnect_connector`. This client never sees a
// vendor token; it only relays the link and the refusals Dippr returns.
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js"
import { Effect } from "effect"
import path from "path"
import { Global } from "../../global"
import { Filesystem } from "../../util/filesystem"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { makeRuntime } from "@/effect/run-service"
import { McpAuth } from "../../mcp/auth"
import { McpOAuthProvider, type McpOAuthConfig } from "../../mcp/oauth-provider"
import { AltimateApi } from "../api/client"
import z from "zod"

/**
 * altimate-code's own OAuth sign-in to an MCP server: the server's name and URL, the store holding its
 * tokens, and the server's configured `oauth` block (a pre-registered client), which a refresh needs.
 */
export type McpSignIn = { server: string; serverUrl: string; auth: McpAuth.Interface; oauth: McpOAuthConfig }

/**
 * The configured `oauth` block of the MCP server with this name, when that server is configured at
 * `serverUrl` (the URL its tokens were issued for); `{}` otherwise.
 */
export type OAuthLookup = (server: string, serverUrl: string) => Promise<McpOAuthConfig>

/**
 * Where Dippr's MCP server is, where that setting came from (for error messages), and the credential
 * sent to it: a bearer token, or a stored MCP sign-in.
 */
export type DipprConfig = { mcpUrl: string; source: string; apiKey?: string; signIn?: McpSignIn }

/** One app as `list_connectors` reports it. */
export type Connector = {
  id: string
  name: string
  vendor?: string
  /** connected, available, request_access, requested or blocked. */
  state: string
  connection_status?: string
  tool_count?: number
  next_action?: string
  message?: string
  /** Sign-in methods the app offers, default first (oauth, api_key, none), when the server reports them. */
  sign_in_methods?: string[]
}

/** An app is connected exactly when Dippr reports its connection as connected, whatever its `state`. */
export const isConnected = (a: Connector) => a.connection_status === "connected"

/** The person's connection expired or was revoked; connecting again repairs it. */
export const needsReconnect = (a: Connector) => !isConnected(a) && a.connection_status === "reconnect_needed"

const CONNECTABLE_STATES = ["available", "approved"]
const RESTRICTED_STATES = ["request_access", "requested", "blocked"]

/**
 * Offered for connecting: apps to reconnect, and apps the person may connect but has not. Apps that need
 * access asked for (request_access, requested) or are blocked are not, even when their connection also
 * needs a reconnect.
 */
export const isConnectable = (a: Connector) =>
  !isConnected(a) && !RESTRICTED_STATES.includes(a.state) && (needsReconnect(a) || CONNECTABLE_STATES.includes(a.state))

/** connect_connector's answer: a one-use sign-in link, or state "connected" when the app was turned on directly. */
export type SignIn = {
  connector: string
  method?: string
  state?: string
  sign_in_url?: string
  expires_at?: string
  message_for_user?: string
}

const ConnectorSchema = z
  .object({
    id: z.string(),
    name: z.string().default(""),
    vendor: z.string().optional(),
    state: z.string(),
    connection_status: z.string().optional(),
    tool_count: z.number().optional(),
    next_action: z.string().optional(),
    message: z.string().optional(),
    sign_in_methods: z.array(z.string()).optional(),
  })
  .passthrough()
const ListSchema = z.object({ connectors: z.array(ConnectorSchema) })
const SignInSchema = z.object({
  connector: z.string().default(""),
  method: z.string().optional(),
  state: z.string().optional(),
  sign_in_url: z.string().optional(),
  expires_at: z.string().optional(),
  message_for_user: z.string().optional(),
})
const DisconnectSchema = z.object({ connector: z.string().default(""), state: z.string().optional() })

/** Parses a Dippr answer, or fails naming the tool whose answer was malformed. */
function answer<T>(tool: string, schema: z.ZodType<T>, body: unknown): T {
  const r = schema.safeParse(body)
  if (!r.success) throw new Error(`Dippr's ${tool} answer was not understood.`)
  return r.data
}

/**
 * A refusal from Dippr: the sentence for the person, Dippr's code and next step, and `detail`, the
 * refusal's own engineer text (its `message` field).
 */
export class Refusal extends Error {
  constructor(
    message: string,
    readonly code?: string,
    readonly nextAction?: string,
    readonly detail?: string,
  ) {
    super(message)
    this.name = "Refusal"
  }
  /**
   * Dippr refused because the caller is an API key, which acts as a service user, not as the person.
   * Dippr signals this with code `precondition` and a message starting "an API key cannot".
   */
  get byApiKey(): boolean {
    return this.code === "precondition" && (this.detail ?? "").startsWith("an API key cannot")
  }
}

/** The file `apps` reads when neither DIPPR_MCP_URL nor DIPPR_API_KEY is set. */
export function configPath(): string {
  return path.join(Global.Path.home, ".altimate", "dippr.json")
}

const FILE_LABEL = "~/.altimate/dippr.json"

const SIGN_IN_STEPS =
  "add the workspace's MCP URL as a remote MCP server (`altimate-code mcp add --type remote --name dippr --url <DIPPR_MCP_URL>`) " +
  "and run `altimate-code mcp auth dippr`, or set DIPPR_API_KEY to a token issued to you rather than an alt_ API key."

export const NOT_CONFIGURED =
  `Dippr is not configured. Set DIPPR_MCP_URL (or "mcpUrl" in ${FILE_LABEL}) to your Dippr workspace's MCP URL, then sign in as yourself: ` +
  SIGN_IN_STEPS

export const API_KEY_HINT =
  "Dippr API keys (alt_...) act as a service user, not as you, so they cannot connect your apps. Sign in as yourself: " +
  SIGN_IN_STEPS

/** Dippr API keys start with alt_ and act as a service user. */
function isServiceKey(key: string): boolean {
  return key.startsWith("alt_")
}

function nonBlank(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined
}

/** A URL compared without its trailing slash; unparsable URLs compare as written. */
export function sameUrl(a: string, b: string): boolean {
  const norm = (u: string) => {
    try {
      return new URL(u).href.replace(/\/+$/, "")
    } catch {
      return u
    }
  }
  return norm(a) === norm(b)
}

const mcpAuthRuntime = makeRuntime(McpAuth.Service, McpAuth.defaultLayer)
const mcpAuthStore = () => mcpAuthRuntime.runPromise((auth) => Effect.succeed(auth))

const noOAuth: OAuthLookup = async () => ({})

/**
 * The MCP server altimate-code holds OAuth tokens for at this URL (`altimate-code mcp auth <name>`), if
 * any, with its configured `oauth` block. Throws when more than one server is signed in to the URL, since
 * which person's tokens to send would otherwise depend on file order.
 */
export async function mcpSignIn(
  mcpUrl: string,
  store: () => Promise<McpAuth.Interface> = mcpAuthStore,
  oauthOf: OAuthLookup = noOAuth,
): Promise<McpSignIn | undefined> {
  const auth = await store()
  const entries = await Effect.runPromise(auth.all())
  const matches = Object.entries(entries).filter(
    ([, entry]) => entry.tokens && entry.serverUrl && sameUrl(entry.serverUrl, mcpUrl),
  )
  if (matches.length > 1) {
    const names = matches.map(([server]) => server).join(", ")
    throw new Error(
      `Several MCP servers are signed in to the Dippr MCP URL (${names}), so it is unclear whose sign-in to use. ` +
        "Keep one: run `altimate-code mcp logout <name>` for the others.",
    )
  }
  if (matches.length === 0) return undefined
  const [server, entry] = matches[0]
  return { server, serverUrl: entry.serverUrl!, auth, oauth: await oauthOf(server, entry.serverUrl!) }
}

/**
 * The Dippr connection, or undefined when none is set. The URL and key are read as a pair from one
 * place: DIPPR_MCP_URL and DIPPR_API_KEY when either is set, else `mcpUrl` and `apiKey` of
 * ~/.altimate/dippr.json ({"mcpUrl": "...", "apiKey": "..."}; `${env:NAME}` is resolved). The
 * credential, first that applies: a key that is not an alt_ API key (a token issued to the person);
 * altimate-code's own MCP OAuth sign-in for that URL; an alt_ API key, which lists apps but cannot
 * connect them. Throws when the file cannot be read as configuration, and when only one of the env pair
 * is set and leaves Dippr unconfigured, since the file is then ignored.
 */
export async function config(
  env: Record<string, string | undefined> = process.env,
  store?: () => Promise<McpAuth.Interface>,
  oauthOf?: OAuthLookup,
): Promise<DipprConfig | undefined> {
  const fromEnv = nonBlank(env.DIPPR_MCP_URL) !== undefined || nonBlank(env.DIPPR_API_KEY) !== undefined
  const { url, key, source, keySource } = fromEnv
    ? {
        url: nonBlank(env.DIPPR_MCP_URL),
        key: nonBlank(env.DIPPR_API_KEY),
        source: "DIPPR_MCP_URL",
        keySource: "DIPPR_API_KEY",
      }
    : { ...(await fromFile()), source: `"mcpUrl" in ${FILE_LABEL}`, keySource: `"apiKey" in ${FILE_LABEL}` }
  // A control character would reach the Authorization header, and the header error would quote the key.
  if (key && CONTROL.test(key)) throw new Error(`The Dippr key (${keySource}) contains a control character.`)
  // A malformed URL is named here, before the not-configured and missing-key paths would blame something else.
  if (url) parseMcpUrl(url, source)
  if (!url) {
    if (fromEnv) throw new Error(`DIPPR_API_KEY is set but DIPPR_MCP_URL is not. ${ENV_PAIR}`)
    return undefined
  }
  if (key && !isServiceKey(key)) return { mcpUrl: url, source, apiKey: key }
  const signIn = await mcpSignIn(url, store, oauthOf)
  if (signIn) return { mcpUrl: url, source, signIn }
  if (key) return { mcpUrl: url, source, apiKey: key }
  if (fromEnv)
    throw new Error(
      `DIPPR_MCP_URL is set but DIPPR_API_KEY is not, and altimate-code has no MCP sign-in for that URL. ${ENV_PAIR}`,
    )
  return undefined
}

/** The Dippr MCP URL parsed, or an error naming the setting it came from. */
function parseMcpUrl(mcpUrl: string, source: string): URL {
  try {
    return new URL(mcpUrl)
  } catch {
    throw new Error(`The Dippr MCP URL (${source}) is not a valid URL.`)
  }
}

const ENV_PAIR =
  `DIPPR_MCP_URL and DIPPR_API_KEY take precedence over ${FILE_LABEL} and are read as a pair, so the file is not used: ` +
  "set both, or unset the one that is set to use the file."

const CONTROL = /[\x00-\x1f\x7f]/

async function fromFile(): Promise<{ url?: string; key?: string }> {
  const p = configPath()
  if (!(await Filesystem.exists(p))) return {}
  let text: string
  try {
    text = await Filesystem.readText(p)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    throw new Error(`${FILE_LABEL} could not be read${code ? ` (${code})` : ""}.`)
  }
  let raw: unknown
  try {
    // Windows editors and PowerShell 5.1 often save UTF-8 with a byte-order mark, which JSON.parse refuses.
    raw = AltimateApi.resolveEnvVars(JSON.parse(text.replace(/^\uFEFF/, "")))
  } catch (e) {
    if (e instanceof AltimateApi.MissingEnvVar) throw new Error(`${FILE_LABEL}: ${e.message}`)
    throw new Error(`${FILE_LABEL} is not valid JSON.`)
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new Error(`${FILE_LABEL} must be a JSON object, e.g. {"mcpUrl": "...", "apiKey": "..."}.`)
  const { mcpUrl, apiKey } = raw as Record<string, unknown>
  for (const [field, value] of [
    ["mcpUrl", mcpUrl],
    ["apiKey", apiKey],
  ] as const)
    if (value !== undefined && typeof value !== "string")
      throw new Error(`"${field}" in ${FILE_LABEL} must be a string.`)
  return { url: nonBlank(mcpUrl), key: nonBlank(apiKey) }
}

/** The JSON a tool answered with: structured content, else its first text block. */
function payload(result: Awaited<ReturnType<Client["callTool"]>>): unknown {
  if (result.structuredContent) return result.structuredContent
  const content = (result.content ?? []) as Array<{ type: string; text?: string }>
  const text = content.find((c) => c.type === "text")?.text ?? ""
  try {
    return JSON.parse(text)
  } catch {
    return { message: text }
  }
}

function refusalOf(body: unknown): Refusal {
  const b = (body ?? {}) as Record<string, unknown>
  const err = (b.error ?? b) as Record<string, unknown>
  const message =
    nonBlank(err.message_for_user) ?? nonBlank(err.message) ?? "Dippr refused the request without a reason."
  return new Refusal(message, nonBlank(err.code), nonBlank(err.next_action), nonBlank(err.message))
}

const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"]
const isLoopbackHttp = (u: URL) => u.protocol === "http:" && LOOPBACK.includes(u.hostname)

/**
 * Characters refused in a sign-in link: whitespace, control characters (terminal escapes), and the
 * quote, `$` and backtick that a Windows shell would expand when the browser is opened.
 */
const UNSAFE_LINK = /[\s\x00-\x1f\x7f-\x9f"`$]/

/**
 * The sign-in link, normalised, once it is safe to print and open: a valid https URL (http only on
 * loopback, and only when the MCP URL itself is loopback http, for local development) with no character
 * a terminal or shell acts on, both as Dippr sent it and as parsed (parsing decodes some host characters,
 * e.g. `%24` or a fullwidth `＄` to `$`). Otherwise a Refusal saying the link was not opened.
 */
export function safeSignInLink(raw: string | undefined, mcpUrl: URL): string {
  if (!nonBlank(raw)) throw new Refusal("Dippr returned no sign-in link.")
  const unsafe = new Refusal("Dippr returned a sign-in link with unsafe characters, so it was not opened.")
  if (UNSAFE_LINK.test(raw!)) throw unsafe
  let link: URL
  try {
    link = new URL(raw!)
  } catch {
    throw new Refusal("Dippr returned a sign-in link that is not a valid URL, so it was not opened.")
  }
  if (link.protocol !== "https:" && !(isLoopbackHttp(mcpUrl) && isLoopbackHttp(link)))
    throw new Refusal("Dippr returned a sign-in link that is not https, so it was not opened.")
  if (UNSAFE_LINK.test(link.href)) throw unsafe
  return link.href
}

/**
 * The OAuth provider for a stored MCP sign-in. The SDK reads, refreshes and saves the stored tokens
 * through it; the server's configured client (`oauth.clientId` / `clientSecret`) is what a
 * pre-registered client refreshes with.
 */
export function signInProvider(signIn: McpSignIn): McpOAuthProvider {
  return new McpOAuthProvider(signIn.server, signIn.serverUrl, signIn.oauth, { onRedirect: () => {} }, signIn.auth)
}

/** How long one call to Dippr may take, sign-in refresh included, before `apps` gives up. */
export const TIMEOUT_MS = 30_000

class NoAnswer extends Error {}

function noAnswer(url: URL, source: string, timeoutMs: number): NoAnswer {
  const seconds = Math.round(timeoutMs / 1000)
  return new NoAnswer(
    `Dippr at ${url.origin} (${source}) did not answer within ${seconds} ${seconds === 1 ? "second" : "seconds"}. ` +
      "Check your network and the MCP URL, then try again; behind a proxy, check that it forwards to Dippr.",
  )
}

/** A fetch whose every request, MCP and OAuth alike, is cancelled when `signal` aborts. */
function cancellable(signal: AbortSignal): typeof fetch {
  return ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal })) as typeof fetch
}

/** Runs `work` with a deadline. On expiry it aborts every request the client has open, whether or
 * not the SDK put its own timer on it (the `initialized` notification has none), and rejects. */
async function within<T>(abort: AbortController, timeoutMs: number, work: () => Promise<T>, expired: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abort.abort()
      reject(expired())
    }, timeoutMs)
  })
  try {
    return await Promise.race([work(), deadline])
  } finally {
    clearTimeout(timer)
  }
}

export class AppsClient {
  private constructor(
    private readonly client: Client,
    private readonly mcpUrl: URL,
    private readonly source: string,
    private readonly timeoutMs: number,
    private readonly abort: AbortController,
  ) {}

  static async open(cfg: DipprConfig, options: { timeoutMs?: number } = {}): Promise<AppsClient> {
    const timeoutMs = options.timeoutMs ?? TIMEOUT_MS
    const url = parseMcpUrl(cfg.mcpUrl, cfg.source)
    if (url.protocol !== "https:" && !isLoopbackHttp(url))
      throw new Error(`The Dippr MCP URL (${cfg.source}) must be https: ${url.origin}`)
    const headers: Record<string, string> = { "x-altimate-client": `altimate-code/${InstallationVersion}` }
    if (!cfg.signIn) headers.Authorization = `Bearer ${cfg.apiKey}`
    const authProvider = cfg.signIn ? signInProvider(cfg.signIn) : undefined
    const abort = new AbortController()
    const transport = new StreamableHTTPClientTransport(url, {
      authProvider,
      requestInit: { headers },
      fetch: cancellable(abort.signal),
    })
    const client = new Client({ name: "altimate-code-apps", version: InstallationVersion })
    try {
      // The deadline covers the whole handshake, sign-in refresh and `initialized` notification included.
      await within(abort, timeoutMs, () => client.connect(transport), () => noAnswer(url, cfg.source, timeoutMs))
    } catch (e) {
      if (e instanceof NoAnswer) {
        await client.close().catch(() => undefined)
        throw e
      }
      if (cfg.signIn && e instanceof UnauthorizedError)
        throw new Error(
          `Your Dippr sign-in has expired. Run \`altimate-code mcp auth ${cfg.signIn.server}\` to sign in again.`,
        )
      // Dippr answered with an HTTP error: the network is fine, so point at the sign-in, the key or the URL instead.
      if (e instanceof StreamableHTTPError && typeof e.code === "number" && e.code >= 400) {
        const at = `Dippr at ${url.origin} (${cfg.source})`
        if (e.code === 429 || e.code >= 500)
          throw new Error(`${at} answered with an error (HTTP ${e.code}). Try again later.`, { cause: e })
        const check =
          e.code !== 401 && e.code !== 403
            ? "Check the MCP URL."
            : cfg.signIn
              ? `Sign in again with \`altimate-code mcp auth ${cfg.signIn.server}\`.`
              : "Check DIPPR_API_KEY or the key in ~/.altimate/dippr.json, or sign in with `altimate-code mcp auth`."
        throw new Error(`${at} refused the connection (HTTP ${e.code}). ${check}`, { cause: e })
      }
      // A bare "fetch failed" names neither Dippr nor the URL; say where the connection went and what to check.
      const reason = (e instanceof Error ? e.message : String(e)).trim()
      // Runtime messages may already end a sentence ("…access the url?"); add a full stop only when they don't.
      const sentence = /[.?!]$/.test(reason) ? reason : `${reason}.`
      throw new Error(
        `Could not connect to Dippr at ${url.origin} (${cfg.source}): ${sentence} ` +
          "Check your network and the MCP URL; behind a proxy that inspects HTTPS, set NODE_EXTRA_CA_CERTS to its CA certificate.",
        { cause: e },
      )
    }
    return new AppsClient(client, url, cfg.source, timeoutMs, abort)
  }

  async close() {
    this.abort.abort()
    await this.client.close().catch(() => undefined)
  }

  private async call(name: string, args: Record<string, unknown>): Promise<unknown> {
    const result = await within(
      this.abort,
      this.timeoutMs,
      () => this.client.callTool({ name, arguments: args }),
      () => noAnswer(this.mcpUrl, this.source, this.timeoutMs),
    ).catch(async (e) => {
      // A timed-out client has had its requests aborted; close it so nothing is left running.
      if (e instanceof NoAnswer) await this.close()
      throw e
    })
    const body = payload(result)
    if (result.isError) throw refusalOf(body)
    return body
  }

  async list(): Promise<Connector[]> {
    return answer("list_connectors", ListSchema, await this.call("list_connectors", {})).connectors
  }

  async connect(connector: string, method?: string): Promise<SignIn> {
    const body = answer(
      "connect_connector",
      SignInSchema,
      await this.call("connect_connector", method ? { connector, method } : { connector }),
    )
    if (!nonBlank(body.sign_in_url)) {
      if (body.state === "connected") return { ...body, sign_in_url: undefined }
      throw new Refusal(nonBlank(body.message_for_user) ?? "Dippr returned no sign-in link.")
    }
    return { ...body, sign_in_url: safeSignInLink(body.sign_in_url, this.mcpUrl) }
  }

  async disconnect(connector: string): Promise<{ connector: string; state?: string }> {
    return answer("disconnect_connector", DisconnectSchema, await this.call("disconnect_connector", { connector }))
  }
}
