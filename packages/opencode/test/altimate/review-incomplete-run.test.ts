import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { chmodSync, readFileSync, writeFileSync } from "node:fs"
import { execFileSync } from "node:child_process"
import path from "node:path"
import { runReview, type ReviewRunner } from "../../src/altimate/review/orchestrate"
import { DEFAULT_REVIEW_CONFIG } from "../../src/altimate/review/config"
import { DEFAULT_RUBRIC } from "../../src/altimate/review/rubric"
import { createDispatcherRunner, isParseFailure } from "../../src/altimate/review/runner"
import { Dispatcher } from "../../src/altimate/native"
import { buildEnvelope, computeIdealVerdict, errorReason, type VerdictEnvelope } from "../../src/altimate/review/verdict"
import { coverageNotes, renderSummary, verdictHeadline } from "../../src/altimate/review/format"
import { FetchInterrupted, resolveHeadRef, resolveReviewBase } from "../../src/altimate/review/git"
import { knownReviewers, TIER_LANES } from "../../src/altimate/review/risk-tier"
import { tmpdir } from "../fixture/fixture"

/**
 * What a run that could not read, parse or reach something reports: an engine
 * error or an unreadable file keeps it from approving, a check that could not
 * parse a model is listed without holding approval back, the comment's notes
 * stay readable within the budget, reasons never leak secrets, and network
 * fetches of git history are bounded and say why they failed.
 */

let spy: ReturnType<typeof spyOn> | undefined
afterEach(() => {
  spy?.mockRestore()
  spy = undefined
})

/** The standard GitHub Action run: base from the PR event. */
const ACTION_SCOPE = { baseSource: "github_event" as const, baseSha: "mb0" }

function fake(over: Partial<ReviewRunner> = {}): ReviewRunner {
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

const modified = { path: "models/m.sql", status: "modified" as const, diff: "-select 1 as id\n+select 2 as id\n" }
/** The fixed public text of an engine failure (`failure.ts`); the error itself is in the job log. */
const engineFailed = (check: string, errorClass?: string) =>
  `The engine call ${check} failed${errorClass ? ` (${errorClass} error)` : ""}. See the job log for details.`
const unreadable = (side: "head" | "base") => ({
  reason: `The ${side} version of this file could not be read. See the job log for details.`,
  kind: "failed" as const,
  category: "file_unreadable" as const,
})

/** `errorReason` on `build(n)` stays within a wall-clock bound, and a four
 *  times larger input takes less than 8 times as long: a linear scan takes
 *  about 4x, a quadratic one about 16x. The bound is generous for a shared
 *  runner (a 13 ms call once took 858 ms in CI); the ratio is what catches a
 *  quadratic scan, and comparing n with n/4 leaves room for timer and GC noise
 *  that a 2x step does not. Each size is timed three times and the fastest run
 *  kept; the ratio is skipped when the smaller input runs in under 1 ms. */
function expectLinearTime(build: (n: number) => string, n: number) {
  const time = (input: string) => {
    let best = Infinity
    for (let i = 0; i < 3; i++) {
      const started = performance.now()
      errorReason(input)
      best = Math.min(best, performance.now() - started)
    }
    return best
  }
  const quarter = time(build(Math.max(1, Math.floor(n / 4))))
  const full = time(build(n))
  expect(full).toBeLessThan(2000)
  if (quarter >= 1) expect(full).toBeLessThan(quarter * 8)
}

/** Captures the job log (stderr) while `fn` runs. */
async function captureLog<T>(fn: () => Promise<T>): Promise<{ result: T; log: string }> {
  const lines: string[] = []
  const stderr = spyOn(process.stderr, "write").mockImplementation(((chunk: any) => {
    lines.push(String(chunk))
    return true
  }) as any)
  try {
    return { result: await fn(), log: lines.join("") }
  } finally {
    stderr.mockRestore()
  }
}

/** A PEM armour line, built at run time so no key-shaped literal sits in the source. */
const armour = (edge: string, label: string) => `${"-".repeat(5)}${edge} ${label}${"-".repeat(5)}`

const BASE = "select 1 as id"
const HEAD = "select 2 as id"

async function withManifest<T>(fn: (manifestPath: string) => Promise<T>): Promise<T> {
  await using tmp = await tmpdir()
  const manifestPath = path.join(tmp.path, "manifest.json")
  writeFileSync(
    manifestPath,
    JSON.stringify({
      metadata: { adapter_type: "duckdb" },
      nodes: {
        "model.demo.m": {
          resource_type: "model",
          name: "m",
          original_file_path: "models/m.sql",
          depends_on: { nodes: [] },
          columns: {},
        },
      },
      sources: {},
    }),
  )
  return await fn(manifestPath)
}

/** A run of the real runner over one modified model, with core answering `answer`. */
async function runWithCore(answer: (method: string, params: any) => any, reviewers: string[]) {
  return withManifest(async (manifestPath) => {
    spy = spyOn(Dispatcher, "call").mockImplementation((async (method: string, params: any) =>
      answer(method, params) ?? { success: true, data: {} }) as any)
    return runReview({
      changedFiles: [modified],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: createDispatcherRunner({ manifestPath }),
      getContent: async (_f, side) => (side === "old" ? BASE : HEAD),
      scope: ACTION_SCOPE,
    })
  })
}

const PARSE = "Syntax error: sql parser error: Expected: an expression, found: , at Line: 1, Column: 10"

/** An abstention is listed, and is no engine error. */
function expectAbstained(env: VerdictEnvelope, reason: string) {
  expect(env.engineErrors).toBeUndefined()
  expect(env.scope?.unverified).toContainEqual({ path: "models/m.sql", reason, kind: "abstained" })
  // Approval is held back only by findings, never by the abstention itself.
  expect(env.idealVerdict).toBe(env.findings.length ? "COMMENT" : "APPROVE")
}

describe("a parse failure is an abstention: listed, not an engine error, approval not held back", () => {
  test("structural_diff cannot parse the base while check succeeds: APPROVE, listed", async () => {
    const env = await runWithCore(
      (method) => (method === "altimate_core.structural_diff" ? { success: false, error: PARSE } : undefined),
      ["dbt_patterns"],
    )
    expectAbstained(env, "the structural diff check could not parse the SQL")
    expect(env.idealVerdict).toBe("APPROVE")
  })

  test("dbt_config_diff cannot parse the base while check succeeds: APPROVE, listed", async () => {
    const env = await runWithCore(
      (method) => (method === "altimate_core.dbt_config_diff" ? { success: false, error: PARSE } : undefined),
      ["dbt_patterns"],
    )
    expectAbstained(env, "the dbt config diff check could not parse the SQL")
    expect(env.idealVerdict).toBe("APPROVE")
  })

  test("core's column-lineage parse error (reported in `errors`) on the base is an abstention", async () => {
    const env = await runWithCore((method, params) => {
      if (method !== "altimate_core.column_lineage") return undefined
      return params.sql === BASE
        ? { success: true, data: { column_lineage: [], errors: ["Parse error: Parse error at line 1, column 11: Unexpected token: Comma"] } }
        : { success: true, data: { column_lineage: [{ source: "t.id", target: "id" }], errors: [] } }
    }, ["sql_quality"])
    expectAbstained(env, "the column lineage check could not parse the SQL")
  })

  test("errors that only look like parse errors are engine faults", async () => {
    expect(isParseFailure("expected 2 arguments, got 1")).toBe(false)
    expect(isParseFailure("JSON Parse error: Unexpected token <")).toBe(false)
    const env = await runWithCore(
      (method) =>
        method === "altimate_core.structural_diff" ? { success: false, error: "expected 2 arguments, got 1" } : undefined,
      ["dbt_patterns"],
    )
    expect(env.engineErrors).toEqual([
      { method: "structuralDiff", reason: engineFailed("structuralDiff"), count: 1, category: "engine_error" },
    ])
    expect(env.idealVerdict).not.toBe("APPROVE")
  })

  test("an empty head lineage does not read as every base column removed", async () => {
    const env = await runReview({
      changedFiles: [modified],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["lineage_breakage"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: fake({
        async columnLineage(sql: string) {
          if (sql === BASE) return [{ source: "src.id", target: "id" }]
          if (sql === HEAD) return []
          return [{ source: "m.id", target: "id" }] // the downstream model reads m.id
        },
        async downstreamModels() {
          return [{ name: "d", path: "models/d.sql" }]
        },
      }),
      getContent: async (_f, side) => (side === "old" ? BASE : HEAD),
      getCompiled: async (f, side) => (f.endsWith("d.sql") ? "select id from m" : side === "old" ? BASE : HEAD),
    })
    // With a downstream model, a possible break is an undecided warning, never a block.
    expect(env.findings.filter((f) => f.category === "lineage_breakage").map((f) => [f.severity, f.confidence])).toEqual([
      ["warning", "unknown"],
    ])
    // Nor as "no column removed": the check did not run, so it is listed.
    expect(env.scope?.unverified).toEqual([
      { path: "models/m.sql", reason: "the column lineage check could not resolve the head's output columns", kind: "abstained" },
    ])
    expectAbstained(env, "the column lineage check could not resolve the head's output columns")
  })

  test("a head the lineage check could not parse is listed once, with the parse reason", async () => {
    const abstentions: Array<{ method: string; sql?: string[] }> = []
    const env = await runReview({
      changedFiles: [modified],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["lineage_breakage"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: fake({
        async columnLineage(sql: string) {
          if (sql === BASE) return [{ source: "src.id", target: "id" }]
          if (sql === HEAD) {
            abstentions.push({ method: "columnLineage", sql: [sql] })
            return []
          }
          return [{ source: "m.id", target: "id" }]
        },
        async downstreamModels() {
          return [{ name: "d", path: "models/d.sql" }]
        },
        abstentions: () => [...abstentions],
      }),
      getContent: async (_f, side) => (side === "old" ? BASE : HEAD),
      getCompiled: async (f, side) => (f.endsWith("d.sql") ? "select id from m" : side === "old" ? BASE : HEAD),
    })
    expect(env.scope?.unverified).toEqual([
      { path: "models/m.sql", reason: "the column lineage check could not parse the SQL", kind: "abstained" },
    ])
    // A parser gap is only listed: no undecided warning, even with a downstream model.
    expect(env.findings.filter((f) => f.category === "lineage_breakage")).toEqual([])
    expect(env.idealVerdict).toBe("APPROVE")
    expectAbstained(env, "the column lineage check could not parse the SQL")
  })

  test("an unresolved head without downstream models is only listed", async () => {
    const env = await runReview({
      changedFiles: [modified],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["lineage_breakage"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: fake({
        async columnLineage(sql: string) {
          return sql === BASE ? [{ source: "src.id", target: "id" }] : []
        },
        async downstreamModels() {
          return []
        },
      }),
      getContent: async (_f, side) => (side === "old" ? BASE : HEAD),
      getCompiled: async (_f, side) => (side === "old" ? BASE : HEAD),
    })
    expect(env.findings.filter((f) => f.category === "lineage_breakage")).toEqual([])
    expectAbstained(env, "the column lineage check could not resolve the head's output columns")
  })

  test("an empty base lineage (a `select *` base) has nothing to report removed: no finding, no abstention", async () => {
    const env = await runReview({
      changedFiles: [modified],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["lineage_breakage"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: fake({
        async columnLineage(sql: string) {
          if (sql === BASE) return []
          if (sql === HEAD) return [{ source: "src.id", target: "id" }]
          return [{ source: "m.id", target: "id" }]
        },
        async downstreamModels() {
          return [{ name: "d", path: "models/d.sql" }]
        },
      }),
      getContent: async (_f, side) => (side === "old" ? BASE : HEAD),
      getCompiled: async (f, side) => (f.endsWith("d.sql") ? "select id from m" : side === "old" ? BASE : HEAD),
    })
    expect(env.findings.filter((f) => f.category === "lineage_breakage")).toEqual([])
    expect(env.scope?.unverified).toBeUndefined()
    expect(env.idealVerdict).toBe("APPROVE")
  })

  for (const [method, reviewers, label] of [
    ["altimate_core.source_filters", ["semantic_change"], "source filter"],
    ["altimate_core.equivalence", ["semantic_change"], "equivalence"],
    ["altimate_core.dbt_config_lint", ["dbt_patterns"], "dbt config lint"],
    ["altimate_core.check", ["sql_quality"], "SQL"],
  ] as const) {
    test(`a ${method} parse failure is an abstention on the model, wherever the call is made`, async () => {
      const env = await runWithCore((m, params) => {
        if (m !== method) return undefined
        // check: only the base comparison fails, so the head's PII pass still runs.
        if (m === "altimate_core.check" && !params.base_sql && params.sql === HEAD) return undefined
        return { success: false, error: PARSE }
      }, [...reviewers])
      expectAbstained(env, `the ${label} check could not parse the SQL`)
    })
  }
})

describe("core's PII `parse_error` is an abstention only when it is a parser message", () => {
  const piiError = (parse_error: string) => (method: string) =>
    method === "altimate_core.check" ? { success: true, data: { lint: { findings: [] }, pii: { parse_error } } } : undefined

  test("a parser message: the PII check abstains, no engine error, approval not held back", async () => {
    const env = await runWithCore(piiError(PARSE), ["sql_quality"])
    expectAbstained(env, "the PII check could not analyse this model")
  })

  test("any other exception: also an engine error, the run is not approved, the rest of the check stands", async () => {
    const env = await runWithCore(piiError("PII pass panicked: index out of bounds"), ["sql_quality"])
    expect(env.engineErrors).toEqual([expect.objectContaining({ method: "check", reason: engineFailed("check"), category: "engine_error" })])
    // The PII columns are unknown either way, so the model is listed too.
    expect(env.scope?.unverified).toContainEqual({
      path: "models/m.sql",
      reason: "the PII check could not analyse this model",
      kind: "abstained",
    })
    expect(env.idealVerdict).toBe("COMMENT")
    // The lint half of the composite result is kept.
    await withManifest(async (manifestPath) => {
      spy?.mockRestore()
      spy = spyOn(Dispatcher, "call").mockImplementation((async () => ({
        success: true,
        data: {
          lint: { findings: [{ code: "L001", rule: "placeholder_rule", severity: "warning", message: "m" }] },
          pii: { parse_error: "PII pass panicked" },
        },
      })) as any)
      const runner = createDispatcherRunner({ manifestPath })
      const res = await runner.check(HEAD, "duckdb")
      expect(res.ran).toBe(true)
      expect(res.issues).toHaveLength(1)
      expect((await runner.detectPii(HEAD, "duckdb")).abstained).toBe(true)
    })
  })

  test("a base PII engine fault leaves a column the base already had undecided, not newly exposed", async () => {
    const base = "select id, email from raw.users"
    const head = "select id, email, 1 as x from raw.users"
    const env = await withManifest(async (manifestPath) => {
      spy?.mockRestore()
      spy = spyOn(Dispatcher, "call").mockImplementation((async (method: string, params: any) => {
        if (method !== "altimate_core.check") return { success: true, data: {} }
        if (params.sql === base)
          return { success: true, data: { lint: { findings: [] }, pii: { parse_error: "PII pass panicked: index out of bounds" } } }
        return {
          success: true,
          data: { lint: { findings: [] }, pii: { pii_columns: [{ table: "users", column: "email", query_targets: ["email"] }] } },
        }
      }) as any)
      return runReview({
        changedFiles: [{ path: "models/m.sql", status: "modified" as const, diff: `-${base}\n+${head}\n` }],
        config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["pii_exposure"] },
        rubric: DEFAULT_RUBRIC,
        mode: "gate",
        runner: createDispatcherRunner({ manifestPath }),
        getContent: async (_f, side) => (side === "old" ? base : head),
        scope: ACTION_SCOPE,
      })
    })
    expect(env.engineErrors).toEqual([expect.objectContaining({ method: "check", reason: engineFailed("check"), category: "engine_error" })])
    const pii = env.findings.filter((f) => f.category === "pii_exposure")
    expect(pii.map((f) => [f.severity, f.confidence])).toEqual([["warning", "unknown"]])
    expect(env.findings.some((f) => f.severity === "critical")).toBe(false)
    expect(env.verdict).toBe("COMMENT")
  })
})

describe("an abstention outside a file's lanes reaches every model with that SQL", () => {
  test("two changed models with the same SQL are both marked", async () => {
    const recorded: Array<{ method: string; sql?: string[] }> = []
    const env = await runReview({
      changedFiles: [
        { path: "models/a.sql", status: "added" as const, diff: "+select 1 as id\n" },
        { path: "models/b.sql", status: "added" as const, diff: "+select 1 as id\n" },
      ],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["semantic_change"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: fake({
        async sourceFilters(sql: string) {
          recorded.push({ method: "sourceFilters", sql: [sql] })
          return {}
        },
        abstentions: () => recorded,
      }),
      getContent: async () => "select 1 as id",
    })
    expect(env.scope?.unverified?.map((u) => u.path)).toEqual(["models/a.sql", "models/b.sql"])
  })
})

describe("the complexity probe only feeds tiering", () => {
  test("a metadata failure of any kind records nothing, and the run can approve", async () => {
    for (const error of [PARSE, "Tokenization error at line 1, column 8: unterminated string", "placeholder engine fault"]) {
      const env = await runWithCore((m) => (m === "altimate_core.metadata" ? { success: false, error } : undefined), ["sql_quality"])
      expect(env.engineErrors).toBeUndefined()
      expect(env.scope?.unverified).toBeUndefined()
      expect(env.idealVerdict).toBe("APPROVE")
    }
  })

  test("it gets the dialect, and is never asked about a Python model", async () => {
    const seen: Array<{ sql: string; dialect?: string }> = []
    const isComplex = async (sql: string, dialect?: string) => (seen.push({ sql, dialect }), false)
    for (const file of [modified, { path: "models/p.py", status: "modified" as const, diff: "-    return 1\n+    return 2\n" }])
      await runReview({
        changedFiles: [file],
        config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["sql_quality"], dialect: "snowflake" },
        rubric: DEFAULT_RUBRIC,
        mode: "gate",
        runner: fake({ isComplex }),
        getContent: async (_f, side) => (side === "old" ? BASE : HEAD),
      })
    expect(seen).toEqual([{ sql: HEAD, dialect: "snowflake" }])
  })
})

describe("a schema file whose content could not be read is not reviewed clean", () => {
  const diff = "@@ -3,4 +3,4 @@\n   - name: orders\n     columns:\n       - name: id\n-        tests: [unique]\n+        tests: []\n"
  const doc = (tests: string) => `version: 2\nmodels:\n  - name: orders\n    columns:\n      - name: id\n        tests: ${tests}\n`
  const run = (status: "modified" | "added", getContent: (f: string, side: "old" | "new") => Promise<string | undefined>) =>
    runReview({
      changedFiles: [{ path: "models/schema.yml", status, diff }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["sql_quality"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: fake(),
      getContent,
      scope: ACTION_SCOPE,
    })

  test("the base side resolves to undefined: failed, not APPROVE", async () => {
    // The diff fallback cannot see this inline removal; with both sides it is found.
    const read = await run("modified", async (_f, side) => doc(side === "old" ? "[unique]" : "[]"))
    expect(read.findings.map((f) => f.title)).toEqual(["schema.yml: unique test removed from orders.id"])

    const env = await run("modified", async (_f, side) => (side === "old" ? undefined : doc("[]")))
    expect(env.scope?.unverified).toEqual([{ path: "models/schema.yml", ...unreadable("base") }])
    expect(env.idealVerdict).not.toBe("APPROVE")
  })

  test("the head side resolves to undefined: failed; an added file has no base to read", async () => {
    const env = await run("modified", async (_f, side) => (side === "old" ? doc("[unique]") : undefined))
    expect(env.scope?.unverified).toEqual([{ path: "models/schema.yml", ...unreadable("head") }])
    const added = await run("added", async (_f, side) => (side === "new" ? doc("[unique]") : undefined))
    expect(added.scope?.unverified).toBeUndefined()
  })
})

describe("the engine-failure note survives a busy comment", () => {
  test("the banner is kept whatever the budget; long details and unverified groups may be cut", () => {
    const unverified = Array.from({ length: 8 }, (_, i) => ({
      path: `models/m${i}.sql`,
      reason: `the PII check could not analyse this model, variant ${i}, with a long enough reason`,
      kind: "abstained" as const,
    }))
    const long = (n: number) => `placeholder engine failure ${n} `.repeat(12)
    const env = buildEnvelope({
      findings: [],
      tier: "lite",
      mode: "gate",
      scope: { unverified },
      engineErrors: [1, 2, 3, 4].map((n) => ({ method: `check${n}`, reason: long(n), count: n })),
    })
    for (const budget of [1200, 300, 0]) {
      const notes = coverageNotes(env, budget)
      expect(notes[0]).toBe("> ℹ️ 4 engine check(s) failed; this verdict is not a clean approval.")
      expect(notes.some((n) => /\+\d+ more note/.test(n))).toBe(true)
    }
    // Without a budget the details are there in full.
    expect(coverageNotes(env).some((n) => n.includes("Engine checks that failed and did not run: `check1` ×1"))).toBe(true)
  })

  test("a note that does not fit is skipped, not the end of the list", () => {
    const env = buildEnvelope({
      findings: [],
      tier: "lite",
      mode: "gate",
      scope: { outOfScopeFiles: 3 },
      // Reasons are not shown; many long check names make the note too long.
      engineErrors: Array.from({ length: 8 }, (_, i) => ({ method: `placeholder_check_with_a_long_name_${i}`, reason: "r", count: 1 })),
    })
    const notes = coverageNotes(env, 330)
    expect(notes.some((n) => n.includes("Engine checks that failed"))).toBe(false)
    expect(notes.some((n) => n.includes("3 changed file(s) outside the dbt project"))).toBe(true)
    expect(notes.some((n) => n.includes("+1 more note(s)"))).toBe(true)
  })

  test("a file several checks gave up on appears once, with every reason", () => {
    const reasons = ["the PII check could not analyse this model", "the column lineage check could not parse the SQL", "the SQL check could not parse the SQL"]
    const env = buildEnvelope({
      findings: [],
      tier: "lite",
      mode: "gate",
      scope: {
        unverified: [
          ...reasons.map((reason) => ({ path: "models/events.sql", reason, kind: "abstained" as const })),
          ...reasons.map((reason) => ({ path: "models/other.sql", reason, kind: "abstained" as const })),
        ],
      },
    })
    const lines = coverageNotes(env).filter((n) => n.includes("not fully verified"))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain("2 file(s) not fully verified")
    for (const r of reasons) expect(lines[0]).toContain(r)
  })

  test("the files that hold back approval are named whatever the budget, ahead of abstentions", () => {
    const long = (i: number) => `models/marts/finance/revenue_recognition/subscriptions/v2/int_revenue_schedule_component_${i}.sql`
    const abst = (p: string, reason: string) => ({ path: p, reason, kind: "abstained" as const })
    // Many abstention groups and base gaps, and one head without compiled SQL that sorts last.
    const unverified = [
      ...Array.from({ length: 6 }, (_, i) => abst(long(i), "the PII check could not analyse this model")),
      ...Array.from({ length: 6 }, (_, i) => abst(long(10 + i), "the column lineage check could not resolve the head's output columns")),
      abst(long(20), "the PII check could not analyse this model"),
      abst(long(20), "the SQL check could not parse the SQL"),
      abst(long(21), "the structural diff check could not parse the SQL"),
      ...Array.from({ length: 5 }, (_, i) => ({
        path: long(30 + i),
        reason: "no compiled SQL for the base (compile the base into target-base)",
        kind: "not_compiled" as const,
        side: "base" as const,
      })),
      { path: long(99), reason: "no compiled SQL for the head (run dbt compile)", kind: "not_compiled" as const, side: "head" as const },
    ]
    const headGap = buildEnvelope({ findings: [], tier: "full", mode: "gate", scope: { unverified } })
    const md = renderSummary(headGap)
    expect(md).toContain(`1 file(s) failed review or have no compiled head SQL; this verdict is not a clean approval: \`${long(99)}\``)
    // The group itself leads the notes.
    expect(md.split("\n").find((l) => l.includes("not fully verified"))).toContain(long(99))
    // Eight abstention groups and one failed file whose path sorts after them.
    const methods = ["column-lineage", "equivalence", "source-filter", "PII", "grain"]
    const combos = [[0], [1], [2], [3], [0, 1], [0, 2], [1, 2], [0, 1, 2, 3]]
    const many = combos.flatMap((c, i) =>
      c.map((k) => abst(`models/marts/finance/revenue/fct_revenue_recognition_schedule_${i}.sql`, `the ${methods[k]} check could not parse the SQL`)),
    )
    many.push({
      path: "models/marts/core/dim_customers.sql",
      reason: "review failed for this file: ENOENT: no such file or directory",
      kind: "failed",
    } as any)
    const failed = renderSummary(buildEnvelope({ findings: [], tier: "full", mode: "gate", scope: { unverified: many } }))
    expect(failed).toContain("1 file(s) failed review or have no compiled head SQL; this verdict is not a clean approval: `models/marts/core/dim_customers.sql`")
    expect(failed.split("\n").find((l) => l.includes("not fully verified"))).toContain("dim_customers.sql")
  })

  test("an incomplete run without findings says so in its headline", () => {
    const env = buildEnvelope({
      findings: [],
      tier: "lite",
      mode: "gate",
      scope: { unverified: [{ path: "models/m.sql", reason: "r", kind: "failed" }] },
    })
    expect(verdictHeadline(env)).toBe("💬 Reviewed with comments — no findings, the review did not complete (lite tier)")
    expect(verdictHeadline(buildEnvelope({ findings: [], tier: "lite", mode: "gate" }))).toBe("✅ Approved — no findings (lite tier)")
  })

  test("the compile hint follows the entry kind, not its wording, and is shown once", () => {
    const failed = { path: "models/b.sql", reason: "review failed for this file: compiled SQL missing", kind: "failed" as const }
    const notes = (unverified: any[]) => coverageNotes(buildEnvelope({ findings: [], tier: "lite", mode: "gate", scope: { unverified } }))
    const hint = (n: string[]) => n.filter((l) => l.includes("Run `dbt compile`")).length
    expect(hint(notes([failed]))).toBe(0)
    expect(
      hint(
        notes([
          { path: "models/a.sql", reason: "no compiled SQL for the head (run dbt compile)", kind: "not_compiled", side: "head" },
          { path: "models/c.sql", reason: "no compiled SQL for the base (compile the base into target-base)", kind: "not_compiled", side: "base" },
          failed,
        ]),
      ),
    ).toBe(1)
    expect(notes([failed]).find((n) => n.includes("models/b.sql") && !n.includes("not a clean approval"))).toContain(
      "1 file(s) not fully verified",
    )
  })

  test("every not-fully-verified line names a file, within the default comment budget", () => {
    const L = "the column lineage check could not parse the SQL"
    const P = "the PII check could not analyse this model"
    const unverified = [
      { path: "models/staging/stg_orders.sql", reason: "no compiled SQL for the head (run dbt compile)", kind: "not_compiled", side: "head" },
      { path: "models/marts/fct_orders.sql", reason: L, kind: "abstained" },
      { path: "models/marts/dim_customers.sql", reason: P, kind: "abstained" },
      { path: "models/marts/fct_payments.sql", reason: L, kind: "abstained" },
      { path: "models/marts/fct_payments.sql", reason: P, kind: "abstained" },
      { path: "models/marts/fct_refunds.sql", reason: "the equivalence check could not parse the SQL", kind: "abstained" },
      { path: "models/staging/stg_events.sql", reason: "no compiled SQL for the base (compile the base into target-base)", kind: "not_compiled", side: "base" },
    ] as const
    const summary = renderSummary(buildEnvelope({ findings: [], tier: "full", mode: "gate", scope: { unverified: [...unverified] } }))
    const lines = summary.split("\n").filter((l) => l.includes("not fully verified"))
    expect(lines.length).toBeGreaterThan(0)
    for (const line of lines) expect(line).toMatch(/`models\/[^`]+\.sql`/)
  })
})

describe("internal errors are told apart from engine failures", () => {
  test("an internal_error entry renders as a review check, not an engine check", () => {
    const env = buildEnvelope({
      findings: [],
      tier: "lite",
      mode: "gate",
      engineErrors: [
        { method: "sibling_consistency", reason: "r", count: 1, category: "internal_error" },
        { method: "check", reason: "r", count: 2, category: "engine_error" },
      ],
    })
    const md = renderSummary(env)
    expect(md).toContain("> ℹ️ 1 engine check(s) failed and 1 review check(s) hit an internal error; this verdict is not a clean approval.")
    expect(md).toContain("Engine checks that failed and did not run: `check` ×2.")
    expect(md).toContain("Review checks that hit an internal error and did not run: `sibling_consistency` ×1.")
    const onlyInternal = renderSummary(
      buildEnvelope({ findings: [], tier: "lite", mode: "gate", engineErrors: [{ method: "topology_equivalence", reason: "r", count: 1, category: "internal_error" }] }),
    )
    expect(onlyInternal).not.toContain("engine check")
  })

  test("an envelope with internalFailure is never APPROVE", () => {
    const env = buildEnvelope({ findings: [], tier: "lite", mode: "gate", internalFailure: true })
    expect(env.idealVerdict).toBe("COMMENT")
    expect(env.verdict).not.toBe("APPROVE")
  })
})

describe("what keeps a run from approving", () => {
  test("an engine error, a failed file or a head without compiled SQL does; an abstention or an uncompiled base does not", () => {
    const env = (unverified: any[], extra: Record<string, unknown> = {}) =>
      buildEnvelope({ findings: [], tier: "lite", mode: "gate", scope: { unverified }, ...extra })
    const entry = (u: Record<string, unknown>) => ({ path: "models/m.sql", reason: "r", ...u })
    for (const held of [
      env([entry({ kind: "not_compiled", side: "head" })]),
      env([entry({ kind: "failed" })]),
      env([], { engineErrors: [{ method: "check", reason: "placeholder failure", count: 1 }] }),
    ])
      expect(held.idealVerdict).toBe("COMMENT")
    for (const approved of [env([entry({ kind: "abstained" })]), env([entry({ kind: "not_compiled", side: "base" })])])
      expect(approved.idealVerdict).toBe("APPROVE")
  })
})

describe("a run that did not complete is never summarised as clean", () => {
  test("no findings reads as clean only when nothing broke", () => {
    const env = (unverified: any[], extra: Record<string, unknown> = {}) =>
      buildEnvelope({ findings: [], tier: "lite", mode: "gate", scope: { unverified }, ...extra })
    const entry = (u: Record<string, unknown>) => ({ path: "models/m.sql", reason: "r", ...u })
    for (const broken of [
      env([entry({ kind: "not_compiled", side: "head" })]),
      env([entry({ kind: "failed" })]),
      env([], { engineErrors: [{ method: "check", reason: "placeholder failure", count: 1 }] }),
    ]) {
      const md = renderSummary(broken)
      expect(md).not.toContain("No issues found")
      expect(md).toContain("the review did not complete")
    }
    expect(renderSummary(env([]), { allowSilent: false })).toContain("No issues found in the changed dbt models. 🎉")
    expect(renderSummary(env([entry({ kind: "abstained" })]))).toContain(
      "No issues found; 1 file(s) not fully verified (see above).",
    )
    // A base without compiled SQL only weakens the base comparison: not counted.
    expect(renderSummary(env([entry({ kind: "not_compiled", side: "base" })]))).toContain(
      "No issues found in the changed dbt models. 🎉",
    )
  })
})

describe("a clean run with files not fully verified says so", () => {
  const env = (unverified: any[]) => buildEnvelope({ findings: [], tier: "lite", mode: "gate", scope: { unverified } })
  const entry = (path: string, kind: string, side?: string) => ({ path, reason: "r", kind, ...(side ? { side } : {}) })
  const partial = env([
    entry("models/a.sql", "abstained"),
    entry("models/a.sql", "not_compiled", "base"),
    entry("models/b.sql", "not_compiled", "base"),
  ])

  test("the summary counts the files and drops the 🎉", () => {
    const md = renderSummary(partial)
    // Only models/a.sql counts: models/b.sql lacks only its compiled base.
    expect(md).toContain("No issues found; 1 file(s) not fully verified (see above).")
    expect(md).not.toContain("🎉")
    expect(renderSummary(env([]), { allowSilent: false })).toContain("No issues found in the changed dbt models. 🎉")
  })

  test("the approval headline carries the count; a clean one does not", () => {
    expect(partial.verdict).toBe("APPROVE")
    expect(verdictHeadline(partial)).toBe("✅ Approved — no findings (1 not fully verified) (lite tier)")
    expect(verdictHeadline(env([]))).toBe("✅ Approved — no findings (lite tier)")
  })

  test("a base-only compile gap gives the plain approval headline, and its note does not say not fully verified", () => {
    const baseOnly = env([entry("models/b.sql", "not_compiled", "base")])
    expect(verdictHeadline(baseOnly)).toBe("✅ Approved — no findings (lite tier)")
    const md = renderSummary(baseOnly)
    expect(md).toContain("No issues found in the changed dbt models. 🎉")
    expect(md).toContain("1 file(s) compared without compiled base SQL — `r`: `models/b.sql`.")
    expect(md).not.toContain("not fully verified")
  })

  test("the headline count equals the files the notes call not fully verified", () => {
    const mixed = env([entry("models/a.sql", "abstained"), entry("models/b.sql", "not_compiled", "base")])
    expect(verdictHeadline(mixed)).toBe("✅ Approved — no findings (1 not fully verified) (lite tier)")
    const lines = renderSummary(mixed).split("\n")
    // The headline, the one note, and the summary line.
    expect(lines.filter((l) => l.includes("not fully verified")).length).toBe(3)
    expect(lines.filter((l) => l.startsWith("> ") && l.includes("not fully verified"))).toEqual([
      "> ℹ️ 1 file(s) not fully verified — `r`: `models/a.sql`.",
    ])
  })

  test("a path with line breaks stays inside its code span", () => {
    const md = renderSummary(env([entry("models/a\n\n# heading\r\nx.sql", "abstained")]))
    expect(md).toContain("`models/a  # heading x.sql`")
    expect(md).not.toMatch(/^# heading/m)
  })
})

describe("the reviewer allowlist is the set of names that select a lane", () => {
  test("every allowed name selects a lane in the orchestrator, and `idempotency` is not one", async () => {
    const source = await Bun.file(path.join(import.meta.dir, "../../src/altimate/review/orchestrate.ts")).text()
    for (const lane of TIER_LANES.full) expect(source).toContain(`lanes.has("${lane}")`)
    expect(knownReviewers(["idempotency", "pii_exposure"])).toEqual({ lanes: ["pii_exposure"], unknown: ["idempotency"] })
  })
})

describe("a model whose content could not be read is not reviewed clean", () => {
  const run = (file: any, getContent: (f: string, side: "old" | "new") => Promise<string | undefined>) =>
    runReview({
      changedFiles: [file],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["sql_quality"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: fake(),
      getContent,
      getCompiled: async () => undefined,
      scope: ACTION_SCOPE,
    })

  test("head resolves to undefined: failed, not APPROVE", async () => {
    const env = await run(modified, async (_f, side) => (side === "old" ? BASE : undefined))
    expect(env.scope?.unverified).toEqual([{ path: "models/m.sql", ...unreadable("head") }])
    expect(env.idealVerdict).not.toBe("APPROVE")
  })

  test("base resolves to undefined for a file with an old side: failed", async () => {
    const env = await run(modified, async (_f, side) => (side === "new" ? HEAD : undefined))
    expect(env.scope?.unverified).toEqual([{ path: "models/m.sql", ...unreadable("base") }])
    expect(env.idealVerdict).not.toBe("APPROVE")
  })

  test("a deleted model and a rename without an old path are not marked", async () => {
    const deleted = await run({ path: "models/m.sql", status: "deleted", diff: "-select 1 as id\n" }, async () => undefined)
    expect(deleted.scope?.unverified).toBeUndefined()
    const renamed = await run({ path: "models/n.sql", status: "renamed", diff: "" }, async (_f, side) =>
      side === "new" ? HEAD : undefined,
    )
    expect(renamed.scope?.unverified).toBeUndefined()
  })
})

describe("engine error reasons never carry secret text", () => {
  test("quoted, escaped, JSON and ODBC passwords are masked whole", () => {
    const cases = [
      "FATAL: login failed; password='synthetic secret tail' host=db",
      'connect failed: password="synthetic \\"secret\\" tail" host=db',
      "connect failed: password='synthetic \\'secret\\' tail' host=db",
      'config rejected: {"user": "u", "password": "synthetic secret tail", "host": "db"}',
      "Driver={ODBC Driver 18};Server=db;UID=fake-user;PWD=fake-pass;Encrypt=yes",
      "Driver={ODBC Driver 18};Server=db;UID=u;PWD={synthetic secret tail};Encrypt=yes",
      "key load failed: passphrase=fake-pass private_key='synthetic secret tail' private-key: fake-pass privatekey=fake-pass",
      "connect failed: password='synthetic secret tail", // unterminated quote
    ]
    for (const c of cases) {
      const r = errorReason(new Error(c))
      expect(r).not.toContain("synthetic")
      expect(r).not.toContain("tail")
      expect(r).not.toContain("fake-pass")
    }
    // The surrounding diagnosis is kept.
    expect(errorReason("FATAL: login failed; password='synthetic secret tail' host=db")).toBe(
      "FATAL: login failed; password=[REDACTED] host=db",
    )
  })

  test("cloud key names, `=>` and a PEM block are masked", () => {
    const S = "PLACEHOLDERzz9"
    for (const c of [
      `secretKey=${S}`,
      `secret_key=${S}`,
      `accountKey=${S}`,
      `AccountKey=${S};EndpointSuffix=core.windows.net`,
      `access_key=${S}`,
      `aws_secret_access_key = ${S}`,
      `sas=sv=2020&sig=${S}`,
      `SharedAccessSignature=${S}`,
      `credentials=${S}`,
      `password => ${S}`,
      `private_key: ${armour("BEGIN", "PRIVATE KEY")}\n${S}\n${armour("END", "PRIVATE KEY")}`,
      `{"private_key": "${armour("BEGIN", "RSA PRIVATE KEY")}\\n${S}\\n${armour("END", "RSA PRIVATE KEY")}\\n"}`,
      `${armour("BEGIN", "PRIVATE KEY")}\n${S} (cut off)`,
    ])
      expect(errorReason(c)).not.toContain(S)
  })

  test("counts, directories and engine parse messages are not masked", () => {
    for (const c of [
      "max_token=4096",
      "TOTAL_TOKEN: 5",
      "PWD=/home/runner/work/repo",
      "OLDPWD=/home/runner",
      "Syntax error: unexpected token FROM at line 3",
      "Unexpected token 'SELECT'",
      "sql parser error: Expected: ), found: Basic",
    ])
      expect(errorReason(c)).toBe(c)
  })

  test("a huge message is masked in milliseconds", () => {
    expectLinearTime((n) => "a-".repeat(n), 50000)
    expectLinearTime((n) => "a_".repeat(n), 100000)
    expectLinearTime((n) => "token=".repeat(n), 30000)
    expectLinearTime((n) => `'password'="${"\\a".repeat(n)}`, 50000)
    // Masking still precedes the cut for what is kept.
    expect(errorReason(`${"x ".repeat(40)}password='placeholder two words' tail`)).not.toContain("placeholder")
  })

  test("a bare value is masked to the next whitespace, later fields included", () => {
    // Any split point can sit inside a secret, so the fields after it go too.
    expect(errorReason("Password=pl@ce;holder")).toBe("Password=[REDACTED]")
    expect(errorReason("Password=pl&ce;holder host=h")).toBe("Password=[REDACTED] host=h")
    expect(errorReason("Server=h;User Id=u;Password=placeholder;Database=d")).toBe("Server=h;User Id=u;Password=[REDACTED]")
    expect(errorReason("jdbc:postgresql://h:5432/db?user=u&password=placeholder&ssl=true")).toBe(
      "jdbc:postgresql://h:5432/db?user=u&password=[REDACTED]",
    )
  })

  test("a credential-shaped value before sentence punctuation is masked", () => {
    const v = ["Qz8kWp", "Lm3vRt", "9xYb2N", "cD4e"].join("")
    expect(errorReason(`Bearer token is ${v}.`)).toBe("Bearer token is [REDACTED].")
    expect(errorReason(`Bearer credentials for ${v}, retrying`)).not.toContain(v)
    expect(errorReason(`Bearer token, ${v}`)).not.toContain(v)
    expect(errorReason("Bearer token has expired.")).toBe("Bearer token has expired.")
  })

  test("a credential glued to the previous value by punctuation is masked too", () => {
    const a = ["PLACE", "HOLDER", "a1"].join("")
    const b = ["PLACE", "HOLDER", "b2"].join("")
    const inputs = [
      `password=${a},token: ${b}`,
      `{password=${a},api_key: ${b}}`,
      `secret=${a}"token: ${b}`,
      `pass=${a}}secret: ${b}`,
      `PWD=/x"secret: ${b}`,
      `PWD=/home/runner,password=${b}`,
      `Unexpected token=FROM,"api_key": "${b}"`,
      `unexpected token: FROM,password=${b}`,
      `PWD=/home/u: token: ${b}`,
    ]
    for (const input of inputs) {
      const out = errorReason(input, 1000)
      expect(out).not.toContain(a)
      expect(out).not.toContain(b)
    }
    // Base64 padding does not pull in the next word or the next line.
    const padded = ["QUJD", "REVG", "R0g="].join("")
    expect(errorReason(`_auth=${padded} rest of the message`, 1000)).toBe("_auth=[REDACTED] rest of the message")
    expect(errorReason(`token=${padded}\nuser: svc`, 1000)).toContain("user: svc")
  })

  test("no secret of a connection string or URL query survives, whatever its shape", () => {
    const a = ["PLACE", "HOLDER", "a1"].join("")
    const b = ["PLACE", "HOLDER", "b2"].join("")
    const cases: Array<[string, string]> = [
      [`DSN=example;PWD=${a};TOKEN=${b};Server=example`, "DSN=example;PWD=[REDACTED]"],
      [`DSN=example;TOKEN=${b};PWD=${a};Server=example`, "DSN=example;TOKEN=[REDACTED]"],
      [`PWD=${a};TOKEN=${b};Server=example`, "PWD=[REDACTED]"],
      [`TOKEN=${b};DSN=example;PWD=${a}`, "TOKEN=[REDACTED]"],
      [`Server=x;UID=svc;PWD=${a}`, "Server=x;UID=svc;PWD=[REDACTED]"],
      [`https://example.test?password=${a}&token=${b}&ssl=true`, "https://example.test?password=[REDACTED]"],
      [`https://example.test?token=${b}&password=${a}`, "https://example.test?token=[REDACTED]"],
      [`jdbc:postgresql://h/db?user=u&password=${a}&sslpassword=${b}&ssl=true`, "jdbc:postgresql://h/db?user=u&password=[REDACTED]"],
      // A leading separator, a quote, an empty field or a `k=` inside the value.
      [`password=&${a}`, "password=[REDACTED]"],
      [`PWD=;${a} retrying`, "PWD=[REDACTED] retrying"],
      [`PWD=${a}"${b};Server=y`, "PWD=[REDACTED]"],
      [`DSN=x;PWD=${a};;${b};Server=y`, "DSN=x;PWD=[REDACTED]"],
      [`password=${a};${b}=1`, "password=[REDACTED]"],
      [`DSN=x;PWD=${a};${b}=c`, "DSN=x;PWD=[REDACTED]"],
      // Spaces around a separator do not end the run.
      [`PWD = ${a};TOKEN = ${b}`, "PWD = [REDACTED]"],
      [`PWD: ${a};TOKEN: ${b}`, "PWD: [REDACTED]"],
      // Quoted and braced values end at their closing quote; the fields after them are still scanned.
      [`PWD="${a};x";TOKEN=${b}`, "PWD=[REDACTED];TOKEN=[REDACTED]"],
      [`PWD={${a};x};TOKEN=${b}`, "PWD=[REDACTED];TOKEN=[REDACTED]"],
      // An exempt value hides nothing behind a separator.
      [`PWD=/home/u;pass:${a}`, "PWD=[REDACTED]"],
      [`max_tokens=40;${a}`, "max_tokens=[REDACTED]"],
      [`unexpected token=FROM;secret:${a}`, "unexpected token=[REDACTED]"],
    ]
    for (const [input, expected] of cases) {
      const out = errorReason(input, 1000)
      expect(out).toBe(expected)
      expect(out).not.toContain("HOLDER")
    }
    // Exemptions without anything behind them still hold.
    for (const c of ["max_tokens=4096", "PWD=/home/runner", "Unexpected token: FROM; check syntax"]) expect(errorReason(c)).toBe(c)
    expectLinearTime((n) => `PWD=${a};`.repeat(n) + "x;".repeat(n), 50000)
    expectLinearTime((n) => "pwd= " + "a: ".repeat(n), 300000)
  })

  test("numbers are exempt only for count keys; npm `_auth`, PGP keys and JWTs are masked", () => {
    // Built at run time so no secret-shaped literal sits in the source: a header and
    // payload that decode to placeholders, and a placeholder signature.
    const part = (text: string) => Buffer.from(text).toString("base64url")
    const placeholderJwt = [part('{"alg":"none"}'), part('{"sub":"placeholder"}'), part("placeholder-signature")].join(".")
    expect(errorReason("token=12345678901234567890")).toBe("token=[REDACTED]")
    expect(errorReason("auth_token=123456")).toBe("auth_token=[REDACTED]")
    expect(errorReason("max_tokens: 4096 exceeded")).toBe("max_tokens: 4096 exceeded")
    expect(errorReason(`config: _auth=${Buffer.from("placeholder:placeholder").toString("base64")} rest`)).toBe("config: _auth=[REDACTED] rest")
    expect(
      errorReason(`${armour("BEGIN", "PGP PRIVATE KEY BLOCK")}\nplaceholder\n${armour("END", "PGP PRIVATE KEY BLOCK")} after`),
    ).toBe("[REDACTED] after")
    expect(errorReason(`got ${placeholderJwt} back`)).toBe("got [REDACTED] back")
  })

  test("a parser naming a token keeps its message", () => {
    for (const c of ["Parse error at line 1, column 11: Unexpected token: FROM", "Unexpected token: 'select' (expected token: identifier)"])
      expect(errorReason(c)).toBe(c)
  })

  test("masking runs over the whole message, before the cut, in linear time", () => {
    // Whitespace collapses, so a credential far into the raw text reaches the kept 200 characters.
    expect(errorReason(`connect failed:${" ".repeat(20000)}postgres://dbuser:placeholderpw@host/db`)).toBe(
      "connect failed: postgres://[REDACTED]@host/db",
    )
    expectLinearTime((n) => "a://".repeat(n), 5000)
    expectLinearTime((n) => ("a".repeat(39) + "token").repeat(n), 400)
    expectLinearTime((n) => `password${" ".repeat(n)}x`, 16000)
    expectLinearTime((n) => armour("BEGIN", "KEY").repeat(n), 1000)
  })

  test("a credential key with a prefix is masked whole", () => {
    expect(errorReason("connect failed: db_password='placeholder two words' host=db")).toBe(
      "connect failed: db_password=[REDACTED] host=db",
    )
    expect(errorReason('env: PGPASSWORD="placeholder some phrase" PGHOST=db')).toBe("env: PGPASSWORD=[REDACTED] PGHOST=db")
    expect(errorReason("snowflake_private_key: 'placeholder abc def', account: acct")).toBe(
      "snowflake_private_key: [REDACTED], account: acct",
    )
  })

  test("Databricks tokens, `Bearer:` and bare `pass`/`pw` keys are masked", () => {
    const hex = "0123456789abcdef0123456789abcdef"
    expect(errorReason(`databricks auth failed for dapi${hex}`)).toBe("databricks auth failed for dapi[REDACTED]")
    expect(errorReason("Bearer: PLACEHOLDERzz9 rejected")).toBe("Bearer: [REDACTED] rejected")
    expect(errorReason("bearer :PLACEHOLDERzz9")).toBe("bearer :[REDACTED]")
    expect(errorReason("connect failed: pass=PLACEHOLDERzz9 host=db")).toBe("connect failed: pass=[REDACTED] host=db")
    expect(errorReason("connect failed: pw=PLACEHOLDERzz9 host=db")).toBe("connect failed: pw=[REDACTED] host=db")
    expect(errorReason('{"pass": "PLACEHOLDERzz9"}')).toBe('{"pass": [REDACTED]}')
    // Only whole keys: these are not credentials.
    for (const c of ["bypass=1", "compass: north", "PWD=/home/runner"]) expect(errorReason(c)).toBe(c)
  })

  test("a git commit SHA and a parser's `token: expected` survive masking", () => {
    for (const c of [
      "merge base 3f2c1a9e0b7d4c5a6f8e9d0c1b2a3f4e5d6c7b8a not found",
      "commit 3F2C1A9E0B7D4C5A6F8E9D0C1B2A3F4E5D6C7B8A is not an ancestor",
      "column token: expected string, got int",
      "column token: found int",
    ])
      expect(errorReason(c)).toBe(c)
    // Other hex lengths are still opaque blobs, and a real token value is masked.
    expect(errorReason(`digest ${"ab".repeat(16)} and ${"ab".repeat(21)}`)).toBe("digest [REDACTED] and [REDACTED]")
    expect(errorReason("token: PLACEHOLDERzz9")).toBe("token: [REDACTED]")
  })

  test("a URL whose userinfo is longer than the bounded pass is redacted whole, in linear time", () => {
    const secret = ["PLACE", "HOLDER"].join("") + "x".repeat(300)
    const out = errorReason(`connect failed: postgres://u:${secret}@db.example/x tail`, 2000)
    expect(out).toBe("connect failed: postgres://[REDACTED] tail")
    // A URL the bounded pass handled, or one without userinfo, is unchanged by the second pass.
    expect(errorReason("postgres://u:pw@db.example/x")).toBe("postgres://[REDACTED]@db.example/x")
    expect(errorReason("see https://docs.example/a/b")).toBe("see https://docs.example/a/b")
    expectLinearTime((n) => `x://${"a".repeat(n)}@${"b".repeat(n)} ${"y://".repeat(n / 25)}`, 500000)
  })

  test("`Basic`/`Bearer` mask any value that is not a diagnostic word", () => {
    const tok = ["PLACE", "HOLDER", "zz9"].join("")
    const P = ["PLACE", "HOLDER"].join("")
    for (const c of [
      "basic authentication is not enabled",
      "BASIC CREDENTIALS rejected",
      "Basic Authentication",
      "Bearer authentication failed",
      "bearer token missing",
      "Bearer TOKEN expired",
      'WWW-Authenticate: Bearer realm="api"',
      "invalid Bearer token.",
      "expected Bearer but got Basic",
      "request rejected: no Bearer present in request",
      "Missing Bearer prefix on header",
      "Bearer is not supported by this endpoint",
      "sql parser error: Expected: ), found: Basic",
    ])
      expect(errorReason(c)).toBe(c)
    // Basic: masked whatever the value decodes to, or whether it decodes at all.
    for (const value of [
      btoa(["user", "pass"].join(":")),
      btoa("user:p\xe4ss9"), // a Latin-1 password
      tok, // a raw token
      btoa(tok), // base64 without a `:`
      btoa("u:" + P + "z").replace(/=/g, "%3D"), // URL-encoded padding
      btoa("u:" + tok + "a").slice(0, 17), // truncated
      btoa("u:" + tok + "??>").replace(/\+/g, "-").replace(/\//g, "_"),
    ])
      expect(errorReason(`Basic ${value} rejected`)).toBe("Basic [REDACTED] rejected")
    // Bearer: a short or all-letter token is still a token, in any case.
    for (const value of [["abcd", "efgh", "ijkl", "mnop"].join(""), `ab%2Bcd${P}xyz`, `ab:cd${P}xyz`, "ab12cd", `token=${tok}`])
      expect(errorReason(`Bearer ${value} rejected`)).toBe("Bearer [REDACTED] rejected")
    expect(errorReason(`bEaReR ${tok} x`)).toBe("bEaReR [REDACTED] x")
    expect(errorReason(`bearer '${tok}' sent`)).toBe("bearer '[REDACTED]' sent")
    expect(errorReason(`Bearer: ${tok}`)).toBe("Bearer: [REDACTED]")
    expect(errorReason(`Bearer ${tok}, Basic ${btoa("u:" + P)}`)).toBe("Bearer [REDACTED], Basic [REDACTED]")
    expect(errorReason(`Authorization: Basic ${btoa("u:" + tok)}`)).toBe("Authorization: [REDACTED]")
    expect(errorReason(`Authorization: Bearer ${tok}`)).toBe("Authorization: [REDACTED]")
    // After a naming word, the next word is checked too.
    expect(errorReason(`Bearer token ${tok} rejected`)).toBe("Bearer token [REDACTED] rejected")
    expect(errorReason(`Bearer tokens ${tok}`)).toBe("Bearer tokens [REDACTED]")
    expect(errorReason(`Basic auth ${btoa("u:" + tok)}`)).toBe("Basic auth [REDACTED]")
    expect(errorReason(`Basic credentials '${tok}'`)).toBe("Basic credentials '[REDACTED]'")
    for (const c of ["Bearer token missing", "Bearer auth required", "Bearer authorization syntax error", "Basic credentials rejected"])
      expect(errorReason(c)).toBe(c)
    // A credential-shaped word (20+ characters, a digit, mixed case) after up to
    // three listed words is masked. A shorter value after listed words
    // (`Bearer token is <short>`) is a known limit.
    const shaped = ["Qz8k", "WpLm", "3vXa", "Rt7y", "Hn2b", "Uc5d"].join("")
    for (const lead of ["Bearer token is", "Bearer auth token", "Bearer credentials for", "Bearer token value", "Bearer token token"])
      expect(errorReason(`${lead} ${shaped} rejected`)).toBe(`${lead} [REDACTED] rejected`)
    expect(errorReason(`Bearer token ${tok} rejected`)).toBe("Bearer token [REDACTED] rejected")
    expect(errorReason(`Basic auth ${btoa("u:" + tok)}`)).toBe("Basic auth [REDACTED]")
    // `:` before the value: masked unless listed; `,`/`;`: masked when credential-shaped.
    expect(errorReason(`Basic auth: ${btoa("u:" + tok)}`)).toBe("Basic auth: [REDACTED]")
    expect(errorReason(`Bearer token, ${shaped}`)).toBe("Bearer token, [REDACTED]")
    expect(errorReason(`Bearer token;${shaped}`)).toBe("Bearer token;[REDACTED]")
    // Realistic diagnostics stay readable.
    for (const c of [
      "Bearer token has expired",
      "Bearer token was rejected by the server",
      "Basic auth must be enabled",
      "Bearer tokens are not supported",
      "Bearer token signature could not be verified",
      "Bearer token audience does not match",
      "Basic auth required for acct.us-east-1.snowflakecomputing.com",
      "Bearer token expired; ErrorCode=AADSTS700082",
      "Bearer token expired for SnowflakeConnector",
      "Bearer token from OAuth2Provider rejected",
      "Bearer auth failed with HTTP/1.1 401 Unauthorized",
      "Bearer token rejected: ORA-01017: invalid",
      "Basic auth, then OAuth fallback failed",
    ])
      expect(errorReason(c)).toBe(c)
  })

  test("a failed data.diff records a fixed reason, never the driver's message", async () => {
    await withManifest(async (manifestPath) => {
      spy = spyOn(Dispatcher, "call").mockImplementation((async (method: string) =>
        method === "data.diff"
          ? { success: false, error: 'SQL execution failed for task t1: invalid input syntax for type integer: "jane@example.invalid"' }
          : { success: true, data: {} }) as any)
      const runner = createDispatcherRunner({ manifestPath })
      expect(await runner.dataDiff!(BASE, HEAD, ["id"])).toBeNull()
      const { log } = await captureLog(async () => runner.dataDiff!(BASE, HEAD, ["id"]))
      expect(runner.failures!()).toEqual([
        { method: "dataDiff", reason: engineFailed("dataDiff", "query"), count: 2, category: "engine_error" },
      ])
      const env = buildEnvelope({ findings: [], tier: "full", mode: "gate", engineErrors: runner.failures!() })
      expect(renderSummary(env) + JSON.stringify(env)).not.toContain("jane")
      // The job log has the category, check and class, never the driver's
      // message: it can quote warehouse row values.
      expect(log).toContain("altimate review: engine_error check=dataDiff: query error;")
      expect(log).not.toContain("jane")
    })
  })

  test("no warehouse or driver configured is a skip, not an engine error", async () => {
    for (const error of [
      "SQL execution failed for task t1: Error: No default warehouse configured.",
      "SQL execution failed for task t1: Error: Snowflake driver not installed.\nInstall it with the warehouse_install_driver tool",
      "Cannot find module 'snowflake-sdk' from '/app/drivers/snowflake.js'",
      "Cannot find package '@altimateai/drivers/postgres' imported from /app/registry.js",
    ])
      await withManifest(async (manifestPath) => {
        spy?.mockRestore()
        spy = spyOn(Dispatcher, "call").mockImplementation((async (method: string) =>
          method === "data.diff" ? { success: false, error } : { success: true, data: {} }) as any)
        const runner = createDispatcherRunner({ manifestPath })
        expect(await runner.dataDiff!(BASE, HEAD, ["id"])).toBeNull()
        expect(runner.failures!()).toEqual([])
      })
  })

  test("a missing module that is not a warehouse driver is an engine error, not a skip", async () => {
    await withManifest(async (manifestPath) => {
      spy?.mockRestore()
      spy = spyOn(Dispatcher, "call").mockImplementation((async (method: string) =>
        method === "data.diff" ? { success: false, error: "Cannot find module './diff-helpers' from '/app/data/diff.js'" } : { success: true, data: {} }) as any)
      const runner = createDispatcherRunner({ manifestPath })
      expect(await runner.dataDiff!(BASE, HEAD, ["id"])).toBeNull()
      expect(runner.failures!().map((f) => f.method)).toEqual(["dataDiff"])
    })
  })

  test("an engine answer with non-object data is an engine error, not a clean result", async () => {
    const env = await runWithCore(
      (method) => (method.startsWith("altimate_core.") ? { success: true, data: "garbage" } : undefined),
      ["sql_quality"],
    )
    expect(env.engineErrors?.some((e) => e.method === "check" && e.reason === engineFailed("check"))).toBe(true)
    expect(env.idealVerdict).not.toBe("APPROVE")
  })

  test("the AI lane's reason is shown as the fixed text the lane recorded", () => {
    const env = buildEnvelope({
      findings: [],
      tier: "lite",
      mode: "gate",
      ai: { state: "error", reason: "the model request failed. See the job log for details." },
    })
    expect(renderSummary(env)).toContain("Advisory AI review failed: the model request failed. See the job log for details.")
  })

  test("a connection that is not found is a skip only when no warehouse was named", async () => {
    const error = 'SQL execution failed for task t1: Error: Connection "prod_typo" not found. Available: ci'
    for (const [warehouse, failures] of [
      [undefined, []],
      ["prod_typo", [{ method: "dataDiff", reason: engineFailed("dataDiff", "connection"), count: 1, category: "engine_error" }]],
    ] as const)
      await withManifest(async (manifestPath) => {
        spy?.mockRestore()
        spy = spyOn(Dispatcher, "call").mockImplementation((async (method: string) =>
          method === "data.diff" ? { success: false, error } : { success: true, data: {} }) as any)
        const runner = createDispatcherRunner({ manifestPath })
        expect(await runner.dataDiff!(BASE, HEAD, ["id"], warehouse)).toBeNull()
        expect(runner.failures!()).toEqual(failures as any)
      })
  })

  test("reasons render as code spans, so a quoted mention or comment marker is inert", () => {
    const env = buildEnvelope({
      findings: [],
      tier: "full",
      mode: "gate",
      engineErrors: [{ method: "check", reason: "failed near @octocat <!-- x", count: 1 }],
      scope: { unverified: [{ path: "models/m.sql", reason: "boom `@octocat`", kind: "failed" }] },
    })
    const summary = renderSummary(env)
    // An engine error shows its check and count only; a reason is a code span.
    expect(summary).toContain("Engine checks that failed and did not run: `check` ×1. See the job log for details.")
    expect(summary).not.toContain("failed near")
    // One code span; the reason's own backticks are dropped, so nothing in it can close the span.
    expect(summary).toContain("not fully verified — `boom @octocat`")
  })
})

describe("Python models and the SQL PII check", () => {
  const py = "def model(dbt, session):\n    return dbt.ref('a')\n"
  test("core's SQL PII parser abstains on Python source", async () => {
    await using tmp = await tmpdir()
    const runner = createDispatcherRunner({ manifestPath: path.join(tmp.path, "missing.json") })
    expect((await runner.detectPii(py, "snowflake")).abstained).toBe(true)
  })
  // Real engine: re-register its handlers in case another file called `Dispatcher.reset()`.
  const realCore = async () => {
    ;(await import("../../src/altimate/native/altimate-core")).registerAll()
    ;(await import("../../src/altimate/native/sql/register")).registerAllSql()
  }

  test("the PII check parses in the project's dialect", async () => {
    await realCore()
    await using tmp = await tmpdir()
    const runner = createDispatcherRunner({ manifestPath: path.join(tmp.path, "missing.json") })
    const res = await runner.detectPii("select v:customer.email::string as email, id from orders", "snowflake")
    expect(res.abstained).toBe(false)
  })

  test("a Python model with quotes and line continuations in it records no engine error", async () => {
    await realCore()
    await using tmp = await tmpdir()
    const manifestPath = path.join(tmp.path, "manifest.json")
    writeFileSync(manifestPath, JSON.stringify({ metadata: { adapter_type: "snowflake" }, nodes: {}, sources: {} }))
    const before = "# it's the events model\ndef model(dbt, session):\n    return dbt.ref('orders')\n"
    const after = "# it's the events model\ndef model(dbt, session):\n    # don't touch\n    x = 1 + \\\n        2\n    return dbt.ref('orders')\n"
    const env = await runReview({
      changedFiles: [{ path: "models/events.py", status: "modified" as const, diff: "-    return 1\n+    return 2\n" }],
      config: { ...DEFAULT_REVIEW_CONFIG, dialect: "snowflake" },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: createDispatcherRunner({ manifestPath }),
      getContent: async (_f, side) => (side === "old" ? before : after),
      scope: ACTION_SCOPE,
    })
    expect(env.engineErrors).toBeUndefined()
    // Only the equivalence the engine could not decide is listed (abstained,
    // which does not hold back approval).
    expect(env.scope?.unverified).toEqual([
      {
        path: "models/events.py",
        reason: "equivalence could not be proven (no schema or unsupported SQL); verify with a data-diff",
        kind: "abstained",
      },
    ])
  }, 30000)

  test("a changed Python model is not marked not-fully-verified for it", async () => {
    const env = await runReview({
      changedFiles: [{ path: "models/p.py", status: "modified" as const, diff: "-    return 1\n+    return dbt.ref('a')\n" }],
      config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["sql_quality"] },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: fake({
        async detectPii() {
          return { columns: [], abstained: true }
        },
      }),
      getContent: async () => py,
    })
    expect(env.scope?.unverified).toBeUndefined()
    expect(env.verdict).toBe("APPROVE")
  })
})

describe("SQL the engine cannot parse does not hold back approval", () => {
  // Shapes core's parsers reject in one check or another; the model itself is unchanged
  // but for whitespace, so nothing else can find anything.
  const SHAPES: Array<[string, string, boolean]> = [
    ["duckdb", "select id, amount from read_parquet('s3://bucket/orders/*.parquet')", true],
    ["duckdb", "select id, [x * 2 for x in xs] as xs2 from main.t", true],
    ["duckdb", "pivot main.sales on month using sum(amount) group by region", true],
    ["databricks", "select id from cat.sch.t version as of 3", true],
    ["databricks", "select id, replace(note, '\\'', '') as note from cat.sch.orders", true],
    ["snowflake", "select id, replace(note, '\\'', '') as note from raw.orders", true],
    // These two also draw an unrelated core suggestion, so they comment for that alone.
    ["databricks", "select id, payload:status as status from cat.sch.t", false],
    ["snowflake", "select id, coalesce(status, '--') as status from raw.orders", false],
  ]
  test("each is listed, its check left unverified, and the verdict is what the findings alone give", async () => {
    ;(await import("../../src/altimate/native/altimate-core")).registerAll()
    ;(await import("../../src/altimate/native/sql/register")).registerAllSql()
    await using tmp = await tmpdir()
    for (const [dialect, sql, approves] of SHAPES) {
      const manifestPath = path.join(tmp.path, `${dialect}.json`)
      writeFileSync(
        manifestPath,
        JSON.stringify({
          metadata: { adapter_type: dialect },
          nodes: { "model.demo.m": { resource_type: "model", name: "m", original_file_path: "models/m.sql", depends_on: { nodes: [] }, columns: {} } },
          sources: {},
        }),
      )
      const before = `${sql}\n\n`
      const read = async (_f: string, side: "old" | "new") => (side === "old" ? before : sql)
      const env = await runReview({
        changedFiles: [{ path: "models/m.sql", status: "modified" as const, diff: `-${before}\n+${sql}\n` }],
        config: { ...DEFAULT_REVIEW_CONFIG, dialect },
        rubric: DEFAULT_RUBRIC,
        mode: "gate",
        runner: createDispatcherRunner({ manifestPath }),
        getContent: read,
        getCompiled: read,
        scope: ACTION_SCOPE,
      })
      const label = `${dialect}: ${sql}`
      expect(env.engineErrors, label).toBeUndefined()
      expect(env.scope?.unverified?.some((u) => u.kind === "abstained"), label).toBe(true)
      expect(env.scope?.unverified?.every((u) => u.kind === "abstained"), label).toBe(true)
      expect(env.idealVerdict, label).toBe(computeIdealVerdict(env.findings, DEFAULT_RUBRIC))
      if (approves) expect(env.idealVerdict, label).toBe("APPROVE")
    }
  }, 60000)
})

// The fake `git` is a POSIX shell script.
describe.skipIf(process.platform === "win32")("network fetches of the target branch are bounded", () => {
  test("a fetch that hangs times out and falls through to 'not available'", async () => {
    await using tmp = await tmpdir({ git: true })
    await using bin = await tmpdir()
    const realGit = execFileSync("which", ["git"]).toString().trim()
    // A duration no other process on the host uses, so the scan below finds only this test's sleep.
    const marker = `23.${process.pid % 1000}${Math.floor(Math.random() * 1000)}`
    // A `git` whose network fetch never returns; everything else is real git.
    writeFileSync(
      path.join(bin.path, "git"),
      // The fetch leaves a child of its own, as git's remote helper does.
      `#!/bin/sh\nif [ "$1" = fetch ]; then sleep ${marker} & wait; fi\nexec "${realGit}" "$@"\n`,
    )
    chmodSync(path.join(bin.path, "git"), 0o755)
    execFileSync("git", ["remote", "add", "origin", "https://example.invalid/repo.git"], { cwd: tmp.path })
    const savedPath = process.env.PATH
    process.env.PATH = `${bin.path}${path.delimiter}${savedPath}`
    const started = Date.now()
    try {
      await expect(
        resolveReviewBase({ cwd: tmp.path, env: { GITHUB_BASE_REF: "release" }, fetchTimeoutMs: 300 }),
      ).rejects.toThrow(/not available locally \(git fetch timed out after 0\.3 s\)/)
    } finally {
      process.env.PATH = savedPath
    }
    expect(Date.now() - started).toBeLessThan(5000)
    // The whole fetch was killed, its child included.
    await new Promise((resolve) => setTimeout(resolve, 200))
    const left = execFileSync("ps", ["-axo", "command"]).toString().split("\n").filter((l) => l.trim() === `sleep ${marker}`)
    expect(left).toEqual([])
  }, 10000)

  test("a Ctrl-C while fetching leaves no fetch running", async () => {
    await using tmp = await tmpdir({ git: true })
    await using bin = await tmpdir()
    const realGit = execFileSync("which", ["git"]).toString().trim()
    const marker = `24.${process.pid % 1000}${Math.floor(Math.random() * 1000)}`
    writeFileSync(path.join(bin.path, "git"), `#!/bin/sh\nif [ "$1" = fetch ]; then sleep ${marker} & wait; fi\nexec "${realGit}" "$@"\n`)
    chmodSync(path.join(bin.path, "git"), 0o755)
    execFileSync("git", ["remote", "add", "origin", "https://example.invalid/repo.git"], { cwd: tmp.path })
    const script = path.join(bin.path, "fetch.ts")
    const gitModule = path.join(import.meta.dir, "../../src/altimate/review/git.ts")
    writeFileSync(
      script,
      `const { resolveHeadRef } = await import(${JSON.stringify(gitModule)})\n` +
        `await resolveHeadRef("origin/feature", ${JSON.stringify(tmp.path)}, 60000).catch(() => {})\n`,
    )
    const child = Bun.spawn([process.execPath, script], {
      env: { ...process.env, PATH: `${bin.path}${path.delimiter}${process.env.PATH}` },
      stdout: "ignore",
      stderr: "ignore",
    })
    const running = () =>
      execFileSync("ps", ["-axo", "command"]).toString().split("\n").filter((l) => l.trim() === `sleep ${marker}`).length
    try {
      for (let i = 0; i < 100 && running() === 0; i++) await new Promise((resolve) => setTimeout(resolve, 50))
      expect(running()).toBe(1)
      child.kill("SIGINT")
      await child.exited
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(running()).toBe(0)
    } finally {
      // A failed assertion must not leave the child or its fetch running.
      child.kill("SIGKILL")
      try {
        execFileSync("pkill", ["-f", `sleep ${marker}`])
      } catch {
        // Nothing left to kill.
      }
    }
  }, 20000)

  test("with another SIGINT handler installed, an interrupted fetch still settles", async () => {
    await using tmp = await tmpdir({ git: true })
    await using bin = await tmpdir()
    const realGit = execFileSync("which", ["git"]).toString().trim()
    const marker = `25.${process.pid % 1000}${Math.floor(Math.random() * 1000)}`
    writeFileSync(path.join(bin.path, "git"), `#!/bin/sh\nif [ "$1" = fetch ]; then sleep ${marker} & wait; fi\nexec "${realGit}" "$@"\n`)
    chmodSync(path.join(bin.path, "git"), 0o755)
    execFileSync("git", ["remote", "add", "origin", "https://example.invalid/repo.git"], { cwd: tmp.path })
    const running = () =>
      execFileSync("ps", ["-axo", "command"]).toString().split("\n").filter((l) => l.trim() === `sleep ${marker}`).length
    // The host's own handler keeps the process alive, so the fetch must settle by itself.
    const host = () => {}
    // Other modules loaded in the same test process may have their own SIGINT handlers (one
    // exits the process): set them aside so the emitted signal reaches only this test's.
    const others = process.listeners("SIGINT")
    for (const l of others) process.removeListener("SIGINT", l)
    process.on("SIGINT", host)
    const savedPath = process.env.PATH
    process.env.PATH = `${bin.path}${path.delimiter}${savedPath}`
    let pending: Promise<{ result: unknown; log: string }> | undefined
    try {
      pending = captureLog(() => resolveHeadRef("origin/feature", tmp.path, 60000).catch((e: Error) => e))
      for (let i = 0; i < 100 && running() === 0; i++) await new Promise((resolve) => setTimeout(resolve, 50))
      expect(running()).toBe(1)
      process.emit("SIGINT", "SIGINT")
      const { result: err, log } = await pending
      expect(String((err as Error).message)).toContain("git fetch failed; see the job log for details")
      expect(log).toContain("git fetch interrupted by SIGINT")
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(running()).toBe(0)
      expect(process.listenerCount("SIGINT")).toBe(1)
    } finally {
      // A failed assertion must not leave the fetch pending or its sleep running:
      // interrupt it (a no-op once it settled), wait for it, then kill leftovers.
      process.emit("SIGINT", "SIGINT")
      await pending?.catch(() => undefined)
      try {
        execFileSync("pkill", ["-f", `sleep ${marker}`])
      } catch {
        // Nothing left to kill.
      }
      process.env.PATH = savedPath
      process.removeListener("SIGINT", host)
      for (const l of others) process.on("SIGINT", l)
    }
  }, 20000)

  test("a timeout while deepening the head is reported, not swallowed", async () => {
    await using origin = await tmpdir({ git: true })
    await using clone = await tmpdir()
    await using bin = await tmpdir()
    const g = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "commit.gpgsign=false", ...a], { cwd }).toString().trim()
    const main = g(origin.path, "rev-parse", "--abbrev-ref", "HEAD")
    g(origin.path, "checkout", "-q", "-b", "pr")
    for (const n of [1, 2]) {
      writeFileSync(path.join(origin.path, `f${n}.sql`), `select ${n}\n`)
      g(origin.path, "add", "-A")
      g(origin.path, "commit", "-qm", `pr ${n}`)
    }
    // A depth-1 clone of the PR head: no merge-base until the head's history is fetched.
    execFileSync("git", ["clone", "-q", "--depth", "1", "--branch", "pr", `file://${origin.path}`, clone.path])
    const realGit = execFileSync("which", ["git"]).toString().trim()
    // Only the head deepen (its last argument is the head's 40-character SHA) stalls.
    writeFileSync(
      path.join(bin.path, "git"),
      `#!/bin/sh\nif [ "$1" = fetch ]; then eval last=\\\${$#}; if [ \${#last} -eq 40 ]; then exec sleep 20; fi; fi\nexec "${realGit}" "$@"\n`,
    )
    chmodSync(path.join(bin.path, "git"), 0o755)
    const savedPath = process.env.PATH
    process.env.PATH = `${bin.path}${path.delimiter}${savedPath}`
    try {
      await expect(
        resolveReviewBase({ cwd: clone.path, env: { GITHUB_BASE_REF: main }, fetchTimeoutMs: 500 }),
      ).rejects.toThrow(/not available locally \(git fetch timed out after 0\.5 s\)/)
    } finally {
      process.env.PATH = savedPath
    }
  }, 20000)

  test("SIGINT while deepening the head stops the deepen loop", async () => {
    await using origin = await tmpdir({ git: true })
    await using clone = await tmpdir()
    await using bin = await tmpdir()
    const g = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "commit.gpgsign=false", ...a], { cwd }).toString().trim()
    const main = g(origin.path, "rev-parse", "--abbrev-ref", "HEAD")
    g(origin.path, "checkout", "-q", "-b", "pr")
    for (const n of [1, 2]) {
      writeFileSync(path.join(origin.path, `f${n}.sql`), `select ${n}\n`)
      g(origin.path, "add", "-A")
      g(origin.path, "commit", "-qm", `pr ${n}`)
    }
    execFileSync("git", ["clone", "-q", "--depth", "1", "--branch", "pr", `file://${origin.path}`, clone.path])
    const realGit = execFileSync("which", ["git"]).toString().trim()
    const calls = path.join(bin.path, "fetches.log")
    const marker = `26.${process.pid % 1000}${Math.floor(Math.random() * 1000)}`
    // Every fetch is logged; the head deepen (last argument: the head's SHA) stalls.
    writeFileSync(
      path.join(bin.path, "git"),
      `#!/bin/sh\nif [ "$1" = fetch ]; then eval last=\\\${$#}; echo "$last" >> "${calls}"; if [ \${#last} -eq 40 ]; then sleep ${marker} & wait; exit 1; fi; fi\nexec "${realGit}" "$@"\n`,
    )
    chmodSync(path.join(bin.path, "git"), 0o755)
    const running = () =>
      execFileSync("ps", ["-axo", "command"]).toString().split("\n").filter((l) => l.trim() === `sleep ${marker}`).length
    // The host's own handler keeps the process alive, so only the rejection can stop the loop.
    const host = () => {}
    // Other modules loaded in the same test process may have their own SIGINT handlers (one
    // exits the process): set them aside so the emitted signal reaches only this test's.
    const others = process.listeners("SIGINT")
    for (const l of others) process.removeListener("SIGINT", l)
    process.on("SIGINT", host)
    const savedPath = process.env.PATH
    process.env.PATH = `${bin.path}${path.delimiter}${savedPath}`
    let pending: Promise<unknown> | undefined
    try {
      pending = resolveReviewBase({ cwd: clone.path, env: { GITHUB_BASE_REF: main }, fetchTimeoutMs: 15000 }).catch(
        (e: Error) => e,
      )
      for (let i = 0; i < 100 && running() === 0; i++) await new Promise((resolve) => setTimeout(resolve, 50))
      expect(running()).toBe(1)
      process.emit("SIGINT", "SIGINT")
      const err = await pending
      expect(err).toBeInstanceOf(FetchInterrupted)
      expect((err as Error).message).toBe("git fetch interrupted by SIGINT")
      await new Promise((resolve) => setTimeout(resolve, 300))
      // The interrupted head deepen was the last fetch: no further depth was tried.
      const lines = readFileSync(calls, "utf8").trim().split("\n")
      expect(lines.at(-1)).toHaveLength(40)
      expect(lines.filter((l) => l.length === 40)).toHaveLength(1)
    } finally {
      process.emit("SIGINT", "SIGINT")
      await pending
      try {
        execFileSync("pkill", ["-f", `sleep ${marker}`])
      } catch {
        // Nothing left to kill.
      }
      process.env.PATH = savedPath
      process.removeListener("SIGINT", host)
      for (const l of others) process.on("SIGINT", l)
    }
  }, 20000)

  test("a long fetch error is logged by its fatal line, else its last complete line", async () => {
    await using tmp = await tmpdir({ git: true })
    await using bin = await tmpdir()
    const realGit = execFileSync("which", ["git"]).toString().trim()
    execFileSync("git", ["remote", "add", "origin", "https://example.invalid/repo.git"], { cwd: tmp.path })
    const savedPath = process.env.PATH
    process.env.PATH = `${bin.path}${path.delimiter}${savedPath}`
    try {
      for (const [tail, expected] of [
        ['echo "fatal: placeholder: Permission denied" >&2; echo "hint: check access" >&2', "fatal: placeholder: Permission denied"],
        ['echo "error: placeholder last complete line" >&2', "error: placeholder last complete line"],
      ]) {
        // Over 4 KB of progress first, so the kept tail starts mid-line.
        writeFileSync(
          path.join(bin.path, "git"),
          `#!/bin/sh\nif [ "$1" = fetch ]; then i=0; while [ $i -lt 300 ]; do echo "remote: placeholder progress line $i" >&2; i=$((i+1)); done; ${tail}; exit 128; fi\nexec "${realGit}" "$@"\n`,
        )
        chmodSync(path.join(bin.path, "git"), 0o755)
        const { result: err, log } = await captureLog(() =>
          resolveReviewBase({ cwd: tmp.path, env: { GITHUB_BASE_REF: "release" } }).catch((e: Error) => e),
        )
        // The error says what failed; git's line is in the job log.
        expect(String((err as Error).message)).toContain(
          "not available locally (git fetch failed with exit code 128; see the job log for details)",
        )
        expect(log).toContain(`altimate review: git_fetch_failed code=128: ${expected}`)
      }
    } finally {
      process.env.PATH = savedPath
    }
  }, 20000)

  test("a fetch that fails says what failed, and the job log says why (git's fatal line)", async () => {
    await using tmp = await tmpdir({ git: true })
    execFileSync("git", ["remote", "add", "origin", path.join(tmp.path, "no-such-remote")], { cwd: tmp.path })
    const { result: err, log } = await captureLog(() =>
      resolveReviewBase({ cwd: tmp.path, env: { GITHUB_BASE_REF: "release" } }).catch((e: Error) => e),
    )
    expect(String((err as Error).message)).toMatch(/not available locally \(git fetch failed with exit code \d+; see the job log for details\)/)
    expect(log).toMatch(/altimate review: git_fetch_failed code=\d+: fatal: .*does not appear to be a git repository/)
  }, 20000)
})
