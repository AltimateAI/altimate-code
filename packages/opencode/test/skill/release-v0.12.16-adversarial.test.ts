import { describe, expect, test } from "bun:test"
import { Hosted } from "@opencode-ai/core/flag/hosted"
import { untilStopped } from "@altimateai/drivers/stop"
import { reasonOf } from "../../src/altimate/native/finops/savings-run"
import { CoreTelemetry } from "../../src/altimate/native/core-telemetry"
import { daemonEnv, socketName } from "../../src/altimate/tool-cli/daemon"
import { clientMessage, UNEXPECTED } from "../../src/altimate/server/error-response"
import { classifyVerifyReason } from "../../src/altimate/review/telemetry"
import { DISMISS_MS, loadDipprNotice, migrateToDipprUrl } from "../../src/altimate/workspace/dippr-notice"

/**
 * v0.12.16 release: the savings checks (#1762), the masked `session.error` text (#1909), the Migrate to
 * Dippr notice (#1969), the hosted switch (#1967), `review_run`'s reason classes (#1951), and the release
 * review's fixes (a two-line warehouse refusal, core's usage event under every telemetry opt-out).
 * Adversarial inputs for each.
 */

const OPT_OUTS = ["ALTIMATE_ASSESSMENT_MODE", "ALTIMATE_TELEMETRY_DISABLED", "OPENCODE_DISABLE_TELEMETRY", "DO_NOT_TRACK", "ALTIMATE_CODE_HOSTED", "ALTIMATE_CLI_DISABLE_TELEMETRY"]

function withEnv<T>(set: Record<string, string | undefined>, fn: () => T): T {
  const names = [...new Set([...OPT_OUTS, ...Object.keys(set)])]
  const saved = names.map((name) => process.env[name])
  try {
    for (const name of names) delete process.env[name]
    for (const [name, value] of Object.entries(set)) if (value !== undefined) process.env[name] = value
    return fn()
  } finally {
    names.forEach((name, i) => (saved[i] === undefined ? delete process.env[name] : (process.env[name] = saved[i])))
  }
}

describe("a savings check's reason for an error", () => {
  test("a line ending in a colon takes the next one; a complete first line stands alone", () => {
    expect(reasonOf(new Error("SQL compilation error:\nObject 'X' does not exist or not authorized."))).toBe(
      "SQL compilation error: Object 'X' does not exist or not authorized.",
    )
    expect(reasonOf(new Error("not authorized\nsecond line"))).toBe("not authorized")
    expect(reasonOf(new Error("a:\r\n   b:\n\n\tc\nd"))).toBe("a: b: c")
  })

  test("a stack frame is never joined, and a lone colon line does not throw", () => {
    expect(reasonOf(new Error("SQL compilation error:\n    at Statement.execute (x.js:1:1)"))).toBe("SQL compilation error:")
    expect(reasonOf(new Error("failed:"))).toBe("failed:")
    expect(reasonOf(new Error("\n    at load (/srv/app/x.js:1:1)"))).toBe("")
    expect(reasonOf(new Error("syntax error:\nat line 5, position 3"))).toBe("syntax error: at line 5, position 3")
    expect(reasonOf(new Error("failed:\n\n   \n"))).toBe("failed:")
  })

  test("empty, non-Error and hostile values give a bounded string", () => {
    expect(reasonOf(new Error(""))).toBe("")
    expect(reasonOf(new Error("\n\n"))).toBe("")
    expect(reasonOf(undefined)).toBe("undefined")
    expect(reasonOf(null)).toBe("null")
    expect(reasonOf({ message: "ignored" })).toBe("[object Object]")
    expect(reasonOf(42)).toBe("42")
    const huge = reasonOf(new Error(`${"x:\n".repeat(50_000)}tail`))
    expect(huge.length).toBe(300)
    expect(reasonOf(new Error("abcdef"), 3)).toBe("abc")
    expect(reasonOf(new Error("abcdef"), 0)).toBe("")
  })
})

describe("core's usage event follows every telemetry opt-out", () => {
  test("nothing set leaves it on", () => {
    expect(withEnv({}, () => CoreTelemetry.off())).toBe(false)
  })

  test("each opt-out turns it off, in any case", () => {
    for (const name of ["ALTIMATE_TELEMETRY_DISABLED", "OPENCODE_DISABLE_TELEMETRY", "DO_NOT_TRACK"])
      for (const value of ["1", "true", "TRUE", "True"])
        expect(withEnv({ [name]: value }, () => CoreTelemetry.off()), `${name}=${value}`).toBe(true)
    expect(withEnv({ ALTIMATE_CODE_HOSTED: "1" }, () => CoreTelemetry.off())).toBe(true)
    expect(withEnv({ ALTIMATE_ASSESSMENT_MODE: "true" }, () => CoreTelemetry.off())).toBe(true)
  })

  test("values that do not turn the CLI's telemetry off do not turn core's off either", () => {
    for (const value of ["", "0", "false", "no", "off", " 1", "yes", "2"])
      expect(withEnv({ DO_NOT_TRACK: value }, () => CoreTelemetry.off()), JSON.stringify(value)).toBe(false)
    expect(withEnv({ ALTIMATE_CODE_HOSTED: "0" }, () => CoreTelemetry.off())).toBe(false)
  })

  test("the documented ALTIMATE_CLI_ spelling counts, and wins over the OPENCODE_ one as it does for the CLI", () => {
    expect(withEnv({ ALTIMATE_CLI_DISABLE_TELEMETRY: "1" }, () => CoreTelemetry.off())).toBe(true)
    expect(withEnv({ ALTIMATE_CLI_DISABLE_TELEMETRY: "false", OPENCODE_DISABLE_TELEMETRY: "1" }, () => CoreTelemetry.off())).toBe(false)
    expect(withEnv({ ALTIMATE_CLI_DISABLE_TELEMETRY: "", OPENCODE_DISABLE_TELEMETRY: "1" }, () => CoreTelemetry.off())).toBe(true)
  })

  test("silencing a core without the switch does nothing; with it, telemetry and failure reports go off", () => {
    expect(() => CoreTelemetry.silenceWith({})).not.toThrow()
    const calls: unknown[][] = []
    CoreTelemetry.silenceWith({ initSdk: (...args) => void calls.push(args) })
    expect(calls).toEqual([["", "", "", false, false]])
  })
})

describe("a tool daemon keeps its caller's telemetry opt-out", () => {
  test("each opt-out selects its own daemon and reaches the one it starts, under the hosted profile too", () => {
    const plain = socketName("/p", "1.0.0", undefined, undefined, {})
    for (const name of OPT_OUTS) {
      expect(socketName("/p", "1.0.0", undefined, undefined, { [name]: "1" }), name).not.toBe(plain)
      expect(daemonEnv({ [name]: "1" })[name], name).toBe("1")
      expect(withEnv({ ALTIMATE_CODE_HOSTED: "1" }, () => daemonEnv({ ALTIMATE_CODE_HOSTED: "1", [name]: "1" }))[name], name).toBe("1")
    }
  })
})

describe("the hosted switch", () => {
  test("only an unrecognised value is invalid; unset and the four documented values are not", () => {
    const invalid = (value: string | undefined) => withEnv({ ALTIMATE_CODE_HOSTED: value }, () => Hosted.invalid())
    for (const ok of [undefined, "1", "true", "0", "false", " TRUE ", "False"]) expect(invalid(ok), JSON.stringify(ok)).toBeUndefined()
    for (const bad of ["", "  ", "yes", "on", '"1"', "1;", "tru", "１"]) expect(invalid(bad), JSON.stringify(bad)).toBe(bad)
  })
})

describe("the error text a client is sent", () => {
  test("credentials in common shapes never reach the client", () => {
    const secrets = [
      "postgres://admin:hunter2secret@db.internal:5432/app",
      "password=hunter2secret",
      "SNOWFLAKE_PASSWORD_DEV=hunter2secret",
      "Authorization: Bearer hunter2secret.abc.def",
      "AKIAIOSFODNN7EXAMPLE",
      "sk_live_hunter2secret1234",
    ]
    for (const secret of secrets) {
      const out = clientMessage(new Error(`connect failed: ${secret} was rejected`))
      expect(out, secret).not.toContain("hunter2secret")
      expect(out, secret).not.toContain("AKIAIOSFODNN7EXAMPLE")
      expect(out.startsWith("connect failed"), secret).toBe(true)
    }
  })

  test("a secret split across the line cap or pushed past the scan limit is not shown", () => {
    const padded = `${"line\n".repeat(9)}password=hunter2secret\n${"more\n".repeat(50)}`
    expect(clientMessage(new Error(padded))).not.toContain("hunter2secret")
    const late = `${"a".repeat(20_000)} password=hunter2secret`
    expect(clientMessage(new Error(late))).toBe(UNEXPECTED)
    const lateLines = `${"word ".repeat(200)}\n`.repeat(30) + "password=hunter2secret"
    expect(clientMessage(new Error(lateLines))).not.toContain("hunter2secret")
  })

  test("the text is capped at 10 lines and 1,000 characters whatever is thrown", () => {
    const out = clientMessage(new Error(Array.from({ length: 500 }, (_, i) => `issue ${i}`).join("\n")))
    expect(out.split("\n").length).toBe(10)
    expect(out.endsWith("…")).toBe(true)
    expect(clientMessage(new Error("é".repeat(5_000))).length).toBeLessThanOrEqual(1_001)
    expect(clientMessage(new Error("😀".repeat(5_000))).length).toBeLessThanOrEqual(1_001)
  })

  test("empty, non-Error and throwing values give the fixed message or their text, never a crash", () => {
    expect(clientMessage(new Error(""))).toBe(UNEXPECTED)
    expect(clientMessage(new Error("   \n\t\n"))).toBe(UNEXPECTED)
    expect(clientMessage("plain string")).toBe("plain string")
    expect(clientMessage({ data: { message: "named error text" } })).toBe("named error text")
    expect(clientMessage({ data: { message: 7 } })).toBe("[object Object]")
    const hostile = { toString: () => { throw new Error("boom") } }
    expect(clientMessage(hostile)).toBe(UNEXPECTED)
    expect(clientMessage(Object.create(null))).toBe(UNEXPECTED)
  })

  test("stack frames and absolute paths are removed; a model id and a URL path stay", () => {
    const out = clientMessage(new Error("Config file at /Users/jane/project/altimate.json is not valid JSON\n    at load (/srv/app/config.ts:10:3)"))
    expect(out).toBe("Config file at [path] is not valid JSON")
    expect(clientMessage(new Error("model anthropic/claude-x not found at https://api.example.com/v1/models"))).toBe(
      "model anthropic/claude-x not found at https://api.example.com/v1/models",
    )
  })

  test("hostile input does not make the maskers run long", () => {
    const inputs = ["/".repeat(15_000), `"${"\\".repeat(15_000)}`, `password ${'"a\\'.repeat(5_000)}`, "a:".repeat(7_500), `machine ${"x ".repeat(7_000)}`]
    for (const input of inputs) {
      const started = performance.now()
      clientMessage(new Error(input))
      expect(performance.now() - started).toBeLessThan(2_000)
    }
  })
})

describe("the Migrate to Dippr link", () => {
  test("only https, or http on loopback, with no userinfo; path, query and fragment are replaced", () => {
    expect(migrateToDipprUrl("https://acme.app.example.com/some/page?x=1#frag")).toBe("https://acme.app.example.com/settings/migrate-to-dippr")
    expect(migrateToDipprUrl(" http://localhost:3000 ")).toBe("http://localhost:3000/settings/migrate-to-dippr")
    for (const bad of [
      "http://acme.example.com",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:text/html,<script>",
      "https://user:pw@acme.example.com",
      "https://user@acme.example.com",
      "http://localhost.evil.example.com",
      "http://127.0.0.1.evil.example.com",
      "//acme.example.com",
      "acme.example.com",
      "",
      "   ",
      "https://",
    ])
      expect(migrateToDipprUrl(bad), bad).toBeUndefined()
    for (const bad of [undefined, null, 7, {}, [], ["https://acme.example.com"]]) expect(migrateToDipprUrl(bad)).toBeUndefined()
  })
})

describe("the Migrate to Dippr notice", () => {
  const credentials = { url: "https://api.example.com", instance: "acme", key: "k" } as never
  const offered = { dipprMigrationStatus: "not_started", dipprMigration: "offered", frontendUrl: "https://acme.app.example.com" }
  const kv = (stored?: unknown) => ({ get: () => stored }) as never
  const load = (tenant: unknown, user: unknown, stored?: unknown, now = 1_000_000_000_000) =>
    loadDipprNotice(kv(stored), { credentials: async () => credentials, tenant: async () => tenant, user: async () => user, now: () => now })

  test("malformed tenant answers show nothing", async () => {
    for (const tenant of [null, undefined, "offered", 7, [], {}, { ...offered, dipprMigrationStatus: "MIGRATED" }, { ...offered, dipprMigrationStatus: 1 }, { ...offered, dipprMigration: "OFFERED" }, { ...offered, frontendUrl: "javascript:alert(1)" }, { ...offered, frontendUrl: "http://acme.example.com" }])
      expect(await load(tenant, { role_title: "Owner", id: 1 }), JSON.stringify(tenant)).toBeUndefined()
  })

  test("a user without a readable role, or a moved tenant without a usable id, shows nothing", async () => {
    for (const user of [null, undefined, "Owner", [], {}, { role_title: 1 }, { role_title: null }]) expect(await load(offered, user)).toBeUndefined()
    const moved = { ...offered, dipprMigrationStatus: "migrated", dipprMigration: undefined }
    for (const user of [null, {}, { id: "" }, { id: NaN }, { id: Infinity }, { id: {} }, { id: true }]) expect(await load(moved, user), JSON.stringify(user)).toBeUndefined()
  })

  test("only an Owner gets the link; a role that merely resembles Owner is asked to find one", async () => {
    expect((await load(offered, { role_title: "Owner" }))?.action?.url).toBe("https://acme.app.example.com/settings/migrate-to-dippr")
    for (const role of ["owner", "OWNER", " Owner", "Owner ", "Co-Owner", ""]) {
      const notice = await load(offered, { role_title: role })
      expect(notice?.action, role).toBeUndefined()
      expect(notice?.message, role).toBe("Your Altimate workspace can move to Dippr. Ask your Owner to move it.")
    }
  })

  test("a dismissal hides it for seven days; a corrupt or future stored value does not hide it forever", async () => {
    const now = 1_000_000_000_000
    const owner = { role_title: "Owner" }
    expect(await load(offered, owner, now - 1, now)).toBeUndefined()
    expect(await load(offered, owner, now - DISMISS_MS + 1, now)).toBeUndefined()
    expect(await load(offered, owner, now - DISMISS_MS, now)).toBeDefined()
    for (const stored of [now + 1, now + DISMISS_MS * 100, "yesterday", NaN, Infinity, null, {}, true]) expect(await load(offered, owner, stored, now), String(stored)).toBeDefined()
  })

  test("the moved notice stores a hash of the user id, not the id", async () => {
    const moved = { ...offered, dipprMigrationStatus: "migrated", dipprMigration: "off" }
    const notice = await load(moved, { id: 4242424242 })
    expect(notice?.once).toBe(true)
    expect(notice?.key).not.toContain("4242424242")
  })

  test("a lookup that throws, rejects or has no credentials shows nothing", async () => {
    const boom = async () => { throw new Error("network down") }
    expect(await loadDipprNotice(kv(), { credentials: boom as never })).toBeUndefined()
    expect(await loadDipprNotice(kv(), { credentials: async () => undefined as never })).toBeUndefined()
    expect(await loadDipprNotice(kv(), { credentials: async () => credentials, tenant: boom })).toBeUndefined()
    expect(await loadDipprNotice(kv(), { credentials: async () => credentials, tenant: async () => offered, user: boom })).toBeUndefined()
    const throwingKv = { get: () => { throw new Error("kv") } } as never
    expect(await loadDipprNotice(throwingKv, { credentials: async () => credentials, tenant: async () => offered, user: async () => ({ role_title: "Owner" }) })).toBeUndefined()
  })
})

describe("waiting on work that may be stopped", () => {
  const never = () => new Promise<never>(() => {})

  test("a zero, negative or NaN-free deadline stops at once; finished work wins over no deadline", async () => {
    expect(await untilStopped(never(), { deadlineMs: 0 })).toEqual({ stopped: "deadline" })
    expect(await untilStopped(never(), { deadlineMs: -5_000 })).toEqual({ stopped: "deadline" })
    expect(await untilStopped(Promise.resolve(7), {})).toEqual({ value: 7 })
  })

  test("an already-aborted signal stops before the work is waited on, and onStop runs once", async () => {
    const controller = new AbortController()
    controller.abort(new Error("session stopped"))
    const stops: string[] = []
    expect(await untilStopped(never(), { signal: controller.signal, deadlineMs: 0, onStop: (why) => stops.push(why) })).toEqual({ stopped: "aborted" })
    expect(stops).toEqual(["aborted"])
  })

  test("work that fails after a stop does not surface as an unhandled rejection; work that fails first rejects", async () => {
    let fail: (e: Error) => void = () => {}
    const work = new Promise<never>((_, reject) => (fail = reject))
    expect(await untilStopped(work, { deadlineMs: 0 })).toEqual({ stopped: "deadline" })
    fail(new Error("late failure"))
    await expect(untilStopped(Promise.reject(new Error("early failure")), { deadlineMs: 60_000 })).rejects.toThrow("early failure")
  })

  test("an abort the caller says is not a stop leaves the work to finish", async () => {
    const controller = new AbortController()
    let finish: (v: string) => void = () => {}
    const work = new Promise<string>((resolve) => (finish = resolve))
    const waiting = untilStopped(work, { signal: controller.signal, stopsOnAbort: () => false })
    controller.abort("client timeout")
    finish("done")
    expect(await waiting).toEqual({ value: "done" })
  })
})

describe("review_run's verifier reason class", () => {
  const table = [["no findings to verify", "no_findings"], ["timed out", "deadline"]] as const

  test("ok and unset states have no class; a non-string reason is other", () => {
    expect(classifyVerifyReason(undefined, "timed out", table)).toBeUndefined()
    expect(classifyVerifyReason("ok", "timed out", table)).toBeUndefined()
    for (const reason of [undefined, null, 7, {}, ["timed out"]]) expect(classifyVerifyReason("skipped", reason as never, table)).toBe("other")
  })

  test("a fixed text counts only at the start, whole or followed by '; '", () => {
    expect(classifyVerifyReason("failed", "timed out", table)).toBe("deadline")
    expect(classifyVerifyReason("failed", "timed out; 2 of 3 batches failed: x", table)).toBe("deadline")
    expect(classifyVerifyReason("failed", "`proj`: timed out", table)).toBe("deadline")
    expect(classifyVerifyReason("failed", "``my`proj``: timed out", table)).toBe("deadline")
    for (const reason of ["timed out later", "timed outx", "x; timed out", "2 batches failed: timed out", "TIMED OUT", " timed out", "", "`proj`:timed out", "`a`: `b`: timed out"])
      expect(classifyVerifyReason("failed", reason, table), JSON.stringify(reason)).toBe("other")
  })

  test("free text, however long or odd, is never sent: it is one of the fixed classes or other", () => {
    for (const reason of ["`".repeat(20_000), `\`${"a".repeat(20_000)}`, "select * from customers where ssn = '123'", "__proto__", "constructor"]) {
      const started = performance.now()
      expect(classifyVerifyReason("failed", reason, table)).toBe("other")
      expect(performance.now() - started).toBeLessThan(2_000)
    }
  })
})
