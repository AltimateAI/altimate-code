// altimate_change start — debug report: provider credentials as presence, never values
/**
 * For each provider that has, or is asked to have, a credential: where one was found. The stored
 * sign-ins (`auth.json`) give their type and, for OAuth, when they expire; environment variables
 * are named from the model catalogue's list for the provider; the config says only whether it sets
 * an API key. No value is read into the result.
 */
import fs from "fs"
import path from "path"
import { Global } from "@opencode-ai/core/global"
import { Flag } from "@/flag/flag"
import { Hash } from "@/util/hash"
import { Schema } from "effect"
import { Auth } from "@/auth"
import { ModelsCatalog } from "@/provider/models-catalog"
import type { CredentialFacts, ProviderCredential } from "./report"

export interface CredentialInputs {
  /** Parsed auth.json: provider id → stored entry. */
  auth: Record<string, { type?: unknown; expires?: unknown }>
  authChangedAt?: string
  /** Where the stored sign-ins came from when not `auth.json`: `OPENCODE_AUTH_CONTENT`, which replaces it. */
  authSource?: string
  /** The class of the error that stopped `auth.json` being read, when it exists but could not be used. */
  authError?: string
  /** Provider id → the environment variables the catalogue lists for it. */
  catalogEnv: Record<string, string[]>
  env: NodeJS.ProcessEnv
  /** From the config facts. */
  configProviders: Array<{ id: string; apiKey: boolean }>
  /** Providers the configured models name (`model`, `small_model`, the last pick), listed even with no credential. */
  wanted: string[]
}

const AUTH_TYPES = new Set(["oauth", "api", "wellknown"])
const decodeAuth = Schema.decodeUnknownOption(Auth.Info)

/** The `auth.json` entries `Auth.all()` keeps: it drops one the auth schema rejects (an `api` sign-in with no key).
 * `OPENCODE_AUTH_CONTENT` is used as parsed, without this filter, so it is not applied to that. */
function usable(auth: CredentialInputs["auth"]): CredentialInputs["auth"] {
  return Object.fromEntries(Object.entries(auth).filter(([, a]) => decodeAuth(a)._tag === "Some"))
}

/** Pure: the credential table from already-read inputs. */
export function credentialFacts(i: CredentialInputs): CredentialFacts {
  const out = new Map<string, ProviderCredential>()
  const entry = (id: string) => {
    const e = out.get(id) ?? { provider: id, sources: [] }
    out.set(id, e)
    return e
  }
  for (const [id, a] of Object.entries(i.auth)) {
    // Only the types the auth store defines; any other text in the field is not copied.
    const type = typeof a?.type === "string" && AUTH_TYPES.has(a.type) ? a.type : "unknown"
    const e = entry(id)
    e.sources.push(`${i.authSource ?? "auth.json"} (${type})`)
    const expires = type === "oauth" && typeof a.expires === "number" && a.expires > 0 ? new Date(a.expires) : undefined
    if (expires && Number.isFinite(expires.getTime())) e.expiresAt = expires.toISOString()
  }
  for (const [id, names] of Object.entries(i.catalogEnv)) {
    for (const n of names) if (i.env[n]) entry(id).sources.push(`env ${n}`)
  }
  for (const p of i.configProviders) {
    const e = entry(p.id)
    if (p.apiKey) e.sources.push("config (apiKey)")
  }
  for (const id of i.wanted) entry(id)
  return {
    providers: [...out.values()].sort((a, b) => a.provider.localeCompare(b.provider)),
    authFileChangedAt: i.authChangedAt,
    ...(i.authSource ? { authSource: i.authSource } : {}),
    ...(i.authError ? { authFileError: i.authError } : {}),
  }
}

/** The catalogue file `ModelsDev` reads: `OPENCODE_MODELS_PATH`, else the cache file for the catalogue URL. */
function catalogPath(): string {
  if (Flag.OPENCODE_MODELS_PATH) return Flag.OPENCODE_MODELS_PATH
  const source = Flag.OPENCODE_MODELS_URL || "https://models.dev"
  return path.join(
    Global.Path.cache,
    source === "https://models.dev" ? "models.json" : `models-${Hash.fast(source)}.json`,
  )
}

/** Provider id → env var names, from the catalogue `ModelsDev` uses (no network): the cached file when it is a
 * catalogue, else the snapshot bundled with the release. */
async function catalogEnv(): Promise<Record<string, string[]>> {
  let raw: unknown
  try {
    raw = JSON.parse(fs.readFileSync(catalogPath(), "utf-8"))
  } catch {
    raw = undefined
  }
  if (!ModelsCatalog.isCatalog(raw)) {
    // @ts-ignore generated at build time; missing in dev
    raw = await import("@/provider/models-snapshot.js").then((m) => m.snapshot as unknown).catch(() => undefined)
  }
  if (!ModelsCatalog.isCatalog(raw)) return {}
  const out: Record<string, string[]> = {}
  for (const [id, p] of Object.entries(raw)) {
    if (!ModelsCatalog.isCatalogEntry(p)) continue
    const env = Reflect.get(p, "env")
    if (Array.isArray(env)) out[id] = env.filter((n): n is string => typeof n === "string")
  }
  return out
}

export async function readCredentialFacts(
  configProviders: CredentialInputs["configProviders"],
  wanted: string[],
): Promise<CredentialFacts> {
  const asObject = (v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v) ? (v as CredentialInputs["auth"]) : undefined
  // `Auth.all()` uses OPENCODE_AUTH_CONTENT instead of the file when it is set and parses.
  const override = process.env["OPENCODE_AUTH_CONTENT"]
  if (override) {
    try {
      const auth = asObject(JSON.parse(override))
      if (auth)
        return credentialFacts({
          auth,
          authSource: "OPENCODE_AUTH_CONTENT",
          catalogEnv: await catalogEnv(),
          env: process.env,
          configProviders,
          wanted,
        })
    } catch {
      // falls back to the file, as `Auth.all()` does
    }
  }
  const file = path.join(Global.Path.data, "auth.json")
  let auth: CredentialInputs["auth"] = {}
  let authChangedAt: string | undefined
  let authError: string | undefined
  try {
    const parsed = asObject(JSON.parse(fs.readFileSync(file, "utf-8")))
    if (parsed) auth = usable(parsed)
    else authError = "not an object"
    try {
      authChangedAt = fs.statSync(file).mtime.toISOString()
    } catch {
      // the time is extra; the entries were read
    }
  } catch (err) {
    const e = err as { code?: unknown; name?: unknown }
    if (e?.code !== "ENOENT")
      authError = typeof e?.code === "string" ? e.code : typeof e?.name === "string" ? e.name : "Error"
  }
  return credentialFacts({
    auth,
    authChangedAt,
    authError,
    catalogEnv: await catalogEnv(),
    env: process.env,
    configProviders,
    wanted,
  })
}
// altimate_change end
