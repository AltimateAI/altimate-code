// IMPORTANT: Set env vars BEFORE any imports from src/ directory
// xdg-basedir reads env vars at import time, so we must set these first
import os from "os"
import path from "path"
import fs from "fs/promises"
import { setTimeout as sleep } from "node:timers/promises"
import { afterAll } from "bun:test"
// altimate_change start — the workspace skill-sync leak guard at the end of this file
import { afterEach, beforeEach } from "bun:test"
// altimate_change end

// altimate_change — telemetry exposes its between-test gate reset only when this is set (see below)
process.env.ALTIMATE_TELEMETRY_TEST_HOOKS = "1"

// Set XDG env vars FIRST, before any src/ imports
const dir = path.join(os.tmpdir(), "opencode-test-data-" + process.pid)
await fs.mkdir(dir, { recursive: true })
afterAll(async () => {
  const { AppRuntime } = await import("../src/effect/app-runtime")
  await AppRuntime.dispose()

  const busy = (error: unknown) =>
    typeof error === "object" && error !== null && "code" in error && error.code === "EBUSY"
  const rm = async (left: number): Promise<void> => {
    Bun.gc(true)
    await sleep(100)
    return fs.rm(dir, { recursive: true, force: true }).catch((error) => {
      if (!busy(error)) throw error
      if (left <= 1 && process.platform !== "win32") throw error
      if (left <= 1) return
      return rm(left - 1)
    })
  }

  // Windows can keep SQLite WAL handles alive until GC finalizers run, so we
  // force GC and retry teardown to avoid flaky EBUSY in test cleanup.
  await rm(30)
})

process.env["XDG_DATA_HOME"] = path.join(dir, "share")
process.env["XDG_CACHE_HOME"] = path.join(dir, "cache")
process.env["XDG_CONFIG_HOME"] = path.join(dir, "config")
process.env["XDG_STATE_HOME"] = path.join(dir, "state")
process.env["OPENCODE_MODELS_PATH"] = path.join(import.meta.dir, "tool", "fixtures", "models-api.json")
process.env["OPENCODE_EXPERIMENTAL_EVENT_SYSTEM"] = "true"
process.env["OPENCODE_EXPERIMENTAL_WORKSPACES"] = "true"
process.env["OPENCODE_DISABLE_PROJECT_COPY_REFRESH"] = "1"
// Workspaces are on by default in the product. The suite keeps them off unless a test clears
// this, as it did while the feature was opt-in: workspace code starts background syncs that
// can outlive the test that caused them and, once its fetch stub is restored, reach the network.
process.env["ALTIMATE_DISABLE_WORKSPACE"] = "1"
// altimate_change start — the warehouse credential store falls back to Bun.secrets (the real OS
// keychain); tests must never write there. Credential-store tests inject a backend instead.
process.env["ALTIMATE_CODE_DISABLE_OS_CREDENTIAL_STORE"] = "1"
// altimate_change end
// altimate_change start — a test that writes a tool or plugin file into a config dir makes the
// app start a real `npm install` of `@opencode-ai/plugin` there, in this process and not awaited.
// It outlives the test: several pile up, starve the event loop, and the tests that run next time
// out. Tests that check the install itself clear this and inject an installer.
process.env["ALTIMATE_DISABLE_DEPENDENCY_INSTALL"] = "1"
// altimate_change end

// Set test home directory to isolate tests from user's actual home directory
// This prevents tests from picking up real user configs/skills from ~/.claude/skills
const testHome = path.join(dir, "home")
await fs.mkdir(testHome, { recursive: true })
process.env["OPENCODE_TEST_HOME"] = testHome

// Set test managed config directory to isolate tests from system managed settings
const testManagedConfigDir = path.join(dir, "managed")
process.env["OPENCODE_TEST_MANAGED_CONFIG_DIR"] = testManagedConfigDir

// Write the cache version file to prevent global/index.ts from clearing the cache
const cacheDir = path.join(dir, "cache", "opencode")
await fs.mkdir(cacheDir, { recursive: true })
await fs.writeFile(path.join(cacheDir, "version"), "14")

// Clear provider and server auth env vars to ensure clean test state
delete process.env["ANTHROPIC_API_KEY"]
delete process.env["OPENAI_API_KEY"]
delete process.env["GOOGLE_API_KEY"]
delete process.env["GOOGLE_GENERATIVE_AI_API_KEY"]
// altimate_change start — also clear Google Vertex creds and redirect gcloud ADC to an empty
// dir so a developer's Application Default Credentials (~/.config/gcloud) don't make the
// provider list non-deterministic. Without this, `config.providers()` returns a real
// google-vertex-anthropic entry whose model `variants`/`release_date` fail the generated SDK's
// response schema (httpapi-sdk 400). CI has no creds; this makes local runs match CI.
delete process.env["GOOGLE_APPLICATION_CREDENTIALS"]
delete process.env["GOOGLE_VERTEX_PROJECT"]
delete process.env["GOOGLE_VERTEX_LOCATION"]
delete process.env["GOOGLE_CLOUD_PROJECT"]
delete process.env["GCLOUD_PROJECT"]
process.env["CLOUDSDK_CONFIG"] = path.join(dir, "gcloud-empty")
// altimate_change end
delete process.env["AZURE_OPENAI_API_KEY"]
delete process.env["AWS_ACCESS_KEY_ID"]
delete process.env["AWS_PROFILE"]
delete process.env["AWS_REGION"]
delete process.env["AWS_BEARER_TOKEN_BEDROCK"]
delete process.env["OPENROUTER_API_KEY"]
delete process.env["LLM_GATEWAY_API_KEY"]
delete process.env["GROQ_API_KEY"]
delete process.env["MISTRAL_API_KEY"]
delete process.env["PERPLEXITY_API_KEY"]
delete process.env["TOGETHER_API_KEY"]
delete process.env["XAI_API_KEY"]
delete process.env["DEEPSEEK_API_KEY"]
delete process.env["FIREWORKS_API_KEY"]
delete process.env["CEREBRAS_API_KEY"]
delete process.env["SAMBANOVA_API_KEY"]
delete process.env["OPENCODE_SERVER_PASSWORD"]
delete process.env["OPENCODE_SERVER_USERNAME"]
delete process.env["OPENCODE_EXPERIMENTAL"]
delete process.env["OPENCODE_ENABLE_EXPERIMENTAL_MODELS"]
delete process.env["OTEL_EXPORTER_OTLP_ENDPOINT"]
delete process.env["OTEL_EXPORTER_OTLP_HEADERS"]
delete process.env["OTEL_RESOURCE_ATTRIBUTES"]

// Use a file-backed sqlite DB so Effect SQL services and legacy compatibility
// wrappers see the same rows during the v1.17.9 transition.
const testDb = path.join(dir, "share", "altimate-code", "opencode-local.db")
await fs.mkdir(path.dirname(testDb), { recursive: true })
process.env["OPENCODE_DB"] = testDb
process.env["OPENCODE_TEST_CORE_DB_OWNER"] = "1"

// altimate_change start — v1.17.9 merge DB owner: build the shared test DB via
// core before any legacy storage import can lazily migrate the same sqlite file.
const [{ Effect }, { Database: CoreDatabase }] = await Promise.all([
  import("effect"),
  import("@opencode-ai/core/database/database"),
])
await Effect.runPromise(
  CoreDatabase.Service.use(({ db }) => db.run("PRAGMA wal_checkpoint(FULL)")).pipe(
    Effect.provide(CoreDatabase.layerFromPath(testDb)),
    Effect.scoped,
  ),
)
// altimate_change end

// Now safe to import from src/
const { initProjectors } = await import("../src/server/projectors")

initProjectors()

// altimate_change start — fail a test that leaves a workspace skill sync running
// Every test file runs in this one process, so a skill sync a test starts and does not await
// outlives it. It then resolves its binding under the NEXT tests' credentials and fetch stubs
// (a stray lookup made create-then-rebind fail at random), or never settles at all if it reaches
// a stub that never answers, and every later `flushPendingSyncs()` then waits its full bound.
// The store is read through its process-global key rather than by importing skill-sync, so this
// preload does not change when any test first loads the workspace modules. It never waits: a
// guard that waited here shifted the timing of the following test enough to hang one.
// Syncs already running when a test starts are reported as inherited, not as that test's. One
// whose start was deferred past its own test's end still lands on the next test; the message
// says so, since telling them apart would mean tagging each sync with its owner in skill-sync.
// Both rely on tests running one at a time in this process: under same-process `test.concurrent`
// one test could be blamed for another's sync. Today's concurrent tests either spawn CLI
// subprocesses (their own globals) or never reach skill-sync.
type SkillSyncStore = { inFlight?: Map<string, Promise<unknown>> }
const runningSyncs = () => [
  ...((globalThis as unknown as Record<symbol, SkillSyncStore | undefined>)[
    Symbol.for("altimate.workspace.skill-sync.store")
  ]?.inFlight ?? []),
]
const reportedSyncs = new WeakSet<Promise<unknown>>()
let runningAtStart = new Set<Promise<unknown>>()
beforeEach(() => {
  runningAtStart = new Set(runningSyncs().map(([, sync]) => sync))
})
// Telemetry's opt-out gate is process-wide and outlives shutdown(); files share a process, so each
// test starts from a fresh launch's state. Only once a test has loaded telemetry: importing it here
// would change module load order for files that mock its dependencies.
beforeEach(() => {
  const reset = (globalThis as Record<symbol, (() => void) | undefined>)[Symbol.for("altimate.telemetry.resetGateForTest")]
  reset?.()
})
afterEach(() => {
  const left = runningSyncs().filter(([, sync]) => !reportedSyncs.has(sync))
  if (left.length === 0) return
  // Blamed once: a sync that never settles must not fail every test after this one.
  for (const [, sync] of left) reportedSyncs.add(sync)
  const dirs = (syncs: typeof left) => syncs.map(([dir]) => dir).join(", ")
  const own = left.filter(([, sync]) => !runningAtStart.has(sync))
  const inherited = left.filter(([, sync]) => runningAtStart.has(sync))
  throw new Error(
    [
      own.length > 0 &&
        `This test left ${own.length} workspace skill sync(s) running: ${dirs(own)} ` +
          "(or the test before it did, if that test's sync started after it ended).",
      inherited.length > 0 &&
        `${inherited.length} workspace skill sync(s) were already running when this test started, ` +
          `from a beforeAll, module load or an earlier test: ${dirs(inherited)}.`,
      "Await what a test starts: recordApprovedBinding(..., { awaitBackfill: true }), or " +
        "flushPendingSyncs() for a sync the code under test leaves detached. A sync that never " +
        "settles also holds every later flushPendingSyncs() for its full bound.",
    ]
      .filter(Boolean)
      .join(" "),
  )
})
// altimate_change end
