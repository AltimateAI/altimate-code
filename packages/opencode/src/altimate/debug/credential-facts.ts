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
import type { CredentialFacts, ProviderCredential } from "./report"

export interface CredentialInputs {
  /** Parsed auth.json: provider id → stored entry. */
  auth: Record<string, { type?: unknown; expires?: unknown }>
  authChangedAt?: string
  /** Provider id → the environment variables the catalogue lists for it. */
  catalogEnv: Record<string, string[]>
  env: NodeJS.ProcessEnv
  /** From the config facts. */
  configProviders: Array<{ id: string; apiKey: boolean }>
  /** Providers the configured models name (`model`, `small_model`, the last pick), listed even with no credential. */
  wanted: string[]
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
    const type = typeof a?.type === "string" ? a.type : "unknown"
    const e = entry(id)
    e.sources.push(`auth.json (${type})`)
    if (type === "oauth" && typeof a.expires === "number" && a.expires > 0)
      e.expiresAt = new Date(a.expires).toISOString()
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
  }
}

/** Provider id → env var names, from the cached model catalogue (no network). */
function catalogEnv(): Record<string, string[]> {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(Global.Path.cache, "models.json"), "utf-8")) as Record<
      string,
      { env?: unknown }
    >
    const out: Record<string, string[]> = {}
    for (const [id, p] of Object.entries(raw)) {
      if (Array.isArray(p?.env)) out[id] = p.env.filter((n): n is string => typeof n === "string")
    }
    return out
  } catch {
    return {}
  }
}

export function readCredentialFacts(
  configProviders: CredentialInputs["configProviders"],
  wanted: string[],
): CredentialFacts {
  const file = path.join(Global.Path.data, "auth.json")
  let auth: CredentialInputs["auth"] = {}
  let authChangedAt: string | undefined
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8"))
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) auth = parsed
    authChangedAt = fs.statSync(file).mtime.toISOString()
  } catch {
    // no stored sign-ins
  }
  return credentialFacts({ auth, authChangedAt, catalogEnv: catalogEnv(), env: process.env, configProviders, wanted })
}
// altimate_change end
