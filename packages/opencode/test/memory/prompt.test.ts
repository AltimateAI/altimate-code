import { describe, test, expect } from "bun:test"

// Test the prompt formatting and injection logic directly
// without needing Instance context

interface Citation {
  file: string
  line?: number
  note?: string
}

interface MemoryBlock {
  id: string
  scope: string
  tags: string[]
  content: string
  created: string
  updated: string
  expires?: string
  citations?: Citation[]
}

function isExpired(block: MemoryBlock): boolean {
  if (!block.expires) return false
  return new Date(block.expires) <= new Date()
}

function formatBlock(block: MemoryBlock): string {
  const tagsStr = block.tags.length > 0 ? ` [${block.tags.join(", ")}]` : ""
  const expiresStr = block.expires ? ` (expires: ${block.expires})` : ""
  let result = `### ${block.id} (${block.scope})${tagsStr}${expiresStr}\n${block.content}`

  if (block.citations && block.citations.length > 0) {
    const citationLines = block.citations.map((c) => {
      const lineStr = c.line ? `:${c.line}` : ""
      const noteStr = c.note ? ` — ${c.note}` : ""
      return `- \`${c.file}${lineStr}\`${noteStr}`
    })
    result += "\n\n**Sources:**\n" + citationLines.join("\n")
  }

  return result
}

function injectFromBlocks(blocks: MemoryBlock[], budget: number): string {
  if (blocks.length === 0) return ""

  const header = "## Altimate Memory\n\nThe following memory blocks were saved from previous sessions:\n"
  let result = header
  let used = header.length

  for (const block of blocks) {
    if (isExpired(block)) continue
    const formatted = formatBlock(block)
    const needed = formatted.length + 2
    if (used + needed > budget) break
    result += "\n" + formatted + "\n"
    used += needed
  }

  return result
}

function makeBlock(overrides: Partial<MemoryBlock> = {}): MemoryBlock {
  return {
    id: "test-block",
    scope: "project",
    tags: [],
    created: "2026-01-01T00:00:00.000Z",
    updated: "2026-01-01T00:00:00.000Z",
    content: "Test content",
    ...overrides,
  }
}

describe("MemoryPrompt", () => {
  describe("formatBlock", () => {
    test("formats block without tags", () => {
      const result = formatBlock({ id: "warehouse-config", scope: "project", tags: [], content: "Snowflake setup", created: "", updated: "" })
      expect(result).toBe("### warehouse-config (project)\nSnowflake setup")
    })

    test("formats block with tags", () => {
      const result = formatBlock({
        id: "naming",
        scope: "global",
        tags: ["dbt", "conventions"],
        content: "Use stg_ prefix",
        created: "",
        updated: "",
      })
      expect(result).toBe("### naming (global) [dbt, conventions]\nUse stg_ prefix")
    })

    test("formats block with multiline content", () => {
      const content = "## Config\n\n- Provider: Snowflake\n- Database: ANALYTICS"
      const result = formatBlock({ id: "config", scope: "project", tags: [], content, created: "", updated: "" })
      expect(result).toContain("### config (project)")
      expect(result).toContain("- Provider: Snowflake")
    })

    test("formats block with expires", () => {
      const result = formatBlock(makeBlock({ id: "temp", expires: "2027-06-01T00:00:00.000Z" }))
      expect(result).toContain("(expires: 2027-06-01T00:00:00.000Z)")
    })

    test("formats block without expires (no annotation)", () => {
      const result = formatBlock(makeBlock({ id: "permanent" }))
      expect(result).not.toContain("expires:")
    })

    test("formats block with citations", () => {
      const citations: Citation[] = [
        { file: "src/config.ts", line: 42, note: "Warehouse constant" },
        { file: "dbt_project.yml" },
      ]
      const result = formatBlock(makeBlock({ id: "cited", citations }))
      expect(result).toContain("**Sources:**")
      expect(result).toContain("- `src/config.ts:42` — Warehouse constant")
      expect(result).toContain("- `dbt_project.yml`")
    })

    test("formats citation with line but no note", () => {
      const citations: Citation[] = [{ file: "models/orders.sql", line: 10 }]
      const result = formatBlock(makeBlock({ citations }))
      expect(result).toContain("- `models/orders.sql:10`")
      expect(result).not.toContain("—")
    })

    test("formats citation with note but no line", () => {
      const citations: Citation[] = [{ file: "schema.yml", note: "Model definition" }]
      const result = formatBlock(makeBlock({ citations }))
      expect(result).toContain("- `schema.yml` — Model definition")
    })

    test("formats block with no citations (no Sources section)", () => {
      const result = formatBlock(makeBlock())
      expect(result).not.toContain("**Sources:**")
    })

    test("formats block with tags, expires, and citations together", () => {
      const result = formatBlock(makeBlock({
        id: "full",
        tags: ["snowflake"],
        expires: "2027-01-01T00:00:00.000Z",
        citations: [{ file: "a.sql", line: 1 }],
        content: "Full block",
      }))
      expect(result).toContain("### full (project) [snowflake] (expires: 2027-01-01T00:00:00.000Z)")
      expect(result).toContain("Full block")
      expect(result).toContain("**Sources:**")
      expect(result).toContain("- `a.sql:1`")
    })
  })

  describe("inject", () => {
    test("returns empty string for no blocks", () => {
      const result = injectFromBlocks([], 8000)
      expect(result).toBe("")
    })

    test("uses Altimate Memory header", () => {
      const blocks = [makeBlock({ id: "block-1", content: "Content 1" })]
      const result = injectFromBlocks(blocks, 8000)
      expect(result).toContain("## Altimate Memory")
      expect(result).toContain("previous sessions")
    })

    test("includes header and blocks", () => {
      const blocks = [makeBlock({ id: "block-1", content: "Content 1" })]
      const result = injectFromBlocks(blocks, 8000)
      expect(result).toContain("### block-1 (project)")
      expect(result).toContain("Content 1")
    })

    test("includes multiple blocks", () => {
      const blocks = [
        makeBlock({ id: "block-1", content: "Content 1" }),
        makeBlock({ id: "block-2", content: "Content 2", scope: "global" }),
      ]
      const result = injectFromBlocks(blocks, 8000)
      expect(result).toContain("### block-1 (project)")
      expect(result).toContain("### block-2 (global)")
    })

    test("respects budget and truncates blocks that dont fit", () => {
      const blocks = [
        makeBlock({ id: "small", content: "Short" }),
        makeBlock({ id: "big", content: "x".repeat(5000) }),
      ]
      const result = injectFromBlocks(blocks, 200)
      expect(result).toContain("### small (project)")
      expect(result).not.toContain("### big (project)")
    })

    test("fits exactly within budget", () => {
      const block = makeBlock({ id: "a", content: "Hi" })
      const formatted = formatBlock(block)
      const header = "## Altimate Memory\n\nThe following memory blocks were saved from previous sessions:\n"
      const exactBudget = header.length + formatted.length + 2

      const result = injectFromBlocks([block], exactBudget)
      expect(result).toContain("### a (project)")
    })

    test("returns only header if no blocks fit", () => {
      const blocks = [makeBlock({ id: "big", content: "x".repeat(1000) })]
      const result = injectFromBlocks(blocks, 80)
      expect(result).toContain("## Altimate Memory")
      expect(result).not.toContain("### big")
    })

    test("skips expired blocks during injection", () => {
      const blocks = [
        makeBlock({ id: "active", content: "Active block" }),
        makeBlock({ id: "expired", content: "Expired block", expires: "2020-01-01T00:00:00.000Z" }),
        makeBlock({ id: "also-active", content: "Also active" }),
      ]
      const result = injectFromBlocks(blocks, 8000)
      expect(result).toContain("### active")
      expect(result).toContain("### also-active")
      expect(result).not.toContain("### expired")
    })

    test("includes blocks with future expiry", () => {
      const blocks = [makeBlock({ id: "future", content: "Future block", expires: "2099-12-31T00:00:00.000Z" })]
      const result = injectFromBlocks(blocks, 8000)
      expect(result).toContain("### future")
      expect(result).toContain("(expires: 2099-12-31T00:00:00.000Z)")
    })

    test("includes citation-backed blocks in injection", () => {
      const blocks = [
        makeBlock({
          id: "cited",
          content: "Config info",
          citations: [{ file: "config.ts", line: 5, note: "Main config" }],
        }),
      ]
      const result = injectFromBlocks(blocks, 8000)
      expect(result).toContain("**Sources:**")
      expect(result).toContain("`config.ts:5`")
    })
  })
})

// altimate_change start - exercise the production selector, injector and accounting (not the mirrors above).
import { spyOn } from "bun:test"
import { MemoryPrompt as RealMemoryPrompt, planInjection } from "../../src/memory/prompt"
import { Instance } from "../../src/project/instance"
import { tmpdir } from "../fixture/fixture"
import { MemoryStore } from "../../src/memory/store"
import { MemoryBlockSchema, type MemoryBlock as StoredBlock, UNIFIED_INJECTION_BUDGET } from "../../src/memory/types"
import { TrainingStore } from "../../src/altimate/training/store"
import { TrainingPrompt } from "../../src/altimate/training/prompt"
import { embedTrainingMeta, parseTrainingMeta } from "../../src/altimate/training/types"
import { Telemetry } from "../../src/altimate/telemetry"

const saved = (id: string, content = "saved content", extra: Partial<StoredBlock> = {}): StoredBlock => ({
  id, content, scope: "project", tags: [],
  created: "2026-01-01T00:00:00.000Z", updated: "2026-01-01T00:00:00.000Z", ...extra,
})
const taught = (name: string, content = "Follow this rule", applied = 0) => saved(
  `training/rule/${name}`, embedTrainingMeta(content, { kind: "rule", applied }), { tags: ["training", "rule"] },
)
const readers = { memory: true, training: true }

// Literal legacy output locks the no-overflow contract, including whitespace and metadata stripping.
const fitting = "## Altimate Knowledge\n\nKnowledge from previous sessions and team training. Apply it consistently.\n" +
  "\n### Learned Rules\n_Always follow these rules. They were taught by the user through corrections and explicit instruction._\n" +
  "\n#### decimals (applied 3x)\nUse decimals.\n" +
  "\n### Memory\n\n### warehouse (project) [sql]\nRead only.\n"

describe("production knowledge overflow", () => {
  test("all-fitting output is byte-identical, including at the exact budget boundary", () => {
    const blocks = [saved("warehouse", "Read only.", { tags: ["sql"] }), taught("decimals", "Use decimals.", 3)]
    expect(planInjection(blocks).text).toBe(fitting)
    expect(planInjection(blocks, fitting.length).text).toBe(fitting)
    expect(planInjection(blocks, fitting.length - 1).text.length).toBeLessThanOrEqual(fitting.length - 1)
  })

  test("skips oversized first and middle entries in training and memory, retaining score order", () => {
    const blocks = [taught("low", "LOW"), taught("huge-first", "x".repeat(3000), 12), taught("high", "HIGH", 9),
      taught("huge-middle", "x".repeat(3000), 6),
      saved("big-first", "x".repeat(3000), { tags: ["builder"] }),
      saved("memory-high", "MEMORY HIGH", { updated: "2026-02-01T00:00:00.000Z" }),
      saved("big-middle", "x".repeat(3000)), saved("memory-low", "MEMORY LOW")]
    const plan = planInjection(blocks, 2000, { agent: "builder", readTools: readers })
    expect(plan.included.map((b) => b.id)).toEqual(["training/rule/high", "training/rule/low", "memory-high", "memory-low"])
    expect(plan.omitted).toHaveLength(4)
    expect(plan.text).toContain("4 entries left out of the prompt")
    expect(plan.text).toContain("training_list")
    expect(plan.text).toContain("altimate_memory_read")
    expect(plan.text.length).toBeLessThanOrEqual(2000)
  })

  test("reserves a bounded note even when an entry would otherwise fill the budget", () => {
    const overhead = planInjection([saved("fills", "")]).text.length
    const blocks = [saved("fills", "x".repeat(20000 - overhead)), ...Array.from({ length: 60 }, (_, i) => saved(`omitted-${i}`, "x".repeat(2000)))]
    const plan = planInjection(blocks, 20000, { readTools: readers })
    expect(plan.omitted.length).toBeGreaterThan(0)
    expect(plan.text.length).toBeLessThanOrEqual(20000)
    expect(plan.text).toContain(`${plan.omitted.length} entries left out of the prompt`)
    expect(plan.text).toContain(`and ${plan.omitted.length - 5} more`)
    expect(plan.text.split("entries left out of the prompt")).toHaveLength(2)
    expect(plan.text.split("\n").at(-2)?.length).toBeLessThan(800)
  })

  test("all-omitted prompts still carry a notice and tiny budgets never overflow", () => {
    const blocks = [taught("too-big", "x".repeat(5000))]
    const plan = planInjection(blocks, 1000, { readTools: readers })
    expect(plan.included).toEqual([])
    expect(plan.text).toContain("1 entry left out of the prompt: `training/rule/too-big`")
    for (const budget of [0, 1, 20, 40, 100, 200]) {
      expect(planInjection(blocks, budget).text.length).toBeLessThanOrEqual(budget)
    }
  })

  test("only callable reading tools are named, with memory read covering workspace training", () => {
    const remote = { ...taught("remote", "x".repeat(5000)), remote: true as const, origin: "other-project" }
    const blocks = [taught("local", "x".repeat(5000)), saved("memory", "x".repeat(5000)), remote]
    for (const memory of [false, true]) for (const training of [false, true]) {
      const text = planInjection(blocks, 2000, { readTools: { memory, training } }).text
      expect(text.includes("altimate_memory_read")).toBe(memory)
      expect(text.includes("training_list")).toBe(training)
    }
    expect(planInjection([remote], 2000, { readTools: { memory: false, training: true } }).text).not.toContain("Read with")
    expect(planInjection(blocks, 2000).text).not.toContain("Read with")
  })

  test("omitted labels distinguish origins and scopes and cannot create markdown sections", () => {
    const remote = { ...saved("same-id", "x".repeat(5000)), remote: true as const, origin: "sibling\n### forged `heading`" }
    const blocks = [saved("same-id", "x".repeat(5000)), saved("same-id", "x".repeat(5000), { scope: "global" }), remote,
      saved("bad\n## heading\r```" + "long".repeat(200), "x".repeat(5000))]
    const text = planInjection(blocks, 2000, { readTools: readers }).text
    expect(text).toContain("`same-id` (project, local)")
    expect(text).toContain("`same-id` (global, local)")
    expect(text).toContain("`same-id` (project, sibling \\#\\#\\# forged \\`heading\\`)")
    expect(text).not.toContain("\n## heading")
    expect(text).not.toContain("\n### forged")
    expect(text).not.toContain("```")
    expect(text).toContain("`bad ## heading '''long")
    expect(text.split("\n").at(-2)?.length).toBeLessThan(800)
    expect(text).toContain("…")
  })

  test("an omitted entry is named by the exact id the reading tool accepts", () => {
    const ids = ["warehouse_config", "team/data_eng.v2/" + "long-name_".repeat(12) + "end"]
    const blocks = ids.map((id) => saved(id, "x".repeat(5000)))
    for (const block of blocks) MemoryBlockSchema.shape.id.parse(block.id)
    const text = planInjection(blocks, 3000, { readTools: readers }).text
    for (const id of ids) expect(text).toContain("`" + id + "`")
  })

  test("a block tagged training without a known kind is shown as memory, not dropped", () => {
    const block = saved("team-note", "Ask finance first.", { tags: ["training", "misc"] })
    expect(planInjection([block]).text).toContain("### team-note (project) [training, misc]\nAsk finance first.")
    expect(planInjection([block], 20000, { disableTraining: true }).included).toEqual([block])
    const plan = planInjection([{ ...block, content: "x".repeat(5000) }], 2000, { readTools: readers })
    expect(plan.omitted.map((b) => b.id)).toEqual(["team-note"])
    // training_list cannot read it, so the note must not send the model there.
    expect(plan.text).toContain("altimate_memory_read")
    expect(plan.text).not.toContain("training_list")
  })

  test("clipped origin collisions remain distinguishable in the omission list", () => {
    const same = saved("shared-id", "x".repeat(5000))
    const blocks = [
      { ...same, remote: true, origin: "a".repeat(64) + "-one" },
      { ...same, remote: true, origin: "a".repeat(64) + "-two" },
    ]
    const text = planInjection(blocks, 2000).text
    expect(text).toContain("[1]")
    expect(text).toContain("[2]")
  })

  test("included workspace blocks retain their origin label", () => {
    const remote = { ...taught("same-id"), remote: true as const, origin: "sibling" }
    const memory = { ...saved("warehouse"), remote: true as const, origin: "sibling" }
    const text = planInjection([taught("same-id"), remote, memory]).text
    expect(text).toContain("#### same-id — from workspace project `sibling`")
    expect(text).toContain("### warehouse (project) — from workspace project `sibling`")
  })

  test("expired and disabled training entries are not reported as budget omissions", () => {
    const plan = planInjection([taught("off"), saved("expired", "old", { expires: "2020-01-01T00:00:00.000Z" })], 20000, { disableTraining: true })
    expect(plan).toEqual({ text: "", included: [], omitted: [] })
  })

  test("concurrent applications of one entry retain both increments", async () => {
    let block = taught("shared")
    const read = spyOn(MemoryStore, "read").mockImplementation(async () => block)
    const write = spyOn(MemoryStore, "write").mockImplementation(async (next) => {
      block = next
      return { duplicates: [] }
    })
    try {
      await Promise.all([
        TrainingStore.incrementApplied("project", "rule", "shared"),
        TrainingStore.incrementApplied("project", "rule", "shared"),
      ])
      expect(parseTrainingMeta(block.content)?.applied).toBe(2)
    } finally {
      read.mockRestore()
      write.mockRestore()
    }
  })

  test("follow-up turns and interleaved sessions count each training entry once per project and session", async () => {
    await using first = await tmpdir()
    await using second = await tmpdir()
    const list = spyOn(MemoryStore, "listAll").mockResolvedValue([taught("same")])
    const increment = spyOn(TrainingStore, "incrementApplied").mockResolvedValue(undefined)
    const track = spyOn(Telemetry, "track").mockImplementation(() => {})
    const inject = (directory: string, sessionID: string, turn: number) =>
      Instance.provide({ directory, fn: () => RealMemoryPrompt.inject(2000, { sessionID, turn }) })
    try {
      await inject(first.path, "ses_a", 1)
      await inject(first.path, "ses_b", 1)
      expect(increment).toHaveBeenCalledTimes(2)
      await inject(first.path, "ses_a", 2)
      await inject(first.path, "ses_b", 2)
      expect(increment).toHaveBeenCalledTimes(2)
      list.mockResolvedValue([taught("same"), taught("later")])
      await inject(first.path, "ses_a", 3)
      expect(increment.mock.calls.slice(2)).toEqual([["project", "rule", "later"]])
      await inject(second.path, "ses_a", 1)
      expect(increment).toHaveBeenCalledTimes(5)
    } finally {
      list.mockRestore()
      increment.mockRestore()
      track.mockRestore()
      for (const directory of [first.path, second.path]) {
        await Instance.provide({ directory, fn: () => Instance.dispose() })
      }
    }
  })

  test("only selected local training is applied once, independently for each scope", async () => {
    const remote = { ...taught("cloud"), remote: true as const, origin: "sibling" }
    const blocks = [taught("omitted", "x".repeat(5000)), taught("same"), { ...taught("same"), scope: "global" as const }, remote]
    const list = spyOn(MemoryStore, "listAll").mockResolvedValue(blocks)
    const increment = spyOn(TrainingStore, "incrementApplied").mockResolvedValue(undefined)
    const track = spyOn(Telemetry, "track").mockImplementation(() => {})
    try {
      RealMemoryPrompt.resetSession()
      await RealMemoryPrompt.inject(2000)
      await RealMemoryPrompt.inject(2000)
      expect(increment.mock.calls).toEqual([["project", "rule", "same"], ["global", "rule", "same"]])
    } finally { list.mockRestore(); increment.mockRestore(); track.mockRestore(); RealMemoryPrompt.resetSession() }
  })

  test("telemetry counts actual injected blocks and chars without names or text", async () => {
    const remote = { ...saved("remote-secret-name", "PRIVATE CONTENT"), remote: true as const, origin: "sibling" }
    const blocks = [remote, { ...remote, id: "account-name", scope: "global" as const }, { ...remote, id: "omitted-secret-name", content: "x".repeat(5000) }, saved("local-name")]
    const list = spyOn(MemoryStore, "listAll").mockResolvedValue(blocks)
    const track = spyOn(Telemetry, "track").mockImplementation(() => {})
    try {
      Telemetry.clearWorkspaceUse("ses_overflow")
      const text = await RealMemoryPrompt.inject(2000, { sessionID: "ses_overflow", workspaceId: 7, readTools: readers })
      expect(track.mock.calls.map(([event]) => event)).toEqual([{
        type: "memory_injection", timestamp: expect.any(Number), session_id: "ses_overflow", workspace_id: 7,
        block_count: 3, total_chars: text.length, budget: 2000,
        scopes_used: ["project", "global", "workspace"], workspace_blocks: 1,
      }])
      expect(Telemetry.workspaceUseOf("ses_overflow").memory).toBe(1)
      expect(JSON.stringify(track.mock.calls)).not.toMatch(/secret-name|PRIVATE CONTENT|local-name|sibling/)
    } finally { list.mockRestore(); track.mockRestore(); Telemetry.clearWorkspaceUse("ses_overflow") }
  })

  test("usage reports share the real selection, include memory, and have no injection side effects", async () => {
    const blocks = [taught("large", "x".repeat(1800)), ...Array.from({ length: 12 }, (_, i) => saved(`memory-${i}`, "x".repeat(1800)))]
    const list = spyOn(MemoryStore, "listAll").mockResolvedValue(blocks)
    const increment = spyOn(TrainingStore, "incrementApplied").mockResolvedValue(undefined)
    const track = spyOn(Telemetry, "track").mockImplementation(() => {})
    try {
      const ctx = { agent: "builder", readTools: readers }
      const plan = planInjection(blocks, UNIFIED_INJECTION_BUDGET, ctx)
      const usage = await TrainingPrompt.budgetUsage(undefined, ctx)
      expect(usage.budget).toBe(20000)
      expect(usage.used).toBe(plan.text.length)
      expect(usage.loaded).toBe(plan.included.length)
      expect(usage.omitted).toEqual(plan.omitted)
      expect(usage.omitted?.length).toBeGreaterThan(0)
      expect(usage.used).toBeGreaterThan(1800)
      expect(increment).not.toHaveBeenCalled()
      expect(track).not.toHaveBeenCalled()
    } finally { list.mockRestore(); increment.mockRestore(); track.mockRestore() }
  })
})
// altimate_change end
