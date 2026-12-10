import { afterEach, expect, test } from "bun:test"
import { Server } from "../../src/server/server"
import { Hosted } from "@opencode-ai/core/flag/hosted"
import { disposeAllInstances } from "../fixture/fixture"
import { resetDatabase } from "./db"

const previous = process.env.ALTIMATE_CODE_HOSTED
afterEach(async () => {
  if (previous === undefined) delete process.env.ALTIMATE_CODE_HOSTED
  else process.env.ALTIMATE_CODE_HOSTED = previous
  await disposeAllInstances()
  await resetDatabase()
})

for (const prefix of ["", "/api"]) {
  for (const [method, path] of [
    ["GET", "/pty"],
    ["POST", "/pty"],
    ["GET", "/pty/test/connect"],
    ["PUT", "/auth/test"],
    ["POST", "/global/upgrade"],
  ]) {
    test(`hosted rejects ${method} ${prefix}${path} before handlers`, async () => {
      process.env.ALTIMATE_CODE_HOSTED = "1"
      const response = await Server.Default().request(prefix + path, { method })
      expect(response.status).toBe(404)
      process.env.ALTIMATE_CODE_HOSTED = "0"
      expect(Hosted.blocks(method, prefix + path)).toBe(false)
    })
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
