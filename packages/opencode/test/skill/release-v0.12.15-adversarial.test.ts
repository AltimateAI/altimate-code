import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Hosted } from "@opencode-ai/core/flag/hosted"
import * as Dippr from "../../src/altimate/dippr/apps"
import { AltimateApi } from "../../src/altimate/api/client"
import { endpointOf } from "../../src/altimate/workspace/api-client"
import { markerProject, summaryMarker } from "../../src/altimate/review/format"

/**
 * v0.12.15 release: the hosted profile for `serve` (#1955), `apps` through Dippr (#1893), the
 * per-project review summary marker (#1938), the telemetry `endpointOf` guard (#1914), and the
 * release review's fixes (a BOM in `dippr.json`, an unreachable Dippr, the incomplete sign-in
 * message). Adversarial inputs for each.
 */

async function withHosted<T>(value: string | undefined, fn: () => T | Promise<T>): Promise<T> {
  const prev = process.env.ALTIMATE_CODE_HOSTED
  const prevExtra = process.env.ALTIMATE_CODE_HOSTED_TOOL_ENV
  if (value === undefined) delete process.env.ALTIMATE_CODE_HOSTED
  else process.env.ALTIMATE_CODE_HOSTED = value
  try {
    return await fn()
  } finally {
    if (prev === undefined) delete process.env.ALTIMATE_CODE_HOSTED
    else process.env.ALTIMATE_CODE_HOSTED = prev
    if (prevExtra === undefined) delete process.env.ALTIMATE_CODE_HOSTED_TOOL_ENV
    else process.env.ALTIMATE_CODE_HOSTED_TOOL_ENV = prevExtra
  }
}

describe("hosted switch values", () => {
  test("only 1 and true turn it on, after trimming and lowercasing", async () => {
    for (const on of ["1", "true", "TRUE", " True ", "\t1\n"])
      expect(await withHosted(on, () => Hosted.enabled()), JSON.stringify(on)).toBe(true)
  })

  test("off, documented unrecognised values and a quoted cmd value leave it off", async () => {
    for (const off of [undefined, "", "   ", "0", "false", "FALSE", "yes", "on", "enabled", '"1"', "'true'", "２", "1;"])
      expect(await withHosted(off, () => Hosted.enabled()), JSON.stringify(off)).toBe(false)
  })
})

describe("hosted route blocking", () => {
  const blocked = (method: string, p: string) => withHosted("1", () => Hosted.blocks(method, p))

  test("blocked routes stay blocked under case, duplicate slashes, a trailing slash, encoding and the /api alias", async () => {
    for (const p of [
      "/pty",
      "/PTY",
      "//pty",
      "/pty/",
      "/%70ty",
      "/api/pty",
      "/API//pty/abc",
      "/global/upgrade",
      "/global/upgrade/",
      "/Global/Upgrade",
      "/api/global/upgrade",
      "/altimate/workspace/x",
      "/altimate/base/register",
      "/mcp/srv/auth",
      "/mcp/srv/auth/callback",
      "/provider/openai/oauth/authorize",
    ])
      expect(await blocked("GET", p), p).toBe(true)
  })

  test("a malformed percent-encoding is blocked rather than passed to a more permissive router", async () => {
    for (const p of ["/%E0%A4%A", "/pty%", "/%zz", "/api/%"]) expect(await blocked("GET", p), p).toBe(true)
  })

  test("writes are blocked where reads are allowed", async () => {
    for (const [method, p] of [
      ["POST", "/auth/openai"],
      ["PUT", "/auth"],
      ["DELETE", "/auth/x"],
      ["PATCH", "/config"],
      ["post", "/global/config"],
      ["POST", "/mcp/srv/connect"],
      ["POST", "/api/mcp/srv/disconnect/"],
      ["POST", "/altimate/rules"],
      ["DELETE", "/altimate/skill/x"],
    ] as const)
      expect(await blocked(method, p), `${method} ${p}`).toBe(true)
    for (const [method, p] of [
      ["GET", "/auth"],
      ["GET", "/config"],
      ["OPTIONS", "/config"],
      ["GET", "/mcp/srv/connect"],
      ["GET", "/altimate/rules"],
    ] as const)
      expect(await blocked(method, p), `${method} ${p}`).toBe(false)
  })

  test("look-alike paths that are not the blocked routes stay open", async () => {
    for (const p of ["/session", "/api/session/abc/prompt", "/global/health", "/configs", "/authors", "/mcp", "/mcp/srv"])
      expect(await blocked("GET", p), p).toBe(false)
  })

  test("with hosted off nothing is blocked, however odd the path", async () => {
    for (const p of ["/pty", "/%zz", "/global/upgrade"])
      expect(await withHosted(undefined, () => Hosted.blocks("POST", p)), p).toBe(false)
  })
})

describe("hosted tool environment", () => {
  test("credential-named and internal variables never pass, even when opted in", async () => {
    await withHosted("1", () => {
      process.env.ALTIMATE_CODE_HOSTED_TOOL_ENV =
        "AWS_SECRET_ACCESS_KEY, GITHUB_TOKEN,DB_PASSWORD,OPENCODE_CONFIG,ALTIMATE_CLI_X,my_credential_file,BUILD_REGION"
      const env = Hosted.toolEnv({
        PATH: "/bin",
        AWS_SECRET_ACCESS_KEY: "s",
        GITHUB_TOKEN: "t",
        DB_PASSWORD: "p",
        OPENCODE_CONFIG: "/etc/c.json",
        ALTIMATE_CLI_X: "x",
        my_credential_file: "/c",
        BUILD_REGION: "eu",
        UNLISTED: "u",
      })
      expect(env).toEqual({ PATH: "/bin", BUILD_REGION: "eu", ALTIMATE_CODE_HOSTED: "1" })
    })
  })

  test("prototype-shaped names neither pass nor pollute", async () => {
    await withHosted("1", () => {
      process.env.ALTIMATE_CODE_HOSTED_TOOL_ENV = "__proto__,constructor"
      const source = JSON.parse('{"__proto__":{"polluted":"yes"},"constructor":"c","PATH":"/bin"}')
      const env = Hosted.toolEnv(source)
      expect(({} as Record<string, unknown>).polluted).toBeUndefined()
      expect(env.PATH).toBe("/bin")
      expect(env.ALTIMATE_CODE_HOSTED).toBe("1")
    })
  })

  test("off returns the source unchanged, the same object", async () => {
    const source = { PATH: "/bin", GITHUB_TOKEN: "t" }
    expect(await withHosted(undefined, () => Hosted.toolEnv(source))).toBe(source)
    expect(await withHosted("yes", () => Hosted.toolEnv(source))).toBe(source)
  })
})

describe("Dippr sign-in links", () => {
  const https = new URL("https://acme.mcp.us.dippr.ai/mcp")
  const loopback = new URL("http://127.0.0.1:8080/mcp")

  test("missing or blank links are refusals, never opened", () => {
    for (const raw of [undefined, "", "   ", "\n"])
      expect(() => Dippr.safeSignInLink(raw, https), JSON.stringify(raw)).toThrow(Dippr.Refusal)
  })

  test("shell- and terminal-active characters are refused, raw or decoded by URL parsing", () => {
    for (const raw of [
      'https://x.example/a"b',
      "https://x.example/$(calc)",
      "https://x.example/`calc`",
      "https://x.example/a b",
      "https://x.example/\u001b]8;;evil\u0007",
      "https://x.example/\u009b31m",
      "https://x.example/a\tb",
      "https://x%24y.example/",
      "https://x＄y.example/",
    ])
      expect(() => Dippr.safeSignInLink(raw, https), JSON.stringify(raw)).toThrow(Dippr.Refusal)
  })

  test("non-https schemes are refused; loopback http only when the MCP URL is loopback http", () => {
    for (const raw of ["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "http://evil.example/", "ftp://x/"])
      expect(() => Dippr.safeSignInLink(raw, https), raw).toThrow(Dippr.Refusal)
    expect(() => Dippr.safeSignInLink("http://127.0.0.1:9/cb", https)).toThrow(Dippr.Refusal)
    expect(Dippr.safeSignInLink("http://127.0.0.1:9/cb", loopback)).toBe("http://127.0.0.1:9/cb")
    expect(() => Dippr.safeSignInLink("http://evil.example/", loopback)).toThrow(Dippr.Refusal)
  })

  test("a valid link is returned normalised", () => {
    expect(Dippr.safeSignInLink("HTTPS://Acme.Example/Path?q=1", https)).toBe("https://acme.example/Path?q=1")
  })

  test("sameUrl ignores only trailing slashes, and compares unparsable URLs as written", () => {
    expect(Dippr.sameUrl("https://a.example/mcp/", "https://a.example/mcp")).toBe(true)
    expect(Dippr.sameUrl("https://a.example/mcp", "https://a.example/MCP")).toBe(false)
    expect(Dippr.sameUrl("https://a.example/mcp", "https://b.example/mcp")).toBe(false)
    expect(Dippr.sameUrl("not a url", "not a url")).toBe(true)
    expect(Dippr.sameUrl("not a url", "not a url/")).toBe(false)
  })
})

describe("Dippr config file", () => {
  let home = ""
  let prevHome: string | undefined
  beforeEach(async () => {
    prevHome = process.env.OPENCODE_TEST_HOME
    home = await fs.mkdtemp(path.join(os.tmpdir(), "rel-01215-dippr-"))
    process.env.OPENCODE_TEST_HOME = home
    await fs.mkdir(path.join(home, ".altimate"), { recursive: true })
  })
  afterEach(async () => {
    if (prevHome === undefined) delete process.env.OPENCODE_TEST_HOME
    else process.env.OPENCODE_TEST_HOME = prevHome
    await fs.rm(home, { recursive: true, force: true })
  })
  const write = (body: string) => fs.writeFile(Dippr.configPath(), body)
  const noStore = async () => ({ all: async () => ({}) }) as never

  test("a byte-order mark alone, or before a non-object, is still an error that names the file", async () => {
    await write("﻿")
    await expect(Dippr.config({}, noStore)).rejects.toThrow("~/.altimate/dippr.json")
    await write('﻿["https://a.example"]')
    await expect(Dippr.config({}, noStore)).rejects.toThrow("must be a JSON object")
    await write("﻿null")
    await expect(Dippr.config({}, noStore)).rejects.toThrow("must be a JSON object")
  })

  test("only a leading byte-order mark is removed; one inside a value is kept", async () => {
    await write("﻿" + JSON.stringify({ mcpUrl: "https://a.example/mcp", apiKey: "tok﻿en" }))
    const cfg = await Dippr.config({}, noStore)
    expect(cfg?.apiKey).toBe("tok﻿en")
  })

  test("a __proto__ key in the file does not pollute objects", async () => {
    await write('{"__proto__":{"polluted":"yes"},"mcpUrl":"https://a.example/mcp","apiKey":"t"}')
    await Dippr.config({}, noStore)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })
})

describe("an unreachable Dippr", () => {
  test("names the origin, never the key, and keeps the cause", async () => {
    const key = "person-secret-token"
    const err = await Dippr.AppsClient.open({
      mcpUrl: "http://127.0.0.1:1/mcp?token=should-not-matter",
      source: "DIPPR_MCP_URL",
      apiKey: key,
    }).catch((e) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err.message).toStartWith("Could not connect to Dippr at http://127.0.0.1:1 (DIPPR_MCP_URL):")
    expect(err.message).not.toContain(key)
    expect(err.message).not.toContain("should-not-matter")
    expect(err.cause).toBeDefined()
  })

  test("a non-https, non-loopback MCP URL is refused before any connection", async () => {
    await expect(
      Dippr.AppsClient.open({ mcpUrl: "http://dippr.example/mcp", source: "DIPPR_MCP_URL", apiKey: "k" }),
    ).rejects.toThrow("must be https")
  })
})

describe("incomplete Altimate sign-in", () => {
  test("names the blank fields and the command that signs in again", () => {
    const e = new AltimateApi.IncompleteCredentials(["altimateApiKey"])
    expect(e.message).toContain("altimateApiKey must not be blank")
    expect(e.message).toContain('altimate-code auth login -p altimate-backend --method "Altimate LLM Gateway"')
    expect(e.name).toBe("IncompleteCredentials")
  })
})

describe("telemetry endpoint labels", () => {
  test("Object prototype names as base paths are masked like any unknown path", () => {
    for (const base of ["constructor", "__proto__", "hasOwnProperty", "toString", "valueOf"])
      expect(endpointOf("GET", base, "/x"), base).toBe("GET :id/:id")
  })

  test("unknown base paths never echo their segments", () => {
    expect(endpointOf("POST", "/tenant/acme-secret", "/users/42?email=a@b.c")).toBe("POST /:id/:id/:id/:id")
  })
})

describe("per-project review summary markers", () => {
  test("round-trips awkward project roots", () => {
    for (const root of ["models/marts", "a b/c", "dbt-%41", "proj/ünïcode", "x-->y", "<!--x"])
      expect(markerProject(summaryMarker(root)), root).toBe(root)
  })

  test("forged or non-canonical markers are not adopted as a project's summary", () => {
    for (const body of [
      "<!-- altimate-code-review project=. -->",
      "<!-- altimate-code-review project=a//b -->",
      "<!-- altimate-code-review project=%E0%A4%A -->",
      "<!-- altimate-code-review project=a%2Fb -->",
      "  <!-- altimate-code-review project=x -->",
      "text\n<!-- altimate-code-review project=x -->",
    ])
      expect(markerProject(body), body).toBeUndefined()
  })

  test("a marker naming a path outside the repository keys only that impossible project", () => {
    // No reviewed project's root is ever "../x", so such a comment is never adopted or updated.
    expect(markerProject("<!-- altimate-code-review project=../x -->")).toBe("../x")
    expect(markerProject(summaryMarker(""))).toBe("")
  })

  test("null, undefined and empty bodies are not markers", () => {
    for (const body of [null, undefined, ""]) expect(markerProject(body)).toBeUndefined()
  })
})
