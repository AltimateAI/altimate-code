// altimate_change - new file
//
// What a failed link check reports, decided where the saved link is or isn't served (`resolveBindingOutcome`).
// The check is retried once inside the lookup (link-telemetry.test.ts covers the retry itself); here every attempt
// fails, and the question is only which row the failure leaves behind.
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import path from "node:path"
import os from "node:os"

// Global.Path.state resolves at module load, so the sandbox must exist first.
const ORIGINAL_XDG_STATE_HOME = process.env.XDG_STATE_HOME
const SANDBOX = mkdtempSync(path.join(os.tmpdir(), "link-check-stale-"))
mkdirSync(path.join(SANDBOX, "state"), { recursive: true })
process.env.XDG_STATE_HOME = path.join(SANDBOX, "state")

const { AltimateApi } = await import("../../../src/altimate/api/client")
const { Telemetry } = await import("../../../src/altimate/telemetry")
const { recordApprovedBinding, resolveBindingOutcome, expireValidationForTests } = await import(
  "../../../src/altimate/workspace/state"
)

type Creds = Awaited<ReturnType<typeof AltimateApi.getCredentials>>
type Event = import("../../../src/altimate/telemetry").Telemetry.Event
const originalIsConfigured = AltimateApi.isConfigured
const originalGetCreds = AltimateApi.getCredentials
;(AltimateApi as unknown as { isConfigured: () => Promise<boolean> }).isConfigured = async () => true
;(AltimateApi as unknown as { getCredentials: () => Promise<Creds> }).getCredentials = async () =>
  ({ altimateInstanceName: "acme", altimateUrl: "https://api.example.com", altimateApiKey: "key-a" }) as Creds

const originalFetch = globalThis.fetch
let lookups = 0
let events: Event[]
let trackSpy: ReturnType<typeof spyOn>
let projectDir = ""

beforeEach(() => {
  lookups = 0
  events = []
  projectDir = mkdtempSync(path.join(SANDBOX, "proj-"))
  trackSpy = spyOn(Telemetry, "track").mockImplementation((e) => {
    events.push(e)
  })
  // Every link check fails before any answer, retry included. Anything else answers an empty 200.
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    if (/\/datamate-project-bindings\/by-(remote|path)/.test(url)) {
      lookups++
      throw new TypeError("fetch failed")
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } })
  }) as typeof fetch
})

afterEach(() => {
  trackSpy.mockRestore()
  globalThis.fetch = originalFetch
})

afterAll(() => {
  ;(AltimateApi as unknown as { isConfigured: typeof originalIsConfigured }).isConfigured = originalIsConfigured
  ;(AltimateApi as unknown as { getCredentials: typeof originalGetCreds }).getCredentials = originalGetCreds
  if (ORIGINAL_XDG_STATE_HOME === undefined) delete process.env.XDG_STATE_HOME
  else process.env.XDG_STATE_HOME = ORIGINAL_XDG_STATE_HOME
  rmSync(SANDBOX, { recursive: true, force: true })
})

const of = (type: string) => events.filter((e) => e.type === type) as any[]

describe("a link check that fails after its retry", () => {
  test("with a saved link: the link is served as stale and the failure is a fallback, not an API error", async () => {
    await recordApprovedBinding(
      projectDir,
      { datamateId: 42, datamateName: "Growth", repoRemote: null, projectPath: projectDir, linkedAt: Date.now() },
      { seed: false, awaitBackfill: true },
    )
    expireValidationForTests(projectDir) // past the revalidation window, so the server is asked
    events = []

    const outcome = await resolveBindingOutcome(projectDir)
    expect(outcome).toEqual(expect.objectContaining({ status: "bound", stale: true }))
    if (outcome.status === "bound") expect(outcome.binding.datamateId).toBe(42)
    expect(lookups).toBe(2)
    expect(of("workspace_api_error")).toHaveLength(0)
    expect(of("workspace_link_check_stale")).toEqual([
      expect.objectContaining({ endpoint: "GET /datamate-project-bindings/by-path", status_class: "network" }),
    ])
  })

  test("with no saved link: nothing is served and the failure is still workspace_api_error", async () => {
    const outcome = await resolveBindingOutcome(projectDir)
    expect(outcome).toEqual({ status: "unknown" })
    expect(lookups).toBe(2)
    expect(of("workspace_link_check_stale")).toHaveLength(0)
    expect(of("workspace_api_error")).toEqual([
      expect.objectContaining({ endpoint: "GET /datamate-project-bindings/by-path", status_class: "network" }),
    ])
  })
})
