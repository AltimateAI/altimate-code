/**
 * The switch that forbids HTTP trace exporters (#1992). Under the hosted profile, or with
 * ALTIMATE_DISABLE_TRACE_EXPORTERS set, no HttpExporter is built from config, so session
 * traces never leave the machine. `httpExporters` is the one place `run` and the shared
 * trace consumer (`serve`, TUI) build HTTP exporters from config. The resolved config drops
 * them too, for attached clients: see "HTTP trace exporters in the resolved config" in
 * test/config/config.test.ts and the `run --attach` cases in test/cli/run/run-process.test.ts.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { TraceConsumer } from "../../src/altimate/observability/trace-consumer"
import {
  FileExporter,
  HttpExporter,
  httpExporters,
  traceExportersForbidden,
  withoutForbiddenExporters,
} from "../../src/altimate/observability/tracing"
import { Log } from "../../src/altimate/util/log"
import { Config } from "@/config/config"

const FLAG = "ALTIMATE_DISABLE_TRACE_EXPORTERS"
const HOSTED = "ALTIMATE_CODE_HOSTED"
const saved: Record<string, string | undefined> = {}

beforeEach(() => {
  for (const key of [FLAG, HOSTED]) {
    saved[key] = process.env[key]
    delete process.env[key]
  }
})

afterEach(() => {
  for (const key of [FLAG, HOSTED]) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
})

const configured = [
  { name: "probe", endpoint: "https://traces.example.test/ingest", headers: { Authorization: "Bearer s3cret-token" } },
  { name: "second", endpoint: "https://other.example.test/v1" },
]

describe("traceExportersForbidden", () => {
  test("the hosted profile forbids them", () => {
    process.env[HOSTED] = "1"
    expect(traceExportersForbidden()).toBe(true)
  })

  for (const value of ["1", "yes", "true", "TRUE", " on "]) {
    test(`${FLAG}=${JSON.stringify(value)} forbids them`, () => {
      process.env[FLAG] = value
      expect(traceExportersForbidden()).toBe(true)
    })
  }

  for (const value of ["0", "false", "FALSE", "", " 0 ", " FALSE ", "   "]) {
    test(`${FLAG}=${JSON.stringify(value)} leaves them allowed`, () => {
      process.env[FLAG] = value
      expect(traceExportersForbidden()).toBe(false)
    })
  }

  test("neither the hosted profile nor the flag: allowed", () => {
    expect(traceExportersForbidden()).toBe(false)
  })

  test("the hosted profile switched off explicitly: allowed", () => {
    process.env[HOSTED] = "0"
    expect(traceExportersForbidden()).toBe(false)
  })

  for (const value of ["yes", "on", "ture", ""]) {
    test(`a mistyped ${HOSTED}=${JSON.stringify(value)} forbids them`, () => {
      process.env[HOSTED] = value
      expect(traceExportersForbidden()).toBe(true)
    })
  }
})

describe("httpExporters", () => {
  test("builds one HttpExporter per configured exporter when allowed, and logs nothing", () => {
    const warn = spyOn(Log.Default, "warn").mockImplementation(() => {})
    try {
      const built = httpExporters(configured)
      expect(built.map((exp) => exp instanceof HttpExporter)).toEqual([true, true])
      expect(built.map((exp) => exp.name)).toEqual(["probe", "second"])
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  for (const [label, env] of [
    ["the flag", { [FLAG]: "1" }],
    ["the hosted profile", { [HOSTED]: "1" }],
  ] as const) {
    test(`${label} drops every configured exporter with one warning that gives only their count`, () => {
      Object.assign(process.env, env)
      const warn = spyOn(Log.Default, "warn").mockImplementation(() => {})
      // Each list is reported once per process, so each case needs its own.
      const listed = configured.map((exp) => ({
        ...exp,
        endpoint: `${exp.endpoint}?case=${encodeURIComponent(label)}`,
      }))
      try {
        expect(httpExporters(listed)).toEqual([])
        // The same list again, its keys in another order: a reload or another project directory.
        const reordered = listed.map(({ name, ...rest }) => ({ ...rest, name }))
        expect(httpExporters(reordered)).toEqual([])
        expect(warn).toHaveBeenCalledTimes(1)
        const [message, extra] = warn.mock.calls[0]
        expect(extra).toEqual({ count: 2 })
        const logged = JSON.stringify([message, extra])
        for (const secret of ["traces.example.test", "other.example.test", "s3cret-token", "probe", "second"]) {
          expect(logged).not.toContain(secret)
        }
      } finally {
        warn.mockRestore()
      }
    })
  }

  test("no configured exporters: nothing built and nothing logged, even when forbidden", () => {
    process.env[FLAG] = "1"
    const warn = spyOn(Log.Default, "warn").mockImplementation(() => {})
    try {
      expect(httpExporters(undefined)).toEqual([])
      expect(httpExporters([])).toEqual([])
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })
})

describe("withoutForbiddenExporters", () => {
  test("returns a copy without exporters and leaves the config it was given alone", () => {
    process.env[FLAG] = "1"
    const warn = spyOn(Log.Default, "warn").mockImplementation(() => {})
    try {
      const merged = { username: "someone", tracing: { dir: "/traces", exporters: configured } }
      const before = structuredClone(merged)
      expect(withoutForbiddenExporters(merged)).toStrictEqual({
        username: "someone",
        tracing: { dir: "/traces" },
      } as typeof merged)
      expect(merged).toStrictEqual(before)
    } finally {
      warn.mockRestore()
    }
  })
})

// The one place `serve` and the TUI build exporters. The config is handed to it with its exporters
// still listed, so what is under test is the consumer's own guard.
describe("TraceConsumer.loadConfig", () => {
  for (const [label, env, http] of [
    ["neither variable set", {}, 1],
    ["the flag", { [FLAG]: "1" }, 0],
    ["the hosted profile", { [HOSTED]: "1" }, 0],
  ] as const) {
    test(`${label}: one file exporter and ${http ? "one HTTP exporter" : "no HTTP exporter"}`, async () => {
      Object.assign(process.env, env)
      const get = spyOn(Config as any, "get").mockResolvedValue({
        tracing: { dir: "/traces", exporters: [configured[0]] },
      })
      const warn = spyOn(Log.Default, "warn").mockImplementation(() => {})
      try {
        const consumer = new TraceConsumer()
        await consumer.loadConfig()
        const built = consumer["exporters"] ?? []
        expect(built.filter((exp) => exp instanceof FileExporter).length).toBe(1)
        expect(built.filter((exp) => exp instanceof HttpExporter).length).toBe(http)
        expect(built.length).toBe(1 + http)
        expect(consumer.getTraceDirectory()).toBe("/traces")
      } finally {
        get.mockRestore()
        warn.mockRestore()
      }
    })
  }
})
