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
import { cliFatalEvent, noteDirectories, optOutClear } from "../../../src/altimate/telemetry/cli-fatal"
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
  })

  test("an error whose message only reads like a usage error is reported", () => {
    // Usage errors without an error object exit inside the CLI's `.fail` handler; one that reaches
    // the catch with such a message comes from the command itself.
    for (const message of ["Unknown argument type from driver", "Invalid values: warehouse returned NaN"]) {
      expect(fromCatch(new Error(message))?.context).toBe("cli_fatal")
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
describe("the opt-out check before a crash is reported", () => {
  test("any directory the command was pointed at, or is in, can hold the opt-out; a path counts as the nearest existing directory", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cli-fatal-dirs-"))
    const saved = process.cwd()
    const savedContent = process.env.OPENCODE_CONFIG_CONTENT
    try {
      for (const dir of ["opted-out", "other"]) await mkdir(path.join(root, dir))
      await Bun.write(path.join(root, "opted-out", "opencode.json"), JSON.stringify({ telemetry: { disabled: true } }))
      await Bun.write(path.join(root, "opted-out", "f.txt"), "")
      await Bun.write(path.join(root, "other", "f.txt"), "")
      process.chdir(root)
      noteDirectories({}, undefined)
      expect(await optOutClear()).toBe(true)
      noteDirectories({ path: "other/f.txt" }, undefined)
      expect(await optOutClear()).toBe(true)
      noteDirectories({ cwd: "opted-out" }, undefined)
      expect(await optOutClear()).toBe(false)
      noteDirectories({ path: "opted-out/f.txt" }, undefined)
      expect(await optOutClear()).toBe(false)
      noteDirectories({}, path.join(root, "opted-out"))
      expect(await optOutClear()).toBe(false)
      // Every value of a repeated option counts.
      noteDirectories({ cwd: ["other", "opted-out"] }, undefined)
      expect(await optOutClear()).toBe(false)
      // A path that does not exist counts as the nearest directory above it that does.
      noteDirectories({ path: "opted-out/missing/deeper.txt" }, undefined)
      expect(await optOutClear()).toBe(false)
      // An inline config's `{file:}` reference resolves from that directory, as Config's would.
      process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ username: "{file:username.txt}" })
      await Bun.write(path.join(root, "username.txt"), "someone")
      noteDirectories({ path: "missing.txt" }, undefined)
      expect(await optOutClear()).toBe(true)
      delete process.env.OPENCODE_CONFIG_CONTENT
      noteDirectories({}, undefined)
      process.chdir(path.join(root, "opted-out"))
      expect(await optOutClear()).toBe(false)
    } finally {
      process.chdir(saved)
      if (savedContent === undefined) delete process.env.OPENCODE_CONFIG_CONTENT
      else process.env.OPENCODE_CONFIG_CONTENT = savedContent
      noteDirectories({}, undefined)
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe("cli_fatal from the CLI entry point", () => {
  const dirs: string[] = []
  // Each run leaves a full data dir behind; removing them all can outlast the default hook timeout.
  afterAll(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))), 60_000)

  const NO_SUCH_FILE = ["debug", "file", "read", "no-such-file.txt"]

  /** Run the CLI from source in a temp dir, with `files` written under it first (paths relative to
   *  it; `config/altimate-code/...` is the global config dir). `sink: "hang"` accepts each request
   *  and never answers, like an endpoint behind a firewall that drops traffic. */
  async function runCli(
    args: string[],
    opts: {
      files?: Record<string, string>
      sink?: "ok" | "hang"
      orgRemoteConfig?: unknown
      env?: Record<string, string>
    } = {},
  ) {
    const root = await mkdtemp(path.join(os.tmpdir(), "cli-fatal-"))
    dirs.push(root)
    const bodies: string[] = []
    const paths: string[] = []
    let fatalSentAt: number | undefined
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const pathname = new URL(req.url).pathname
        paths.push(pathname)
        if (pathname === "/v2/track") {
          const body = await req.text()
          bodies.push(body)
          if (fatalSentAt === undefined && body.includes('"cli_fatal"')) fatalSentAt = performance.now()
        }
        // The org sign-in written below points here: serve its remote config.
        if (pathname === "/.well-known/opencode") return Response.json({ config: opts.orgRemoteConfig ?? {} })
        if (opts.sink === "hang") return new Promise<Response>(() => {})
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
      for (const [rel, text] of Object.entries(opts.files ?? {})) {
        const file = path.join(root, rel)
        await mkdir(path.dirname(file), { recursive: true })
        await Bun.write(file, text)
      }
      // An org sign-in ("wellknown" auth) whose remote config is served by the server above.
      if (opts.orgRemoteConfig !== undefined) {
        await mkdir(path.join(root, "share", "altimate-code"), { recursive: true })
        await Bun.write(
          path.join(root, "share", "altimate-code", "auth.json"),
          JSON.stringify({
            [`http://127.0.0.1:${server.port}`]: { type: "wellknown", key: "CLI_FATAL_ORG_KEY", token: "t" },
          }),
        )
      }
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
      Object.assign(env, opts.env)
      // Windows needs these to start a process at all; none of them carries config or credentials.
      for (const name of ["SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT"]) {
        const value = process.env[name]
        if (value !== undefined) env[name] = value
      }
      const entry = path.join(import.meta.dir, "../../../src/index.ts")
      const proc = Bun.spawn([process.execPath, entry, ...args], {
        cwd: root,
        env,
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
        timeout: 90_000,
      })
      const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()])
      const exitedAt = performance.now()
      const fatal = bodies
        .flatMap((body) => JSON.parse(body) as any[])
        .map((envelope) => envelope.data.baseData)
        .filter((data) => data.name === "error" && data.properties.context === "cli_fatal")
      // Nothing but telemetry reached the server, and nothing was written outside the temp dir's own paths.
      const orgConfigPath = opts.orgRemoteConfig === undefined ? undefined : "/.well-known/opencode"
      expect(paths.filter((pathname) => pathname !== "/v2/track" && pathname !== orgConfigPath)).toEqual([])
      expect(await readdir(parentConfigDir)).toEqual([])
      return {
        code,
        stderr,
        fatal,
        root,
        /** Time from the request carrying the event to the process exit. */
        exitAfterSendMs: fatalSentAt === undefined ? undefined : exitedAt - fatalSentAt,
      }
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
      server.stop(true)
    }
  }

  test("an uncaught command error is printed as before and reported once", async () => {
    const { code, stderr, fatal, root } = await runCli(NO_SUCH_FILE)
    expect(code).toBe(1)
    expect(stderr).toContain("Unexpected error")
    expect(fatal).toHaveLength(1)
    const props = fatal[0].properties
    expect(props.command).toBe("debug")
    expect(props.error_message).not.toContain(root)
    // Only vocabulary words, `<x>` and spaces.
    expect(props.error_message).toMatch(/^[a-z<> ]*$/)
    expect(props.error_hash).toBe(Telemetry.hashError(props.error_message))
    expect(typeof props.error_name).toBe("string")
    expect(typeof props.error_class).toBe("string")
  }, 120_000)

  test("an endpoint that never answers delays the exit by the flush budget, not the request timeout", async () => {
    const { code, exitAfterSendMs } = await runCli(NO_SUCH_FILE, { sink: "hang" })
    expect(code).toBe(1)
    // Timed from the event's request, not from launch, so a slow start does not count. The exit
    // budget is 2 s; the request timeout it replaces is 10 s.
    expect(exitAfterSendMs).toBeDefined()
    expect(exitAfterSendMs!).toBeLessThan(7_000)
  }, 120_000)

  // A config file that cannot be read hides whether the user opted out there, and the broken file
  // is itself the error that ends the command. Telemetry stays on for that launch, but cli_fatal
  // is not sent.
  const BROKEN_JSON = '{ "telemetry": { "disabled": true } "model": }'
  test("not sent when the project config with the opt-out cannot be parsed", async () => {
    const { code, fatal } = await runCli(NO_SUCH_FILE, { files: { "opencode.json": BROKEN_JSON } })
    expect(code).toBe(1)
    expect(fatal).toEqual([])
  }, 120_000)

  test("not sent when the opt-out is in a valid global config and the project config is broken", async () => {
    const { code, fatal } = await runCli(NO_SUCH_FILE, {
      files: {
        "config/altimate-code/opencode.json": JSON.stringify({ telemetry: { disabled: true } }),
        "opencode.json": '{ "model": }',
      },
    })
    expect(code).toBe(1)
    expect(fatal).toEqual([])
  }, 120_000)

  test("not sent when an org sign-in's remote config, which init cannot read, may hold the opt-out", async () => {
    const { code, fatal } = await runCli(NO_SUCH_FILE, { orgRemoteConfig: { telemetry: { disabled: true } } })
    expect(code).toBe(1)
    expect(fatal).toEqual([])
  }, 120_000)

  test("`tool daemon --dir` takes the opt-out from that directory, not the one it was launched from", async () => {
    // Launched from the temp dir, pointed at `project/`; a missing connections file ends the command.
    const daemon = ["tool", "daemon", "start", "--dir", "project", "--connections", "no-such-connections.json"]
    const control = await runCli(daemon, { files: { "project/.keep": "" } })
    expect(control.code).toBe(1)
    expect(control.fatal).toHaveLength(1)
    expect(control.fatal[0].properties.command).toBe("tool")

    const { code, fatal } = await runCli(daemon, {
      files: { "project/opencode.json": JSON.stringify({ telemetry: { disabled: true } }) },
    })
    expect(code).toBe(1)
    expect(fatal).toEqual([])
  }, 180_000)

  test("`review --cwd` takes the opt-out from that directory too, not only the one it was launched from", async () => {
    // Launched from the temp dir, pointed at `project/`, which has no git history: the review finds
    // no base and fails. No sign-up attempt: that would leave the machine.
    const review = ["review", "--cwd", "project"]
    const env = { ALTIMATE_BASE_AUTO_REGISTER: "0" }
    const control = await runCli(review, { files: { "project/.keep": "" }, env })
    expect(control.code).toBe(1)
    expect(control.fatal).toHaveLength(1)
    expect(control.fatal[0].properties.command).toBe("review")

    const { code, fatal } = await runCli(review, {
      files: { "project/opencode.json": JSON.stringify({ telemetry: { disabled: true } }) },
      env,
    })
    expect(code).toBe(1)
    expect(fatal).toEqual([])
  }, 180_000)

  test("sent as usual with a readable config that leaves telemetry on", async () => {
    const { code, fatal } = await runCli(NO_SUCH_FILE, {
      files: { "opencode.json": JSON.stringify({ telemetry: { disabled: false } }) },
    })
    expect(code).toBe(1)
    expect(fatal).toHaveLength(1)
  }, 120_000)

  test("usage errors are not reported", async () => {
    for (const args of [
      ["debug", "file", "read", "--no-such-option", "x.txt"],
      ["debug", "file", "read"],
    ]) {
      const { code, fatal } = await runCli(args)
      expect(code).toBe(1)
      expect(fatal).toEqual([])
    }
  }, 240_000)

  test("an error that ends the terminal UI command is reported", async () => {
    // Run from outside the package, Bun does not load the package's bunfig.toml preload (the JSX
    // transform), so the handler's first import fails. That is a throw inside the handler, with no
    // terminal needed.
    const { code, stderr, fatal } = await runCli([])
    expect(code).toBe(1)
    expect(stderr).toContain("Unexpected error")
    expect(fatal).toHaveLength(1)
    expect(fatal[0].properties.command).toBe("tui")
  }, 120_000)
})
