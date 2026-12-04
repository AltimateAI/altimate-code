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
import * as Dippr from "../../altimate/dippr/apps"

const S = UI.Style
const out = (text = "") => console.log(text)
const json = (value: unknown) => console.log(JSON.stringify(value, null, 2))
const jsonOption = { describe: "print machine-readable JSON", type: "boolean", default: false } as const

/** Runs fn with a Dippr apps client, or reports that Dippr is not configured. */
async function withClient<T>(asJson: boolean, fn: (c: Dippr.AppsClient) => Promise<T>): Promise<T | undefined> {
  const cfg = await Dippr.config()
  if (!cfg) {
    fail(new Error(Dippr.NOT_CONFIGURED), asJson)
    return undefined
  }
  let client: Dippr.AppsClient | undefined
  try {
    client = await Dippr.AppsClient.open(cfg)
    return await fn(client)
  } catch (e) {
    fail(e, asJson)
    return undefined
  } finally {
    await client?.close()
  }
}

export function fail(error: unknown, asJson = false) {
  const refusal = error instanceof Dippr.Refusal ? error : undefined
  const message = clean(error instanceof Error ? error.message : String(error))
  const next = refusal?.byApiKey ? Dippr.API_KEY_HINT : refusal?.nextAction ? clean(refusal.nextAction) : undefined
  if (asJson) json({ status: "failed", code: refusal?.code, message, next_action: next })
  else {
    UI.error(message)
    if (next) out(`  ${S.TEXT_DIM}Next: ${next}${S.TEXT_NORMAL}`)
  }
  process.exitCode = 1
}

export function printApps(apps: Dippr.Connector[]) {
  out()
  out(`${S.TEXT_HIGHLIGHT_BOLD}◆ Apps in your Dippr workspace${S.TEXT_NORMAL}`)
  out()
  for (const a of apps) {
    const connected = a.state === "connected" || a.connection_status === "connected"
    const icon = connected ? `${S.TEXT_SUCCESS}●` : a.state === "blocked" ? `${S.TEXT_DIM}·` : `${S.TEXT_INFO}○`
    const methods = a.methods?.length ? `  ${S.TEXT_DIM}${a.methods.map(clean).join(" / ")}${S.TEXT_NORMAL}` : ""
    out(
      `  ${icon}${S.TEXT_NORMAL} ${S.TEXT_NORMAL_BOLD}${clean(a.name || a.id).padEnd(20)}${S.TEXT_NORMAL} ${clean(a.state).padEnd(15)} ${S.TEXT_DIM}${clean(a.id)}${S.TEXT_NORMAL}${methods}`,
    )
  }
  out()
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

const ConnectCommand = cmd({
  command: "connect [app]",
  describe: "connect one of your apps: prints Dippr's sign-in link and opens it in your browser",
  builder: (yargs: Argv) =>
    yargs
      .positional("app", { type: "string", describe: "app id from `apps list`; omit to choose" })
      .option("method", { type: "string", describe: "sign-in method when the app offers several (oauth, api_key)" })
      .option("open", {
        type: "boolean",
        describe: "open the browser (on by default; with --json only when --open is given)",
      })
      .option("json", jsonOption),
  handler: async (args) => {
    await withClient(args.json, async (c) => {
      let id = args.app
      if (!id) {
        if (args.json) throw new Error("Name the app to connect (see `apps list`).")
        const apps = (await c.list()).filter((a) => a.state !== "connected" && a.state !== "blocked")
        if (apps.length === 0) return out("Every app you can connect is already connected.")
        const pick = await prompts.select({
          message: "Connect which app?",
          options: apps.map((a) => ({ value: a.id, label: clean(a.name || a.id), hint: clean(a.state) })),
        })
        if (prompts.isCancel(pick)) return
        id = String(pick)
      }
      const s = await c.connect(id, args.method)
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
