import type { TuiKV } from "@opencode-ai/plugin/tui"
import { createHash } from "crypto"
import type { ActAs } from "./api-client"

export const DISMISS_MS = 7 * 24 * 60 * 60 * 1000
export const NOTICE_TIMEOUT_MS = 5000
const STATUSES = ["not_started", "running", "failed", "migrated"]
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"]
const MIGRATE_PATH = "/settings/migrate-to-dippr"

export interface DipprNotice {
  /** Per account and migration state, so dismissing one state does not hide the next. */
  key: string
  message: string
  action?: { label: string; url: string }
  /** The moved notice shows once per account; after that only its palette command remains. */
  once?: boolean
  seen?: boolean
}

const defaults = {
  credentials: async () => (await import("./api-client")).WorkspaceApi.captureCredentials(),
  tenant: async (actAs: ActAs) =>
    (await import("./api-client")).altimateRequest<unknown>("GET", "/tenant-info", {
      base: "/auth",
      actAs,
      reportErrors: false,
      timeoutMs: NOTICE_TIMEOUT_MS,
    }),
  user: async (actAs: ActAs) =>
    (await import("./api-client")).altimateRequest<unknown>("GET", "/me", {
      base: "/users",
      actAs,
      reportErrors: false,
      timeoutMs: NOTICE_TIMEOUT_MS,
    }),
  now: () => Date.now(),
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** The migrate page on the tenant's frontend: https (http only on loopback), no userinfo. */
export function migrateToDipprUrl(frontendUrl: unknown): string | undefined {
  if (typeof frontendUrl !== "string") return undefined
  let url: URL
  try {
    url = new URL(frontendUrl.trim())
  } catch {
    return undefined
  }
  const secure = url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.includes(url.hostname))
  if (!secure || url.username || url.password) return undefined
  url.pathname = MIGRATE_PATH
  url.search = ""
  url.hash = ""
  return url.href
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
    const info = await deps.tenant(credentials)
    if (!record(info)) return undefined
    const status = info.dipprMigrationStatus
    if (typeof status !== "string" || !STATUSES.includes(status)) return undefined
    // The offer is an operator flag the move leaves alone: a moved tenant is told so even once it is off.
    if (status !== "migrated" && info.dipprMigration !== "offered") return undefined
    const url = migrateToDipprUrl(info.frontendUrl)
    if (!url) return undefined
    const scope = [credentials.url, credentials.instance, status]
    if (status === "migrated") {
      // Shown once per person, so its marker carries the signed-in user; only a hash of the id is stored.
      const user = await deps.user(credentials)
      const id = record(user) ? user.id : undefined
      if ((typeof id !== "number" || !Number.isFinite(id)) && (typeof id !== "string" || !id)) return undefined
      const person = createHash("sha256").update(String(id)).digest("hex").slice(0, 16)
      const key = `dippr-notice:${JSON.stringify([...scope, person])}`
      return {
        key,
        message: "This workspace has moved to Dippr",
        action: { label: "View Dippr workspaces", url },
        once: true,
        seen: kv.get(key) !== undefined,
      }
    }
    const key = `dippr-notice:${JSON.stringify(scope)}`
    const dismissed = kv.get(key)
    // A dismissal dated in the future (the clock was set back) does not count: it would hide the notice until then.
    const age = typeof dismissed === "number" ? deps.now() - dismissed : NaN
    if (age >= 0 && age < DISMISS_MS) return undefined
    const user = await deps.user(credentials)
    // A user without a readable role gets nothing, rather than a guess.
    if (!record(user) || typeof user.role_title !== "string") return undefined
    if (user.role_title === "Owner") {
      return { key, message: "Your Altimate workspace can move to Dippr.", action: { label: "Migrate", url } }
    }
    return {
      key,
      message: "Your Altimate workspace can move to Dippr. Ask your Owner to move it.",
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
