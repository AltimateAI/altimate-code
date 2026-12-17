import { afterEach, describe, expect, test } from "bun:test"
import { Log } from "../../src/util/log"
import { WorkspaceServer } from "../../src/control-plane/workspace-server/server"
import { parseSSE } from "../../src/control-plane/sse"
import { GlobalBus } from "../../src/bus/global"
import { resetDatabase } from "../fixture/db"
import { tmpdir } from "../fixture/fixture"

afterEach(async () => {
  await resetDatabase()
})

Log.init({ print: false })

describe("control-plane/workspace-server SSE", () => {
  // InstanceBootstrap (git ops, LSP init) can take 10–20s under full-suite load
  test("streams GlobalBus events and parseSSE reads them", async () => {
    await using tmp = await tmpdir({ git: true })
    const app = WorkspaceServer.App()
    const stop = new AbortController()
    const seen: unknown[] = []
    try {
      const response = await app.request("/event", {
        signal: stop.signal,
        headers: {
          "x-opencode-workspace": "wrk_test_workspace",
          "x-opencode-directory": tmp.path,
        },
      })

      expect(response.status).toBe(200)
      expect(response.body).toBeDefined()

      const done = new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          reject(new Error("timed out waiting for workspace.test event"))
        }, 20000)

        void parseSSE(response.body!, stop.signal, (event) => {
          seen.push(event)
          const next = event as { type?: string }
          if (next.type === "server.connected") {
            GlobalBus.emit("event", {
              payload: {
                type: "workspace.test",
                properties: { ok: true },
              },
            })
            return
          }
          if (next.type !== "workspace.test") return
          clearTimeout(timeout)
          resolve()
        }).catch((error: unknown) => {
          clearTimeout(timeout)
          reject(error)
        })
      })

      await done

      expect(seen.some((event) => (event as { type?: string }).type === "server.connected")).toBe(true)
      // altimate_change — the workspace SSE pipeline now stamps each forwarded event with a
      // sequence `id` (evt_…), so match on the meaningful payload (type + properties) rather than
      // an exact object that omits the server-assigned id.
      expect(
        seen.some((event) => {
          const next = event as { type?: string; properties?: unknown }
          return (
            next.type === "workspace.test" &&
            JSON.stringify(next.properties) === JSON.stringify({ ok: true })
          )
        }),
      ).toBe(true)
    } finally {
      stop.abort()
    }
  }, { timeout: 30000 })
})

// altimate_change start — workspace-serve enforces the server password and the hosted blocks
describe("control-plane/workspace-server guards", () => {
  const { Flag } = require("@opencode-ai/core/flag/flag") as typeof import("@opencode-ai/core/flag/flag")
  const previous = { password: Flag.OPENCODE_SERVER_PASSWORD, hosted: process.env.ALTIMATE_CODE_HOSTED }
  afterEach(() => {
    ;(Flag as { OPENCODE_SERVER_PASSWORD: string | undefined }).OPENCODE_SERVER_PASSWORD = previous.password
    if (previous.hosted === undefined) delete process.env.ALTIMATE_CODE_HOSTED
    else process.env.ALTIMATE_CODE_HOSTED = previous.hosted
  })

  test("a request without the server password is refused before any route runs", async () => {
    ;(Flag as { OPENCODE_SERVER_PASSWORD: string | undefined }).OPENCODE_SERVER_PASSWORD = "secret"
    const app = WorkspaceServer.App()
    const headers = { "x-opencode-workspace": "wrk_test_workspace", "x-opencode-directory": "/nonexistent" }
    expect((await app.request("/session", { headers })).status).toBe(401)
    expect((await app.request("/event", { headers })).status).toBe(401)
    expect((await app.request("/session", { method: "OPTIONS", headers })).status).not.toBe(401)
  })

  test("hosted blocks apply to workspace-serve", async () => {
    process.env.ALTIMATE_CODE_HOSTED = "1"
    const app = WorkspaceServer.App()
    // No workspace headers: without the block the workspace middleware fails the request (500);
    // the block answers 404 before it runs.
    expect((await app.request("/pty")).status).toBe(404)
    delete process.env.ALTIMATE_CODE_HOSTED
    expect((await app.request("/pty")).status).not.toBe(404)
  })
})
// altimate_change end
