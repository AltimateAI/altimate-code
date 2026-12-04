import { describe, test, expect, spyOn, mock, afterEach, beforeEach } from "bun:test"
import { writeFileSync } from "node:fs"
import path from "node:path"
import { runReview, type ReviewRunner } from "../../src/altimate/review/orchestrate"
import { DEFAULT_REVIEW_CONFIG } from "../../src/altimate/review/config"
import { DEFAULT_RUBRIC } from "../../src/altimate/review/rubric"
import {
  changedLineCount,
  planAiInput,
  runAiReview,
  seedDiffExcerpt,
  selectAiFilesByQuota,
  type AiReviewFile,
  type AiReviewInput,
} from "../../src/altimate/review/ai-review"
import { attachContextCards } from "../../src/altimate/review/ai-context-card"
import { coverageNotes, inlineComments, renderSummary } from "../../src/altimate/review/format"
import { emitReviewRun } from "../../src/altimate/review/telemetry"
import { Telemetry } from "../../src/altimate/telemetry"
import { createDispatcherRunner } from "../../src/altimate/review/runner"
import type { ChangedFile } from "../../src/altimate/review/diff-filter"
import type { VerdictEnvelope } from "../../src/altimate/review/verdict"
import { tmpdir } from "../fixture/fixture"

// The core prompt runs for real: re-register the engine in case another file called `Dispatcher.reset()`.
beforeEach(async () => {
  ;(await import("../../src/altimate/native/altimate-core")).registerAll()
})

afterEach(() => mock.restore())

/** Runs `fn` with `env` added to `process.env`, then restores it exactly. */
async function withEnv<T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = { ...process.env }
  Object.assign(process.env, env)
  try {
    return await fn()
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]
    Object.assign(process.env, saved)
  }
}

const stubRunner = (over: Partial<ReviewRunner> = {}): ReviewRunner =>
  ({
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
    ...over,
  }) as ReviewRunner

// Secret-shaped values, built at run time so no literal in this file looks like one.
const opaque = (tag: string) => [tag, ..."9f8e7d6c5b4a3210".split("")].join("") + "Qz"
const SECRET = {
  git: ["gh", "p_"].join("") + opaque("GIT"),
  var: opaque("VAR"),
  macro: opaque("MAC"),
  prof: opaque("PROF"),
  env: opaque("ENV"),
  config: opaque("CFG"),
}
const PII = { name: `Jane ${opaque("PII")}`, email: `jane.${opaque("MAIL").toLowerCase()}@example.com` }

const FILES: Record<string, string> = {
  "models/marts/m.sql": "select 2 as id from {{ ref('stg') }}",
  "macros/conn.sql": `{% macro conn(api_key='${SECRET.macro}') %}{{ api_key }}{% endmacro %}`,
  "packages.yml": `packages:\n  - git: "https://${SECRET.git}@github.com/acme/priv.git"\n    revision: v1.2.0\n`,
  "dbt_project.yml": `name: shop\nvars:\n  api_token: "${SECRET.var}"\n`,
  "profiles.yml": `shop:\n  outputs:\n    dev:\n      password: "${SECRET.prof}"\n`,
  ".env": `SNOWFLAKE_PASSWORD=${SECRET.env}\n`,
  "models/marts/_marts.yml": "models:\n  - name: m\n",
}
const SEED_ROWS = Array.from({ length: 300 }, (_, i) => `+${i},row_${i}_padding_text,someone${i}@example.org`).join("\n")
const SEED_DIFF = `@@ -1,1 +1,302 @@\n id,name,email\n${SEED_ROWS}\n+999,${PII.name},${PII.email}\n`

const asAdded = (text: string) => text.split("\n").map((l) => "+" + l).join("\n") + "\n"
const mod = (p: string, diff?: string): ChangedFile => ({ path: p, status: "modified", diff: diff ?? asAdded(FILES[p]) })

async function cardManifest(dir: string): Promise<string> {
  const manifestPath = path.join(dir, "manifest.json")
  writeFileSync(
    manifestPath,
    JSON.stringify({
      metadata: { project_name: "shop" },
      nodes: {
        "model.shop.m": {
          resource_type: "model",
          name: "m",
          package_name: "shop",
          original_file_path: "models/marts/m.sql",
          patch_path: "shop://models/marts/_marts.yml",
          config: { materialized: "incremental", unique_key: "id", partition_by: { field: "day", range: { token: SECRET.config } } },
          columns: { id: { name: "id" } },
          depends_on: { nodes: ["model.shop.stg"], macros: ["macro.shop.conn"] },
        },
        "model.shop.stg": { resource_type: "model", name: "stg", package_name: "shop", original_file_path: "models/stg.sql", depends_on: { nodes: [] } },
        "seed.shop.people": { resource_type: "seed", name: "people", package_name: "shop", original_file_path: "seeds/people.csv", columns: {} },
      },
      macros: { "macro.shop.conn": { name: "conn", package_name: "shop", original_file_path: "macros/conn.sql" } },
    }),
  )
  return manifestPath
}

/** The messages the lane would send (exactly what `runAiReview` sends) and the envelope, in dry run. */
async function captureSent(env: Record<string, string>, extraModels: number, manifestPath: string) {
  const real = createDispatcherRunner({ manifestPath })
  const runner = stubRunner({ modelCard: real.modelCard, macroCard: real.macroCard, patchedModels: real.patchedModels })
  let messages: string[] = []
  const envelope = await withEnv({ ALTIMATE_REVIEW_AI_DRYRUN: "1", ...env }, () =>
    runReview({
      changedFiles: [
        ...["models/marts/m.sql", "macros/conn.sql", "packages.yml", "dbt_project.yml", "profiles.yml", ".env", "models/marts/_marts.yml"].map((p) => mod(p)),
        { path: "seeds/people.csv", status: "modified", diff: SEED_DIFF },
        ...Array.from({ length: extraModels }, (_, i) => mod(`models/marts/x${i}.sql`, "@@ -1 +1,3 @@\n+select 1\n+, 2\n+, 3\n")),
      ],
      config: { ...DEFAULT_REVIEW_CONFIG },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner,
      forceTier: "full",
      aiContextCard: env.ALTIMATE_REVIEW_AI_CONTEXT_CARD === "1",
      getContent: async (p, side) => (side === "old" ? "select 1" : (FILES[p] ?? "select 1")),
      generatedAt: "2026-12-04T00:00:00Z",
      isSymlink: async () => false,
      aiReview: async (input) => {
        messages = planAiInput(input, process.env).messages
        return runAiReview(input)
      },
    }),
  )
  return { prompt: messages.join("\n=====\n"), envelope }
}

describe("what reaches the AI provider", () => {
  const MODES: Array<[string, Record<string, string>]> = [
    ["default", {}],
    ["coverage + cards", { ALTIMATE_REVIEW_AI_COVERAGE: "1", ALTIMATE_REVIEW_AI_CONTEXT_CARD: "1" }],
  ]
  for (const extra of [0, 22])
    for (const [mode, env] of MODES)
      test(`${mode}, ${8 + extra} changed files: supporting files masked, credential files and seed rows withheld`, async () => {
        await using tmp = await tmpdir()
        const { prompt, envelope } = await captureSent(env, extra, await cardManifest(tmp.path))
        expect(prompt.length).toBeGreaterThan(0)
        for (const [name, value] of Object.entries(SECRET)) expect([name, prompt.includes(value)]).toEqual([name, false])
        expect(prompt).not.toContain(PII.email)
        expect(prompt).not.toContain(PII.name)
        const seed = /### seeds\/people\.csv[\s\S]*?```diff\n([\s\S]*?)\n```/.exec(prompt)?.[1]
        if (seed !== undefined) {
          // The header only; every data row is counted, none is sent.
          const dataRows = seed.split("\n").filter((l) => /^[+-]/.test(l))
          expect(dataRows).toEqual([])
          expect(seed).toContain(" id,name,email")
          expect(seed).toContain("seed data rows omitted: 301 changed and 0 unchanged row(s) not sent; 301 row(s) added and 0 removed")
          expect(seed.length).toBeLessThanOrEqual(6_000)
          const rec = envelope.ai?.input?.find((r) => r.path === "seeds/people.csv")
          if (rec) expect(rec).toMatchObject({ truncated: true, rowsOmitted: 301 })
        }
        if (mode !== "default") {
          // Coverage sends the supporting files the default cap leaves out, masked.
          for (const p of ["packages.yml", "dbt_project.yml", "macros/conn.sql", "seeds/people.csv"]) expect(prompt).toContain(`### ${p} `)
          expect(prompt).toContain("[REDACTED]")
          // (b) a config object gives only its known fields; (c) a seed card is named after the seed.
          expect(prompt).toContain("partition_by: day")
          expect(prompt).toContain("seed `people`")
          expect(prompt).not.toContain("people.csv`")
        }
        expect(prompt).not.toContain("### profiles.yml")
        expect(prompt).not.toContain("### .env")
      })

  test("seed excerpt: the header and counts only; no data row, added or removed, is sent", () => {
    const small = seedDiffExcerpt("@@ -1,2 +1,2 @@\n code,name\n-US,USA\n+US,United States\n")
    expect(small.text).toBe(
      "@@ -1,2 +1,2 @@\n code,name\n… (seed data rows omitted: 2 changed and 0 unchanged row(s) not sent; 1 row(s) added and 1 removed in this diff)",
    )
    expect(small).toMatchObject({ rowsOmitted: 2 })
    // A header-only change goes as it is.
    expect(seedDiffExcerpt("@@ -1 +1 @@\n-a,b\n+a,b,c\n").text).toBe("@@ -1 +1 @@\n-a,b\n+a,b,c\n")
    const big = seedDiffExcerpt("@@ -10,5 +10,5 @@\n a,1\n-b,2\n+b,3\n c,4\n+d,5\n+e,6\n")
    expect(big.text).toBe(
      "… (seed data rows omitted: 4 changed and 2 unchanged row(s) not sent; 3 row(s) added and 1 removed in this diff)",
    )
    expect(big).toMatchObject({ rowsOmitted: 6, hunksSent: 0, hunksTotal: 1 })
    // Seed content is never sent, even when an input carries it.
    const f: AiReviewFile = { path: "seeds/s.csv", status: "added", model: "s", kind: "seed", diff: "+a\n", sql: `a\n${PII.email}\n` }
    expect(planAiInput({ grounding: [], files: [f] }, {}).messages[0]).not.toContain(PII.email)
  })

  test("sizes and cuts are measured on the masked text the provider gets", () => {
    const f: AiReviewFile = { path: "macros/k.sql", status: "modified", model: "k", kind: "macro", diff: "+x\n", sql: `{% set api_key = '${"a1".repeat(3_200)}' %}` }
    const plan = planAiInput({ grounding: [], files: [f] }, {})
    expect(plan.messages[0]).toContain("api_key = '[REDACTED]'")
    expect(plan.input[0].truncated).toBe(false)
  })

  test("a config object never reaches the card as JSON: only field, data_type, granularity and numeric range bounds", async () => {
    await using tmp = await tmpdir()
    const manifestPath = path.join(tmp.path, "manifest.json")
    const node = (config: Record<string, unknown>) => ({ resource_type: "model", name: "m", package_name: "shop", original_file_path: "models/m.sql", config })
    writeFileSync(
      manifestPath,
      JSON.stringify({
        metadata: { project_name: "shop" },
        nodes: {
          "model.shop.m": node({
            partition_by: { field: "id", data_type: "int64", range: { start: 0, end: 100, interval: 10, token: SECRET.config } },
            cluster_by: { token: SECRET.config },
            unique_key: [`password=${SECRET.config}`, "id"],
          }),
        },
      }),
    )
    const card = await createDispatcherRunner({ manifestPath }).modelCard!("m")
    expect(card?.partitionBy).toBe("id (int64, range 0–100 step 10)")
    expect(card?.clusterBy).toBeUndefined()
    expect(card?.uniqueKey).not.toContain(SECRET.config)
    expect(JSON.stringify(card)).not.toContain(SECRET.config)
  })
})

describe("coverage selection, cards and notes", () => {
  test("whitespace-only changes do not count: a 2-line join-key change outranks 40 reformatted models", () => {
    const reformat = Array.from({ length: 40 }, (_, i) => `-select a_${i},b from t\n+select   a_${i},   b\n+  from t`).join("\n")
    expect(changedLineCount(`@@ -1,40 +1,80 @@\n${reformat}\n`)).toBe(0)
    expect(changedLineCount("@@ -1 +1 @@\n-left join payments on order_id\n+join payments on customer_id\n")).toBe(2)
    // Blank lines added or removed are whitespace too.
    expect(changedLineCount("@@ -1 +1,3 @@\n+\n+   \n-\n")).toBe(0)
    const files: AiReviewFile[] = [
      ...Array.from({ length: 40 }, (_, i): AiReviewFile => ({ path: `models/r${i}.sql`, status: "modified", model: `r${i}`, kind: "model_sql", diff: `@@ -1,40 +1,80 @@\n${reformat}\n` })),
      { path: "models/fct_revenue.sql", status: "modified", model: "fct_revenue", kind: "model_sql", diff: "@@ -3 +3 @@\n-left join payments on order_id\n+join payments on customer_id\n" },
    ]
    const { sent, unsent } = selectAiFilesByQuota(files)
    expect(sent[0].path).toBe("models/fct_revenue.sql")
    expect(unsent.map((f) => f.path)).not.toContain("models/fct_revenue.sql")
    // Deterministic: the same input gives the same order.
    expect(selectAiFilesByQuota([...files]).sent.map((f) => f.path)).toEqual(sent.map((f) => f.path))
  })

  test("cards are built only for the files the lane sends", async () => {
    const asked: string[] = []
    const runner = stubRunner({
      async modelCard(name) {
        asked.push(name)
        return { resourceType: "model", contractEnforced: false, parents: [], children: [], exposures: [], columns: [], siblings: [] }
      },
    })
    const changed = Array.from({ length: 25 }, (_, i) => mod(`models/m${i}.sql`, "@@ -1 +1 @@\n-select 1\n+select 2\n"))
    const run = () =>
      runReview({
        changedFiles: changed,
        config: { ...DEFAULT_REVIEW_CONFIG },
        rubric: DEFAULT_RUBRIC,
        mode: "comment",
        runner,
        forceTier: "full",
        aiContextCard: true,
        getContent: async () => "select 2",
        generatedAt: "2026-12-04T00:00:00Z",
        isSymlink: async () => false,
        aiReview: async (input) => {
          const plan = planAiInput(input, process.env)
          expect(input.files.filter((f) => f.card).map((f) => f.path).sort()).toEqual(plan.files.map((f) => f.path).sort())
          return { findings: [], status: { state: "ok" } }
        },
      })
    await run()
    expect(asked).toHaveLength(20)
    asked.length = 0
    await withEnv({ ALTIMATE_REVIEW_AI_COVERAGE: "1", ALTIMATE_REVIEW_AI_QUOTA_MODEL: "5", ALTIMATE_REVIEW_AI_QUOTA_MACRO: "0", ALTIMATE_REVIEW_AI_QUOTA_TEST: "0", ALTIMATE_REVIEW_AI_QUOTA_YML: "0" }, run)
    expect(asked).toHaveLength(5)
  })

  test("a card dropped for the per-call budget is recorded and counted in the comment", () => {
    const text = "columns: order_id int [unique, not_null], ".repeat(20).slice(0, 500)
    const files = Array.from({ length: 15 }, (_, i): AiReviewFile => ({ path: `m${i}.sql`, status: "modified", model: `m${i}`, sql: "select 1", card: text }))
    const plan = planAiInput({ grounding: [], files }, {})
    const env = { findings: [], scope: {}, ai: { state: "ok", input: plan.input } } as unknown as VerdictEnvelope
    expect(coverageNotes(env).join("\n")).toContain("3 dbt context card(s) were left out of the advisory AI review for the per-call card budget.")
  })

  test("the quota note claims deterministic checks only for files they reached", () => {
    const env = (notReviewed: Array<{ path: string; reason: string }>) =>
      ({ findings: [], scope: { notReviewed }, ai: { state: "ok", unsent: ["models/a.sql", "seeds/s.csv"] } }) as unknown as VerdictEnvelope
    const seedUnchecked = [{ path: "seeds/s.csv", reason: "no checks run for seed files at the full tier" }]
    const mixed = coverageNotes(env(seedUnchecked)).join("\n")
    expect(mixed).toContain("2 file(s) were not sent to the advisory AI review (file quota): `models/a.sql`, `seeds/s.csv`; the deterministic checks ran on 1 of them: `models/a.sql`.")
    const none = coverageNotes(env([...seedUnchecked, { path: "models/a.sql", reason: "no checks run" }])).join("\n")
    expect(none).toContain("(file quota): `models/a.sql`, `seeds/s.csv`.")
    expect(none).not.toContain("deterministic checks")
    expect(coverageNotes(env([])).join("\n")).toContain("the deterministic checks still ran on them")
  })

  test("with every quota 0 the reason says the files are over the quotas", async () => {
    const files: AiReviewFile[] = [{ path: "models/m.sql", status: "modified", model: "m", kind: "model_sql", diff: "+select 1\n" }]
    const zero = { ALTIMATE_REVIEW_AI_COVERAGE: "1", ALTIMATE_REVIEW_AI_QUOTA_MODEL: "0", ALTIMATE_REVIEW_AI_QUOTA_MACRO: "0", ALTIMATE_REVIEW_AI_QUOTA_TEST: "0", ALTIMATE_REVIEW_AI_QUOTA_YML: "0" }
    const res = await withEnv(zero, () => runAiReview({ grounding: [], files }))
    expect(res.status).toMatchObject({ state: "skipped", reason: "every changed dbt file is over the AI file quotas", unsent: ["models/m.sql"] })
    const none = await withEnv(zero, () => runAiReview({ grounding: [], files: [] }))
    expect(none.status.reason).toBe("no changed dbt files to review")
  })
})

describe("AI coverage in the ledger follows the calls that answered", () => {
  const changed: ChangedFile[] = [
    mod("models/marts/m.sql", "@@ -1 +1 @@\n-select 1\n+select 2 as id\n"),
    { path: "seeds/codes.csv", status: "modified", diff: "@@ -1,2 +1,2 @@\n code,name\n-US,USA\n+US,United States\n" },
  ]
  const run = (aiReview: Parameters<typeof runReview>[0]["aiReview"]) =>
    runReview({
      changedFiles: changed,
      config: { ...DEFAULT_REVIEW_CONFIG },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: stubRunner(),
      forceTier: "full",
      getContent: async () => "select 2 as id",
      generatedAt: "2026-12-04T00:00:00Z",
      isSymlink: async () => false,
      aiReview,
    })
  const seedListed = (env: VerdictEnvelope) => env.scope?.notReviewed?.some((e) => e.path === "seeds/codes.csv") ?? false

  test("answered: the seed is covered; dry run, error and a failed call for it: still listed", async () => {
    expect(seedListed(await run(async () => ({ findings: [], status: { state: "ok" } })))).toBe(false)
    const dry: Array<Record<string, string>> = [{ ALTIMATE_REVIEW_AI_DRYRUN: "1" }, { ALTIMATE_REVIEW_AI_DRYRUN: "1", ALTIMATE_REVIEW_AI_COVERAGE: "1" }]
    for (const env of dry)
      expect(seedListed(await withEnv(env, () => run(runAiReview)))).toBe(true)
    expect(seedListed(await run(async () => ({ findings: [], status: { state: "error", reason: "x" } })))).toBe(true)
    const partial = await run(async () => ({
      findings: [],
      status: { state: "ok", reason: "1 of 2 calls failed: the model request failed" },
      reviewedPaths: ["models/marts/m.sql"],
    }))
    expect(seedListed(partial)).toBe(true)
  })
})

describe("planted marker: card and input failures reach only the job log", () => {
  // One identifier, so a JSON parse error quotes it whole.
  const MARK = "PLANTEDMARKER" + "c4rd71"

  async function runWith(runner: ReviewRunner, wrap?: (input: AiReviewInput) => AiReviewInput) {
    return withEnv({ ALTIMATE_REVIEW_AI_DRYRUN: "1", ALTIMATE_REVIEW_AI_COVERAGE: "1" }, () =>
      runReview({
        changedFiles: [mod("models/marts/m.sql", "@@ -1 +1 @@\n-select 1\n+select 2 as id\n"), mod("macros/conn.sql")],
        config: { ...DEFAULT_REVIEW_CONFIG },
        rubric: DEFAULT_RUBRIC,
        mode: "comment",
        runner,
        forceTier: "full",
        aiContextCard: true,
        getContent: async (p) => FILES[p] ?? "select 2 as id",
        generatedAt: "2026-12-04T00:00:00Z",
        isSymlink: async () => false,
        aiReview: (input) => runAiReview(wrap ? wrap(input) : input),
      }),
    )
  }

  function publicOutputs(env: VerdictEnvelope, track: ReturnType<typeof spyOn>) {
    emitReviewRun({ invocation: "cli", durationMs: 1, sessionID: "", envelope: env })
    return [
      renderSummary(env),
      renderSummary(env, { terminal: true, maxChars: Infinity, inline: false, allowSilent: false }),
      ...inlineComments(env).comments.map((c) => c.body),
      JSON.stringify(env),
      JSON.stringify(track.mock.calls),
    ]
  }

  const throwing = () => {
    throw new Error(`card builder said ${MARK}`)
  }
  const poisoned = (input: AiReviewInput): AiReviewInput => ({
    ...input,
    files: [
      ...input.files,
      {
        path: "models/poison.sql",
        status: "modified",
        model: "poison",
        get diff(): string {
          throw new Error(`input builder said ${MARK}`)
        },
      } as AiReviewFile,
    ],
  })

  const cases: Array<[string, () => Promise<{ runner: ReviewRunner; wrap?: typeof poisoned; cleanup?: () => Promise<void> }>]> = [
    ["the card builder throws", async () => ({ runner: stubRunner({ modelCard: throwing as never, macroCard: throwing as never }) })],
    [
      "the manifest read fails inside a card",
      async () => {
        const tmp = await tmpdir()
        const manifestPath = path.join(tmp.path, "manifest.json")
        writeFileSync(manifestPath, `{"nodes": ${MARK}`)
        const real = createDispatcherRunner({ manifestPath })
        return {
          runner: stubRunner({ modelCard: real.modelCard, macroCard: real.macroCard, failures: real.failures }),
          cleanup: () => tmp[Symbol.asyncDispose](),
        }
      },
    ],
    ["the input builder throws", async () => ({ runner: stubRunner(), wrap: poisoned })],
  ]

  for (const [name, setup] of cases)
    test(name, async () => {
      const baseline = await runWith(stubRunner())
      const stderr = spyOn(process.stderr, "write").mockImplementation(() => true)
      const track = spyOn(Telemetry, "track").mockImplementation(() => {})
      const { runner, wrap, cleanup } = await setup()
      try {
        const env = await runWith(runner, wrap)
        for (const text of publicOutputs(env, track)) expect(text).not.toContain(MARK)
        const log = stderr.mock.calls.map((c) => String(c[0])).join("")
        expect(log).toContain(MARK)
        expect(env.engineErrors).toEqual(baseline.engineErrors)
        expect(env.internalFailure).toBeFalsy()
        expect(env.verdict).toBe(baseline.verdict)
        if (wrap) expect(env.ai).toMatchObject({ state: "error", reason: "the AI review's input could not be built. See the job log for details." })
      } finally {
        await cleanup?.()
      }
    })

  test("attachContextCards never throws and leaves the file without a card", async () => {
    spyOn(process.stderr, "write").mockImplementation(() => true)
    const f: AiReviewFile = { path: "models/m.sql", status: "modified", model: "m", kind: "model_sql", diff: "+x\n" }
    await attachContextCards([f], { modelCard: throwing as never }, { ok: async () => true })
    expect(f.card).toBeUndefined()
  })
})

describe("gate invariance: the AI lane and its switches never change the gate", () => {
  test("AI off, stub answering, stub throwing, dry run, dry run + coverage, + cards: same envelope minus ai", async () => {
    await using tmp = await tmpdir()
    const manifestPath = await cardManifest(tmp.path)
    const real = createDispatcherRunner({ manifestPath })
    const runner = stubRunner({
      modelCard: real.modelCard,
      macroCard: real.macroCard,
      patchedModels: real.patchedModels,
      failures: real.failures,
      async check(sql: string) {
        // One real-looking engine finding, so the comparison covers findings and the verdict.
        return sql.includes("select 2")
          ? { issues: [{ rule: "L001", message: "SELECT * in a mart", severity: "warning" }], ran: true }
          : { issues: [], ran: true }
      },
    } as Partial<ReviewRunner>)
    const changed: ChangedFile[] = [
      mod("models/marts/m.sql", "@@ -1 +1 @@\n-select 1\n+select 2 as id from {{ ref('stg') }}\n"),
      mod("macros/conn.sql"),
      mod("models/marts/_marts.yml"),
      mod("packages.yml"),
      { path: "seeds/people.csv", status: "modified", diff: SEED_DIFF },
      mod("tests/assert_positive.sql", "+select * from {{ ref('m') }} where id < 0\n"),
    ]
    const run = (aiReview: Parameters<typeof runReview>[0]["aiReview"], aiContextCard = false) =>
      runReview({
        changedFiles: changed,
        config: { ...DEFAULT_REVIEW_CONFIG },
        rubric: DEFAULT_RUBRIC,
        mode: "comment",
        runner,
        forceTier: "full",
        aiContextCard,
        getContent: async (p, side) => (side === "old" ? "select 1" : (FILES[p] ?? "select 2 as id")),
        generatedAt: "2026-12-04T00:00:00Z",
        isSymlink: async () => false,
        aiReview,
      })
    const gate = (env: VerdictEnvelope) => {
      const { ai: _ai, signature: _sig, ...rest } = env as VerdictEnvelope & { signature?: unknown }
      return JSON.stringify({ ...rest, scope: { ...rest.scope, notReviewed: undefined } })
    }
    spyOn(process.stderr, "write").mockImplementation(() => true)
    const off = gate(await run(undefined))
    const variants: Array<[string, () => Promise<VerdictEnvelope>]> = [
      ["stub answering", () => run(async () => ({ findings: [], status: { state: "ok" } }))],
      [
        "stub throwing",
        () =>
          run(async () => {
            throw new Error("provider down")
          }),
      ],
      ["dry run", () => withEnv({ ALTIMATE_REVIEW_AI_DRYRUN: "1" }, () => run(runAiReview))],
      ["dry run + coverage", () => withEnv({ ALTIMATE_REVIEW_AI_DRYRUN: "1", ALTIMATE_REVIEW_AI_COVERAGE: "1" }, () => run(runAiReview))],
      [
        "dry run + coverage + cards",
        () => withEnv({ ALTIMATE_REVIEW_AI_DRYRUN: "1", ALTIMATE_REVIEW_AI_COVERAGE: "1", ALTIMATE_REVIEW_AI_CONTEXT_CARD: "1" }, () => run(runAiReview, true)),
      ],
    ]
    for (const [name, make] of variants) expect([name, gate(await make())]).toEqual([name, off])
  })
})
