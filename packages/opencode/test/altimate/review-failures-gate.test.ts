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
import { EXIT_INTERNAL_FAILURE, ReviewCommand, reviewExitCode } from "../../src/cli/cmd/review"
import * as bootstrapModule from "../../src/cli/bootstrap"
import * as runModule from "../../src/altimate/review/run"
import * as postModule from "../../src/altimate/review/post-github"
import * as freeTierModule from "../../src/altimate/free/client"
import * as consentModule from "../../src/altimate/free/consent"
import { createDispatcherRunner } from "../../src/altimate/review/runner"
import { hasInternalFailure, logDetail, reportFailure } from "../../src/altimate/review/failure"
import { resolveHeadRef } from "../../src/altimate/review/git"
import { emitReviewRun } from "../../src/altimate/review/telemetry"
import { Dispatcher } from "../../src/altimate/native"
import { Telemetry } from "../../src/altimate/telemetry"
import { NO_DEFAULT_MODEL, runAiReview } from "../../src/altimate/review/ai-review"
import { Provider } from "../../src/provider/provider"
import { Config } from "../../src/config/config"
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
        isSymlink: async () => false,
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
      expect(JSON.parse(events)).toHaveLength(1)
      expect(log).toMatch(/altimate review: (engine_error|internal_error|ai_error)\b/)
      // A data-diff driver message can quote row values: not even the job log has it.
      if (kind === "engine error (data diff)") expect(log).not.toContain(m)
      else expect(log).toContain(m)
    })

  test("nothing after a credential reaches the job log, whatever the layout", async () => {
    const tail = ["secret", "tail", Math.random().toString(36).slice(2, 8)].join("-")
    const first = ["PLACE", "HOLDER", "a1"].join("")
    const messages = [
      // A bare value followed by a quoted or braced one with spaces, and the reverse orders.
      `PWD=${first};TOKEN="left right ${tail}"`,
      `TOKEN=${first};PWD={left right ${tail}}`,
      `https://db/?password=${first}&token="left right ${tail}"`,
      `TOKEN="left right ${first}";PWD=${tail}`,
      `PWD={left right ${first}};TOKEN=${tail}`,
      `https://db/?token="left right ${first}"&password=${tail}`,
      `connect failed: password='left right ${first}' then ${tail}`,
    ]
    for (const message of messages) {
      const { log } = await captured(async () => {
        reportFailure("engine_error", { check: "check" }, new Error(message))
      })
      expect(log).not.toContain(tail)
      expect(log).not.toContain(first)
      expect(log).toContain("(rest withheld after a masked value)")
      expect(logDetail(new Error(message))).not.toContain(tail)
    }
    // A message without a credential is logged whole.
    const plain = `relation "analytics.stg_orders" does not exist (${tail})`
    const { log } = await captured(async () => {
      reportFailure("engine_error", { check: "check" }, new Error(plain))
    })
    expect(log).toBe(`altimate review: engine_error check=check: ${plain}\n`)
  })

  test("a long CI path that is over-masked gets the neutral suffix, not a claim of a credential", async () => {
    const message =
      "ENOENT: no such file or directory, open '/home/runner/work/analytics/analytics/target/compiled/proj/models/staging/stg_orders.sql'"
    const { log } = await captured(async () => {
      reportFailure("file_unreadable", { path: "models/staging/stg_orders.sql" }, new Error(message))
    })
    expect(log).toContain("ENOENT: no such file or directory, open '/[REDACTED] (rest withheld after a masked value)")
    expect(log).not.toContain("credential")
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

    test("a configured default model that cannot be resolved is an error, not a skip", async () => {
      for (const failAt of ["default", "getModel"] as const) {
        const m = marker()
        const spies = [
          spyOn(Provider, "defaultModel").mockImplementation((async () => {
            if (failAt === "default") throw new Error(`config said ${m}`)
            return { providerID: "p", modelID: "m" }
          }) as any),
          spyOn(Provider, "getModel").mockImplementation((async () => {
            throw new Error(`provider said ${m}`)
          }) as any),
          spyOn(Dispatcher, "call").mockImplementation((async () => ({ success: true, data: { prompt: "p" } })) as any),
        ]
        try {
          const { env, log } = await captured(async () => {
            const res = await runAiReview({ files: files as any, grounding: [] })
            return buildEnvelope({ findings: [], tier: "full", mode: "gate", ai: res.status })
          })
          expect(env.ai).toMatchObject({ state: "error", reason: "no usable model. See the job log for details." })
          expect(JSON.stringify(env)).not.toContain(m)
          expect(log).toContain("altimate review: ai_error check=model:")
          expect(log).toContain(m)
        } finally {
          for (const spy of spies) spy.mockRestore()
        }
      }
    })

    test("a config that cannot be read is an AI error with fixed text, through the whole review", async () => {
      const m = marker()
      const spies = [
        spyOn(Config, "get").mockImplementation((async () => {
          throw new Error(`config said ${m}`)
        }) as any),
        spyOn(Dispatcher, "call").mockImplementation((async () => ({ success: true, data: { prompt: "p" } })) as any),
      ]
      try {
        const { env, log, events } = await captured(() => review({}, { aiReview: runAiReview, isSymlink: async () => false }))
        expect(env.ai).toMatchObject({ state: "error", reason: "no usable model. See the job log for details." })
        expect(JSON.stringify(env) + renderSummary(env) + events).not.toContain(m)
        expect(log).toContain("altimate review: ai_error check=model:")
        expect(log).toContain(m)
      } finally {
        for (const spy of spies) spy.mockRestore()
      }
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
        expect(renderSummary(env, { allowSilent: false })).toContain("pass --no-ai")
        // A deliberate skip is not a coverage gap: a clean run stays silent by default.
        expect(renderSummary(env)).toBe("")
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

  test("the CLI sets the exit code after the review is posted, not before", async () => {
    const env = buildEnvelope({
      findings: [],
      tier: "lite",
      mode: "comment",
      internalFailure: true,
      scope: { unverified: [{ path: "models/a.sql", reason: "r", kind: "failed", category: "internal_error" }] },
    })
    let exitCodeWhenPosting: unknown = "not posted"
    const spies = [
      spyOn(bootstrapModule, "bootstrap").mockImplementation((async (_dir: string, cb: () => Promise<unknown>) => cb()) as any),
      spyOn(freeTierModule, "autoRegisterWithin").mockImplementation((async () => ({ status: "skipped" })) as any),
      spyOn(consentModule, "printDisclosureOnceForHeadless").mockImplementation((async () => {}) as any),
      spyOn(runModule, "reviewPullRequest").mockImplementation((async () => env) as any),
      spyOn(postModule, "resolveGitHubTarget").mockImplementation((async () => ({ owner: "o", repo: "r", prNumber: 1, token: "t" })) as any),
      spyOn(postModule, "postGitHubReview").mockImplementation((async () => {
        exitCodeWhenPosting = process.exitCode
        return { inlineFellBack: false, reviewId: 1 }
      }) as any),
      spyOn(process.stdout, "write").mockImplementation((() => true) as any),
    ]
    // Bun does not clear an exit code assigned `undefined`: reset to 0, and
    // restore with `?? 0`, so this test cannot change the run's own exit code.
    const saved = process.exitCode
    process.exitCode = 0
    try {
      await (ReviewCommand.handler as any)({ post: true, json: true, cwd: process.cwd() })
      expect(exitCodeWhenPosting).toBe(0)
      expect(process.exitCode as number | undefined).toBe(EXIT_INTERNAL_FAILURE)
    } finally {
      process.exitCode = saved ?? 0
      for (const spy of spies) spy.mockRestore()
    }
  })

  test("an internal failure is decided by category, whatever list holds the entry", () => {
    const lane = (category: "engine_error" | "file_unreadable" | "internal_error") => ({ method: "lane", reason: "r", count: 1, category })
    expect(hasInternalFailure([lane("engine_error")])).toBe(false)
    expect(hasInternalFailure([lane("file_unreadable")])).toBe(false)
    expect(hasInternalFailure([{ category: undefined }])).toBe(false)
    expect(hasInternalFailure([lane("engine_error"), lane("internal_error")])).toBe(true)
    const failedFile = { path: "models/a.sql", kind: "failed", category: "internal_error" as const }
    expect(hasInternalFailure([failedFile])).toBe(true)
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

describe("a blank compiled base", () => {
  test("counts as no compiled base SQL, like a blank head", async () => {
    const env = await runReview({
      changedFiles: [{ path: "models/m.sql", status: "modified" as const, diff: "-select {{ ref('a') }}\n+select 2 from {{ ref('a') }}\n" }],
      getContent: async (_f, side) => (side === "old" ? "select 1 from {{ ref('a') }}" : "select 2 from {{ ref('a') }}"),
      getCompiled: async (_f, side) => (side === "old" ? " \n\t" : "select 2 from a"),
      runner: runner(),
      config: DEFAULT_REVIEW_CONFIG,
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
    })
    expect(env.scope?.unverified).toContainEqual(expect.objectContaining({ path: "models/m.sql", kind: "not_compiled", side: "base" }))
  })
})

describe("a model the manifest marks disabled", () => {
  // "Disabled" comes from the manifest compiled from the PR itself, so it only
  // excuses missing compiled SQL: every check on the model's own SQL still runs.
  const P = "models/marts/fct_customers.sql"
  const BASE = "{{ config(materialized='table') }}\nselect customer_id, first_name, lifetime_value from {{ ref('stg_customers') }}\n"
  const DIS = "{{ config(materialized='table', enabled=false) }}\n"
  const compile = (sql: string) =>
    sql.replace(/\{\{-?\s*config\s*\([\s\S]*?\)\s*-?\}\}\n?/g, "").replace(/\{\{\s*ref\(\s*'(\w+)'\s*\)\s*\}\}/g, "analytics.$1")
  const diff = (a: string, b: string) => [...a.trimEnd().split("\n").map((l) => `-${l}`), ...b.trimEnd().split("\n").map((l) => `+${l}`)].join("\n") + "\n"

  async function review(head: string, compiledHead: boolean, base = BASE) {
    ;(await import("../../src/altimate/native/altimate-core")).registerAll()
    ;(await import("../../src/altimate/native/sql/register")).registerAllSql()
    const dir = mkdtempSync(path.join(os.tmpdir(), "disabled-"))
    writeFileSync(
      path.join(dir, "manifest.json"),
      JSON.stringify({
        metadata: { adapter_type: "snowflake" },
        nodes: {
          "model.demo.fct_customers": { resource_type: "model", name: "fct_customers", original_file_path: P, depends_on: { nodes: [] }, columns: {}, config: { materialized: "table" } },
        },
        sources: {},
      }),
    )
    try {
      return await runReview({
        changedFiles: [{ path: P, status: "modified" as const, diff: diff(base, head) }],
        config: { ...DEFAULT_REVIEW_CONFIG, dialect: "snowflake", reviewers: [] },
        rubric: DEFAULT_RUBRIC,
        mode: "gate",
        runner: createDispatcherRunner({ manifestPath: path.join(dir, "manifest.json") }),
        getContent: async (_f, side) => (side === "old" ? base : head),
        getCompiled: async (_f, side) => (side === "old" ? compile(base) : compiledHead ? compile(head) : undefined),
        isDisabledModel: (f) => f === P,
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  test("a cross join without compiled head SQL is still reported; the model is listed, not unverified", async () => {
    const env = await review(
      `${DIS}select c.customer_id, c.first_name, o.amount from {{ ref('stg_customers') }} c cross join {{ ref('stg_orders') }} o\n`,
      false,
    )
    expect(env.findings.some((f) => f.category === "join_risk" && f.severity === "critical")).toBe(true)
    // As on main for this change.
    expect(env.verdict).toBe("COMMENT")
    expect(env.scope?.disabledModels).toEqual([P])
    expect(env.scope?.unverified ?? []).toEqual([])
  }, 30000)

  test("added PII columns with compiled head SQL still block in gate mode", async () => {
    const env = await review(`${DIS}select customer_id, first_name, lifetime_value, ssn, email from {{ ref('stg_customers') }}\n`, true)
    expect(env.findings.filter((f) => f.category === "pii_exposure" && f.severity === "critical").length).toBeGreaterThan(0)
    expect(env.verdict).toBe("REQUEST_CHANGES")
    expect(env.scope?.disabledModels).toEqual([P])
  }, 30000)

  test("a harmless change approves, with the note saying what ran", async () => {
    // A view, so no materialization suggestion: the PR only disables the model.
    const select = "select customer_id, first_name, lifetime_value from {{ ref('stg_customers') }}\n"
    const env = await review(
      `{{ config(materialized='view', enabled=false) }}\n${select}`,
      false,
      `{{ config(materialized='view') }}\n${select}`,
    )
    expect(env.findings).toEqual([])
    expect(env.verdict).toBe("APPROVE")
    expect(renderSummary(env)).toContain(
      "1 model(s) disabled in this manifest: dbt does not build them, so no compiled SQL is expected; checks that read the raw SQL may still have run; checks that need compiled SQL may have been skipped: `models/marts/fct_customers.sql`.",
    )
  }, 30000)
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

  test("an unparseable base keeps the precise classifier's PII finding undecided, never critical", async () => {
    // The base uses syntax the engine cannot parse, so its lineage resolves no
    // column and its PII check abstains; `ssn` already existed in it.
    const base = "select ssn from t |> select ssn"
    const head = "select ssn from t"
    const env = await runReview({
      changedFiles: [{ path: "models/marts/a.sql", status: "modified" as const, diff: `-${base}\n+${head}\n` }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["pii_exposure"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: runner({
        async detectPii(sql: string) {
          return sql === base ? { columns: [], abstained: true } : { columns: ["ssn"] }
        },
        async columnLineage(sql: string) {
          return sql === base ? [] : [{ source: "t.ssn", target: "ssn" }]
        },
        async classifyPii(columns: string[]) {
          return columns.map((column) => ({ column, classification: "SSN", confidence: 0.99 }))
        },
      }),
      getContent: async (_f, side) => (side === "new" ? head : base),
    })
    const pii = env.findings.filter((f) => f.category === "pii_exposure")
    const precise = pii.find((f) => f.evidence?.tool === "altimate_core.classify_pii")
    expect(precise).toMatchObject({ severity: "warning", confidence: "unknown" })
    expect(precise?.body).toContain(
      "The base model could not be analysed, so whether this column is new could not be decided.",
    )
    expect(pii.filter((f) => f.severity === "critical")).toEqual([])
    expect(env.verdict).not.toBe("REQUEST_CHANGES")
  })

  test("a column the raw base never mentions stays critical, even if the base's PII pass abstained", async () => {
    const base = "select id, array_agg(tag ignore nulls) as tags from t group by id"
    const head = "select id, ssn from t"
    const env = await runReview({
      changedFiles: [{ path: "models/marts/a.sql", status: "modified" as const, diff: `-${base}\n+${head}\n` }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["pii_exposure"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: runner({
        async detectPii(sql: string) {
          return sql === base ? { columns: [], abstained: true } : { columns: ["ssn"] }
        },
        async columnLineage(sql: string) {
          return sql === base
            ? [{ source: "t.id", target: "id" }]
            : [
                { source: "t.id", target: "id" },
                { source: "t.ssn", target: "ssn" },
              ]
        },
        async classifyPii(columns: string[]) {
          return columns.filter((c) => c === "ssn").map((column) => ({ column, classification: "SSN", confidence: 0.99 }))
        },
      }),
      getContent: async (_f, side) => (side === "new" ? head : base),
    })
    const precise = env.findings.find((f) => f.category === "pii_exposure" && f.evidence?.tool === "altimate_core.classify_pii")
    expect(precise).toMatchObject({ severity: "critical", confidence: "high" })
    expect(precise?.body).not.toContain("could not be analysed")
    expect(env.verdict).toBe("REQUEST_CHANGES")
  })

  test("a base with partial lineage and an abstained PII pass leaves a column the raw base has undecided", async () => {
    // Lineage resolves only `id` in the base; `email` already existed there.
    const base = "select id, any_value(email) as email, array_agg(tag ignore nulls) as tags from customers group by id"
    const head = "select id, email, tags from customers_dedup"
    const env = await runReview({
      changedFiles: [{ path: "models/marts/dim_customers.sql", status: "modified" as const, diff: `-${base}\n+${head}\n` }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["pii_exposure"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: runner({
        async detectPii(sql: string) {
          return sql === base ? { columns: [], abstained: true } : { columns: ["email"] }
        },
        async columnLineage(sql: string) {
          return sql === base
            ? [{ source: "customers.id", target: "id" }]
            : ["id", "email", "tags"].map((c) => ({ source: `customers_dedup.${c}`, target: c }))
        },
        async classifyPii(columns: string[]) {
          return columns.filter((c) => c === "email").map((column) => ({ column, classification: "Email", confidence: 0.99 }))
        },
      }),
      getContent: async (_f, side) => (side === "new" ? head : base),
    })
    const pii = env.findings.filter((f) => f.category === "pii_exposure")
    expect(pii.filter((f) => f.severity === "critical")).toEqual([])
    expect(pii.find((f) => f.evidence?.tool === "altimate_core.classify_pii")).toMatchObject({ severity: "warning", confidence: "unknown" })
    expect(env.verdict).toBe("COMMENT")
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
        // No file list given: the diff is unknown, so every inline line is attempted.
        if (fn === client.rest.pulls.listFiles) {
          if (!state.files) throw new Error("file list unavailable")
          return state.files
        }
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
      tier: "inline",
    })

  test("a rejected inline review rewrites the summary with every finding in full", async () => {
    const f = { ...engineFinding(3), title: "m: code marked temporary", body: "remove the debug sample before merge" }
    const env = buildEnvelope({ findings: [f], tier: "lite", mode: "comment" })
    const { client, calls } = fakeClient({})
    let attempt = 0
    ;(client.rest.pulls as any).createReview = async (a: any) => {
      calls.createReview.push(a)
      if (attempt++ === 0)
        throw Object.assign(new Error("Unprocessable Entity"), { status: 422, response: { data: { errors: ["line must be part of the diff"] } } })
      return { data: { id: 99 } }
    }
    const r = await postGitHubReview(env, target, client)
    expect(r.inlineFellBack).toBe(true)
    expect(calls.createReview[1].comments).toBeUndefined()
    // The summary carries the full body until an inline review lands; none did, so it is never
    // switched to a pointer.
    expect(calls.createComment[0].body).not.toContain("### Inline")
    expect(calls.createComment[0].body).toContain("remove the debug sample before merge")
    for (const u of calls.updateComment) expect(u.body).toContain("remove the debug sample before merge")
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
    // One summary comment, edited once more when the account learned from it shows the finding
    // is already on the PR (its full text becomes a pointer). No review is added.
    expect(calls.createComment.length).toBe(1)
    expect(calls.createComment.length + calls.updateComment.length).toBeLessThanOrEqual(2)
  })

  test("a silent clean run makes no write calls", async () => {
    const env = buildEnvelope({ findings: [], tier: "lite", mode: "comment" })
    const { client, calls } = fakeClient({})
    const r = await postGitHubReview(env, target, client)
    expect(r.silent).toBe(true)
    expect(Object.values(calls).flat()).toHaveLength(0)
  })
})

describe("an AI answer is usable or an error", () => {
  const files = [
    { path: "dbt/models/m0.sql", model: "m0", status: "modified" as const, kind: "model_sql", diff: "@@ -1 +1 @@\n-select 1 as id\n+select 2 as id\n", sql: "select 2 as id" },
  ]
  const item = (file: string, i = 0) => ({ file, line: 1, severity: "warning", category: "sql_quality", title: `t${i}`, body: "b", confidence: "high" })
  async function lane(answer: string) {
    ;(await import("../../src/altimate/native/altimate-core")).registerAll()
    const spies = [
      spyOn(Provider, "parseModel").mockImplementation((() => ({ providerID: "p", modelID: "m" })) as any),
      spyOn(Provider, "getModel").mockImplementation((async () => ({ providerID: "p", id: "m" })) as any),
      spyOn(LLM, "stream").mockImplementation((async () => ({ fullStream: (async function* () {})(), text: Promise.resolve(answer) })) as any),
      spyOn(process.stderr, "write").mockImplementation((() => true) as any),
    ]
    try {
      return await runAiReview({ files: files as any, grounding: [], model: "p/m", switches: { verify: false } as any })
    } finally {
      for (const s of spies) s.mockRestore()
    }
  }
  test("exactly an empty array (also fenced or after <think>) is a clean answer", async () => {
    for (const answer of ["[]", "```json\n[ ]\n```", "<think>nothing</think>\n[]"]) {
      const res = await lane(answer)
      expect(res.status.state).toBe("ok")
      expect(res.reviewedPaths).toEqual(["dbt/models/m0.sql"])
    }
  })
  test("prose with a bracket, another shape, project-relative paths or only foreign files are errors: the file is not reviewed", async () => {
    const answers = {
      prose: "I'm sorry, but I can't help with reviewing this code. See note [1].",
      wrongshape: JSON.stringify([{ id: "c1", verdict: "refuted" }]),
      relpath: JSON.stringify([item("models/m0.sql")]),
      wrongids: JSON.stringify([item("dbt/models/other.sql")]),
      emptyText: "Here is the list: []",
    }
    for (const [mode, answer] of Object.entries(answers)) {
      const res = await lane(answer)
      expect([mode, res.status.state]).toEqual([mode, "error"])
      expect(res.status.reason).toBe("the model's answer could not be parsed. See the job log for details.")
      expect(res.findings).toEqual([])
      expect(res.reviewedPaths ?? []).toEqual([])
      // The comment names the file the AI did not review.
      const env = buildEnvelope({ findings: [], tier: "full", mode: "gate", ai: res.status })
      expect(renderSummary(env)).toContain("The advisory AI did not review 1 file(s): `dbt/models/m0.sql`.")
    }
  })
  test("one finding on a file of the call is ok; more than the core keeps is recorded as capped", async () => {
    const one = await lane(JSON.stringify([item("dbt/models/m0.sql"), item("models/m0.sql", 1)]))
    expect(one.status.state).toBe("ok")
    expect(one.findings).toHaveLength(1)
    expect(one.status.capped).toBeUndefined()
    const many = await lane(JSON.stringify(Array.from({ length: 12 }, (_, i) => ({ ...item("dbt/models/m0.sql", i), line: i + 1 }))))
    expect(many.status.state).toBe("ok")
    expect(many.findings).toHaveLength(8)
    expect(many.status.capped).toBe(true)
    const env = buildEnvelope({ findings: many.findings, tier: "full", mode: "gate", ai: many.status })
    expect(renderSummary(env)).toContain("more findings than one call keeps (8)")
  })
})
