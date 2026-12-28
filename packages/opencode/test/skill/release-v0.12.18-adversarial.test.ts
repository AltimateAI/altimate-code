import { afterEach, describe, expect, test } from "bun:test"
import { ClaudeAgentCatalog } from "@/altimate/provider/claude-agent/catalog"
import { ClaudeProbe } from "@/altimate/provider/claude-agent/claude/probe"
import { ClaudeAgent } from "@/altimate/provider/claude-agent"
import { ClaudeAgentLanguageModel } from "@/altimate/provider/claude-agent/language-model/claude-agent-language-model"
import { RunAccounting } from "@/cli/cmd/run-accounting"
import { RunTimeBudget } from "@/cli/cmd/run-time-budget"
import { SessionTermination } from "@/session/termination"

describe("v0.12.18 time budget boundaries", () => {
  const budgets = [0.001, 1, 5, 60, 599, 600, 601, 1499, 1500, 1501, 3600, 86_400, 1e9]

  test("the deadlines are ordered and leave time to answer for every budget", () => {
    for (const budget of budgets) {
      const at = (share: number) => budget * share
      expect(RunTimeBudget.deadline(0, budget)).toBeUndefined()
      expect(RunTimeBudget.deadline(at(0.79), budget)).toBeUndefined()
      expect(RunTimeBudget.deadline(budget, budget)).toBe("hard")
      expect(RunTimeBudget.interruptDue(budget, budget)).toBe(true)
      for (let share = 0; share < 1; share += 0.001)
        if (RunTimeBudget.interruptDue(at(share), budget)) {
          // Never cut a step off before the run could have been asked for its answer.
          expect(RunTimeBudget.deadline(at(share), budget)).toBe("soft")
          break
        }
    }
  })

  test("budgets up to ten minutes interrupt at the soft deadline, longer ones two minutes before the end", () => {
    expect(RunTimeBudget.interruptDue(480, 600)).toBe(true)
    expect(RunTimeBudget.interruptDue(479.9, 600)).toBe(false)
    expect(RunTimeBudget.interruptDue(3479.9, 3600)).toBe(false)
    expect(RunTimeBudget.interruptDue(3480, 3600)).toBe(true)
    expect(RunTimeBudget.deadline(3299.9, 3600)).toBeUndefined()
    expect(RunTimeBudget.deadline(3300, 3600)).toBe("soft")
  })

  test("unusable clock values never report a deadline", () => {
    expect(RunTimeBudget.deadline(Number.NaN, 600)).toBeUndefined()
    expect(RunTimeBudget.interruptDue(Number.NaN, 600)).toBe(false)
    expect(RunTimeBudget.deadline(-5, 600)).toBeUndefined()
    for (const value of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "600", null, undefined, {}])
      expect(RunTimeBudget.isValidTimeBudget(value)).toBe(false)
  })

  test("the reminder still points at the final-answer tool", () => {
    expect(SessionTermination.REPLY_BEFORE_TIME_BUDGET).toContain("answer_commit")
  })
})

describe("v0.12.18 request ownership", () => {
  test("only a new reply moves the run on, whatever its ids look like", () => {
    const ownership = RunAccounting.createRequestOwnership()
    for (const id of ["__proto__", "constructor", "", "a".repeat(10_000), "'; DROP TABLE x; --"]) {
      ownership.beginRequest(id)
      expect(ownership.onAssistantMessage({ id: `reply:${id}`, parentID: id })).toBe(true)
      expect(ownership.ownerOf(`reply:${id}`)).toBe(id)
      expect(ownership.onAssistantMessage({ id: `reply:${id}`, parentID: "someone-else" })).toBe(false)
      expect(ownership.ownerOf(`reply:${id}`)).toBe(id)
    }
  })

  test("a reply to an unknown request has no owner, so it inherits no committed answer", () => {
    const ownership = RunAccounting.createRequestOwnership()
    ownership.beginRequest("first")
    expect(ownership.onAssistantMessage({ id: "stray", parentID: "never-seen" })).toBe(true)
    expect(ownership.ownerOf("stray")).toBeUndefined()
  })
})

describe("v0.12.18 context windows", () => {
  const session = (rawMaxTokens: unknown) =>
    ({ getContextUsage: async () => ({ rawMaxTokens }) }) as unknown as Parameters<typeof ClaudeProbe.contextWindow>[0]

  test("only a positive whole number is accepted", async () => {
    expect(await ClaudeProbe.contextWindow(session(1))).toBe(1)
    for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 60, "1000000", null, undefined, {}, [5]])
      await expect(ClaudeProbe.contextWindow(session(value))).rejects.toThrow("valid context window")
  })

  test("a model from another provider is left alone", () => {
    const model = { limit: { context: 200_000 } }
    for (const language of [undefined, null, {}, { onContext: 1 }, "claude"]) ClaudeAgent.followContext(language, model)
    expect(model.limit.context).toBe(200_000)
    const claude = new ClaudeAgentLanguageModel.Model("haiku", { run: async () => {} })
    ClaudeAgent.followContext(claude, model)
    claude.onContext!(500_000)
    expect(model.limit.context).toBe(500_000)
  })

  const connection = { ANTHROPIC_BASE_URL: "https://release-0-12-18.example.com" }
  const list = (...models: { value: string; resolvedModel?: string }[]) =>
    ({
      account: {},
      models: models.map((model) => ({ ...model, displayName: model.value, description: "" })),
    }) as unknown as ClaudeProbe.Result
  afterEach(() => ClaudeAgentCatalog.update(list(), undefined, connection))

  test("many overlapping saves all survive", async () => {
    const names = Array.from({ length: 20 }, (_, index) => `model-${index}`)
    await ClaudeAgentCatalog.update(list(...names.map((value) => ({ value }))), undefined, connection)
    await Promise.all(names.map((id, index) => ClaudeAgentCatalog.saveContext({ id }, 1_000 + index, connection)))
    const saved = await ClaudeAgentCatalog.load(connection)
    expect(saved.models.map((model) => model.contextWindow)).toEqual(names.map((_, index) => 1_000 + index))
  })

  test("a window for an unlisted, hostile or moved model changes nothing", async () => {
    await ClaudeAgentCatalog.update(list({ value: "opus", resolvedModel: "new" }), undefined, connection)
    const before = await ClaudeAgentCatalog.load(connection)
    for (const model of [{ id: "__proto__" }, { id: "../../etc/passwd" }, { id: "" }, { id: "opus", resolvedModel: "old" }, { id: "opus" }])
      await ClaudeAgentCatalog.saveContext(model, 9, connection)
    expect(await ClaudeAgentCatalog.load(connection)).toEqual(before)
    expect(({} as Record<string, unknown>).contextWindow).toBeUndefined()
  })
})
