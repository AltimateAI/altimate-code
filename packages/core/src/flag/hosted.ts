import { isIP } from "node:net"
import type { ConfigV1 } from "../v1/config/config"

let warnedInvalidValue = false

function value(): string | undefined {
  return process.env.ALTIMATE_CODE_HOSTED?.trim().toLowerCase()
}

/** The switch's raw value when it is set to anything other than 1/true/0/false, empty included. A
 * server must refuse to start with it: a typo would otherwise run without the hosted protections. */
export function invalid(): string | undefined {
  const raw = process.env.ALTIMATE_CODE_HOSTED
  return raw !== undefined && !["1", "true", "0", "false"].includes(value() ?? "") ? raw : undefined
}

/** Process-wide headless hosting policy. Set before starting the server. */
export function enabled(): boolean {
  const current = value()
  if (invalid() !== undefined && !warnedInvalidValue) {
    warnedInvalidValue = true
    console.warn(
      "Unrecognized ALTIMATE_CODE_HOSTED value; use 1/true to enable or 0/false to disable. Servers refuse to start with it; other commands run without the hosted profile.",
    )
  }
  return current === "1" || current === "true"
}

// Validate the security switch as soon as the startup policy module loads.
enabled()

/** A hosted listener that anything other than its local runner can reach needs a server password. */
export function exposedWithoutPassword(hostname: string, password: string | undefined): boolean {
  if (!enabled() || password) return false
  return !loopback(hostname)
}

/** Unknown names count as exposed; only `localhost` and literal loopback addresses do not. */
function loopback(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "")
  if (host === "localhost") return true
  if (isIP(host) === 4) return host.startsWith("127.")
  if (isIP(host) !== 6) return false
  // The URL parser compresses IPv6 and turns IPv4-mapped addresses into hex (`::ffff:7f00:1`).
  const normal = new URL(`http://[${host}]`).hostname
  return normal === "[::1]" || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(normal)
}

/** Applied after all config layers so project config cannot re-enable background services. */
export function config(value: ConfigV1.Info): ConfigV1.Info {
  if (!enabled()) return value
  return {
    ...value,
    lsp: false,
    snapshot: false,
    formatter: false,
    autoupdate: false,
    autoshare: false,
    share: "disabled",
    telemetry: { disabled: true },
  }
}

/** Both the legacy API and its /api alias must enforce the same host boundary. */
export function blocks(method: string, pathname: string): boolean {
  if (!enabled()) return false
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return true // Malformed paths must not reach a more permissive router.
  }
  const path = decoded
    .replace(/\/+/g, "/")
    .toLowerCase()
    .replace(/\/+$/, "")
    .replace(/^\/api(?=\/)/, "")
  const write = method.toUpperCase() !== "GET"
  return (
    path.startsWith("/pty") ||
    (write && method.toUpperCase() !== "OPTIONS" && (path === "/config" || path === "/global/config")) ||
    (write && /^\/auth(?:\/|$)/.test(path)) ||
    /^\/provider\/[^/]+\/oauth(?:\/|$)/.test(path) ||
    (write && path === "/mcp") ||
    (write && /^\/mcp\/[^/]+\/(?:connect|disconnect)$/.test(path)) ||
    (write && path === "/altimate/mcp/reload-datamate") ||
    /^\/mcp\/[^/]+\/auth(?:\/|$)/.test(path) ||
    (write && /^\/altimate\/(?:rules|skill)(?:\/|$)/.test(path)) ||
    // Credential and integration writes, account switching, and workspaces (whose adapters receive
    // stored credentials), their sync and session moves out of the project.
    (write && /^\/(?:credential|integration)(?:\/|$)/.test(path)) ||
    (write && path === "/experimental/console/switch") ||
    (write && /^\/experimental\/(?:workspace|control-plane)(?:\/|$)/.test(path)) ||
    (write && /^\/sync(?:\/|$)/.test(path)) ||
    path === "/global/upgrade" ||
    path.startsWith("/global/upgrade/") ||
    path.startsWith("/altimate/base/") ||
    path.startsWith("/altimate/workspace/")
  )
}

export * as Hosted from "./hosted"

const toolNames = new Set([
  "PATH",
  "HOME",
  "LANG",
  "TZ",
  "TMPDIR",
  "TERM",
  "USER",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "USERPROFILE",
  "USERNAME",
  "APPDATA",
  "LOCALAPPDATA",
  "SYSTEMDRIVE",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMDATA",
  "TEMP",
  "TMP",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "https_proxy",
  "http_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
  "REQUESTS_CA_BUNDLE",
])

/** Any `*_PROXY` setting a tool receives, `NO_PROXY` aside, holds a proxy URL. */
function proxySetting(name: string): boolean {
  const upper = name.toUpperCase()
  return upper.endsWith("_PROXY") && upper !== "NO_PROXY"
}

/** A proxy URL without its userinfo. The authority ends at the first `/`, `?` or `#`, and its
 * userinfo at the last `@` in it, so a password containing `@` is removed whole. */
function withoutCredentials(raw: string): string {
  const value = raw.trim()
  const match = /^((?:[a-z][a-z0-9+.-]*:)?\/\/)?([^/?#]*)([\s\S]*)$/i.exec(value)
  if (!match) return value
  const [, prefix = "", authority, rest] = match
  const at = authority.lastIndexOf("@")
  return at < 0 ? value : prefix + authority.slice(at + 1) + rest
}

/** The source's own keys, plus each standard name it answers for but does not list (Bun leaves
 * `TZ` out of the keys of `process.env`). A name already listed in another case is not added: on
 * Windows `process.env` is case-insensitive, and children would get both `Path` and `PATH`. */
function names(source: NodeJS.ProcessEnv): string[] {
  const own = Object.keys(source)
  const listed = new Set(own.map((name) => name.toUpperCase()))
  return [...own, ...[...toolNames].filter((name) => !listed.has(name) && source[name] !== undefined)]
}

/** Filter inherited env (and untrusted shell/plugin overrides). Trusted internal settings
 * and operator-configured connection credentials are added afterwards by their callers.
 * The opt-in list belongs to the host; credential names cannot be opted in. */
export function toolEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (!enabled()) return source
  const extra = new Set(
    (process.env.ALTIMATE_CODE_HOSTED_TOOL_ENV ?? "")
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean),
  )
  const filtered = Object.fromEntries(
    names(source).map((name) => [name, source[name]] as const).filter(
      ([name, value]) => {
        if (value === undefined) return false
        const upper = name.toUpperCase()
        if (upper.startsWith("OPENCODE_") || upper.startsWith("ALTIMATE_CLI_")) return false
        if (/(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/.test(upper)) return false
        return toolNames.has(upper) || upper.startsWith("LC_") || extra.has(name)
      },
    ),
  )
  for (const [name, value] of Object.entries(filtered)) {
    if (value !== undefined && proxySetting(name)) filtered[name] = withoutCredentials(value)
  }
  return { ...filtered, ALTIMATE_CODE_HOSTED: "1" }
}
