// altimate_change - new file
//
// dbt_lineage's note when the running dbt adapter's last parse had errors (dbt Fusion writes a manifest
// without what failed to parse): its answers and its failures lead with the note while the mark is set,
// and drop it after a clean parse; a read-only call, a call with no adapter running and a manifest the
// adapter's parse didn't write carry none. impact_analysis and dbt_map_relations, which read the same
// manifest, carry it by the same rules. The adapter is replaced through `dbtAdapterInternals`; the mark is
// recorded on it through dbt-tools' own recorder, the one its adapter's parse event feeds.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import type { Tool } from "@/tool/tool"
import { SessionID, MessageID } from "@/session/schema"
import { Dispatcher } from "@/altimate/native"
import { dbtAdapterInternals, getDbtAdapter, resetDbtAdapter } from "@/altimate/native/connections/register"
import { DbtLineageTool, type ModelLineage } from "@/altimate/tools/dbt-lineage"
import { DbtMapRelationsTool } from "@/altimate/tools/dbt-map-relations"
import { ImpactAnalysisTool } from "@/altimate/tools/impact-analysis"
import { structuredResult } from "@/altimate/mcp-server/server"
import { recordPartialManifest } from "../../../dbt-tools/src/partial-manifest"
import { initTool } from "./tool-fixture"

const ctx: Tool.Context = {
  sessionID: SessionID.make("ses_dbt_lineage_partial"),
  messageID: MessageID.make("msg_dbt_lineage_partial"),
  agent: "analyst",
  abort: new AbortController().signal,
  messages: [],
  metadata: () => Effect.void,
  ask: () => Effect.void,
}

const CUSTOMERS = "model.jaffle_shop.customers"
const TRACE: ModelLineage = {
  version: 1,
  project: "jaffle_shop",
  dialect: "duckdb",
  focus: { uniqueId: CUSTOMERS, name: "customers" },
  nodes: [{ uniqueId: CUSTOMERS, name: "customers", type: "model", direction: "focus", depth: 0, parents: [], columns: [] }],
  columnLineage: [],
  confidence: "high",
  errors: [],
  stats: { nodes: 1, edges: 0 },
}
const MISSING_REF = "Ref 'stg_orderz' not found in project.\n  --> models/customers.sql:9:19"
const NOTE = "This graph is missing parts because models/customers.sql failed to parse."

let project: string
let other: string

/** The manifest answer, as `dbt.lineage` returns it. */
const manifestOnly = () =>
  spyOn(Dispatcher, "call").mockImplementation((async (method: string) => {
    if (method !== "dbt.lineage") throw new Error(`unexpected ${method}`)
    return { model_name: "customers", raw_lineage: {}, confidence: "low", confidence_factors: [] }
  }) as any)

/** Starts the fake adapter, as another tool's call would, and records its last parse. */
async function runningAdapter(partial: boolean, lineage?: () => Promise<unknown>) {
  dbtAdapterInternals.create = async () => ({
    isInitialized: () => true,
    dispose: async () => {},
    getManifestPath: () => path.join(project, "target", "manifest.json"),
    ...(lineage ? { getModelLineage: lineage } : {}),
  })
  const adapter = await getDbtAdapter()
  recordPartialManifest(adapter, parse(partial))
  return adapter
}

const parse = (partial: boolean) =>
  (partial ? { partial: { errors: [{ filePath: path.join(project, "models", "customers.sql"), message: MISSING_REF }] } } : {}) as any

const lineage = async (args: Record<string, unknown>, context: Tool.Context = ctx) =>
  (await initTool(DbtLineageTool)).execute({ model: "customers", ...args }, context)

beforeAll(async () => {
  project = await mkdtemp(path.join(os.tmpdir(), "dbt-lineage-partial-"))
  await writeFile(path.join(project, "dbt_project.yml"), "name: jaffle_shop\n")
  await mkdir(path.join(project, "target"))
  await writeFile(path.join(project, "target", "manifest.json"), "{}")
  // A second manifest in the same project, as a deferral one kept in the repo is.
  await mkdir(path.join(project, "state"))
  await writeFile(path.join(project, "state", "manifest.json"), "{}")
  other = await mkdtemp(path.join(os.tmpdir(), "dbt-lineage-partial-other-"))
  await writeFile(path.join(other, "dbt_project.yml"), "name: other\n")
  await mkdir(path.join(other, "target"))
  await writeFile(path.join(other, "target", "manifest.json"), "{}")
})

afterAll(async () => {
  await rm(project, { recursive: true, force: true })
  await rm(other, { recursive: true, force: true })
})

beforeEach(() => {
  resetDbtAdapter()
  dbtAdapterInternals.readConfig = async () => ({
    projectRoot: project,
    pythonPath: "python3",
    dbtIntegration: "fusion",
    queryLimit: 500,
  })
  // As with the dbt-integration released today: dbt_lineage itself answers from the manifest.
  dbtAdapterInternals.hasModelLineage = () => false
})

afterEach(() => {
  resetDbtAdapter()
  delete dbtAdapterInternals.readConfig
  delete dbtAdapterInternals.create
  delete dbtAdapterInternals.hasModelLineage
})

describe("dbt_lineage with the dbt adapter running", () => {
  test("a manifest answer leads with the note while the last parse had errors", async () => {
    await runningAdapter(true)
    const call = manifestOnly()
    try {
      const result = await lineage({})
      expect(result.output.split("\n").slice(0, 4)).toEqual([
        NOTE,
        "  models/customers.sql: Ref 'stg_orderz' not found in project.",
        "      --> models/customers.sql:9:19",
        "",
      ])
      expect(result.metadata.partial_manifest).toEqual({
        message: NOTE,
        errors: [{ file_path: "models/customers.sql", message: MISSING_REF }],
      })
    } finally {
      call.mockRestore()
    }
  })

  test("a failure leads with the note too", async () => {
    await runningAdapter(true)
    const call = spyOn(Dispatcher, "call").mockImplementation((async () => {
      throw new Error("manifest unreadable")
    }) as any)
    try {
      const result = await lineage({})
      expect(result.title).toBe("dbt Lineage: ERROR")
      expect(result.output.startsWith(`${NOTE}\n`)).toBe(true)
      expect(result.output).toContain("Failed: manifest unreadable")
      expect(result.metadata.partial_manifest?.message).toBe(NOTE)
    } finally {
      call.mockRestore()
    }
  })

  test("the adapter's own lineage leads with the note", async () => {
    dbtAdapterInternals.hasModelLineage = () => true
    await runningAdapter(true, async () => TRACE)
    const result = await lineage({})
    expect(result.metadata.structuredContent).toEqual(TRACE)
    expect(result.output.startsWith(`${NOTE}\n`)).toBe(true)
    expect(result.metadata.partial_manifest?.message).toBe(NOTE)
  })

  test("the note lists the errors it carries and counts the rest", async () => {
    const adapter = await runningAdapter(false)
    const errors = Array.from({ length: 12 }, (_, i) => ({
      filePath: path.join(project, "models", `m${i}.sql`),
      message: `error ${i}`,
    }))
    recordPartialManifest(adapter, { partial: { errors } } as any)
    const call = manifestOnly()
    try {
      const result = await lineage({})
      const lines = result.output.split("\n")
      expect(lines.slice(1, 12)).toEqual([
        ...errors.slice(0, 10).map((_, i) => `  models/m${i}.sql: error ${i}`),
        "  … 2 more errors",
      ])
      expect(result.metadata.partial_manifest?.errors).toHaveLength(10)
      expect(result.metadata.partial_manifest?.omitted_errors).toBe(2)
    } finally {
      call.mockRestore()
    }
  })

  test("a cancel while the note is read stops the adapter's answer", async () => {
    dbtAdapterInternals.hasModelLineage = () => true
    const adapter = await runningAdapter(false, async () => TRACE)
    const cancel = new AbortController()
    // The note reads the failed file's path after the lineage came back: the call is cancelled then.
    const error = {
      get filePath() {
        cancel.abort()
        return path.join(project, "models", "customers.sql")
      },
      message: MISSING_REF,
    }
    recordPartialManifest(adapter, { partial: { errors: [error] } } as any)
    await expect(lineage({}, { ...ctx, abort: cancel.signal })).rejects.toThrow()
  })

  test("a cancel while the note is read stops the manifest's answer", async () => {
    const adapter = await runningAdapter(false)
    const cancel = new AbortController()
    const error = {
      get filePath() {
        cancel.abort()
        return path.join(project, "models", "customers.sql")
      },
      message: MISSING_REF,
    }
    recordPartialManifest(adapter, { partial: { errors: [error] } } as any)
    const call = manifestOnly()
    try {
      await expect(lineage({}, { ...ctx, abort: cancel.signal })).rejects.toThrow()
    } finally {
      call.mockRestore()
    }
  })

  test("the note goes after a clean parse", async () => {
    const adapter = await runningAdapter(true)
    recordPartialManifest(adapter, {} as any)
    const call = manifestOnly()
    try {
      const result = await lineage({})
      expect(result.output).not.toContain("missing parts")
      expect(result.metadata.partial_manifest).toBeUndefined()
    } finally {
      call.mockRestore()
    }
  })

  test("a manifest of another dbt project carries no note", async () => {
    await runningAdapter(true)
    const call = manifestOnly()
    try {
      const result = await lineage({ manifest_path: path.join(other, "target", "manifest.json") })
      expect(result.output).not.toContain("missing parts")
      expect(result.metadata.partial_manifest).toBeUndefined()
    } finally {
      call.mockRestore()
    }
  })

  test("another manifest in the adapter's own project carries no note", async () => {
    await runningAdapter(true)
    const call = manifestOnly()
    try {
      const result = await lineage({ manifest_path: path.join(project, "state", "manifest.json") })
      expect(result.output).not.toContain("missing parts")
      expect(result.metadata.partial_manifest).toBeUndefined()
    } finally {
      call.mockRestore()
    }
  })

  test("the adapter's own manifest carries the note through a link to it", async () => {
    await runningAdapter(true)
    const link = path.join(other, "linked")
    await symlink(path.join(project, "target"), link, "junction")
    const call = manifestOnly()
    try {
      const result = await lineage({ manifest_path: path.join(link, "manifest.json") })
      expect(result.metadata.partial_manifest?.message).toBe(NOTE)
    } finally {
      call.mockRestore()
      await rm(link)
    }
  })

  test("a parse that ends while the manifest is read decides the note", async () => {
    for (const partial of [true, false]) {
      resetDbtAdapter()
      const adapter = await runningAdapter(!partial)
      const call = spyOn(Dispatcher, "call").mockImplementation((async () => {
        recordPartialManifest(adapter, parse(partial))
        return { model_name: "customers", raw_lineage: {}, confidence: "low", confidence_factors: [] }
      }) as any)
      try {
        const result = await lineage({})
        expect(result.metadata.partial_manifest?.message).toBe(partial ? NOTE : undefined)
        expect(result.output.startsWith(NOTE)).toBe(partial)
      } finally {
        call.mockRestore()
      }
    }
  })

  test("a read-only call carries no note", async () => {
    await runningAdapter(true)
    const call = manifestOnly()
    try {
      for (const context of [{ ...ctx, extra: { forceReadOnly: true } }, { ...ctx, agent: "plan" }]) {
        const result = await lineage({}, context)
        expect(result.output).not.toContain("missing parts")
        expect(result.metadata.partial_manifest).toBeUndefined()
      }
    } finally {
      call.mockRestore()
    }
  })
})

describe("dbt_lineage with no dbt adapter running", () => {
  test("carries no note and starts none", async () => {
    let created = 0
    dbtAdapterInternals.create = async () => {
      created += 1
      return { isInitialized: () => true, dispose: async () => {} }
    }
    const call = manifestOnly()
    try {
      const result = await lineage({})
      expect(created).toBe(0)
      expect(result.metadata.partial_manifest).toBeUndefined()
    } finally {
      call.mockRestore()
    }
  })
})

describe("the other tools that read the manifest", () => {
  /** What each tool's dispatcher calls return: a one-model manifest, and the SQL's one table. */
  const answers = () =>
    spyOn(Dispatcher, "call").mockImplementation((async (method: string) => {
      if (method === "dbt.manifest") {
        return { models: [{ name: "orders", unique_id: "model.jaffle_shop.orders", depends_on: [] }], model_count: 1, tests: [] }
      }
      if (method === "altimate_core.metadata") return { success: true, data: { tables: ["raw.customers"] } }
      throw new Error(`unexpected ${method}`)
    }) as any)

  const run = {
    impact_analysis: async (manifest: string, context = ctx, model = "orders") =>
      (await initTool(ImpactAnalysisTool)).execute({ model, change_type: "remove", manifest_path: manifest }, context),
    dbt_map_relations: async (manifest: string, context = ctx) =>
      (await initTool(DbtMapRelationsTool)).execute({ sql: "select * from raw.customers", dialect: "duckdb", manifest_path: manifest }, context),
  }

  for (const [name, call] of Object.entries(run)) {
    test(`${name} carries the note only for the manifest the adapter's parse wrote`, async () => {
      await runningAdapter(true)
      const spy = answers()
      try {
        const own = path.join(project, "target", "manifest.json")
        const noted = await call(own)
        expect(noted.metadata.success).toBe(true)
        expect(noted.output.startsWith(`${NOTE}\n`)).toBe(true)
        expect(noted.metadata.partial_manifest?.errors).toEqual([{ file_path: "models/customers.sql", message: MISSING_REF }])
        const bare = [
          await call(path.join(project, "state", "manifest.json")),
          await call(own, { ...ctx, extra: { forceReadOnly: true } }),
          await call(own, { ...ctx, agent: "plan" }),
        ]
        for (const result of bare) {
          expect(result.metadata.success).toBe(true)
          expect(result.output).not.toContain("missing parts")
          expect(result.metadata).not.toHaveProperty("partial_manifest")
        }
      } finally {
        spy.mockRestore()
      }
    })
  }

  test("impact_analysis says why a model that failed to parse isn't found", async () => {
    await runningAdapter(true)
    const spy = answers()
    try {
      const result = await run.impact_analysis(path.join(project, "target", "manifest.json"), ctx, "customers")
      expect(result.title).toBe("Impact: MODEL NOT FOUND")
      expect(result.output.startsWith(`${NOTE}\n`)).toBe(true)
    } finally {
      spy.mockRestore()
    }
  })

  test("impact_analysis's structured result carries the note", async () => {
    await runningAdapter(true)
    const spy = answers()
    try {
      const result = await run.impact_analysis(path.join(project, "target", "manifest.json"))
      const structured = structuredResult("impact_analysis", result.metadata, result.output)
      expect(structured.partial_manifest).toMatchObject({ message: NOTE })
    } finally {
      spy.mockRestore()
    }
  })
})

describe("the MCP server's structured result", () => {
  test("carries the note", async () => {
    await runningAdapter(true)
    const call = manifestOnly()
    try {
      const result = await lineage({})
      const structured = structuredResult("dbt_lineage", result.metadata, result.output)
      expect(structured.partial_manifest).toEqual(result.metadata.partial_manifest)
      expect(String(structured.report).startsWith(NOTE)).toBe(true)
    } finally {
      call.mockRestore()
    }
  })

  test("carries the note beside the adapter's own lineage", async () => {
    dbtAdapterInternals.hasModelLineage = () => true
    await runningAdapter(true, async () => TRACE)
    const result = await lineage({})
    const structured = structuredResult("dbt_lineage", result.metadata, result.output)
    expect(structured).toMatchObject(TRACE)
    expect(structured.partial_manifest).toEqual(result.metadata.partial_manifest)
    expect(String(structured.report).startsWith(NOTE)).toBe(true)
  })

  test("an impact_analysis result that fits once its column answer is dropped keeps the note", () => {
    const partial_manifest = { message: NOTE, errors: [{ file_path: "models/customers.sql", message: MISSING_REF }] }
    const metadata = { model: "orders", partial_manifest, column_answer: { text: "x".repeat(70_000) } }
    const structured = structuredResult("impact_analysis", metadata, `${NOTE}\n\nreport`)
    expect(structured).not.toHaveProperty("column_answer")
    expect(structured.partial_manifest).toEqual(partial_manifest)
  })

  test("over the size cap, keeps the note in the report alone", async () => {
    const text = "x".repeat(70_000)
    await runningAdapter(true)
    const call = spyOn(Dispatcher, "call").mockImplementation((async () => ({
      model_name: "customers",
      raw_lineage: { column_dict: { id: [text] } },
      confidence: "low",
      confidence_factors: [],
    })) as any)
    const fromManifest = await lineage({}).finally(() => call.mockRestore())
    resetDbtAdapter()
    dbtAdapterInternals.hasModelLineage = () => true
    await runningAdapter(true, async () => ({ ...TRACE, errors: [text] }))
    const fromAdapter = await lineage({})
    expect(fromAdapter.metadata.structuredContent).toBeDefined()
    for (const result of [fromManifest, fromAdapter]) {
      expect(result.metadata.partial_manifest?.message).toBe(NOTE)
      const structured = structuredResult("dbt_lineage", result.metadata, result.output)
      expect(Object.keys(structured)).toEqual(["report", "truncated"])
      expect(structured.truncated).toBe(true)
      expect(String(structured.report).startsWith(`${NOTE}\n  models/customers.sql: `)).toBe(true)
    }
  })
})
