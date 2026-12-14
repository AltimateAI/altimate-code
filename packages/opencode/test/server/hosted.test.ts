import { afterEach, expect, spyOn, test } from "bun:test"
import { Server } from "../../src/server/server"
import { Hosted } from "@opencode-ai/core/flag/hosted"
import { OpenApi } from "effect/unstable/httpapi"
import { OpenCodeHttpApi } from "../../src/server/routes/instance/httpapi/api"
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
    ["PATCH", "/config"],
    ["PATCH", "/global/config"],
    ["POST", "/pty"],
    ["GET", "/pty/test/connect"],
    ["PUT", "/auth/test"],
    ["DELETE", "/auth/test"],
    ["POST", "/provider/test/oauth/authorize"],
    ["POST", "/provider/test/oauth/callback"],
    ["POST", "/mcp"],
    ["POST", "/altimate/mcp/reload-datamate"],
    ["PATCH", "/credential/test"],
    ["DELETE", "/credential/test"],
    ["POST", "/integration/test/connect/key"],
    ["POST", "/integration/test/connect/oauth"],
    ["POST", "/integration/attempt/test/complete"],
    ["DELETE", "/integration/attempt/test"],
    ["POST", "/experimental/console/switch"],
    ["POST", "/experimental/workspace"],
    ["POST", "/experimental/workspace/warp"],
    ["DELETE", "/experimental/workspace/test"],
    ["POST", "/experimental/control-plane/move-session"],
    ["POST", "/sync/start"],
    ["POST", "/sync/steal"],
    ["POST", "/mcp/test/connect"],
    ["POST", "/mcp/test/disconnect"],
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
        expect(Hosted.blocks(method, prefix + variant)).toBe(true)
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

test("hosted mDNS warning identifies the profile on a non-loopback listener", async () => {
  const print = process.env.ALTIMATE_PRINT_LOGS
  process.env.ALTIMATE_PRINT_LOGS = "1"
  process.env.ALTIMATE_CODE_HOSTED = "1"
  const output: string[] = []
  const stderr = spyOn(process.stderr, "write").mockImplementation((chunk: any) => {
    output.push(String(chunk))
    return true
  })
  try {
    const listener = await Server.listen({ hostname: "0.0.0.0", port: 0, mdns: true })
    try {
      expect(output.join("\n")).toContain("hosted mode disables mDNS")
      expect(output.join("\n")).not.toContain("hostname is loopback")
    } finally {
      await listener.stop(true)
    }
  } finally {
    stderr.mockRestore()
    if (print === undefined) delete process.env.ALTIMATE_PRINT_LOGS
    else process.env.ALTIMATE_PRINT_LOGS = print
  }
})

for (const path of ["/config", "/global/config", "/api/config", "/api/global/config"]) {
  test(`hosted config preflight reaches CORS: ${path}`, async () => {
    process.env.ALTIMATE_CODE_HOSTED = "1"
    const response = await Server.Default().request(path, {
      method: "OPTIONS",
      headers: { origin: "http://localhost:3000", "access-control-request-method": "GET", "access-control-request-headers": "Authorization" },
    })
    expect(response.status).toBe(204)
    expect(response.headers.get("access-control-allow-headers")).toContain("Authorization")
  })
}

// Write routes a hosted server keeps, across both routers (Hono, and the Effect HttpApi that `/api/*`
// and several bridged paths are forwarded to). Each one was reviewed: it acts only inside the agent's
// own sessions and project, which bash can already reach. A new write route must be blocked in
// `Hosted.blocks` or added here after the same review.
const hostedAllowedWrites = new Set([
  "DELETE /api/permission/saved/:id",
  "DELETE /experimental/project/:projectID/copy",
  "DELETE /experimental/worktree",
  "DELETE /session/:sessionID",
  "DELETE /session/:sessionID/message/:messageID",
  "DELETE /session/:sessionID/message/:messageID/part/:partID",
  "DELETE /session/:sessionID/share",
  "PATCH /project/:projectID",
  "PATCH /session/:sessionID",
  "PATCH /session/:sessionID/message/:messageID/part/:partID",
  "POST /altimate/prompt/enhance",
  "POST /api/session",
  "POST /api/session/:sessionID/compact",
  "POST /api/session/:sessionID/permission/:requestID/reply",
  "POST /api/session/:sessionID/prompt",
  "POST /api/session/:sessionID/question/:requestID/reject",
  "POST /api/session/:sessionID/question/:requestID/reply",
  "POST /api/session/:sessionID/wait",
  "POST /experimental/project/:projectID/copy",
  "POST /experimental/project/:projectID/copy/generate-name",
  "POST /experimental/project/:projectID/copy/refresh",
  "POST /experimental/session/:sessionID/background",
  "POST /experimental/worktree",
  "POST /experimental/worktree/reset",
  "POST /global/dispose",
  "POST /instance/dispose",
  "POST /log",
  "POST /permission/:requestID/reply",
  "POST /project/git/init",
  "POST /question/:requestID/reject",
  "POST /question/:requestID/reply",
  "POST /rule-proposal/:id/reply",
  "POST /rule-proposal/renderer",
  "POST /session",
  "POST /session/:sessionID/abort",
  "POST /session/:sessionID/command",
  "POST /session/:sessionID/fork",
  "POST /session/:sessionID/init",
  "POST /session/:sessionID/message",
  "POST /session/:sessionID/permissions/:permissionID",
  "POST /session/:sessionID/prompt_async",
  "POST /session/:sessionID/revert",
  "POST /session/:sessionID/share",
  "POST /session/:sessionID/shell",
  "POST /session/:sessionID/summarize",
  "POST /session/:sessionID/unrevert",
  "POST /tui/append-prompt",
  "POST /tui/clear-prompt",
  "POST /tui/control/response",
  "POST /tui/execute-command",
  "POST /tui/open-help",
  "POST /tui/open-models",
  "POST /tui/open-sessions",
  "POST /tui/open-themes",
  "POST /tui/publish",
  "POST /tui/select-session",
  "POST /tui/show-toast",
  "POST /tui/submit-prompt",
  "POST /vcs/apply",
])

const writeMethods = ["POST", "PUT", "PATCH", "DELETE"]

// Hono catch-alls (`.all`) accept writes too. Each one below only forwards to the Effect HttpApi,
// whose routes are inventoried from its own definition, or serves the web UI (hosted returns 404).
const reviewedCatchAlls = new Set([
  "/*",
  "/api/*",
  "/experimental/control-plane/move-session",
  "/experimental/project/:projectID/copy",
  "/experimental/project/:projectID/copy/*",
  "/experimental/workspace",
  "/experimental/workspace/*",
  "/project/:projectID/directories",
  "/sync/*",
])

/** Every write route either router registers, as `METHOD /path/:param`. */
function registeredWrites(): Set<string> {
  const hono = (Server.Default() as unknown as { routes: { method: string; path: string }[] }).routes
    .filter((route) => writeMethods.includes(route.method))
    .map((route) => `${route.method} ${route.path}`)
  const spec = OpenApi.fromApi(OpenCodeHttpApi) as { paths: Record<string, Record<string, unknown>> }
  const effect = Object.entries(spec.paths).flatMap(([path, operations]) =>
    Object.keys(operations)
      .map((method) => method.toUpperCase())
      .filter((method) => writeMethods.includes(method))
      .map((method) => `${method} ${path.replace(/\{([^}]+)\}/g, ":$1")}`),
  )
  return new Set([...hono, ...effect])
}

const blocked = (route: string) => {
  const [method, path] = route.split(" ")
  return Hosted.blocks(method, path.replace(/:[^/]+/g, "test"))
}

test("every hosted write route, in both routers, is either blocked or reviewed as allowed", () => {
  process.env.ALTIMATE_CODE_HOSTED = "1"
  const routes = registeredWrites()
  // Both routers contribute: the Effect HttpApi alone has routes such as the credential ones.
  expect(routes.has("PATCH /api/credential/:credentialID")).toBe(true)
  expect(routes.has("POST /altimate/rules/sync")).toBe(true)
  expect([...routes].filter((route) => !hostedAllowedWrites.has(route) && !blocked(route))).toEqual([])
  expect([...hostedAllowedWrites].filter((route) => !routes.has(route))).toEqual([])
  expect([...hostedAllowedWrites].filter(blocked)).toEqual([])
})

test("every Hono catch-all route is a reviewed forwarder", () => {
  const catchAlls = new Set(
    (Server.Default() as unknown as { routes: { method: string; path: string }[] }).routes
      .filter((route) => route.method === "ALL")
      .map((route) => route.path),
  )
  expect([...catchAlls].filter((path) => !reviewedCatchAlls.has(path))).toEqual([])
  expect([...reviewedCatchAlls].filter((path) => !catchAlls.has(path))).toEqual([])
})
