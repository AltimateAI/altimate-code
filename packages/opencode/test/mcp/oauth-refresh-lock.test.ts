import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { makeRuntime } from "../../src/effect/run-service"
import { McpAuth } from "../../src/mcp/auth"
import { McpOAuthProvider } from "../../src/mcp/oauth-provider"

// The real McpAuth store and lock. The test preload points XDG_* at a temp folder, so the auth
// file and its locks are written there, never under the real HOME.
const store = await makeRuntime(McpAuth.Service, McpAuth.defaultLayer).runPromise((svc) => Effect.succeed(svc))
const run = <A>(effect: Effect.Effect<A>) => Effect.runPromise(effect)

/**
 * A fake authorization server that rotates refresh tokens and, like a server that detects reuse,
 * revokes the whole family when a used refresh token comes back.
 */
function fakeServer(
  opts: { delayMs?: number; fail?: number; current?: string; beforeReply?: () => Promise<void> } = {},
) {
  const state = {
    refreshCalls: 0,
    discoveryCalls: 0,
    current: opts.current ?? "r0",
    used: new Set<string>(),
    revoked: false,
    n: 0,
  }
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url)
      const base = url.origin
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
        state.discoveryCalls++
        return Response.json({ resource: `${base}/mcp`, authorization_servers: [base] })
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        state.discoveryCalls++
        return Response.json({
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          scopes_supported: ["read", "offline_access"],
        })
      }
      if (url.pathname === "/token" && request.method === "POST") {
        const form = new URLSearchParams(await request.text())
        state.refreshCalls++
        if (opts.delayMs) await Bun.sleep(opts.delayMs)
        await opts.beforeReply?.()
        if (opts.fail) return Response.json({ error: "server_error" }, { status: opts.fail })
        const presented = form.get("refresh_token") ?? ""
        if (state.revoked || presented !== state.current) {
          if (state.used.has(presented)) state.revoked = true
          return Response.json(
            { error: "invalid_grant", error_description: "refresh token is not valid" },
            { status: 400 },
          )
        }
        state.used.add(presented)
        state.n++
        state.current = `r${state.n}`
        return Response.json({
          access_token: `a${state.n}`,
          token_type: "Bearer",
          expires_in: 900,
          refresh_token: state.current,
        })
      }
      return new Response("not found", { status: 404 })
    },
  })
  const mcpUrl = `http://127.0.0.1:${server.port}/mcp`
  return { state, mcpUrl, stop: () => server.stop(true) }
}

const servers: Array<{ stop: () => void }> = []
afterEach(() => {
  for (const s of servers.splice(0)) s.stop()
})

let seq = 0
/** A fresh server name holding the given tokens and a registered client, for `mcpUrl`. */
async function seed(mcpUrl: string, tokens: McpAuth.Tokens) {
  const name = `refresh-${process.pid}-${++seq}`
  await run(store.set(name, { tokens, clientInfo: { clientId: "client" } }, mcpUrl))
  return name
}

const expired = (): McpAuth.Tokens => ({ accessToken: "a0", refreshToken: "r0", expiresAt: Date.now() / 1000 - 10 })

/** `store` with a count of `withRefreshLock` calls. */
function counted() {
  const locks = { count: 0 }
  const auth: McpAuth.Interface = {
    ...store,
    withRefreshLock: (name, body) => {
      locks.count++
      return store.withRefreshLock(name, body)
    },
  }
  return { auth, locks }
}

const provider = (name: string, mcpUrl: string, auth: McpAuth.Interface = store) =>
  new McpOAuthProvider(name, mcpUrl, {}, { onRedirect: () => {} }, auth)

describe("McpOAuthProvider.tokens refreshes an expiring token under a lock", () => {
  test("two providers refreshing the same expired token make one refresh and both get the new token", async () => {
    const fake = fakeServer({ delayMs: 150 })
    servers.push(fake)
    const name = await seed(fake.mcpUrl, expired())
    const [a, b] = await Promise.all([provider(name, fake.mcpUrl).tokens(), provider(name, fake.mcpUrl).tokens()])
    expect(fake.state.refreshCalls).toBe(1)
    expect(fake.state.revoked).toBe(false)
    expect(a?.access_token).toBe("a1")
    expect(b?.access_token).toBe("a1")
    expect((await run(store.get(name)))?.tokens?.refreshToken).toBe("r1")
  })

  test("a token that is not near expiry is handed out with no lock and no request", async () => {
    const fake = fakeServer()
    servers.push(fake)
    const name = await seed(fake.mcpUrl, { accessToken: "a0", refreshToken: "r0", expiresAt: Date.now() / 1000 + 600 })
    const { auth, locks } = counted()
    const tokens = await provider(name, fake.mcpUrl, auth).tokens()
    expect(tokens?.access_token).toBe("a0")
    expect(locks.count).toBe(0)
    expect(fake.state.refreshCalls + fake.state.discoveryCalls).toBe(0)
  })

  test("a provider that waited for the lock uses the tokens another process saved, with no request", async () => {
    const fake = fakeServer()
    servers.push(fake)
    const name = await seed(fake.mcpUrl, expired())
    let pending: Promise<unknown> | undefined
    await run(
      store.withRefreshLock(name, async () => {
        pending = provider(name, fake.mcpUrl).tokens()
        await Bun.sleep(150)
        await run(
          store.updateTokens(
            name,
            { accessToken: "other", refreshToken: "r9", expiresAt: Date.now() / 1000 + 900 },
            fake.mcpUrl,
          ),
        )
      }),
    )
    const tokens = (await pending) as { access_token: string } | undefined
    expect(tokens?.access_token).toBe("other")
    expect(fake.state.refreshCalls).toBe(0)
  })

  test("a refused refresh token is cleared and no tokens are handed out", async () => {
    const fake = fakeServer({ current: "not-r0" })
    servers.push(fake)
    const name = await seed(fake.mcpUrl, expired())
    expect(await provider(name, fake.mcpUrl).tokens()).toBeUndefined()
    expect(fake.state.refreshCalls).toBe(1)
    expect((await run(store.get(name)))?.tokens).toBeUndefined()
  })

  test("a refused refresh token is not cleared once another process saved newer tokens", async () => {
    let name = ""
    let url = ""
    const fake = fakeServer({
      current: "not-r0",
      beforeReply: () =>
        run(
          store.updateTokens(
            name,
            { accessToken: "newer", refreshToken: "r7", expiresAt: Date.now() / 1000 + 900 },
            url,
          ),
        ),
    })
    servers.push(fake)
    url = fake.mcpUrl
    name = await seed(fake.mcpUrl, expired())
    const tokens = await provider(name, fake.mcpUrl).tokens()
    expect(tokens?.access_token).toBe("newer")
    expect((await run(store.get(name)))?.tokens?.refreshToken).toBe("r7")
  })

  test("a refused refresh token is not cleared once another process saved newer tokens with the same refresh token", async () => {
    let name = ""
    let url = ""
    const fake = fakeServer({
      current: "not-r0",
      beforeReply: () =>
        run(
          store.updateTokens(
            name,
            { accessToken: "newer", refreshToken: "r0", expiresAt: Date.now() / 1000 + 900 },
            url,
          ),
        ),
    })
    servers.push(fake)
    url = fake.mcpUrl
    name = await seed(fake.mcpUrl, expired())
    const tokens = await provider(name, fake.mcpUrl).tokens()
    expect(tokens?.access_token).toBe("newer")
    expect((await run(store.get(name)))?.tokens?.accessToken).toBe("newer")
  })

  test("a refresh response without a scope keeps the stored scope", async () => {
    const fake = fakeServer()
    servers.push(fake)
    const name = await seed(fake.mcpUrl, { ...expired(), scope: "read offline_access" })
    const tokens = await provider(name, fake.mcpUrl).tokens()
    expect(tokens?.access_token).toBe("a1")
    expect(tokens?.scope).toBe("read offline_access")
    expect((await run(store.get(name)))?.tokens?.scope).toBe("read offline_access")
  })

  test("a server error leaves the stored tokens as they are", async () => {
    const fake = fakeServer({ fail: 500 })
    servers.push(fake)
    const name = await seed(fake.mcpUrl, expired())
    const tokens = await provider(name, fake.mcpUrl).tokens()
    expect(tokens?.access_token).toBe("a0")
    expect(fake.state.refreshCalls).toBe(1)
    expect((await run(store.get(name)))?.tokens?.refreshToken).toBe("r0")
  })

  test("a token server that never answers gives the stored tokens after the deadline and frees the lock", async () => {
    const fake = fakeServer({ beforeReply: () => new Promise<void>(() => {}) })
    servers.push(fake)
    const name = await seed(fake.mcpUrl, expired())
    const before = McpOAuthProvider.refreshDeadlineMs
    McpOAuthProvider.refreshDeadlineMs = 300
    try {
      const started = Date.now()
      const outcome = await Promise.race([
        provider(name, fake.mcpUrl).tokens(),
        Bun.sleep(5_000).then(() => "still waiting" as const),
      ])
      expect(outcome).not.toBe("still waiting")
      expect((outcome as { access_token?: string } | undefined)?.access_token).toBe("a0")
      expect(Date.now() - started).toBeLessThan(5_000)
      expect(fake.state.refreshCalls).toBe(1)
      const free = await Promise.race([
        run(store.withRefreshLock(name, async () => "free" as const)),
        Bun.sleep(5_000).then(() => "held" as const),
      ])
      expect(free).toBe("free")
      expect((await run(store.get(name)))?.tokens?.refreshToken).toBe("r0")
    } finally {
      McpOAuthProvider.refreshDeadlineMs = before
    }
  })

  test("a token with a zero expiresAt is treated as having no expiry and is not refreshed", async () => {
    const fake = fakeServer()
    servers.push(fake)
    const name = await seed(fake.mcpUrl, { accessToken: "a0", refreshToken: "r0", expiresAt: 0 })
    const { auth, locks } = counted()
    const tokens = await provider(name, fake.mcpUrl, auth).tokens()
    expect(tokens?.access_token).toBe("a0")
    expect(tokens?.expires_in).toBeUndefined()
    expect(locks.count).toBe(0)
    expect(fake.state.refreshCalls + fake.state.discoveryCalls).toBe(0)
  })

  test("concurrent calls on one provider share one refresh and one lock", async () => {
    const fake = fakeServer({ delayMs: 100 })
    servers.push(fake)
    const name = await seed(fake.mcpUrl, expired())
    const { auth, locks } = counted()
    const p = provider(name, fake.mcpUrl, auth)
    const all = await Promise.all([p.tokens(), p.tokens(), p.tokens()])
    expect(all.map((t) => t?.access_token)).toEqual(["a1", "a1", "a1"])
    expect(fake.state.refreshCalls).toBe(1)
    expect(locks.count).toBe(1)
  })
})

describe("clearing tokens never clears tokens saved after the caller read", () => {
  test("invalidateCredentials('tokens') keeps tokens another process saved after this provider read", async () => {
    const url = "https://mcp.example.test/mcp"
    const name = await seed(url, { accessToken: "a0", refreshToken: "r0", expiresAt: Date.now() / 1000 + 600 })
    const p = provider(name, url)
    await p.tokens()
    await run(store.updateTokens(name, { accessToken: "a1", refreshToken: "r1" }, url))
    await p.invalidateCredentials("tokens")
    expect((await run(store.get(name)))?.tokens?.accessToken).toBe("a1")
  })

  test("invalidateCredentials('tokens') keeps the same token strings saved with another scope", async () => {
    const url = "https://mcp.example.test/mcp"
    const expiresAt = Date.now() / 1000 + 600
    const name = await seed(url, { accessToken: "a0", refreshToken: "r0", expiresAt, scope: "read" })
    const p = provider(name, url)
    await p.tokens()
    await run(store.updateTokens(name, { accessToken: "a0", refreshToken: "r0", expiresAt, scope: "read write" }, url))
    await p.invalidateCredentials("tokens")
    expect((await run(store.get(name)))?.tokens?.scope).toBe("read write")
  })

  test("invalidateCredentials('tokens') keeps the same token strings saved with another expiry", async () => {
    const url = "https://mcp.example.test/mcp"
    const expiresAt = Date.now() / 1000 + 600
    const name = await seed(url, { accessToken: "a0", refreshToken: "r0", expiresAt, scope: "read" })
    const p = provider(name, url)
    await p.tokens()
    await run(
      store.updateTokens(
        name,
        { accessToken: "a0", refreshToken: "r0", expiresAt: expiresAt + 900, scope: "read" },
        url,
      ),
    )
    await p.invalidateCredentials("tokens")
    expect((await run(store.get(name)))?.tokens?.expiresAt).toBe(expiresAt + 900)
  })

  test("invalidateCredentials('tokens') clears the tokens this provider handed out", async () => {
    const url = "https://mcp.example.test/mcp"
    const name = await seed(url, { accessToken: "a0", refreshToken: "r0", expiresAt: Date.now() / 1000 + 600 })
    const p = provider(name, url)
    await p.tokens()
    await p.invalidateCredentials("tokens")
    const entry = await run(store.get(name))
    expect(entry?.tokens).toBeUndefined()
    expect(entry?.clientInfo?.clientId).toBe("client")
  })

  test("invalidateCredentials('client') clears only the client", async () => {
    const url = "https://mcp.example.test/mcp"
    const name = await seed(url, { accessToken: "a0" })
    await provider(name, url).invalidateCredentials("client")
    const entry = await run(store.get(name))
    expect(entry?.clientInfo).toBeUndefined()
    expect(entry?.tokens?.accessToken).toBe("a0")
  })

  test("McpAuth.clearTokens with a check clears only while it holds", async () => {
    const url = "https://mcp.example.test/mcp"
    const name = await seed(url, { accessToken: "a1", refreshToken: "r1" })
    await run(store.clearTokens(name, (t) => t.refreshToken === "r0"))
    expect((await run(store.get(name)))?.tokens?.refreshToken).toBe("r1")
    await run(store.clearTokens(name, (t) => t.refreshToken === "r1"))
    expect((await run(store.get(name)))?.tokens).toBeUndefined()
  })
})

describe("refresh across processes", () => {
  const CHILD = path.join(import.meta.dir, "../fixture/mcp-refresh-child.ts")
  let dir: string | undefined
  afterEach(async () => {
    if (dir) await fs.rm(dir, { recursive: true, force: true })
    dir = undefined
  })

  test("two processes refreshing the same expired token make one refresh and the token family survives", async () => {
    const fake = fakeServer({ delayMs: 300 })
    servers.push(fake)
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-refresh-lock-"))
    const env = {
      ...process.env,
      HOME: path.join(dir, "home"),
      XDG_DATA_HOME: path.join(dir, "share"),
      XDG_STATE_HOME: path.join(dir, "state"),
      XDG_CACHE_HOME: path.join(dir, "cache"),
      XDG_CONFIG_HOME: path.join(dir, "config"),
      // The overrides the test preload sets, or global.ts honours, so an inherited one cannot send
      // the auth file or its locks outside this folder
      OPENCODE_TEST_HOME: path.join(dir, "home"),
      OPENCODE_TEST_STATE_HOME: path.join(dir, "state", "altimate-code"),
      OPENCODE_TEST_MANAGED_CONFIG_DIR: path.join(dir, "managed"),
    }
    const cwd = path.join(import.meta.dir, "../..")
    const spawn = (...args: string[]) =>
      Bun.spawn([process.execPath, CHILD, ...args], { cwd, env, stdout: "pipe", stderr: "pipe" })
    const finish = async (child: ReturnType<typeof spawn>) => {
      const [code, out, err] = await Promise.all([
        child.exited,
        Bun.readableStreamToText(child.stdout),
        Bun.readableStreamToText(child.stderr),
      ])
      expect(code, err).toBe(0)
      return out.trim().split("\n")
    }

    await finish(spawn("seed", fake.mcpUrl))
    const go = path.join(dir, "go")
    const children = [spawn("refresh", fake.mcpUrl, go), spawn("refresh", fake.mcpUrl, go)]
    // Both processes are started and about to read the stored token before either may refresh.
    const lines = children.map((child) => {
      const reader = child.stdout.getReader()
      let text = ""
      const ready = (async () => {
        while (!text.includes("ready\n")) {
          const { value, done } = await reader.read()
          if (done) throw new Error("child exited before it was ready")
          text += new TextDecoder().decode(value)
        }
      })()
      const rest = ready.then(async () => {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          text += new TextDecoder().decode(value)
        }
        return text
      })
      return { ready, rest }
    })
    await Promise.all(lines.map((l) => l.ready))
    await fs.writeFile(go, "")
    const outputs = await Promise.all(lines.map((l) => l.rest))
    const codes = await Promise.all(children.map((c) => c.exited))
    const errors = await Promise.all(children.map((c) => Bun.readableStreamToText(c.stderr)))
    expect(codes, errors.join("\n")).toEqual([0, 0])

    const results = outputs.map((text) => JSON.parse(text.trim().split("\n").at(-1)!))
    expect(fake.state.refreshCalls).toBe(1)
    expect(fake.state.revoked).toBe(false)
    expect(results).toEqual([{ access: "a1" }, { access: "a1" }])
    const [stored] = await finish(spawn("read", fake.mcpUrl))
    expect(JSON.parse(stored).refreshToken).toBe("r1")
    // The refresh lock was taken inside this folder
    expect(await fs.readdir(path.join(dir, "state", "altimate-code", "locks"))).toBeDefined()
  }, 60_000)
})
