import type { ConfigV1 } from "../v1/config/config"

let warnedInvalidValue = false

/** Process-wide headless hosting policy. Set before starting the server. */
export function enabled(): boolean {
  const value = process.env.ALTIMATE_CODE_HOSTED?.trim().toLowerCase()
  if (value && !["1", "true", "0", "false"].includes(value) && !warnedInvalidValue) {
    warnedInvalidValue = true
    console.warn("Unrecognized ALTIMATE_CODE_HOSTED value; hosted protections are disabled. Use 1/true to enable or 0/false to disable.")
  }
  return value === "1" || value === "true"
}

// Validate the security switch as soon as the startup policy module loads.
enabled()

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
    (write && /^\/mcp\/[^/]+\/(?:connect|disconnect)$/.test(path)) ||
    /^\/mcp\/[^/]+\/auth(?:\/|$)/.test(path) ||
    (write && /^\/altimate\/(?:rules|skill)(?:\/|$)/.test(path)) ||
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
    Array.from(new Set([...Object.keys(source), ...toolNames]), (name) => [name, source[name]] as const).filter(
      ([name, value]) => {
        if (value === undefined) return false
        const upper = name.toUpperCase()
        if (upper.startsWith("OPENCODE_") || upper.startsWith("ALTIMATE_CLI_")) return false
        if (/(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/.test(upper)) return false
        return toolNames.has(upper) || upper.startsWith("LC_") || extra.has(name)
      },
    ),
  )
  return { ...filtered, ALTIMATE_CODE_HOSTED: "1" }
}
