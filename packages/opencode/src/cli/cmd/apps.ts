// altimate_change - new file
//
// `apps`: connect the person's own apps (Linear, GitHub, Jira, ...) through their Dippr workspace.
// Dippr runs the sign-in in the person's browser and keeps the login; this command lists
// the apps, starts a connection by printing (and opening) Dippr's one-use link, and disconnects.
import type { Argv } from "yargs"
import open from "open"
import * as prompts from "@clack/prompts"
import { cmd } from "./cmd"
import { UI } from "../ui"
import { clean } from "./integrations"
import { mergeDeep } from "remeda"
import { oauthConfigOf, type McpOAuthConfig } from "../../mcp/oauth-provider"
import { readSources } from "../../altimate/debug/config-facts"
import * as Dippr from "../../altimate/dippr/apps"

const S = UI.Style
const out = (text = "") => console.log(text)
const json = (value: unknown) => console.log(JSON.stringify(value, null, 2))
const jsonOption = { describe: "print machine-readable JSON", type: "boolean", default: false } as const

/** Runs fn with a Dippr apps client, or reports that Dippr is not configured. */
async function withClient<T>(asJson: boolean, fn: (c: Dippr.AppsClient) => Promise<T>): Promise<T | undefined> {
  let client: Dippr.AppsClient | undefined
  try {
    const cfg = await Dippr.config(process.env, undefined, configuredOAuth)
    if (!cfg) throw new Error(Dippr.NOT_CONFIGURED)
    client = await Dippr.AppsClient.open(cfg)
    return await fn(client)
  } catch (e) {
    fail(e, asJson)
    return undefined
  } finally {
    await client?.close()
  }
}

/**
 * The `oauth` block altimate-code's config (global and the project in `directory`) gives the MCP server
 * `name`: a pre-registered client, which refreshing its stored tokens needs. `{}` when it has none, or
 * when the server is configured at a URL other than `serverUrl`, the one its stored tokens were issued
 * for, so one server's client secret never goes to another's token endpoint.
 *
 * The config files are read, substituted and merged as the loader does, but without loading a project
 * instance, so nothing is written (no `.gitignore`, no `$schema`) and no plugin starts. Remote and
 * account configs, which need the network, are not read. Called only when a stored sign-in is the
 * credential; a config file that cannot be read then fails the command, naming the file, since
 * refreshing with the wrong client would make the SDK discard the stored sign-in.
 */
export async function configuredOAuth(
  name: string,
  serverUrl: string,
  directory = process.cwd(),
): Promise<McpOAuthConfig> {
  const { files, parsed } = await readSources(directory)
  const failed = files.find((f) => f.status !== "parsed" && !f.skippedOnError)
  if (failed)
    throw new Error(
      `altimate-code's config ${failed.path} could not be read (${failed.error ?? failed.status}), ` +
        `so the OAuth client of the MCP server "${name}" is unknown. Fix the file and try again.`,
    )
  let mcp: Record<string, unknown> | undefined
  for (const { data } of parsed) {
    const entry = (data.mcp as Record<string, unknown> | undefined)?.[name]
    if (entry && typeof entry === "object") mcp = mergeDeep(mcp ?? {}, entry as Record<string, unknown>)
  }
  if (mcp?.type !== "remote" || typeof mcp.url !== "string" || !Dippr.sameUrl(mcp.url, serverUrl)) return {}
  return oauthConfigOf(mcp.oauth as Parameters<typeof oauthConfigOf>[0])
}

/**
 * Refuses a connect that cannot go ahead, before Dippr is contacted: with --json the app must be named,
 * and without a terminal there is no picker to choose one in.
 */
export function checkConnectArgs(app: string | undefined, asJson: boolean, interactive = Boolean(process.stdin.isTTY)) {
  if (app) return
  if (asJson) throw new Error("Name the app to connect (see `apps list`).")
  if (!interactive)
    throw new Error("No terminal to choose an app in: name it, e.g. `apps connect <app>` (see `apps list`).")
}

/**
 * Reports a failure and sets exit code 1: as JSON on stdout, else on stderr. Dippr's own next step is
 * kept; an API-key refusal adds the hint naming how to sign in as yourself.
 */
export function fail(error: unknown, asJson = false) {
  const refusal = error instanceof Dippr.Refusal ? error : undefined
  const message = clean(error instanceof Error ? error.message : String(error))
  const next = refusal?.nextAction ? clean(refusal.nextAction) : undefined
  const hint = refusal?.byApiKey ? Dippr.API_KEY_HINT : undefined
  if (asJson) json({ status: "failed", code: refusal?.code, message, next_action: next, hint })
  else {
    UI.error(message)
    if (next) UI.println(`  ${S.TEXT_DIM}Next: ${next}${S.TEXT_NORMAL}`)
    if (hint) UI.println(`  ${S.TEXT_DIM}${hint}${S.TEXT_NORMAL}`)
  }
  process.exitCode = 1
}

export function printApps(apps: Dippr.Connector[]) {
  out()
  out(`${S.TEXT_HIGHLIGHT_BOLD}◆ Apps in your Dippr workspace${S.TEXT_NORMAL}`)
  out()
  for (const a of apps) {
    const icon = Dippr.isConnected(a)
      ? `${S.TEXT_SUCCESS}●`
      : a.state === "blocked"
        ? `${S.TEXT_DIM}·`
        : `${S.TEXT_INFO}○`
    const state = Dippr.needsReconnect(a) ? "reconnect_needed" : a.state
    const methods = a.sign_in_methods?.length
      ? `  ${S.TEXT_DIM}${a.sign_in_methods.map(clean).join(" / ")}${S.TEXT_NORMAL}`
      : ""
    out(
      `  ${icon}${S.TEXT_NORMAL} ${S.TEXT_NORMAL_BOLD}${clean(a.name || a.id).padEnd(20)}${S.TEXT_NORMAL} ${clean(state).padEnd(16)} ${S.TEXT_DIM}${clean(a.id)}${S.TEXT_NORMAL}${methods}`,
    )
  }
  out()
}

/**
 * Asks which app to connect (or reconnect) and, when it offers several sign-in methods and none was
 * given, how (default first). Undefined when cancelled or when no app can be connected. Needs a
 * terminal; `checkConnectArgs` refuses before this is reached without one.
 */
export async function pickApp(
  c: Pick<Dippr.AppsClient, "list">,
  method?: string,
): Promise<{ id: string; method?: string } | undefined> {
  const apps = (await c.list()).filter(Dippr.isConnectable)
  if (apps.length === 0) {
    out("No app is left that you can connect. `apps list` shows which are connected or need an admin.")
    return undefined
  }
  const pick = await prompts.select({
    message: "Connect which app?",
    options: apps.map((a) => ({
      value: a.id,
      label: clean(a.name || a.id),
      hint: Dippr.needsReconnect(a) ? "Reconnect" : clean(a.state),
    })),
  })
  if (prompts.isCancel(pick)) return undefined
  const id = String(pick)
  const methods = apps.find((a) => a.id === id)?.sign_in_methods ?? []
  if (method || methods.length < 2) return { id, method }
  const how = await prompts.select({
    message: "Sign in how?",
    initialValue: methods[0],
    options: methods.map((m) => ({ value: m, label: clean(m) })),
  })
  if (prompts.isCancel(how)) return undefined
  return { id, method: String(how) }
}

const ListCommand = cmd({
  command: "list",
  describe: "list the apps your Dippr workspace offers and whether you are connected",
  builder: (yargs: Argv) => yargs.option("json", jsonOption),
  handler: async (args) => {
    await withClient(args.json, async (c) => {
      const apps = await c.list()
      if (args.json) return json({ connectors: apps })
      printApps(apps)
    })
  },
})

export const ConnectCommand = cmd({
  command: "connect [app]",
  describe: "connect one of your apps: prints Dippr's sign-in link and opens it in your browser",
  builder: (yargs: Argv) =>
    yargs
      .positional("app", { type: "string", describe: "app id from `apps list`; omit to choose" })
      .option("method", {
        type: "string",
        choices: ["oauth", "api_key", "none"],
        describe: "sign-in method when the app offers several (`apps list` shows each app's)",
      })
      .option("open", {
        type: "boolean",
        describe: "open the link in the browser; text output opens it unless --no-open, --json only with --open",
      })
      .option("json", jsonOption),
  handler: async (args) => {
    try {
      checkConnectArgs(args.app, args.json)
    } catch (e) {
      return fail(e, args.json)
    }
    await withClient(args.json, async (c) => {
      const chosen = args.app ? { id: args.app, method: args.method } : await pickApp(c, args.method)
      if (!chosen) return
      const id = chosen.id
      const s = await c.connect(id, chosen.method)
      if (!s.sign_in_url) {
        if (args.json) return json(s)
        out(`${S.TEXT_SUCCESS}✓${S.TEXT_NORMAL} ${clean(s.connector || id)} connected`)
        if (s.message_for_user) out(`  ${S.TEXT_DIM}${clean(s.message_for_user)}${S.TEXT_NORMAL}`)
        return
      }
      if (args.open ?? !args.json) await open(s.sign_in_url).catch(() => undefined)
      if (args.json) return json(s)
      out()
      out(`${S.TEXT_HIGHLIGHT_BOLD}Open this link to connect ${clean(s.connector || id)}:${S.TEXT_NORMAL}`)
      out(`  ${s.sign_in_url}`)
      if (s.message_for_user) out(`  ${S.TEXT_DIM}${clean(s.message_for_user)}${S.TEXT_NORMAL}`)
      out()
    })
  },
})

const DisconnectCommand = cmd({
  command: "disconnect <app>",
  describe: "remove your sign-in to an app; its tools stop working for your AI",
  builder: (yargs: Argv) => yargs.positional("app", { type: "string", demandOption: true }).option("json", jsonOption),
  handler: async (args) => {
    await withClient(args.json, async (c) => {
      const r = await c.disconnect(String(args.app))
      if (args.json) return json(r)
      out(`${S.TEXT_SUCCESS}✓${S.TEXT_NORMAL} ${clean(r.connector || args.app)} disconnected`)
    })
  },
})

export const AppsCommand = cmd({
  command: "apps",
  describe: "connect your apps (Linear, GitHub, Jira, ...) through your Dippr workspace",
  builder: (yargs: Argv) =>
    yargs.command(ListCommand).command(ConnectCommand).command(DisconnectCommand).demandCommand(),
  async handler() {},
})
