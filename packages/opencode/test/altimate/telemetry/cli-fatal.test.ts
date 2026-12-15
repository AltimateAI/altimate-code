// altimate_change - new file
// cli_fatal telemetry: the error that ended a CLI command, reported from the top-level catch.
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Telemetry } from "../../../src/altimate/telemetry"
import { CliError } from "../../../src/cli/effect-cmd"
import { CancelledError } from "../../../src/cli/ui"
import { FormatError } from "../../../src/cli/error"
import { cliFatalEvent } from "../../../src/altimate/telemetry/cli-fatal"
import { ERROR_VOCABULARY, templateErrorMessage } from "../../../src/altimate/telemetry/error-detail"

type ErrorEvent = Extract<Telemetry.Event, { type: "error" }>

/** The top-level catch in src/index.ts: default exit code 1, FormatError (which applies a CliError's
 *  own code), then the event built from the error and the resulting exit code. */
function fromCatch(error: unknown) {
  const saved = process.exitCode
  try {
    process.exitCode = 1
    FormatError(error)
    return cliFatalEvent(error, process.exitCode)
  } finally {
    process.exitCode = saved
  }
}

describe("cliFatalEvent", () => {
  // setCommand publishes ALTIMATE_CLI_COMMAND for worker threads; restore it for later suites.
  let savedCommand: string | undefined
  beforeEach(() => {
    savedCommand = process.env.ALTIMATE_CLI_COMMAND
  })
  afterEach(() => {
    if (savedCommand === undefined) delete process.env.ALTIMATE_CLI_COMMAND
    else process.env.ALTIMATE_CLI_COMMAND = savedCommand
    Telemetry.resetFirstRunStateForTest()
  })

  test("a crash is reported in the fixed error vocabulary, grouped and attributed to the command", () => {
    Telemetry.setCommand("run")
    const raw =
      "connection refused: password=Winter2026! --password x at /home/jdoe/projects/acme/models.yml " +
      "for jane.doe@example.com\nsecond line " +
      "y".repeat(800)
    const event = fromCatch(new Error(raw)) as ErrorEvent
    expect(event).toBeDefined()
    expect(event.type).toBe("error")
    expect(event.context).toBe("cli_fatal")
    expect(event.error_name).toBe("Error")
    for (const secret of [
      "password",
      "Winter2026",
      "Winter",
      "2026",
      "/home",
      "jdoe",
      "acme",
      "models.yml",
      "jane.doe",
      "example.com",
      "second",
    ])
      expect(event.error_message.toLowerCase()).not.toContain(secret.toLowerCase())
    expect(event.error_message.startsWith("connection refused <x>")).toBe(true)
    expect(event.error_message).toBe(templateErrorMessage(raw))
    expect(event.error_message.length).toBeLessThanOrEqual(200)
    expect(event.error_class).toBe(Telemetry.classifyError(raw))
    expect(event.error_class).not.toBe("unknown")
    expect(event.error_hash).toBe(Telemetry.hashError(templateErrorMessage(raw)))
    expect(event.command).toBe("run")
    expect(event.session_id).toBe(Telemetry.getContext().sessionId)
  })

  test("a message in the vocabulary stays readable, and errors of the same shape group together", () => {
    const words = ["could", "not", "open", "file", "permission", "denied"]
    for (const word of words) expect(ERROR_VOCABULARY.has(word)).toBe(true)
    const event = fromCatch(new Error("Could not open file: permission denied")) as ErrorEvent
    expect(event.error_message).toBe(words.join(" "))
    const a = fromCatch(new Error("Could not open file /qzx/jdoe/kpl.yml: permission denied")) as ErrorEvent
    const b = fromCatch(new Error("Could not open file /vbn/rsmith/mrt.yml: permission denied")) as ErrorEvent
    expect(a.error_message).toBe("could not open file <x> permission denied")
    expect(a.error_message).toBe(b.error_message)
    expect(a.error_hash).toBe(b.error_hash)
  })

  test("the error name comes from the subclass, not the generic Error", () => {
    class ManifestParseError extends Error {}
    expect(fromCatch(new ManifestParseError("bad"))?.error_name).toBe("ManifestParseError")
    expect(fromCatch(new TypeError("x is undefined"))?.error_name).toBe("TypeError")
  })

  test("yargs usage errors are not reported", () => {
    const yargsError = Object.assign(new Error("Not enough arguments provided. Expected 1 but received 0."), {
      name: "YError",
    })
    expect(fromCatch(yargsError)).toBeUndefined()
    for (const message of [
      "Unknown argument: frobnicate",
      "Not enough non-option arguments: got 0, need at least 1",
      'Invalid values:\n  Argument: provider, Given: "nope", Choices: "github", "jira"',
    ]) {
      expect(fromCatch(new Error(message))).toBeUndefined()
    }
  })

  test("a user cancel is not reported", () => {
    expect(fromCatch(new CliError({ message: "Sign-in canceled.", exitCode: 130 }))).toBeUndefined()
    expect(fromCatch(new CliError({ message: "", exitCode: 0 }))).toBeUndefined()
    expect(fromCatch(new CancelledError())).toBeUndefined()
  })

  test("a CliError that fails the command is reported under its own name", () => {
    const plain = fromCatch(new CliError({ message: "Share data was not valid JSON" }))
    expect(plain?.error_name).toBe("CliError")
    expect(plain?.error_message).toBe(templateErrorMessage("Share data was not valid JSON"))
    expect(fromCatch(new CliError({ message: "review failed", exitCode: 3 }))?.error_name).toBe("CliError")
  })

  test("a thrown non-Error gets a name from its type", () => {
    const fromString = fromCatch("failed reading /home/jdoe/.config/app.json") as ErrorEvent
    expect(fromString.error_name).toBe("thrown_string")
    expect(fromString.error_message).not.toContain("jdoe")
    expect(fromString.error_hash).toBe(Telemetry.hashError(fromString.error_message))
    expect(fromCatch(undefined)?.error_name).toBe("thrown_undefined")
    expect(fromCatch(undefined)?.error_message).toBe("")
    expect(fromCatch(null)?.error_name).toBe("thrown_null")
    expect(fromCatch(42)?.error_message).toBe("")
    expect(fromCatch({ code: 7 })?.error_name).toBe("object")
  })

  test("a cancel is what the CLI formatter treats as one, whatever its _tag", () => {
    const relabelled = Object.assign(new Error("cancelled"), { name: "UICancelledError", _tag: "AdapterError" })
    expect(FormatError(relabelled)).toBe("")
    expect(fromCatch(relabelled)).toBeUndefined()
    expect(fromCatch({ _tag: "UICancelledError", name: "Other" })).toBeUndefined()
  })

  test("a yargs error is recognised by its name, whatever its _tag", () => {
    const relabelled = Object.assign(new Error("Too many arguments provided."), { name: "YError", _tag: "Wrapped" })
    expect(fromCatch(relabelled)).toBeUndefined()
  })

  test("the exit code decides a non-failure, not a CliError look-alike", () => {
    // Named CliError but not tagged one: FormatError leaves the exit code at 1, so it is a failure.
    const lookalike = Object.assign(new Error("not really cancelled"), { name: "CliError", exitCode: 130 })
    expect(fromCatch(lookalike)?.context).toBe("cli_fatal")
    // Tagged CliError under another name: FormatError applies its 130, so it is a cancel.
    const tagged = Object.assign(new Error("cancelled"), { _tag: "CliError", name: "Other", exitCode: 130 })
    expect(fromCatch(tagged)).toBeUndefined()
    expect(cliFatalEvent(new Error("x"), 130)).toBeUndefined()
    expect(cliFatalEvent(new Error("x"), "0")).toBeUndefined()
    expect(cliFatalEvent(new Error("x"), 1)?.context).toBe("cli_fatal")
    expect(cliFatalEvent(new Error("x"), undefined)?.context).toBe("cli_fatal")
  })

  test("a name that is not an identifier is never sent", () => {
    const email = "jane.doe@example.com"
    const named = fromCatch(Object.assign(new Error("boom"), { name: email })) as ErrorEvent
    expect(named.error_name).toBe("Error")
    expect(JSON.stringify(named)).not.toContain(email)
    expect(fromCatch(Object.assign(new Error("boom"), { _tag: email }))?.error_name).toBe("Error")
    expect(fromCatch({ name: email, message: "boom" })?.error_name).toBe("object")
    // A thrown plain object carries data, not a class: none of its fields name the error
    expect(fromCatch(JSON.parse('{"constructor":{"name":"tenant-42.internal"},"message":"failed"}'))?.error_name).toBe(
      "object",
    )
    expect(fromCatch({ name: "tenant-42", message: "failed" })?.error_name).toBe("object")
    expect(fromCatch({ _tag: "tenant-42", message: "failed" })?.error_name).toBe("object")
    // An own `constructor` field on an Error doesn't stand in for its class
    const spoofed = Object.assign(new Error("boom"), { constructor: { name: "tenant-42.internal" } })
    expect(fromCatch(spoofed)?.error_name).toBe("Error")
    expect(fromCatch(Object.assign(new Error("boom"), { name: "/home/jdoe/x" }))?.error_name).toBe("Error")
    expect(fromCatch(Object.assign(new Error("boom"), { name: "A".repeat(101) }))?.error_name).toBe("Error")
  })
})

// End to end through the real entry point: a command that dies with an uncaught error reaches the
// top-level catch, which reports it to the App Insights endpoint. The endpoint is a local server.
describe("cli_fatal from the CLI entry point", () => {
  const dirs: string[] = []
  afterAll(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))))

  test("an uncaught command error is printed as before and reported once", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cli-fatal-"))
    dirs.push(root)
    const bodies: string[] = []
    const paths: string[] = []
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const pathname = new URL(req.url).pathname
        paths.push(pathname)
        if (pathname === "/v2/track") bodies.push(await req.text())
        return new Response("{}")
      },
    })
    // Overrides a developer's shell may carry: an auth entry that would make the child fetch this
    // server's `/.well-known/opencode`, and a config dir the child would write a .gitignore into.
    const parentConfigDir = path.join(root, "parent-config")
    await mkdir(parentConfigDir, { recursive: true })
    const overrides: Record<string, string> = {
      OPENCODE_AUTH_CONTENT: JSON.stringify({
        [`http://127.0.0.1:${server.port}`]: { type: "wellknown", key: "CLI_FATAL_TEST_KEY", token: "t" },
      }),
      OPENCODE_CONFIG_DIR: parentConfigDir,
      OPENCODE_CONFIG: path.join(parentConfigDir, "parent.json"),
      OPENCODE_CONFIG_CONTENT: "{}",
    }
    const saved = Object.fromEntries(Object.keys(overrides).map((name) => [name, process.env[name]]))
    Object.assign(process.env, overrides)
    try {
      const home = path.join(root, "home")
      const tmp = path.join(root, "tmp")
      await Promise.all([home, tmp].map((dir) => mkdir(dir, { recursive: true })))
      // An allowlist, not the parent's env: config, auth and endpoint overrides in the parent
      // (OPENCODE_AUTH_CONTENT, OPENCODE_CONFIG*, ...) must not reach the child, so it neither
      // fetches anything nor writes outside its temp dir. Every path below is inside it.
      const env: Record<string, string> = {
        PATH: process.env.PATH ?? "",
        HOME: home,
        USERPROFILE: home,
        TMPDIR: tmp,
        TEMP: tmp,
        TMP: tmp,
        XDG_DATA_HOME: path.join(root, "share"),
        XDG_CACHE_HOME: path.join(root, "cache"),
        XDG_CONFIG_HOME: path.join(root, "config"),
        XDG_STATE_HOME: path.join(root, "state"),
        OPENCODE_TEST_HOME: home,
        OPENCODE_TEST_STATE_HOME: path.join(root, "test-state"),
        OPENCODE_TEST_MANAGED_CONFIG_DIR: path.join(root, "managed"),
        NODE_ENV: "test",
        OPENCODE_MODELS_PATH: path.join(import.meta.dir, "../../tool/fixtures/models-api.json"),
        OPENCODE_DISABLE_MODELS_FETCH: "1",
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        OPENCODE_DISABLE_LSP_DOWNLOAD: "1",
        OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
        OPENCODE_DISABLE_PROJECT_COPY_REFRESH: "1",
        ALTIMATE_DISABLE_WORKSPACE: "1",
        ALTIMATE_DISABLE_DEPENDENCY_INSTALL: "1",
        ALTIMATE_CODE_DISABLE_OS_CREDENTIAL_STORE: "1",
        APPLICATIONINSIGHTS_CONNECTION_STRING: `InstrumentationKey=00000000-0000-0000-0000-000000000000;IngestionEndpoint=http://127.0.0.1:${server.port}/`,
      }
      // Windows needs these to start a process at all; none of them carries config or credentials.
      for (const name of ["SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT"]) {
        const value = process.env[name]
        if (value !== undefined) env[name] = value
      }
      const entry = path.join(import.meta.dir, "../../../src/index.ts")
      const proc = Bun.spawn([process.execPath, entry, "debug", "file", "read", "no-such-file.txt"], {
        cwd: root,
        env,
        stdout: "ignore",
        stderr: "pipe",
        timeout: 90_000,
      })
      const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()])
      expect(code).toBe(1)
      expect(stderr).toContain("Unexpected error")
      const fatal = bodies
        .flatMap((body) => JSON.parse(body) as any[])
        .map((envelope) => envelope.data.baseData)
        .filter((data) => data.name === "error" && data.properties.context === "cli_fatal")
      expect(fatal).toHaveLength(1)
      const props = fatal[0].properties
      expect(props.command).toBe("debug")
      expect(props.error_message).not.toContain(root)
      // Only vocabulary words, `<x>` and spaces.
      expect(props.error_message).toMatch(/^[a-z<> ]*$/)
      expect(props.error_hash).toBe(Telemetry.hashError(props.error_message))
      expect(typeof props.error_name).toBe("string")
      expect(typeof props.error_class).toBe("string")
      // Nothing but telemetry reached the server, and nothing was written outside the temp dir's own paths.
      expect(paths.filter((pathname) => pathname !== "/v2/track")).toEqual([])
      expect(await readdir(parentConfigDir)).toEqual([])
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
      server.stop(true)
    }
  }, 120_000)
})
