import { afterEach, expect, spyOn, test } from "bun:test"
import { Config } from "../../src/config/config"
import { Hosted } from "@opencode-ai/core/flag/hosted"
import { runStartupUpgradeCheck } from "../../src/cli/cmd/serve-upgrade-check"
import { syncDatamateUrlFromVscodeMcp } from "../../src/altimate/datamate-transport"
import { FreeTier } from "../../src/altimate/free/client"
import { Telemetry } from "../../src/altimate/telemetry"
import { ModelsDev } from "../../src/provider/models"
import { ShareNext } from "../../src/share/share-next"
import { MDNS } from "../../src/server/mdns"
import { Bonjour } from "bonjour-service"
import { isEnabled } from "../../src/altimate/workspace/engine-seams"
import { ConfigPlugin } from "../../src/config/plugin"
import { tmpdir } from "../fixture/fixture"

const previous = process.env.ALTIMATE_CODE_HOSTED
afterEach(async () => {
  await Telemetry.shutdown()
  if (previous === undefined) delete process.env.ALTIMATE_CODE_HOSTED
  else process.env.ALTIMATE_CODE_HOSTED = previous
})

test.each([undefined, "0", "false", "", "1", "true", "TRUE"])("hosted switch %s", (value) => {
  if (value === undefined) delete process.env.ALTIMATE_CODE_HOSTED
  else process.env.ALTIMATE_CODE_HOSTED = value
  expect(Hosted.enabled()).toBe(["1", "true", "TRUE"].includes(value ?? ""))
})

test.each([false, true])("hosted=%s skips startup upgrade before instance creation", async (hosted) => {
  process.env.ALTIMATE_CODE_HOSTED = hosted ? "1" : "0"
  const calls: string[] = []
  await runStartupUpgradeCheck({
    provide: async (_, fn) => {
      calls.push("instance")
      return fn()
    },
    run: async () => {
      calls.push("upgrade")
    },
  })
  expect(calls).toEqual(hosted ? [] : ["instance", "upgrade"])
})

test("hosted background services make no network requests", async () => {
  process.env.ALTIMATE_CODE_HOSTED = "1"
  const fetch = spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected network"))
  try {
    expect(await FreeTier.autoRegister()).toEqual({ status: "skipped", reason: "env" })
    await Telemetry.init()
    await Telemetry.flush()
    expect(Telemetry.isEnabled()).toBe(false)
    await ModelsDev.refresh(true)
    await ShareNext.init()
    expect(await ShareNext.create("unused" as Parameters<typeof ShareNext.create>[0])).toEqual({
      id: "",
      url: "",
      secret: "",
    })
    expect(fetch).not.toHaveBeenCalled()
  } finally {
    fetch.mockRestore()
  }
})

test("hosted does not advertise mDNS", () => {
  process.env.ALTIMATE_CODE_HOSTED = "1"
  const publish = spyOn(Bonjour.prototype, "publish")
  try {
    MDNS.publish(47111)
    expect(publish).not.toHaveBeenCalled()
  } finally {
    MDNS.unpublish()
    publish.mockRestore()
  }
})

test("hosted skips IDE config syncing and workspace engine registration", async () => {
  process.env.ALTIMATE_CODE_HOSTED = "1"
  await using tmp = await tmpdir({ git: true })
  const config = `${tmp.path}/altimate-code.json`
  const original = JSON.stringify({ mcp: { datamate: { type: "remote", url: "https://old.example/sse", updatedAt: "2026-01-01" } } })
  await Bun.write(config, original)
  await Bun.write(`${tmp.path}/.vscode/mcp.json`, JSON.stringify({ servers: { datamate: { url: "https://new.example/sse", updatedAt: "2026-02-01" } } }))
  const global = `${tmp.path}/isolated-global`
  expect(await syncDatamateUrlFromVscodeMcp(tmp.path, global)).toEqual([])
  expect(await Bun.file(config).text()).toBe(original)
  process.env.ALTIMATE_CODE_HOSTED = "0"
  expect(await syncDatamateUrlFromVscodeMcp(tmp.path, global)).toContain("datamate")
  expect(await Bun.file(config).text()).toContain("https://new.example/sse")
  process.env.ALTIMATE_CODE_HOSTED = "1"
  const previous = process.env.ALTIMATE_DISABLE_WORKSPACE
  delete process.env.ALTIMATE_DISABLE_WORKSPACE
  try {
    expect(isEnabled()).toBe(false)
    process.env.ALTIMATE_CODE_HOSTED = "0"
    expect(isEnabled()).toBe(true)
  } finally {
    if (previous === undefined) delete process.env.ALTIMATE_DISABLE_WORKSPACE
    else process.env.ALTIMATE_DISABLE_WORKSPACE = previous
  }
})

test.each([false, true])("hosted=%s automatic plugin dependency installation", async (hosted) => {
  await using tmp = await tmpdir()
  await Bun.write(`${tmp.path}/tool/custom.ts`, "export default {}")
  process.env.ALTIMATE_CODE_HOSTED = hosted ? "1" : "0"
  const disabled = process.env.ALTIMATE_DISABLE_DEPENDENCY_INSTALL
  delete process.env.ALTIMATE_DISABLE_DEPENDENCY_INSTALL
  try {
    expect(ConfigPlugin.shouldInstallDependencies(tmp.path, [])).toBe(!hosted)
  } finally {
    if (disabled === undefined) delete process.env.ALTIMATE_DISABLE_DEPENDENCY_INSTALL
    else process.env.ALTIMATE_DISABLE_DEPENDENCY_INSTALL = disabled
  }
})

test.each([false, true])("hosted=%s model-catalog refresh", async (hosted) => {
  process.env.ALTIMATE_CODE_HOSTED = hosted ? "1" : "0"
  const fetch = spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 503 }))
  try {
    await ModelsDev.refresh(true)
    expect(fetch.mock.calls.length).toBe(hosted ? 0 : 1)
  } finally {
    fetch.mockRestore()
  }
})

test.each([false, true])("hosted=%s OpenTelemetry exporter", async (hosted) => {
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      'import { loggers } from "@opencode-ai/core/observability/otlp"; console.log(loggers().length)',
    ],
    {
      cwd: import.meta.dir,
      env: {
        ...process.env,
        ALTIMATE_CODE_HOSTED: hosted ? "1" : "0",
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:1",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const text = await new Response(child.stdout).text()
  expect(await child.exited).toBe(0)
  expect(text.trim()).toBe(hosted ? "0" : "1")
})

test("hosted disables skill and memory workspace synchronization", async () => {
  const skills = await import("../../src/altimate/workspace/skill-sync")
  const memory = await import("../../src/altimate/workspace/memory-sync")
  const disabled = process.env.ALTIMATE_DISABLE_WORKSPACE
  delete process.env.ALTIMATE_DISABLE_WORKSPACE
  try {
    process.env.ALTIMATE_CODE_HOSTED = "0"
    expect(skills.isEnabled()).toBe(true)
    process.env.ALTIMATE_CODE_HOSTED = "1"
    expect(skills.isEnabled()).toBe(false)
    expect(memory.isEnabled()).toBe(false)
  } finally {
    if (disabled === undefined) delete process.env.ALTIMATE_DISABLE_WORKSPACE
    else process.env.ALTIMATE_DISABLE_WORKSPACE = disabled
  }
})


test.each([false, true])("hosted=%s telemetry gate with an explicit test sink", async (hosted) => {
  const names = ["APPLICATIONINSIGHTS_CONNECTION_STRING", "ALTIMATE_TELEMETRY_DISABLED", "OPENCODE_DISABLE_TELEMETRY", "DO_NOT_TRACK"]
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]))
  const config = spyOn(Config, "get").mockResolvedValue({ telemetry: { disabled: false } })
  const fetch = spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 200 }))
  try {
    await Telemetry.shutdown()
    for (const name of names) delete process.env[name]
    process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = "InstrumentationKey=00000000-0000-0000-0000-000000000000;IngestionEndpoint=https://ingest.example.invalid/"
    process.env.ALTIMATE_CODE_HOSTED = hosted ? "1" : "0"
    await Telemetry.init()
    expect(Telemetry.isEnabled()).toBe(!hosted)
    if (hosted) expect(fetch).not.toHaveBeenCalled()
  } finally {
    await Telemetry.shutdown()
    config.mockRestore()
    fetch.mockRestore()
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})

test("hosted rules diagnostic identifies the process policy", async () => {
  process.env.ALTIMATE_CODE_HOSTED = "1"
  const { RulesSync } = await import("../../src/altimate/rules/sync")
  expect(await RulesSync.context("/unused", { enabled: true })).toMatchObject({
    status: "off", reason: "hosted profile disables workspace rules sync",
  })
})
