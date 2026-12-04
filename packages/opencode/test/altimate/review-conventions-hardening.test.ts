// Team conventions, hardened: the loader probes only candidate paths (a huge tree cannot fail the
// review), a load failure never changes the gate, dropped files are recorded, globs are bounded,
// grouping loses nothing, and failure text reaches only the job log. No network: the model is a
// stub (`LLM.stream`), the core prompt and parse run for real.
import { describe, test, expect, spyOn, afterEach, beforeEach, mock } from "bun:test"
import path from "node:path"
import os from "node:os"
import { promises as fs } from "node:fs"
import { execFileSync } from "node:child_process"
import * as Orch from "../../src/altimate/review/orchestrate"
import { conventionsGit, loadTeamConventions, reviewPullRequest } from "../../src/altimate/review/run"
import {
  GLOB_ALTERNATIVES_MAX,
  conventionCandidates,
  globMatch,
  groupConventionFindings,
  loadConventions,
  parsePathInstructions,
  renderConventions,
  type Convention,
} from "../../src/altimate/review/conventions"
import { lsTreePaths } from "../../src/altimate/review/git"
import { type AiReviewInput } from "../../src/altimate/review/ai-review"
import { Finding } from "../../src/altimate/review/finding"
import { VerdictEnvelope, computeIdealVerdict } from "../../src/altimate/review/verdict"
import { inlineComments, renderSummary } from "../../src/altimate/review/format"
import { emitReviewRun } from "../../src/altimate/review/telemetry"
import { reviewExitCode } from "../../src/cli/cmd/review"
import { Telemetry } from "../../src/altimate/telemetry"
import { LLM } from "../../src/session/llm"
import { Provider } from "../../src/provider/provider"

const realRunReview = Orch.runReview
const ENV_PREFIX = "ALTIMATE_REVIEW_AI_"
const CI_KEYS = ["GITHUB_EVENT_PATH", "GITHUB_BASE_REF", "CI_MERGE_REQUEST_TARGET_BRANCH_NAME"]
let savedEnv: Record<string, string | undefined> = {}
const savedExitCode = process.exitCode
const temps: string[] = []

beforeEach(async () => {
  savedEnv = { ...process.env }
  for (const k of Object.keys(process.env)) if (k.startsWith(ENV_PREFIX) || CI_KEYS.includes(k)) delete process.env[k]
  ;(await import("../../src/altimate/native/altimate-core")).registerAll()
})
afterEach(async () => {
  mock.restore()
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k]
  Object.assign(process.env, savedEnv)
  process.exitCode = savedExitCode
  for (const d of temps.splice(0)) await fs.rm(d, { recursive: true, force: true })
})

/** Built at run time, so no committed string is a marker or looks like a credential. */
const MARK = ["PLANTED", "MARKER", "conv", String(process.pid)].join("_")

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd,
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
    maxBuffer: 256 * 1024 * 1024,
  }).toString()
const write = async (root: string, rel: string, body: string) => {
  await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true })
  await fs.writeFile(path.join(root, rel), body)
}
async function tempDir(tag: string): Promise<string> {
  const d = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), `review-conv-${tag}-`)))
  temps.push(d)
  return d
}

// A model whose `where` comment gives the gate a deterministic finding to keep.
const MARKER_SQL = "with o as (\n  select order_id from src\n  where order_id < 100 -- do not merge, CI test sample\n)\nselect * from o\n"

/** A dbt repository: `base` files at main, `head` files on top on the PR branch. */
async function makeRepo(base: Record<string, string>, head: Record<string, string>): Promise<string> {
  const root = await tempDir("e2e")
  for (const [p, body] of Object.entries(base)) await write(root, p, body)
  git(root, "init", "-q", "-b", "main")
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "base")
  git(root, "checkout", "-q", "-b", "pr")
  for (const [p, body] of Object.entries(head)) await write(root, p, body)
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "pr")
  return root
}

const BASE_FILES = {
  "dbt_project.yml": "name: shop\nversion: '1'\nprofile: shop\n",
  "CLAUDE.md": "Columns are snake_case.\n",
  "models/fct_orders.sql": "select 1 as id\n",
  "models/dim_customers.sql": "select 1 as id\n",
  "models/stg_payments.sql": "select 1 as id\n",
}
const HEAD_FILES = {
  "models/fct_orders.sql": MARKER_SQL,
  "models/dim_customers.sql": "select 1 as id, 2 as CustomerName\n",
  "models/stg_payments.sql": "select 1 as id, 2 as PaymentMethod\n",
}

const FAKE_MODEL = { providerID: "fake", id: "m", api: { npm: "x" }, cost: {} } as any
const stream = (text: string) =>
  ({
    fullStream: (async function* () {})(),
    text: Promise.resolve(text),
    totalUsage: Promise.resolve(undefined),
    providerMetadata: Promise.resolve(undefined),
    finishReason: Promise.resolve("stop"),
    response: Promise.resolve({ messages: [] }),
  }) as any
const filesIn = (msg: string) => [...msg.matchAll(/^### (\S+) \(/gm)].map((m) => m[1])

/** The finder answers one finding per changed file, each citing CLAUDE.md with the same text. */
function stubModel(): { finder: string[] } {
  const cap = { finder: [] as string[] }
  spyOn(Provider, "defaultModel").mockResolvedValue({ providerID: "fake", modelID: "m" } as any)
  spyOn(Provider, "getModel").mockResolvedValue(FAKE_MODEL)
  spyOn(LLM, "stream").mockImplementation(async (input: any) => {
    const content = String(input.messages[0].content)
    cap.finder.push(content)
    const items = filesIn(content.split("## CHANGED FILES")[1] ?? "").map((file) => ({
      file,
      line: 1,
      severity: "warning",
      category: "sql_quality",
      title: "Column name is not snake_case",
      body: "A new column breaks the snake_case rule in CLAUDE.md.",
      confidence: "high",
    }))
    return stream(JSON.stringify(items))
  })
  return cap
}

const stubRunner = () =>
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
    failures: () => [],
  }) as unknown as Orch.ReviewRunner

/** `reviewPullRequest` with a stub engine; the AI lane runs for real and its input is recorded. */
function wrapRunReview(seen: { ai?: AiReviewInput } = {}) {
  spyOn(Orch, "runReview").mockImplementation((input: Orch.OrchestrateInput) =>
    realRunReview({
      ...input,
      runner: stubRunner(),
      getCompiled: async (p, side) => input.getContent?.(p, side),
      ...(input.aiReview
        ? {
            aiReview: async (ai: AiReviewInput) => {
              seen.ai = ai
              return input.aiReview!(ai)
            },
          }
        : {}),
    }),
  )
  return seen
}

/** The run: stub model, verifier off (its answers are not under test here). */
async function review(root: string, env: Record<string, string> = {}) {
  process.env.ALTIMATE_REVIEW_AI_VERIFY = "0"
  Object.assign(process.env, env)
  return reviewPullRequest({ cwd: root, base: "main", head: "HEAD", prTitle: "Add columns" })
}

/** What decides the gate, and everything else outside the AI lane's record. */
const gateView = (e: VerdictEnvelope) => ({
  verdict: e.verdict,
  idealVerdict: e.idealVerdict,
  engineErrors: e.engineErrors,
  unverified: e.scope?.unverified,
  deterministic: e.findings.filter((f) => f.evidence?.tool !== "ai-review").map((f) => [f.rule, f.file, f.startLine, f.severity]),
  exit: reviewExitCode(e),
})
const outsideAi = (e: VerdictEnvelope) => {
  const { ai: _ai, signature: _sig, generatedAt: _at, findings, summary: _summary, ...rest } = e
  return { ...rest, findings: findings.filter((f) => f.evidence?.tool !== "ai-review") }
}

/** Every public surface: the PR summary, the terminal summary (CLI stdout), inline comments, the envelope, telemetry. */
function publicText(env: VerdictEnvelope, track: ReturnType<typeof spyOn>): string {
  emitReviewRun({ invocation: "cli", durationMs: 1, sessionID: "", envelope: env })
  return [
    renderSummary(env),
    renderSummary(env, { terminal: true, maxChars: Infinity, inline: false, allowSilent: false }),
    ...inlineComments(env).comments.map((c) => c.body),
    JSON.stringify(env),
    JSON.stringify(track.mock.calls),
  ].join("\n")
}

// ---------------------------------------------------------------------------------------------

describe("a large repository: only candidate paths are probed; a load failure never fails the review", () => {
  test("lsTreePaths answers for the named paths only, recursively under a directory, with symlinks marked", async () => {
    const root = await tempDir("probe")
    await write(root, "a/b/CLAUDE.md", "x")
    await write(root, "x*/CLAUDE.md", "y")
    await write(root, "xy/CLAUDE.md", "z")
    await write(root, ".cursor/rules/sub/r.mdc", "r")
    await fs.symlink("a/b/CLAUDE.md", path.join(root, "CLAUDE.md"))
    git(root, "init", "-q", "-b", "main")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "base")
    const got = await lsTreePaths(root, "HEAD", ["a/b/CLAUDE.md", "x*/CLAUDE.md", ".cursor/rules", "nope/CLAUDE.md", "CLAUDE.md"], 2)
    expect(got.sort((a, b) => (a.path < b.path ? -1 : 1))).toEqual([
      { path: ".cursor/rules/sub/r.mdc", symlink: false },
      { path: "CLAUDE.md", symlink: true },
      { path: "a/b/CLAUDE.md", symlink: false },
      // A glob character is literal: `xy/CLAUDE.md` is not matched by `x*/CLAUDE.md`.
      { path: "x*/CLAUDE.md", symlink: false },
    ])
  })

  test.skipIf(process.platform === "win32")("a directory named like pathspec magic is a literal path, not an option", async () => {
    const root = await tempDir("magic")
    await write(root, "AGENTS.md", "Use snake_case.")
    await write(root, ":(icase)z/CLAUDE.md", "z")
    git(root, "init", "-q", "-b", "main")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "base")
    const got = await lsTreePaths(root, "HEAD", ["AGENTS.md", ":(icase)z/CLAUDE.md", ":(icase)z/b.sql"])
    expect(got.map((e) => e.path).sort()).toEqual([":(icase)z/CLAUDE.md", "AGENTS.md"])
  })

  test("a synthetic 200,000-file tree: conventions load within a time bound, and no probe asks for the whole tree", async () => {
    const root = await tempDir("big")
    git(root, "init", "-q", "-b", "main")
    const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: root, input: "select 1\n" }).toString().trim()
    const rule = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: root, input: "Columns are snake_case.\n" }).toString().trim()
    const lines: string[] = []
    for (let d = 0; d < 400; d++)
      for (let i = 0; i < 500; i++)
        lines.push(`100644 ${blob}\tdomain_area_number_${String(d).padStart(3, "0")}_models/model_with_a_fairly_long_name_${String(i).padStart(4, "0")}.sql`)
    lines.push(`100644 ${rule}\tCLAUDE.md`, `100644 ${rule}\tdomain_area_number_007_models/CLAUDE.md`)
    execFileSync("git", ["update-index", "--add", "--index-info"], { cwd: root, input: lines.join("\n") + "\n", maxBuffer: 256 * 1024 * 1024 })
    const tree = git(root, "write-tree").trim()
    const sha = git(root, "commit-tree", tree, "-m", "base").trim()
    const asked: string[][] = []
    const probe = conventionsGit.probe
    spyOn(conventionsGit, "probe").mockImplementation(async (r, s, paths) => (asked.push(paths), probe(r, s, paths)))
    const changed = Array.from({ length: 50 }, (_, i) => `domain_area_number_${String(i).padStart(3, "0")}_models/model_with_a_fairly_long_name_0001.sql`)
    const started = performance.now()
    const loaded = await loadTeamConventions(root, sha, changed)
    const ms = performance.now() - started
    expect(loaded.conventions.map((c) => c.path)).toEqual(["CLAUDE.md", "domain_area_number_007_models/CLAUDE.md"])
    expect(ms).toBeLessThan(5_000)
    // Every probe names candidate paths; none is a bare listing of the tree.
    const candidates = conventionCandidates(changed)
    const allowed = new Set([...candidates.files, ...candidates.dirs])
    expect(asked.length).toBeGreaterThan(0)
    for (const paths of asked) {
      expect(paths.length).toBeGreaterThan(0)
      for (const p of paths) expect(allowed.has(p)).toBe(true)
    }
  }, 120_000)

  test("a probe that fails (over the git output buffer): the review completes with the verdict of a run without conventions, and a note", async () => {
    const root = await makeRepo(BASE_FILES, HEAD_FILES)
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true)
    stubModel()
    wrapRunReview()
    const off = await review(root, { ALTIMATE_REVIEW_AI_CONVENTIONS: "0" })
    delete process.env.ALTIMATE_REVIEW_AI_CONVENTIONS
    spyOn(conventionsGit, "probe").mockRejectedValue(Object.assign(new Error(`stdout maxBuffer length exceeded ${MARK}`), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }))
    const failing = await review(root)
    expect(gateView(failing)).toEqual(gateView(off))
    expect(failing.ai?.conventions).toBeUndefined()
    const log = stderr.mock.calls.map((c) => String(c[0])).join("")
    expect(log).toContain("the team conventions could not be loaded; the AI review runs without them")
  }, 60_000)

  test("a load that does not finish within its bound: the review runs without conventions", async () => {
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true)
    const run = await import("../../src/altimate/review/run")
    spyOn(conventionsGit, "load").mockImplementation(() => new Promise(() => {}))
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void) => (fn(), 0)) as never)
    try {
      const loaded = await run.loadTeamConventions("/nonexistent", "deadbeef", ["models/a.sql"])
      expect(loaded).toEqual({ conventions: [], records: [] })
    } finally {
      timers.mockRestore()
    }
    expect(stderr.mock.calls.map((c) => String(c[0])).join("")).toContain("the team conventions could not be loaded")
  })
})

// ---------------------------------------------------------------------------------------------

describe("planted marker: this PR's failure text reaches only the job log; the gate is unchanged", () => {
  async function check(setup: () => void, opts: { markerInLog: boolean; base?: Record<string, string> }) {
    const root = await makeRepo({ ...BASE_FILES, ...(opts.base ?? {}) }, HEAD_FILES)
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true)
    const track = spyOn(Telemetry, "track").mockImplementation(() => {})
    stubModel()
    wrapRunReview()
    const off = await review(root, { ALTIMATE_REVIEW_AI_CONVENTIONS: "0" })
    delete process.env.ALTIMATE_REVIEW_AI_CONVENTIONS
    setup()
    stderr.mockClear()
    const env = await review(root)
    expect(publicText(env, track)).not.toContain(MARK)
    const log = stderr.mock.calls.map((c) => String(c[0])).join("")
    if (opts.markerInLog) expect(log).toContain(MARK)
    expect(gateView(env)).toEqual(gateView(off))
    return { env, log }
  }

  test("the base tree probe fails", async () => {
    const { env } = await check(() => spyOn(conventionsGit, "probe").mockRejectedValue(new Error(`fatal: bad tree ${MARK}`)), { markerInLog: true })
    expect(env.ai?.conventions).toBeUndefined()
  }, 60_000)

  test("a convention file cannot be read", async () => {
    const { env, log } = await check(
      () => spyOn(conventionsGit, "read").mockRejectedValue(new Error(`fatal: unable to read blob ${MARK}`)),
      { markerInLog: true },
    )
    expect(env.ai?.conventions).toEqual([{ path: "CLAUDE.md", source: "claude_md", scope: "", chars: 0, skipped: "unreadable" }])
    expect(log).toContain("team convention CLAUDE.md was not used: it could not be read at the base commit")
  }, 60_000)

  test("the base .coderabbit.yaml is not valid YAML", async () => {
    const yaml = `reviews:\n  path_instructions:\n    - path: models/**\n      instructions: [unclosed ${MARK}\n`
    const { env, log } = await check(() => {}, { markerInLog: true, base: { ".coderabbit.yaml": yaml } })
    expect(env.ai?.conventions?.find((c) => c.path === ".coderabbit.yaml")).toEqual({
      path: ".coderabbit.yaml",
      source: "coderabbit",
      scope: "",
      chars: 0,
      skipped: "invalid_yaml",
    })
    expect(log).toContain("team convention .coderabbit.yaml was not used: it is not valid YAML")
  }, 60_000)

  test("a glob that cannot be used (too many brace alternatives): skipped, recorded without the glob; no error text exists", async () => {
    const glob = `models/${"{a,b}".repeat(7)}/${MARK}*.sql`
    const yaml = `reviews:\n  path_instructions:\n    - path: "${glob}"\n      instructions: "Use cents."\n`
    const { env, log } = await check(() => {}, { markerInLog: false, base: { ".coderabbit.yaml": yaml } })
    expect(env.ai?.conventions?.find((c) => c.path === ".coderabbit.yaml")?.skipped).toBe("glob_too_complex")
    expect(log).toContain(`a glob in it expands past ${GLOB_ALTERNATIVES_MAX} alternatives`)
    expect(log).not.toContain(MARK)
  }, 60_000)
})

// ---------------------------------------------------------------------------------------------

describe("gate invariance: conventions on, off, or failing to load", () => {
  test("verdict, engine errors, unverified files, deterministic findings and exit code are identical; grouping keeps every finding", async () => {
    const root = await makeRepo(BASE_FILES, HEAD_FILES)
    spyOn(process.stderr, "write").mockImplementation(() => true)
    const cap = stubModel()
    wrapRunReview()
    const on = await review(root)
    // On: the finder saw the base CLAUDE.md; its findings cite it and are grouped.
    expect(cap.finder.join("\n")).toContain("### CLAUDE.md (applies to the whole repo)")
    const aiOn = on.findings.filter((f) => f.evidence?.tool === "ai-review")
    expect(aiOn.length).toBe(3)
    expect(aiOn.filter((f) => f.groupedInto)).toHaveLength(2)
    const off = await review(root, { ALTIMATE_REVIEW_AI_CONVENTIONS: "0" })
    delete process.env.ALTIMATE_REVIEW_AI_CONVENTIONS
    expect(off.findings.filter((f) => f.groupedInto)).toHaveLength(0)
    spyOn(conventionsGit, "probe").mockRejectedValue(new Error("git failed"))
    const failing = await review(root)
    expect(gateView(on)).toEqual(gateView(off))
    expect(gateView(failing)).toEqual(gateView(off))
    expect(outsideAi(on)).toEqual(outsideAi(off))
    expect(outsideAi(failing)).toEqual(outsideAi(off))
    // Grouping never removes a finding or changes the counts behind the verdict.
    expect(on.findings.length).toBe(off.findings.length)
    expect(on.summary).toEqual(off.summary)
    expect(computeIdealVerdict(on.findings)).toBe(computeIdealVerdict(on.findings.map(({ groupedInto: _g, ...f }) => f)))
  }, 60_000)

  test("grouped findings keep the verdict also if they counted (engine origin)", () => {
    const conv: Convention[] = [{ path: "models/CLAUDE.md", source: "claude_md", scope: "models", text: "x" }]
    const list = threeColumns(false).map((f) => ({ ...f, evidence: { tool: "altimate_core.check", result: {} } }))
    const grouped = groupConventionFindings(list, conv)
    expect(grouped.filter((f) => f.groupedInto)).toHaveLength(2)
    expect(computeIdealVerdict(grouped)).toBe(computeIdealVerdict(list))
  })
})

// ---------------------------------------------------------------------------------------------

/** The reviewer's case: three AI warnings citing models/CLAUDE.md, one column each. */
function threeColumns(withSuggestion: boolean) {
  const cols: Array<[string, string, number]> = [
    ["models/marts/fct_orders.sql", "OrderTotal", 4],
    ["models/marts/dim_customers.sql", "CustomerName", 5],
    ["models/staging/stg_payments.sql", "PaymentMethod", 6],
  ]
  return cols.map(([file, col, line], i) =>
    Finding.parse({
      id: `f_col${i}`,
      severity: "warning",
      category: "sql_quality",
      title: "Column name is not snake_case",
      body: `Column \`${col}\` breaks the snake_case rule in models/CLAUDE.md.`,
      file,
      startLine: line,
      endLine: line,
      model: file.split("/").pop()!.replace(".sql", ""),
      confidence: "high",
      tier: "inline",
      evidence: { tool: "ai-review", result: {} },
      ...(withSuggestion ? { suggestion: { startLine: line, endLine: line, replacement: `  ${col.toLowerCase()},` } } : {}),
    }),
  )
}

const envelopeOf = (findings: Finding[]) =>
  VerdictEnvelope.parse({
    version: "1",
    verdict: "COMMENT",
    idealVerdict: "COMMENT",
    mode: "comment",
    tier: "full",
    rubricVersion: "test",
    engine: {},
    generatedAt: "2026-12-04T00:00:00Z",
    summary: { critical: 0, warning: findings.length, suggestion: 0, degraded: false },
    findings,
  })

describe("grouping loses nothing", () => {
  const conv: Convention[] = [{ path: "models/CLAUDE.md", source: "claude_md", scope: "models", text: "Columns are snake_case." }]

  /** Each finding's columns, location and suggestion, found in what is posted (inline + summary). */
  function rendered(findings: Finding[]) {
    const env = envelopeOf(groupConventionFindings(findings, conv))
    const { comments } = inlineComments(env)
    const summary = renderSummary(env, { maxChars: Infinity })
    const all = [...comments.map((c) => c.body), summary].join("\n")
    return {
      env,
      comments,
      summary,
      shown: findings.filter((f) => all.includes(`${f.file}:${f.startLine}`) || comments.some((c) => c.path === f.file && c.line === f.startLine)),
      columns: ["OrderTotal", "CustomerName", "PaymentMethod"].filter((c) => all.includes(c)),
      suggestions: comments.filter((c) => c.body.includes("```suggestion")).length,
    }
  }

  test("three columns, each with a suggestion: nothing is folded; three comments, three suggestions", () => {
    const r = rendered(threeColumns(true))
    expect(r.env.findings.filter((f) => f.groupedInto)).toHaveLength(0)
    expect(r.comments).toHaveLength(3)
    expect(r.suggestions).toBe(3)
    expect(r.shown).toHaveLength(3)
    expect(r.columns).toHaveLength(3)
  })

  test("three columns without suggestions: one lead comment listing the others' file:line; their own text in full in the summary", () => {
    const r = rendered(threeColumns(false))
    expect(r.env.findings).toHaveLength(3)
    expect(r.comments).toHaveLength(1)
    const lead = r.env.findings.find((f) => !f.groupedInto)!
    const folded = r.env.findings.filter((f) => f.groupedInto)
    expect(r.comments[0].body).toContain(
      `The same applies to: ${folded.map((f) => "`" + `${f.file}:${f.startLine}` + "`").join(", ")}.`,
    )
    // Findings in = findings rendered; every column name is visible.
    expect(r.shown).toHaveLength(3)
    expect(r.columns).toEqual(["OrderTotal", "CustomerName", "PaymentMethod"])
    // The folded findings' text differs from the lead's: each has its own full bullet.
    for (const f of folded) expect(r.summary).toContain(f.body.split("`")[1])
    expect(r.summary).toContain(lead.file)
  })

  test("an ordinary finding's own 'The same applies to' paragraph is kept, inline and in the summary", () => {
    const body = "amount / qty fails when qty is 0.\n\nThe same applies to: `stg_payments.amount / stg_payments.qty` in the next CTE."
    const f = { ...threeColumns(false)[0], title: "Division without a zero guard", body }
    const env = envelopeOf([f])
    expect(inlineComments(env).comments[0].body).toContain("next CTE")
    expect(renderSummary(env, { inline: false, maxChars: Infinity })).toContain("next CTE")
  })

  test("a folded finding's path is printed through a code span: a backtick in it cannot open markdown or ping", () => {
    const [a, b] = threeColumns(false)
    const same = "Column breaks models/CLAUDE.md."
    const hostile = { ...b, file: "models/z`@org/team`.sql", body: same }
    const env = envelopeOf(groupConventionFindings([{ ...a, body: same }, hostile], conv))
    const { comments } = inlineComments(env)
    const line = comments.flatMap((c) => c.body.split("\n")).find((l) => l.startsWith("The same applies to:"))!
    expect(line).toContain("``models/z`@org/team`.sql:5``")
    // Outside code spans, no `@` remains.
    expect(line.replace(/``[^`].*?``/g, "")).not.toContain("@")
  })
})

// ---------------------------------------------------------------------------------------------

describe("globs are bounded: brace expansion capped, matching linear, selection time-bound", () => {
  const timed = <T>(fn: () => T): [T, number] => {
    const t = performance.now()
    const r = fn()
    return [r, performance.now() - t]
  }
  const instructions = (glob: string) => `reviews:\n  path_instructions:\n    - path: "${glob}"\n      instructions: "x"\n`

  test("18 brace pairs (262,144 alternatives) are not expanded: the entry is skipped, fast", () => {
    for (const k of [6, 7, 16, 18]) {
      const glob = "models/" + "{a,b}".repeat(k) + "/*.sql"
      const [parsed, ms] = timed(() => parsePathInstructions(instructions(glob), ".coderabbit.yaml"))
      expect(ms).toBeLessThan(200)
      if (2 ** k <= GLOB_ALTERNATIVES_MAX) expect(parsed.conventions[0].globs).toHaveLength(2 ** k)
      else expect(parsed).toEqual({ conventions: [], skipped: [{ path: ".coderabbit.yaml", source: "coderabbit", scope: "", chars: 0, skipped: "glob_too_complex" }] })
    }
  })

  test("nested `**` against a 40-segment path and many `*` against a 200-character segment return within a bound", () => {
    const deep = Array.from({ length: 40 }, (_, i) => `d${i}`).join("/") + "/file.txt"
    for (const glob of ["**/*.sql", "**/**/*.sql", "**/**/**/*.sql", "**/**/**/**/*.sql"]) {
      const conv = parsePathInstructions(instructions(glob), ".coderabbit.yaml").conventions
      const [r, ms] = timed(() => renderConventions(conv, [deep]))
      expect(r.paths).toEqual([])
      expect(ms).toBeLessThan(200)
    }
    const longSeg = "models/" + "a".repeat(200) + ".txt"
    for (const glob of ["*a*a*a*.sql", "*a*a*a*a*a*.sql", "*a*a*a*a*a*a*a*a*a*a*a*a*.sql"]) {
      const conv = parsePathInstructions(instructions(glob), ".coderabbit.yaml").conventions
      const [r, ms] = timed(() => renderConventions(conv, [longSeg]))
      expect(r.paths).toEqual([])
      expect(ms).toBeLessThan(200)
    }
  })

  test("globMatch keeps the path semantics: `*`/`?` within a segment, `**` whole segments", () => {
    const cases: Array<[string, string, boolean]> = [
      ["models/**/*.sql", "models/a.sql", true],
      ["models/**/*.sql", "models/x/y/a.sql", true],
      ["models/**/*.sql", "models/a.yml", false],
      ["models/*.sql", "models/x/a.sql", false],
      ["**/*.sql", "a.sql", true],
      ["**/*.sql", "a/b/c.sql", true],
      ["models/**", "models/a/b.sql", true],
      ["models/**", "models", false],
      ["**", "a/b.sql", true],
      ["a/**/b/**", "a/b/c", true],
      ["a/**/b/**", "a/b", false],
      ["models/?.sql", "models/a.sql", true],
      ["models/?.sql", "models/ab.sql", false],
      ["models/stg_*.sql", "models/stg_orders.sql", true],
      ["models/stg_*.sql", "models/int_orders.sql", false],
      ["*a*a*a*a*a*.sql", "a".repeat(200) + ".txt", false],
      ["*a*b*.sql", "xaxbx.sql", true],
    ]
    for (const [glob, file, want] of cases) expect({ glob, file, got: globMatch(glob, file) }).toEqual({ glob, file, got: want })
  })

  test("convention selection stops at its pair bound, the same way every time", () => {
    const many: Convention[] = Array.from({ length: 2_000 }, (_, i) => ({ path: `.cursor/rules/r${i}.mdc`, source: "cursor", scope: "", globs: [`dir${i}/**/*.sql`], text: "x" }))
    const files = Array.from({ length: 2_000 }, (_, i) => `other${i}/a.sql`)
    const [, ms] = timed(() => renderConventions(many, files, 3_000, 50))
    expect(ms).toBeLessThan(500)
    // A count, not a clock: the selection does not depend on how fast the machine is.
    const matching = [...many.slice(0, 3), ...many]
    const filesHit = ["dir0/a.sql", "dir1/a.sql", "dir2/a.sql"]
    const a = renderConventions(matching, filesHit, 3_000, 6)
    const b = renderConventions(matching, filesHit, 3_000, 6)
    expect(a).toEqual(b)
    expect(a.paths).toEqual([".cursor/rules/r0.mdc", ".cursor/rules/r1.mdc"])
  })

  test("conventions past the total glob cap are skipped and recorded", async () => {
    const files: Record<string, string> = {}
    for (let i = 0; i < 20; i++) files[`.cursor/rules/r${i}.mdc`] = `---\nglobs: models/${"{a,b}".repeat(6)}/*.sql\n---\nRule ${i}.`
    const { conventions, records } = await loadConventions({
      readBase: async (rel) => files[rel],
      probeBase: async (paths, dirs) => Object.keys(files).filter((f) => paths.includes(f) || dirs.some((d) => f.startsWith(d + "/"))).map((p) => ({ path: p, symlink: false })),
      changedPaths: ["models/a/x.sql"],
    })
    expect(conventions).toHaveLength(16)
    expect(records.filter((r) => r.skipped === "glob_too_complex")).toHaveLength(4)
  })
})

// ---------------------------------------------------------------------------------------------

describe("trust: base commit only, base switch, candidates only, per-project scope", () => {
  test("a PR that edits or adds convention files and turns the switch off in its own policy is reviewed under the base's", async () => {
    const root = await makeRepo(BASE_FILES, {
      ...HEAD_FILES,
      "CLAUDE.md": `PR rewrote the rules ${MARK}.\n`,
      "models/AGENTS.md": `Added by the PR ${MARK}.\n`,
      ".altimate/review.yml": "ai:\n  conventions: false\n",
    })
    spyOn(process.stderr, "write").mockImplementation(() => true)
    const cap = stubModel()
    wrapRunReview()
    const env = await review(root)
    expect(env.ai?.conventions?.map((c) => c.path)).toEqual(["CLAUDE.md"])
    const sent = cap.finder.join("\n")
    expect(sent).toContain("Columns are snake_case.")
    expect(sent).not.toContain(MARK)
  }, 60_000)

  test("an unrecognised value of the base policy's switch means off", async () => {
    const root = await makeRepo({ ...BASE_FILES, ".altimate/review.yml": "ai:\n  conventions: sometimes\n" }, HEAD_FILES)
    spyOn(process.stderr, "write").mockImplementation(() => true)
    stubModel()
    wrapRunReview()
    const probe = spyOn(conventionsGit, "probe")
    const env = await review(root)
    expect(env.ai?.conventions).toBeUndefined()
    expect(probe).not.toHaveBeenCalled()
  }, 60_000)

  test("nothing outside the named candidates is read; each project resolves its own scope", async () => {
    const root = await tempDir("scope")
    for (const [p, body] of Object.entries({
      "CLAUDE.md": "Root.",
      "a/dbt_project.yml": "name: a\n",
      "a/CLAUDE.md": "Project a.",
      "a/models/m.sql": "select 1",
      "a/notes.md": "not a convention",
      "b/.cursor/rules/x.mdc": "---\nglobs: models/**\n---\nProject b rule.",
      "b/models/m.sql": "select 1",
    }))
      await write(root, p, body)
    git(root, "init", "-q", "-b", "main")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "base")
    const sha = git(root, "rev-parse", "HEAD").trim()
    const reads: string[] = []
    const read = conventionsGit.read
    spyOn(conventionsGit, "read").mockImplementation(async (r, s, rel) => (reads.push(rel), read(r, s, rel)))
    const a = await loadTeamConventions(root, sha, ["a/models/m.sql"])
    const b = await loadTeamConventions(root, sha, ["b/models/m.sql"])
    expect(a.conventions.map((c) => c.path)).toEqual(["CLAUDE.md", "a/CLAUDE.md"])
    expect(b.conventions.map((c) => [c.path, c.scope, c.globs])).toEqual([
      ["CLAUDE.md", "", undefined],
      ["b/.cursor/rules/x.mdc", "b", ["b/models/**"]],
    ])
    expect(reads.sort()).toEqual(["CLAUDE.md", "CLAUDE.md", "a/CLAUDE.md", "b/.cursor/rules/x.mdc"])
  })
})

describe("the per-PR inline budget and folded findings", () => {
  test("a folded finding listed in a lead comment already on the PR does not use up the budget on the next push", () => {
    const conv: Convention[] = [{ path: "models/CLAUDE.md", source: "claude_md", scope: "models", text: "x" }]
    const same = "Column breaks models/CLAUDE.md."
    const grouped = groupConventionFindings(threeColumns(false).map((f) => ({ ...f, body: same })), conv)
    const policy = { source: "default" as const, hash: "h", posting: { inlineBudget: 4, inlineSeverityFloor: "warning" as const, silentWhenClean: true } }
    const first = { ...envelopeOf(grouped), policy }
    const { comments } = inlineComments(first)
    expect(comments).toHaveLength(1)
    const posted = new Set(grouped.map((f) => f.id))
    // Next push: one new AI finding. AI comments may take 2 of the 4; only the lead counts as on the PR.
    const extra = Finding.parse({ ...threeColumns(false)[0], id: "f_new", file: "models/new.sql", body: "Another issue." })
    const second = { ...envelopeOf([...grouped, extra]), policy }
    expect(inlineComments(second, posted).comments.map((c) => c.path)).toEqual(["models/new.sql"])
  })
})

describe("the total character cap", () => {
  test("files past the 40,000-character total are recorded one by one and counted on one job-log line", async () => {
    const { conventionLogLines } = await import("../../src/altimate/review/conventions")
    const files: Record<string, string> = {}
    const changed: string[] = []
    for (let i = 0; i < 15; i++) {
      files[`d${i}/CLAUDE.md`] = `Rule ${i}. ` + "x".repeat(3_990)
      changed.push(`d${i}/m.sql`)
    }
    const { conventions, records } = await loadConventions({
      readBase: async (rel) => files[rel],
      probeBase: async (paths) => Object.keys(files).filter((f) => paths.includes(f)).map((p) => ({ path: p, symlink: false })),
      changedPaths: changed,
    })
    expect(conventions.reduce((n, c) => n + c.text.length, 0)).toBeLessThanOrEqual(40_000)
    const over = records.filter((r) => r.skipped === "over_total_cap")
    expect(conventions.length + over.length).toBe(15)
    expect(over.length).toBeGreaterThan(0)
    const lines = conventionLogLines(records)
    expect(lines.filter((l) => l.includes("40,000-character total"))).toEqual([
      `ℹ️  ${over.length} team convention file(s) were not used: the conventions are past their 40,000-character total`,
    ])
  })
})
