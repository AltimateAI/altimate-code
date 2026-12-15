import z from "zod"
import path from "path"
import { rm, stat } from "node:fs/promises"
import { Global } from "../../global"
import { Filesystem } from "../../util/filesystem"
import { currentCredentials } from "./credentials-context"
import { SIGN_IN_COMMAND } from "./sign-in"
import {
  findGlobalConfigPaths,
  findProjectConfigPaths,
  listMcpInConfig,
  readMcpEntryFromDisk,
  removeMcpFromConfig,
} from "../../mcp/config"
import { Flag } from "../../flag/flag"
import { InstallationVersion } from "@opencode-ai/core/installation/version"

const DEFAULT_MCP_URL = "https://mcpserver.getaltimate.com/sse"
// altimate_change start — default Altimate API URL when user omits it from the TUI credential entry
const DEFAULT_ALTIMATE_URL = "https://api.myaltimate.com"
// altimate_change end

// A blank field is not a sign-in. Accepted, a blank key loaded the gateway provider as connected,
// so a message went to the gateway with no Authorization header and got 403 "Not authenticated".
const CredentialField = z.string().refine((value) => value.trim() !== "", "must not be blank")

const AltimateCredentials = z.object({
  altimateUrl: CredentialField,
  altimateInstanceName: CredentialField,
  altimateApiKey: CredentialField,
  mcpServerUrl: z.string().optional(),
})
type AltimateCredentials = z.infer<typeof AltimateCredentials>

const DatamateSummary = z.object({
  id: z.coerce.string(),
  name: z.string(),
  description: z.string().nullable().optional(),
  integrations: z
    .array(
      z.object({
        id: z.coerce.string(),
        tools: z.array(z.object({ key: z.string() })).optional(),
      }),
    )
    .nullable()
    .optional(),
  memory_enabled: z.boolean().optional(),
  privacy: z.string().optional(),
  knowledge_engine_enabled: z.boolean().optional(),
  /** Knowledge hub document ids the workspace is limited to; empty means every document. */
  knowledge_bases: z.array(z.coerce.number()).nullable().optional(),
})

/** One knowledge hub document, without its content (the list endpoint returns the full text). */
const KnowledgeDocument = z
  .object({ id: z.coerce.number(), name: z.string(), is_deleted: z.boolean().nullable().optional() })
  .passthrough()

const IntegrationSummary = z.object({
  id: z.coerce.string(),
  name: z.string().optional(),
  // altimate_change start — catalog `type` (tool | mcp | code | api | extension);
  // extension-type integrations have no meaning on the CLI surface.
  type: z.string().optional(),
  // altimate_change end
  description: z.string().nullable().optional(),
  tools: z
    .array(
      z.object({
        key: z.string(),
        name: z.string().optional(),
        enable_all: z.array(z.string()).optional(),
      }),
    )
    .optional(),
})

export namespace AltimateApi {
  export function credentialsPath(): string {
    return path.join(Global.Path.home, ".altimate", "altimate.json")
  }

  /** Names this client on every backend call so the server can attribute create and link
   * calls to altimate-code rather than to the web app or the extension. */
  export function clientHeaders(): Record<string, string> {
    return { "x-altimate-client": `altimate-code/${InstallationVersion}` }
  }

  /** Whether credentials exist, in assessment mode too: signing out must still find and remove them. */
  async function credentialsPresent(): Promise<boolean> {
    if (currentCredentials()) return true
    return Filesystem.exists(credentialsPath())
  }

  export async function isConfigured(): Promise<boolean> {
    // In assessment mode every caller that checks this treats the user as signed out.
    if (Flag.assessmentMode()) return false
    return credentialsPresent()
  }

  /** A `${env:NAME}` in the credentials file names a variable that isn't set. */
  export class MissingEnvVar extends Error {}

  /** Replaces each `${env:NAME}` in the strings of a parsed JSON value; throws MissingEnvVar for an unset one. */
  export function resolveEnvVars(obj: unknown): unknown {
    if (typeof obj === "string") {
      return obj.replace(/\$\{env:([^}]+)\}/g, (_, envVar) => {
        const value = process.env[envVar]
        if (value === undefined) throw new MissingEnvVar(`Environment variable ${envVar} not found`)
        return value
      })
    }
    if (Array.isArray(obj)) return obj.map(resolveEnvVars)
    if (obj && typeof obj === "object")
      return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, resolveEnvVars(v)]))
    return obj
  }

  /** The credentials file is there but a required field is blank: signed out, not unreadable. */
  export class IncompleteCredentials extends Error {
    constructor(readonly fields: string[]) {
      super(
        `Altimate sign-in is incomplete (${fields.join(", ")} must not be blank); sign in again with \`${SIGN_IN_COMMAND}\``,
      )
      this.name = "IncompleteCredentials"
    }
  }

  const REQUIRED_FIELDS = ["altimateUrl", "altimateInstanceName", "altimateApiKey"] as const

  function blankRequiredFields(raw: unknown): string[] {
    if (!raw || typeof raw !== "object") return []
    const record = raw as Record<string, unknown>
    return REQUIRED_FIELDS.filter((field) => typeof record[field] === "string" && record[field].trim() === "")
  }

  export async function getCredentials(): Promise<AltimateCredentials> {
    const scoped = currentCredentials()
    if (scoped) return scoped
    const p = credentialsPath()
    if (!(await Filesystem.exists(p))) {
      throw new Error(`Altimate credentials not found at ${p}`)
    }
    const raw = resolveEnvVars(JSON.parse(await Filesystem.readText(p)))
    const parsed = AltimateCredentials.safeParse(raw)
    if (!parsed.success) {
      const blank = blankRequiredFields(raw)
      // Only blank required fields: a sign-in that was never finished, not a file that can't be read.
      if (blank.length > 0 && parsed.error.issues.every((issue) => blank.includes(String(issue.path[0]))))
        throw new IncompleteCredentials(blank)
      throw parsed.error
    }
    const creds = parsed.data
    return {
      ...creds,
      altimateUrl: creds.altimateUrl.replace(/\/+$/, ""),
    }
  }

  /**
   * Parse a user-entered Altimate credential string into its component fields.
   *
   * Accepts two `::`-delimited forms:
   *   - 2 parts: `instance-name::api-key` — URL defaults to {@link DEFAULT_ALTIMATE_URL}.
   *   - 3+ parts: `api-url::instance-name::api-key` — first segment is the API base URL
   *     and must be http(s)://. Extra `::` segments are joined back into the API key.
   *
   * Returns `null` if the input is malformed (fewer than 2 parts, empty fields,
   * or a non-http(s) URL in the 3-part form).
   */
  export function parseAltimateKey(value: string): {
    altimateUrl: string
    altimateInstanceName: string
    altimateApiKey: string
  } | null {
    const parts = value.trim().split("::")
    // altimate_change start — 2 parts means no URL was given (use default); 3+ parts means URL was given
    if (parts.length < 2) return null
    let url: string
    let instance: string
    let key: string
    if (parts.length === 2) {
      url = DEFAULT_ALTIMATE_URL
      instance = parts[0].trim()
      key = parts[1].trim()
    } else {
      url = parts[0].trim()
      instance = parts[1].trim()
      key = parts.slice(2).join("::").trim()
    }
    if (!url || !instance || !key) return null
    if (!url.startsWith("http://") && !url.startsWith("https://")) return null
    // altimate_change end
    return { altimateUrl: url, altimateInstanceName: instance, altimateApiKey: key }
  }

  export async function saveCredentials(creds: {
    altimateUrl: string
    altimateInstanceName: string
    altimateApiKey: string
    mcpServerUrl?: string
  }): Promise<void> {
    await Filesystem.writeJson(
      credentialsPath(),
      { ...creds, altimateUrl: creds.altimateUrl.replace(/\/+$/, "") },
      0o600,
    )
  }

  /** Delete ~/.altimate/altimate.json, including any non-credential fields such as `mcpServerUrl`. No-op if absent. */
  export async function clearCredentials(): Promise<void> {
    await rm(credentialsPath(), { force: true })
  }

  /** Directories whose project config a session in `directory` loads, mirroring `ConfigPaths`: `directory`
   *  up to the git root (every ancestor outside git, where the worktree is "/"), plus `~/.altimate-code`. */
  async function projectConfigDirs(directory: string): Promise<string[]> {
    const dirs = [Global.Path.home]
    for (let dir = directory; ; dir = path.dirname(dir)) {
      dirs.push(dir)
      if (path.dirname(dir) === dir || (await Filesystem.exists(path.join(dir, ".git")))) return [...new Set(dirs)]
    }
  }

  /** The key to match MCP entries by on sign-out, read as written. Unlike `getCredentials()` it accepts
   *  a file whose fields are blank or missing: such a file holds no key to protect, so sign-out can
   *  clear it. Undefined when there is no key; throws when one may exist but can't be read. Only the
   *  key is substituted, so an unset `${env:…}` in another field cannot keep a keyless file. */
  async function savedKeyForSignOut(): Promise<string | undefined> {
    const scoped = currentCredentials()
    if (scoped) return scoped.altimateApiKey
    const raw: unknown = JSON.parse(await Filesystem.readText(credentialsPath()))
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      throw new Error("the file does not hold the credentials object.")
    const written = (raw as { altimateApiKey?: unknown }).altimateApiKey
    if (written === undefined) return undefined
    if (typeof written !== "string") throw new Error("altimateApiKey is not a string.")
    const key = resolveEnvVars(written) as string
    return key.trim() === "" ? undefined : key
  }

  /** Sign out of the gateway: remove MCP entries that carry the saved key, then delete the credential file.
   *  Standalone `datamate add` writes the key into MCP headers (`buildMcpConfig`); matching the exact key
   *  leaves user-authored entries alone. Searches the global config and every project config a session in
   *  `projectDir` loads. Fails without deleting the file when the key can't be read: the file holds the
   *  only copy, and without it leftover MCP entries can never be matched. A file with no key, or a blank
   *  one, is simply cleared. */
  export async function signOut(projectDir: string): Promise<Array<{ name: string; path: string }>> {
    if (!(await credentialsPresent())) {
      await withdrawClaudeSkills(projectDir)
      await forgetTelemetryIdentity()
      return []
    }
    let key: string | undefined
    try {
      key = await savedKeyForSignOut()
    } catch (err) {
      throw new Error(
        `could not read the saved key from ${credentialsPath()} (${err instanceof Error ? err.message : err}); ` +
          "fix the file and sign out again so MCP servers that carry the key are removed too",
      )
    }
    const configPaths = [
      ...(await Promise.all((await projectConfigDirs(projectDir)).map(findProjectConfigPaths))).flat(),
      ...(await findGlobalConfigPaths(Global.Path.config)),
    ]
    const removed: Array<{ name: string; path: string }> = []
    for (const configPath of key ? configPaths : []) {
      for (const name of await listMcpInConfig(configPath)) {
        const entry = await readMcpEntryFromDisk(name, configPath)
        if (entry?.type !== "remote" || entry.headers?.Authorization !== `Bearer ${key}`) continue
        if (await removeMcpFromConfig(name, configPath)) removed.push({ name, path: configPath })
      }
    }
    await clearCredentials()
    await withdrawClaudeSkills(projectDir)
    await forgetTelemetryIdentity()
    return removed
  }

  /** This project's Claude Code copies of the workspace skills belong to the account signing out.
   * Imported here: the mirror itself imports this module. */
  async function withdrawClaudeSkills(projectDir: string): Promise<void> {
    await import("../workspace/claude-skill-mirror")
      .then((mirror) => mirror.mirrorClaudeSkills(projectDir, { withdraw: true }))
      .catch(() => {})
  }

  /** The cached telemetry identity names the account signing out. Imported here: identity imports this module. */
  async function forgetTelemetryIdentity(): Promise<void> {
    await import("../telemetry/identity").then((identity) => identity.clear()).catch(() => {})
  }

  const VALID_TENANT_REGEX = /^[a-z_][a-z0-9_-]*$/

  /** True if `name` is a well-formed instance/tenant name. */
  export function isValidInstanceName(name: string): boolean {
    return VALID_TENANT_REGEX.test(name)
  }

  /** Validates credentials against the Altimate API.
   *  Mirrors AltimateSettingsHelper.validateSettings from altimate-mcp-engine. */
  export async function validateCredentials(creds: {
    altimateUrl: string
    altimateInstanceName: string
    altimateApiKey: string
  }): Promise<{ ok: true } | { ok: false; error: string }> {
    if (!VALID_TENANT_REGEX.test(creds.altimateInstanceName)) {
      return {
        ok: false,
        error:
          "Invalid instance name (must be lowercase letters, numbers, underscores, hyphens, starting with letter or underscore)",
      }
    }
    try {
      const url = `${creds.altimateUrl.replace(/\/+$/, "")}/dbt/v3/validate-credentials`
      // altimate_change start — upstream_fix: add timeout to prevent indefinite hang on network issues
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), 15_000)
      // altimate_change end
      const res = await fetch(url, {
        method: "GET",
        headers: {
          "x-tenant": creds.altimateInstanceName,
          Authorization: `Bearer ${creds.altimateApiKey}`,
          "Content-Type": "application/json",
          ...clientHeaders(),
        },
        // altimate_change start — upstream_fix: attach abort signal
        signal: controller.signal,
        // altimate_change end
      }).finally(() => clearTimeout(timeout))
      if (res.status === 401) {
        const body = await res.text()
        return { ok: false, error: `Invalid API key - ${body}` }
      }
      if (res.status === 403) {
        const body = await res.text()
        return { ok: false, error: `Invalid instance name - ${body}` }
      }
      if (!res.ok) {
        return { ok: false, error: `Connection failed (${res.status} ${res.statusText})` }
      }
      return { ok: true }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      return { ok: false, error: `Could not reach Altimate API: ${detail}` }
    }
  }

  /**
   * Exchange a short-lived social `login_token` for the user's gateway
   * `auth_token` via POST {altimateUrl}/auth/social/exchange. The token is
   * one-time and short-lived, which keeps the raw api_key out of the loopback
   * callback URL. Throws on a non-ok response or a missing `auth_token`.
   */
  export async function exchangeSocialToken(altimateUrl: string, instance: string, token: string): Promise<string> {
    const url = `${altimateUrl.replace(/\/+$/, "")}/auth/social/exchange`
    // upstream_fix parity: bound the request so a network stall can't hang the callback.
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 15_000)
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "x-tenant": instance,
        "Content-Type": "application/json",
        ...clientHeaders(),
      },
      body: JSON.stringify({ token }),
      signal: controller.signal,
    }).finally(() => clearTimeout(timeout))
    if (!res.ok) {
      const body = await res.text().catch(() => "")
      throw new Error(`Social token exchange failed (${res.status} ${res.statusText}) ${body}`)
    }
    const data = (await res.json()) as { auth_token?: string }
    if (!data.auth_token) throw new Error("Social token exchange did not return an auth_token")
    return data.auth_token
  }

  /** Test seams. */
  export const requestInternals = {
    /** How long an API request may take, body included, before it is aborted. */
    timeoutMs: 15_000,
  }

  /**
   * Why a request couldn't be sent, never quoting the error's text. Bun refuses a header value with a
   * control character as a TypeError that quotes the value after trimming it, so no redaction of the
   * stored key can be relied on: only the error's name and code are shown.
   */
  function sendFailure(e: unknown): string {
    const word = (v: unknown) => (typeof v === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(v) ? v : undefined)
    const name = (e instanceof Error && word(e.name)) || "Error"
    const code = word((e as { code?: unknown } | null)?.code)
    // A network failure carries its code, whatever its class.
    if (code) return `${name} (${code}).`
    // The URL and the body are checked before sending, so an uncoded TypeError is the header check.
    if (e instanceof TypeError)
      return "the request was refused before it was sent (TypeError): the stored API key or tenant name may not be a valid header value."
    return `${name}.`
  }

  async function request(
    creds: AltimateCredentials,
    method: string,
    endpoint: string,
    body?: unknown,
    signal?: AbortSignal,
  ) {
    const url = `${creds.altimateUrl}${endpoint}`
    // Checked here so that only the header check can make fetch throw a TypeError before sending. Only
    // http(s) is sent: "localhost:3000" parses as a URL with the scheme "localhost:".
    if (!URL.canParse(url) || !["http:", "https:"].includes(new URL(url).protocol))
      throw new Error(`API ${method} ${endpoint} could not be sent: the stored API URL is not an http(s) URL.`)
    // Any body but undefined is sent: null, false, 0 and "" are JSON values too. A body that can't be
    // serialised fails here with its own error, which quotes no credential.
    const payload = body !== undefined ? JSON.stringify(body) : undefined
    // Bun's fetch throws at once, not as a rejection, when it refuses a header: both are caught.
    const send = async (start: () => Promise<Response>) => {
      try {
        return await start()
      } catch (e) {
        // A timeout or the caller's abort rejects with its own reason, which holds no header. An abort
        // that raced a refused header leaves the header error, so match the reason, not the flag.
        // A signal that isn't aborted has no reason yet: a rejection with none is a send failure.
        if ((controller.signal.aborted && e === controller.signal.reason) || (signal?.aborted && e === signal.reason))
          throw e
        // Others can quote a header: Bun's check of a header value with CR/LF quotes `Bearer <key>`.
        throw new Error(`API ${method} ${endpoint} could not be sent: ${sendFailure(e)}`)
      }
    }
    // altimate_change start — upstream_fix: bound every API request. Without a
    // signal a stalled server holds the caller indefinitely. The abort stays
    // armed until the BODY is read: `fetch` resolves on headers.
    const controller = new AbortController()
    const seconds = requestInternals.timeoutMs / 1000
    const timeout = setTimeout(
      () =>
        controller.abort(new DOMException(`API ${method} ${endpoint} timed out after ${seconds} s`, "TimeoutError")),
      requestInternals.timeoutMs,
    )
    try {
      const res = await send(() =>
        fetch(url, {
          signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
          method,
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${creds.altimateApiKey}`,
            "x-tenant": creds.altimateInstanceName,
            ...clientHeaders(),
          },
          ...(payload !== undefined ? { body: payload } : {}),
        }),
      )
      if (!res.ok) {
        throw new Error(`API ${method} ${endpoint} failed with status ${res.status}`)
      }
      return await res.json()
    } finally {
      clearTimeout(timeout)
    }
    // altimate_change end
  }

  /** What is wrong with the stored credentials, naming fields but never quoting the file's text. */
  function credentialsProblem(e: unknown): string {
    // The parser's message quotes the text it stopped at, which can be the key.
    if (e instanceof SyntaxError) return "the file is not valid JSON."
    if (e instanceof z.ZodError) {
      const fields = [...new Set(e.issues.map((issue) => issue.path.join(".")))]
      if (fields.length === 0 || fields.includes("")) return "the file does not hold the credentials object."
      return `${fields.join(", ")} ${fields.length === 1 ? "is" : "are"} missing or not valid.`
    }
    // The variable's name is the file's text, which can be a key written in its place.
    if (e instanceof MissingEnvVar) return "an ${env:…} variable it refers to is not set."
    // A file system error names a path, not a value.
    return e instanceof Error ? e.message : String(e)
  }

  /**
   * Calls an Altimate API endpoint with the stored credentials (Bearer key and x-tenant headers) and
   * returns the parsed JSON body. Endpoint functions in other files go through this. Fails with a
   * message naming the credentials file when none are stored or they can't be read. `signal` (a tool
   * call's `ctx.abort`) cancels the request as well as the 15 s timeout. No error it raises quotes the
   * stored key or the credentials file's text.
   */
  export async function apiRequest(
    method: string,
    endpoint: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<any> {
    signal?.throwIfAborted()
    let creds: AltimateCredentials
    try {
      creds = await getCredentials()
    } catch (e) {
      const p = credentialsPath()
      // Only a file that isn't there is "not stored": a directory without search permission hides it too.
      const unseen = await stat(p).then(
        () => undefined,
        (err: NodeJS.ErrnoException) => err,
      )
      if (unseen && unseen.code !== "ENOENT" && unseen.code !== "ENOTDIR")
        throw new Error(`The Altimate credentials in ${p} can't be read (${unseen.code ?? unseen.name}).`)
      if (unseen)
        throw new Error(
          `No Altimate credentials are stored: sign in to Altimate in altimate-code first (they are saved to ${p}).`,
        )
      throw new Error(`The Altimate credentials in ${p} can't be used: ${credentialsProblem(e)}`)
    }
    return request(creds, method, endpoint, body, signal)
  }

  export async function listDatamates(creds?: AltimateCredentials) {
    creds ??= await getCredentials()
    const data = await request(creds, "GET", "/datamates/")
    const list = Array.isArray(data) ? data : (data.datamates ?? data.data ?? [])
    return list.map((d: unknown) => DatamateSummary.parse(d)) as z.infer<typeof DatamateSummary>[]
  }

  /** `creds` pins the account for callers that cache the answer per account. */
  export async function getDatamate(id: string, creds?: AltimateCredentials) {
    creds ??= await getCredentials()
    try {
      const data = await request(creds, "GET", `/datamates/${id}/summary`)
      const raw = data.datamate ?? data
      return DatamateSummary.parse(raw)
    } catch (e) {
      // Fallback to list if single-item endpoint is unavailable (404)
      if (e instanceof Error && e.message.includes("status 404")) {
        const all = await listDatamates(creds)
        const found = all.find((d) => d.id === id)
        if (!found) {
          throw new Error(`Datamate with ID ${id} not found`)
        }
        return found
      }
      throw e
    }
  }

  /**
   * The knowledge documents a workspace selected that still exist, as id and name, in one call. The route checks
   * access to the WORKSPACE, not ownership of each document, so a teammate gets the owner's private selections too;
   * `GET /knowledge_bases/{id}` 404s every document the caller does not own. Only meaningful for a workspace with
   * a selection: with none, the route answers with the caller's own documents instead. A response that is not a
   * list of documents is an error, never "no documents".
   */
  export async function listWorkspaceKnowledgeDocuments(
    datamateId: string,
    creds?: AltimateCredentials,
  ): Promise<Array<{ id: number; name: string }>> {
    creds ??= await getCredentials()
    const data = await request(creds, "GET", `/datamates/${datamateId}/knowledge_bases`)
    const parsed = z.object({ knowledge_bases: z.array(KnowledgeDocument) }).safeParse(data)
    if (!parsed.success) throw new Error(`Unrecognised knowledge documents response for workspace ${datamateId}`)
    return parsed.data.knowledge_bases.filter((d) => d.is_deleted !== true).map((d) => ({ id: d.id, name: d.name }))
  }

  export async function createDatamate(
    payload: {
      name: string
      description?: string
      integrations?: Array<{ id: string; tools: Array<{ key: string }> }>
      memory_enabled?: boolean
      privacy?: string
    },
    creds?: AltimateCredentials,
  ) {
    creds ??= await getCredentials()
    const data = await request(creds, "POST", "/datamates/", payload)
    // Backend returns { id: number } for create
    const id = String(data.id ?? data.datamate?.id)
    return { id, name: payload.name }
  }

  export async function updateDatamate(
    id: string,
    payload: {
      name?: string
      description?: string
      integrations?: Array<{ id: string; tools: Array<{ key: string }> }>
      memory_enabled?: boolean
      privacy?: string
    },
  ) {
    const creds = await getCredentials()
    const data = await request(creds, "PATCH", `/datamates/${id}`, payload)
    const raw = data.datamate ?? data
    return DatamateSummary.parse(raw)
  }

  export async function deleteDatamate(id: string, creds?: AltimateCredentials) {
    creds ??= await getCredentials()
    await request(creds, "DELETE", `/datamates/${id}`)
  }

  export async function listIntegrations() {
    const creds = await getCredentials()
    const data = await request(creds, "GET", "/datamate_integrations/")
    const list = Array.isArray(data) ? data : (data.integrations ?? data.data ?? [])
    return list.map((d: unknown) => IntegrationSummary.parse(d)) as z.infer<typeof IntegrationSummary>[]
  }

  /** Resolve integration IDs to full integration objects with all tools enabled (matching frontend behavior). */
  export async function resolveIntegrations(
    integrationIds: string[],
  ): Promise<Array<{ id: string; tools: Array<{ key: string }> }>> {
    const allIntegrations = await listIntegrations()
    return integrationIds.map((id) => {
      const def = allIntegrations.find((i) => i.id === id)
      const tools = def?.tools?.flatMap((t) => (t.enable_all ?? [t.key]).map((k) => ({ key: k }))) ?? []
      return { id, tools }
    })
  }

  export function buildMcpConfig(creds: AltimateCredentials, datamateId: string) {
    return {
      type: "remote" as const,
      url: creds.mcpServerUrl ?? DEFAULT_MCP_URL,
      oauth: false as const,
      headers: {
        Authorization: `Bearer ${creds.altimateApiKey}`,
        "x-datamate-id": String(datamateId),
        "x-tenant": creds.altimateInstanceName,
        "x-altimate-url": creds.altimateUrl,
      },
    }
  }
}
