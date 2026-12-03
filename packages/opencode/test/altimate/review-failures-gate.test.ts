import { describe, test, expect, spyOn } from "bun:test"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { execFileSync } from "node:child_process"
import os from "node:os"
import path from "node:path"
import { runReview, type ReviewRunner } from "../../src/altimate/review/orchestrate"
import { DEFAULT_REVIEW_CONFIG } from "../../src/altimate/review/config"
import { DEFAULT_RUBRIC } from "../../src/altimate/review/rubric"
import { makeFinding } from "../../src/altimate/review/finding"
import { buildEnvelope, signEnvelope, verifyEnvelope } from "../../src/altimate/review/verdict"
import { renderSummary, findingMarker } from "../../src/altimate/review/format"
import { postGitHubReview } from "../../src/altimate/review/post-github"
import { EXIT_INTERNAL_FAILURE, reviewExitCode } from "../../src/cli/cmd/review"
import { createDispatcherRunner } from "../../src/altimate/review/runner"
import { resolveHeadRef } from "../../src/altimate/review/git"
import { emitReviewRun } from "../../src/altimate/review/telemetry"
import { Dispatcher } from "../../src/altimate/native"
import { Telemetry } from "../../src/altimate/telemetry"
import { NO_DEFAULT_MODEL, runAiReview } from "../../src/altimate/review/ai-review"
import { Provider } from "../../src/provider/provider"
import { LLM } from "../../src/session/llm"

/**
 * A review must never look clean because something broke: engine failures and
 * PII abstentions are reported, and one file's crash degrades only that file.
 */

function runner(over: Partial<ReviewRunner> = {}): ReviewRunner {
  return {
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
    ...over,
  } as ReviewRunner
}

const two = [
  { path: "models/a.sql", status: "added" as const, diff: "+select 1 as id\n" },
  { path: "models/b.sql", status: "added" as const, diff: "+select 2 as id\n" },
]

describe("engine failures are never clean", () => {
  test("no findings plus an engine failure is COMMENT, not APPROVE, and the failure is shown", async () => {
    const env = await runReview({
      changedFiles: two,
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["sql_quality"] },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: runner({ failures: () => [{ method: "check", reason: "native core not loaded", count: 2 }] }),
      getContent: async (f) => (f.endsWith("a.sql") ? "select 1 as id" : "select 2 as id"),
    })
    expect(env.findings).toHaveLength(0)
    expect(env.idealVerdict).toBe("COMMENT")
    expect(env.engineErrors).toEqual([{ method: "check", reason: "native core not loaded", count: 2 }])
    expect(renderSummary(env)).toContain("1 engine check(s) failed; this verdict is not a clean approval.")
    expect(renderSummary(env)).toContain("Engine checks that failed and did not run: `check` ×2. See the job log for details.")
  })

  test("engine errors are signed", () => {
    const env = signEnvelope(
      buildEnvelope({ findings: [], tier: "lite", mode: "comment", engineErrors: [{ method: "equivalence", reason: "x", count: 1 }] }),
    )
    expect(env.verdict).toBe("COMMENT")
    expect(verifyEnvelope(env)).toBe(true)
    expect(verifyEnvelope({ ...env, engineErrors: undefined })).toBe(false)
  })

  test("without failures an empty review still approves", () => {
    expect(buildEnvelope({ findings: [], tier: "lite", mode: "comment" }).verdict).toBe("APPROVE")
  })
})

describe("one file's failure degrades only that file", () => {
  test("unreadable content for one model: the other is still reviewed", async () => {
    let checked: string[] = []
    const env = await runReview({
      changedFiles: two,
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["sql_quality"] },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: runner({
        async check(sql: string) {
          checked.push(sql)
          return { issues: [], ran: true }
        },
      }),
      getContent: async (f) => {
        if (f.endsWith("a.sql")) throw Object.assign(new Error("EACCES: permission denied, open '/repo/models/a.sql'"), { code: "EACCES" })
        return "select 2 as id"
      },
    })
    expect(checked).toContain("select 2 as id")
    expect(env.scope?.unverified).toEqual([
      // The category and a known error code; the message is in the job log.
      {
        path: "models/a.sql",
        reason: "The review hit an internal error (EACCES). See the job log for details.",
        kind: "failed",
        category: "internal_error",
      },
    ])
    // A file that was never reviewed is not a clean pass.
    expect(env.verdict).not.toBe("APPROVE")
    expect(env.idealVerdict).toBe("COMMENT")
  })

  test("a lane that throws on one file keeps the other file's findings", async () => {
    const env = await runReview({
      changedFiles: two,
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["sql_quality"] },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: runner({
        async check(sql: string) {
          if (sql.includes("1")) throw new Error("engine panic")
          return { issues: [{ rule: "select-star", message: "avoid", severity: "warning" }], ran: true }
        },
      }),
      getContent: async (f) => (f.endsWith("a.sql") ? "select 1 as id" : "select 2 as id"),
    })
    expect(env.findings.some((f) => f.file === "models/b.sql")).toBe(true)
    expect(env.scope?.unverified?.map((u) => u.path)).toEqual(["models/a.sql"])
  })
})

describe("no error text reaches the comment, the envelope or telemetry; the job log has it", () => {
  // A unique string per run: if it shows up in public output, error text leaked.
  const marker = () => ["leak", "marker", Math.random().toString(36).slice(2, 10)].join("-")

  /** Runs `fn` with stderr and telemetry captured. */
  async function captured(fn: () => Promise<any>) {
    const log: string[] = []
    const events: unknown[] = []
    const stderr = spyOn(process.stderr, "write").mockImplementation(((chunk: any) => {
      log.push(String(chunk))
      return true
    }) as any)
    const track = spyOn(Telemetry, "track").mockImplementation(((e: unknown) => {
      events.push(e)
    }) as any)
    try {
      const env = await fn()
      if (env?.verdict) emitReviewRun({ invocation: "cli", durationMs: 1, sessionID: "", envelope: env })
      return { env, log: log.join(""), events: JSON.stringify(events) }
    } finally {
      stderr.mockRestore()
      track.mockRestore()
    }
  }

  const review = (over: Partial<ReviewRunner>, extra: Record<string, unknown> = {}) =>
    runReview({
      changedFiles: two,
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["sql_quality", "semantic_change", "ai_review"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: runner(over),
      getContent: async (f) => (f.endsWith("a.sql") ? "select 1 as id" : "select 2 as id"),
      ...extra,
    })

  const kinds: Record<string, (m: string) => Promise<any>> = {
    "engine error (a check)": async (m) => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "leak-"))
      writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ metadata: { adapter_type: "duckdb" }, nodes: {}, sources: {} }))
      const spy = spyOn(Dispatcher, "call").mockImplementation((async () => ({ success: false, error: `engine said ${m}` })) as any)
      try {
        return await review({}, { runner: createDispatcherRunner({ manifestPath: path.join(dir, "manifest.json") }) })
      } finally {
        spy.mockRestore()
        rmSync(dir, { recursive: true, force: true })
      }
    },
    "engine error (data diff)": async (m) => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "leak-"))
      writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ metadata: { adapter_type: "duckdb" }, nodes: {}, sources: {} }))
      const spy = spyOn(Dispatcher, "call").mockImplementation((async () => ({ success: false, error: `row value ${m}` })) as any)
      try {
        const r = createDispatcherRunner({ manifestPath: path.join(dir, "manifest.json") })
        await r.dataDiff!("select 1 as id", "select 2 as id", ["id"])
        return buildEnvelope({ findings: [], tier: "full", mode: "gate", engineErrors: r.failures!() })
      } finally {
        spy.mockRestore()
        rmSync(dir, { recursive: true, force: true })
      }
    },
    "a lane that throws": (m) =>
      review({
        async check() {
          throw new Error(`lane exploded ${m}`)
        },
      }),
    "a pre-compute that throws": (m) =>
      review({
        async impact() {
          throw new TypeError(`impact exploded ${m}`)
        },
      }),
    "a PR-level lane that throws": (m) =>
      review({
        async sourceFilters() {
          throw new Error(`sibling exploded ${m}`)
        },
      }),
    "a content read that throws": (m) =>
      review({}, {
        getContent: async () => {
          throw new Error(`read exploded ${m}`)
        },
      }),
    "the AI lane": (m) =>
      review({}, {
        aiReview: async () => {
          throw new Error(`provider said ${m}`)
        },
      }),
  }
  for (const [kind, run] of Object.entries(kinds))
    test(kind, async () => {
      const m = marker()
      const { env, log, events } = await captured(() => run(m))
      expect(JSON.stringify(env)).not.toContain(m)
      expect(renderSummary(env)).not.toContain(m)
      expect(renderSummary(env, { maxChars: Infinity })).not.toContain(m)
      expect(events).not.toContain(m)
      expect(events.length).toBeGreaterThan(2)
      expect(log).toContain(m)
      expect(log).toMatch(/altimate review: (engine_error|internal_error|ai_error)\b/)
    })

  // The production AI lane, with the provider and model stubbed to fail at each stage.
  describe("the real AI lane", () => {
    const files = [{ path: "models/a.sql", model: "a", status: "modified" as const, diff: "+select 2 as id", sql: "select 2 as id" }]
    async function runLane(m: string, stage: "model" | "request" | "answer") {
      const spies: Array<{ mockRestore(): void }> = []
      spies.push(
        spyOn(Dispatcher, "call").mockImplementation((async (method: string) =>
          method === "altimate_core.review_ai_prompt"
            ? { success: true, data: { prompt: "placeholder prompt" } }
            : { success: false, error: `parser said ${m}` }) as any),
        spyOn(Provider, "parseModel").mockImplementation((() => ({ providerID: "p", modelID: "m" })) as any),
        spyOn(Provider, "getModel").mockImplementation((async () => {
          if (stage === "model") throw new Error(`provider said ${m}`)
          return { providerID: "p", id: "m" }
        }) as any),
        spyOn(LLM, "stream").mockImplementation((async () => {
          if (stage === "request") throw new Error(`request said ${m}`)
          return { fullStream: (async function* () {})(), text: Promise.resolve("model answer") }
        }) as any),
      )
      try {
        const res = await runAiReview({ files: files as any, grounding: [], model: "p/m" })
        return buildEnvelope({ findings: [], tier: "full", mode: "gate", ai: res.status })
      } finally {
        for (const spy of spies) spy.mockRestore()
      }
    }
    for (const stage of ["model", "request", "answer"] as const)
      test(`fails at ${stage}`, async () => {
        const m = marker()
        const { env, log, events } = await captured(() => runLane(m, stage))
        expect(env.ai.state).toBe("error")
        expect(JSON.stringify(env) + renderSummary(env) + events).not.toContain(m)
        expect(log).toContain(`altimate review: ai_error check=${stage}:`)
        expect(log).toContain(m)
      })

    test("no configured model is a skip with fixed advice, not a logged error", async () => {
      const getModel = spyOn(Provider, "defaultModel").mockImplementation((async () => {
        throw new Error("no providers found")
      }) as any)
      const prompt = spyOn(Dispatcher, "call").mockImplementation((async () => ({ success: true, data: { prompt: "p" } })) as any)
      try {
        const { env, log } = await captured(async () => {
          const res = await runAiReview({ files: files as any, grounding: [] })
          return buildEnvelope({ findings: [], tier: "full", mode: "gate", ai: res.status })
        })
        expect(env.ai).toMatchObject({ state: "skipped", reason: NO_DEFAULT_MODEL })
        expect(renderSummary(env)).toContain("pass --no-ai")
        expect(log).not.toContain("ai_error")
      } finally {
        getModel.mockRestore()
        prompt.mockRestore()
      }
    })
  })

  test.skipIf(process.platform === "win32")("a git fetch that fails", async () => {
    const m = marker()
    const tmp = mkdtempSync(path.join(os.tmpdir(), "leak-git-"))
    const bin = mkdtempSync(path.join(os.tmpdir(), "leak-bin-"))
    const realGit = execFileSync("which", ["git"]).toString().trim()
    writeFileSync(path.join(bin, "git"), `#!/bin/sh\nif [ "$1" = fetch ]; then echo "fatal: ${m}" >&2; exit 128; fi\nexec "${realGit}" "$@"\n`)
    chmodSync(path.join(bin, "git"), 0o755)
    execFileSync("git", ["init", "-q"], { cwd: tmp })
    execFileSync("git", ["remote", "add", "origin", "https://example.invalid/repo.git"], { cwd: tmp })
    const savedPath = process.env.PATH
    process.env.PATH = `${bin}${path.delimiter}${savedPath}`
    try {
      const { env: err, log } = await captured(() => resolveHeadRef("origin/feature", tmp).catch((e: Error) => e))
      expect(String((err as Error).message)).not.toContain(m)
      expect(String((err as Error).message)).toContain("git fetch failed with exit code 128")
      expect(log).toContain(`altimate review: git_fetch_failed code=128: fatal: ${m}`)
    } finally {
      process.env.PATH = savedPath
      rmSync(tmp, { recursive: true, force: true })
      rmSync(bin, { recursive: true, force: true })
    }
  })
})

describe("an internal exception fails the job in every mode", () => {
  const run = (mode: "gate" | "comment", over: Partial<ReviewRunner>, extra: Record<string, unknown> = {}) =>
    runReview({
      changedFiles: two,
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["sql_quality", "semantic_change"] },
      rubric: DEFAULT_RUBRIC,
      mode,
      runner: runner(over),
      getContent: async (f) => (f.endsWith("a.sql") ? "select 1 as id" : "select 2 as id"),
      ...extra,
    })
  const throwing: Record<string, Partial<ReviewRunner>> = {
    // The per-file pre-compute.
    "pre-compute": {
      async impact() {
        throw new TypeError("Cannot read properties of undefined (reading 'unique_id')")
      },
    },
    // A lane.
    lane: {
      async check() {
        throw new TypeError("Cannot read properties of undefined (reading 'issues')")
      },
    },
    // A PR-level lane.
    "PR-level lane": {
      async sourceFilters() {
        throw new RangeError("Maximum call stack size exceeded")
      },
    },
  }
  for (const [where, over] of Object.entries(throwing))
    for (const mode of ["gate", "comment"] as const)
      test(`a ${where} throw in ${mode} mode: internalFailure, exit ${EXIT_INTERNAL_FAILURE}`, async () => {
        const env = await run(mode, over)
        expect(env.internalFailure).toBe(true)
        expect(env.verdict).toBe("COMMENT")
        expect(reviewExitCode(env)).toBe(EXIT_INTERNAL_FAILURE)
      })

  test("a side that could not be read keeps the run from approving but exits 0, as before", async () => {
    for (const mode of ["gate", "comment"] as const)
      for (const side of ["old", "new"] as const) {
        const env = await runReview({
          changedFiles: [{ path: "models/a.sql", status: "modified" as const, diff: "-select 1 as id\n+select 2 as id\n" }],
          config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["sql_quality"] },
          rubric: DEFAULT_RUBRIC,
          mode,
          runner: runner(),
          getContent: async (_f, s) => (s === side ? undefined : "select 1 as id"),
        })
        expect(env.scope?.unverified?.[0]).toMatchObject({ kind: "failed", category: "file_unreadable" })
        expect(env.verdict).toBe("COMMENT")
        expect(env.internalFailure).toBeUndefined()
        expect(reviewExitCode(env)).toBe(0)
      }
  })

  test("an engine reporting failure, or a missing head compile, exits as before (0 unless gate blocks)", async () => {
    for (const mode of ["gate", "comment"] as const) {
      const engine = await run(mode, { failures: () => [{ method: "check", reason: "native core not loaded", count: 2 }] })
      expect(engine.internalFailure).toBeUndefined()
      expect(reviewExitCode(engine)).toBe(0)
      const uncompiled = await runReview({
        changedFiles: [{ path: "models/m.sql", status: "added" as const, diff: "+select {{ ref('a') }}\n" }],
        getContent: async () => "select * from {{ ref('a') }}",
        runner: runner(),
        config: DEFAULT_REVIEW_CONFIG,
        rubric: DEFAULT_RUBRIC,
        mode,
      })
      expect(uncompiled.idealVerdict).toBe("COMMENT")
      expect(uncompiled.internalFailure).toBeUndefined()
      expect(reviewExitCode(uncompiled)).toBe(0)
    }
    // A blocking verdict still fails the gate, and only the gate.
    expect(reviewExitCode({ mode: "gate", verdict: "REQUEST_CHANGES" })).toBe(2)
    expect(reviewExitCode({ mode: "comment", verdict: "COMMENT" })).toBe(0)
    expect(reviewExitCode({ mode: "gate", verdict: "REQUEST_CHANGES", internalFailure: true })).toBe(EXIT_INTERNAL_FAILURE)
  })
})

describe("a PR-level lane that throws is an engine error", () => {
  test("sibling_consistency: reported, not APPROVE", async () => {
    const env = await runReview({
      changedFiles: two,
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["semantic_change"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: runner({
        async sourceFilters() {
          throw new Error("placeholder sibling failure")
        },
      }),
      getContent: async (f) => (f.endsWith("a.sql") ? "select 1 as id" : "select 2 as id"),
    })
    expect(env.engineErrors).toEqual([
      {
        method: "sibling_consistency",
        reason: "The review hit an internal error in sibling_consistency. See the job log for details.",
        count: 1,
        category: "internal_error",
      },
    ])
    expect(env.idealVerdict).toBe("COMMENT")
  })

  test("topology_equivalence: reported, not APPROVE", async () => {
    const files = [
      { path: "models/stg_orders_a.sql", status: "deleted" as const, diff: "-select 1 as id\n" },
      { path: "models/stg_orders_b.sql", status: "deleted" as const, diff: "-select 2 as id\n" },
      { path: "models/stg_orders.sql", status: "added" as const, diff: "+select 1 as id union all select 2 as id\n" },
    ]
    const env = await runReview({
      changedFiles: files,
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["semantic_change"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: runner({
        async equivalence() {
          throw new Error("placeholder topology failure")
        },
      }),
      getContent: async (f, side) => (side === "new" && f.endsWith("stg_orders.sql") ? "select 1 as id union all select 2 as id" : "select 1 as id"),
      getCompiled: async (f, side) => (side === "new" && f.endsWith("stg_orders.sql") ? "select 1 as id union all select 2 as id" : "select 1 as id"),
    })
    expect(env.engineErrors).toEqual([
      {
        method: "topology_equivalence",
        reason: "The review hit an internal error in topology_equivalence. See the job log for details.",
        count: 1,
        category: "internal_error",
      },
    ])
    expect(env.idealVerdict).not.toBe("APPROVE")
  })
})

describe("a file whose review failed is never approved", () => {
  test("a failed-file entry downgrades an otherwise clean verdict to COMMENT", () => {
    const env = buildEnvelope({
      findings: [],
      tier: "lite",
      mode: "comment",
      scope: { unverified: [{ path: "models/a.sql", reason: "review failed for this file: boom", kind: "failed" }] },
    })
    expect(env.idealVerdict).toBe("COMMENT")
  })

  test("a schema file whose content read throws degrades only that file", async () => {
    const env = await runReview({
      changedFiles: [{ path: "models/schema.yml", kind: "schema_yml", status: "modified" as const, diff: "-      - unique\n" }] as any,
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["sql_quality"] },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: runner(),
      getContent: async () => {
        throw new Error("git show failed")
      },
    })
    expect(env.scope?.unverified).toEqual([
      {
        path: "models/schema.yml",
        reason: "The review hit an internal error. See the job log for details.",
        kind: "failed",
        category: "internal_error",
      },
    ])
    expect(env.idealVerdict).toBe("COMMENT")
  })
})

describe("a model without compiled SQL", () => {
  const notCompiled = (side: "head" | "base" | undefined) =>
    buildEnvelope({
      findings: [],
      tier: "lite",
      mode: "comment",
      scope: { unverified: [{ path: "models/m.sql", reason: `no compiled SQL for the ${side ?? "head"}`, kind: "not_compiled", side }] },
    })
  test("no compiled head SQL (engine and PII checks skipped) is never approved", () => {
    expect(notCompiled("head").idealVerdict).toBe("COMMENT")
    // Envelopes written before `side` existed are treated as head-side.
    expect(notCompiled(undefined).idealVerdict).toBe("COMMENT")
  })
  test("no compiled base SQL only weakens the base comparison: the run can still approve", () => {
    expect(notCompiled("base").idealVerdict).toBe("APPROVE")
  })
  test("orchestration records which side lacked compiled SQL", async () => {
    const env = await runReview({
      changedFiles: [{ path: "models/m.sql", status: "added" as const, diff: "+select {{ ref('a') }}\n" }],
      getContent: async () => "select * from {{ ref('a') }}",
      runner: runner(),
      config: DEFAULT_REVIEW_CONFIG,
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
    })
    const u = env.scope?.unverified?.find((x) => x.path === "models/m.sql")
    expect(u).toMatchObject({ kind: "not_compiled", side: "head" })
    expect(env.idealVerdict).not.toBe("APPROVE")
  })
})

describe("an empty compiled file", () => {
  test("is named as empty, and the run is still not approvable", async () => {
    for (const blank of ["", "  \n"]) {
      const env = await runReview({
        changedFiles: [{ path: "models/m.sql", status: "added" as const, diff: "+select {{ ref('a') }}\n" }],
        getContent: async () => "select * from {{ ref('a') }}",
        getCompiled: async () => blank,
        runner: runner(),
        config: DEFAULT_REVIEW_CONFIG,
        rubric: DEFAULT_RUBRIC,
        mode: "gate",
      })
      expect(env.scope?.unverified).toContainEqual({
        path: "models/m.sql",
        reason: "the compiled SQL for the head is empty (re-run dbt compile)",
        kind: "not_compiled",
        side: "head",
      })
      expect(env.idealVerdict).not.toBe("APPROVE")
    }
  })
})

describe("PII abstention", () => {
  test("an unanalysable base reports its head PII columns as undecided, not newly exposed and not dropped", async () => {
    const env = await runReview({
      changedFiles: [{ path: "models/a.sql", status: "modified" as const, diff: "-select 1 as id\n+select email from users\n" }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["pii_exposure"] },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: runner({
        async detectPii(sql: string) {
          return sql.includes("email") ? { columns: ["email"] } : { columns: [], abstained: true }
        },
      }),
      getContent: async (_f, side) => (side === "new" ? "select email from users" : "select 1 as id"),
    })
    const pii = env.findings.filter((f) => f.category === "pii_exposure")
    expect(pii).toHaveLength(1)
    expect(pii[0]).toMatchObject({ severity: "warning", confidence: "unknown" })
    expect(pii[0].title).toContain("email")
    expect(pii[0].body).toContain("The base model could not be analysed, so whether this column is new could not be decided.")
    expect(pii[0].body).not.toContain("could not be compiled")
    expect(renderSummary(env)).toContain(
      "it does not hold back approval by itself. A PII column whose newness it leaves undecided is shown as a warning.",
    )
    // A warning is reviewed with comments: not APPROVE, and (confidence unknown) never a block.
    expect(env.idealVerdict).toBe("COMMENT")
    expect(env.verdict).toBe("COMMENT")
    expect(env.scope?.unverified).toContainEqual({
      path: "models/a.sql",
      reason: "the PII check could not analyse the base model",
      kind: "abstained",
    })
  })

  test("a PII check that could not analyse the model is reported, not treated as clean", async () => {
    const env = await runReview({
      changedFiles: [two[0]],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["sql_quality"] },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: runner({
        async detectPii() {
          return { columns: [], abstained: true }
        },
      }),
      getContent: async () => "select 1 as id",
    })
    expect(env.scope?.unverified).toEqual([
      { path: "models/a.sql", reason: "the PII check could not analyse this model", kind: "abstained" },
    ])
    expect(renderSummary(env)).toContain("the PII check could not analyse this model")
    // Without an undecided PII warning the note stops at approval.
    expect(renderSummary(env)).toContain("it does not hold back approval by itself.")
    expect(renderSummary(env)).not.toContain("shown as a warning")
    // Listed, but it does not hold back approval.
    expect(env.idealVerdict).toBe("APPROVE")
  })
})

describe("posting: dedup and no repeat reviews", () => {
  function fakeClient(state: {
    reviewComments?: Array<{ body: string; user?: { login: string } }>
    reviews?: Array<{ id: number; body: string; state: string; user?: { type: string; login?: string } }>
    /** Author of the upserted summary comment (the token's login). */
    summaryLogin?: string
    files?: Array<{ filename: string; patch?: string }>
  }) {
    const summaryData = { id: 1, user: state.summaryLogin ? { login: state.summaryLogin } : undefined }
    const calls: Record<string, any[]> = { createReview: [], createComment: [], updateComment: [] }
    const client = {
      async paginate(fn: any) {
        if (fn === client.rest.issues.listComments) return []
        if (fn === client.rest.pulls.listReviewComments) return state.reviewComments ?? []
        if (fn === client.rest.pulls.listReviews) return state.reviews ?? []
        if (fn === client.rest.pulls.listFiles) return state.files ?? []
        return []
      },
      rest: {
        issues: {
          listComments: () => {},
          async createComment(a: any) {
            calls.createComment.push(a)
            return { data: summaryData }
          },
          async updateComment(a: any) {
            calls.updateComment.push(a)
            return { data: summaryData }
          },
        },
        pulls: {
          listReviewComments: () => {},
          listReviews: () => {},
          listFiles: () => {},
          async get() {
            return { data: { head: { sha: "abc" } } }
          },
          async createReview(a: any) {
            calls.createReview.push(a)
            return { data: { id: 99 } }
          },
        },
      },
    }
    return { client: client as any, calls }
  }
  const target = { token: "t", owner: "o", repo: "r", prNumber: 7 }
  const engineFinding = (line?: number) =>
    makeFinding({
      severity: "warning",
      category: "sql_quality",
      title: "m: select-star",
      body: "avoid",
      file: "models/m.sql",
      model: "m",
      startLine: line,
      evidence: { tool: "altimate_core.check", result: {} },
      ruleKey: "q:select-star",
    })

  test("findings already on the PR are not re-posted, and with nothing new no review is added", async () => {
    const f = engineFinding(3)
    const env = buildEnvelope({ findings: [f], tier: "lite", mode: "comment" })
    const { client, calls } = fakeClient({
      // Only this bot's own comments count as already posted.
      reviewComments: [{ body: `⚠️ old\n\n${findingMarker(f.id)}`, user: { login: "altimate[bot]" } }],
      reviews: [
        {
          id: 5,
          body: "💬 Reviewed with comments — 1 warning (lite tier)",
          state: "COMMENTED",
          user: { type: "Bot", login: "altimate[bot]" },
        },
      ],
      summaryLogin: "altimate[bot]",
      files: [{ filename: "models/m.sql", patch: "@@ -1,3 +1,4 @@\n a\n b\n+c\n d" }],
    })
    const r = await postGitHubReview(env, target, client)
    expect(r.inlineSkippedAsPosted).toBe(1)
    expect(r.reviewSkipped).toBe(true)
    expect(calls.createReview).toHaveLength(0)
    expect(calls.createComment.length + calls.updateComment.length).toBe(1)
  })
})
