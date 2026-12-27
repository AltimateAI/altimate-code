import { Hosted } from "@opencode-ai/core/flag/hosted"
/**
 * Supervised helper process that owns one local database handle, so a runaway
 * query can be stopped for certain.
 *
 * `bun:sqlite` calls block their thread and expose no interrupt, and the legacy
 * `duckdb` binding's `interrupt()` is a documented no-op. A `Worker` does not
 * help: `terminate()` left a blocking SQLite call at 100% CPU, and the duckdb
 * addon aborts Bun when loaded in a Worker. Killing a process stops the work
 * and releases its file locks (measured: see test/fixtures/cancel-probe.ts).
 *
 * Guarantees:
 *  - One process per engine owns the database handle. Shared DuckDB engines
 *    keep a separate native connection per connector, preserving temp tables
 *    and transactions. In-memory engines remain private to their connector.
 *  - Calls run one at a time in arrival order. The deadline covers execution
 *    only (not time queued behind another call), so a caller is never cancelled
 *    by someone else's timeout. A restart rejects stale queued calls for
 *    sessions that may have lost state; stateless file readers can continue.
 *  - After a kill the handle is reopened with the same arguments and open deadline on the next
 *    call. All sessions on that engine lose their state, and the timeout error
 *    says so.
 *  - Each process has its own response reader; a response from a retired
 *    process can never settle a later call. Every timer is cleared on settle.
 */

import * as crypto from "crypto"
import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import { LOCAL_ENGINE_CHILD_SOURCE } from "./local-engine-child-source"
import { pack, unpack } from "./local-engine-codec"
import { LocalEngineProcessError, QueryTimeoutError } from "./types"

/** Grace for a killed process to be reaped before we move on. */
const REAP_TIMEOUT_MS = 2_000
/** Grace for a polite close before the process is killed. */
const CLOSE_TIMEOUT_MS = 2_000
/** Short grace when close must bypass an in-flight query. */
const ACTIVE_CLOSE_TIMEOUT_MS = 500
/** Keep diagnostics bounded, including when another process inherits the stderr pipe. */
const STDERR_TAIL_CHARS = 8_192
const STDERR_DRAIN_TIMEOUT_MS = 100

type Engine = "sqlite" | "duckdb"

// This package is typechecked without Bun's ambient types; describe only what is used.
declare const Bun: { spawn(opts: Record<string, unknown>): ChildProc }
interface ChildProc {
  // altimate_change start — identify the helper's DuckDB spill directory
  pid: number
  // altimate_change end
  stdin: { write(data: string): unknown; flush(): unknown }
  stdout: AsyncIterable<Uint8Array>
  stderr: AsyncIterable<Uint8Array>
  exited: Promise<number>
  signalCode: string | null
  kill(signal?: string): void
}

interface Pending {
  id: number
  resolve(value: any): void
  reject(err: Error): void
}

interface Child {
  proc: ChildProc
  pending?: Pending
  /** No further responses are accepted from this process. */
  retired: boolean
  /** We ended it on purpose; its exit is not a crash. */
  killedByUs: boolean
  stderrTail: string
}

interface Session {
  generation: number
  stateful: boolean
  lostGeneration: number
}

/** Prove simple reads only; unfamiliar SQL and batches conservatively retain the state-loss guard. */
function isStatelessRead(sql: unknown): boolean {
  if (typeof sql !== "string") return false
  const statement = sql.trim().replace(/;$/, "")
  return /^(SELECT|WITH|VALUES|FROM|DESCRIBE|DESC|SHOW|SUMMARIZE)\b/i.test(statement) &&
    !statement.includes(";") &&
    !/\b(INSERT|UPDATE|DELETE|MERGE|CREATE|DROP|ALTER|COPY|CALL|EXECUTE|BEGIN|START|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|SET|RESET|USE|ATTACH|DETACH|PRAGMA|INSTALL|LOAD|SETSEED|NEXTVAL|LOAD_EXTENSION)\b/i.test(statement)
}

const liveChildren = new Set<Child>()
let exitHookInstalled = false

function installExitHook(): void {
  if (exitHookInstalled) return
  exitHookInstalled = true
  globalThis.process?.on?.("exit", () => {
    for (const child of liveChildren) {
      try {
        child.proc.kill("SIGKILL")
      } catch {}
    }
    removeHelperDir()
  })
}

/**
 * The per-process private directory that holds the helper script and serves as
 * scratch helpers' HOME and every helper's explicit Bun configuration. It is
 * created with an unpredictable name and mode 0700, then verified (real
 * directory, not a symlink, ours, private) before anything is written into it
 * or executed from it; any doubt
 * fails closed. Nobody else can swap its contents. The helper uses this empty
 * config explicitly, so project-controlled Bun startup files are never read.
 */
let helperDir: string | undefined

function assertPrivateDirectory(dir: string): void {
  const st = fs.lstatSync(dir)
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`Local engine helper directory is not a plain directory: ${dir}`)
  if (typeof process.getuid === "function") {
    if (st.uid !== process.getuid()) throw new Error(`Local engine helper directory is not owned by this user: ${dir}`)
    if ((st.mode & 0o077) !== 0) throw new Error(`Local engine helper directory is not private (mode ${(st.mode & 0o777).toString(8)}): ${dir}`)
  }
}

function removeHelperDir(): void {
  const dir = helperDir
  helperDir = undefined
  if (!dir) return
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {}
}

function privateHelperDir(): string {
  if (helperDir) {
    try {
      assertPrivateDirectory(helperDir)
      return helperDir
    } catch (err) {
      // Gone (e.g. a temp cleaner ran): rebuild. Anything else is tampering.
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err
      helperDir = undefined
    }
  }
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "altimate-local-engine-"))
  try {
    if (process.platform !== "win32") fs.chmodSync(dir, 0o700)
    assertPrivateDirectory(dir)
    // An explicit empty config overrides the caller's project Bun config.
    fs.writeFileSync(path.join(dir, "bunfig.toml"), "", { flag: "wx", mode: 0o600 })
  } catch (err) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {}
    throw err
  }
  helperDir = dir
  return dir
}

/** Where the helper script lives: written once per content hash into the private directory. */
function ensureChildScript(source: string): { dir: string; file: string } {
  const dir = privateHelperDir()
  const hash = crypto.createHash("sha256").update(source).digest("hex").slice(0, 16)
  const file = path.join(dir, `child-${hash}.mjs`)
  try {
    fs.writeFileSync(file, source, { flag: "wx", mode: 0o600 })
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err
    const st = fs.lstatSync(file)
    if (!st.isFile() || st.isSymbolicLink() || fs.readFileSync(file, "utf8") !== source) {
      throw new Error(`Local engine helper script failed verification: ${file}`)
    }
  }
  return { dir, file }
}

/**
 * The helper's entire environment. Forward database settings and cloud access
 * variables used by DuckDB extensions, while excluding unrelated model-provider
 * variables and Bun startup options. Script execution does not load global Bun
 * config; spawn() uses an explicit config and --no-env-file to exclude project
 * startup files. Ordinary helpers retain HOME/USERPROFILE/XDG for file-backed
 * cloud credentials (including AWS SSO), plus Azure CLI and gcloud directories.
 * Scratch helpers keep those directories private.
 * `BUN_BE_BUN` makes a compiled executable act as plain bun.
 */
export function buildHelperEnv(dir: string, parent: Record<string, string | undefined> = process.env, scratch = false): Record<string, string> {
  parent = Hosted.toolEnv(parent)
  const env: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(Hosted.enabled() ? parent : {}).filter((entry): entry is [string, string] => entry[1] !== undefined),
    ),
    PATH: parent["PATH"] ?? "",
    TMPDIR: dir,
    TMP: dir,
    TEMP: dir,
    BUN_BE_BUN: "1",
  }
  for (const name of ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"]) {
    const value = scratch ? dir : parent[name]
    if (value !== undefined) env[name] = value
  }
  for (const name of [
    "LANG", "LC_ALL", "TZ", "SystemRoot", "windir", "COMSPEC", "PATHEXT", "GOOGLE_APPLICATION_CREDENTIALS",
    "motherduck_token", "MOTHERDUCK_TOKEN", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
    // altimate_change start — preserve Azure storage authentication without forwarding all AZURE_* variables
    "AZURE_STORAGE_CONNECTION_STRING",
    "AZURE_CLIENT_ID",
    "AZURE_TENANT_ID",
    "AZURE_CLIENT_SECRET",
    "AZURE_AUTHORITY_HOST",
    "AZURE_CLIENT_CERTIFICATE_PATH",
    "AZURE_FEDERATED_TOKEN_FILE",
    // altimate_change end
  ]) {
    const v = parent[name]
    if (v !== undefined) env[name] = v
  }
  for (const [name, value] of Object.entries(parent)) {
    if (name.startsWith("AWS_") && value !== undefined) env[name] = value
  }
  // altimate_change start — preserve AWS profiles and ordinary helpers' cloud CLI directories
  const parentHome = parent["HOME"] || parent["USERPROFILE"] || os.homedir()
  env["AWS_SHARED_CREDENTIALS_FILE"] ??= path.join(parentHome, ".aws", "credentials")
  env["AWS_CONFIG_FILE"] ??= path.join(parentHome, ".aws", "config")
  if (!scratch) {
    env["AZURE_CONFIG_DIR"] = parent["AZURE_CONFIG_DIR"] ?? path.join(parentHome, ".azure")
    env["CLOUDSDK_CONFIG"] = parent["CLOUDSDK_CONFIG"] ?? (
      process.platform === "win32" && parent["APPDATA"] !== undefined
        ? path.win32.join(parent["APPDATA"], "gcloud")
        : path.join(parentHome, ".config", "gcloud")
    )
  }
  // altimate_change end
  if (scratch) {
    for (const name of Object.keys(env)) {
      if (name.startsWith("AWS_")) delete env[name]
    }
    env["AWS_SHARED_CREDENTIALS_FILE"] = path.join(dir, ".aws", "credentials")
    env["AWS_CONFIG_FILE"] = path.join(dir, ".aws", "config")
    delete env["AZURE_CONFIG_DIR"]
    delete env["CLOUDSDK_CONFIG"]
  }
  return env
}

/** Keep store paths anchored to the same caller directory across helper restarts. */
function absolutizeStorePath(payload: Record<string, unknown>, cwd: string): Record<string, unknown> {
  const p = payload["path"]
  if (typeof p !== "string" || p === "" || p === ":memory:" || path.isAbsolute(p)) return payload
  // Keep URI-style locations (file:, md:, s3:) as they are; a Windows drive path is absolute above.
  if (/^[a-z][a-z0-9+.-]+:/i.test(p)) return payload
  return { ...payload, path: path.resolve(cwd, p) }
}

export interface LocalEngineOptions {
  engine: Engine
  /** Human label used in errors, e.g. "SQLite". */
  label: string
  /** Where the store lives, used to word the lost-state disclosure. */
  storePath: string
  /** Directory used for relative paths inside SQL; captured at construction by default. */
  cwd?: string
  /** Test seam: replaces the helper program. */
  childSource?: string
}

interface OpenRequest {
  payload: Record<string, unknown>
  timeoutMs: number | undefined
  onTimeout: (() => Error) | undefined
}

export class LocalEngine {
  private child: Child | undefined
  private openRequest: OpenRequest | undefined
  private seq = 0
  private tail: Promise<unknown> = Promise.resolve()
  private closed = false
  private generation = 0
  private sharedStateful = false
  private readonly sessions = new Map<number | undefined, Session>()
  private readonly cwd: string

  constructor(private readonly opts: LocalEngineOptions) {
    this.cwd = path.resolve(opts.cwd ?? process.cwd())
  }

  /**
   * Open the store. `timeoutMs` bounds the open itself (a liveness guard); on
   * expiry the process is killed and `onOpenTimeout` supplies the error. The
   * payload is remembered only once the open succeeds, so a respawn reopens
   * exactly what worked.
   */
  open(payload: Record<string, unknown>, timeoutMs?: number, onOpenTimeout?: () => Error): Promise<void> {
    this.closed = false
    return this.enqueue(async () => {
      if (this.closed) throw new Error(`${this.opts.label} connection closed`)
      const request: OpenRequest = { payload: absolutizeStorePath(payload, this.cwd), timeoutMs, onTimeout: onOpenTimeout }
      const child = this.spawn(request)
      try {
        await this.sendOpen(child, request)
        if (this.closed) throw new Error(`${this.opts.label} connection closed`)
      } catch (err) {
        await this.retire(child)
        throw err
      }
      // Kept with its deadline, so a respawn is bounded by the same open budget.
      this.openRequest = request
    })
  }

  private sendOpen(child: Child, request: OpenRequest, signal?: AbortSignal): Promise<void> {
    return this.send(child, "open", { ...request.payload, engine: this.opts.engine }, request.timeoutMs, () =>
      request.onTimeout
        ? request.onTimeout()
        : new Error(`${this.opts.label} store did not finish opening in ${request.timeoutMs}ms`),
      undefined,
      signal,
    )
  }

  /** Register even idle shared-engine connectors so a restart reaches every peer. */
  registerSession(connectionId?: number): void {
    if (!this.sessions.has(connectionId)) {
      this.sessions.set(connectionId, {
        generation: this.generation,
        stateful: this.opts.storePath === ":memory:" || this.opts.storePath === "",
        lostGeneration: 0,
      })
    }
  }

  /** Run a query or disconnect, notifying onDispatch once after its message is flushed to the helper. */
  call<T = any>(
    op: "all" | "run" | "disconnect",
    payload: Record<string, unknown>,
    timeoutMs?: number,
    onDispatch?: () => void,
    signal?: AbortSignal,
  ): Promise<T> {
    const connectionId = payload["connectionId"] as number | undefined
    this.registerSession(connectionId)
    const session = this.sessions.get(connectionId)!
    const enqueued = this.generation
    const acknowledged = session.generation
    if (op === "disconnect") this.sessions.delete(connectionId)
    return this.enqueue(async () => {
      // A retired helper has already discarded its sessions. Cleanup must not
      // reopen the store just to disconnect a session that no longer exists.
      if (op === "disconnect" && (this.closed || !this.child || this.child.retired)) return null as T
      if (this.closed || !this.openRequest) throw new Error(`${this.opts.label} connection not open`)
      if (op !== "disconnect") {
        if (this.sessions.get(connectionId) !== session) throw new Error(`${this.opts.label} connection not open`)
        // Reject the entire stale burst only when this session may have lost
        // state, even if an earlier rejection has since acknowledged that loss.
        if (enqueued < session.lostGeneration || acknowledged < session.lostGeneration) {
          session.generation = this.generation
          throw this.sessionStateLostError()
        }
      }
      const child = await this.ensureChild(signal)
      if (this.closed) throw new Error(`${this.opts.label} connection closed`)
      // Mark before dispatch: a batch may change state before it times out.
      if (op !== "disconnect" && !isStatelessRead(payload["sql"])) {
        session.stateful = true
        // SQLite shares one native session. DuckDB configuration, attachments
        // and loaded extensions can affect every connection in the helper.
        if (this.opts.engine === "sqlite" || /\b(SET|RESET|USE|ATTACH|DETACH|PRAGMA|INSTALL|LOAD|LOAD_EXTENSION|SETSEED)\b/i.test(String(payload["sql"])) || /\b(CREATE|DROP|ALTER)\s+(OR\s+REPLACE\s+)?(PERSISTENT\s+|TEMPORARY\s+)?(IF\s+(NOT\s+)?EXISTS\s+)?SECRET\b/i.test(String(payload["sql"]))) {
          this.sharedStateful = true
        }
      }
      // An aborted active call retires the helper. The session stays unacknowledged
      // so its next statement reports SESSION_STATE_LOST rather than silently
      // running outside the discarded transaction.
      return this.send(child, op, payload, op === "disconnect" ? CLOSE_TIMEOUT_MS : timeoutMs, () =>
        op === "disconnect"
          ? new Error(`${this.opts.label} session did not finish closing`)
          : this.discloseTimeout(session, timeoutMs!),
        onDispatch,
        signal,
      ) as Promise<T>
    }, signal)
  }

  async close(): Promise<void> {
    this.closed = true
    this.openRequest = undefined
    this.sessions.clear()
    const child = this.child
    if (!child) return
    // Do not enqueue close behind a query that may have no execution deadline.
    // Keep its pending promise: the process-exit handler clears child.pending.
    const pending = child.pending
    if (pending) {
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        this.tail,
        new Promise<void>((resolve) => { timer = setTimeout(resolve, ACTIVE_CLOSE_TIMEOUT_MS) }),
      ])
      if (timer) clearTimeout(timer)
    } else {
      try {
        await this.send(child, "close", {}, CLOSE_TIMEOUT_MS, () => new Error("close timed out"))
      } catch {}
    }
    await this.retire(child)
    pending?.reject(new Error(`${this.opts.label} connection closed`))
  }

  // -- internals -------------------------------------------------------------

  private enqueue<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const abort = () => reject(signal!.reason)
      signal?.addEventListener("abort", abort, { once: true })
      if (signal?.aborted) abort()
      const start = () => {
        signal?.removeEventListener("abort", abort)
        signal?.throwIfAborted()
        return fn()
      }
      const run = this.tail.then(start, start)
      this.tail = run.catch(() => {})
      run.then(resolve, reject)
    })
  }

  private timeoutQueryError(timeoutMs: number): QueryTimeoutError {
    const memory = this.opts.storePath === ":memory:" || this.opts.storePath === ""
    return new QueryTimeoutError({
      engine: this.opts.label,
      timeoutMs,
      stateLost: true,
      detail:
        "The database session was restarted to stop it: " +
        (memory ? "the in-memory database was emptied, and " : "") +
        "temporary tables, session settings and any open transaction were discarded" +
        (memory ? "." : "; data already committed to the store is unaffected, and an interrupted write was rolled back."),
    })
  }

  private sessionStateLostError(): Error {
    return Object.assign(new Error(
      `${this.opts.label} session state was lost because the database session restarted: ` +
      "temporary tables, session settings and any open transaction were discarded. " +
      "This statement was not executed; re-establish session state before retrying.",
    ), { code: "SESSION_STATE_LOST", stateLost: true })
  }

  private discloseTimeout(session: Session, timeoutMs: number): QueryTimeoutError {
    session.generation = this.generation
    return this.timeoutQueryError(timeoutMs)
  }

  /** A killed/crashed helper and its lazy replacement form one new generation. */
  private invalidate(child: Child): void {
    if (child.retired) return
    child.retired = true
    this.generation++
    for (const session of this.sessions.values()) {
      if (session.stateful || this.sharedStateful) session.lostGeneration = this.generation
    }
  }

  private spawn(request: OpenRequest): Child {
    installExitHook()
    const { dir, file } = ensureChildScript(this.opts.childSource ?? LOCAL_ENGINE_CHILD_SOURCE)
    const proc = Bun.spawn({
      // Preserve relative SQL paths without loading project preloads or .env files.
      cmd: [process.execPath, `--config=${path.join(dir, "bunfig.toml")}`, "--no-env-file", file, String(process.pid)],
      cwd: this.cwd,
      env: buildHelperEnv(dir, process.env, typeof request.payload["sandboxDirectory"] === "string"),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    })
    // altimate_change start — remember this process's spill path across helper respawns
    const spillDirectory = this.opts.engine === "duckdb" ? path.join(dir, `duckdb-${proc.pid}`) : undefined
    // altimate_change end
    const child: Child = { proc, retired: false, killedByUs: false, stderrTail: "" }
    liveChildren.add(child)
    this.child = child
    void this.readLoop(child)
    const stderrDrained = this.readStderr(child)
    void proc.exited.then(async (exitCode) => {
      // altimate_change start — SIGKILL cannot let DuckDB clean up; wait for actual exit, not the reap timeout
      if (spillDirectory) {
        try {
          fs.rmSync(spillDirectory, { recursive: true, force: true })
        } catch {}
      }
      liveChildren.delete(child)
      this.invalidate(child)
      if (this.child === child) this.child = undefined
      const pending = child.pending
      child.pending = undefined
      if (pending && !child.killedByUs) {
        let timer: ReturnType<typeof setTimeout> | undefined
        await Promise.race([
          stderrDrained,
          new Promise<void>((resolve) => { timer = setTimeout(resolve, STDERR_DRAIN_TIMEOUT_MS) }),
        ])
        if (timer) clearTimeout(timer)
        pending.reject(new LocalEngineProcessError({
          engine: this.opts.label,
          exitCode,
          signal: proc.signalCode,
          stderr: child.stderrTail,
        }))
      }
      // altimate_change end
    })
    return child
  }

  private async readStderr(child: Child): Promise<void> {
    const decoder = new TextDecoder()
    try {
      for await (const chunk of child.proc.stderr) {
        child.stderrTail = (child.stderrTail + decoder.decode(chunk, { stream: true })).slice(-STDERR_TAIL_CHARS)
      }
      child.stderrTail = (child.stderrTail + decoder.decode()).slice(-STDERR_TAIL_CHARS)
    } catch {
      // Preserve diagnostics already received if the pipe closes with an error.
    }
  }

  private async readLoop(child: Child): Promise<void> {
    const decoder = new TextDecoder()
    // altimate_change start — scan each chunk once, joining a line only at its terminator
    let parts: string[] = []
    try {
      for await (const chunk of child.proc.stdout) {
        const text = decoder.decode(chunk, { stream: true })
        let start = 0
        let nl: number
        while ((nl = text.indexOf("\n", start)) >= 0) {
          parts.push(text.slice(start, nl))
          const line = parts.join("")
          parts = []
          start = nl + 1
          // altimate_change end
          if (!line.trim()) continue
          let msg: any
          try {
            msg = JSON.parse(line)
          } catch {
            continue
          }
          // A retired process (killed on timeout) must not settle anything.
          if (child.retired && child.killedByUs) return
          const pending = child.pending
          if (!pending || pending.id !== msg.id) continue
          child.pending = undefined
          if (msg.ok) pending.resolve(unpack(msg.result))
          else {
            const err = Object.assign(new Error(msg.error?.message ?? "unknown error"), msg.error)
            pending.reject(err)
          }
        }
        // altimate_change start — retain only the unfinished suffix
        if (start < text.length) parts.push(text.slice(start))
        // altimate_change end
      }
    } catch {
      // stream error: the exit handler rejects the pending call
    }
  }

  /** The live process, respawned and reopened after a kill or crash. */
  private async ensureChild(signal?: AbortSignal): Promise<Child> {
    signal?.throwIfAborted()
    if (this.child && !this.child.retired) return this.child
    const child = this.spawn(this.openRequest!)
    try {
      await this.sendOpen(child, this.openRequest!, signal)
    } catch (err) {
      await this.retire(child)
      throw err
    }
    return child
  }

  private send(
    child: Child,
    op: string,
    payload: Record<string, unknown>,
    timeoutMs: number | undefined,
    onTimeout: () => Error,
    onDispatch?: () => void,
    signal?: AbortSignal,
  ): Promise<any> {
    return new Promise((resolve, reject) => {
      if (child.retired) return reject(new Error(`${this.opts.label} helper process is not running`))
      if (signal?.aborted) return reject(signal.reason)
      const id = ++this.seq
      let timer: ReturnType<typeof setTimeout> | undefined
      let settled = false
      let stopping = false
      const settle = (fn: () => void) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        signal?.removeEventListener("abort", abort)
        if (child.pending?.id === id) child.pending = undefined
        fn()
      }
      child.pending = {
        id,
        resolve: (v) => settle(() => resolve(v)),
        reject: (e) => settle(() => reject(e)),
      }
      const stop = (error: () => unknown) => {
        if (settled || stopping) return
        stopping = true
        void this.retire(child).then(() => settle(() => reject(error())))
      }
      const abort = () => stop(() => signal!.reason)
      signal?.addEventListener("abort", abort, { once: true })
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          if (settled || child.retired) return
          // Stop the work first, then report: the caller must not see the
          // timeout while the process still holds the store.
          stop(onTimeout)
        }, timeoutMs)
      }
      try {
        child.proc.stdin.write(JSON.stringify({ id, op, payload: pack(payload) }) + "\n")
        void Promise.resolve(child.proc.stdin.flush()).then(
          () => {
            try {
              onDispatch?.()
            } catch {
              // An observer must not release the queue while the helper is still running.
            }
          },
          (err) => settle(() => reject(err)),
        )
      } catch (err) {
        settle(() => reject(err as Error))
      }
    })
  }

  /** Kill a process and wait (bounded) for it to be reaped so its locks are gone. */
  private async retire(child: Child): Promise<void> {
    this.invalidate(child)
    child.killedByUs = true
    if (this.child === child) this.child = undefined
    try {
      child.proc.kill("SIGKILL")
    } catch {}
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      child.proc.exited,
      new Promise((r) => {
        timer = setTimeout(r, REAP_TIMEOUT_MS)
      }),
    ])
    if (timer) clearTimeout(timer)
    liveChildren.delete(child)
  }
}
