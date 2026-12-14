import type { TuiKV } from "@opencode-ai/plugin/tui"
import type { ActAs } from "./api-client"

export const DISMISS_MS = 7 * 24 * 60 * 60 * 1000

export interface DipprNotice {
  key: string
  message: string
  action?: { label: string; url: string }
}

const defaults = {
  credentials: async () => (await import("./api-client")).WorkspaceApi.captureCredentials(),
  tenant: async (actAs: ActAs) =>
    (await import("./api-client")).altimateRequest<unknown>("GET", "/tenant-info", {
      base: "/auth",
      actAs,
      reportErrors: false,
      timeoutMs: 5000,
    }),
  user: async (actAs: ActAs) =>
    (await import("./api-client")).altimateRequest<unknown>("GET", "/me", {
      base: "/users",
      actAs,
      reportErrors: false,
      timeoutMs: 5000,
    }),
  now: () => Date.now(),
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Optional startup information: malformed responses and unavailable services stay invisible. */
export async function loadDipprNotice(
  kv: Pick<TuiKV, "get">,
  dependencies: Partial<typeof defaults> = {},
): Promise<DipprNotice | undefined> {
  const deps = { ...defaults, ...dependencies }
  try {
    const credentials = await deps.credentials()
    if (!credentials) return undefined
    const key = `dippr-notice:${JSON.stringify([credentials.url, credentials.instance])}`
    const dismissed = kv.get(key)
    if (typeof dismissed === "number" && Number.isFinite(dismissed) && deps.now() - dismissed < DISMISS_MS)
      return undefined
    const info = await deps.tenant(credentials)
    if (!record(info)) return undefined
    const migration = info.dipprMigration === undefined ? "off" : info.dipprMigration
    const status = info.dipprMigrationStatus === undefined ? "not_started" : info.dipprMigrationStatus
    if (
      migration !== "offered" ||
      typeof status !== "string" ||
      !["not_started", "running", "failed", "migrated"].includes(status)
    )
      return undefined
    const base = info.frontendUrl
    if (typeof base !== "string" || !["http:", "https:"].includes(new URL(base).protocol)) return undefined
    const url = `${base.replace(/\/+$/, "")}/settings/migrate-to-dippr`
    if (status === "migrated") {
      return { key, message: "This workspace has moved to Dippr", action: { label: "View Dippr workspaces", url } }
    }
    const user = await deps.user(credentials)
    if (record(user) && user.role_title === "Owner") {
      return { key, message: "Your Altimate workspace can move to Dippr.", action: { label: "Migrate", url } }
    }
    return {
      key,
      message: "Your Altimate workspace can move to Dippr. Ask your Owner to move this workspace to Dippr.",
    }
  } catch {
    return undefined
  }
}

export function dismissDipprNotice(kv: Pick<TuiKV, "set">, notice: DipprNotice, now = Date.now()) {
  try {
    kv.set(notice.key, now)
  } catch {
    // A persistence failure must not interfere with the session or immediate dismissal.
  }
}
