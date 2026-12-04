// The one screen and the one exclusion predicate at every AI exit that is not a changed file:
// graph context (incl. a source's columns), context cards for declared models, and the
// verifier's tools (path tools, name-keyed tools, project search) — which the rule verifier and
// replay reuse through the same evidence. No network: the model is a stub.
import { describe, expect, test } from "bun:test"
import { runReview, type ReviewRunner } from "../../src/altimate/review/orchestrate"
import { verifierTools, type AiVerifyEvidence } from "../../src/altimate/review/ai-verify"
import type { AiReviewInput } from "../../src/altimate/review/ai-review"
import { DEFAULT_REVIEW_CONFIG } from "../../src/altimate/review/config"
import { DEFAULT_RUBRIC } from "../../src/altimate/review/rubric"
import type { ChangedFile } from "../../src/altimate/review/diff-filter"

const C = (tag: string) => "zq" + tag.toLowerCase() + "canary" + "41"
const CANARIES = ["EXCLSQL", "EXCLCOL", "EXCLCARD", "CREDCOL", "CREDCARD"].map(C)
const leaked = (text: string) => CANARIES.filter((c) => text.includes(c))

const FILES: Record<string, string> = {
  "models/m.sql": "select id from {{ ref('billing') }}\n",
  "models/schema.yml": "version: 2\nmodels:\n  - name: billing\n  - name: vault\n  - name: m\n",
  "models/private/billing.sql": `select '${C("EXCLSQL")}' as id\n`,
  "models/private/src.yml": "version: 2\nsources: []\n",
  "models/src_ok.yml": "version: 2\nsources: []\n",
  "models/credentials/src.yml": "version: 2\nsources: []\n",
  "models/credentials/vault.sql": "select 1 as id\n",
}

const card = (name: string, path: string, col: string) => ({
  name,
  path,
  resourceType: "model",
  contractEnforced: false,
  parents: [],
  children: [],
  exposures: [],
  columns: [{ name: col, tests: [] }],
  siblings: [],
})

const runner = {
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
    return { decided: true, equivalent: true }
  },
  async detectPii() {
    return { columns: [] }
  },
  async manifestAvailable() {
    return true
  },
  async graphParents() {
    return [
      { path: "models/private/billing.sql", kind: "model", name: "billing", forPaths: ["models/m.sql"] },
      { path: "models/private/src.yml", kind: "source", name: "raw.pay", forPaths: ["models/m.sql"], columns: [C("EXCLCOL")] },
      { path: "models/credentials/src.yml", kind: "source", name: "raw.vault", forPaths: ["models/m.sql"], columns: [C("CREDCOL")] },
    ]
  },
  async patchedModels(path: string) {
    return path === "models/schema.yml" ? ["billing", "vault", "m"] : []
  },
  async modelCard(name: string) {
    if (name === "billing") return card("billing", "models/private/billing.sql", C("EXCLCARD"))
    if (name === "vault") return card("vault", "models/credentials/vault.sql", C("CREDCARD"))
    if (name === "m") return { ...card("m", "models/m.sql", "id"), parents: ["billing", "vault", "raw.pay", "raw.ok", "raw.nofile"], children: ["vault"], siblings: ["billing"] }
    return undefined
  },
  async modelFiles(name: string) {
    return {
      billing: ["models/private/billing.sql"],
      vault: ["models/credentials/vault.sql"],
      m: ["models/m.sql"],
      elsewhere: ["models/other/elsewhere.sql"],
      "raw.pay": ["models/private/src.yml"],
      "raw.ok": ["models/src_ok.yml"],
    }[name]
  },
  async modelConfig(name: string) {
    return { materialized: "table", meta: { note: C("EXCLCARD") + name } }
  },
} as unknown as ReviewRunner

const mod = (path: string): ChangedFile => ({ path, status: "modified", diff: "@@ -1 +1 @@\n-x\n+" + FILES[path].split("\n")[0] + "\n" })

async function lane(excludeGlobs: string[]) {
  let seen: AiReviewInput | undefined
  const outputs: string[] = []
  await runReview({
    changedFiles: [mod("models/m.sql"), mod("models/schema.yml")],
    config: { ...DEFAULT_REVIEW_CONFIG },
    rubric: { ...DEFAULT_RUBRIC, exclusions: { ...DEFAULT_RUBRIC.exclusions, excludeGlobs } },
    mode: "comment",
    runner,
    forceTier: "full",
    aiContextCard: true,
    aiGraphContext: true,
    aiVerify: true,
    getContent: async (p, side) => (side === "old" ? undefined : FILES[p]),
    projectFiles: async () => Object.keys(FILES),
    grepFiles: async (pattern, files) =>
      files.flatMap((p) => (FILES[p]?.includes(pattern) ? [{ path: p, line: 1, text: FILES[p].split("\n")[0] }] : [])),
    generatedAt: "2026-12-04T00:00:00Z",
    isSymlink: async () => false,
    aiReview: async (input) => {
      seen = input
      const ev = input.evidence as AiVerifyEvidence
      const parents = await runner.graphParents!(["models/m.sql"])
      const tools = verifierTools(ev, { parents, downstream: [] })
      for (const [name, args] of [
        ["grep_project", { pattern: "canary" }],
        ["grep_project", { pattern: "select" }],
        ["read_file", { path: "models/private/billing.sql" }],
        ["read_file", { path: "private/billing.sql" }],
        ["compiled_sql", { path: "models/private/billing.sql" }],
        ["model_config", { model: "billing" }],
        ["model_columns", { model: "raw.pay" }],
        ["model_columns", { model: "raw.vault" }],
        ["model_config", { model: "vault" }],
        ["model_config", { model: "m" }],
        ["model_config", { model: "elsewhere" }],
        ["model_config", { model: "unknown_model" }],
      ] as const)
        outputs.push(`${name}: ${await (tools as any)[name].run(args)}`)
      return { findings: [], status: { state: "ok" } }
    },
  })
  return { seen: seen!, outputs }
}

describe("exclusions and the screen at every AI exit", () => {
  test("an excluded or credential-named file reaches no exit: graph context, cards, path, name and search tools", async () => {
    const { seen, outputs } = await lane(["models/private/**"])
    const sent = JSON.stringify({ files: seen.files, context: seen.context })
    expect(leaked(sent)).toEqual([])
    expect(leaked(outputs.join("\n"))).toEqual([])
    // A model the screen allows still gets its card and its (allow-listed) config.
    const mCard = seen.files.find((f) => f.path === "models/schema.yml")?.card ?? ""
    expect(mCard).toContain("model `m`")
    // A withheld or excluded model or source is not named in another model's card either; a
    // source whose yml passes the screen stays; a name that resolves to no file is left out.
    expect(mCard).toContain("parents: raw.ok")
    expect(mCard).not.toMatch(/raw\.pay|raw\.nofile/)
    expect(mCard).not.toMatch(/billing|vault/)
    expect(JSON.parse(outputs[9].slice("model_config: ".length)).config).toEqual({ materialized: "table" })
    // A clean model outside the files under review and their graph, and a name the manifest does not have: refused.
    expect(outputs[10]).toContain("outside review scope")
    expect(outputs[11]).toContain("outside review scope")
    // Every other tool call above names the excluded or credential-named file or model: refused.
    for (const o of outputs.slice(2, 9)) expect(o).toContain("not available")
  })

  test("without the glob, the excluded file is readable again (the predicate is the only difference)", async () => {
    const { outputs } = await lane([])
    expect(outputs.find((o) => o.startsWith("read_file: ") && o.includes(C("EXCLSQL")))).toBeDefined()
    // Credential-named files stay withheld whatever the globs.
    expect(outputs.join("\n")).not.toContain(C("CREDCOL"))
    expect(outputs.join("\n")).not.toContain(C("CREDCARD"))
  })
})

describe("verifier tool answers that cannot be evidence", () => {
  const ev = (over: Partial<AiVerifyEvidence>): AiVerifyEvidence => ({
    files: [{ path: "models/m.sql", status: "modified", model: "m" }],
    isSymlink: async () => false,
    runner: { async equivalence() { return { decided: false } } } as any,
    addedLines: new Map(),
    readFile: async () => "select 1",
    compiledSql: async () => "select 1",
    ...over,
  })

  test("an undecided equivalence is not available, so it cannot ground a refutation", async () => {
    expect(await verifierTools(ev({})).equivalence.run({ path: "models/m.sql" })).toContain("not available")
  })

  test("a search hit in a file whose read fails is left out, as one holding a key", async () => {
    const tools = verifierTools(
      ev({
        projectFiles: async () => ["models/m.sql", "models/n.sql"],
        grepFiles: async (_p, files) => files.map((p) => ({ path: p, line: 1, text: "select amount" })),
        readFile: async (p) => {
          if (p === "models/n.sql") throw new Error("unreadable")
          return "select amount"
        },
      }),
    )
    expect(await tools.grep_project.run({ pattern: "amount" })).toBe("models/m.sql:1: select amount")
  })
})

describe("context cards the runner could not build", () => {
  test("a manifest lookup that failed inside the runner counts as a card not built, not as a verifier tool error", async () => {
    const failed = new Map<string, number>()
    let scoped = false
    const r = {
      ...(runner as object),
      async advisory<T>(fn: () => Promise<T>) {
        scoped = true
        try {
          return await fn()
        } finally {
          scoped = false
        }
      },
      advisoryFailures: () => new Map(failed),
      // The real runner catches its own error, records it and returns nothing.
      async modelCard() {
        if (scoped) failed.set("modelCard", (failed.get("modelCard") ?? 0) + 1)
        return undefined
      },
      async patchedModels() {
        return []
      },
    } as unknown as ReviewRunner
    const env = await runReview({
      changedFiles: [mod("models/m.sql")],
      config: { ...DEFAULT_REVIEW_CONFIG },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: r,
      forceTier: "full",
      aiContextCard: true,
      getContent: async (p, side) => (side === "old" ? undefined : FILES[p]),
      generatedAt: "2026-12-04T00:00:00Z",
      isSymlink: async () => false,
      aiReview: async () => ({ findings: [], status: { state: "ok", verifier: { state: "ok", durationMs: 0, turns: 0, toolCalls: 0, reviewed: 0, kept: 0, discarded: 0, summary: 0, unreviewed: 0 } } }),
    })
    expect(env.ai?.cardsFailed).toBe(1)
    expect(env.ai?.verifier?.toolErrors ?? 0).toBe(0)
    expect(env.engineErrors ?? []).toEqual([])
  })
})
