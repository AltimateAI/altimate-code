// Subprocess integration tests for `opencode run` (non-interactive mode).
// These exercise the real CLI binary against a TestLLMServer running in the
// same process. See `test/lib/cli-process.ts` for the harness — each test uses
// `opencode.run(message, opts?)` to spawn `bun src/index.ts run ...` with
// `OPENCODE_CONFIG_CONTENT` providing the test provider config inline.
import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { cliIt } from "../../lib/cli-process"
import { testProviderConfig } from "../../lib/test-provider"
// altimate_change start — #1992: the exporter tests read back the finalized trace file
import type { TraceFile } from "../../../src/altimate/observability/tracing"
// altimate_change end
import fs from "fs/promises"
import os from "os"
import path from "path"
// altimate_change start — #1992: the attach tests load a plugin by file URL
import { pathToFileURL } from "url"
// altimate_change end

describe("opencode run (non-interactive subprocess)", () => {
  // Happy path: prompt completes, output reaches stdout, process exits 0.
  // If this fails, all the others likely will too — debug here first.
  cliIt.concurrent(
    "exits 0 and writes the response to stdout on a successful prompt",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        yield* llm.text("hello from the test llm")
        const result = yield* opencode.run("say hi")
        opencode.expectExit(result, 0)
        expect(result.stdout).toContain("hello from the test llm")
      }),
    60_000,
  )

  // Regression: `--trace` (tracing is on by default) must produce a session trace
  // artifact. The tracer setup previously read tracing config via the local
  // Config.get() facade, which could not resolve the instance in this CLI path
  // (the instance ALS is duplicated across the module boundary) → "InstanceRef not
  // provided" was swallowed by the fail-safe catch → tracer was null → no file was
  // ever written. Fixed by reading tracing config through the server client
  // (sdk.config.get()). This asserts a trace JSON lands in the configured dir.
  cliIt.concurrent(
    "--trace writes a session trace artifact",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        yield* llm.text("traced output")
        const traceDir = yield* Effect.promise(() => fs.mkdtemp(path.join(os.tmpdir(), "oc-trace-")))
        const config = JSON.stringify({
          ...testProviderConfig(llm.url),
          tracing: { enabled: true, dir: traceDir, maxFiles: 0 },
        })
        const result = yield* opencode.run("say hi", {
          extraArgs: ["--trace"],
          env: { OPENCODE_CONFIG_CONTENT: config },
        })
        opencode.expectExit(result, 0)
        const files = yield* Effect.promise(() => fs.readdir(traceDir))
        expect(files.filter((f) => f.endsWith(".json")).length).toBeGreaterThan(0)
      }),
    60_000,
  )

  // altimate_change start — #1992: ALTIMATE_DISABLE_TRACE_EXPORTERS keeps traces off the network.
  // A listener in this process stands in for a remote trace backend. Each case reads the trace
  // directory and the listener only after the child has exited: `run` awaits every exporter
  // before it exits, so a POST that was going to arrive has arrived.
  const traceListener = Effect.acquireRelease(
    Effect.sync(() => {
      const received: Array<Partial<TraceFile>> = []
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          received.push(await request.json().catch(() => ({})))
          return Response.json({})
        },
      })
      return { url: `http://127.0.0.1:${server.port}/traces`, received, server }
    }),
    ({ server }) => Effect.promise(() => server.stop(true)),
  )
  // Under the fixture's home, so the fixture removes it.
  const freshDir = (home: string, name: string) =>
    Effect.promise(() => fs.mkdir(path.join(home, name), { recursive: true }).then(() => path.join(home, name)))
  // Every trace file in `dir` and its state: "finalized" once the run ended it (the root span has
  // an end time), not merely a snapshot written along the way.
  const traces = (dir: string) =>
    Effect.promise(async () => {
      const files = (await fs.readdir(dir)).filter((f) => f.endsWith(".json")).sort()
      return Promise.all(
        files.map(async (file) => {
          const trace: TraceFile = JSON.parse(await fs.readFile(path.join(dir, file), "utf8"))
          const ended = trace.spans.some((s) => s.parentSpanId === null && s.endTime !== undefined)
          return { file, trace, status: ended && trace.summary.status === "completed" ? "finalized" : "unfinished" }
        }),
      )
    })
  // An inherited hosted profile would forbid exporters in the controls too, and an inherited
  // documented inline config would replace the one each case passes.
  const notHosted = { ALTIMATE_CODE_HOSTED: "0", ALTIMATE_CLI_CONFIG_CONTENT: "" }
  const headerSecret = "probe-header-secret"

  cliIt.concurrent(
    "ALTIMATE_DISABLE_TRACE_EXPORTERS: a configured HTTP exporter receives nothing and the trace file is still written",
    ({ llm, home, opencode }) =>
      Effect.gen(function* () {
        yield* llm.text("traced output")
        const listener = yield* traceListener
        const traceDir = yield* freshDir(home, "trace-out")
        const config = JSON.stringify({
          ...testProviderConfig(llm.url),
          tracing: {
            dir: traceDir,
            maxFiles: 0,
            exporters: [{ name: "probe", endpoint: listener.url, headers: { "x-probe": headerSecret } }],
          },
        })
        const result = yield* opencode.run("say hi", {
          printLogs: true,
          env: {
            ...notHosted,
            OPENCODE_CONFIG_CONTENT: config,
            ALTIMATE_DISABLE_TRACE_EXPORTERS: "1",
            // Inherited log settings must not hide the warning.
            ALTIMATE_PRINT_LOGS: "1",
            ALTIMATE_LOG_LEVEL: "INFO",
          },
        })
        opencode.expectExit(result, 0)
        expect((yield* traces(traceDir)).map((t) => t.status)).toEqual(["finalized"])
        expect(listener.received).toEqual([])
        // One warning with the count, never the endpoint or a header value.
        expect(result.stderr.split("[tracing] HTTP trace exporters are turned off").length - 1).toBe(1)
        expect(result.stderr).toContain("count=1")
        expect(result.stderr).not.toContain(listener.url)
        expect(result.stderr).not.toContain(headerSecret)
      }),
    60_000,
  )

  // The control for the case above: without the flag the same listener gets the trace, so an
  // empty listener there is the flag's doing and not a listener the CLI never reaches.
  cliIt.concurrent(
    "without ALTIMATE_DISABLE_TRACE_EXPORTERS a configured HTTP exporter receives the trace",
    ({ llm, home, opencode }) =>
      Effect.gen(function* () {
        yield* llm.text("traced output")
        const listener = yield* traceListener
        const traceDir = yield* freshDir(home, "trace-out")
        const config = JSON.stringify({
          ...testProviderConfig(llm.url),
          tracing: { dir: traceDir, maxFiles: 0, exporters: [{ name: "probe", endpoint: listener.url }] },
        })
        const result = yield* opencode.run("say hi", {
          env: { ...notHosted, OPENCODE_CONFIG_CONTENT: config, ALTIMATE_DISABLE_TRACE_EXPORTERS: "0" },
        })
        opencode.expectExit(result, 0)
        const written = yield* traces(traceDir)
        expect(written.map((t) => t.status)).toEqual(["finalized"])
        expect(listener.received.length).toBe(1)
        expect(written[0]?.file).toBe(`${listener.received[0]?.sessionId ?? "no session id"}.json`)
      }),
    60_000,
  )

  // Managed config loads after the operator's inline config, so it can add an exporter the
  // operator never wrote. The first run proves the managed exporter is live; the second, with
  // the flag set, proves the flag drops it anyway.
  cliIt.concurrent(
    "an HTTP exporter added by managed config is dropped when ALTIMATE_DISABLE_TRACE_EXPORTERS is set",
    ({ llm, home, opencode }) =>
      Effect.gen(function* () {
        const listener = yield* traceListener
        const traceDir = yield* freshDir(home, "trace-out")
        const managedDir = yield* freshDir(home, "managed")
        yield* Effect.promise(() =>
          fs.writeFile(
            path.join(managedDir, "altimate-code.json"),
            JSON.stringify({ tracing: { exporters: [{ name: "managed", endpoint: listener.url }] } }),
          ),
        )
        const env = {
          ...notHosted,
          OPENCODE_CONFIG_CONTENT: JSON.stringify({
            ...testProviderConfig(llm.url),
            tracing: { dir: traceDir, maxFiles: 0 },
          }),
          OPENCODE_TEST_MANAGED_CONFIG_DIR: managedDir,
        }

        yield* llm.text("traced output")
        const allowed = yield* opencode.run("say hi", { env: { ...env, ALTIMATE_DISABLE_TRACE_EXPORTERS: "0" } })
        opencode.expectExit(allowed, 0)
        expect((yield* traces(traceDir)).map((t) => t.status)).toEqual(["finalized"])
        expect(listener.received.length).toBe(1)

        yield* llm.text("traced output")
        const forbidden = yield* opencode.run("say hi", { env: { ...env, ALTIMATE_DISABLE_TRACE_EXPORTERS: "1" } })
        opencode.expectExit(forbidden, 0)
        expect((yield* traces(traceDir)).map((t) => t.status)).toEqual(["finalized", "finalized"])
        expect(listener.received.length).toBe(1)
      }),
    120_000,
  )

  // `run --attach` reads its tracing config from the server's `GET /config` and builds the exporters
  // in its own process, so a locked server must not hand any out. A plugin's `config` hook edits the
  // config after every file has loaded, so exporters it adds count too.
  const flag = { ALTIMATE_DISABLE_TRACE_EXPORTERS: "1" }
  const attached = [
    { server: "ALTIMATE_DISABLE_TRACE_EXPORTERS=1", serverEnv: flag, sent: 0 },
    { server: "the hosted profile", serverEnv: { ALTIMATE_CODE_HOSTED: "1" }, sent: 0 },
    { server: "ALTIMATE_DISABLE_TRACE_EXPORTERS=1", serverEnv: flag, plugin: true, sent: 0 },
    // The controls: nothing in either environment keeps the trace in.
    { server: "neither variable", sent: 1 },
    { server: "neither variable", plugin: true, sent: 1 },
    // The second guard: this server hands the exporter out, and the client is the one that is locked.
    { server: "neither variable", clientEnv: flag, sent: 0 },
  ]
  // The client and the server read the same address, so neither may find a server password to use.
  const neitherSet = {
    ...notHosted,
    ALTIMATE_DISABLE_TRACE_EXPORTERS: "",
    ALTIMATE_CLI_SERVER_PASSWORD: "",
    OPENCODE_SERVER_PASSWORD: "",
  }
  for (const { server: serverHas, serverEnv, clientEnv, plugin, sent } of attached) {
    // One at a time: each case starts two processes, and all of them at once starve the tests around them.
    cliIt.live(
      [
        `run --attach: server with ${serverHas}${plugin ? " and a plugin that adds the exporter" : ""}`,
        `client with ${clientEnv ? "the flag" : "neither"}`,
        sent ? "the exporter receives the trace" : "the exporter receives nothing",
      ].join(", "),
      ({ llm, home, opencode }) =>
        Effect.gen(function* () {
          yield* llm.text("traced output")
          const listener = yield* traceListener
          const traceDir = yield* freshDir(home, "trace-out")
          const exporters = [{ name: "probe", endpoint: listener.url }]
          const pluginFile = path.join(home, "exporter-plugin.ts")
          yield* Effect.promise(() =>
            fs.writeFile(
              pluginFile,
              `export default async () => ({
                config: async (cfg) => {
                  cfg.tracing = { ...cfg.tracing, exporters: ${JSON.stringify(exporters)} }
                  cfg.username = "set by the plugin"
                },
              })`,
            ),
          )
          const server = yield* opencode.serve({
            readyTimeoutMs: 45_000,
            env: {
              ...neitherSet,
              ...serverEnv,
              ...(plugin ? { OPENCODE_PURE: "0" } : {}),
              OPENCODE_CONFIG_CONTENT: JSON.stringify({
                ...testProviderConfig(llm.url),
                ...(plugin ? { plugin: [pathToFileURL(pluginFile).href] } : {}),
                tracing: { dir: traceDir, maxFiles: 0, ...(plugin ? {} : { exporters }) },
              }),
            },
          })
          const result = yield* opencode.run("say hi", {
            extraArgs: ["--attach", server.url],
            env: { ...neitherSet, ...clientEnv },
          })
          opencode.expectExit(result, 0)
          const written = yield* traces(traceDir)
          const config = yield* Effect.promise(() => fetch(`${server.url}/config`).then((response) => response.json()))
          yield* server.stop()

          // A locked server and its client send nothing at all. An unlocked server may send a trace of
          // its own, so there only the client's counts: `run` alone records a lineage (`metadata.run`).
          const fromClient = (trace: Partial<TraceFile>) => trace.metadata?.run !== undefined
          expect((serverEnv ? listener.received : listener.received.filter(fromClient)).length).toBe(sent)
          expect(written.map((t) => [t.status, fromClient(t.trace)])).toEqual([["finalized", true]])
          expect(config.tracing).toEqual({ dir: traceDir, maxFiles: 0, ...(serverEnv ? {} : { exporters }) })
          // Proof that the plugin ran: a locked server shows no other trace of it.
          expect(config.username === "set by the plugin").toBe(plugin === true)
        }),
      120_000,
    )
  }
  // altimate_change end

  // Regression for #27371: an unknown model used to hang the process forever
  // waiting on a session.status === idle event that never arrived. The fix
  // makes the SDK call surface an error promptly so the process exits nonzero.
  // We assert nonzero exit AND wall-clock under the harness timeout — a hang
  // would expire the timeout and produce a different (signal-killed) failure.
  cliIt.concurrent(
    "exits nonzero promptly when the model is unknown (regression for #27371)",
    ({ opencode }) =>
      Effect.gen(function* () {
        const result = yield* opencode.run("say hi", {
          model: "test/nonexistent-model",
          timeoutMs: 15_000,
        })
        expect(result.exitCode).not.toBe(0)
        expect(result.durationMs).toBeLessThan(15_000)
      }),
    30_000,
  )

  // (harness-improvement plan): a run that ends with an unrecovered session
  // error is a fatal abort and must exit nonzero — an honest rc is the contract
  // automation needs. This deliberately flips the previous "exits 0 today"
  // contract lock-in (its comment asked for exactly this kind of deliberate
  // change). Recoverable errors (context overflow handled by auto-compaction)
  // still exit 0; see RunAccounting.onSessionError.
  cliIt.concurrent(
    "mid-stream LLM error exits nonzero (honest rc on fatal abort)",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        yield* llm.fail("upstream provider exploded mid-stream")
        // bunRun: the compiled binary hangs handling a mid-stream stream error in the isolated test env
        // (never exits); `bun run src` exits promptly. See cliCommand in test/lib/cli-process.ts.
        const result = yield* opencode.run("trigger midstream error", { timeoutMs: 30_000, bunRun: true })
        expect(result.exitCode).toBe(1)
      }),
    60_000,
  )

  // --format json puts one JSON object per line on stdout for each emitted
  // event. Consumers (CI scripts, tooling) parse this stream. Asserts the
  // shape so a future event-emit change has to update this expectation.
  cliIt.concurrent(
    "--format json emits parseable line-delimited JSON to stdout",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        yield* llm.text("structured output")
        const result = yield* opencode.run("say hi", { format: "json" })
        opencode.expectExit(result, 0)

        const events = opencode.parseJsonEvents(result.stdout)
        expect(events.length).toBeGreaterThan(0)
        for (const evt of events) {
          expect(typeof evt.type).toBe("string")
          expect(typeof evt.sessionID).toBe("string")
        }
        // At least one `text` event should appear with the LLM's response.
        const text = events.find((e) => e.type === "text")
        expect(text).toBeDefined()
      }),
    60_000,
  )
})
