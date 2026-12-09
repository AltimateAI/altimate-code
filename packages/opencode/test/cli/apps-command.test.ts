import { expect, spyOn, test } from "bun:test"
import path from "node:path"
import fs from "node:fs/promises"
import os from "node:os"
import * as prompts from "@clack/prompts"
import { checkConnectArgs, configuredOAuth, ConnectCommand, fail, pickApp, printApps } from "../../src/cli/cmd/apps"
import { tmpdir } from "../fixture/fixture"
import * as Dippr from "../../src/altimate/dippr/apps"

/** Runs fn with stdout and stderr captured; returns both and the exit code fn set, then resets it. */
function capture(fn: () => void): { stdout: string; stderr: string; exitCode: number | undefined } {
  const out: string[] = []
  const err: string[] = []
  const log = console.log
  const write = process.stderr.write
  console.log = (v: unknown = "") => out.push(String(v))
  process.stderr.write = ((chunk: string | Uint8Array) => (err.push(String(chunk)), true)) as typeof write
  const before = process.exitCode
  process.exitCode = 0
  try {
    fn()
    return { stdout: out.join("\n"), stderr: err.join(""), exitCode: Number(process.exitCode) }
  } finally {
    console.log = log
    process.stderr.write = write
    process.exitCode = before
  }
}

const captureJson = (fn: () => void) => {
  const r = capture(fn)
  expect(r.exitCode).toBe(1)
  return JSON.parse(r.stdout) as Record<string, unknown>
}

const linear = {
  id: "linear",
  name: "Linear",
  state: "available",
  connection_status: "not_connected",
  sign_in_methods: ["oauth", "api_key"],
}
const notion = { id: "notion", name: "Notion", state: "available", sign_in_methods: ["oauth"] }
const lister = { list: async () => [linear, notion] }

test("apps list shows each app's sign-in methods", () => {
  expect(capture(() => printApps([linear])).stdout).toContain("oauth / api_key")
})

test("apps list marks reconnect_needed rather than the app's state", () => {
  const app = { id: "jira", name: "Jira", state: "connected", connection_status: "reconnect_needed" }
  const line = capture(() => printApps([app])).stdout
  expect(line).toContain("reconnect_needed")
})

test("the picker asks how to sign in when the app offers several methods, default first", async () => {
  const select = spyOn(prompts, "select")
  select.mockResolvedValueOnce("linear").mockResolvedValueOnce("api_key")
  try {
    expect(await pickApp(lister)).toEqual({ id: "linear", method: "api_key" })
    expect(select).toHaveBeenCalledTimes(2)
    const second = select.mock.calls[1][0] as { initialValue?: unknown; options: Array<{ value: unknown }> }
    expect(second.initialValue).toBe("oauth")
    expect(second.options.map((o) => o.value)).toEqual(["oauth", "api_key"])
  } finally {
    select.mockRestore()
  }
})

test("the picker does not ask for a method when one was given or the app has only one", async () => {
  const select = spyOn(prompts, "select")
  select.mockResolvedValueOnce("linear").mockResolvedValueOnce("notion")
  try {
    expect(await pickApp(lister, "oauth")).toEqual({ id: "linear", method: "oauth" })
    expect(await pickApp(lister)).toEqual({ id: "notion", method: undefined })
    expect(select).toHaveBeenCalledTimes(2)
  } finally {
    select.mockRestore()
  }
})

test("the picker offers reconnect_needed as Reconnect, and leaves out connected and request-only apps", async () => {
  const apps = [
    { id: "jira", name: "Jira", state: "connected", connection_status: "reconnect_needed" },
    { id: "github", name: "GitHub", state: "available", connection_status: "connected" },
    { id: "slack", name: "Slack", state: "request_access" },
    { id: "drive", name: "Drive", state: "requested" },
    { id: "box", name: "Box", state: "blocked" },
    { id: "sheets", name: "Sheets", state: "approved" },
  ]
  const select = spyOn(prompts, "select")
  select.mockResolvedValueOnce("jira")
  try {
    expect(await pickApp({ list: async () => apps })).toEqual({ id: "jira", method: undefined })
    const first = select.mock.calls[0][0] as { options: Array<{ value: unknown; hint?: string }> }
    expect(first.options.map((o) => [o.value, o.hint])).toEqual([
      ["jira", "Reconnect"],
      ["sheets", "approved"],
    ])
  } finally {
    select.mockRestore()
  }
})

test("with nothing to connect the picker says so without claiming everything is connected", async () => {
  const select = spyOn(prompts, "select")
  const outLines: string[] = []
  const log = console.log
  console.log = (v: unknown = "") => outLines.push(String(v))
  try {
    const result = await pickApp({ list: async () => [{ id: "box", name: "Box", state: "blocked" }] })
    console.log = log
    expect(result).toBeUndefined()
    expect(select).not.toHaveBeenCalled()
    expect(outLines.join("\n")).toContain("No app is left that you can connect")
  } finally {
    console.log = log
    select.mockRestore()
  }
})

test("connect refuses without an app when there is no terminal, or with --json", () => {
  expect(() => checkConnectArgs(undefined, false, false)).toThrow("apps connect <app>")
  expect(() => checkConnectArgs(undefined, true, true)).toThrow("Name the app to connect")
  expect(() => checkConnectArgs(undefined, false, true)).not.toThrow()
  expect(() => checkConnectArgs("linear", false, false)).not.toThrow()
})

test("apps connect with no app and no terminal refuses before Dippr is contacted", async () => {
  const config = spyOn(Dippr, "config")
  const isTTY = process.stdin.isTTY
  process.stdin.isTTY = false
  const err: string[] = []
  const write = process.stderr.write
  const before = process.exitCode
  try {
    process.stderr.write = ((chunk: string | Uint8Array) => (err.push(String(chunk)), true)) as typeof write
    process.exitCode = 0
    await ConnectCommand.handler({ json: false, _: [], $0: "" } as never)
    expect(process.exitCode).toBe(1)
    expect(err.join("")).toContain("No terminal to choose an app in")
    expect(config).not.toHaveBeenCalled()
  } finally {
    process.stderr.write = write
    process.exitCode = before
    process.stdin.isTTY = isTTY
    config.mockRestore()
  }
})

test("apps commands look up the configured oauth client of a stored sign-in", async () => {
  const config = spyOn(Dippr, "config").mockResolvedValue(undefined)
  const err: string[] = []
  const write = process.stderr.write
  const before = process.exitCode
  try {
    process.stderr.write = ((chunk: string | Uint8Array) => (err.push(String(chunk)), true)) as typeof write
    await ConnectCommand.handler({ app: "linear", json: false, _: [], $0: "" } as never)
    expect(config).toHaveBeenCalledTimes(1)
    expect(config.mock.calls[0][2]).toBe(configuredOAuth)
    expect(err.join("")).toContain("Dippr is not configured")
  } finally {
    process.stderr.write = write
    process.exitCode = before
    config.mockRestore()
  }
})

test("the configured oauth block of the matching MCP server is what a stored sign-in refreshes with", async () => {
  await using dir = await tmpdir({
    config: {
      mcp: {
        dippr: {
          type: "remote",
          url: "https://acme.dippr.ai/mcp",
          oauth: { clientId: "pre-registered", clientSecret: "{env:DIPPR_TEST_CLIENT_SECRET}" },
        },
        other: { type: "remote", url: "https://other.example.com/mcp" },
      },
    } as never,
  })
  process.env.DIPPR_TEST_CLIENT_SECRET = "secret-from-env"
  try {
    expect(await configuredOAuth("dippr", "https://acme.dippr.ai/mcp/", dir.path)).toEqual({
      clientId: "pre-registered",
      clientSecret: "secret-from-env",
      scope: undefined,
      callbackPort: undefined,
      redirectUri: undefined,
    })
    expect(await configuredOAuth("other", "https://other.example.com/mcp", dir.path)).toEqual({})
    expect(await configuredOAuth("missing", "https://acme.dippr.ai/mcp", dir.path)).toEqual({})
    // Tokens stored for another URL under the same name never get this server's client secret.
    expect(await configuredOAuth("dippr", "https://old.dippr.ai/mcp", dir.path)).toEqual({})
  } finally {
    delete process.env.DIPPR_TEST_CLIENT_SECRET
  }
})

test("an `apps` run is recorded as the apps command, not the TUI", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "apps-cli-"))
  try {
    const cli = path.join(import.meta.dir, "../../src/index.ts")
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      OPENCODE_TEST_HOME: home,
      HOME: home,
      XDG_DATA_HOME: path.join(home, "data"),
      XDG_CONFIG_HOME: path.join(home, "config"),
      XDG_STATE_HOME: path.join(home, "state"),
      XDG_CACHE_HOME: path.join(home, "cache"),
      ALTIMATE_TELEMETRY_DISABLED: "true",
    }
    delete env.DIPPR_MCP_URL
    delete env.DIPPR_API_KEY
    const p = Bun.spawnSync([process.execPath, "run", cli, "apps", "list", "--json"], { env, cwd: home })
    expect(p.exitCode).toBe(1)
    expect(JSON.parse(p.stdout.toString()).message).toBe(Dippr.NOT_CONFIGURED)
    const logs = await Array.fromAsync(new Bun.Glob("data/**/*.log").scan({ cwd: home, absolute: true }))
    const text = (await Promise.all(logs.map((f) => Bun.file(f).text()))).join("\n")
    expect(text).toMatch(/altimate-code started.* command=apps /)
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
}, 60_000)

/** Every file under `root` with its contents, to show a run wrote nothing there. */
async function tree(root: string): Promise<Record<string, string>> {
  const files = await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: root, dot: true }))
  return Object.fromEntries(
    await Promise.all(files.sort().map(async (f) => [f, await Bun.file(path.join(root, f)).text()])),
  )
}

test("`apps list` with a stored sign-in reads the oauth client without loading the project: nothing is written", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "apps-cli-"))
  // A Dippr stand-in that rejects the stored access token, so the SDK refreshes it at the default
  // token endpoint with the configured client: what reaches each endpoint shows which credential and
  // which oauth client the run used.
  const seen: { bearer?: string | null; refresh?: Record<string, string> } = {}
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url)
      if (req.method === "POST" && pathname === "/mcp") {
        seen.bearer = req.headers.get("authorization")
        return new Response("unauthorized", { status: 401, headers: { "www-authenticate": "Bearer" } })
      }
      if (req.method === "POST" && pathname === "/token") {
        seen.refresh = Object.fromEntries(new URLSearchParams(await req.text()))
        return Response.json({ error: "invalid_grant" }, { status: 400 })
      }
      return new Response("not found", { status: 404 })
    },
  })
  try {
    const mcpUrl = `http://127.0.0.1:${server.port}/mcp`
    const project = path.join(home, "project")
    const configDir = path.join(home, "config", "altimate-code")
    await fs.mkdir(path.join(project, ".opencode"), { recursive: true })
    await fs.mkdir(configDir, { recursive: true })
    await Bun.write(
      path.join(project, ".opencode", "opencode.json"),
      JSON.stringify({ mcp: { dippr: { type: "remote", url: mcpUrl, oauth: { clientId: "pre-registered" } } } }),
    )
    const dataDir = path.join(home, "data", "altimate-code")
    await fs.mkdir(dataDir, { recursive: true })
    await Bun.write(
      path.join(dataDir, "mcp-auth.json"),
      JSON.stringify({
        dippr: { serverUrl: mcpUrl, tokens: { accessToken: "person-oauth-token", refreshToken: "person-refresh" } },
      }),
    )
    const before = { project: await tree(project), config: await tree(configDir) }
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      OPENCODE_TEST_HOME: home,
      HOME: home,
      XDG_DATA_HOME: path.join(home, "data"),
      XDG_CONFIG_HOME: path.join(home, "config"),
      XDG_STATE_HOME: path.join(home, "state"),
      XDG_CACHE_HOME: path.join(home, "cache"),
      ALTIMATE_TELEMETRY_DISABLED: "true",
      DIPPR_MCP_URL: mcpUrl,
    }
    delete env.DIPPR_API_KEY
    const cli = path.join(import.meta.dir, "../../src/index.ts")
    // Asynchronous, so the stand-in server keeps answering while the CLI runs.
    const p = Bun.spawn([process.execPath, "run", cli, "apps", "list", "--json"], { env, cwd: project, stdout: "pipe" })
    const stdout = await new Response(p.stdout).text()
    expect(await p.exited).toBe(1)
    const message = JSON.parse(stdout).message
    expect(message).not.toBe(Dippr.NOT_CONFIGURED)
    expect(message).not.toMatch(/no MCP sign-in for that URL/)
    // The stored sign-in was the credential, and its refresh used the client from the project config.
    expect(seen.bearer).toBe("Bearer person-oauth-token")
    expect(seen.refresh).toMatchObject({
      grant_type: "refresh_token",
      refresh_token: "person-refresh",
      client_id: "pre-registered",
    })
    expect(await tree(project)).toEqual(before.project)
    expect(await tree(configDir)).toEqual(before.config)
  } finally {
    server.stop(true)
    await fs.rm(home, { recursive: true, force: true })
  }
}, 60_000)

test("a config file that cannot be read names the file when a stored sign-in needs its oauth client", async () => {
  await using dir = await tmpdir()
  await Bun.write(path.join(dir.path, "opencode.json"), "{ not json")
  await expect(configuredOAuth("dippr", "https://acme.dippr.ai/mcp", dir.path)).rejects.toThrow(
    `altimate-code's config ${path.join(dir.path, "opencode.json")} could not be read`,
  )
})

test("the oauth block is merged across config files as the loader merges them", async () => {
  await using dir = await tmpdir({
    config: {
      mcp: {
        dippr: { type: "remote", url: "https://acme.dippr.ai/mcp", oauth: { clientId: "project", clientSecret: "s" } },
      },
    } as never,
  })
  await fs.mkdir(path.join(dir.path, ".opencode"))
  await Bun.write(
    path.join(dir.path, ".opencode", "opencode.json"),
    JSON.stringify({
      mcp: {
        dippr: { type: "remote", url: "https://acme.dippr.ai/mcp", oauth: { clientId: "dot-opencode", scope: "read" } },
      },
    }),
  )
  // `.opencode/` is merged after the project file, field by field.
  expect(await configuredOAuth("dippr", "https://acme.dippr.ai/mcp", dir.path)).toEqual({
    clientId: "dot-opencode",
    clientSecret: "s",
    scope: "read",
    callbackPort: undefined,
    redirectUri: undefined,
  })
})

const keyRefusal = () =>
  new Dippr.Refusal(
    "Connecting an app needs you signed in as yourself, not an API key.",
    "precondition",
    "sign in to Dippr as yourself, then try again",
    "an API key cannot connect an app or ask for or withdraw access; a signed-in person must",
  )

test("an API-key refusal keeps Dippr's next step and adds how to sign in as yourself", () => {
  const out = captureJson(() => fail(keyRefusal(), true))
  expect(out).toEqual({
    status: "failed",
    code: "precondition",
    message: "Connecting an app needs you signed in as yourself, not an API key.",
    next_action: "sign in to Dippr as yourself, then try again",
    hint: Dippr.API_KEY_HINT,
  })
  expect(Dippr.API_KEY_HINT).toContain("altimate-code mcp auth")
  expect(Dippr.API_KEY_HINT).toContain("altimate-code mcp add --type remote")
})

test("any other refusal keeps Dippr's own next step and gets no API-key hint", () => {
  const out = captureJson(() =>
    fail(new Dippr.Refusal("Linear is turned off for you", "connector_off", "ask a workspace admin"), true),
  )
  expect(out.next_action).toBe("ask a workspace admin")
  expect(out.hint).toBeUndefined()
})

test("in text mode the error and its next steps all go to stderr, nothing to stdout", () => {
  const r = capture(() => fail(keyRefusal()))
  expect(r.exitCode).toBe(1)
  expect(r.stdout).toBe("")
  expect(r.stderr).toContain("not an API key")
  expect(r.stderr).toContain("Next: sign in to Dippr as yourself")
  expect(r.stderr).toContain("altimate-code mcp auth")
})

test("Dippr not configured is a plain failure", () => {
  const out = captureJson(() => fail(new Error(Dippr.NOT_CONFIGURED), true))
  expect(out).toEqual({ status: "failed", message: Dippr.NOT_CONFIGURED })
})
