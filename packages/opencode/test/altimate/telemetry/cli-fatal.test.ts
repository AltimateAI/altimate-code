// altimate_change - new file
// cli_fatal telemetry: the error that ended a CLI command, reported from the top-level catch.
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Telemetry } from "../../../src/altimate/telemetry"
import { CliError } from "../../../src/cli/effect-cmd"
import { CancelledError } from "../../../src/cli/ui"

type ErrorEvent = Extract<Telemetry.Event, { type: "error" }>

describe("Telemetry.cliFatalEvent", () => {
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

  test("a crash is reported masked, grouped and attributed to the command", () => {
    Telemetry.setCommand("run")
    const raw =
      "ENOENT: no such file or directory, open /home/jdoe/projects/acme/models.yml (owner jane.doe@example.com) " +
      "x".repeat(800)
    const event = Telemetry.cliFatalEvent(new Error(raw)) as ErrorEvent
    expect(event).toBeDefined()
    expect(event.type).toBe("error")
    expect(event.context).toBe("cli_fatal")
    expect(event.error_name).toBe("Error")
    expect(event.error_message).not.toContain("/home/jdoe")
    expect(event.error_message).not.toContain("jdoe")
    expect(event.error_message).not.toContain("jane.doe@example.com")
    expect(event.error_message.startsWith("ENOENT: no such file or directory")).toBe(true)
    expect(event.error_message.length).toBeLessThanOrEqual(500)
    expect(event.error_class).toBe(Telemetry.classifyError(raw))
    expect(event.error_class).not.toBe("unknown")
    expect(event.error_hash).toBe(Telemetry.hashError(event.error_message))
    expect(event.command).toBe("run")
    expect(event.session_id).toBe(Telemetry.getContext().sessionId)
  })

  test("the error name comes from the subclass, not the generic Error", () => {
    class ManifestParseError extends Error {}
    expect(Telemetry.cliFatalEvent(new ManifestParseError("bad"))?.error_name).toBe("ManifestParseError")
    expect(Telemetry.cliFatalEvent(new TypeError("x is undefined"))?.error_name).toBe("TypeError")
  })

  test("yargs usage errors are not reported", () => {
    const yargsError = Object.assign(new Error("Not enough arguments provided. Expected 1 but received 0."), {
      name: "YError",
    })
    expect(Telemetry.cliFatalEvent(yargsError)).toBeUndefined()
    for (const message of [
      "Unknown argument: frobnicate",
      "Not enough non-option arguments: got 0, need at least 1",
      'Invalid values:\n  Argument: provider, Given: "nope", Choices: "github", "jira"',
    ]) {
      expect(Telemetry.cliFatalEvent(new Error(message))).toBeUndefined()
    }
  })

  test("a user cancel is not reported", () => {
    expect(Telemetry.cliFatalEvent(new CliError({ message: "Sign-in canceled.", exitCode: 130 }))).toBeUndefined()
    expect(Telemetry.cliFatalEvent(new CliError({ message: "", exitCode: 0 }))).toBeUndefined()
    expect(Telemetry.cliFatalEvent(new CancelledError())).toBeUndefined()
  })

  test("a CliError that fails the command is reported under its own name", () => {
    const plain = Telemetry.cliFatalEvent(new CliError({ message: "Share data was not valid JSON" }))
    expect(plain?.error_name).toBe("CliError")
    expect(plain?.error_message).toBe("Share data was not valid JSON")
    expect(Telemetry.cliFatalEvent(new CliError({ message: "review failed", exitCode: 3 }))?.error_name).toBe(
      "CliError",
    )
  })

  test("a thrown non-Error gets a name from its type", () => {
    const fromString = Telemetry.cliFatalEvent("failed reading /home/jdoe/.config/app.json") as ErrorEvent
    expect(fromString.error_name).toBe("thrown_string")
    expect(fromString.error_message).not.toContain("jdoe")
    expect(fromString.error_hash).toBe(Telemetry.hashError(fromString.error_message))
    expect(Telemetry.cliFatalEvent(undefined)?.error_name).toBe("thrown_undefined")
    expect(Telemetry.cliFatalEvent(undefined)?.error_message).toBe("")
    expect(Telemetry.cliFatalEvent(null)?.error_name).toBe("thrown_null")
    expect(Telemetry.cliFatalEvent(42)?.error_message).toBe("42")
    expect(Telemetry.cliFatalEvent({ code: 7 })?.error_name).toBe("object")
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
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        bodies.push(await req.text())
        return new Response("{}")
      },
    })
    try {
      const home = path.join(root, "home")
      const env: Record<string, string | undefined> = {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        OPENCODE_TEST_HOME: home,
        XDG_DATA_HOME: path.join(root, "share"),
        XDG_CACHE_HOME: path.join(root, "cache"),
        XDG_CONFIG_HOME: path.join(root, "config"),
        XDG_STATE_HOME: path.join(root, "state"),
        APPLICATIONINSIGHTS_CONNECTION_STRING: `InstrumentationKey=00000000-0000-0000-0000-000000000000;IngestionEndpoint=http://127.0.0.1:${server.port}/`,
      }
      for (const flag of [
        "ALTIMATE_TELEMETRY_DISABLED",
        "OPENCODE_DISABLE_TELEMETRY",
        "DO_NOT_TRACK",
        "ALTIMATE_CLI_DISABLE_TELEMETRY",
      ])
        delete env[flag]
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
      expect(props.error_hash).toBe(Telemetry.hashError(props.error_message))
      expect(typeof props.error_name).toBe("string")
      expect(typeof props.error_class).toBe("string")
    } finally {
      server.stop(true)
    }
  }, 120_000)
})
