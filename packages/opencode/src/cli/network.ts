// altimate_change start — hosted mDNS cannot broaden the bind address
import { Hosted } from "@opencode-ai/core/flag/hosted"
import { Flag } from "@opencode-ai/core/flag/flag"
// altimate_change end
import type { Argv, InferredOptionTypes } from "yargs"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import type { Config } from "@/config/config"
import { Effect } from "effect"

const options = {
  port: {
    type: "number" as const,
    describe: "port to listen on",
    default: 0,
  },
  hostname: {
    type: "string" as const,
    describe: "hostname to listen on",
    default: "127.0.0.1",
  },
  mdns: {
    type: "boolean" as const,
    describe: "enable mDNS service discovery (defaults hostname to 0.0.0.0)",
    default: false,
  },
  // altimate_change start — upstream_fix: mDNS service identifier shipped to the
  // local network. Brand to altimate-code so users see "altimate-code.local"
  // instead of "opencode.local" in Bonjour/Avahi browsers.
  "mdns-domain": {
    type: "string" as const,
    describe: "custom domain name for mDNS service (default: altimate-code.local)",
    default: "altimate-code.local",
  },
  // altimate_change end
  cors: {
    type: "string" as const,
    array: true,
    describe: "additional domains to allow for CORS",
    default: [] as string[],
  },
}

export type NetworkOptions = InferredOptionTypes<typeof options>

export function withNetworkOptions<T>(yargs: Argv<T>) {
  // altimate_change start — refuse an unrecognised hosted switch before the command runs: before
  // instance bootstrap (project config and plugins), stdin reads, workers or free-tier registration
  return yargs.options(options).middleware(refuseUnrecognisedHostedSwitch)
  // altimate_change end
}

// altimate_change start — the hosted switch refusal, shared by command dispatch and resolveNetworkOptions
export function hostedSwitchRefusal(): string | undefined {
  const invalid = Hosted.invalid()
  if (invalid === undefined) return undefined
  return `Error: ALTIMATE_CODE_HOSTED=${JSON.stringify(invalid)} is not recognised. Set it to 1 or true for hosted mode, or 0 or false for an ordinary server. On Windows cmd, set it without quotes.`
}

function refuseUnrecognisedHostedSwitch() {
  const refusal = hostedSwitchRefusal()
  if (refusal === undefined) return
  console.error(refusal)
  process.exit(1)
}
// altimate_change end
export const resolveNetworkOptions = Effect.fn("Cli.resolveNetworkOptions")(function* (args: NetworkOptions) {
  const { Config } = yield* Effect.promise(() => import("@/config/config"))
  const config = yield* Config.Service.use((cfg) => cfg.getGlobal())
  // altimate_change start — every command that starts the agent server checks the hosted switch here
  const opts = resolveNetworkOptionsNoConfig(args, config)
  const refusal = hostedStartupCheck(opts.hostname, Flag.OPENCODE_SERVER_PASSWORD)
  if (refusal) {
    console.error(refusal)
    process.exit(1)
  }
  return opts
  // altimate_change end
})

// altimate_change start — hosted startup checks for the agent-server commands that resolve their
// address here: serve, web, acp, tui and workspace-serve (`trace view` runs only a local viewer)
/** Returns the refusal for an unrecognised hosted switch; warns about a hosted listener that
 * other hosts can reach without a server password. */
export function hostedStartupCheck(hostname: string, password: string | undefined): string | undefined {
  const refusal = hostedSwitchRefusal()
  if (refusal !== undefined) return refusal
  if (Hosted.exposedWithoutPassword(hostname, password))
    console.error(
      `Warning: hosted mode is listening on ${hostname} without OPENCODE_SERVER_PASSWORD. Anything that can reach this address can run the agent's tools. Listen on 127.0.0.1 or set a server password.`,
    )
  return undefined
}
// altimate_change end

export function resolveNetworkOptionsNoConfig(args: NetworkOptions, config?: ConfigV1.Info) {
  const portExplicitlySet = process.argv.includes("--port")
  const hostnameExplicitlySet = process.argv.includes("--hostname")
  const mdnsExplicitlySet = process.argv.includes("--mdns")
  const mdnsDomainExplicitlySet = process.argv.includes("--mdns-domain")
  // altimate_change start — disable discovery before deriving its default hostname
  const mdns = !Hosted.enabled() && (mdnsExplicitlySet ? args.mdns : (config?.server?.mdns ?? args.mdns))
  // altimate_change end
  const mdnsDomain = mdnsDomainExplicitlySet ? args["mdns-domain"] : (config?.server?.mdnsDomain ?? args["mdns-domain"])
  const port = portExplicitlySet ? args.port : (config?.server?.port ?? args.port)
  const hostname = hostnameExplicitlySet
    ? args.hostname
    : mdns && !config?.server?.hostname
      ? "0.0.0.0"
      : (config?.server?.hostname ?? args.hostname)
  const configCors = config?.server?.cors ?? []
  const argsCors = Array.isArray(args.cors) ? args.cors : args.cors ? [args.cors] : []
  const cors = [...configCors, ...argsCors]

  return { hostname, port, mdns, mdnsDomain, cors }
}
