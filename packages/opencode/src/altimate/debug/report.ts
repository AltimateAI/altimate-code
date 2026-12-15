// altimate_change start — debug report: pure analysis and rendering (no I/O), so every rule is testable
/**
 * Builds the `altimate debug bundle` report from facts gathered by `collect.ts`.
 * Everything here is a pure function of its input. The report is meant to be read
 * by the user before they send it, so it leads with plain-language findings and
 * keeps raw evidence below them.
 */

/** The message of the line `small-model-log.ts` writes; kept here as a literal so this file stays import-free. */
export const SMALL_MODEL_FAILED = "small model call failed"

export interface RedactContext {
  home?: string
  username?: string
  hostname?: string
}

const EMAIL = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g
/** Any `scheme://` URL, not only http: `snowflake://`, `jdbc:postgresql://` and the like carry passwords in queries. */
const URL_QUERY = /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/[^\s"'?#]+)\?[^\s"']*/gi
/** `scheme://user:secret@host`: the secret goes, the user name is handled with the rest. */
const URL_USERINFO = /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/[^\s:/@"']+):[^\s@/"']+@/gi
/**
 * A key that ENDS in a secret word (`client_secret`, `PGPASSWORD`, `aws_secret_access_key`, `accessToken`), followed
 * by `=` or `:`, then a quoted value in full or a bare value up to a separator. The key may itself be quoted (JSON).
 */
const SECRET_KV =
  /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]*(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|passphrase|authorization|credentials?))(["']?\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'[^']*'|[^\s"',;&}]+)/gi
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g
const PEM = /-----BEGIN [A-Z ]+-----[\s\S]*?-----END [A-Z ]+-----/g
/**
 * Secrets recognisable by shape alone, with no key name before them: a key pasted into `model`, a plugin spec or a
 * log line. OpenAI and Anthropic (`sk-`), GitHub, AWS access key ids, Slack, Google API keys and JWTs.
 */
const TOKEN_SHAPES = [
  /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{16,}/g,
  /(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,
  /(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9-])xox[abprs]-[A-Za-z0-9-]{10,}/g,
  /(?<![A-Za-z0-9_-])AIza[A-Za-z0-9_-]{35}/g,
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
]
/**
 * A run of 32+ letters and digits that mixes upper case, lower case and digits, the shape of most other API keys,
 * also after a prefix (`api_…`) or before a suffix (`…-prod`). Hex hashes and UUIDs (one case) and the app's own
 * ids (26 characters after the prefix) do not match.
 */
const KEY_LIKE = /(?<![A-Za-z0-9])(?=[A-Za-z0-9]*[a-z])(?=[A-Za-z0-9]*[A-Z])(?=[A-Za-z0-9]*[0-9])[A-Za-z0-9]{32,}(?![A-Za-z0-9])/g

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** Removes secrets, emails, URL queries, and the user's home folder and name from any text. */
export function redact(text: string, ctx: RedactContext = {}): string {
  let out = text.replace(PEM, "<private key>")
  out = out.replace(BEARER, "$1 <redacted>")
  for (const shape of TOKEN_SHAPES) out = out.replace(shape, "<redacted>")
  out = out.replace(KEY_LIKE, "<redacted>")
  out = out.replace(URL_USERINFO, "$1:<redacted>@")
  out = out.replace(SECRET_KV, "$1$2<redacted>")
  out = out.replace(URL_QUERY, "$1?<query removed>")
  out = out.replace(EMAIL, "<email>")
  if (ctx.home && ctx.home.length > 3) {
    for (const form of new Set([ctx.home, ctx.home.replace(/\\/g, "\\\\"), ctx.home.replace(/\\/g, "/")])) {
      out = out.replace(new RegExp(escapeRegExp(form), "gi"), "~")
    }
  }
  if (ctx.hostname && ctx.hostname.length > 2) {
    // Often the owner's real name ("Janes-MacBook-Pro.local"). The short form too: terminals and `STY` drop the domain.
    const short = ctx.hostname.split(".")[0]
    for (const form of new Set([ctx.hostname, ...(short.length > 3 ? [short] : [])])) {
      out = out.replace(new RegExp(`(?<![A-Za-z0-9-])${escapeRegExp(form)}(?![A-Za-z0-9-])`, "gi"), "<host>")
    }
  }
  if (ctx.username && ctx.username.length > 2) {
    // Where a user name appears as a name, not as an ordinary word: after a path separator, a dash (folder names
    // derived from paths, "-Users-<name>-project"), "=", ":" or "@", or as "~name". A user called "code" or "dev"
    // must not turn the report's own prose into "<user>".
    out = out.replace(new RegExp(`(?<=[/\\\\=:@~-])${escapeRegExp(ctx.username)}(?![A-Za-z0-9])`, "gi"), "<user>")
  }
  return out
}

// ---------------------------------------------------------------------------
// Log analysis
// ---------------------------------------------------------------------------

export interface LogLine {
  timestamp: string
  level: string
  run: string
  message: string
  fields: Record<string, string>
  raw: string
}

const LINE = /^timestamp=(\S+) level=(\S+)(?: run=(\S+))? (.*)$/

/** `key=value` and `key="quoted value"` pairs from the rest of a log line. */
function parseFields(rest: string): Record<string, string> {
  const fields: Record<string, string> = {}
  const re = /([A-Za-z_][\w.-]*)=("((?:[^"\\]|\\.)*)"|\S+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(rest))) fields[m[1]] = m[3] !== undefined ? unquote(m[3]) : m[2]
  return fields
}

/** A quoted value as the logger wrote it (JSON string escapes), back to its text. */
function unquote(inner: string): string {
  try {
    return JSON.parse(`"${inner}"`) as string
  } catch {
    return inner
  }
}

export function parseLog(text: string): LogLine[] {
  const out: LogLine[] = []
  for (const raw of text.split(/\r?\n/)) {
    const m = LINE.exec(raw)
    if (!m) continue
    const fields = parseFields(m[4])
    out.push({ timestamp: m[1], level: m[2], run: m[3] ?? "", message: fields.message ?? "", fields, raw })
  }
  return out
}

/** Collapses variable parts (numbers, ids, quoted paths) so repeats of one problem count as one. */
export function messageTemplate(line: LogLine): string {
  const base = line.message || line.raw.slice(0, 120)
  const extra = ["key", "service", "category", "phase"].map((k) => (line.fields[k] ? `${k}=${line.fields[k]}` : "")).filter(Boolean)
  return [base, ...extra].join(" ").replace(/\b[0-9a-f]{8,}\b/gi, "#").replace(/\d+/g, "#").slice(0, 160)
}

export interface LogFindings {
  lines: number
  firstAt?: string
  lastAt?: string
  starts: number
  /** Starts per day, newest last. */
  startsByDay: Array<{ day: string; starts: number }>
  problems: Array<{ level: string; template: string; count: number; lastAt: string }>
  mcpFailures: Array<{ server: string; count: number; lastError: string }>
  connectFailures: Array<{ category: string; count: number; lastAt: string }>
  signIns: { waiting: number; completed: number; failed: number }
  stalls: Array<{ at: string; thread: string; blockedMs: number }>
  snapshotFailures: number
  /**
   * Runs whose last debug trace shows a tool still running. `pid` comes from the run's start line; `alive` is filled
   * in by the collector: true means that process is still running (another open window), so the tool may simply
   * still be working; false means it ended mid-tool; undefined means it could not be checked.
   */
  endedMidTool: Array<{ run: string; at: string; tools: string; pid?: number; alive?: boolean }>
  debugTracing: boolean
  /** Project loads in log lines with no run id (older logs): they cannot be tied to a process, so they are shown on
   * their own rather than counted as app starts. */
  unattributedLoads: number
  /** A start line said debug mode was on, whether or not any tool call followed. */
  debugOn: boolean
  /** Failed small-model calls (session titles, prompt enhancement), grouped by call, model and error. */
  smallModelFailures: SmallModelFailure[]
  /** The newest launch other than a `debug` command (the bundle's own run), with the id its telemetry carries. */
  lastLaunch?: { id: string; at: string; command: string }
}

export interface SmallModelFailure {
  purpose: string
  model: string
  errorType: string
  errorClass?: string
  status?: string
  count: number
  firstAt: string
  lastAt: string
}

export function analyzeLog(lines: LogLine[]): LogFindings {
  const problems = new Map<string, { level: string; template: string; count: number; lastAt: string }>()
  const mcp = new Map<string, { count: number; lastError: string }>()
  const connect = new Map<string, { count: number; lastAt: string }>()
  const startsByDay = new Map<string, number>()
  const stalls: LogFindings["stalls"] = []
  const signIns = { waiting: 0, completed: 0, failed: 0 }
  const inFlight = new Map<string, Map<string, string>>() // run -> callID -> tool
  const lastAtByRun = new Map<string, string>()
  const pidByRun = new Map<string, number>()
  let snapshotFailures = 0
  let debugTracing = false
  let debugOn = false
  let unattributedLoads = 0
  /** Each run's first timestamp, and what kind of start it shows: a start line (main or worker thread), or only
   * project loads (logs written before start lines existed). A process counts once however many projects it loads. */
  const runFirstAt = new Map<string, string>()
  const runStart = new Map<string, "main" | "worker" | "debug" | "loads-only">()
  const smallModel = new Map<string, SmallModelFailure>()
  let lastLaunch: LogFindings["lastLaunch"]

  for (const l of lines) {
    if (l.run) lastAtByRun.set(l.run, l.timestamp)
    if (l.run && !runFirstAt.has(l.run)) runFirstAt.set(l.run, l.timestamp)
    if (l.message === "altimate-code started") {
      if (l.run && Number(l.fields.pid) > 0) pidByRun.set(l.run, Number(l.fields.pid))
      if (l.fields.debug === "true") debugOn = true
      // A `debug` command (this report's own run among them) is not a use of the app.
      if (l.run) runStart.set(l.run, l.fields.thread === "worker" ? "worker" : l.fields.command === "debug" ? "debug" : "main")
      if (l.fields.launch && l.fields.thread !== "worker" && l.fields.command !== "debug") {
        lastLaunch = { id: l.fields.launch, at: l.timestamp, command: l.fields.command ?? "?" }
      }
    }
    if (l.message === SMALL_MODEL_FAILED) {
      const model = `${l.fields.providerID ?? "?"}/${l.fields.modelID ?? "?"}`
      const k = [l.fields.purpose, model, l.fields.errorType, l.fields.status, l.fields.errorClass].join("|")
      const e = smallModel.get(k) ?? {
        purpose: l.fields.purpose ?? "?",
        model,
        errorType: l.fields.errorType ?? "?",
        ...(l.fields.errorClass ? { errorClass: l.fields.errorClass } : {}),
        ...(l.fields.status ? { status: l.fields.status } : {}),
        count: 0,
        firstAt: l.timestamp,
        lastAt: l.timestamp,
      }
      e.count++
      e.lastAt = l.timestamp
      smallModel.set(k, e)
    }
    if (l.message === "creating instance") {
      // A load with no run id cannot be tied to a process (one process may load several projects).
      if (!l.run) unattributedLoads++
      else if (!runStart.has(l.run)) runStart.set(l.run, "loads-only")
    }
    if (l.level === "WARN" || l.level === "ERROR") {
      const t = messageTemplate(l)
      const k = `${l.level} ${t}`
      const p = problems.get(k) ?? { level: l.level, template: t, count: 0, lastAt: l.timestamp }
      p.count++
      p.lastAt = l.timestamp
      problems.set(k, p)
    }
    if (l.message === "server unavailable" && l.fields.key) {
      const e = mcp.get(l.fields.key) ?? { count: 0, lastError: "" }
      e.count++
      e.lastError = l.fields.error ?? l.fields.status ?? ""
      mcp.set(l.fields.key, e)
    }
    if (l.message === "connect failed") {
      const cat = l.fields.category ?? "other"
      const e = connect.get(cat) ?? { count: 0, lastAt: l.timestamp }
      e.count++
      e.lastAt = l.timestamp
      connect.set(cat, e)
    }
    if (l.message === "browser sign-in") {
      const phase = l.fields.phase as keyof typeof signIns
      if (phase in signIns) signIns[phase]++
    }
    if (l.message === "event loop stall") {
      stalls.push({ at: l.timestamp, thread: l.fields.thread ?? "?", blockedMs: Number(l.fields.blocked_ms) || 0 })
    }
    if (l.message === "failed to add snapshot files" || l.message === "cleanup failed") snapshotFailures++
    if (l.message === "tool start" && l.fields.call) {
      debugTracing = true
      const runMap = inFlight.get(l.run) ?? new Map<string, string>()
      runMap.set(l.fields.call, l.fields.tool ?? "?")
      inFlight.set(l.run, runMap)
    }
    if (l.message === "tool end" && l.fields.call) inFlight.get(l.run)?.delete(l.fields.call)
  }

  for (const [run, kind] of runStart) {
    if (kind === "worker") continue // the TUI's worker belongs to a process already counted by its main thread
    if (kind === "debug") continue
    const day = (runFirstAt.get(run) ?? "").slice(0, 10)
    if (day) startsByDay.set(day, (startsByDay.get(day) ?? 0) + 1)
  }

  const endedMidTool: LogFindings["endedMidTool"] = []
  for (const [run, calls] of inFlight) {
    if (calls.size === 0) continue
    endedMidTool.push({ run, at: lastAtByRun.get(run) ?? "", tools: [...new Set(calls.values())].join(", "), pid: pidByRun.get(run) })
  }

  return {
    lines: lines.length,
    firstAt: lines[0]?.timestamp,
    lastAt: lines[lines.length - 1]?.timestamp,
    starts: [...startsByDay.values()].reduce((a, b) => a + b, 0),
    startsByDay: [...startsByDay.entries()].sort().map(([day, n]) => ({ day, starts: n })),
    problems: [...problems.values()].sort((a, b) => b.count - a.count),
    mcpFailures: [...mcp.entries()].map(([server, v]) => ({ server, ...v })).sort((a, b) => b.count - a.count),
    connectFailures: [...connect.entries()].map(([category, v]) => ({ category, ...v })).sort((a, b) => b.count - a.count),
    signIns,
    stalls,
    snapshotFailures,
    endedMidTool,
    debugTracing,
    debugOn,
    unattributedLoads,
    smallModelFailures: [...smallModel.values()].sort((a, b) => b.count - a.count),
    lastLaunch,
  }
}

/** Marks each run that left a tool unfinished with whether its process is still running. Without a pid (a log from
 * before start lines carried one) it stays unknown, and the report says "unconfirmed". */
export function withLiveness(log: LogFindings, alive: (pid: number) => boolean): LogFindings {
  return { ...log, endedMidTool: log.endedMidTool.map((e) => (e.pid ? { ...e, alive: alive(e.pid) } : e)) }
}

// ---------------------------------------------------------------------------
// Facts and findings
// ---------------------------------------------------------------------------

export interface ConnectionFact {
  name: string
  type: string
  auth: string
  /** Field names present in the saved config (never values). */
  fields: string[]
  /** For password-style auth: whether a password is available after loading saved credentials. */
  passwordAvailable?: boolean
}

export interface NetworkCheck {
  target: string
  host: string
  ok: boolean
  detail: string
  ms?: number
}

export interface Facts {
  generatedAt: string
  version: string
  installMethod?: string
  os: string
  arch: string
  runtime: string
  terminal: Record<string, string>
  proxy: Record<string, string>
  envFlags: string[]
  debugMode: boolean
  /** `checked: false` when it was not determined (with `--no-network`, telemetry is not started). */
  telemetry: { enabled: boolean; reason?: string; checked?: boolean }
  account: { configured: boolean; instance?: string; apiHost?: string; freeTier?: "registered" | "expired" | "rejected" | "not registered" }
  connections: ConnectionFact[]
  /** undefined when no configuration file could be read. */
  mcpServers?: Array<{ name: string; type: string; enabled: boolean }>
  network: NetworkCheck[]
  logPath?: string
  log?: LogFindings
  logTail: string[]
  config?: ConfigFacts
  credentials?: CredentialFacts
  workspace?: WorkspaceFacts
  runtimeHealth?: RuntimeHealthFacts
  sessions?: SessionStats
  /** The telemetry machine id, so support can find this machine's events. */
  machineId?: string
  /** Sections whose collector failed, with the error's class, so a missing section is not read as healthy. */
  uncollected?: Array<{ section: string; error: string }>
}

/** A config source in the loader's merge order. `failed`: the loader would reject it (and Altimate Code would not
 * start); `unreadable`: it exists but could not be read. */
export interface ConfigFileFact {
  path: string
  status: "parsed" | "failed" | "unreadable"
  /** The error's class name, never its message. */
  error?: string
  /** The loader skips this file when it fails (the legacy TOML file), rather than refusing to start. */
  skippedOnError?: boolean
}

/** A setting and the source that set it last (the one that wins). */
export interface SourcedValue<T = string> {
  value: T
  source: string
}

export interface ConfigFacts {
  /** Sources that exist, in merge order (later wins). */
  files: ConfigFileFact[]
  /** Sources the loader also merges that need the network, so they are not read here. */
  notInspected: string[]
  model?: SourcedValue
  smallModel?: SourcedValue
  /** The model most recently picked in the app (`model.json`), used when `model` is not set. */
  lastPick?: string
  /** Boolean settings, as `path=value`. */
  toggles: string[]
  /** Permission per tool: its action, or the number of rules it has. */
  permission: Record<string, string>
  telemetryDisabled?: SourcedValue<boolean>
  /** Plugin names (a file plugin by its file name). */
  plugins: string[]
  /** Folders where skills are found, and how many SKILL.md files each holds. */
  skillDirs: Array<{ dir: string; skills: number; capped?: boolean }>
  skillUrls: number
  /** Rules files (AGENTS.md, CLAUDE.md) that load for this folder. */
  rulesFiles: string[]
  /** Entries in the config's `instructions`. */
  instructions: number
  /** Providers the config defines, and whether it sets an API key for each (never the key). */
  providers: Array<{ id: string; apiKey: boolean }>
  /** The project boundary skills and rules are scoped to: the git root, or none (the `/` sentinel). */
  projectRoot: { kind: "git"; path: string } | { kind: "none" }
}

export interface ProviderCredential {
  provider: string
  /** Where a credential was found: `auth.json (api)`, `env ANTHROPIC_API_KEY`, `config`. Empty: none. */
  sources: string[]
  /** For a stored sign-in: when it expires or expired, ISO. */
  expiresAt?: string
}

export interface CredentialFacts {
  providers: ProviderCredential[]
  /** When auth.json last changed, ISO. */
  authFileChangedAt?: string
  /** `OPENCODE_AUTH_CONTENT` when that variable replaced auth.json. */
  authSource?: string
  /** auth.json exists but could not be used: the error's class. */
  authFileError?: string
}

export interface WorkspaceFacts {
  linked: boolean
  /** `linked`: by the user; `adopted`: found on the server for this project. */
  method?: "linked" | "adopted"
  linkedAt?: string
  /** The link was made under another Altimate account or instance than the one signed in now, so it is not used. */
  otherAccount?: boolean
  sync: Array<{ kind: string; status: string; items?: number | null; lastSucceededAt?: string; errorClass?: string }>
}

export interface NativeModuleFact {
  name: string
  version?: string
  loads: "yes" | "no" | "not installed"
  error?: string
}

export interface RuntimeHealthFacts {
  node?: string
  bun?: string
  native: NativeModuleFact[]
  /** Sizes in bytes; undefined when the item is missing. `partial`: the folder walk hit its cap, so this is a lower bound. */
  sizes: Array<{ item: string; bytes?: number; partial?: true }>
  freeDiskBytes?: number
  /** A newer release the app has already seen (cached by the upgrade check; no network here). */
  updateAvailable?: string
}

export interface SessionStats {
  /** The database file read. */
  db: string
  days: number
  sessions: number
  placeholderTitles: number
  endedInError: number
  medianFirstResponseMs?: number
  /** Failed replies in those sessions, by error class and HTTP status. */
  providerErrors: Array<{ errorType: string; status?: number; count: number; lastAt: string }>
  /** Why the statistics could not be read. */
  error?: string
}

export interface Finding {
  severity: "problem" | "warning" | "info"
  title: string
  detail: string
}

const PASSWORD_AUTHS = new Set(["password", "username_password_mfa"])
/** File-backed engines need no sign-in, and BigQuery with no key file uses Application Default Credentials, so
 * "unknown" is not a problem for them. */
const NO_SIGN_IN_TYPES = new Set(["duckdb", "sqlite", "bigquery"])

/** Whether a connection's sign-in could be missing: password-style, or no method detected at all. */
export function needsPassword(c: Pick<ConnectionFact, "auth" | "type">): boolean {
  return PASSWORD_AUTHS.has(c.auth) || (c.auth === "unknown" && !NO_SIGN_IN_TYPES.has(c.type))
}

export function detectProblems(f: Facts): Finding[] {
  const out: Finding[] = []
  const log = f.log

  for (const c of f.connections) {
    if (needsPassword(c) && c.passwordAvailable === false) {
      out.push({
        severity: "problem",
        title: `Connection '${c.name}' has no password or other sign-in details`,
        detail:
          c.auth === "unknown"
            ? 'No password, key, token or single sign-on setting is saved for it, so every connection attempt will fail ("Snowflake connection has no credentials"). This happens when a password could not be saved to the system credential store. Re-add the connection, or switch it to key-pair authentication.'
            : "It uses password sign-in, but no password was found in the saved connection or the system credential store, so every connection attempt will fail. Re-add the connection, or switch it to key-pair authentication.",
      })
    }
  }

  const ended = log?.endedMidTool.filter((e) => e.alive === false) ?? []
  if (ended.length) {
    const last = ended[ended.length - 1]
    out.push({
      severity: "problem",
      title: `Altimate Code ended while a tool was still running (${ended.length} time${ended.length === 1 ? "" : "s"})`,
      detail: `Most recently at ${last.at}, during: ${last.tools}. The process stopped without finishing the tool, which is also when terminal input can be left in mouse-reporting mode.`,
    })
  }
  const unconfirmed = log?.endedMidTool.filter((e) => e.alive === undefined) ?? []
  if (unconfirmed.length) {
    const last = unconfirmed[unconfirmed.length - 1]
    out.push({
      severity: "warning",
      title: `A tool call never finished in the log (${unconfirmed.length} run${unconfirmed.length === 1 ? "" : "s"}), unconfirmed`,
      detail: `Most recently at ${last.at}, during: ${last.tools}. Whether that process ended could not be checked, so it may still have been running elsewhere.`,
    })
  }

  const sso = log?.connectFailures.find((c) => c.category === "sso_not_completed")
  if (sso || (log && log.signIns.waiting > log.signIns.completed)) {
    out.push({
      severity: "problem",
      title: "Browser sign-ins to the warehouse were not completed",
      detail: `${log?.signIns.waiting ?? 0} sign-in${log?.signIns.waiting === 1 ? " was" : "s were"} requested and ${log?.signIns.completed ?? 0} completed. Check that a sign-in page opens in the browser when connecting; if it never does, key-pair authentication avoids the browser step.`,
    })
  }

  for (const c of log?.connectFailures ?? []) {
    if (c.category === "sso_not_completed") continue
    out.push({
      severity: c.count >= 3 ? "problem" : "warning",
      title: `Warehouse connections failed: ${c.category} (${c.count}×)`,
      detail: `Last at ${c.lastAt}. See "Log: repeated warnings and errors" below for the messages.`,
    })
  }

  for (const n of f.network.filter((n) => !n.ok)) {
    out.push({
      severity: "problem",
      title: `Cannot reach ${n.target}`,
      detail: `${n.host}: ${n.detail}. ${Object.keys(f.proxy).length ? "A proxy is configured; check it allows this host." : "No proxy is configured; if the network requires one, set HTTPS_PROXY."}`,
    })
  }

  if (f.telemetry.checked !== false && !f.telemetry.enabled) {
    out.push({
      severity: "info",
      title: "Telemetry is off",
      detail: `${f.telemetry.reason ?? "Disabled"}. Usage diagnostics from this machine do not reach Altimate, so this report is the main source of information.`,
    })
  }

  // Without the configured list (unreadable config), the log's failures are still reported.
  for (const m of f.mcpServers?.length !== 0 ? (log?.mcpFailures ?? []) : []) {
    if (m.count < 3) continue
    out.push({
      severity: "warning",
      title: `MCP server '${m.server}' keeps failing to start (${m.count}×)`,
      detail: `Last error: ${m.lastError || "unknown"}. Its tools are unavailable; fix or remove it in the MCP configuration.`,
    })
  }

  const longStalls = (log?.stalls ?? []).filter((s) => s.blockedMs >= 30_000)
  if (longStalls.length) {
    out.push({
      severity: "warning",
      title: `The app was unresponsive for 30 s or more ${longStalls.length} time${longStalls.length === 1 ? "" : "s"}`,
      detail: `Longest: ${Math.round(Math.max(...longStalls.map((s) => s.blockedMs)) / 1000)} s. A stall reported at the same moment by two threads is usually the computer sleeping, not the app.`,
    })
  }

  if ((log?.snapshotFailures ?? 0) >= 20) {
    out.push({
      severity: "warning",
      title: `Undo snapshots are failing (${log!.snapshotFailures}×)`,
      detail: "Altimate Code could not snapshot some project files (often open Office lock files or nested folders), so undoing agent edits may not work in this project.",
    })
  }

  if (log && !log.debugTracing && log.debugOn) {
    out.push({
      severity: "info",
      title: "Debug mode was on, but no tool calls were traced",
      detail: "Debug mode was on, but the agent made no tool calls in this log, so there is nothing to trace yet. Reproduce the problem with debug mode on, then run this command again.",
    })
  } else if (!log?.debugTracing) {
    out.push({
      severity: "info",
      title: "Debug mode was not on",
      detail: "Turn it on (set ALTIMATE_DEBUG=1 before starting Altimate Code), reproduce the problem, then run this command again; the report will then show what each tool was doing.",
    })
  }

  if (f.uncollected?.length)
    out.push({
      severity: "warning",
      title: `Some sections could not be collected: ${f.uncollected.map((u) => `${u.section} (${u.error})`).join(", ")}`,
      detail: "They are missing from this report, so it cannot show problems in them.",
    })

  out.push(...configFindings(f), ...smallModelFindings(f), ...sessionFindings(f), ...healthFindings(f))

  const order = { problem: 0, warning: 1, info: 2 }
  return out.sort((a, b) => order[a.severity] - order[b.severity])
}

function configFindings(f: Facts): Finding[] {
  const out: Finding[] = []
  for (const c of f.config?.files ?? []) {
    if (c.status === "failed" && c.skippedOnError) {
      out.push({
        severity: "warning",
        title: `Config file ${c.path} is skipped (${c.error ?? "error"})`,
        detail: "Altimate Code ignores this file when it cannot read it, so its settings are not applied. The other config files still load.",
      })
    } else if (c.status === "failed") {
      out.push({
        severity: "problem",
        title: `Config file ${c.path} does not load (${c.error ?? "error"})`,
        detail: "Altimate Code rejects this file when it starts, so none of the configuration loads until it is fixed. Check it for a syntax error, a setting with the wrong type, or a {file:} or {env:} reference to something that does not exist.",
      })
    } else if (c.status === "unreadable") {
      out.push({ severity: "warning", title: `Config file ${c.path} cannot be read (${c.error ?? "error"})`, detail: "Check its permissions." })
    }
  }
  return out
}

const PURPOSE: Record<string, string> = { title: "Session titles", enhance_prompt: "Prompt enhancement" }

/** One finding per small-model call and model, from the failures `small-model-log.ts` writes. */
function smallModelFindings(f: Facts): Finding[] {
  const groups = new Map<string, SmallModelFailure[]>()
  for (const s of f.log?.smallModelFailures ?? []) groups.set(`${s.purpose}|${s.model}`, [...(groups.get(`${s.purpose}|${s.model}`) ?? []), s])
  const out: Finding[] = []
  for (const list of groups.values()) {
    const { purpose, model } = list[0]
    const count = list.reduce((n, s) => n + s.count, 0)
    const first = list.map((s) => s.firstAt).sort()[0]
    const last = list.map((s) => s.lastAt).sort().at(-1)
    const errors = list
      .map((s) => `${s.errorType}${s.status ? ` (HTTP ${s.status})` : ""}${s.errorClass ? ` [${s.errorClass}]` : ""} ×${s.count}`)
      .join(", ")
    const small = f.config?.smallModel
    // `small_model` is named as the cause only when it is the model that failed: the `title` agent's own model or a
    // provider pick can be used instead.
    const setBy =
      purpose !== "title"
        ? ""
        : small && small.value === model
          ? ` \`small_model\` is set to ${modelRef(small.value)} in ${small.source}.`
          : small
            ? ` \`small_model\` is now set to ${modelRef(small.value)} in ${small.source}, not to this model: the failed requests used the \`title\` agent's model, a provider's pick, or an earlier setting.`
            : " \`small_model\` is not set, so titles use the `title` agent's model, a small model picked from the session's provider, or the chat model."
    const stuck = purpose === "title" && f.sessions?.sessions ? ` ${f.sessions.placeholderTitles} of ${f.sessions.sessions} sessions in the last ${f.sessions.days} days still have the placeholder title.` : ""
    out.push({
      severity: count >= 3 ? "problem" : "warning",
      title: `${PURPOSE[purpose] ?? purpose} failed on ${model} (${count}×)`,
      detail: `Errors: ${errors}. First ${first}, last ${last}.${setBy}${stuck} Run \`altimate debug probe\` to test the chat and title models the current configuration picks.`,
    })
  }
  return out
}

function sessionFindings(f: Facts): Finding[] {
  const s = f.sessions
  if (!s || s.error) return []
  const out: Finding[] = []
  // Only failures inside the session window explain these sessions.
  const since = Date.parse(f.generatedAt) - s.days * 86_400_000
  const titleFailures = (f.log?.smallModelFailures ?? []).some((x) => x.purpose === "title" && Date.parse(x.lastAt) >= since)
  if (!titleFailures && s.sessions >= 3 && s.placeholderTitles * 2 >= s.sessions) {
    out.push({
      severity: "warning",
      title: `${s.placeholderTitles} of ${s.sessions} sessions in the last ${s.days} days kept the placeholder title`,
      detail: "Their titles were never generated. No failed title request is in the log, so the requests may predate this version; `altimate debug probe` tests the title model now.",
    })
  }
  const auth = s.providerErrors.filter((e) => e.status === 401 || e.status === 403)
  if (auth.length) {
    const n = auth.reduce((a, e) => a + e.count, 0)
    out.push({
      severity: "problem",
      title: `The model provider rejected the sign-in (HTTP ${[...new Set(auth.map((e) => e.status))].join("/")}, ${n}×)`,
      detail: `Last at ${auth.map((e) => e.lastAt).sort().at(-1)}. The API key or sign-in for the provider is missing, expired or lacks access to the model; see "Credentials" below.`,
    })
  }
  for (const e of s.providerErrors) {
    if (e.status === 401 || e.status === 403 || e.count < 3) continue
    out.push({
      severity: "warning",
      title: `Replies failed with ${e.errorType}${e.status ? ` (HTTP ${e.status})` : ""} ${e.count}×`,
      detail: `In the last ${s.days} days, most recently at ${e.lastAt}.${e.status === 429 ? " HTTP 429 is the provider's rate limit or quota." : ""}`,
    })
  }
  return out
}

function healthFindings(f: Facts): Finding[] {
  const out: Finding[] = []
  for (const m of f.runtimeHealth?.native ?? []) {
    if (m.loads !== "no") continue
    out.push({
      severity: m.name === "@altimateai/altimate-core" ? "problem" : "warning",
      title: `Native module ${m.name} does not load (${m.error ?? "error"})`,
      detail:
        m.name === "@altimateai/altimate-core"
          ? "The SQL analysis tools depend on it and will fail. Reinstalling Altimate Code usually fixes a binding built for another platform."
          : "Features that use it will fail. Reinstalling it usually fixes a binding built for another platform.",
    })
  }
  const free = f.runtimeHealth?.freeDiskBytes
  if (free !== undefined && free < 1024 ** 3) {
    out.push({ severity: "warning", title: `Low disk space (${bytes(free)} free)`, detail: "The log, the session database and undo snapshots need room to write." })
  }
  for (const p of f.credentials?.providers ?? []) {
    if (p.expiresAt && Date.parse(p.expiresAt) < Date.parse(f.generatedAt)) {
      out.push({ severity: "warning", title: `The stored sign-in for ${p.provider} has expired`, detail: `It expired at ${p.expiresAt}. It is normally refreshed on use; if requests to this provider fail, sign in again.` })
    }
  }
  for (const s of f.workspace?.sync ?? []) {
    if (s.status !== "error") continue
    out.push({ severity: "warning", title: `Workspace ${s.kind} sync is failing (${s.errorClass ?? "other"})`, detail: `Last successful sync: ${s.lastSucceededAt ?? "never"}.` })
  }
  if (f.runtimeHealth?.updateAvailable) {
    out.push({ severity: "info", title: `A newer release is available (${f.runtimeHealth.updateAvailable})`, detail: "Upgrading may already fix the problem." })
  }
  return out
}

function bytes(n: number | undefined): string {
  if (n === undefined) return "not found"
  const units = ["B", "KB", "MB", "GB", "TB"]
  let v = n
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${i === 0 ? v : v.toFixed(1)} ${units[i]}`
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function table(header: string[], rows: string[][]): string {
  if (!rows.length) return "_None._\n"
  const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ")
  return [
    `| ${header.join(" | ")} |`,
    `|${header.map(() => "---").join("|")}|`,
    ...rows.map((r) => `| ${r.map(esc).join(" | ")} |`),
  ].join("\n") + "\n"
}

/** `provider/model` ids are shown; any other value is only measured, in case a key was pasted into the setting. */
const MODEL_REF = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._:@\/+-]{1,120}$/
export function modelRef(value: string): string {
  return MODEL_REF.test(value) ? value : `<unusual value, ${value.length} characters>`
}

function renderConfig(f: Facts, parts: string[]): void {
  const c = f.config
  parts.push(`## Configuration\n`)
  if (!c) return void parts.push("The configuration could not be read.\n")
  parts.push(`### Config files, in merge order (later wins)\n`)
  parts.push(table(["Order", "File", "Result"], c.files.map((x, i) => [String(i + 1), x.path, x.status === "parsed" ? "loaded" : `${x.status.toUpperCase()} (${x.error ?? "?"})`])))
  parts.push(`Not read here (they need the network): ${c.notInspected.join("; ")}.\n`)
  parts.push(`### Models\n`)
  parts.push(
    table(
      ["Setting", "Value", "Set in"],
      [
        ["model", c.model ? modelRef(c.model.value) : "not set", c.model?.source ?? ""],
        ["small_model", c.smallModel ? modelRef(c.smallModel.value) : "not set", c.smallModel?.source ?? ""],
        ["Last model picked in the app", c.lastPick ? modelRef(c.lastPick) : "none", c.model ? "not used, because `model` is set" : "`model` is not set, so the app uses the most recent pick that is still available"],
      ],
    ),
  )
  parts.push(`### Settings\n`)
  parts.push(
    table(
      ["Setting", "Value"],
      [
        ["Telemetry", c.telemetryDisabled ? `${c.telemetryDisabled.value ? "disabled" : "enabled"} in ${c.telemetryDisabled.source}` : "not set (on)"],
        ["Permission", Object.entries(c.permission).map(([k, v]) => `${k}: ${v}`).join(", ") || "defaults"],
        ["Plugins", c.plugins.join(", ") || "none"],
        ["On/off settings", c.toggles.join(", ") || "none"],
        ["Project boundary", c.projectRoot.kind === "git" ? `git repository at ${c.projectRoot.path}` : "no git repository: skills and rules are scoped to this folder"],
      ],
    ),
  )
  parts.push(`### Skill folders\n`)
  parts.push(table(["Folder", "SKILL.md files (symlinks not followed)"], c.skillDirs.map((d) => [d.dir, `${d.skills}${d.capped ? "+" : ""}`])))
  if (c.skillUrls) parts.push(`Skills also load from ${c.skillUrls} URL${c.skillUrls === 1 ? "" : "s"} (not fetched here).\n`)
  parts.push(`### Rules files\n`)
  parts.push(table(["File"], c.rulesFiles.map((r) => [r])))
  if (c.instructions) parts.push(`The config adds ${c.instructions} \`instructions\` entr${c.instructions === 1 ? "y" : "ies"}.\n`)
}

function renderCredentials(f: Facts, parts: string[]): void {
  const c = f.credentials
  if (!c) return
  parts.push(`## Credentials\n`)
  parts.push("Where a credential was found for each provider. Credential values are never included in this report.\n")
  parts.push(`### Provider credentials\n`)
  parts.push(table(["Provider", "Credential found in", "Stored sign-in expires"], c.providers.map((p) => [p.provider, p.sources.join(", ") || "NONE", p.expiresAt ?? ""])))
  if (c.authSource) parts.push(`Stored sign-ins come from ${c.authSource}, which replaces auth.json.\n`)
  if (c.authFileError) parts.push(`auth.json exists but could not be read (${c.authFileError}), so no stored sign-in is used.\n`)
  if (c.authFileChangedAt) parts.push(`Stored sign-ins (auth.json) last changed ${c.authFileChangedAt}.\n`)
}

function renderWorkspace(f: Facts, parts: string[]): void {
  const w = f.workspace
  if (!w) return
  parts.push(`## Workspace\n`)
  if (!w.linked) return void parts.push("This folder is not linked to an Altimate workspace.\n")
  parts.push(`Linked${w.method ? ` (${w.method === "adopted" ? "found on the server for this project" : "by the user"})` : ""}${w.linkedAt ? ` on ${w.linkedAt}` : ""}.${w.otherAccount ? " The link was made under a different Altimate account, instance or API key than the one signed in now, so the app does not use it." : ""}\n`)
  parts.push(`### Workspace sync\n`)
  parts.push(table(["What syncs", "Status", "Items", "Last successful sync", "Error class"], w.sync.map((s) => [s.kind, s.status, s.items === null || s.items === undefined ? "" : String(s.items), s.lastSucceededAt ?? "never", s.errorClass ?? ""])))
}

function renderHealth(f: Facts, parts: string[]): void {
  const h = f.runtimeHealth
  if (!h) return
  parts.push(`## Runtime health\n`)
  parts.push(`### Native modules\n`)
  parts.push(table(["Module", "Version", "Loads"], h.native.map((m) => [m.name, m.version ?? "", m.loads === "no" ? `NO (${m.error ?? "?"})` : m.loads])))
  parts.push(`### Disk use\n`)
  parts.push(table(["Item", "Size"], [...h.sizes.map((s) => [s.item, `${s.partial ? "at least " : ""}${bytes(s.bytes)}`]), ["Free disk space", bytes(h.freeDiskBytes)]]))
}

function renderSessions(f: Facts, parts: string[]): void {
  const s = f.sessions
  if (!s) return
  parts.push(`## Sessions (last ${s.days} days)\n`)
  if (s.error) return void parts.push(`The session database ${s.db} ${s.error}.\n`)
  parts.push(`From ${s.db}. Counts only; no titles or messages are read into this report.\n`)
  parts.push(`### Session counts\n`)
  parts.push(
    table(
      ["Measure", "Value"],
      [
        ["Sessions", String(s.sessions)],
        ["Still titled \"New session - <time>\"", String(s.placeholderTitles)],
        ["Ended in an error", String(s.endedInError)],
        ["Median time to the first output of the first reply", s.medianFirstResponseMs === undefined ? "n/a" : `${(s.medianFirstResponseMs / 1000).toFixed(1)} s`],
      ],
    ),
  )
  parts.push(`### Failed replies by error\n`)
  parts.push(table(["Error class", "HTTP status", "Count", "Last"], s.providerErrors.map((e) => [e.errorType, e.status === undefined ? "" : String(e.status), String(e.count), e.lastAt])))
}

/** Telemetry is off by an env variable or the config; then the machine id is left out of the report. */
function telemetryOff(f: Facts): boolean {
  return f.config?.telemetryDisabled?.value === true || (!f.telemetry.enabled && f.telemetry.checked !== false)
}

export function renderReport(f: Facts, findings: Finding[]): string {
  const icon = { problem: "PROBLEM", warning: "WARNING", info: "INFO" }
  const parts: string[] = []
  parts.push(`# Altimate Code debug report\n`)
  parts.push(
    `Generated ${f.generatedAt} by Altimate Code ${f.version}. Passwords, keys, tokens, email addresses, URL parameters and your home folder and user name have been removed. It includes the telemetry machine id (unless telemetry is off) and the id of the last launch, which identify this machine's telemetry events. Please read it before sending.\n`,
  )

  parts.push(`## Findings\n`)
  if (!findings.length) parts.push("No problems detected.\n")
  for (const x of findings) parts.push(`- **${icon[x.severity]}: ${x.title}.** ${x.detail}`)
  parts.push("")

  parts.push(`## Environment\n`)
  parts.push(
    table(
      ["Item", "Value"],
      [
        ["Version", f.version],
        ["Install method", f.installMethod ?? "unknown"],
        ["OS", `${f.os} (${f.arch})`],
        ["Runtime", f.runtime],
        ...(f.runtimeHealth ? [["Node.js compatibility", f.runtimeHealth.node ?? "?"]] : []),
        ["Debug traces in the log", f.log?.debugTracing ? "yes" : f.log?.debugOn ? "no (debug mode on, no tool calls)" : "no (debug mode was off)"],
        [
          "Telemetry",
          f.telemetry.checked === false
            ? `not checked${f.telemetry.reason ? ` (${f.telemetry.reason})` : ""}`
            : f.telemetry.enabled
              ? "on"
              : `off${f.telemetry.reason ? ` (${f.telemetry.reason})` : ""}`,
        ],
        ["Altimate account", f.account.configured ? `${f.account.instance ?? "?"} @ ${f.account.apiHost ?? "?"}` : "not configured"],
        ...(f.account.freeTier ? [["Altimate free tier", f.account.freeTier]] : []),
        ["Telemetry machine id", telemetryOff(f) ? "not shown (telemetry is off)" : (f.machineId ?? "none")],
        ["Last launch id (telemetry)", f.log?.lastLaunch ? `${f.log.lastLaunch.id} (${f.log.lastLaunch.command}, ${f.log.lastLaunch.at})` : "not in the log"],
        ...(f.runtimeHealth?.updateAvailable ? [["Newer release seen", f.runtimeHealth.updateAvailable]] : []),
        ...Object.entries(f.terminal).map(([k, v]) => [`Terminal: ${k}`, v]),
        ...Object.entries(f.proxy).map(([k, v]) => [`Proxy: ${k}`, v]),
        ["Settings in the environment", f.envFlags.join(", ") || "none"],
      ],
    ),
  )

  parts.push(`## Warehouse connections\n`)
  parts.push(
    table(
      ["Name", "Type", "Sign-in", "Password available", "Fields set"],
      f.connections.map((c) => [
        c.name,
        c.type,
        c.auth,
        c.passwordAvailable === undefined ? "n/a" : c.passwordAvailable ? "yes" : "NO",
        c.fields.join(", "),
      ]),
    ),
  )

  parts.push(`## Network\n`)
  parts.push(table(["Target", "Host", "Result", "Time"], f.network.map((n) => [n.target, n.host, n.ok ? `ok (${n.detail})` : `FAILED: ${n.detail}`, n.ms !== undefined ? `${n.ms} ms` : ""])))

  parts.push(`## MCP servers\n`)
  if (f.mcpServers) parts.push(table(["Name", "Type", "Enabled"], f.mcpServers.map((m) => [m.name, m.type, m.enabled ? "yes" : "no"])))
  else parts.push("No configuration file could be read, so MCP servers are not listed.\n")

  renderConfig(f, parts)
  renderCredentials(f, parts)
  renderWorkspace(f, parts)
  renderHealth(f, parts)
  renderSessions(f, parts)

  const log = f.log
  parts.push(`## Log summary\n`)
  if (!log) parts.push(`No log file found${f.logPath ? ` at ${f.logPath}` : ""}.\n`)
  else {
    parts.push(
      `${log.lines} lines from ${log.firstAt ?? "?"} to ${log.lastAt ?? "?"}; ${log.starts} app starts` +
        (log.unattributedLoads ? ` (plus ${log.unattributedLoads} project loads in older lines that cannot be tied to a process)` : "") +
        `. Browser sign-ins: ${log.signIns.waiting} requested, ${log.signIns.completed} completed, ${log.signIns.failed} failed.\n`,
    )
    parts.push(`### Runs that ended while a tool was running\n`)
    parts.push(
      table(
        ["Run", "Last activity", "Tools not finished", "Process"],
        log.endedMidTool.map((e) => [e.run, e.at, e.tools, e.alive === undefined ? "unknown" : e.alive ? "still running (or its pid was reused)" : "ended"]),
      ),
    )
    parts.push(`### Small-model call failures\n`)
    parts.push(
      table(
        ["Call", "Model", "Error class", "HTTP status", "Error kind", "Count", "First", "Last"],
        log.smallModelFailures.map((s) => [PURPOSE[s.purpose] ?? s.purpose, s.model, s.errorType, s.status ?? "", s.errorClass ?? "", String(s.count), s.firstAt, s.lastAt]),
      ),
    )
    parts.push(`### Warehouse connection failures\n`)
    parts.push(table(["Category", "Count", "Last"], log.connectFailures.map((c) => [c.category, String(c.count), c.lastAt])))
    parts.push(`### MCP servers that failed to start\n`)
    parts.push(table(["Server", "Count", "Last error"], log.mcpFailures.map((m) => [m.server, String(m.count), m.lastError])))
    parts.push(`### App starts per day (last 14 days)\n`)
    parts.push(table(["Day", "Starts"], log.startsByDay.slice(-14).map((d) => [d.day, String(d.starts)])))
    parts.push(`### Stalls of 5 s or more\n`)
    parts.push(table(["When", "Thread", "Blocked"], log.stalls.filter((s) => s.blockedMs >= 5000).slice(-30).map((s) => [s.at, s.thread, `${Math.round(s.blockedMs / 1000)} s`])))
    parts.push(`### Log: repeated warnings and errors\n`)
    parts.push(table(["Level", "Count", "Last", "Message"], log.problems.slice(0, 40).map((p) => [p.level, String(p.count), p.lastAt, p.template])))
  }

  parts.push(`## Recent log lines\n`)
  parts.push("```\n" + (f.logTail.join("\n") || "(empty)") + "\n```\n")
  return parts.join("\n")
}
// altimate_change end
