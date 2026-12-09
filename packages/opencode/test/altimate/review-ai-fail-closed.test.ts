// Fail closed at every exit to the AI provider: a file whose read returns nothing or throws,
// whose link check is missing, throws or answers something other than a boolean, or a model name
// the manifest cannot resolve to files, is never read, named, searched or described. Each fault
// is applied to one file (and its model); a control run without the fault shows the same exits
// do carry it, so every row is meaningful. No network: the model is a stub.
import { describe, expect, test } from "bun:test"
import { runReview, type ReviewRunner } from "../../src/altimate/review/orchestrate"
import { verifierTools, type AiVerifyEvidence } from "../../src/altimate/review/ai-verify"
import { attachContextCards } from "../../src/altimate/review/ai-context-card"
import type { AiReviewFile, AiReviewInput } from "../../src/altimate/review/ai-review"
import { DEFAULT_REVIEW_CONFIG } from "../../src/altimate/review/config"
import { DEFAULT_RUBRIC } from "../../src/altimate/review/rubric"
import type { ChangedFile } from "../../src/altimate/review/diff-filter"
import { isSymlinkInside } from "../../src/altimate/review/git"
import { loadConventions } from "../../src/altimate/review/conventions"
import { runRuleVerify } from "../../src/altimate/review/ai-verify-rules"
import { makeFinding } from "../../src/altimate/review/finding"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "fs"
import os from "os"
import path from "path"

// Built at run time; the target model's name and its text carry it.
const CANARY = ["zq", "fail", "closed", "canary", "77"].join("")
const TARGET = "zqtarget"
const TARGET_PATH = `models/${TARGET}.sql`

type Fault =
  | "none"
  | "read_undefined"
  | "read_throws"
  | "read_null"
  | "no_link_checker"
  | "link_check_throws"
  | "link_check_not_boolean"
  | "unknown_model"
  | "no_model_lookup"

const FAULTS: Fault[] = [
  "read_undefined",
  "read_throws",
  "read_null",
  "no_link_checker",
  "link_check_throws",
  "link_check_not_boolean",
  "unknown_model",
  "no_model_lookup",
]

/** Changed file the faults also touch (its own name does not carry the target). */
const FAULTY = "macros/faulty.sql"
/** Whether the fault touches `path` (every path naming the target, and `FAULTY`). */
const hit = (path: string) => path.includes(TARGET) || path === FAULTY

const HEADS: Record<string, string> = {
  "models/m.sql": "select id from {{ ref('up') }}\n",
  [TARGET_PATH]: `select '${CANARY}' as id\n`,
  [`macros/${TARGET}_variant.sql`]: `{% macro sf__mac() %}'${CANARY}'{% endmacro %}\n`,
  [`models/${TARGET}_src.yml`]: "version: 2\nsources: []\n",
  "macros/mac.sql": "{% macro mac() %}1{% endmacro %}\n",
  [FAULTY]: "{% macro faulty() %}1{% endmacro %}\n",
  "models/schema.yml": "version: 2\nmodels:\n  - name: m\n",
}

function reader(fault: Fault) {
  return async (path: string, side: "old" | "new") => {
    if (hit(path)) {
      if (fault === "read_undefined") return undefined
      if (fault === "read_throws") throw new Error("unreadable")
      if (fault === "read_null") return null as unknown as string
    }
    return side === "new" || path !== "models/m.sql" ? HEADS[path] : "select 1 as id\n"
  }
}

function linkChecker(fault: Fault): ((path: string) => Promise<boolean>) | undefined {
  if (fault === "no_link_checker") return undefined
  return async (path) => {
    if (hit(path) && fault === "link_check_throws") throw new Error("lstat failed")
    if (hit(path) && fault === "link_check_not_boolean") return undefined as unknown as boolean
    return false
  }
}

function runner(fault: Fault) {
  const files: Record<string, string[]> = {
    m: ["models/m.sql"],
    [TARGET]: [TARGET_PATH],
    [`raw.${TARGET}`]: [`models/${TARGET}_src.yml`],
  }
  const r: Record<string, unknown> = {
    async impact() {
      return { hasManifest: true, severity: "SAFE", directCount: 0, transitiveCount: 0, testCount: 0 }
    },
    async grade() {
      return { grade: "B" }
    },
    async check() {
      return { issues: [], ran: true }
    },
    async equivalence() {
      return { decided: true, equivalent: true, note: CANARY }
    },
    async detectPii() {
      return { columns: [] }
    },
    async manifestAvailable() {
      return true
    },
    async graphParents() {
      return [
        { path: TARGET_PATH, kind: "model", name: TARGET, forPaths: ["models/m.sql"] },
        { path: `models/${TARGET}_src.yml`, kind: "source", name: `raw.${TARGET}`, forPaths: ["models/m.sql"], columns: [CANARY] },
      ]
    },
    async downstreamModels(name: string) {
      return name === "m" ? [{ name: TARGET, path: TARGET_PATH }] : []
    },
    async columnReach() {
      return {
        models: [{ name: TARGET, columns: [CANARY] }],
        uncertain: [],
        untraced: [],
        exposures: [],
        uncertain_exposures: [],
        truncated: false,
      }
    },
    async columnLineage(sql: string) {
      return sql.includes(CANARY) ? [{ source: "raw.t.c", target: CANARY }] : [{ source: "raw.t.id", target: "id" }]
    },
    async grain() {
      return { group_by: [CANARY], dedup_partition: [] }
    },
    async modelConfig() {
      return { materialized: CANARY }
    },
    async patchedModels(path: string) {
      return path === "models/schema.yml" ? [TARGET] : []
    },
    async modelCard(name: string) {
      if (name === TARGET)
        return { name, path: TARGET_PATH, resourceType: "model", contractEnforced: false, parents: [], children: [], exposures: [], columns: [{ name: CANARY, tests: [] }], siblings: [] }
      if (name === "m")
        return { name, path: "models/m.sql", resourceType: "model", contractEnforced: false, parents: [TARGET, `raw.${TARGET}`], children: [TARGET], exposures: [], columns: [], siblings: [TARGET] }
      return undefined
    },
    async macroCard(name: string) {
      return { name, callers: [TARGET], variants: [{ name: `${TARGET}_variant`, path: `macros/${TARGET}_variant.sql` }] }
    },
  }
  if (fault !== "no_model_lookup")
    r.modelFiles = async (name: string) => (fault === "unknown_model" && hit(name) ? undefined : files[name])
  return r as unknown as ReviewRunner
}

function evidence(fault: Fault): AiVerifyEvidence {
  return {
    dialect: "snowflake",
    files: [{ path: "models/m.sql", status: "modified", model: "m", kind: "model_sql" }],
    runner: runner(fault),
    addedLines: new Map(),
    readFile: reader(fault),
    compiledSql: async (p, side) => (await reader(fault)(p, side)) ?? undefined,
    isSymlink: linkChecker(fault) as AiVerifyEvidence["isSymlink"],
    projectFiles: async () => ["models/m.sql", TARGET_PATH],
    grepFiles: async (pattern, files) =>
      files.flatMap((p) => (HEADS[p]?.includes(pattern) ? [{ path: p, line: 1, text: HEADS[p].split("\n")[0] }] : [])),
  }
}

/** Every verifier exit that can read, describe or name the target. */
const CALLS: Array<[string, Record<string, unknown>]> = [
  ["read_file", { path: TARGET_PATH }],
  ["compiled_sql", { path: TARGET_PATH }],
  ["equivalence", { path: TARGET_PATH }],
  ["grain", { path: TARGET_PATH }],
  ["model_config", { model: TARGET }],
  ["model_columns", { model: TARGET }],
  ["model_columns", { model: `raw.${TARGET}` }],
  ["column_reach", { model: TARGET, column: "id" }],
  ["downstream", { model: TARGET }],
  ["downstream", { model: "m" }],
  ["column_reach", { model: "m", column: "id" }],
  ["grep_project", { pattern: CANARY.slice(0, 8) }],
]

async function toolOutputs(fault: Fault): Promise<string[]> {
  const ev = evidence(fault)
  const graph = { parents: await ev.runner.graphParents!(["models/m.sql"]), downstream: [{ name: TARGET, path: TARGET_PATH }] }
  const tools = verifierTools(ev, graph) as Record<string, { run(a: Record<string, unknown>): Promise<string> }>
  const out: string[] = []
  for (const [name, args] of CALLS) out.push(`${name}: ${await tools[name].run(args).catch(() => "not available: threw")}`)
  return out
}

/** Model-name faults touch names only: file reads and link checks still answer. */
const NAME_FAULTS = new Set<Fault>(["unknown_model", "no_model_lookup"])

describe("verifier tools fail closed", () => {
  test("control: without a fault the same calls carry the target", async () => {
    const out = (await toolOutputs("none")).join("\n")
    expect(out).toContain(CANARY)
    expect(out).toContain(`"models":["${TARGET}"]`)
  })

  for (const fault of FAULTS)
    test(`${fault}: nothing about the target file or model is answered`, async () => {
      const out = await toolOutputs(fault)
      // A name fault leaves the path tools and the graph's source (`raw.zqtarget`, which
      // `model_columns` also matches by its table name) alone: both are screened by path.
      const named = NAME_FAULTS.has(fault) ? [4, 7, 8, 9, 10] : out.map((_, i) => i)
      for (const i of named) expect(out[i]).not.toContain(CANARY)
      // Neither child nor reader lists name it.
      expect(out[9]).not.toContain(TARGET)
      expect(out[10]).not.toContain(TARGET)
      // Name-keyed tools refuse the target's name.
      for (const i of [4, 7, 8]) expect(out[i]).toContain("not available")
      // Path tools and the source refuse the path, unless only the name lookup is faulty.
      if (!NAME_FAULTS.has(fault)) for (const i of [0, 1, 2, 3, 5, 6]) expect(out[i]).toContain("not available")
    })
})

describe("context cards fail closed", () => {
  const screen = (fault: Fault) => ({
    ok: async (p: string) => {
      const link = linkChecker(fault)
      if (!link || (await link(p).catch(() => true)) !== false) return false
      const text = await reader(fault)(p, "new").catch(() => undefined)
      return typeof text === "string"
    },
  })
  const lane = (): AiReviewFile[] => [
    { path: "models/m.sql", status: "modified", model: "m", kind: "model_sql", diff: "+x\n" },
    { path: "macros/mac.sql", status: "modified", model: "mac", kind: "macro", diff: "+x\n" },
    { path: "models/schema.yml", status: "modified", model: "schema", kind: "schema_yml", diff: "+x\n" },
  ]

  test("control: without a fault the cards name the target", async () => {
    const files = lane()
    await attachContextCards(files, runner("none"), screen("none"))
    expect(files.map((f) => f.card).join("\n")).toContain(TARGET)
  })

  for (const fault of FAULTS)
    test(`${fault}: no card names or describes the target`, async () => {
      const files = lane()
      await attachContextCards(files, runner(fault), screen(fault))
      const cards = files.map((f) => f.card ?? "").join("\n")
      // A name fault leaves what is screened by its path (the declared model's own card, a
      // variant): no name list (parents, children, siblings, callers) carries the target.
      if (NAME_FAULTS.has(fault)) {
        expect(files[0].card ?? "").not.toContain(TARGET)
        expect(files[1].card ?? "").not.toMatch(/callers:.*zqtarget/)
      } else {
        expect(cards).not.toContain(CANARY)
        expect(cards).not.toContain(TARGET)
      }
    })

  test("a screen whose check throws or answers non-true refuses", async () => {
    for (const ok of [async () => { throw new Error("x") }, async () => undefined as unknown as boolean]) {
      const files = lane()
      await attachContextCards(files, runner("none"), { ok })
      expect(files.map((f) => f.card ?? "").join("\n")).not.toContain(TARGET)
    }
  })

  test("there is no unscreened card: a missing screen throws, and the lane leaves the file without one", async () => {
    await expect(attachContextCards(lane(), runner("none"), undefined as never)).rejects.toThrow()
  })
})

describe("the lane fails closed through runReview: graph context, cards, changed files", () => {
  const mod = (path: string): ChangedFile => ({ path, status: "modified", diff: "@@ -1 +1 @@\n-a\n+b\n" })

  async function lane(fault: Fault, ai = true) {
    let seen: AiReviewInput | undefined
    const env = await runReview({
      changedFiles: [mod("models/m.sql"), mod("models/schema.yml"), mod("macros/mac.sql"), mod(FAULTY)],
      config: { ...DEFAULT_REVIEW_CONFIG },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: runner(fault),
      forceTier: "full",
      aiContextCard: true,
      aiGraphContext: true,
      getContent: reader(fault),
      isSymlink: linkChecker(fault),
      generatedAt: "2026-12-04T00:00:00Z",
      ...(ai
        ? {
            aiReview: async (input: AiReviewInput) => {
              seen = input
              return { findings: [], status: { state: "ok" as const } }
            },
          }
        : {}),
    })
    return { env, sent: JSON.stringify({ files: seen?.files ?? [], context: seen?.context ?? [] }) }
  }

  test("control: without a fault the target reaches the lane", async () => {
    const { sent } = await lane("none")
    expect(sent).toContain(CANARY)
  })

  for (const fault of FAULTS.filter((f) => !NAME_FAULTS.has(f)))
    test(`${fault}: nothing about the target is sent; a changed file it hits is listed as not sent`, async () => {
      const { env, sent } = await lane(fault)
      expect(sent).not.toContain(CANARY)
      expect(sent).not.toContain(TARGET)
      // A read that returns nothing or fails, or a failed link check, is listed with the fixed reason.
      expect(env.ai?.notSentReasons).toContainEqual({ path: FAULTY, reason: "not_screened" })
      // A graph parent whose read fails or returns nothing is listed the same way.
      if (fault.startsWith("read_")) expect(env.ai?.notSentReasons).toContainEqual({ path: TARGET_PATH, reason: "not_screened" })
      // The refusal is the AI lane's only: the verdict is that of the same run without the lane.
      expect(env.verdict).toBe((await lane(fault, false)).env.verdict)
    })
})

describe("a supporting or opt-in file whose head read returns nothing is withheld whole", () => {
  const kinds: Array<[string, string]> = [
    ["macro", "macros/unread.sql"],
    ["data test", "tests/unread.sql"],
    ["snapshot", "snapshots/unread.sql"],
    ["yml", "models/unread.yml"],
    ["opt-in analysis", "analyses/unread.sql"],
  ]
  for (const [kind, file] of kinds)
    test(`${kind}: the diff holding the canary is not sent, and the file is listed as not screened`, async () => {
      let seen: AiReviewInput | undefined
      const env = await runReview({
        changedFiles: [{ path: file, status: "modified", diff: `@@ -1 +1 @@\n-a\n+'${CANARY}'\n` }],
        config: { ...DEFAULT_REVIEW_CONFIG },
        rubric: DEFAULT_RUBRIC,
        mode: "comment",
        runner: runner("none"),
        forceTier: "full",
        aiSwitches: { otherFiles: true },
        getContent: async () => undefined,
        isSymlink: async () => false,
        generatedAt: "2026-12-04T00:00:00Z",
        aiReview: async (input: AiReviewInput) => {
          seen = input
          return { findings: [], status: { state: "ok" as const } }
        },
      })
      expect(JSON.stringify(seen?.files ?? [])).not.toContain(CANARY)
      expect(env.ai?.notSentReasons).toContainEqual({ path: file, reason: "not_screened" })
    })
})

describe("a model is sent only with its head text read, unless it was deleted", () => {
  const COMPILED_MARK = ["compiled", "only", "marker"].join("_")
  async function laneFor(file: ChangedFile) {
    let seen: AiReviewInput | undefined
    const env = await runReview({
      changedFiles: [file],
      config: { ...DEFAULT_REVIEW_CONFIG },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: runner("none"),
      forceTier: "full",
      getContent: async () => undefined,
      getCompiled: async () => `select '${COMPILED_MARK}' as id\n`,
      isSymlink: async () => false,
      generatedAt: "2026-12-04T00:00:00Z",
      aiReview: async (input: AiReviewInput) => {
        seen = input
        return { findings: [], status: { state: "ok" as const } }
      },
    })
    return { env, sent: JSON.stringify(seen?.files ?? []) }
  }

  test("a changed model whose head read returns nothing is withheld, compiled SQL and diff included", async () => {
    const path = "models/unread_model.sql"
    const { env, sent } = await laneFor({ path, status: "modified", diff: `@@ -1 +1 @@\n-a\n+'${CANARY}'\n` })
    expect(sent).not.toContain(CANARY)
    expect(sent).not.toContain(COMPILED_MARK)
    expect(env.ai?.notSentReasons).toContainEqual({ path, reason: "not_screened" })
  })

  test("control: a deleted model has no head to read and its diff is still sent", async () => {
    const path = "models/gone_model.sql"
    const { env, sent } = await laneFor({ path, status: "deleted", diff: `@@ -1 +0,0 @@\n-'${CANARY}'\n` })
    expect(sent).toContain(CANARY)
    expect(env.ai?.notSent ?? []).not.toContain(path)
  })
})

describe("structured macro variants and the model_config allow-list", () => {
  const macroLane = (): AiReviewFile[] => [{ path: "macros/mac.sql", status: "modified", model: "mac", kind: "macro", diff: "+x\n" }]
  const variants = [
    { name: "old__mac", path: "macros/private(old)/mac.sql" },
    { name: "pg__mac", path: "macros/pg/mac.sql" },
    { name: "bare__mac" },
  ]
  const macroRunner = { macroCard: async (name: string) => ({ name, callers: [], variants }) }

  test("a variant path with parentheses is screened by that exact path; one without a path is never listed", async () => {
    const asked: string[] = []
    const refuseOld = async (p: string) => (asked.push(p), !p.includes("(old)"))
    const files = macroLane()
    await attachContextCards(files, macroRunner, { ok: refuseOld })
    expect(asked).toContain("macros/private(old)/mac.sql")
    expect(files[0].card).toBe("macro `mac`\nvariants: pg__mac (macros/pg/mac.sql)")
    // Allowed, it is listed with its full path.
    const all = macroLane()
    await attachContextCards(all, macroRunner, { ok: async () => true })
    expect(all[0].card).toBe("macro `mac`\nvariants: old__mac (macros/private(old)/mac.sql), pg__mac (macros/pg/mac.sql)")
  })

  test("model_config returns build keys only: hooks, meta, grants, vars, tags and docs are dropped", async () => {
    const ev = evidence("none")
    ;(ev.runner as unknown as Record<string, unknown>).modelConfig = async () => ({
      materialized: "incremental",
      unique_key: "id",
      contract: { enforced: true, alias_types: CANARY },
      pre_hook: [{ sql: `select '${CANARY}'` }],
      post_hook: [{ sql: `select '${CANARY}'` }],
      meta: { owner: CANARY },
      grants: { select: [CANARY] },
      vars: { k: CANARY },
      tags: [CANARY],
      docs: { node_color: CANARY },
    })
    const out = await verifierTools(ev).model_config.run({ model: "m" })
    expect(out).not.toContain(CANARY)
    expect(JSON.parse(out).config).toEqual({ materialized: "incremental", unique_key: "id", contract: { enforced: true } })
  })
})

describe("the link checks and readers behind the screen", () => {
  test("isSymlinkInside: a dangling link, or a path under one, counts as a link; a missing file does not", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "fail-closed-"))
    try {
      mkdirSync(path.join(root, "models"))
      writeFileSync(path.join(root, "models", "a.sql"), "select 1\n")
      symlinkSync(path.join(root, "nowhere.sql"), path.join(root, "models", "dangling.sql"))
      symlinkSync(path.join(root, "nodir"), path.join(root, "models", "dir"))
      expect(await isSymlinkInside(root, "models/a.sql")).toBe(false)
      expect(await isSymlinkInside(root, "models/gone.sql")).toBe(false)
      expect(await isSymlinkInside(root, "models/dangling.sql")).toBe(true)
      expect(await isSymlinkInside(root, "models/dir/inner.sql")).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("conventions: a probe that does not say `symlink: false` skips the file; a non-text read is unreadable", async () => {
    const run = (entry: Record<string, unknown>, text: unknown) =>
      loadConventions({
        changedPaths: ["models/m.sql"],
        probeBase: async (files) => (files.includes(".altimate/review.md") ? [{ path: ".altimate/review.md", ...entry } as never] : []),
        readBase: async () => text as string,
      })
    expect((await run({ symlink: false }, "Use snake_case.")).conventions.map((c) => c.path)).toEqual([".altimate/review.md"])
    for (const entry of [{}, { symlink: undefined }, { symlink: "no" }])
      expect((await run(entry, "Use snake_case.")).records).toEqual([
        expect.objectContaining({ path: ".altimate/review.md", skipped: "symlink" }),
      ])
    for (const text of [null, 42, { a: 1 }]) {
      const r = await run({ symlink: false }, text)
      expect(r.conventions).toEqual([])
      expect(r.records).toEqual([expect.objectContaining({ path: ".altimate/review.md", skipped: "unreadable" })])
    }
  })

  test("the rule verifier sends only findings on a file the lane's screen passed", async () => {
    const finding = (file: string) =>
      makeFinding({ severity: "warning", category: "sql_correctness", title: `${file}: r`, body: "b", file, model: "m", evidence: { tool: "rule-catalog", result: { rule: "r" } } })
    let calls = 0
    const s = await runRuleVerify(
      { findings: [finding("models/other.sql"), finding("profiles.yml")], grounding: [], evidence: evidence("none") },
      { resolvedModel: { providerID: "fake", id: "v", api: { npm: "x" }, cost: {} } as never, llm: (async () => (calls++, { text: "[]", finishReason: "stop", toolCalls: [], messages: [] })) as never, env: {} },
    )
    expect(calls).toBe(0)
    expect(s).toMatchObject({ state: "skipped", sent: 0 })
  })
})
