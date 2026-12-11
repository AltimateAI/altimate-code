import { afterEach, expect, spyOn, test } from "bun:test"
import { Server } from "../../src/server/server"
import { Hosted } from "@opencode-ai/core/flag/hosted"
import { Instance } from "../../src/project/instance"
import { resetDatabase } from "./db"

const previous = process.env.ALTIMATE_CODE_HOSTED
afterEach(async () => {
  if (previous === undefined) delete process.env.ALTIMATE_CODE_HOSTED
  else process.env.ALTIMATE_CODE_HOSTED = previous
  await Instance.disposeAll()
  await resetDatabase()
})

for (const prefix of ["", "/api"]) {
  for (const [method, path] of [
    ["GET", "/pty"],
    ["POST", "/pty"],
    ["GET", "/pty/test/connect"],
    ["PUT", "/auth/test"],
    ["DELETE", "/auth/test"],
    ["POST", "/provider/test/oauth/authorize"],
    ["POST", "/provider/test/oauth/callback"],
    ["POST", "/mcp/test/auth"],
    ["GET", "/mcp/test/auth/callback"],
    ["DELETE", "/mcp/test/auth"],
    ["POST", "/altimate/rules/sync"],
    ["POST", "/altimate/skill/publish"],
    ["POST", "/global/upgrade"],
    ["POST", "/global/upgrade/latest"],
    ["POST", "/altimate/base/connect"],
    ["POST", "/altimate/workspace/connect"],
  ]) {
    for (const variant of [
      path,
      path.toUpperCase(),
      path.replaceAll("/", "//"),
      path + "/",
      path.replace(/([a-z])/, (char) => "%" + char.charCodeAt(0).toString(16)),
    ]) {
      test(`hosted rejects ${method} ${prefix}${variant} before handlers`, async () => {
        process.env.ALTIMATE_CODE_HOSTED = "1"
        const response = await Server.Default().request(prefix + variant, { method })
        expect(response.status).toBe(404)
        process.env.ALTIMATE_CODE_HOSTED = "0"
        expect(Hosted.blocks(method, prefix + path)).toBe(false)
      })
    }
  }
}

test("hosted removes web fallback and keeps health", async () => {
  process.env.ALTIMATE_CODE_HOSTED = "1"
  expect((await Server.Default().request("/not-an-api-route")).status).toBe(404)
  expect((await Server.Default().request("/global/health")).status).toBe(200)
})

test("ordinary server retains credential route validation", async () => {
  process.env.ALTIMATE_CODE_HOSTED = "0"
  const response = await Server.Default().request("/auth/test", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: "{}",
  })
  expect(response.status).toBe(400)
})

test("ordinary server retains PTY list and upgrade routes", async () => {
  process.env.ALTIMATE_CODE_HOSTED = "0"
  expect((await Server.Default().request("/pty")).status).toBe(200)
  const response = await Server.Default().request("/global/upgrade", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: '{"version":5}',
  })
  expect(response.status).toBe(400)
})

test.each([false, true])("hosted=%s upstream web fallback", async (hosted) => {
  process.env.ALTIMATE_CODE_HOSTED = hosted ? "1" : "0"
  const fetch = spyOn(globalThis, "fetch").mockResolvedValue(new Response("upstream web app"))
  try {
    const response = await Server.Default().request("/hosted-proxy-probe")
    expect(response.status).toBe(hosted ? 404 : 200)
    const calls = fetch.mock.calls.filter(([input]) =>
      String(input instanceof Request ? input.url : input).includes("app.altimate.ai/hosted-proxy-probe"),
    )
    expect(calls.length).toBe(hosted ? 0 : 1)
    if (!hosted) expect(await response.text()).toBe("upstream web app")
  } finally {
    fetch.mockRestore()
  }
})
