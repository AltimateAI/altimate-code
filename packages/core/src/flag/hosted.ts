import type { ConfigV1 } from "../v1/config/config"

/** Process-wide headless hosting policy. Set before starting the server. */
export function enabled(): boolean {
  const value = process.env.ALTIMATE_CODE_HOSTED?.trim().toLowerCase()
  return value === "1" || value === "true"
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
  const path = pathname.replace(/^\/api(?=\/)/, "")
  return (
    path.startsWith("/pty") ||
    (method === "PUT" && path.startsWith("/auth")) ||
    path === "/global/upgrade" ||
    path.startsWith("/global/upgrade/") ||
    path.startsWith("/altimate/base/") ||
    path.startsWith("/altimate/workspace/")
  )
}

export * as Hosted from "./hosted"
