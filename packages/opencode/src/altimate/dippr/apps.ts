// altimate_change - new file
//
// Connecting a person's apps (Linear, GitHub, Jira, ...) through their Dippr workspace.
// Dippr's MCP server owns the whole flow: `list_connectors`, `connect_connector` (a one-use sign-in
// link the person opens in their browser) and `disconnect_connector`. This client never sees a
// vendor token; it only relays the link and the refusals Dippr returns.
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import path from "path"
import { Global } from "../../global"
import { Filesystem } from "../../util/filesystem"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import z from "zod"

/** Where Dippr's MCP server is and the credential sent to it. */
export type DipprConfig = { mcpUrl: string; apiKey: string }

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
  /** Sign-in methods the app offers, default first (oauth, api_key), when the server reports them. */
  methods?: string[]
}

export type SignIn = { connector: string; sign_in_url: string; expires_at?: string; message_for_user?: string }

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
    methods: z.array(z.string()).optional(),
  })
  .passthrough()
const ListSchema = z.object({ connectors: z.array(ConnectorSchema).default([]) })
const SignInSchema = z.object({
  connector: z.string().default(""),
  sign_in_url: z.string(),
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

/** A refusal from Dippr: the reason, what to do next, and the API-key case called out. */
export class Refusal extends Error {
  constructor(
    message: string,
    readonly code?: string,
    readonly nextAction?: string,
  ) {
    super(message)
    this.name = "Refusal"
  }
  /** Dippr API keys act as their own service user, not as the person. */
  get byApiKey(): boolean {
    return /api key|service user/i.test(`${this.message} ${this.nextAction ?? ""}`)
  }
}

export const NOT_CONFIGURED = "Dippr is not configured. Connect to Dippr first, or set DIPPR_MCP_URL and DIPPR_API_KEY."

export const API_KEY_HINT =
  "Dippr API keys act as their own service user, not as you, so they cannot connect your apps yet. " +
  "Sign in to Dippr as yourself (dip mcp login) or ask your AI to connect the app in a chat signed in as you."

function nonBlank(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined
}

/**
 * The Dippr connection, or undefined when none is set: DIPPR_MCP_URL and DIPPR_API_KEY, else the
 * `dippr` block of ~/.altimate/altimate.json ({"dippr": {"mcpUrl": "...", "apiKey": "..."}}), which the
 * Connect to Dippr flow writes.
 */
export async function config(env: Record<string, string | undefined> = process.env): Promise<DipprConfig | undefined> {
  const envUrl = nonBlank(env.DIPPR_MCP_URL)
  const envKey = nonBlank(env.DIPPR_API_KEY)
  if (envUrl && envKey) return { mcpUrl: envUrl, apiKey: envKey }
  const p = path.join(Global.Path.home, ".altimate", "altimate.json")
  if (!(await Filesystem.exists(p))) return undefined
  try {
    const raw = JSON.parse(await Filesystem.readText(p)) as { dippr?: { mcpUrl?: unknown; apiKey?: unknown } }
    const url = envUrl ?? nonBlank(raw.dippr?.mcpUrl)
    const key = envKey ?? nonBlank(raw.dippr?.apiKey)
    return url && key ? { mcpUrl: url, apiKey: key } : undefined
  } catch {
    return undefined
  }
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
  return new Refusal(message, nonBlank(err.code), nonBlank(err.next_action))
}

export class AppsClient {
  private constructor(private readonly client: Client) {}

  static async open(cfg: DipprConfig): Promise<AppsClient> {
    const url = new URL(cfg.mcpUrl)
    if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)))
      throw new Error(`The Dippr MCP URL must be https: ${url.origin}`)
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: {
        headers: { Authorization: `Bearer ${cfg.apiKey}`, "x-altimate-client": `altimate-code/${InstallationVersion}` },
      },
    })
    const client = new Client({ name: "altimate-code-apps", version: InstallationVersion })
    await client.connect(transport)
    return new AppsClient(client)
  }

  async close() {
    await this.client.close().catch(() => undefined)
  }

  private async call(name: string, args: Record<string, unknown>): Promise<unknown> {
    const result = await this.client.callTool({ name, arguments: args })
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
    if (!nonBlank(body.sign_in_url)) throw new Refusal("Dippr returned no sign-in link.")
    const link = new URL(body.sign_in_url)
    if (
      link.protocol !== "https:" &&
      !(link.protocol === "http:" && ["localhost", "127.0.0.1"].includes(link.hostname))
    )
      throw new Refusal("Dippr returned a sign-in link that is not https, so it was not opened.")
    return body
  }

  async disconnect(connector: string): Promise<{ connector: string; state?: string }> {
    return answer("disconnect_connector", DisconnectSchema, await this.call("disconnect_connector", { connector }))
  }
}
