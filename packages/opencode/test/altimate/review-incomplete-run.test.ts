import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { chmodSync, mkdirSync, writeFileSync } from "node:fs"
import { execFileSync } from "node:child_process"
import path from "node:path"
import { runReview, type ReviewRunner } from "../../src/altimate/review/orchestrate"
import { DEFAULT_REVIEW_CONFIG } from "../../src/altimate/review/config"
import { DEFAULT_RUBRIC } from "../../src/altimate/review/rubric"
import { createDispatcherRunner, isParseFailure } from "../../src/altimate/review/runner"
import { Dispatcher } from "../../src/altimate/native"
import { buildEnvelope, errorReason, type VerdictEnvelope } from "../../src/altimate/review/verdict"
import { coverageNotes, renderSummary } from "../../src/altimate/review/format"
import {
  markerCapabilities,
  postGitHubReview,
  runCapabilities,
  runCompleted,
  type GitHubClient,
} from "../../src/altimate/review/post-github"
import { resolveReviewBase } from "../../src/altimate/review/git"
import { reviewPullRequest } from "../../src/altimate/review/run"
import { tmpdir } from "../fixture/fixture"

/**
 * A partial run is never a complete one: a check that could not parse, an
 * unreadable model, or a run over part of the PR never clears an earlier block,
 * nor does a run that had less to check with (no manifest, no compiled base, a
 * stale build) than the run that posted the block; reasons never leak secrets.
 */

let spy: ReturnType<typeof spyOn> | undefined
afterEach(() => {
  spy?.mockRestore()
  spy = undefined
})

const BLOCK = "🛑 Changes requested — 1 critical (full tier)\n\n<!-- altimate-code-review:verdict -->"
const target = { token: "t", owner: "o", repo: "r", prNumber: 7 }
/** The standard GitHub Action run: base from the PR event, on the PR head. */
const ACTION_SCOPE = { headSha: "abc", baseSource: "github_event" as const, baseSha: "mb0" }

function fakeClient(reviews: any[], prBaseSha = "base0", prHead = "abc") {
  const calls: Record<string, any[]> = { createReview: [], dismissReview: [] }
  const client: any = {
    async paginate(fn: any) {
      return fn === client.rest.pulls.listReviews ? reviews : []
    },
    rest: {
      issues: {
        listComments() {},
        async createComment() {
          return { data: { id: 1 } }
        },
        async updateComment() {
          return { data: { id: 1 } }
        },
      },
      pulls: {
        listReviewComments() {},
        listReviews() {},
        listFiles() {},
        async get() {
          return { data: { head: { sha: prHead }, base: { sha: prBaseSha }, merge_commit_sha: null } }
        },
        async createReview(a: any) {
          calls.createReview.push(a)
          return { data: { id: 99 } }
        },
        async dismissReview(a: any) {
          calls.dismissReview.push(a)
          return { data: {} }
        },
      },
    },
  }
  return { client: client as GitHubClient, calls }
}
const blocking = (id: number, body = BLOCK) => ({ id, body, state: "CHANGES_REQUESTED", user: { type: "Bot" } })

/** Dismissed review ids when `env` is posted over one earlier blocking review. */
async function dismissedAfter(env: VerdictEnvelope, prBaseSha?: string, review = blocking(11)) {
  const { client, calls } = fakeClient([review], prBaseSha, env.scope?.headSha === undefined ? "abc" : String(env.scope.headSha))
  await postGitHubReview(env, target, client)
  return calls.dismissReview.map((c) => c.review_id)
}

const clean = (scope: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  buildEnvelope({ findings: [], tier: "lite", mode: "gate", scope, ...extra })

describe("the standard Action shape still clears its own block", () => {
  test("a clean, complete run on the PR head with the PR-target base dismisses", async () => {
    expect(await dismissedAfter(clean(ACTION_SCOPE))).toEqual([11])
  })
})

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

describe("a base-only parse failure outside check() is an abstention, not a clean pass", () => {
  test("structural_diff cannot parse the base while check succeeds: not APPROVE, nothing dismissed", async () => {
    const env = await runWithCore(
      (method) => (method === "altimate_core.structural_diff" ? { success: false, error: PARSE } : undefined),
      ["dbt_patterns"],
    )
    expect(env.engineErrors).toBeUndefined()
    expect(env.scope?.unverified).toContainEqual({
      path: "models/m.sql",
      reason: "the structural diff check could not parse the SQL",
      kind: "abstained",
    })
    expect(env.idealVerdict).not.toBe("APPROVE")
    expect(await dismissedAfter(env)).toEqual([])
  })

  test("dbt_config_diff cannot parse the base while check succeeds: not APPROVE, nothing dismissed", async () => {
    const env = await runWithCore(
      (method) => (method === "altimate_core.dbt_config_diff" ? { success: false, error: PARSE } : undefined),
      ["dbt_patterns"],
    )
    expect(env.scope?.unverified).toContainEqual({
      path: "models/m.sql",
      reason: "the dbt config diff check could not parse the SQL",
      kind: "abstained",
    })
    expect(env.idealVerdict).not.toBe("APPROVE")
    expect(await dismissedAfter(env)).toEqual([])
  })

  test("core's column-lineage parse error (reported in `errors`) on the base is an abstention", async () => {
    const env = await runWithCore((method, params) => {
      if (method !== "altimate_core.column_lineage") return undefined
      return params.sql === BASE
        ? { success: true, data: { column_lineage: [], errors: ["Parse error: Parse error at line 1, column 11: Unexpected token: Comma"] } }
        : { success: true, data: { column_lineage: [{ source: "t.id", target: "id" }], errors: [] } }
    }, ["sql_quality"])
    expect(env.scope?.unverified).toContainEqual({
      path: "models/m.sql",
      reason: "the column lineage check could not parse the SQL",
      kind: "abstained",
    })
    expect(env.idealVerdict).not.toBe("APPROVE")
  })

  test("errors that only look like parse errors are engine faults", async () => {
    expect(isParseFailure("expected 2 arguments, got 1")).toBe(false)
    expect(isParseFailure("JSON Parse error: Unexpected token <")).toBe(false)
    const env = await runWithCore(
      (method) =>
        method === "altimate_core.structural_diff" ? { success: false, error: "expected 2 arguments, got 1" } : undefined,
      ["dbt_patterns"],
    )
    expect(env.engineErrors).toEqual([{ method: "structuralDiff", reason: "expected 2 arguments, got 1", count: 1 }])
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
    expect(env.findings.filter((f) => f.category === "lineage_breakage")).toEqual([])
    // Nor as "no column removed": the check did not run.
    expect(env.scope?.unverified).toEqual([
      { path: "models/m.sql", reason: "the column lineage check could not resolve the head's output columns", kind: "abstained" },
    ])
    expect(env.idealVerdict).not.toBe("APPROVE")
  })

  for (const [method, reviewers, label] of [
    ["altimate_core.source_filters", ["semantic_change"], "source filter"],
    ["altimate_core.equivalence", ["semantic_change"], "equivalence"],
    ["altimate_core.metadata", ["sql_quality"], "complexity"],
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
      expect(env.engineErrors).toBeUndefined()
      expect(env.scope?.unverified).toContainEqual({
        path: "models/m.sql",
        reason: `the ${label} check could not parse the SQL`,
        kind: "abstained",
      })
      expect(env.idealVerdict).not.toBe("APPROVE")
    })
  }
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

  test("the base side resolves to undefined: failed, not APPROVE, nothing dismissed", async () => {
    // The diff fallback cannot see this inline removal; with both sides it is found.
    const read = await run("modified", async (_f, side) => doc(side === "old" ? "[unique]" : "[]"))
    expect(read.findings.map((f) => f.title)).toEqual(["schema.yml: unique test removed from orders.id"])

    const env = await run("modified", async (_f, side) => (side === "old" ? undefined : doc("[]")))
    expect(env.scope?.unverified).toEqual([
      { path: "models/schema.yml", reason: "review failed for this file: the base version could not be read", kind: "failed" },
    ])
    expect(env.idealVerdict).not.toBe("APPROVE")
    expect(await dismissedAfter(env)).toEqual([])
  })

  test("the head side resolves to undefined: failed; an added file has no base to read", async () => {
    const env = await run("modified", async (_f, side) => (side === "old" ? doc("[unique]") : undefined))
    expect(env.scope?.unverified).toEqual([
      { path: "models/schema.yml", reason: "review failed for this file: the head version could not be read", kind: "failed" },
    ])
    const added = await run("added", async (_f, side) => (side === "new" ? doc("[unique]") : undefined))
    expect(added.scope?.unverified).toBeUndefined()
  })
})

describe("the engine-failure note survives a busy comment", () => {
  test("it is kept whole when many unverified groups fill the notes budget", () => {
    const unverified = Array.from({ length: 8 }, (_, i) => ({
      path: `models/m${i}.sql`,
      reason: `the PII check could not analyse this model, variant ${i}, with a long enough reason`,
      kind: "abstained" as const,
    }))
    const env = buildEnvelope({
      findings: [],
      tier: "lite",
      mode: "gate",
      scope: { unverified },
      engineErrors: [{ method: "check", reason: "native core not loaded", count: 3 }],
    })
    const notes = coverageNotes(env, 1200)
    expect(notes.some((n) => n.includes("Some engine checks failed and did not run: check ×3"))).toBe(true)
    expect(notes.some((n) => /\+\d+ more note/.test(n))).toBe(true)
  })
})

const critical = {
  id: "x",
  severity: "critical",
  category: "lineage_breakage",
  title: "m: breaks downstream",
  body: "x",
  file: "models/m.sql",
  confidence: "high",
  evidence: { tool: "impact_analysis", result: {} },
} as any
const BASE_NOT_COMPILED = {
  path: "models/m.sql",
  reason: "no compiled SQL for the base (compile the base into target-base)",
  kind: "not_compiled" as const,
  side: "base" as const,
}
const NO_BASE_SCOPE = { ...ACTION_SCOPE, unverified: [BASE_NOT_COMPILED] }

/** The body `postGitHubReview` writes for a blocking run with `extra`/`scope`. */
async function blockBody(extra: Record<string, unknown> = {}, scope: Record<string, unknown> = ACTION_SCOPE) {
  const env = buildEnvelope({ findings: [critical], tier: "full", mode: "gate", scope, ...extra })
  const { client, calls } = fakeClient([])
  await postGitHubReview(env, target, client)
  expect(calls.createReview[0].event).toBe("REQUEST_CHANGES")
  return calls.createReview[0].body as string
}

/** Rerun with no manifest while a model changed (a failed `dbt compile`). */
async function lintOnlyRerun() {
  return runReview({
    changedFiles: [modified],
    config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["sql_quality"] },
    rubric: DEFAULT_RUBRIC,
    mode: "gate",
    runner: fake({
      async manifestAvailable() {
        return false
      },
      async impact() {
        return { hasManifest: false, severity: "UNKNOWN", directCount: 0, transitiveCount: 0, testCount: 0 }
      },
    }),
    getContent: async (_f, side) => (side === "old" ? BASE : HEAD),
    scope: ACTION_SCOPE,
  })
}

/** Rerun of a modified Jinja model with compiled head SQL but no compiled base. */
async function noBaseRerun() {
  const raw = (n: number) => `select ${n} as id from {{ ref('a') }}`
  return runReview({
    changedFiles: [{ ...modified, diff: `-${raw(1)}\n+${raw(2)}\n` }],
    config: { ...DEFAULT_REVIEW_CONFIG, reviewers: ["sql_quality"] },
    rubric: DEFAULT_RUBRIC,
    mode: "gate",
    runner: fake(),
    getContent: async (_f, side) => (side === "old" ? raw(1) : raw(2)),
    getCompiled: async (_f, side) => (side === "new" ? "select 2 as id from a" : undefined),
    scope: ACTION_SCOPE,
  })
}

describe("a rerun clears a block only if it could check what the blocking run could", () => {
  test("blocking run had a manifest, the rerun has none: kept; neither had one: cleared", async () => {
    const env = await lintOnlyRerun()
    expect(env.summary.degraded).toBe(true)
    expect(env.verdict).toBe("APPROVE")
    expect([...runCapabilities(env)]).toEqual(["base", "fresh"])
    // The lineage example: push 1 found a lineage break with a manifest; push 2's compile failed.
    expect(await dismissedAfter(env, undefined, blocking(11, await blockBody()))).toEqual([])
    // Push 1 was lint-only too: the rerun could check as much.
    expect(await dismissedAfter(env, undefined, blocking(11, await blockBody({ degraded: true })))).toEqual([11])
  })

  test("blocking run had the base compiled, the rerun does not: kept; neither did (default Action): cleared", async () => {
    const env = await noBaseRerun()
    expect(env.scope?.unverified).toEqual([expect.objectContaining({ path: "models/m.sql", kind: "not_compiled", side: "base" })])
    expect(env.verdict).toBe("APPROVE")
    expect([...runCapabilities(env)]).toEqual(["manifest", "fresh"])
    expect(await dismissedAfter(env, undefined, blocking(11, await blockBody()))).toEqual([])
    expect(await dismissedAfter(env, undefined, blocking(11, await blockBody({}, NO_BASE_SCOPE)))).toEqual([11])
  })

  test("blocking run on a fresh manifest, the rerun on a stale one: kept; both stale (a PR deleting a model): cleared", async () => {
    const env = clean(ACTION_SCOPE, { staleManifest: true })
    expect(await dismissedAfter(env, undefined, blocking(11, await blockBody()))).toEqual([])
    expect(await dismissedAfter(env, undefined, blocking(11, await blockBody({ staleManifest: true })))).toEqual([11])
  })

  test("two earlier blocks with different capabilities: only the one the rerun matches is dismissed", async () => {
    const env = await lintOnlyRerun()
    const { client, calls } = fakeClient([blocking(21, await blockBody()), blocking(22, await blockBody({ degraded: true }))])
    const res = await postGitHubReview(env, target, client)
    expect(calls.dismissReview.map((c) => c.review_id)).toEqual([22])
    expect(res.dismissedReviews).toBe(1)
  })

  test("a marker with the project but no capability field reads as every capability", async () => {
    // BLOCK carries `<!-- altimate-code-review:verdict -->`, no `caps=`.
    expect(await dismissedAfter(await lintOnlyRerun())).toEqual([])
    expect(await dismissedAfter(await noBaseRerun())).toEqual([])
    expect(await dismissedAfter(clean(ACTION_SCOPE, { staleManifest: true }))).toEqual([])
    expect(await dismissedAfter(clean(ACTION_SCOPE))).toEqual([11])
  })

  test("the marker round-trips; a non-blocking review's marker is unchanged", async () => {
    const full = await blockBody()
    expect(full).toEndWith("<!-- altimate-code-review:verdict caps=manifest,base,fresh -->")
    expect([...markerCapabilities(full)]).toEqual(["manifest", "base", "fresh"])
    const nested = await blockBody({ staleManifest: true }, { ...NO_BASE_SCOPE, projectRoot: "my project" })
    expect(nested).toEndWith("<!-- altimate-code-review:verdict project=my%20project caps=manifest -->")
    expect([...markerCapabilities(nested)]).toEqual(["manifest"])
    // The project scoping still reads it: the same project's clean rerun clears it, another project's does not.
    const nestedScope = { ...ACTION_SCOPE, projectRoot: "my project" }
    expect(await dismissedAfter(clean(nestedScope), undefined, blocking(11, nested))).toEqual([11])
    expect(await dismissedAfter(clean({ ...ACTION_SCOPE, projectRoot: "other" }), undefined, blocking(11, nested))).toEqual([])
    // A run that had nothing: an empty list, which any completed rerun matches.
    const none = await blockBody({ degraded: true, staleManifest: true }, NO_BASE_SCOPE)
    expect(none).toEndWith("<!-- altimate-code-review:verdict caps= -->")
    expect([...markerCapabilities(none)]).toEqual([])
    expect(await dismissedAfter(await lintOnlyRerun(), undefined, blocking(11, none))).toEqual([11])

    for (const [scope, marker] of [
      [ACTION_SCOPE, "<!-- altimate-code-review:verdict -->"],
      [nestedScope, "<!-- altimate-code-review:verdict project=my%20project -->"],
    ] as const) {
      const { client, calls } = fakeClient([])
      await postGitHubReview(clean(scope, { staleManifest: true }), target, client)
      expect(calls.createReview[0].event).toBe("COMMENT")
      expect(calls.createReview[0].body).toEndWith(`\n\n${marker}`)
    }
  })

  test("head-side not compiled, a failed file, an abstention or an engine error clears nothing, whatever the capabilities", async () => {
    const none = blocking(11, await blockBody({ degraded: true, staleManifest: true }, NO_BASE_SCOPE))
    const unverified = (u: Record<string, unknown>) => clean({ ...ACTION_SCOPE, unverified: [{ path: "models/m.sql", reason: "r", ...u }] })
    for (const env of [
      unverified({ kind: "not_compiled", side: "head" }),
      unverified({ kind: "failed" }),
      unverified({ kind: "abstained" }),
      clean(ACTION_SCOPE, { engineErrors: [{ method: "check", reason: "boom", count: 1 }] }),
    ]) {
      expect(runCompleted(env)).toBe(false)
      expect(await dismissedAfter(env, undefined, none)).toEqual([])
    }
    // Control: the same block, a completed rerun.
    expect(await dismissedAfter(clean(ACTION_SCOPE), undefined, none)).toEqual([11])
  })

  test("a blocking verdict softened by --mode comment does not retire a gate block", async () => {
    const env = buildEnvelope({ findings: [critical], tier: "full", mode: "comment", scope: ACTION_SCOPE })
    expect(env.verdict).toBe("COMMENT")
    expect(env.idealVerdict).toBe("REQUEST_CHANGES")
    expect(await dismissedAfter(env)).toEqual([])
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

  test("head resolves to undefined: failed, not APPROVE, nothing dismissed", async () => {
    const env = await run(modified, async (_f, side) => (side === "old" ? BASE : undefined))
    expect(env.scope?.unverified).toEqual([
      { path: "models/m.sql", reason: "review failed for this file: the head version could not be read", kind: "failed" },
    ])
    expect(env.idealVerdict).not.toBe("APPROVE")
    expect(await dismissedAfter(env)).toEqual([])
  })

  test("base resolves to undefined for a file with an old side: failed", async () => {
    const env = await run(modified, async (_f, side) => (side === "new" ? HEAD : undefined))
    expect(env.scope?.unverified).toEqual([
      { path: "models/m.sql", reason: "review failed for this file: the base version could not be read", kind: "failed" },
    ])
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

  test("a failed data.diff records a fixed reason, never the driver's message", async () => {
    await withManifest(async (manifestPath) => {
      spy = spyOn(Dispatcher, "call").mockImplementation((async (method: string) =>
        method === "data.diff"
          ? { success: false, error: 'SQL execution failed for task t1: invalid input syntax for type integer: "jane@example.invalid"' }
          : { success: true, data: {} }) as any)
      const runner = createDispatcherRunner({ manifestPath })
      expect(await runner.dataDiff!(BASE, HEAD, ["id"])).toBeNull()
      expect(runner.failures!()).toEqual([{ method: "dataDiff", reason: "data.diff failed (query error)", count: 1 }])
      const summary = renderSummary(buildEnvelope({ findings: [], tier: "full", mode: "gate", engineErrors: runner.failures!() }))
      expect(summary).not.toContain("jane")
    })
  })

  test("no warehouse or driver configured is a skip, not an engine error", async () => {
    await withManifest(async (manifestPath) => {
      spy = spyOn(Dispatcher, "call").mockImplementation((async (method: string) =>
        method === "data.diff"
          ? { success: false, error: "SQL execution failed for task t1: Error: No default warehouse configured." }
          : { success: true, data: {} }) as any)
      const runner = createDispatcherRunner({ manifestPath })
      expect(await runner.dataDiff!(BASE, HEAD, ["id"])).toBeNull()
      expect(runner.failures!()).toEqual([])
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
    expect(summary).toContain("check ×1 (`failed near @octocat <!-- x`)")
    expect(summary).toContain("not fully verified — `` boom `@octocat` ``")
  })
})

describe("a review over part of the PR never clears a block", () => {
  test("base equal to head, or a later PR commit than the target, dismisses nothing", async () => {
    expect(await dismissedAfter(clean({ headSha: "abc", baseSource: "flag", baseSha: "abc" }))).toEqual([])
    expect(await dismissedAfter(clean({ headSha: "abc", baseSource: "flag", baseSha: "pr1" }))).toEqual([])
    // An explicit base whose merge-base is the PR target's tip covers the whole PR.
    expect(await dismissedAfter(clean({ headSha: "abc", baseSource: "flag", baseSha: "base0" }), "base0")).toEqual([11])
  })

  async function repo() {
    const tmp = await tmpdir({ git: true })
    const dir = tmp.path
    const g = (...a: string[]) => execFileSync("git", a, { cwd: dir }).toString().trim()
    const base = g("rev-parse", "--abbrev-ref", "HEAD")
    writeFileSync(path.join(dir, "dbt_project.yml"), "name: demo\nversion: '1'\nprofile: demo\n")
    mkdirSync(path.join(dir, "models"))
    writeFileSync(path.join(dir, "models/m.sql"), "select 1 as id\n")
    g("add", "-A")
    g("commit", "-qm", "base")
    const baseSha = g("rev-parse", "HEAD")
    g("checkout", "-q", "-b", "pr")
    writeFileSync(path.join(dir, "models/m.sql"), "select 2 as id\n")
    g("add", "-A")
    g("commit", "-qm", "pr 1")
    const pr1 = g("rev-parse", "HEAD")
    writeFileSync(path.join(dir, "models/m.sql"), "select 3 as id\n")
    g("add", "-A")
    g("commit", "-qm", "pr 2")
    return { tmp, dir, base, baseSha, pr1, head: g("rev-parse", "HEAD") }
  }

  test("through run.ts: --base HEAD and --base <later PR commit> keep the block, the PR target clears it", async () => {
    const r = await repo()
    await using _ = r.tmp
    spy = spyOn(Dispatcher, "call").mockImplementation((async () => ({ success: true, data: {} })) as any)
    const scopeOf = async (opts: { base?: string }) =>
      (await reviewPullRequest({ cwd: r.dir, head: "pr", noAi: true, ...opts })).scope ?? {}
    const prBase = r.baseSha

    expect(await dismissedAfter(clean(await scopeOf({ base: r.head })), prBase)).toEqual([])
    expect(await dismissedAfter(clean(await scopeOf({ base: r.pr1 })), prBase)).toEqual([])
    expect(await dismissedAfter(clean(await scopeOf({ base: r.base })), prBase)).toEqual([11])

    // The Action's own shape: no --base, the target branch from the CI environment.
    const saved = { ref: process.env.GITHUB_BASE_REF, event: process.env.GITHUB_EVENT_PATH }
    process.env.GITHUB_BASE_REF = r.base
    delete process.env.GITHUB_EVENT_PATH
    try {
      const scope = await scopeOf({})
      expect(scope.baseSource).toBe("github_env")
      // Even when the target branch moved on since the PR branched.
      expect(await dismissedAfter(clean(scope), "target-moved")).toEqual([11])
    } finally {
      if (saved.ref === undefined) delete process.env.GITHUB_BASE_REF
      else process.env.GITHUB_BASE_REF = saved.ref
      if (saved.event !== undefined) process.env.GITHUB_EVENT_PATH = saved.event
    }
  }, 60000)
})

describe("an unmarked (pre-marker) bot review is never dismissed automatically", () => {
  const legacy = blocking(81, "🛑 Changes requested — 1 critical (full tier)")
  test("a repository-root run keeps it", async () => {
    expect(await dismissedAfter(clean(ACTION_SCOPE), undefined, legacy)).toEqual([])
  })
  test("a nested project's run keeps it", async () => {
    expect(await dismissedAfter(clean({ ...ACTION_SCOPE, projectRoot: "projects/b" }), undefined, legacy)).toEqual([])
  })
})

describe("Python models and the SQL PII check", () => {
  const py = "def model(dbt, session):\n    return dbt.ref('a')\n"
  test("core's SQL PII parser abstains on Python source", async () => {
    await using tmp = await tmpdir()
    const runner = createDispatcherRunner({ manifestPath: path.join(tmp.path, "missing.json") })
    expect((await runner.detectPii(py, "snowflake")).abstained).toBe(true)
  })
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

describe("network fetches of the target branch are bounded", () => {
  test("a fetch that hangs times out and falls through to 'not available'", async () => {
    await using tmp = await tmpdir({ git: true })
    await using bin = await tmpdir()
    const realGit = execFileSync("which", ["git"]).toString().trim()
    // A `git` whose network fetch never returns; everything else is real git.
    writeFileSync(
      path.join(bin.path, "git"),
      // The fetch leaves a child of its own, as git's remote helper does.
      `#!/bin/sh\nif [ "$1" = fetch ]; then sleep 23 & wait; fi\nexec "${realGit}" "$@"\n`,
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
    const left = execFileSync("ps", ["-axo", "command"]).toString().split("\n").filter((l) => l.trim() === "sleep 23")
    expect(left).toEqual([])
  }, 10000)
})
