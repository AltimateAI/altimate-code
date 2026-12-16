// altimate_change - new file
// The notice's real request wiring: the default `tenant` and `user` lookups against a stubbed `fetch`.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import type { TuiKV } from "@opencode-ai/plugin/tui"
import { loadDipprNotice, NOTICE_TIMEOUT_MS } from "../../../src/altimate/workspace/dippr-notice"
import { Telemetry } from "../../../src/altimate/telemetry"

const ORIGINAL_FETCH = globalThis.fetch
const ORIGINAL_SET_TIMEOUT = globalThis.setTimeout
const credentials = { url: "https://api.example.test", instance: "acme", apiKey: "test-key" }
const kv: Pick<TuiKV, "get"> = { get: <T>(_key: string, fallback?: T) => fallback as T }

type Reply = { status: number; body?: unknown } | { hang: true }

describe("Dippr notice requests", () => {
  let requests: { method: string; url: string; headers: Headers }[]
  let replies: Record<string, Reply>
  let trackSpy: ReturnType<typeof spyOn>

  beforeEach(() => {
    requests = []
    replies = {
      "/auth/tenant-info": {
        status: 200,
        body: {
          dipprMigration: "offered",
          dipprMigrationStatus: "not_started",
          frontendUrl: "https://acme.example.test",
        },
      },
      "/users/me": { status: 200, body: { role_title: "Owner" } },
    }
    trackSpy = spyOn(Telemetry, "track").mockImplementation(() => {})
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      requests.push({ method: init?.method ?? "GET", url, headers: new Headers(init?.headers) })
      const reply = replies[new URL(url).pathname] ?? { status: 404 }
      if ("hang" in reply) {
        return new Promise<Response>((_, reject) =>
          init?.signal?.addEventListener("abort", () =>
            reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          ),
        )
      }
      return new Response(reply.body === undefined ? "" : JSON.stringify(reply.body), {
        status: reply.status,
        headers: { "content-type": "application/json" },
      })
    }) as typeof globalThis.fetch
  })

  afterEach(() => {
    trackSpy.mockRestore()
    globalThis.fetch = ORIGINAL_FETCH
    globalThis.setTimeout = ORIGINAL_SET_TIMEOUT
  })

  test("asks tenant-info and users/me as the captured account, with its tenant header", async () => {
    const notice = await loadDipprNotice(kv, { credentials: async () => credentials })
    expect(notice?.action?.label).toBe("Migrate")
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      "GET https://api.example.test/auth/tenant-info",
      "GET https://api.example.test/users/me",
    ])
    for (const r of requests) {
      expect(r.headers.get("x-tenant")).toBe("acme")
      expect(r.headers.get("authorization")).toBe("Bearer test-key")
    }
  })

  test.each([500, 403, 401])("a %d shows nothing and reports no workspace error", async (status) => {
    replies["/auth/tenant-info"] = { status }
    expect(await loadDipprNotice(kv, { credentials: async () => credentials })).toBeUndefined()
    expect(trackSpy).not.toHaveBeenCalled()
  })

  test("a failing users/me reports nothing either", async () => {
    replies["/users/me"] = { status: 500 }
    expect(await loadDipprNotice(kv, { credentials: async () => credentials })).toBeUndefined()
    expect(trackSpy).not.toHaveBeenCalled()
  })

  test.each(["/auth/tenant-info", "/users/me"])("%s gives up after its own five-second budget", async (path) => {
    expect(NOTICE_TIMEOUT_MS).toBe(5000)
    replies[path] = { hang: true }
    const delays: number[] = []
    // Fire the request budget at once, so the hanging lookup aborts without a real five-second wait.
    globalThis.setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) => {
      delays.push(ms ?? 0)
      return ORIGINAL_SET_TIMEOUT(fn, ms === NOTICE_TIMEOUT_MS ? 0 : ms, ...rest)
    }) as typeof globalThis.setTimeout
    expect(await loadDipprNotice(kv, { credentials: async () => credentials })).toBeUndefined()
    expect(delays.filter((ms) => ms === NOTICE_TIMEOUT_MS)).toHaveLength(path === "/auth/tenant-info" ? 1 : 2)
    expect(requests.map((r) => new URL(r.url).pathname)).toEqual(
      path === "/auth/tenant-info" ? ["/auth/tenant-info"] : ["/auth/tenant-info", "/users/me"],
    )
    expect(trackSpy).not.toHaveBeenCalled()
  })
})
