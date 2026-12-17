import { isIP } from "node:net"
import type { ConfigV1 } from "../v1/config/config"

let warnedInvalidValue = false
const warnedDroppedProxy = new Set<string>()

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
  // A zone index (`fe80::1%eth0`) is not loopback and does not parse as a URL host.
  if (host.includes("%")) return false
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
    // Decode each segment on its own, keeping an encoded separator inside its segment: the routers
    // match on the raw path, so `/mcp/team%2Fserver/connect` is one name, not two segments.
    decoded = pathname
      .split("/")
      .map((segment) => decodeURIComponent(segment).replace(/[\/\\]/g, "%2f"))
      .join("/")
  } catch {
    return true // Malformed paths must not reach a more permissive router.
  }
  const path = decoded
    .replace(/\/+/g, "/")
    .toLowerCase()
    .replace(/\/+$/, "")
    .replace(/^\/api(?=\/)/, "")
  // HEAD reads like GET, and an OPTIONS preflight reaches CORS before any handler.
  const write = !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase())
  return (
    path.startsWith("/pty") ||
    (write && (path === "/config" || path === "/global/config")) ||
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
    // Removes any directory it is given, not only the project's registered worktrees; and replies to
    // a rule proposal push rules to the team queue with the signed-in account.
    (method.toUpperCase() === "DELETE" && path === "/experimental/worktree") ||
    (write && /^\/rule-proposal\/[^/]+\/reply$/.test(path)) ||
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

/** A proxy URL without its userinfo, or undefined when it cannot be cleaned safely. The authority
 * ends at the first `/`, `?` or `#`, and its userinfo at the last `@` in it, so a password containing
 * `@` is removed whole. An `@` after the authority may be a password containing an unencoded `/`, `?`
 * or `#`; such a value is dropped rather than passed on with the credentials in it. */
function withoutCredentials(raw: string): string | undefined {
  const value = raw.trim()
  const match = /^((?:[a-z][a-z0-9+.-]*:)?\/\/)?([^/?#]*)([\s\S]*)$/i.exec(value)
  if (!match) return undefined
  const [, prefix = "", authority, rest] = match
  if (rest.includes("@")) return undefined
  const at = authority.lastIndexOf("@")
  return at < 0 ? value : prefix + authority.slice(at + 1) + rest
}

/** The source's own keys, plus each standard name it answers for but does not list (Bun leaves
 * `TZ` out of the keys of `process.env`). A name already listed in another case is not added: on
 * Windows `process.env` is case-insensitive, and children would get both `Path` and `PATH`. */
function names(source: NodeJS.ProcessEnv): string[] {
  const own = Object.keys(source)
  const listed = new Set(own.map((name) => name.toUpperCase()))
  const probed = [...toolNames].filter((name) => {
    const upper = name.toUpperCase()
    if (listed.has(upper) || source[name] === undefined) return false
    listed.add(upper) // `https_proxy` and `HTTPS_PROXY` are one variable on Windows
    return true
  })
  return [...own, ...probed]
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
    if (value === undefined || !proxySetting(name)) continue
    const clean = withoutCredentials(value)
    if (clean !== undefined) {
      filtered[name] = clean
      continue
    }
    delete filtered[name]
    // Once per name, and never the value: it may hold the credentials it could not be cleaned of.
    if (!warnedDroppedProxy.has(name)) {
      warnedDroppedProxy.add(name)
      console.warn(
        `Hosted mode left ${name} out of tool subprocesses: its credentials could not be separated from the URL. Percent-encode "@", "/", "?" and "#" in the proxy user name and password.`,
      )
    }
  }
  return { ...filtered, ALTIMATE_CODE_HOSTED: "1" }
}
