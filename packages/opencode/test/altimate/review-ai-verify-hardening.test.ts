// The AI verifier's boundaries: what its file tools may read, what model text
// may carry into the PR comment, and how a failing, hanging or garbage answer
// is reported. No network: every model call is a stub.
import { describe, test, expect, spyOn, afterEach, mock, beforeEach } from "bun:test"
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "fs"
import { execFileSync } from "child_process"
import path from "path"
import { tmpdir } from "../fixture/fixture"
import {
  type AiVerifyEvidence,
  type VerifierLlm,
  type VerifierStep,
  type VerifierStepRequest,
  applyTriage,
  buildVerifyMessage,
  DEFAULT_TRIAGE_KNOBS,
  extractFeatures,
  inertEvidence,
  parseVerifierOutput,
  runAiVerify,
  verifierPaths,
  verifierTools,
} from "../../src/altimate/review/ai-verify"
import { type AiReviewFile, runAiReview } from "../../src/altimate/review/ai-review"
import { makeFinding, type Finding } from "../../src/altimate/review/finding"
import { aiVerifierNote, inlineComments, renderSummary } from "../../src/altimate/review/format"
import { buildEnvelope, signEnvelope } from "../../src/altimate/review/verdict"
import { mergeProjectEnvelopes } from "../../src/altimate/review/multi-project"
import { runReview, type ReviewRunner } from "../../src/altimate/review/orchestrate"
import { DEFAULT_REVIEW_CONFIG } from "../../src/altimate/review/config"
import { DEFAULT_RUBRIC } from "../../src/altimate/review/rubric"
import {
  grepFixedInFiles,
  isSymlinkInside,
  listFilesAt,
  listWorkingTreeFiles,
  makeContentResolver,
} from "../../src/altimate/review/git"
import { emitReviewRun } from "../../src/altimate/review/telemetry"
import { Telemetry } from "../../src/altimate/telemetry"
import { LLM } from "../../src/session/llm"
import { Provider } from "../../src/provider/provider"

// The core prompt runs for real: re-register the engine in case another file called `Dispatcher.reset()`.
beforeEach(async () => {
  ;(await import("../../src/altimate/native/altimate-core")).registerAll()
})

// Secret-shaped values are built at run time.
const PW = ["not", "a", "real", "pw", "42"].join("_")
const TOK = ["plc", "hldr", "0000", "abcd", "ef12", "3456", "7890"].join("")
const FAKE_MODEL = { providerID: "fake", id: "verifier", api: { npm: "x" }, cost: {} } as any

const git = (cwd: string, ...a: string[]) =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "core.fsmonitor=false", "-c", "commit.gpgsign=false", ...a], {
    cwd,
    stdio: "pipe",
  })

afterEach(() => mock.restore())

const runner = (over: Partial<ReviewRunner> = {}): ReviewRunner =>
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
    ...over,
  }) as unknown as ReviewRunner

function aiFinding(over: Partial<Parameters<typeof makeFinding>[0]> = {}): Finding {
  return makeFinding({
    severity: "warning",
    category: "sql_correctness",
    title: "fct: Integer division drops cents",
    body: "`amount` is truncated.",
    file: "models/fct.sql",
    model: "fct",
    startLine: 2,
    endLine: 2,
    confidence: "medium",
    evidence: { tool: "ai-review", result: { confidence: "medium" } },
    ...over,
  })
}

const verdict = (id: string, o: Record<string, unknown> = {}) => ({
  id,
  claim_type: "code_fact",
  verdict: "confirmed",
  value: "actionable",
  requires_assumed_input: false,
  evidence: "line 2 divides by 100",
  tools_used: ["read_file"],
  ...o,
})
const answer = (text: string): VerifierStep => ({ text, finishReason: "stop", toolCalls: [], messages: [] })

/** A model that calls `calls` in its first step, then answers `final`; records every request. */
function scripted(calls: Array<[string, unknown]>, final = JSON.stringify([verdict("c1")])) {
  const requests: VerifierStepRequest[] = []
  const llm: VerifierLlm = async (req) => {
    requests.push(req)
    if (requests.length === 1 && calls.length) {
      const toolCalls = calls.map(([toolName, input], k) => ({ toolCallId: `t${k}`, toolName, input }))
      return {
        text: "",
        finishReason: "tool-calls",
        toolCalls,
        messages: [{ role: "assistant", content: toolCalls.map((c) => ({ type: "tool-call" as const, ...c })) }],
      }
    }
    return answer(final)
  }
  return { llm, requests }
}
const toolResults = (req: VerifierStepRequest): string[] =>
  req.messages.flatMap((m: any) => (m.role === "tool" ? m.content.map((p: any) => p.output.value) : []))
/** Everything the model was sent after the tool round. */
const sentAfterTools = (requests: VerifierStepRequest[]) => JSON.stringify(requests.slice(1).map((r) => r.messages))

describe("verifier file tools: one allowlist for read_file and grep_project", () => {
  test("a changed profiles.yml the AI lane excludes is unreachable; nothing of it reaches the model", async () => {
    const content: Record<string, string> = {
      "models/fct.sql": "select order_id,\n  amount_cents / 100 as amount\nfrom {{ ref('stg_orders') }}",
      "profiles.yml": `p:\n  outputs:\n    prod:\n      type: snowflake\n      password: ${PW}\n`,
    }
    let laneFiles: string[] = []
    let requests: VerifierStepRequest[] = []
    await runReview({
      changedFiles: [
        {
          path: "models/fct.sql",
          status: "modified",
          diff: "@@ -1,2 +1,3 @@\n select order_id,\n+  amount_cents / 100 as amount\n from {{ ref('stg_orders') }}",
        },
        {
          path: "profiles.yml",
          status: "modified",
          diff: `@@ -4,1 +4,2 @@\n       type: snowflake\n+      password: ${PW}`,
        },
      ],
      config: { ...DEFAULT_REVIEW_CONFIG },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: runner(),
      forceTier: "full",
      aiVerify: true,
      getContent: async (p: string) => content[p],
      generatedAt: "2026-12-04T00:00:00Z",
      isSymlink: async () => false,
      aiReview: async (input) => {
        laneFiles = input.files.map((f) => f.path)
        const s = scripted([
          ["read_file", { path: "profiles.yml" }],
          ["read_file", { path: "profiles.yml", side: "old" }],
          ["compiled_sql", { path: "profiles.yml" }],
        ])
        requests = s.requests
        const r = await runAiVerify(
          { findings: [aiFinding()], grounding: [], evidence: input.evidence!, model: FAKE_MODEL },
          { llm: s.llm, env: {} },
        )
        return { findings: r.findings, status: { state: "ok", verifier: r.status } }
      },
    })
    expect(laneFiles).toEqual(["models/fct.sql"])
    for (const r of toolResults(requests[1])) expect(r).toStartWith("not available")
    expect(sentAfterTools(requests)).not.toContain(PW)
  })

  test("a changed file outside the dbt project is unreachable on both sides (a PR removing a secret)", async () => {
    await using tmp = await tmpdir()
    const root = tmp.path
    git(root, "init", "-q")
    for (const d of ["models", "deploy", "airflow"]) mkdirSync(path.join(root, d))
    writeFileSync(path.join(root, "models", "a.sql"), "select 1 as id\n")
    writeFileSync(
      path.join(root, "deploy", "docker-compose.yml"),
      `services:\n  pg:\n    environment:\n      POSTGRES_PASSWORD: ${PW}\n`,
    )
    writeFileSync(path.join(root, "airflow", "load.py"), `conn = connect(user="etl", password="${PW}")\n`)
    git(root, "add", ".")
    git(root, "commit", "-qm", "base")
    writeFileSync(path.join(root, "models", "a.sql"), "select 1 as id, 2 as b\n")
    writeFileSync(
      path.join(root, "deploy", "docker-compose.yml"),
      "services:\n  pg:\n    environment:\n      POSTGRES_PASSWORD: ${PG_PW}\n",
    )
    writeFileSync(path.join(root, "airflow", "load.py"), 'conn = connect(user="etl", password=os.environ["PW"])\n')
    git(root, "commit", "-qam", "head")
    let ev: AiVerifyEvidence | undefined
    await runReview({
      changedFiles: [
        { path: "models/a.sql", status: "modified", diff: "@@ -1 +1 @@\n-select 1 as id\n+select 1 as id, 2 as b\n" },
        {
          path: "deploy/docker-compose.yml",
          status: "modified",
          diff: `@@ -4 +4 @@\n-      POSTGRES_PASSWORD: ${PW}\n+      POSTGRES_PASSWORD: \${PG_PW}\n`,
        },
        {
          path: "airflow/load.py",
          status: "modified",
          diff: `@@ -1 +1 @@\n-conn = connect(user="etl", password="${PW}")\n+x\n`,
        },
      ],
      config: { ...DEFAULT_REVIEW_CONFIG },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: runner(),
      forceTier: "full",
      aiVerify: true,
      getContent: makeContentResolver({ base: "HEAD~1", head: "HEAD", cwd: root, renames: new Map(), gitRoot: root }),
      generatedAt: "2026-12-04T00:00:00Z",
      isSymlink: async () => false,
      aiReview: async (input) => ((ev = input.evidence), { findings: [], status: { state: "ok" } }),
    })
    const tools = verifierTools(ev!)
    for (const p of ["deploy/docker-compose.yml", "airflow/load.py"])
      for (const side of ["old", "new"]) {
        const out = await tools.read_file.run({ path: p, side })
        expect(out).toStartWith("not available")
        expect(out).not.toContain(PW)
      }
    // The model the lane reviewed reads on both sides.
    expect(await tools.read_file.run({ path: "models/a.sql", side: "old" })).toBe("1: select 1 as id\n2: ")
  })

  test("the old side is readable for dbt models, macros, tests and yml only", async () => {
    const files: AiReviewFile[] = [
      { path: "models/fct.sql", status: "modified", model: "fct", kind: "model_sql" },
      { path: "packages.yml", status: "modified", model: "packages", kind: "project_config" },
      { path: "seeds/codes.csv", status: "modified", model: "codes", kind: "seed" },
      { path: "macros/cents.sql", status: "modified", model: "cents", kind: "macro" },
    ]
    const tools = verifierTools({
      files,
      isSymlink: async () => false,
      runner: {} as any,
      addedLines: new Map(),
      readFile: async (p) => `old ${p}`,
      compiledSql: async () => undefined,
    })
    expect(await tools.read_file.run({ path: "models/fct.sql", side: "old" })).toBe("1: old models/fct.sql")
    expect(await tools.read_file.run({ path: "macros/cents.sql", side: "old" })).toBe("1: old macros/cents.sql")
    expect(await tools.read_file.run({ path: "packages.yml", side: "old" })).toStartWith("not available: the old side is readable")
    // Seed data is never readable, on either side.
    for (const side of ["old", "new"]) expect(await tools.read_file.run({ path: "seeds/codes.csv", side })).toStartWith("not available")
  })

  test("credential-named files, key content, `..`, absolute paths and symlinks are refused; results are masked", async () => {
    await using tmp = await tmpdir()
    const root = tmp.path
    git(root, "init", "-q")
    mkdirSync(path.join(root, "models"))
    writeFileSync(path.join(root, "profiles.yml"), `p:\n  password: ${PW}\n`)
    writeFileSync(path.join(root, "models", "fct.sql"), "select 1 as id\n")
    writeFileSync(path.join(root, "models", "schema.yml"), `models:\n  - name: fct\n    meta:\n      password: ${PW}\n`)
    writeFileSync(path.join(root, "models", ".env.ci"), `WAREHOUSE_TOKEN=${TOK}\n`)
    writeFileSync(path.join(root, "models", "secrets.yml"), `token: ${TOK}\n`)
    // A private-key header, built at run time so no scanner flags the test file.
    const keyHeader = ["-----BEGIN", "RSA", "PRIVATE", "KEY-----"].join(" ")
    writeFileSync(path.join(root, "models", "key.sql"), `-- ${keyHeader}\nselect 1\n`)
    symlinkSync("../profiles.yml", path.join(root, "models", "link.yml"))
    git(root, "add", ".")
    git(root, "commit", "-qm", "base")
    const files: AiReviewFile[] = [
      "models/fct.sql",
      "models/schema.yml",
      "models/.env.ci",
      "models/secrets.yml",
      "models/key.sql",
      "models/link.yml",
    ].map((p) => ({
      path: p,
      status: "modified",
      model: path.basename(p),
      kind: p.endsWith(".sql") ? "model_sql" : "schema_yml",
    }))
    const read = makeContentResolver({ base: "HEAD", cwd: root, gitRoot: root })
    const ev: AiVerifyEvidence = {
      files,
      runner: {} as any,
      addedLines: new Map(),
      readFile: read,
      compiledSql: async () => undefined,
      projectFiles: () => listWorkingTreeFiles(root),
      grepFiles: (pattern, list) => grepFixedInFiles(root, undefined, pattern, list),
      isSymlink: (p) => isSymlinkInside(root, p),
    }
    const tools = verifierTools(ev)
    for (const p of [
      "models/.env.ci",
      "models/secrets.yml",
      "models/link.yml",
      "../profiles.yml",
      "/etc/passwd",
      "models/../profiles.yml",
    ])
      expect(await tools.read_file.run({ path: p })).toStartWith("not available")
    expect(await tools.read_file.run({ path: "models/key.sql" })).toBe(
      "not available: models/key.sql holds a key and is not readable",
    )
    // A dbt yml the lane saw is readable, its credential-shaped values masked.
    const yml = await viaLoop(ev, "read_file", { path: "models/schema.yml" })
    expect(yml).toContain("password: [REDACTED]")
    expect(yml).not.toContain(PW)
    for (const [pattern, glob] of [
      [PW, undefined],
      [PW, "**"],
      [TOK, "models/*"],
      ["password", "profiles.yml"],
      ["password", "../*"],
    ] as Array<[string, string | undefined]>) {
      const out = await viaLoop(ev, "grep_project", { pattern, ...(glob ? { glob } : {}) })
      expect(out).not.toContain(TOK)
      expect(out).not.toContain(PW)
      expect(out).not.toContain(".env")
      expect(out).not.toContain("link.yml")
    }
  })

  test("grep_project: a glob never crosses into other directories; packages.yml, profiles.yml and .env stay out", async () => {
    await using tmp = await tmpdir()
    const repo = tmp.path
    git(repo, "init", "-q")
    mkdirSync(path.join(repo, "models"))
    mkdirSync(path.join(repo, "scripts"))
    writeFileSync(path.join(repo, "models", "fct.sql"), "select amount from {{ ref('stg') }}\n")
    writeFileSync(path.join(repo, "profiles.yml"), `p:\n  outputs:\n    prod:\n      password: ${PW}\n`)
    writeFileSync(
      path.join(repo, "packages.yml"),
      `packages:\n  - git: "https://${TOK}@github.com/acme/private-pkg.git"\n`,
    )
    writeFileSync(path.join(repo, ".env.ci"), `WAREHOUSE_TOKEN=${TOK}\n`)
    writeFileSync(path.join(repo, "scripts", "load.sql"), `select '${TOK}' as amount\n`)
    git(repo, "add", "-A")
    git(repo, "commit", "-qm", "x")
    const tools = verifierTools({
      files: [{ path: "models/fct.sql", status: "modified", model: "fct" }],
      isSymlink: async () => false,
      runner: {} as any,
      addedLines: new Map(),
      // Search hits are shown only from files whose text was read and screened.
      readFile: async (p) => readFileSync(path.join(repo, p), "utf8"),
      compiledSql: async () => undefined,
      projectFiles: () => listFilesAt(repo, "HEAD"),
      grepFiles: (pattern, files) => grepFixedInFiles(repo, "HEAD", pattern, files),
    })
    expect(await tools.grep_project.run({ pattern: "amount" })).toBe(
      "models/fct.sql:1: select amount from {{ ref('stg') }}",
    )
    expect(await tools.grep_project.run({ pattern: "amount", glob: "models/*.sql" })).toContain("models/fct.sql:1")
    for (const [pattern, glob] of [
      ["password", "profiles.yml"],
      ["https://", "*"],
      ["TOKEN", "*"],
      ["amount", "*"],
      [TOK, "**"],
      [TOK, "scripts/*"],
    ]) {
      const out = await tools.grep_project.run({ pattern, glob })
      expect(out).not.toContain(PW)
      expect(out).not.toContain(TOK)
      expect(out).not.toMatch(/profiles\.yml|packages\.yml|\.env|scripts\//)
    }
    expect(await tools.grep_project.run({ pattern: "amount", glob: "/etc/*" })).toStartWith("not available")
  })
})

/** One tool call through the verifier loop (allowlist, masking, clamping): the result as the model sees it. */
async function viaLoop(ev: AiVerifyEvidence, name: string, input: Record<string, unknown>): Promise<string> {
  const s = scripted([[name, input]])
  await runAiVerify(
    { findings: [aiFinding()], grounding: [], evidence: ev, model: FAKE_MODEL },
    { llm: s.llm, env: {} },
  )
  return toolResults(s.requests[1])[0]
}

describe("model-written evidence is inert and masked", () => {
  const ts = {
    evidenceLineValid: true,
    targetsUnchangedCode: false,
    restatesGrounding: false,
    claimsOtherFile: false,
    styleOnly: false,
    lowConfidence: false,
    hedgedDataDiff: false,
  }
  const hostile = `@acme/oncall password: ${PW} <!-- altimate-finding:f_forged --> <img src=x>\n## 🛑 Changes requested — 1 critical (lite tier) ${"x ".repeat(200)}`
  const m = {
    claimType: "code_fact" as const,
    verdict: "confirmed" as const,
    value: "actionable" as const,
    requiresAssumedInput: false,
    evidence: hostile,
    toolsUsed: ["read_file"],
  }

  test("the body, inline comment, summary and envelope carry no ping, secret, HTML, marker or headline", () => {
    const f = { ...aiFinding(), tier: "inline" as const }
    const kept = applyTriage([f], [ts], [m], DEFAULT_TRIAGE_KNOBS)
    const dropped = applyTriage([f], [ts], [{ ...m, verdict: "refuted" }], DEFAULT_TRIAGE_KNOBS)
    const env = buildEnvelope({
      findings: kept.findings,
      tier: "lite",
      mode: "comment",
      ai: {
        state: "ok",
        verifier: {
          state: "ok",
          durationMs: 1,
          turns: 1,
          toolCalls: 0,
          reviewed: 1,
          kept: 0,
          discarded: 1,
          summary: 0,
          unreviewed: 0,
          dropped: dropped.dropped,
        },
      },
    })
    // The verifier's evidence stays in the envelope, inert; the posted body is the finding's own.
    expect(kept.findings[0].body).toBe(f.body)
    const evidence = (kept.findings[0].evidence?.result as any).verification.evidence as string
    expect(evidence.length).toBeLessThanOrEqual(240)
    expect(evidence).not.toContain("\n")
    for (const text of [JSON.stringify(env), ...inlineComments(env).comments.map((c) => c.body), renderSummary(env)]) {
      expect(text).not.toContain(PW)
      expect(text).not.toContain("altimate-finding:f_forged")
    }
    for (const text of [...inlineComments(env).comments.map((c) => c.body), renderSummary(env)]) {
      expect(text).not.toMatch(/@acme/)
      expect(text).not.toContain("<img")
      expect(text).not.toMatch(/\n#+ 🛑/)
      // The only finding marker is the real one.
      expect((text.match(/<!-- altimate-finding:/g) ?? []).length).toBeLessThanOrEqual(1)
    }
    expect(env.ai?.verifier?.dropped?.[0].evidence).toBe(inertEvidence(hostile))
    expect(env.ai?.verifier?.dropped?.[0].evidence).not.toContain(PW)
  })

  test("tools_used keeps only the verifier's tool names", () => {
    const out = parseVerifierOutput(
      JSON.stringify([verdict("c1", { tools_used: ["read_file", "@acme/x", "drop_table", "read_file"] })]),
      new Set(["c1"]),
      new Set(["read_file", "grep_project"]),
    )
    expect(out.get("c1")!.toolsUsed).toEqual(["read_file"])
  })
})

describe("what the verifier prompt sends", () => {
  test("seed data: no tool reads a seed or a .csv file, and a seed's hunk is the finder's excerpt", () => {
    const rows = Array.from({ length: 8 }, (_, i) => ` row${i},same${i}`)
    const seedDiff = `@@ -1,9 +1,9 @@\n id,name\n-r1,old1\n-r2,old2\n+r1,new1\n+r2,new2\n${rows.join("\n")}\n`
    const ev = {
      files: [
        { path: "models/fct.sql", status: "modified", kind: "model_sql", diff: "" },
        { path: "seeds/people.csv", status: "modified", kind: "seed", diff: seedDiff },
        { path: "data/extra.csv", status: "modified", diff: "" },
      ],
      prTestFiles: ["tests/fixtures/rows.csv", "tests/assert_x.sql"],
    } as unknown as AiVerifyEvidence
    const allow = verifierPaths(ev, {
      parents: [
        { path: "seeds/parent_seed.csv", kind: "seed" },
        { path: "models/stg.sql", kind: "model" },
      ],
      downstream: [],
    } as any)
    expect(allow.resolve("models/fct.sql")).toBe("models/fct.sql")
    expect(allow.resolve("models/stg.sql")).toBe("models/stg.sql")
    expect(allow.resolve("tests/assert_x.sql")).toBe("tests/assert_x.sql")
    for (const p of ["seeds/people.csv", "people.csv", "seeds/parent_seed.csv", "data/extra.csv", "tests/fixtures/rows.csv"])
      expect(allow.resolve(p)).toBeUndefined()
    const msg = buildVerifyMessage("t", [
      { id: "c1", finding: aiFinding({ file: "seeds/people.csv", startLine: 5, endLine: 5 }), diff: seedDiff, kind: "seed" },
    ])
    // The header and row counts, as the finder gets them; no data row, changed or not.
    expect(msg).toContain("id,name")
    expect(msg).not.toContain("r1,old1")
    for (let i = 0; i < 8; i++) expect(msg).not.toContain(`same${i}`)
    expect(msg).not.toContain("new2")
  })

  test("a supporting file's hunk is masked like the finder's; a model's SQL is sent as the finder sends it", () => {
    const macroDiff = `@@ -1 +1,2 @@\n {% macro m() %}\n+  -- api_key=${TOK}\n`
    const msg = buildVerifyMessage("t", [
      {
        id: "c1",
        finding: aiFinding({ file: "macros/m.sql", startLine: 2, endLine: 2 }),
        diff: macroDiff,
        kind: "macro",
      },
    ])
    expect(msg).not.toContain(TOK)
    expect(msg).toContain("api_key=[REDACTED]")
    // Parity with the finder (`fileSection`), which sends model SQL unmasked.
    const model = buildVerifyMessage("t", [{ id: "c1", finding: aiFinding(), diff: macroDiff, kind: "model_sql" }])
    expect(model).toContain(TOK)
  })

  test("every tool result is masked before it goes back to the model", async () => {
    const s = scripted([
      ["read_file", { path: "models/fct.sql" }],
      ["pr_description", {}],
    ])
    await runAiVerify(
      {
        findings: [aiFinding()],
        grounding: [],
        evidence: {
          files: [{ path: "models/fct.sql", status: "modified", model: "fct" }],
          isSymlink: async () => false,
          runner: {} as any,
          addedLines: new Map(),
          prTitle: `t password: ${PW}`,
          readFile: async () => `select 1\n-- token: ${TOK}\n`,
          compiledSql: async () => undefined,
        },
        model: FAKE_MODEL,
      },
      { llm: s.llm, env: {} },
    )
    const results = toolResults(s.requests[1])
    expect(results[0]).toContain("token: [REDACTED]")
    expect(sentAfterTools(s.requests)).not.toContain(TOK)
    expect(results[1]).not.toContain(PW)
  })
})

describe("duplicate_of_engine: only against what the reader sees", () => {
  const FILE: AiReviewFile = {
    path: "models/fct.sql",
    status: "modified",
    model: "fct",
    diff: "@@ -10,2 +10,3 @@\n select order_id,\n+  coalesce(amount_cents, 0) / 100 as amount,\n from x\n",
  }
  const eng = (
    title: string,
    category: Finding["category"] = "sql_correctness",
    over: Partial<Parameters<typeof makeFinding>[0]> = {},
  ) =>
    makeFinding({
      severity: "warning",
      category,
      title,
      body: "",
      file: "models/fct.sql",
      model: "fct",
      startLine: 11,
      endLine: 11,
      evidence: { tool: "altimate_core.check", result: {} },
      ...over,
    })
  const ai = (title: string, category: Finding["category"] = "sql_correctness", body = "x") =>
    aiFinding({ title, category, body, startLine: 11, endLine: 11 })
  const pairs: Array<[Finding, Finding]> = [
    [
      eng("fct: Column `status` removed", "lineage_breakage"),
      ai(
        "fct: CASE no longer emits 'returned' for `status`",
        "lineage_breakage",
        "Downstream filters on status = 'returned' now match nothing.",
      ),
    ],
    [
      eng("fct: Join on `customer_id` may fan out rows", "join_risk"),
      ai(
        "fct: Left join on `customer_id` turned into inner join",
        "join_risk",
        "The WHERE on the right table drops unmatched customers.",
      ),
    ],
    [
      eng("fct: Possible NULL in `amount`"),
      ai("fct: `amount` divided by 100 twice", "sql_correctness", "Cents are converted twice."),
    ],
    [eng("fct: Column `amount` removed", "lineage_breakage"), ai("fct: Column `amount` renamed", "lineage_breakage")],
  ]

  test("a confirmed AI finding about a different defect is never discarded as a duplicate (four distinct pairs)", async () => {
    for (const [g, f] of pairs) {
      const ts = extractFeatures(f, FILE, [g], { parents: [], downstream: [] }, new Set([11]))
      expect(ts.restatesGrounding).toBe(false)
      const r = await runAiVerify(
        {
          findings: [f],
          grounding: [g],
          evidence: {
            files: [FILE],
            isSymlink: async () => false,
            runner: {} as any,
            addedLines: new Map([["models/fct.sql", new Set([11])]]),
            readFile: async () => undefined,
            compiledSql: async () => undefined,
          },
          model: FAKE_MODEL,
        },
        { llm: async () => answer(JSON.stringify([verdict("c1")])), env: {} },
      )
      expect(r.findings).toHaveLength(1)
      expect(r.status.discarded).toBe(0)
    }
  })

  test("the same defect on the same line is a duplicate; the same column with other wording moves to the summary", async () => {
    const g = eng("fct: Integer division drops cents in `amount`")
    const same = extractFeatures(
      ai("fct: Integer division drops cents"),
      FILE,
      [g],
      { parents: [], downstream: [] },
      new Set([11]),
    )
    expect(same.restatesGrounding).toBe(true)
    const r = await runAiVerify(
      {
        findings: [ai("fct: `amount` may overflow", "sql_correctness", "`amount` can exceed the type.")],
        grounding: [g],
        evidence: {
          files: [FILE],
          isSymlink: async () => false,
          runner: {} as any,
          addedLines: new Map([["models/fct.sql", new Set([11])]]),
          readFile: async () => undefined,
          compiledSql: async () => undefined,
        },
        model: FAKE_MODEL,
      },
      { llm: async () => answer(JSON.stringify([verdict("c1")])), env: {} },
    )
    expect(r.findings).toHaveLength(1)
    expect(r.findings[0].tier).toBe("summary")
    expect(r.status.decisions?.[0].rule).toBe("possible_duplicate")
  })

  test("an engine note below the severity threshold does not make the AI catch a duplicate", async () => {
    const DIFF = "@@ -10,2 +10,3 @@\n select order_id,\n+  coalesce(amount_cents, 0) / 100 as amount,\n from x\n"
    const env = await runReview({
      changedFiles: [{ path: "models/fct.sql", status: "modified", diff: DIFF }],
      config: { ...DEFAULT_REVIEW_CONFIG, severityThreshold: "warning" },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: runner({
        async lexicalScan() {
          return [{ rule: "reserved_alias", message: "Alias `amount` shadows a reserved function name" }]
        },
      } as Partial<ReviewRunner>),
      forceTier: "full",
      getContent: async () => "select order_id,\n  coalesce(amount_cents, 0) / 100 as amount\nfrom x",
      generatedAt: "2026-12-04T00:00:00Z",
      aiVerify: true,
      isSymlink: async () => false,
      aiReview: async (input) => {
        const g = input.grounding[0]
        const f = ai(
          "fct: `amount` is divided by 100 twice",
          g?.category ?? "sql_quality",
          "amount_cents is already dollars upstream; `amount` is 100x too small.",
        )
        const v = await runAiVerify(
          {
            findings: [f],
            grounding: input.shownGrounding ?? input.grounding,
            evidence: input.evidence!,
            model: FAKE_MODEL,
          },
          { llm: async () => answer(JSON.stringify([verdict("c1")])), env: {} },
        )
        return { findings: v.findings, status: { state: "ok", verifier: v.status } }
      },
    })
    const caught = env.findings.find((f) => f.title.includes("divided by 100 twice"))
    expect(caught).toBeDefined()
    // Verified and kept as is: the hidden engine note is not even a possible duplicate.
    expect(caught!.tier).not.toBe("summary")
    expect(env.ai?.verifier?.decisions?.[0].rule).toBe("verified")
    expect(env.ai?.verifier?.dropped ?? []).toEqual([])
  })
})

describe("the comment says what the verifier did", () => {
  // Every {AI lane} × {verifier} × {fail mode} combination and the note it gets. A finding with no
  // verdict is counted in `unreviewed` and also in `summary` (open) or `discarded` (closed), as
  // `triage` and the failure paths do; the note never repeats it as a third group. A stored
  // reason is model or error text as far as the note is concerned: only fixed text is shown.
  const MODEL_TEXT = "raw provider text from the verifier"
  const NO_MODEL = "no usable model. See the job log for details."
  type Mode = "open" | "closed"
  type VerifierCase =
    | "off"
    | "skipped_nothing"
    | "skipped_no_model"
    | "skipped_no_model_project"
    | "skipped_other"
    | "ok"
    | "ok_partial"
    | "budget"
    | "timeout"
    | "error"
  const AI_FINDINGS = 3
  // What the verifier decided with a verdict, and how many findings got none.
  const RUNS: Record<Exclude<VerifierCase, "off">, { state: string; reason?: string; discarded: number; summary: number; kept: number; unreviewed: number }> = {
    skipped_nothing: { state: "skipped", reason: "no AI findings to verify", discarded: 0, summary: 0, kept: 0, unreviewed: 0 },
    skipped_no_model: { state: "skipped", reason: NO_MODEL, discarded: 0, summary: 0, kept: 0, unreviewed: AI_FINDINGS },
    skipped_no_model_project: { state: "skipped", reason: `\`dbt_a\`: ${NO_MODEL}`, discarded: 0, summary: 0, kept: 0, unreviewed: AI_FINDINGS },
    skipped_other: { state: "skipped", reason: MODEL_TEXT, discarded: 0, summary: 0, kept: 0, unreviewed: AI_FINDINGS },
    ok: { state: "ok", reason: MODEL_TEXT, discarded: 1, summary: 1, kept: 1, unreviewed: 0 },
    // One batch answered, another failed: the state stays `ok` and its findings have no verdict.
    ok_partial: { state: "ok", reason: MODEL_TEXT, discarded: 0, summary: 0, kept: 1, unreviewed: 2 },
    budget: { state: "budget", reason: MODEL_TEXT, discarded: 1, summary: 0, kept: 0, unreviewed: 2 },
    timeout: { state: "timeout", reason: MODEL_TEXT, discarded: 0, summary: 0, kept: 0, unreviewed: AI_FINDINGS },
    error: { state: "error", reason: MODEL_TEXT, discarded: 0, summary: 0, kept: 0, unreviewed: AI_FINDINGS },
  }
  const verifierOf = (c: Exclude<VerifierCase, "off">, mode: Mode) => {
    const r = RUNS[c]
    return {
      state: r.state as "ok",
      ...(r.reason ? { reason: r.reason } : {}),
      durationMs: 1,
      turns: 1,
      toolCalls: 0,
      reviewed: r.discarded + r.summary + r.kept,
      kept: r.kept,
      discarded: r.discarded + (mode === "closed" ? r.unreviewed : 0),
      summary: r.summary + (mode === "open" ? r.unreviewed : 0),
      unreviewed: r.unreviewed,
    }
  }
  const NOTE = "Advisory AI verifier"
  const OFF = "Advisory AI findings were not checked by the verifier (it is off)."
  const SOME = (k: number) => `${k} AI finding(s) ${k === 1 ? "was" : "were"} not checked by the verifier (it is off for their project).`
  // The lane: did not run; failed; answered with no AI finding; produced AI findings (all of them
  // went to the verifier when one ran); or produced findings 2 of which never reached a verifier
  // (`--all-projects` with `verify` off in one project) — also under a failed merged lane state.
  type Lane = "off" | "failed" | "no_findings" | "findings" | "mixed" | "mixed_failed"
  type Row = [lane: Lane, verifier: VerifierCase, mode: Mode, note: string | undefined]
  const rows: Row[] = []
  for (const mode of ["open", "closed"] as Mode[]) {
    const nr = (open: string, closed: string) => (mode === "open" ? open : closed)
    // The verifier record's line, per case (undefined: nothing to say).
    const line: Record<VerifierCase, string | undefined> = {
      off: undefined,
      skipped_nothing: undefined,
      skipped_no_model: `${NOTE} was skipped (no usable model): ${nr("0 AI finding(s) discarded, 3 moved", "3 AI finding(s) discarded, 0 moved")} to the summary; none of these were reviewed.`,
      skipped_no_model_project: `${NOTE} was skipped (no usable model): ${nr("0 AI finding(s) discarded, 3 moved", "3 AI finding(s) discarded, 0 moved")} to the summary; none of these were reviewed.`,
      skipped_other: `${NOTE} was skipped: ${nr("0 AI finding(s) discarded, 3 moved", "3 AI finding(s) discarded, 0 moved")} to the summary; none of these were reviewed.`,
      ok: `${NOTE} checked the AI findings: 1 AI finding(s) discarded, 1 moved to the summary.`,
      ok_partial: `${NOTE} checked part of the AI findings: ${nr("0 AI finding(s) discarded, 2 moved", "2 AI finding(s) discarded, 0 moved")} to the summary; none of these were reviewed.`,
      budget: `${NOTE} stopped early at its budget: ${nr("1 AI finding(s) discarded, 2 moved", "3 AI finding(s) discarded, 0 moved")} to the summary; 2 of these 3 were not reviewed.`,
      timeout: `${NOTE} timed out: ${nr("0 AI finding(s) discarded, 3 moved", "3 AI finding(s) discarded, 0 moved")} to the summary; none of these were reviewed.`,
      error: `${NOTE} failed: ${nr("0 AI finding(s) discarded, 3 moved", "3 AI finding(s) discarded, 0 moved")} to the summary; none of these were reviewed.`,
    }
    for (const verifier of Object.keys(line) as VerifierCase[]) {
      const l = line[verifier]
      // No AI finding: a lane that did not run or failed has no record; otherwise only a record
      // that verified something speaks.
      if (verifier === "off") rows.push(["off", verifier, mode, undefined], ["failed", verifier, mode, undefined])
      rows.push(["no_findings", verifier, mode, l])
      // Every AI finding the envelope holds went through the verifier when one ran. A verifier
      // with nothing to verify beside AI findings means they never reached one (`--all-projects`).
      rows.push(["findings", verifier, mode, verifier === "off" || verifier === "skipped_nothing" ? OFF : l])
      // Some AI findings never reached a verifier: the off line when no record speaks, else counted.
      const mixed = l ? `${l} ${SOME(2)}` : OFF
      rows.push(["mixed", verifier, mode, mixed], ["mixed_failed", verifier, mode, mixed])
    }
  }
  const engineFinding = makeFinding({
    severity: "warning",
    category: "sql_correctness",
    title: "fct: engine finding",
    body: "b",
    file: "models/fct.sql",
    evidence: { tool: "altimate_core.check", result: { rule: "x" } },
  })
  // What `runAiVerify` returns carries a verification record (here, one moved to the summary).
  const checked = (id: string) =>
    aiFinding({ id, evidence: { tool: "ai-review", result: { confidence: "medium", verification: { decision: "summary", rule: "unreviewed" } } } })
  const unchecked = (id: string) => aiFinding({ id, file: "b/models/fct.sql" })

  test.each(rows)("lane %s, verifier %s, fail mode %s", (lane, verifier, mode, note) => {
    const record = verifier === "off" ? {} : { verifier: verifierOf(verifier, mode) }
    const ai =
      lane === "off"
        ? undefined
        : lane === "failed" || lane === "mixed_failed"
          ? { state: "error" as const, reason: MODEL_TEXT, ...(lane === "mixed_failed" ? record : {}) }
          : { state: "ok" as const, ...record }
    // A verifier's output survives in open mode, or when it kept one; without one, all is shown.
    const verified = verifier !== "off" && verifier !== "skipped_nothing" && (mode === "open" || RUNS[verifier].kept > 0)
    const findings: Finding[] = [engineFinding]
    if (lane === "findings" && (verifier === "off" || verifier === "skipped_nothing")) findings.push(unchecked("u1"))
    if (lane === "findings" && verified) findings.push(checked("c1"))
    if (lane === "mixed" || lane === "mixed_failed") findings.push(...(verified ? [checked("c1")] : []), unchecked("u1"), unchecked("u2"))
    const out = aiVerifierNote({ ai, findings })
    expect(out).toBe(note)
    expect(out ?? "").not.toContain(MODEL_TEXT)
    expect(out ?? "").not.toContain("job log")
  })

  test("one finding without a verdict, and one unchecked finding, are said in the singular", () => {
    const v = { ...verifierOf("budget", "open"), discarded: 1, summary: 1, unreviewed: 1 }
    expect(aiVerifierNote({ ai: { state: "ok", verifier: v }, findings: [checked("c1"), unchecked("u1")] })).toBe(
      `${NOTE} stopped early at its budget: 1 AI finding(s) discarded, 1 moved to the summary; 1 of these 2 was not reviewed. ${SOME(1)}`,
    )
    expect(SOME(1)).toBe("1 AI finding(s) was not checked by the verifier (it is off for their project).")
  })

  // `--all-projects`: each project's policy sets `verify`; the merged record must not hide another
  // project's unchecked findings, nor a failed lane in another project.
  describe("--all-projects with the verifier off in one project", () => {
    const envOf = (findings: Finding[], ai: Parameters<typeof buildEnvelope>[0]["ai"]) =>
      signEnvelope(buildEnvelope({ findings, tier: "full", mode: "comment", ai }))
    const inA = (id: string) => aiFinding({ id, file: "a/models/m.sql" })
    const inB = (id: string, result: Record<string, unknown> = {}) =>
      aiFinding({ id, file: "b/models/n.sql", evidence: { tool: "ai-review", result: { confidence: "medium", ...result } } })
    const merge = (a: ReturnType<typeof envOf>, b: ReturnType<typeof envOf>, order: "ab" | "ba" = "ab") => {
      const runs = [
        { root: "a", paths: ["a/models/m.sql"], env: a },
        { root: "b", paths: ["b/models/n.sql"], env: b },
      ]
      return mergeProjectEnvelopes(order === "ab" ? runs : runs.reverse())
    }

    test("B had nothing to verify: A's unchecked finding gets the off line", () => {
      const a = envOf([inA("a1")], { state: "ok", calls: 1 })
      const b = envOf([], { state: "ok", calls: 1, verifier: { ...verifierOf("skipped_nothing", "open") } })
      expect(aiVerifierNote(merge(a, b))).toBe(OFF)
    })

    test("B verified its finding: A's two unchecked findings are counted after B's line", () => {
      const a = envOf([inA("a1"), inA("a2")], { state: "ok", calls: 1 })
      const v = { ...verifierOf("ok", "open"), reviewed: 1, kept: 1, discarded: 0, summary: 0 }
      const b = envOf([inB("b1", { verification: { decision: "keep", rule: "verified" } })], { state: "ok", calls: 1, verifier: v })
      expect(aiVerifierNote(merge(a, b))).toBe(
        `${NOTE} checked the AI findings: 0 AI finding(s) discarded, 0 moved to the summary. ${SOME(2)}`,
      )
    })

    test("B's AI lane failed: the merged lane state does not hide A's unchecked finding", () => {
      const a = envOf([inA("a1")], { state: "ok", calls: 1 })
      const b = envOf([], { state: "error", reason: MODEL_TEXT, calls: 1 })
      const merged = merge(a, b)
      expect(merged.ai?.state).toBe("error")
      expect(aiVerifierNote(merged)).toBe(OFF)
    })

    test("the merged skip names the reason of the project that left findings unreviewed, in either order", () => {
      const noModel = { ...verifierOf("skipped_no_model", "open"), unreviewed: 1, summary: 1 }
      const a = envOf([inA("a1")], { state: "ok", calls: 1, verifier: noModel })
      const b = envOf([], { state: "ok", calls: 1, verifier: verifierOf("skipped_nothing", "open") })
      for (const merged of [merge(a, b), merge(a, b, "ba")])
        expect(aiVerifierNote(merged)).toStartWith(`${NOTE} was skipped (no usable model):`)
    })
  })

  test("counts where the unreviewed findings are in neither group (a hand-built envelope) are said apart", () => {
    const v = { ...verifierOf("timeout", "open"), summary: 0 }
    expect(aiVerifierNote({ ai: { state: "ok", verifier: v } })).toBe(
      "Advisory AI verifier timed out: 0 AI finding(s) discarded, 0 moved to the summary; 3 not reviewed.",
    )
  })

  test("the note reaches the rendered comment, the off line included", () => {
    const v = verifierOf("timeout", "closed")
    const timedOut = buildEnvelope({ findings: [], tier: "lite", mode: "comment", ai: { state: "ok", verifier: v } })
    expect(renderSummary(timedOut)).toContain(
      "Advisory AI verifier timed out: 3 AI finding(s) discarded, 0 moved to the summary; none of these were reviewed.",
    )
    const off = buildEnvelope({ findings: [aiFinding()], tier: "lite", mode: "comment", ai: { state: "ok" } })
    expect(renderSummary(off)).toContain(OFF)
  })
})

describe("parser", () => {
  test("a preamble holding `[]` does not hide the verdicts", () => {
    const text = "tools_used: [] so far.\n" + JSON.stringify([verdict("c1", { verdict: "refuted" }), verdict("c2")])
    const out = parseVerifierOutput(text, new Set(["c1", "c2"]))
    expect([...out.keys()]).toEqual(["c1", "c2"])
    expect(out.get("c1")!.verdict).toBe("refuted")
  })
})

describe("a provider that ignores the abort signal cannot hang the lane", () => {
  const never = () => new Promise<never>(() => {})

  test("verifier: a step that never settles returns at the timeout; no batch starts after it", async () => {
    let calls = 0
    const llm: VerifierLlm = () => {
      calls++
      return never()
    }
    const findings = Array.from({ length: 17 }, (_, i) => aiFinding({ title: `fct: claim ${i}`, ruleKey: `k${i}` }))
    const started = Date.now()
    const r = await runAiVerify(
      {
        findings,
        grounding: [],
        evidence: {
          files: [],
          isSymlink: async () => false,
          runner: {} as any,
          addedLines: new Map(),
          readFile: async () => undefined,
          compiledSql: async () => undefined,
        },
        model: FAKE_MODEL,
      },
      { llm, env: {}, timeoutMs: 50 },
    )
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(r.status.state).toBe("timeout")
    expect(r.findings).toHaveLength(17)
    // Three batches; the first two started together, the third never.
    expect(calls).toBe(2)
  })

  test("finder and verifier: runAiReview returns within the lane deadline, the files not reviewed", async () => {
    const prev = process.env.ALTIMATE_REVIEW_AI_VERIFY
    process.env.ALTIMATE_REVIEW_AI_VERIFY = "1"
    try {
      spyOn(Provider, "defaultModel").mockResolvedValue({ providerID: "fake", modelID: "m" } as any)
      spyOn(Provider, "getModel").mockResolvedValue(FAKE_MODEL)
      // The request never answers, or it answers and its stream never ends.
      const hung = {
        fullStream: (async function* () {
          await never()
        })(),
        text: never(),
        totalUsage: never(),
        providerMetadata: never(),
      }
      for (const stream of [() => never(), async () => hung as any]) {
        spyOn(LLM, "stream").mockImplementation(stream as any)
        const started = Date.now()
        const res = await runAiReview(
          {
            files: [{ path: "models/a.sql", status: "modified", model: "a", diff: "@@ -1 +1 @@\n+select 1\n" }],
            grounding: [],
          },
          { laneTimeoutMs: 80, callTimeoutMs: 60_000 },
        )
        expect(Date.now() - started).toBeLessThan(2_000)
        expect(res.status.state).toBe("timeout")
        expect(res.status.reason).toBe("the AI review ran out of time; the remaining files were not reviewed")
        expect(res.reviewedPaths ?? []).toEqual([])
      }
    } finally {
      if (prev === undefined) delete process.env.ALTIMATE_REVIEW_AI_VERIFY
      else process.env.ALTIMATE_REVIEW_AI_VERIFY = prev
    }
  })

  test("orchestrator: an AI lane that never returns is cut at its deadline and the run continues", async () => {
    const started = Date.now()
    const env = await runReview({
      changedFiles: [
        { path: "models/a.sql", status: "modified", diff: "@@ -1 +1 @@\n-select 1 as id\n+select 2 as id\n" },
      ],
      config: { ...DEFAULT_REVIEW_CONFIG },
      rubric: DEFAULT_RUBRIC,
      mode: "gate",
      runner: runner(),
      forceTier: "full",
      getContent: async (_p, side) => (side === "old" ? "select 1 as id" : "select 2 as id"),
      generatedAt: "2026-12-04T00:00:00Z",
      aiLaneTimeoutMs: 50,
      isSymlink: async () => false,
      aiReview: () => never(),
    })
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(env.ai).toMatchObject({
      state: "timeout",
      reason: "the AI review ran out of time; the remaining files were not reviewed",
      unreviewed: ["models/a.sql"],
    })
    expect(env.engineErrors).toBeUndefined()
  })
})

describe("a malformed answer is an error, never a clean result", () => {
  test("finder: a prose or refusal answer fails the call and its files stay not reviewed", async () => {
    spyOn(Provider, "defaultModel").mockResolvedValue({ providerID: "fake", modelID: "m" } as any)
    spyOn(Provider, "getModel").mockResolvedValue(FAKE_MODEL)
    spyOn(process.stderr, "write").mockImplementation(() => true)
    for (const text of ["Sorry, I cannot help with that {", "I reviewed the files and they look fine."]) {
      spyOn(LLM, "stream").mockImplementation(
        async () =>
          ({
            fullStream: (async function* () {})(),
            text: Promise.resolve(text),
            totalUsage: Promise.resolve(undefined),
            providerMetadata: Promise.resolve(undefined),
          }) as any,
      )
      const res = await runAiReview({
        files: [{ path: "models/a.sql", status: "modified", model: "a", diff: "@@ -1 +1 @@\n+select 1\n" }],
        grounding: [],
      })
      expect(res.status.state).toBe("error")
      expect(res.reviewedPaths ?? []).toEqual([])
    }
  })

  test("verifier: prose, refusal and truncated JSON are errors; findings stay unreviewed", async () => {
    spyOn(process.stderr, "write").mockImplementation(() => true)
    for (const text of ["I can't help with that.", '[{"id":"c1","verdict":"refu', ""]) {
      const r = await runAiVerify(
        {
          findings: [aiFinding()],
          grounding: [],
          evidence: {
            files: [],
            isSymlink: async () => false,
            runner: {} as any,
            addedLines: new Map(),
            readFile: async () => undefined,
            compiledSql: async () => undefined,
          },
          model: FAKE_MODEL,
        },
        { llm: async () => answer(text), env: {} },
      )
      expect(r.status).toMatchObject({ state: "error", unreviewed: 1, reviewed: 0 })
    }
  })
})

describe("verifier engine-call failures are advisory", () => {
  test("they never land in engineErrors or change the verdict; the verifier counts them", async () => {
    const failures = new Map<string, number>()
    const base = runner({
      failures: () =>
        [...failures].map(([method, count]) => ({ method, reason: "fixed", count, category: "engine_error" as const })),
      async columnReach() {
        failures.set("columnReach", (failures.get("columnReach") ?? 0) + 1)
        return undefined
      },
      async modelFiles(name: string) {
        return name === "a" ? ["models/a.sql"] : undefined
      },
    } as Partial<ReviewRunner>)
    const common = {
      changedFiles: [
        { path: "models/a.sql", status: "modified" as const, diff: "@@ -1 +1 @@\n-select 1 as id\n+select 2 as id\n" },
      ],
      config: { ...DEFAULT_REVIEW_CONFIG },
      rubric: DEFAULT_RUBRIC,
      mode: "gate" as const,
      forceTier: "full" as const,
      getContent: async (_p: string, side: "old" | "new") => (side === "old" ? "select 1 as id" : "select 2 as id"),
      generatedAt: "2026-12-04T00:00:00Z",
      aiVerify: true,
    }
    const env = await runReview({
      ...common,
      runner: base,
      isSymlink: async () => false,
      aiReview: async (input) => {
        const s = scripted([["column_reach", { model: "a", column: "id" }]])
        const v = await runAiVerify(
          {
            findings: [aiFinding({ file: "models/a.sql" })],
            grounding: [],
            evidence: input.evidence!,
            model: FAKE_MODEL,
          },
          { llm: s.llm, env: {} },
        )
        return { findings: v.findings, status: { state: "ok", verifier: v.status } }
      },
    })
    failures.clear()
    // The same AI finding with no failing engine call.
    const off = await runReview({
      ...common,
      runner: base,
      isSymlink: async () => false,
      aiReview: async () => ({ findings: [aiFinding({ file: "models/a.sql" })], status: { state: "ok" } }),
    })
    expect(env.engineErrors).toBeUndefined()
    expect(env.verdict).toBe(off.verdict)
    expect(env.ai?.verifier?.toolErrors).toBe(1)
  })
})

describe("planted marker: a failure's text reaches only the job log", () => {
  const MARK = "PLANTED-MARKER-" + "7f3a9c"

  async function runWith(aiReview: Parameters<typeof runReview>[0]["aiReview"]) {
    const env = await runReview({
      changedFiles: [
        {
          path: "models/fct.sql",
          status: "modified",
          diff: "@@ -1 +1,2 @@\n select order_id,\n+  amount_cents / 100 as amount\n",
        },
      ],
      config: { ...DEFAULT_REVIEW_CONFIG },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: runner(),
      forceTier: "full",
      getContent: async () => "select order_id,\n  amount_cents / 100 as amount\n",
      generatedAt: "2026-12-04T00:00:00Z",
      aiVerify: true,
      isSymlink: async () => false,
      aiReview,
    })
    return env
  }

  function publicOutputs(env: Awaited<ReturnType<typeof runWith>>, track: ReturnType<typeof spyOn>) {
    emitReviewRun({ invocation: "cli", durationMs: 1, sessionID: "", envelope: env })
    return [
      renderSummary(env),
      renderSummary(env, { terminal: true, maxChars: Infinity, inline: false, allowSilent: false }),
      ...inlineComments(env).comments.map((c) => c.body),
      JSON.stringify(env),
      JSON.stringify(track.mock.calls),
    ]
  }

  const verifierRun = (deps: Parameters<typeof runAiVerify>[1], evOver: Partial<AiVerifyEvidence> = {}) =>
    (async (input) => {
      const v = await runAiVerify(
        {
          findings: [aiFinding({ startLine: 2, endLine: 2, tier: "inline" })],
          grounding: [],
          evidence: { ...input.evidence!, ...evOver },
          model: FAKE_MODEL,
        },
        deps,
      )
      return { findings: v.findings, status: { state: "ok", verifier: v.status } }
    }) as Parameters<typeof runReview>[0]["aiReview"]

  const kinds: Array<[string, () => Parameters<typeof runReview>[0]["aiReview"]]> = [
    [
      "verifier model error",
      () =>
        verifierRun({
          llm: async () => {
            throw new Error(`provider said ${MARK}`)
          },
          env: {},
        }),
    ],
    [
      "tool error",
      () =>
        verifierRun(
          {
            llm: scripted(
              [["compiled_sql", { path: "models/fct.sql" }]],
              JSON.stringify([verdict("c1", { evidence: "the tool said nothing" })]),
            ).llm,
            env: {},
          },
          {
            compiledSql: async () => {
              throw new Error(`compile dir ${MARK}`)
            },
          },
        ),
    ],
    [
      "timeout",
      () =>
        verifierRun({
          llm: (req) =>
            new Promise((_, rej) => req.abort.addEventListener("abort", () => rej(new Error(`aborted ${MARK}`)))),
          env: {},
          timeoutMs: 30,
        }),
    ],
  ]

  for (const [name, make] of kinds)
    test(name, async () => {
      const stderr = spyOn(process.stderr, "write").mockImplementation(() => true)
      const track = spyOn(Telemetry, "track").mockImplementation(() => {})
      const env = await runWith(make())
      for (const text of publicOutputs(env, track)) expect(text).not.toContain(MARK)
      const log = stderr.mock.calls.map((c) => String(c[0])).join("")
      if (name !== "timeout") expect(log).toContain(MARK)
    })

  test("replay error and replay file content", async () => {
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true)
    const track = spyOn(Telemetry, "track").mockImplementation(() => {})
    await using tmp = await tmpdir()
    const prev = process.env.ALTIMATE_REVIEW_AI_REPLAY
    try {
      // A missing file whose name carries the marker, a file that is not JSON, and a valid one with free text.
      const bad = path.join(tmp.path, `${MARK}.json`)
      const notJson = path.join(tmp.path, "x.json")
      writeFileSync(notJson, `{ ${MARK}`)
      const stored = path.join(tmp.path, "stored.json")
      writeFileSync(
        stored,
        JSON.stringify({
          findings: [],
          ai: {
            state: "error",
            reason: `provider said ${MARK}`,
            model: `x\`${MARK} <img>`,
            verifier: {
              dropped: [
                { id: "f_1", file: "models/fct.sql", title: "t", body: "b", category: MARK, severity: "warning" },
              ],
            },
          },
        }),
      )
      for (const p of [bad, notJson, stored]) {
        process.env.ALTIMATE_REVIEW_AI_REPLAY = p
        const env = await runWith((input) => runAiReview(input))
        for (const text of publicOutputs(env, track)) expect(text).not.toContain(MARK)
        expect(env.ai?.state).toBe("error")
      }
      const log = stderr.mock.calls.map((c) => String(c[0])).join("")
      expect(log).toContain("check=replay")
      // The replay file is resolved through `trustedFilePath`, whose errors name no path.
      expect(log).toContain("check=replay code=ENOENT")
    } finally {
      if (prev === undefined) delete process.env.ALTIMATE_REVIEW_AI_REPLAY
      else process.env.ALTIMATE_REVIEW_AI_REPLAY = prev
    }
  })
})
