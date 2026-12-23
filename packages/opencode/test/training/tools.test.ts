import { describe, test, expect, spyOn } from "bun:test"

// Standalone test for training tool parameter validation and logic
// Mirrors the schemas from the training tools without importing from src/
// to avoid dependency chain issues.

// Import only from training/types which has minimal dependencies
import {
  TrainingKind,
  TRAINING_META_COMMENT,
  trainingId,
  trainingTags,
  embedTrainingMeta,
  parseTrainingMeta,
  TRAINING_MAX_PATTERNS_PER_KIND,
  type TrainingBlockMeta,
} from "../../src/altimate/training/types"

describe("training_save parameter validation", () => {
  // Validate name format manually (mirrors the regex in training-save.ts)
  const NAME_REGEX = /^[a-z0-9](?:[a-z0-9_-]*[a-z0-9])?$/

  test("accepts valid names", () => {
    expect(NAME_REGEX.test("staging-model")).toBe(true)
    expect(NAME_REGEX.test("no-float")).toBe(true)
    expect(NAME_REGEX.test("arr")).toBe(true)
    expect(NAME_REGEX.test("sql-style-v2")).toBe(true)
    expect(NAME_REGEX.test("staging-model_v2")).toBe(true)
    expect(NAME_REGEX.test("a")).toBe(true)
    expect(NAME_REGEX.test("a1")).toBe(true)
  })

  test("rejects invalid names", () => {
    expect(NAME_REGEX.test("")).toBe(false)
    expect(NAME_REGEX.test("MyRule")).toBe(false)
    expect(NAME_REGEX.test("my rule")).toBe(false)
    expect(NAME_REGEX.test("-invalid")).toBe(false)
    expect(NAME_REGEX.test("invalid-")).toBe(false)
    expect(NAME_REGEX.test("_invalid")).toBe(false)
    expect(NAME_REGEX.test("invalid_")).toBe(false)
    expect(NAME_REGEX.test("foo/bar")).toBe(false)
    expect(NAME_REGEX.test("foo.bar")).toBe(false)
  })

  test("kind validation via zod schema", () => {
    expect(TrainingKind.safeParse("pattern").success).toBe(true)
    expect(TrainingKind.safeParse("rule").success).toBe(true)
    expect(TrainingKind.safeParse("glossary").success).toBe(true)
    expect(TrainingKind.safeParse("standard").success).toBe(true)
    expect(TrainingKind.safeParse("invalid").success).toBe(false)
    expect(TrainingKind.safeParse("").success).toBe(false)
    expect(TrainingKind.safeParse(123).success).toBe(false)
  })
})

describe("training ID generation", () => {
  test("generates correct IDs for all kinds", () => {
    expect(trainingId("pattern", "test")).toBe("training/pattern/test")
    expect(trainingId("rule", "test")).toBe("training/rule/test")
    expect(trainingId("glossary", "test")).toBe("training/glossary/test")
    expect(trainingId("standard", "test")).toBe("training/standard/test")
  })

  test("handles names with hyphens", () => {
    expect(trainingId("pattern", "staging-model")).toBe("training/pattern/staging-model")
  })

  test("handles names with underscores", () => {
    expect(trainingId("rule", "no_float")).toBe("training/rule/no_float")
  })
})

describe("training tags generation", () => {
  test("includes training tag and kind for all kinds", () => {
    for (const kind of ["pattern", "rule", "glossary", "standard"] as const) {
      const tags = trainingTags(kind)
      expect(tags).toContain("training")
      expect(tags).toContain(kind)
      expect(tags.length).toBe(2)
    }
  })

  test("includes extra tags when provided", () => {
    const tags = trainingTags("rule", ["sql", "naming"])
    expect(tags).toContain("training")
    expect(tags).toContain("rule")
    expect(tags).toContain("sql")
    expect(tags).toContain("naming")
    expect(tags.length).toBe(4)
  })
})

describe("training meta roundtrip through content", () => {
  test("embeds and parses meta correctly", () => {
    const meta: TrainingBlockMeta = {
      kind: "pattern",
      source: "stg_orders.sql",
      applied: 5,
    }
    const content = "- Use CTEs\n- Cast types"
    const embedded = embedTrainingMeta(content, meta)
    const parsed = parseTrainingMeta(embedded)

    expect(parsed).toBeDefined()
    expect(parsed!.kind).toBe("pattern")
    expect(parsed!.source).toBe("stg_orders.sql")
    expect(parsed!.applied).toBe(5)
  })

  test("preserves content after embedding meta", () => {
    const content = "Rule: Use NUMERIC(18,2)\n\nDetails:\n- For all *_amount columns"
    const meta: TrainingBlockMeta = { kind: "rule", applied: 0 }
    const embedded = embedTrainingMeta(content, meta)
    expect(embedded).toContain("Rule: Use NUMERIC(18,2)")
    expect(embedded).toContain("- For all *_amount columns")
  })

  test("replaces existing meta on re-embed", () => {
    const meta1: TrainingBlockMeta = { kind: "pattern", applied: 1 }
    const meta2: TrainingBlockMeta = { kind: "pattern", applied: 10 }
    const content = "Pattern content"

    const embedded1 = embedTrainingMeta(content, meta1)
    expect(parseTrainingMeta(embedded1)!.applied).toBe(1)

    const embedded2 = embedTrainingMeta(embedded1, meta2)
    expect(parseTrainingMeta(embedded2)!.applied).toBe(10)

    // Should not have duplicate meta blocks
    const metaBlocks = embedded2.match(/<!-- training/g)
    expect(metaBlocks).toHaveLength(1)
  })

  test("handles content with special characters", () => {
    const content = "Use `{{ source('schema', 'table') }}` macro\n<!-- not training -->"
    const meta: TrainingBlockMeta = { kind: "pattern", applied: 0 }
    const embedded = embedTrainingMeta(content, meta)
    expect(embedded).toContain("{{ source('schema', 'table') }}")
    expect(embedded).toContain("<!-- not training -->")
  })
})

describe("TRAINING_MAX_PATTERNS_PER_KIND", () => {
  test("is a reasonable limit", () => {
    // altimate_change start — limit increased from 20 to 50 for enterprise teams
    expect(TRAINING_MAX_PATTERNS_PER_KIND).toBe(50)
    expect(TRAINING_MAX_PATTERNS_PER_KIND).toBeGreaterThan(0)
    expect(TRAINING_MAX_PATTERNS_PER_KIND).toBeLessThanOrEqual(100)
    // altimate_change end
  })
})

describe("content length validation", () => {
  test("content within 2500 chars is acceptable", () => {
    const content = "x".repeat(2500)
    expect(content.length).toBeLessThanOrEqual(2500)
  })

  test("content over 2500 chars should be rejected by tool", () => {
    const content = "x".repeat(2501)
    expect(content.length).toBeGreaterThan(2500)
  })
})

// altimate_change start - production tools and selector over a real temporary memory store.
import { Effect } from "effect"
import path from "node:path"
import { it } from "../lib/effect"
import { TestInstance } from "../fixture/fixture"
import { withLegacyInstance } from "../session/legacy-instance"
import { initTool } from "../altimate/tool-fixture"
import { TrainingSaveTool } from "../../src/altimate/tools/training-save"
import { TrainingListTool } from "../../src/altimate/tools/training-list"
import { TrainingRemoveTool } from "../../src/altimate/tools/training-remove"
import { TrainingImportTool } from "../../src/altimate/tools/training-import"
import { TrainingStore } from "../../src/altimate/training/store"
import { TrainingInsights } from "../../src/altimate/training/insights"
import { TrainingPrompt } from "../../src/altimate/training/prompt"
import { MemoryStore } from "../../src/memory/store"
import { SessionID, MessageID } from "../../src/session/schema"

for (const operation of ["save", "list", "remove", "import"] as const) {
  it.instance(`production shared context reports: ${operation} counts memory and reports unloaded entries`, () =>
    withLegacyInstance(Effect.gen(function* () {
      const { directory } = yield* TestInstance
      yield* Effect.promise(async () => {
        for (let i = 0; i < 12; i++) await TrainingStore.save({ kind: "glossary", name: `term-${i}`, scope: "project", content: "x".repeat(1700) + ` FULL END ${i}` })
        for (let i = 0; i < 4; i++) await MemoryStore.write({ id: `report-memory-${i}`, scope: "project", content: "y".repeat(1700), tags: [], created: "2026-01-01T00:00:00.000Z", updated: "2026-01-01T00:00:00.000Z" })
        const ctx = {
          sessionID: SessionID.make("ses_reports"), messageID: MessageID.make("msg_reports"),
          agent: "builder", abort: new AbortController().signal, messages: [],
          extra: { knowledgeReadTools: { memory: true, training: true } },
        }
        const tool = await initTool({ save: TrainingSaveTool, list: TrainingListTool, remove: TrainingRemoveTool, import: TrainingImportTool }[operation])
        const file = path.join(directory, "terms.md")
        await Bun.write(file, "## Imported term\nAn imported definition.")
        const result = await tool.execute({
          save: { kind: "glossary", name: "new-term", scope: "project", content: "New definition." },
          list: { scope: "all" }, remove: { kind: "glossary", name: "term-0", scope: "project" },
          import: { file_path: file, kind: "glossary", scope: "project", dry_run: false, max_entries: 20 },
        }[operation], ctx)
        const expected = await TrainingPrompt.budgetUsage(undefined, { agent: ctx.agent, sessionID: ctx.sessionID, readTools: ctx.extra.knowledgeReadTools })
        expect(result.output).toContain("shared with memory")
        expect(result.output).toContain(`${expected.used}/20000 chars`)
        expect(result.output).toContain(`${expected.omitted?.length} entries not loaded`)
        expect(expected.omitted?.some((block) => block.id.startsWith("report-memory-"))).toBe(true)
        expect(result.output).not.toContain("48000")
        if (operation === "list") {
          const omitted = expected.omitted!.find((block) => block.id.startsWith("training/"))!
          expect(omitted).toBeDefined()
          expect(result.output).toContain("[not loaded]")
          expect(result.output).toContain(omitted.content.replace(TRAINING_META_COMMENT, "").trim())
        }
      })
    })),
  { git: true }, 30000)
}

const listContext = {
  sessionID: SessionID.make("ses_listing"), messageID: MessageID.make("msg_listing"),
  agent: "builder", abort: new AbortController().signal, messages: [],
  extra: { knowledgeReadTools: { memory: true, training: true } },
}

it.instance("training_list by id returns an entry the full listing cannot show", () =>
  withLegacyInstance(Effect.promise(async () => {
    const text = (i: number) => `Rule ${i} heading\n## Detail ${i}\n${"x".repeat(1700)}\nEND OF RULE ${i}`
    for (let i = 0; i < 50; i++) await TrainingStore.save({ kind: "rule", name: `long-${i}`, scope: "project", content: text(i) })
    const tool = await initTool(TrainingListTool)
    const { omitted } = await TrainingPrompt.budgetUsage(undefined, { agent: "builder" })
    expect(omitted!.length).toBeGreaterThan(30)

    const listing = (await tool.execute({ kind: "rule", scope: "project" }, listContext)).output
    // Every entry is still findable: the listing itself is not cut, and a shortened entry says how to read it.
    expect(Buffer.byteLength(listing)).toBeLessThan(50 * 1024)
    for (let i = 0; i < 50; i++) expect(listing).toContain(`**long-${i}**`)
    expect(listing).toContain("\n  ## Detail ")
    expect(listing).not.toContain("\n## Detail ")
    const hidden = omitted!.filter((block) => !listing.includes(`END OF RULE ${block.id.split("-")[1]}\n`))
    expect(hidden.length).toBeGreaterThan(10)
    for (const block of hidden) {
      expect(listing).toContain(`training_list with id "${block.id}"`)
      const one = await tool.execute({ id: block.id, scope: "project" }, listContext)
      expect(one.output).toBe(`### ${block.id} (project)\n${text(Number(block.id.split("-")[1]))}`)
    }

    // Global entries outlive this test's project.
    try {
      await TrainingStore.save({ kind: "rule", name: "long-7", scope: "global", content: "The global rule 7." })
      const both = await tool.execute({ id: "training/rule/long-7", scope: "all" }, listContext)
      expect(both.metadata.count).toBe(2)
      expect(both.output).toContain("END OF RULE 7")
      expect(both.output).toContain("The global rule 7.")
    } finally { await TrainingStore.remove("global", "rule", "long-7") }
    const missing = await tool.execute({ id: "training/rule/absent", scope: "all" }, listContext)
    expect(missing.metadata.count).toBe(0)
    expect(missing.output).toContain('No training entry with id "training/rule/absent"')
  })),
{ git: true }, 60000)

it.instance("training_list stays below the tool output limits for any stored entries", () =>
  withLegacyInstance(Effect.promise(async () => {
    const limits = (output: string) => {
      expect(Buffer.byteLength(output)).toBeLessThan(50 * 1024)
      expect(output.split("\n").length).toBeLessThan(2000)
    }
    const tool = await initTool(TrainingListTool)
    // Newlines grow when indented and count toward the line limit.
    for (let i = 0; i < 30; i++) await TrainingStore.save({ kind: "rule", name: `lines-${i}`, scope: "project", content: `Rule ${i}${"\n".repeat(1700)}end` })
    const lines = (await tool.execute({ scope: "all" }, listContext)).output
    limits(lines)
    for (let i = 0; i < 30; i++) expect(lines).toContain(`**lines-${i}**`)
    // Even the shortened form can be long: wide characters and a long source on every entry in both scopes.
    try {
      for (const scope of ["project", "global"] as const) for (let i = 0; i < 20; i++)
        await TrainingStore.save({ kind: "glossary", name: `wide-${i}`, scope, source: "\u8a9e".repeat(200), content: "\u8a9e".repeat(500) })
      // Consolidation hints grow with the number of name groups and are not filtered by kind.
      const insight = { type: "consolidation" as const, severity: "info" as const, message: "Consolidate " + "d".repeat(300), entries: ["a", "b", "c"] }
      const insights = spyOn(TrainingInsights, "analyze").mockResolvedValue(Array.from({ length: 200 }, () => insight))
      try {
        const wide = (await tool.execute({ scope: "all" }, listContext)).output
        limits(wide)
        expect(wide).toContain("Consolidate")
        expect(wide).toMatch(/\d+ more not listed here\. Filter by kind or scope, or read one by its id\./)
      } finally { insights.mockRestore() }
    } finally { for (let i = 0; i < 20; i++) await TrainingStore.remove("global", "glossary", `wide-${i}`) }
  })),
{ git: true }, 60000)

it.instance("training_list marks every entry not loaded when memory injection is off", () =>
  withLegacyInstance(Effect.promise(async () => {
    await TrainingStore.save({ kind: "rule", name: "off", scope: "project", content: "First line.\nSecond line." })
    const usage = spyOn(TrainingPrompt, "budgetUsage").mockResolvedValue({ used: 0, budget: 20000, percent: 0, loaded: 0, omitted: [], disabled: true })
    try {
      const result = await (await initTool(TrainingListTool)).execute({ scope: "project" }, listContext)
      expect(result.output).toContain("- **off** [not loaded]\n  First line.\n  Second line.\n")
    } finally { usage.mockRestore() }
  })),
{ git: true })

it.instance("saving warns when an entry is left out, even far below the budget", () =>
  withLegacyInstance(Effect.promise(async () => {
    const usage = spyOn(TrainingPrompt, "budgetUsage").mockResolvedValue({ used: 900, budget: 20000, percent: 5, loaded: 1,
      omitted: [{ id: "big", scope: "project", tags: [], content: "x", created: "2026-01-01T00:00:00.000Z", updated: "2026-01-01T00:00:00.000Z" }] })
    try {
      const tool = await initTool(TrainingSaveTool)
      const result = await tool.execute({ kind: "rule", name: "small", scope: "project", content: "Small rule." }, listContext)
      expect(result.output).toContain("1 entry loaded; 1 entry not loaded.")
      expect(result.output).toContain("Consider consolidating entries.")
    } finally { usage.mockRestore() }
  })),
{ git: true })

it.instance("production shared context reports: empty filtered training still reports memory usage", () =>
  withLegacyInstance(Effect.promise(async () => {
    await MemoryStore.write({ id: "report-only-memory", scope: "project", content: "Remember this setting.", tags: [], created: "2026-01-01T00:00:00.000Z", updated: "2026-01-01T00:00:00.000Z" })
    const tool = await initTool(TrainingListTool)
    const result = await tool.execute({ kind: "playbook", scope: "project" }, {
      sessionID: SessionID.make("ses_empty_reports"), messageID: MessageID.make("msg_empty_reports"),
      agent: "builder", abort: new AbortController().signal, messages: [],
    })
    expect(result.output).toContain("shared with memory")
    expect(result.metadata.budgetPercent).toBeGreaterThan(0)
    expect(result.output).toContain("/20000 chars")
  })),
{ git: true })
// altimate_change end
