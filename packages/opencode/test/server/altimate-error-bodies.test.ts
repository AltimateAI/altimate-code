// altimate_change - new file
//
// What the server's catch-all error handlers send back: never an error's text, stack or file paths, only a fixed
// message and a ref (the error is logged in full under that ref). A remote config that can't be fetched answers 502
// with its name and status. Covers server.ts's handler, the /api (HttpApi) error boundary and prompt_async's error
// event through the full app, middleware.ts's handler directly, and the shared helpers.
import { afterEach, describe, expect, spyOn, test } from "bun:test"
import path from "path"
import { unlink } from "fs/promises"
import { Hono } from "hono"
import { ConfigErrorV1 } from "@opencode-ai/core/v1/config/error"
import { Server } from "../../src/server/server"
import { errorHandler } from "../../src/server/middleware"
import { NamedError } from "@opencode-ai/core/util/error"
import { Session } from "../../src/session"
import {
  clientMessage,
  errorRef,
  unknownErrorBody,
  upstreamStatus,
  UNEXPECTED,
} from "../../src/altimate/server/error-response"
import { Log } from "../../src/util/log"
import { Global } from "@/global"
import { Filesystem } from "@/util/filesystem"
import { disposeAllInstances, tmpdir } from "../fixture/fixture"

// Stack frames and source paths, as V8, JSC and Bun print them.
const STACKISH = /\n\s+at\s|\.(ts|js):\d+:\d+|node_modules/

function capturingLog() {
  const calls: Array<{ message: string; extra: Record<string, unknown> }> = []
  const log = {
    error: (message: string, extra: Record<string, unknown>) => calls.push({ message, extra }),
    info: () => {},
    warn: () => {},
    debug: () => {},
  } as unknown as Log.Logger
  return { log, calls }
}

describe("clientMessage", () => {
  // What replaces the rest of a line after a masked value.
  const WITHHELD = " (rest withheld after a masked value)"

  test("drops stack-frame lines and keeps the rest", () => {
    const err = new Error(
      "failed to load\n    at fetch (/srv/app/src/x.ts:10:5)\n    at <anonymous> (native:7:39)\nat least one model is required",
    )
    expect(clientMessage(err)).toBe("failed to load\nat least one model is required")
  })

  test("drops frames without a source location too", () => {
    const err = new Error(
      "failed\n    at new Promise (<anonymous>)\n    at async Promise.all (index 0)\n    at forEach ([native code])\n    at <anonymous>",
    )
    expect(clientMessage(err)).toBe("failed")
    expect(clientMessage("    at new Promise (<anonymous>)")).toBe(UNEXPECTED)
  })

  test("reads a NamedError's text from data.message, where it keeps it", () => {
    const err = new NamedError.Unknown({ message: "provider refused the key\n    at call (/srv/p.ts:3:4)" })
    expect(err.message).toBe("UnknownError")
    expect(clientMessage(err)).toBe("provider refused the key")
    expect(clientMessage(new NamedError.Unknown({ message: "" }))).toBe(UNEXPECTED)
  })

  test("falls back to the fixed message when nothing is left", () => {
    expect(clientMessage(new Error(""))).toBe(UNEXPECTED)
    expect(clientMessage("    at fn (/a.js:1:2)")).toBe(UNEXPECTED)
  })

  test("masks a connection string and a URL's userinfo on a later line", () => {
    const err = new Error(
      "connection failed\nDSN: Driver={ODBC};Server=db.internal;UID=svc;PWD=fake-pw-123;Database=x\n" +
        "retry with postgres://fake-user:fake-pass@db.internal:5432/app failed",
    )
    const msg = clientMessage(err)
    expect(msg).toBe(`connection failed\nDSN: Driver={ODBC};Server=db.internal;UID=svc;PWD=[REDACTED]${WITHHELD}`)
    // Without the first, the URL's userinfo on the later line is masked.
    expect(clientMessage(new Error("connection failed\nretry with postgres://fake-user:fake-pass@db.internal/app"))).toBe(
      `connection failed\nretry with postgres://[REDACTED]${WITHHELD}`,
    )
    expect(msg).not.toContain("fake-pw-123")
    expect(msg).not.toContain("fake-pass")
  })

  test("masks absolute paths on any line, quoted ones whole", () => {
    const err = new Error(
      "failed to read config\nENOENT: no such file or directory, open '/home/alice/My Project/profiles.yml'\n" +
        "also tried C:\\Users\\alice\\p.yml, ~/secrets/p.yml and file:///etc/p.yml",
    )
    expect(clientMessage(err)).toBe(
      "failed to read config\nENOENT: no such file or directory, open '[path]'\n" +
        "also tried [path], [path] and [path]",
    )
    // A model id, `and/or` and a URL's own path are not file paths.
    const plain = "anthropic/claude-x refused: and/or HTTP/1.1 https://api.example.com/v1/messages 401"
    expect(clientMessage(new Error(plain))).toBe(plain)
  })

  test("masks a bearer token and an API key", () => {
    // Built at run time so secret scanners don't read a synthetic token as a real one.
    const token = ["abcDEF123", "ghiJKL456", "mnoPQR789"].join("")
    const err = new NamedError.Unknown({
      message: `request failed: Authorization: Bearer ${token}\napi_key=fake-key-0123456789 rejected\nkey sk-fakefakefake1234 is invalid`,
    })
    const msg = clientMessage(err)
    expect(msg).toBe(`request failed: Authorization: [REDACTED]${WITHHELD}`)
    for (const line of msg.split("\n")) expect(line).not.toMatch(/fake-key|fakefake|ghiJKL/)
  })

  test("caps the lines and characters, after masking", () => {
    const many = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n")
    expect(clientMessage(new Error(many))).toBe(Array.from({ length: 10 }, (_, i) => `line ${i}`).join("\n") + "…")
    const long = clientMessage(new Error("word ".repeat(400)))
    expect(long.length).toBeLessThanOrEqual(1_001)
    expect(long.endsWith("word…")).toBe(true)
    // A secret past the cut is masked, not split: nothing of it reaches the client.
    const tail = clientMessage(new Error("x".repeat(990) + " password=fake-secret-value"))
    expect(tail).not.toContain("fake-s")
    // A message too long to scan is cut at a line break before masking; a first line that long is not shown.
    const huge = clientMessage(new Error(("word ".repeat(200) + "\n").repeat(2000) + "password=fake-secret-value"))
    expect(huge.length).toBeLessThanOrEqual(1_001)
    expect(clientMessage(new Error("e".repeat(1_000_000)))).toBe(UNEXPECTED)
  })

  // Built at run time so secret scanners don't read a synthetic value as a real one.
  const demo = (...parts: string[]) => parts.join("")

  test("masks credentials before paths, so a one-letter URL scheme is not read as a drive", () => {
    const pw = demo("demo-", "pass", "word")
    const msg = clientMessage(new Error(`connect a://demo:;${pw}@db.invalid failed`))
    expect(msg).toBe(`connect a://[REDACTED]${WITHHELD}`)
    expect(msg).not.toContain(pw)
  })

  test("reads a run of more than 16 spaces or tabs as one space, so a wide gap does not hide a credential", () => {
    const value = demo("demo-", "value")
    expect(clientMessage(new Error(`Authorization:${" ".repeat(17)}Token ${value}`))).toBe("Authorization: [REDACTED]")
    expect(clientMessage(new Error(`Basic${" ".repeat(17)}${demo("dT", "pw")}`))).toBe("Basic [REDACTED]")
    // Shorter gaps are the message's own spacing and stay.
    expect(clientMessage(new Error("failed  to load"))).toBe("failed  to load")
    expect(clientMessage(new Error("failed\t\t\twith  two\u00a0 gaps"))).toBe("failed\t\t\twith  two\u00a0 gaps")
  })

  test("masks a path glued to a colon, and one whose segment starts with `@`", () => {
    expect(clientMessage(new Error("ENOENT:/etc/dbt/profiles.yml"))).toBe("ENOENT:[path]")
    expect(clientMessage(new Error("open /@ops/config.yml failed"))).toBe("open [path] failed")
    // A URL's `://` and the path after its host or port are not file paths.
    const urls = "GET https://api.example.com/v1/x and db.internal:5432/app failed"
    expect(clientMessage(new Error(urls))).toBe(urls)
  })

  test("reads a message that is not a string as text, and never throws", () => {
    expect(clientMessage(Object.assign(new Error(), { message: 23 }))).toBe("23")
    expect(clientMessage(Object.create(null))).toBe(UNEXPECTED)
    const getterThrows = Object.defineProperty(new Error(), "message", {
      get() {
        throw new Error("no message")
      },
    })
    expect(clientMessage(getterThrows)).toBe(UNEXPECTED)
  })

  test("cuts a message too long to scan at a line break, never inside a quoted value", () => {
    const pw = demo("demo", "\\ ")
    // One line longer than the scan: nothing of it is shown.
    expect(clientMessage(new Error(`password=" ${pw}${"x".repeat(16_000)}"`))).toBe(UNEXPECTED)
    // A short first line is kept, and the cut falls at a line break.
    const msg = clientMessage(new Error(`load failed\npassword=" ${pw}${"x".repeat(16_000)}"`))
    expect(msg).toBe("load failed…")
  })

  test("masks paths in any script, quoted ones to their matching quote, and FILE: URLs in any case", () => {
    expect(clientMessage(new Error("open /配置.yml failed"))).toBe("open [path] failed")
    expect(clientMessage(new Error(`open "/配置's dir/p.yml" failed`))).toBe(`open "[path]" failed`)
    expect(clientMessage(new Error("File FILE:///etc/dbt/profiles.yml missing"))).toBe("File [path] missing")
    // A word in another script before a slash is not a path.
    expect(clientMessage(new Error("配置/x failed"))).toBe("配置/x failed")
  })

  test("ends lines at CR, LF or CR LF for the line cap", () => {
    for (const eol of ["\r", "\n", "\r\n"]) {
      const msg = clientMessage(new Error(Array(11).fill("line").join(eol)))
      expect(msg).toBe(Array(10).fill("line").join("\n") + "…")
    }
  })

  test("keeps blank lines inside the message and trims them at its ends", () => {
    expect(clientMessage(new Error("\n\nfailed to load\n\nat least one model is required\n\n"))).toBe(
      "failed to load\n\nat least one model is required",
    )
  })

  test("masks the credential shapes the shared masker does not know", () => {
    const pw = demo("demo-", "pw-", "9876")
    const value = demo("demo", "Value", "0123")
    const google = demo("AI", "za", "SyDEMO", "0123456789", "abcdefghij", "KLMNOPQ")
    const cases: [string, string][] = [
      [`API key not valid: ${google}`, "API key not valid: AIza[REDACTED]"],
      [`Cookie: session=${value}; theme=dark`, "Cookie: [REDACTED]"],
      [`Set-Cookie: sid=${value}; Path=/; HttpOnly`, "Set-Cookie: [REDACTED]"],
      [`{"Authorization": "Token ${value}", "x": 1}`, `{"Authorization": "[REDACTED]`],
      [`SNOWFLAKE_PASSWORD_DEV=${pw}`, "SNOWFLAKE_PASSWORD_DEV=[REDACTED]"],
      [`login refused: password "${pw}"`, "login refused: password [REDACTED]"],
      [`machine api.example.com login bot password ${pw}`, "machine api.example.com login bot password [REDACTED]"],
      [`mysql -u root -p${pw}`, "mysql -u root -p[REDACTED]"],
      [`stripe: ${demo("sk", "_live_")}${value}`, `stripe: ${demo("sk", "_live_")}[REDACTED]`],
      [`aws: ${demo("AK", "IA")}DEMO0123456789AB`, "aws: [REDACTED]"],
      [`connect demo-user:${pw}@db.internal`, `connect demo-user:[REDACTED]${WITHHELD}`],
      [`connect scott/${pw}@orcl`, `connect scott/[REDACTED]${WITHHELD}`],
      [`GET https://api.example.com/v1?api%5Fkey=${value}`, "GET https://api.example.com/v1?api_key=[REDACTED]"],
    ]
    for (const [input, masked] of cases) {
      const msg = clientMessage(new Error(input))
      expect(msg).toBe(masked)
      for (const secret of [pw, value, google.slice(4)]) expect(msg).not.toContain(secret)
    }
    // A model version, an npm scope, a URL without userinfo and a time are not credentials.
    const plain = "vertex/claude-x@20250514 and @scope/pkg@1.2.3 at 10:30 from https://api.example.com:443/v1"
    expect(clientMessage(new Error(plain))).toBe(plain)
    expect(clientMessage(new Error("Unexpected token 'vertex/claude-x@latest' at line 1"))).toBe(
      "Unexpected token 'vertex/claude-x@latest' at line 1",
    )
    expect(clientMessage(new Error('open "/home/alice/tool@latest/out.log" failed'))).toBe('open "[path]" failed')
    // The same shapes with a value that starts with `-`, a quoted part or a trailing `_`.
    const edges: [string, string][] = [
      [`mysql -u root -p-${pw}`, "mysql -u root -p[REDACTED]"],
      [`connect scott/"${pw} x"@orcl`, `connect scott/[REDACTED]${WITHHELD}`],
      [`Invalid option -p${pw} for sql/mysql@orcl`, `Invalid option -p[REDACTED]${WITHHELD}`],
      [`machine db.example.com login "build bot" password ${pw}`, 'machine db.example.com login "build bot" password [REDACTED]'],
      [`SNOWFLAKE_PASSWORD_DEV_=${pw}`, "SNOWFLAKE_PASSWORD_DEV_=[REDACTED]"],
      [`SNOWFLAKE_PASSWORD_DEV="${pw}\n${value}"`, "SNOWFLAKE_PASSWORD_DEV=[REDACTED]"],
      [`password "${pw}\n${value}"`, "password [REDACTED]"],
      [`password "${pw}\\" ${value}"`, "password [REDACTED]"],
      [`password "${pw}\\`, "password [REDACTED]"],
      [`SNOWFLAKE_PASSWORD_DEV="${pw}\\\n${value}\\`, "SNOWFLAKE_PASSWORD_DEV=[REDACTED]"],
      [`connect scott/"${pw}\\"x"@orcl`, `connect scott/[REDACTED]${WITHHELD}`],
      [`machine db login "build \\"ops\\"" password ${pw}`, 'machine db login "build \\"ops\\"" password [REDACTED]'],
    ]
    for (const [input, masked] of edges) {
      const msg = clientMessage(new Error(input))
      expect(msg).toBe(masked)
      for (const secret of [pw, value]) expect(msg).not.toContain(secret)
    }
    // The shared masker runs first, so no client shape breaks a PEM key, a URL's userinfo, a JWT or a quoted encoded key.
    const pem = ["-----BEGIN PRIVATE ", "KEY-----\n", "c2FtcGxlLWtleS1ieXRlcw==\n", "-----END PRIVATE ", "KEY-----"].join("")
    const jwt = [demo("eyJhbGciOiJIUzI1NiJ9"), demo("eyJzdWIiOiJhbGljZSJ9"), demo("AK", "IA", "ABCDEFGHIJKLMNOP-", "A".repeat(22))]
    const ordered: [string, string][] = [
      [`SNOWFLAKE_PRIVATE_KEY_DEV="${pem}"`, "SNOWFLAKE_PRIVATE_KEY_DEV=[REDACTED]"],
      [`postgres://user:${pw}!cookie=${value}@db.example`, `postgres://[REDACTED]${WITHHELD}`],
      [jwt.join("."), "[REDACTED]"],
      [`{"api%5Fkey":"${value}"}`, `{"api_key":[REDACTED]${WITHHELD}`],
    ]
    for (const [input, masked] of ordered) {
      const msg = clientMessage(new Error(input))
      expect(msg).toBe(masked)
      for (const secret of [pw, value, "c2FtcGxl", "eyJzdWIi"]) expect(msg).not.toContain(secret)
    }
    // Nor is the word after `password` in a sentence, a secret's name, or an error code before a `:`.
    for (const c of ["Login failed: password is incorrect", 'unable to read secret "db-creds"', "TOKEN_EXPIRED: sign in"])
      expect(clientMessage(new Error(c))).toBe(c)
  })

  test("withholds the rest of the message after a masked value, whose end the masker can misjudge", () => {
    const [head, tail] = [demo("demo", "Head"), demo("demo", "Tail")]
    // A bare value followed by a quoted part with a space: the masker ends the value at the space.
    const msg = clientMessage(new Error(`password=${head}"x ${tail}" rejected\nnext step failed`))
    expect(msg).toBe(`password=[REDACTED]${WITHHELD}`)
    // A bare value that swallows the next field's opening quote: the quoted rest is on the following line.
    const next = clientMessage(new Error(`password=first;SNOWFLAKE_PASSWORD_DEV="${head}\n${tail}"`))
    expect(next).toBe(`password=[REDACTED]${WITHHELD}`)
    // Lines before the masked value stay.
    expect(clientMessage(new Error(`load failed\npassword=${head}`))).toBe("load failed\npassword=[REDACTED]")
    expect(msg).not.toContain(tail)
    // A `user:password@host` password holding `@`: what follows its first `@` is withheld.
    const at = clientMessage(new Error(`connect demo:${head}@${tail}@db.internal failed`))
    expect(at).toBe(`connect demo:[REDACTED]${WITHHELD}`)
  })

  test("masks a token cut by the 1,000-character cap, since masking comes first", () => {
    // Cut first, the token would keep 7 characters: too short to read as a provider key.
    const msg = clientMessage(new Error("word ".repeat(198) + "sk-" + demo("demo", "Token", "123456")))
    expect(msg.length).toBeLessThanOrEqual(1_001)
    expect(msg).not.toContain("demoTok")
  })

  test("masks a backtick-quoted path and a `~user/` path", () => {
    expect(clientMessage(new Error("open `/home/alice/x.yml` failed"))).toBe("open `[path]` failed")
    expect(clientMessage(new Error("open ~alice/dbt/profiles.yml failed"))).toBe("open [path] failed")
    expect(clientMessage(new Error("open ~alice/ failed"))).toBe("open [path] failed")
    // A `~` before a number is not a home directory.
    expect(clientMessage(new Error("about ~5/10 failed"))).toBe("about ~5/10 failed")
  })
})

test("upstreamStatus is 502 only for an unavailable remote config", () => {
  expect(upstreamStatus("ConfigRemoteUnavailableError")).toBe(502)
  expect(upstreamStatus("ConfigRemoteAuthError")).toBeUndefined()
  expect(upstreamStatus("UnknownError")).toBeUndefined()
})

test("unknownErrorBody carries only the fixed message and the ref it is given", () => {
  const ref = errorRef()
  expect(ref).toMatch(/^err_[0-9a-f-]{8}$/)
  expect(unknownErrorBody(ref)).toEqual({ name: "UnknownError", data: { message: UNEXPECTED, ref } })
})

describe("middleware.ts errorHandler", () => {
  function app(thrown: unknown) {
    const { log, calls } = capturingLog()
    const hono = new Hono().onError(errorHandler(log)).get("/boom", () => {
      throw thrown
    })
    return { hono, calls }
  }

  test("an unknown error answers 500 with a fixed message and a ref, never its text or stack", async () => {
    const err = new Error("secret marker")
    const { hono, calls } = app(err)
    const response = await hono.request("/boom")
    const text = await response.text()
    expect(response.status).toBe(500)
    expect(text).not.toContain("secret marker")
    expect(text).not.toMatch(STACKISH)
    const body = JSON.parse(text)
    expect(body).toMatchObject({ name: "UnknownError", data: { message: UNEXPECTED } })
    // One log line, and it names the ref the client got.
    expect(calls).toEqual([{ message: "failed", extra: { ref: body.data.ref, error: err } }])
  })

  test("with print-logs off, an unknown error's ref is in opencode.log with the full error", async () => {
    const saved = [process.env["ALTIMATE_PRINT_LOGS"], process.env["OPENCODE_PRINT_LOGS"]] as const
    delete process.env["ALTIMATE_PRINT_LOGS"]
    delete process.env["OPENCODE_PRINT_LOGS"]
    try {
      const err = new Error("retained marker")
      const hono = new Hono().onError(errorHandler(Log.create({ service: "test" }))).get("/boom", () => {
        throw err
      })
      const response = await hono.request("/boom")
      const body = await response.json()
      expect(response.status).toBe(500)
      const logged = await Bun.file(path.join(Global.Path.log, "opencode.log")).text()
      const line = logged.split("\n").find((entry) => entry.includes(`ref=${body.data.ref}`))
      expect(line).toBeDefined()
      expect(line).toContain("level=ERROR")
      expect(line).toContain("retained marker")
    } finally {
      if (saved[0] === undefined) delete process.env["ALTIMATE_PRINT_LOGS"]
      else process.env["ALTIMATE_PRINT_LOGS"] = saved[0]
      if (saved[1] === undefined) delete process.env["OPENCODE_PRINT_LOGS"]
      else process.env["OPENCODE_PRINT_LOGS"] = saved[1]
    }
  })

  test("a busy session answers 400 with its message", async () => {
    const response = await app(new Session.BusyError("ses_busy")).hono.request("/boom")
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ name: "UnknownError", data: { message: "Session ses_busy is busy" } })
  })

  test("an unavailable remote config answers 502 with its name, remote, status and reason", async () => {
    const err = new ConfigErrorV1.RemoteUnavailableError({
      remote: "https://config.example.com/.well-known/opencode",
      status: 503,
      reason: "HTTP 503",
    })
    const response = await app(err).hono.request("/boom")
    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({
      name: "ConfigRemoteUnavailableError",
      data: { remote: "https://config.example.com/.well-known/opencode", status: 503, reason: "HTTP 503" },
    })
  })

  test("another core config error answers with its own fields, not a stack", async () => {
    const err = new ConfigErrorV1.RemoteAuthError({ url: "https://example.com", remote: "https://example.com/c.json" })
    const response = await app(err).hono.request("/boom")
    const text = await response.text()
    expect(response.status).toBe(500)
    expect(text).not.toMatch(STACKISH)
    expect(JSON.parse(text)).toEqual({
      name: "ConfigRemoteAuthError",
      data: { url: "https://example.com", remote: "https://example.com/c.json" },
    })
  })
})

describe("full server, remote config unavailable", () => {
  const authPath = () => path.join(Global.Path.data, "auth.json")
  let original: string | undefined
  let servers: Array<{ stop: (force?: boolean) => unknown }> = []

  async function withWellKnown(url: string) {
    original = await Filesystem.readText(authPath()).catch(() => undefined)
    await Filesystem.write(
      authPath(),
      JSON.stringify({ [url]: { type: "wellknown", key: "TEST_TOKEN", token: "test-token" } }),
    )
  }

  afterEach(async () => {
    for (const server of servers) await server.stop(true)
    servers = []
    if (original !== undefined) await Filesystem.write(authPath(), original)
    else await unlink(authPath()).catch(() => undefined)
    original = undefined
    await disposeAllInstances()
  })

  test("GET /agent answers 502 naming the remote and its status when the remote answers 500", async () => {
    const remote = Bun.serve({ port: 0, fetch: () => new Response("upstream exploded", { status: 500 }) })
    servers.push(remote)
    await withWellKnown(remote.url.origin)
    await using dir = await tmpdir({ git: true })
    const response = await Server.Default().request("/agent", { headers: { "x-opencode-directory": dir.path } })
    const text = await response.text()
    expect(response.status).toBe(502)
    expect(text).not.toMatch(STACKISH)
    expect(JSON.parse(text)).toEqual({
      name: "ConfigRemoteUnavailableError",
      data: { remote: `${remote.url.origin}/.well-known/opencode`, status: 500, reason: "HTTP 500" },
    })
  })

  test("a forwarded HttpApi route answers 502 too, as the Hono routes do", async () => {
    const remote = Bun.serve({ port: 0, fetch: () => new Response("upstream exploded", { status: 500 }) })
    servers.push(remote)
    await withWellKnown(remote.url.origin)
    await using dir = await tmpdir({ git: true })
    const response = await Server.Default().request("/experimental/workspace", {
      headers: { "x-opencode-directory": dir.path },
    })
    const text = await response.text()
    expect(response.status).toBe(502)
    expect(text).not.toMatch(STACKISH)
    expect(JSON.parse(text)).toEqual({
      name: "ConfigRemoteUnavailableError",
      data: { remote: `${remote.url.origin}/.well-known/opencode`, status: 500, reason: "HTTP 500" },
    })
  })

  test("a failing remote config URL is named by its template, never with the token filled in", async () => {
    const asked: string[] = []
    const remote = Bun.serve({
      port: 0,
      fetch: (req) => {
        const url = new URL(req.url)
        asked.push(url.pathname + url.search)
        if (url.pathname === "/.well-known/opencode") {
          return Response.json({ remote_config: { url: `${url.origin}/cfg?token={env:TEST_TOKEN}` } })
        }
        return new Response("no", { status: 500 })
      },
    })
    servers.push(remote)
    await withWellKnown(remote.url.origin)
    await using dir = await tmpdir({ git: true })
    const response = await Server.Default().request("/agent", { headers: { "x-opencode-directory": dir.path } })
    const text = await response.text()
    expect(asked).toContain("/cfg?token=test-token")
    expect(response.status).toBe(502)
    expect(text).not.toContain("test-token")
    expect(JSON.parse(text)).toEqual({
      name: "ConfigRemoteUnavailableError",
      data: { remote: `${remote.url.origin}/cfg?token={env:TEST_TOKEN}`, status: 500, reason: "HTTP 500" },
    })
  })

  test("GET /agent answers 502 with the transport reason when the remote refuses the connection", async () => {
    const closed = Bun.serve({ port: 0, fetch: () => new Response("") })
    const origin = closed.url.origin
    await closed.stop(true)
    await withWellKnown(origin)
    await using dir = await tmpdir({ git: true })
    const response = await Server.Default().request("/agent", { headers: { "x-opencode-directory": dir.path } })
    const text = await response.text()
    expect(response.status).toBe(502)
    expect(text).not.toMatch(STACKISH)
    expect(JSON.parse(text)).toEqual({
      name: "ConfigRemoteUnavailableError",
      data: { remote: `${origin}/.well-known/opencode`, reason: "TransportError" },
    })
  })
})

describe("full server, HttpApi error boundary", () => {
  afterEach(async () => {
    await disposeAllInstances()
  })

  // Everything printed while `run` runs, through any console method (Bun's console.info and console.debug don't go
  // through process.stdout.write) or either standard stream's write. Objects are recorded as Bun prints them.
  async function printedDuring<T>(run: () => T | Promise<T>) {
    const printed: string[] = []
    const text = (arg: unknown) =>
      typeof arg === "string" ? arg : arg instanceof Uint8Array ? new TextDecoder().decode(arg) : Bun.inspect(arg)
    const record = (...args: unknown[]) => void printed.push(args.map(text).join(" "))
    const methods = Object.keys(console).filter(
      (key) => key !== "Console" && typeof Reflect.get(console, key) === "function",
    )
    const spies = [
      ...methods.map((method) => spyOn(console, method as "log").mockImplementation(record)),
      spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => (record(chunk), true)),
      spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => (record(chunk), true)),
    ]
    try {
      return { result: await run(), printed: printed.join("\n") }
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
  }

  test("an /api path no route serves answers the fixed message and a ref, recorded only in opencode.log", async () => {
    // /api/config is not an /api route: it falls through to the web UI proxy, whose fetch fails.
    await using dir = await tmpdir({ git: true })
    const { result: response, printed } = await printedDuring(() =>
      Server.Default().request("/api/config", { headers: { "x-opencode-directory": dir.path } }),
    )
    const text = await response.text()
    expect(response.status).toBe(500)
    expect(text).not.toMatch(STACKISH)
    const body = JSON.parse(text)
    expect(body).toMatchObject({ name: "UnknownError", data: { message: UNEXPECTED } })
    expect(body.data.ref).toMatch(/^err_[0-9a-f-]{8}$/)
    const logged = await Bun.file(path.join(Global.Path.log, "opencode.log")).text()
    const line = logged.split("\n").find((entry) => entry.includes(`ref=${body.data.ref}`))
    expect(line).toContain("level=ERROR")
    expect(line).toContain("service=httpapi")
    expect(line).toContain("HttpClientError")
    expect(printed).not.toContain(body.data.ref)
    expect(printed).not.toContain("HttpClientError")
  })

  test("a declared HttpApi error keeps its own status and body", async () => {
    await using dir = await tmpdir({ git: true })
    const response = await Server.Default().request("/api/session/ses_nope", {
      headers: { "x-opencode-directory": dir.path },
    })
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ _tag: "SessionNotFoundError", sessionID: "ses_nope" })
  })
})

describe("full server, prompt_async", () => {
  afterEach(async () => {
    await disposeAllInstances()
  })

  // Reads the server's event stream until a session.error event for the session arrives.
  async function sessionError(events: Response, sessionID: string, timeoutMs = 15_000) {
    const reader = events.body!.getReader()
    const decoder = new TextDecoder()
    const timeout = setTimeout(() => reader.cancel(), timeoutMs)
    let buffered = ""
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) return undefined
        buffered += decoder.decode(value, { stream: true })
        for (const line of buffered.split("\n")) {
          if (!line.startsWith("data: ")) continue
          const event = JSON.parse(line.slice("data: ".length))
          if (event.type === "session.error" && event.properties.sessionID === sessionID) return event.properties
        }
        buffered = buffered.slice(buffered.lastIndexOf("\n") + 1)
      }
    } finally {
      clearTimeout(timeout)
      await reader.cancel().catch(() => undefined)
    }
  }

  test("a prompt that fails publishes its NamedError's text, not its name", async () => {
    await using dir = await tmpdir({ git: true })
    const app = Server.Default()
    const headers = { "x-opencode-directory": dir.path, "content-type": "application/json" }
    const session = await (await app.request("/session", { method: "POST", headers, body: "{}" })).json()
    const events = await app.request("/event", { headers })
    const response = await app.request(`/session/${session.id}/prompt_async`, {
      method: "POST",
      headers,
      body: JSON.stringify({ agent: "no-such-agent", parts: [{ type: "text", text: "hi" }] }),
    })
    expect(response.status).toBe(204)
    const error = await sessionError(events, session.id)
    expect(error?.error.name).toBe("UnknownError")
    expect(error?.error.data.message).toStartWith('Agent not found: "no-such-agent".')
    expect(error?.error.data.message).not.toMatch(STACKISH)
  }, 30_000)
})
