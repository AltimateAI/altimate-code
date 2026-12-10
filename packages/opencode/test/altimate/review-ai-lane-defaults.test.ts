// The AI lane's default configuration, end to end through `reviewPullRequest`: what leaves the
// repository with the defaults and with each opt-in, what a refusal or a hang does to coverage and
// to the gate, and that failure text reaches only the job log. No network: the model is a stub
// (`LLM.stream`), the core prompt and parse run for real.
import { describe, test, expect, spyOn, afterEach, beforeEach, mock } from "bun:test"
import path from "node:path"
import os from "node:os"
import { promises as fs } from "node:fs"
import { execFileSync } from "node:child_process"
import * as Orch from "../../src/altimate/review/orchestrate"
import { reviewPullRequest } from "../../src/altimate/review/run"
import { holdsCredentials, maskForAi, maskOptInFile, newSideDiff, planAiInput, runAiReview, type AiReviewInput } from "../../src/altimate/review/ai-review"
import { verifierTools, type AiVerifyEvidence } from "../../src/altimate/review/ai-verify"
import { makeFinding, ruleId, type Finding } from "../../src/altimate/review/finding"
import { buildEnvelope, type VerdictEnvelope } from "../../src/altimate/review/verdict"
import { inlineComments, renderSummary } from "../../src/altimate/review/format"
import { DEFAULT_REVIEW_CONFIG } from "../../src/altimate/review/config"
import { DEFAULT_RUBRIC } from "../../src/altimate/review/rubric"
import { DEFAULT_DBT_DIRS, type ChangedFile } from "../../src/altimate/review/diff-filter"
import { emitReviewRun } from "../../src/altimate/review/telemetry"
import { Telemetry } from "../../src/altimate/telemetry"
import { LLM } from "../../src/session/llm"
import { Provider } from "../../src/provider/provider"

const realRunReview = Orch.runReview
const ENV_PREFIX = "ALTIMATE_REVIEW_AI_"
const CI_KEYS = ["GITHUB_EVENT_PATH", "GITHUB_BASE_REF", "CI_MERGE_REQUEST_TARGET_BRANCH_NAME"]
let savedEnv: Record<string, string | undefined> = {}
const savedExitCode = process.exitCode

beforeEach(async () => {
  savedEnv = { ...process.env }
  for (const k of Object.keys(process.env)) if (k.startsWith(ENV_PREFIX) || CI_KEYS.includes(k)) delete process.env[k]
  // The core prompt and parse run for real: re-register the engine in case another file reset it.
  ;(await import("../../src/altimate/native/altimate-core")).registerAll()
})
afterEach(() => {
  mock.restore()
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k]
  Object.assign(process.env, savedEnv)
  process.exitCode = savedExitCode
})

// ---------------------------------------------------------------------------------------------
// Fixture: a dbt project with secret-shaped values in every kind of changed file.
// ---------------------------------------------------------------------------------------------

/** A secret-shaped value, built at run time, distinct per file and side. */
const tok = (tag: string) => "QZ" + tag.toUpperCase().replace(/[^A-Z0-9]/g, "") + "x" + [..."fedcba9876543210"].join("") + "Kq"

/** Tokens in files that are not dbt project files, or are opt-in kinds. */
const NON_DBT = ["ci", "compose", "settings", "analysis", "py", "dag", "sh", "envex", "nb", "csv"]

function fixture(prefix: string): { files: Record<string, [string, string]>; unchanged: Record<string, string> } {
  const P = (p: string) => prefix + p
  const pair = (name: string, body: (t: string) => string): [string, string] => [body(tok(`${name}old`)), body(tok(`${name}new`))]
  return {
    files: {
      [P("dbt_project.yml")]: ["name: shop\nversion: '1'\nprofile: shop\n", "name: shop\nversion: '1'\nprofile: shop\n"],
      [P("models/orders.sql")]: [
        `with o as (select 1 as id) select * from o\n`,
        `with o as (select 1 as id, 2 as amt) select * from o\n`,
      ],
      [P("macros/m.sql")]: ["{% macro m() %}1{% endmacro %}\n", "{% macro m() %}1 + 1{% endmacro %}\n"],
      [".github/workflows/ci.yml"]: pair("ci", (t) => `on: pull_request\njobs:\n  b:\n    env:\n      SNOWFLAKE_PASSWORD: ${t}\n`),
      ["docker-compose.yml"]: pair("compose", (t) => `services:\n  db:\n    environment:\n      POSTGRES_PASSWORD: ${t}\n`),
      [P("config/settings.yaml")]: pair("settings", (t) => `api:\n  key: ${t}\n`),
      [P("analyses/adhoc.sql")]: pair("analysis", (t) => `-- ${t}\nselect 1\n`),
      [P("scripts/load.py")]: pair("py", (t) => `API_KEY = "${t}"\nprint(1)\n`),
      ["airflow/dags/dag.py"]: pair("dag", (t) => `CONN = "${t}"\nx = 1\n`),
      ["scripts/deploy.sh"]: pair("sh", (t) => `export PW=${t}\n`),
      [".env.example"]: pair("envex", (t) => `DB=${t}\n`),
      ["notebooks/explore.ipynb"]: pair("nb", (t) => `{"cells":[{"source":["k='${t}'"]}]}\n`),
      ["data/big.csv"]: pair("csv", (t) => `id,v\n1,${t}\n`),
    },
    unchanged: { [P("tests/helpers.py")]: `PW = "${tok("helper")}"\n` },
  }
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd,
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  }).toString()
const write = async (root: string, rel: string, body: string) => {
  await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true })
  await fs.writeFile(path.join(root, rel), body)
}

async function makeRepo(prefix: string, baseConfig?: string): Promise<{ root: string; paths: string[] }> {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "review-ai-defaults-e2e-")))
  const { files, unchanged } = fixture(prefix)
  for (const [p, [old]] of Object.entries(files)) await write(root, p, old)
  for (const [p, body] of Object.entries(unchanged)) await write(root, p, body)
  if (baseConfig) await write(root, prefix + ".altimate/review.yml", baseConfig)
  git(root, "init", "-q", "-b", "main")
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "base")
  git(root, "checkout", "-q", "-b", "pr")
  for (const [p, [, head]] of Object.entries(files)) await write(root, p, head)
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "pr")
  return { root, paths: [...Object.keys(files), ...Object.keys(unchanged)] }
}

// ---------------------------------------------------------------------------------------------
// Model stub and capture
// ---------------------------------------------------------------------------------------------

const FAKE_MODEL = { providerID: "fake", id: "m", api: { npm: "x" }, cost: {} } as any
const stream = (text: Promise<string> | string) =>
  ({
    fullStream: (async function* () {})(),
    text: Promise.resolve(text),
    totalUsage: Promise.resolve(undefined),
    providerMetadata: Promise.resolve(undefined),
    finishReason: Promise.resolve("stop"),
    response: Promise.resolve({ messages: [] }),
  }) as any
const never = () => new Promise<never>(() => {})
/** A stream that never settles and ignores the abort signal. */
const hung = () =>
  ({
    fullStream: (async function* () {
      await never()
    })(),
    text: never(),
    totalUsage: never(),
    providerMetadata: never(),
    finishReason: never(),
    response: never(),
  }) as any
const filesIn = (msg: string) => [...msg.matchAll(/^### (\S+) \(/gm)].map((m) => m[1])

interface Capture {
  finder: string[]
  verifier: string[]
  sentKinds: string[]
  evidence?: AiVerifyEvidence
}

type FinderMode = "ok" | "prose" | "throw"
type VerifierMode = "answer" | "hang" | "throw"

function stubModel(opts: { finder?: FinderMode; verifier?: VerifierMode; noModel?: boolean; marker?: string } = {}): Capture {
  const cap: Capture = { finder: [], verifier: [], sentKinds: [] }
  if (opts.noModel) spyOn(Provider, "defaultModel").mockRejectedValue(new Error("no providers found"))
  else spyOn(Provider, "defaultModel").mockResolvedValue({ providerID: "fake", modelID: "m" } as any)
  spyOn(Provider, "getModel").mockResolvedValue(FAKE_MODEL)
  spyOn(LLM, "stream").mockImplementation(async (input: any) => {
    const text = JSON.stringify({ system: [input.agent?.prompt, ...(input.system ?? [])], messages: input.messages })
    if (input.agent?.name === "dbt-ai-verifier") {
      cap.verifier.push(text)
      if (opts.verifier === "hang") return hung()
      if (opts.verifier === "throw") throw new Error(`verifier provider said ${opts.marker ?? ""}`)
      return stream("[]")
    }
    cap.finder.push(text)
    if (opts.finder === "throw") throw new Error(`finder provider said ${opts.marker ?? ""}`)
    if (opts.finder === "prose") return stream("Sorry, I cannot help with that {")
    const content = String(input.messages[0].content)
    const items = filesIn(content.split("## CHANGED FILES")[1] ?? "").map((file) => ({
      file,
      line: 1,
      severity: "warning",
      category: "sql_correctness",
      title: "possible defect",
      body: "check this line",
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
function wrapRunReview(cap: Capture, over: Partial<Orch.OrchestrateInput> = {}) {
  spyOn(Orch, "runReview").mockImplementation((input: Orch.OrchestrateInput) =>
    realRunReview({
      ...input,
      runner: stubRunner(),
      getCompiled: async (p, side) => input.getContent?.(p, side),
      ...(input.aiReview
        ? {
            aiReview: async (ai: AiReviewInput) => {
              cap.evidence = ai.evidence
              cap.sentKinds = planAiInput(ai).files.map((f) => `${f.path}[${f.kind ?? "model_sql"}]`)
              return input.aiReview!(ai)
            },
          }
        : {}),
      ...over,
    }),
  )
}

/** Every verifier tool result for the repository's paths: `read_file` on both sides and a project search. */
async function toolResults(ev: AiVerifyEvidence, paths: string[]): Promise<string> {
  const tools = verifierTools(ev)
  const out: string[] = []
  for (const p of paths) for (const side of ["new", "old"]) out.push(await tools.read_file.run({ path: p, side }))
  out.push(await tools.grep_project.run({ pattern: "QZ" }))
  return out.join("\n")
}

const reviewAt = (root: string, prefix: string) =>
  reviewPullRequest({ cwd: prefix ? path.join(root, prefix) : root, base: "main", head: "HEAD", prTitle: "Add amount" })

// ---------------------------------------------------------------------------------------------

describe("what leaves the repository", () => {
  for (const prefix of ["", "dbt/"])
    test(`defaults (dbt at ${prefix || "the repository root"}): no CI, compose, script, notebook, CSV or project-yml content reaches the provider; the verifier runs`, async () => {
      spyOn(process.stderr, "write").mockImplementation(() => true)
      const cap = stubModel()
      wrapRunReview(cap)
      const { root, paths } = await makeRepo(prefix)
      try {
        const env = await reviewAt(root, prefix)
        // Default input: dbt files only, no opt-in kinds.
        expect(cap.sentKinds.some((k) => /\[(python_file|other|analysis)\]/.test(k))).toBe(false)
        expect(cap.sentKinds).toContain(`${prefix}models/orders.sql[model_sql]`)
        // The verifier is on by default and ran.
        expect(cap.verifier.length).toBeGreaterThan(0)
        expect(env.ai?.verifier).toBeDefined()
        const tools = await toolResults(cap.evidence!, paths)
        const finder = cap.finder.join("\n")
        const verifier = cap.verifier.join("\n")
        for (const name of NON_DBT)
          for (const side of ["old", "new"]) {
            const t = tok(`${name}${side}`)
            expect({ where: "finder", name, side, hit: finder.includes(t) }).toEqual({ where: "finder", name, side, hit: false })
            expect({ where: "verifier", name, side, hit: verifier.includes(t) }).toEqual({ where: "verifier", name, side, hit: false })
            expect({ where: "tools", name, side, hit: tools.includes(t) }).toEqual({ where: "tools", name, side, hit: false })
          }
        // An unchanged Python file is never readable or searched.
        expect(tools).not.toContain(tok("helper"))
      } finally {
        await fs.rm(root, { recursive: true, force: true })
      }
    }, 60_000)

  for (const prefix of ["", "dbt/"])
    test(`opt-in python and other files (dbt at ${prefix || "the repository root"}): sent masked, new side only; never CI, compose or env files; no tool reads them`, async () => {
      spyOn(process.stderr, "write").mockImplementation(() => true)
      process.env.ALTIMATE_REVIEW_AI_OTHER_FILES = "1"
      process.env.ALTIMATE_REVIEW_AI_PYTHON_FILES = "on"
      const cap = stubModel()
      wrapRunReview(cap)
      const { root, paths } = await makeRepo(prefix)
      try {
        await reviewAt(root, prefix)
        expect(cap.sentKinds).toEqual(
          expect.arrayContaining([
            `${prefix}config/settings.yaml[other]`,
            `${prefix}analyses/adhoc.sql[analysis]`,
            `${prefix}scripts/load.py[python_file]`,
            "airflow/dags/dag.py[python_file]",
          ]),
        )
        for (const never of [".github/workflows/ci.yml", "docker-compose.yml", ".env.example", "scripts/deploy.sh"])
          expect(cap.sentKinds.some((k) => k.startsWith(never + "["))).toBe(false)
        const all = [...cap.finder, ...cap.verifier, await toolResults(cap.evidence!, paths)].join("\n")
        for (const name of NON_DBT)
          for (const side of ["old", "new"])
            expect({ name, side, hit: all.includes(tok(`${name}${side}`)) }).toEqual({ name, side, hit: false })
        // The opt-in files went (masked): their path and the masked key are in the finder prompt.
        const finder = cap.finder.join("\n")
        expect(finder).toContain("airflow/dags/dag.py")
        expect(finder).toContain("API_KEY = \\\"[REDACTED]")
        // No tool may read an opt-in file, on either side.
        const tools = verifierTools(cap.evidence!)
        for (const p of [`${prefix}scripts/load.py`, "airflow/dags/dag.py", `${prefix}config/settings.yaml`])
          for (const side of ["new", "old"]) expect(await tools.read_file.run({ path: p, side })).toStartWith("not available")
      } finally {
        await fs.rm(root, { recursive: true, force: true })
      }
    }, 60_000)
})

describe("opt-in file text", () => {
  test("newSideDiff keeps the header, hunk headers, context and added lines; a removed `-- …` comment goes too", () => {
    const diff = ["--- a/x.sql", "+++ b/x.sql", "@@ -1,3 +1,3 @@", " select 1", "--- old secret note", "-old = 1", "+new = 2", ""].join("\n")
    expect(newSideDiff(diff)).toBe(["--- a/x.sql", "+++ b/x.sql", "@@ -1,3 +1,3 @@", " select 1", "+new = 2", ""].join("\n"))
  })

  test("maskOptInFile masks secret-named values and credential-shaped words, not ordinary code", () => {
    const t = tok("unit")
    expect(maskOptInFile(`API_KEY = "${t}"\nkey: ${t}\n-- ${t}\nselect order_id from orders`)).toBe(
      `API_KEY = "[REDACTED]"\nkey: [REDACTED]\n-- [REDACTED]\nselect order_id from orders`,
    )
  })
})

// ---------------------------------------------------------------------------------------------

const mod = (p: string, diff = `@@ -1,1 +1,2 @@\n ${p}\n+changed_${p}\n`): ChangedFile => ({ path: p, status: "modified", diff })

function laneRun(over: Partial<Orch.OrchestrateInput> = {}, extraModels = 0) {
  const changed = [
    mod("dbt/models/marts/fct_orders.sql"),
    mod("dbt/analyses/rev.sql"),
    ...Array.from({ length: extraModels }, (_, i) => mod(`dbt/models/marts/m${i}.sql`)),
  ]
  return realRunReview({
    changedFiles: changed,
    config: { ...DEFAULT_REVIEW_CONFIG },
    rubric: DEFAULT_RUBRIC,
    mode: "gate",
    runner: stubRunner(),
    forceTier: "full",
    layout: { root: "dbt", dirs: DEFAULT_DBT_DIRS },
    aiOutsideFiles: [mod("airflow/dags/load.py")],
    scope: {
      projectRoot: "dbt",
      outOfScopeFiles: 1,
      notReviewed: [{ path: "airflow/dags/load.py", reason: "outside the dbt project (dbt)" }],
    },
    getContent: async () => "select 1\n",
    getCompiled: async () => "select 1\n",
    generatedAt: "2026-12-04T00:00:00Z",
    aiSwitches: { coverage: true, focused: true, contextCard: true, verify: true, otherFiles: true, pythonFiles: true },
    aiVerify: true,
    isSymlink: async () => false,
    aiReview: runAiReview,
    ...over,
  })
}

describe("key material and credential values", () => {
  // Built at run time; no literal here is secret-shaped.
  const v = "Kq" + "z9" + "Pa55" + "w0rd" + "x"
  test("maskForAi masks passphrase keys and ODBC PWD=; the opt-in mask also AWS key ids", () => {
    expect(maskForAi(`private_key_passphrase: ${v}\nkeyfile_passphrase="${v}"`)).not.toContain(v)
    expect(maskForAi(`Driver={x};UID=svc;PWD=${v};Server=h`)).toBe("Driver={x};UID=svc;PWD=[REDACTED];Server=h")
    expect(maskForAi(`pwd={${v}}`)).not.toContain(v)
    const keyId = "AK" + "IA" + "QWERTYUIOPASDFGH"
    expect(maskOptInFile(`aws_id = ${keyId}`)).not.toContain(keyId)
    expect(maskForAi("select passphrase_hint, pwd_length from users")).toBe("select passphrase_hint, pwd_length from users")
  })
  test("holdsCredentials: PGP blocks, PuTTY keys and service-account JSON in every quoting; ordinary SQL is not", () => {
    const B = "-----" + "BEGIN"
    // Service-account-shaped values, built at run time.
    const SA = "service" + "_account"
    const PK = "private" + "_key"
    for (const text of [
      `${B} PGP PRIVATE KEY BLOCK-----\nabc`,
      "PuTTY-User-Key-File-3: ssh-ed25519\nPrivate-Lines: 1",
      `{\\"type\\": \\"${SA}\\", \\"${PK}\\": \\"x\\"}`,
      `{'type': '${SA}', '${PK}': 'x'}`,
      `keyfile_json:\n  type: ${SA}\n  ${PK}: x`,
    ])
      expect([text, holdsCredentials(text)]).toEqual([text, true])
    for (const text of [`select type, ${PK}_id from accounts where type = '${SA}'`, `${B} PGP PUBLIC KEY BLOCK-----`])
      expect([text, holdsCredentials(text)]).toEqual([text, false])
  })
})

describe("a refusal, prose or truncated answer leaves every file it carried not reviewed", () => {
  for (const extra of [0, 19])
    test(`${extra + 3} files, every call answers prose: outside .py and analyses stay listed; the lane is not a clean ok`, async () => {
      spyOn(process.stderr, "write").mockImplementation(() => true)
      stubModel({ finder: "prose" })
      const env = await laneRun({}, extra)
      const listed = new Map((env.scope?.notReviewed ?? []).map((n) => [n.path, n.reason]))
      expect(listed.get("airflow/dags/load.py")).toBe("outside the dbt project (dbt)")
      expect(listed.get("dbt/analyses/rev.sql")).toBe("not a dbt model/macro/test/yml/seed file")
      expect(env.scope?.aiReviewedOutside).toBeUndefined()
      expect(env.scope?.outOfScopeFiles).toBe(1)
      expect(env.ai?.state).toBe("error")
      expect(env.ai?.reason).toBe("the model's answer could not be parsed. See the job log for details.")
    })

  test("the same PR answered: the opt-in files count as reviewed", async () => {
    spyOn(process.stderr, "write").mockImplementation(() => true)
    stubModel()
    const env = await laneRun({ aiVerify: false, aiSwitches: { coverage: true, focused: true, otherFiles: true, pythonFiles: true } })
    const listed = (env.scope?.notReviewed ?? []).map((n) => n.path)
    expect(listed).not.toContain("airflow/dags/load.py")
    expect(listed).not.toContain("dbt/analyses/rev.sql")
    expect(env.scope?.aiReviewedOutside).toEqual(["airflow/dags/load.py"])
    // Its meaning is kept: outside the project, no deterministic check covered it.
    expect(env.scope?.outOfScopeFiles).toBe(1)
  })
})

// ---------------------------------------------------------------------------------------------

describe("the gate does not depend on the AI lane (defaults on)", () => {
  const gateView = (e: VerdictEnvelope) => ({
    verdict: e.verdict,
    idealVerdict: e.idealVerdict,
    engineErrors: e.engineErrors,
    unverified: e.scope?.unverified,
    deterministic: e.findings.filter((f) => f.evidence?.tool !== "ai-review").map((f) => [f.rule, f.file, f.startLine, f.severity]),
  })

  test("a verifier stream that never settles: the review returns within the lane deadline, gate as with the AI off", async () => {
    spyOn(process.stderr, "write").mockImplementation(() => true)
    stubModel({ verifier: "hang" })
    const started = Date.now()
    const on = await laneRun({ aiReview: (input) => runAiReview(input, { laneTimeoutMs: 150 }), aiLaneTimeoutMs: 400 })
    expect(Date.now() - started).toBeLessThan(5_000)
    const off = await laneRun({ aiReview: undefined, aiDisabledReason: "disabled by --no-ai" })
    expect(gateView(on)).toEqual(gateView(off))
    expect(on.ai?.state).toBe("ok")
    expect(on.ai?.verifier?.state).toBe("timeout")
  })

  test("no model configured: a failing context-card engine call changes nothing in the envelope", async () => {
    spyOn(process.stderr, "write").mockImplementation(() => true)
    stubModel({ noModel: true })
    let cardCalls = 0
    const failures: Array<{ method: string; reason: string; count: number; category: "engine_error" }> = []
    const failingCards = {
      ...stubRunner(),
      async manifestAvailable() {
        return true
      },
      async modelCard() {
        cardCalls++
        failures.push({ method: "modelCard", reason: "The engine call modelCard failed.", count: 1, category: "engine_error" })
        throw new Error("card engine failed")
      },
      failures: () => failures,
    } as unknown as Orch.ReviewRunner
    const strip = (e: VerdictEnvelope) => ({ ...e, signature: undefined, ai: { ...e.ai, durationMs: undefined } })
    const withCards = await laneRun({ runner: failingCards, aiContextCard: true })
    expect(cardCalls).toBeGreaterThan(0)
    failures.length = 0
    // The base's defaults: no cards, no coverage, no focused batches, no verifier.
    const plain = await laneRun({
      runner: stubRunner(),
      aiContextCard: false,
      aiVerify: false,
      aiSwitches: { coverage: false, focused: false, contextCard: false, verify: false, otherFiles: true, pythonFiles: true },
    })
    expect(strip(withCards)).toEqual(strip(plain))
    expect(withCards.ai).toMatchObject({ state: "skipped" })
    expect(withCards.ai?.input).toBeUndefined()
    expect(withCards.engineErrors).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------------------------

describe("inline budget: deterministic findings keep their slots", () => {
  const ai = (i: number): Finding =>
    makeFinding({
      severity: "warning",
      category: "sql_correctness",
      title: `m${i}: possible defect`,
      body: "check",
      file: `models/marts/m${i}.sql`,
      model: `m${i}`,
      startLine: 1,
      endLine: 1,
      confidence: "high",
      evidence: { tool: "ai-review", result: {} },
      rule: ruleId("ai-review", "sql_correctness"),
      tier: "inline",
    })
  const engine = makeFinding({
    severity: "warning",
    category: "sql_quality",
    title: "temporary code marker",
    body: "`-- do not merge` left in the model",
    file: "models/marts/rpt_revenue.sql",
    model: "rpt_revenue",
    startLine: 3,
    endLine: 3,
    confidence: "medium",
    evidence: { tool: "dbt-project-rules", result: {} },
    rule: "dbt-project-rules:temporary-code-marker",
    tier: "inline",
  })

  test("49 AI warnings and one engine warning: the engine warning is posted inline; AI takes at most half the budget", () => {
    const env = buildEnvelope({ findings: [...Array.from({ length: 49 }, (_, i) => ai(i)), engine], tier: "full", mode: "comment" })
    const { posted, deferred } = inlineComments(env)
    expect(posted.map((f) => f.id)).toContain(engine.id)
    expect(posted.filter((f) => f.evidence?.tool === "ai-review")).toHaveLength(5)
    expect(posted).toHaveLength(6)
    expect(deferred).toHaveLength(44)
  })

  test("AI comments already on the PR count toward the AI half", () => {
    const findings = Array.from({ length: 12 }, (_, i) => ai(i))
    const env = buildEnvelope({ findings, tier: "full", mode: "comment" })
    const onPr = new Set(findings.slice(0, 4).map((f) => f.id))
    expect(inlineComments(env, onPr).posted).toHaveLength(1)
  })

  test("an AI finding whose line is outside the file's diff is not eligible inline", async () => {
    spyOn(process.stderr, "write").mockImplementation(() => true)
    const file = mod("models/a.sql", "@@ -1,2 +1,3 @@\n a\n b\n+c\n")
    const env = await realRunReview({
      changedFiles: [file],
      config: { ...DEFAULT_REVIEW_CONFIG },
      rubric: DEFAULT_RUBRIC,
      mode: "comment",
      runner: stubRunner(),
      forceTier: "full",
      getContent: async () => "a\nb\nc\n",
      generatedAt: "2026-12-04T00:00:00Z",
      isSymlink: async () => false,
      aiReview: async () => ({
        findings: [99999, 3].map((line) =>
          makeFinding({
            severity: "warning",
            category: "sql_correctness",
            title: `a: claim at ${line}`,
            body: "check",
            file: "models/a.sql",
            model: "a",
            startLine: line,
            endLine: line,
            confidence: "high",
            evidence: { tool: "ai-review", result: {} },
            rule: ruleId("ai-review", "sql_correctness"),
          }),
        ),
        status: { state: "ok" },
      }),
    })
    const byLine = new Map(env.findings.map((f) => [f.startLine, f]))
    expect(byLine.get(99999)?.tier).toBe("summary")
    expect(byLine.get(3)?.tier).toBe("inline")
    expect(inlineComments(env).posted.map((f) => f.startLine)).toEqual([3])
  })
})

// ---------------------------------------------------------------------------------------------

describe("planted marker: this lane's failure text reaches only the job log", () => {
  const MARK = "PLANTED-" + "MARKER-" + "c41d7e"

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

  async function check(run: () => Promise<VerdictEnvelope>, expectReason?: string, markerInLog = true) {
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true)
    const track = spyOn(Telemetry, "track").mockImplementation(() => {})
    const env = await run()
    for (const text of publicOutputs(env, track)) expect(text).not.toContain(MARK)
    if (markerInLog) expect(stderr.mock.calls.map((c) => String(c[0])).join("")).toContain(MARK)
    if (expectReason) expect(env.ai?.reason).toBe(expectReason)
    // No absolute path in the public reason.
    expect(env.ai?.reason ?? "").not.toMatch(/\/(tmp|var|private|Users|home)\//)
    return env
  }

  const PROMPT_REASON =
    "the system-prompt file named by ALTIMATE_REVIEW_AI_SYSTEM_PROMPT_FILE could not be used. See the job log for details."

  test("the system-prompt file is missing", async () => {
    stubModel()
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "review-prompt-missing-")))
    try {
      process.env.ALTIMATE_REVIEW_AI_SYSTEM_PROMPT_FILE = path.join(dir, MARK, "prompt.txt")
      // The error names the variable and the errno only; the path (with the marker) is not printed at all.
      const env = await check(() => laneRun({ reviewDir: process.cwd() }), PROMPT_REASON, false)
      expect(env.ai?.state).toBe("error")
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  test("the system-prompt file is inside a git work tree (refused)", async () => {
    stubModel()
    const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), `review-prompt-${MARK}-`)))
    try {
      git(repo, "init", "-q")
      await write(repo, "prompt.txt", "You review dbt changes.")
      process.env.ALTIMATE_REVIEW_AI_SYSTEM_PROMPT_FILE = path.join(repo, "prompt.txt")
      await check(() => laneRun({ reviewDir: repo }), PROMPT_REASON)
    } finally {
      await fs.rm(repo, { recursive: true, force: true })
    }
  })

  test("an opt-in file cannot be read: it is not sent (not screened), listed with the fixed reason; the error is logged only", async () => {
    const cap = stubModel()
    const env = await check(() =>
      laneRun({
        aiVerify: false,
        aiSwitches: { coverage: true, focused: true, otherFiles: true, pythonFiles: true },
        getContent: async (p) => {
          if (p === "airflow/dags/load.py") throw new Error(`cannot read ${MARK}`)
          return "select 1\n"
        },
      }),
    )
    expect(cap.finder.join("\n")).not.toContain("airflow/dags/load.py")
    expect(env.ai?.notSentReasons).toContainEqual({ path: "airflow/dags/load.py", reason: "not_screened" })
    expect(env.ai?.state).toBe("ok")
  })

  test("the verifier (on by default) fails", async () => {
    stubModel({ verifier: "throw", marker: MARK })
    const env = await check(() => laneRun())
    expect(env.ai?.verifier?.state).toBe("error")
  })
})

// ---------------------------------------------------------------------------------------------

describe("gate invariance with the defaults: every AI outcome, four PR sizes", () => {
  const gateView = (e: VerdictEnvelope) => ({
    verdict: e.verdict,
    idealVerdict: e.idealVerdict,
    engineErrors: e.engineErrors,
    unverified: e.scope?.unverified,
    deterministic: e.findings.filter((f) => f.evidence?.tool !== "ai-review").map((f) => [f.rule, f.file, f.startLine, f.severity]),
  })
  const MARKER_SQL = "with o as (\n  select order_id from src\n  where order_id < 100 -- do not merge, CI test sample\n)\nselect * from o\n"
  // 4, 10, 23 and 32 changed files, each with an analysis file and an outside .py file.
  const sizes = [1, 7, 20, 29]
  const modes: Array<[string, Parameters<typeof stubModel>[0], Partial<Orch.OrchestrateInput>?]> = [
    ["answers", {}],
    ["throws", { finder: "throw" }],
    ["times out", { finder: "ok" }, { aiReview: (input) => runAiReview(input, { laneTimeoutMs: 1 }) }],
    ["garbage", { finder: "prose" }],
    ["no model", { noModel: true }],
    ["verifier throws", { verifier: "throw" }],
    ["verifier hangs", { verifier: "hang" }, { aiReview: (input) => runAiReview(input, { laneTimeoutMs: 150 }) }],
  ]
  for (const extra of sizes)
    test(`${extra + 3} files`, async () => {
      spyOn(process.stderr, "write").mockImplementation(() => true)
      const content = async (p: string) => (p.endsWith("fct_orders.sql") ? MARKER_SQL : "select 1\n")
      const common: Partial<Orch.OrchestrateInput> = { getContent: content, getCompiled: content }
      // The defaults as `reviewPullRequest` resolves them.
      const defaults = { coverage: true, focused: true, contextCard: true, verify: true, otherFiles: false, pythonFiles: false }
      const off = await laneRun({ ...common, aiReview: undefined, aiDisabledReason: "disabled by --no-ai" }, extra)
      // The marker comment gives the gate a deterministic finding to keep.
      expect(gateView(off).deterministic.length).toBeGreaterThan(0)
      for (const [name, stub, over] of modes) {
        mock.restore()
        spyOn(process.stderr, "write").mockImplementation(() => true)
        stubModel(stub)
        const env = await laneRun({ ...common, aiSwitches: defaults, ...over }, extra)
        expect({ name, ...gateView(env) }).toEqual({ name, ...gateView(off) })
        if (name === "no model") {
          // The envelope the PR below writes without a model: its defaults had every input switch off.
          mock.restore()
          spyOn(process.stderr, "write").mockImplementation(() => true)
          stubModel(stub)
          const below = await laneRun(
            {
              ...common,
              aiVerify: false,
              aiContextCard: false,
              aiSwitches: { coverage: false, focused: false, contextCard: false, verify: false, otherFiles: false, pythonFiles: false },
            },
            extra,
          )
          const strip = (e: VerdictEnvelope) => ({ ...e, signature: undefined, ai: { ...e.ai, durationMs: undefined } })
          expect(strip(env)).toEqual(strip(below))
          expect(renderSummary(env)).not.toMatch(/AI review (failed|timed out)/)
        }
      }
    }, 60_000)
})

describe("the same commit gives the same review (P12)", () => {
  /** Volatile parts of an envelope (durations, signature, the clock) left out of the comparison. */
  const stable = (env: VerdictEnvelope) =>
    JSON.stringify(env, (k, v) => (k === "durationMs" || k === "signature" || k === "generatedAt" ? undefined : v))
  test("files in another order, settling in another order: the same files sent, the same envelope", async () => {
    process.env.ALTIMATE_REVIEW_AI_DRYRUN = "1"
    const n = 50
    const files: ChangedFile[] = Array.from({ length: n }, (_, i) => ({
      path: `models/m${String(i).padStart(2, "0")}.sql`,
      status: "modified" as const,
      kind: "model_sql",
      diff: `@@ -1 +1 @@\n-select ${i} as id\n+select ${i + 1} as id, now() as t\n`,
    }))
    // A seeded shuffle and seeded per-file delays, so each run settles in a different order.
    const shuffled = (seed: number) => {
      const out = [...files]
      for (let i = out.length - 1; i > 0; i--) {
        seed = (seed * 1103515245 + 12345) % 2 ** 31
        const j = seed % (i + 1)
        ;[out[i], out[j]] = [out[j], out[i]]
      }
      return out
    }
    const run = async (seed: number) => {
      const delay = new Map(shuffled(seed).map((f, i) => [f.path, (i * 7) % 11]))
      return realRunReview({
        changedFiles: shuffled(seed + 1),
        config: { ...DEFAULT_REVIEW_CONFIG },
        rubric: DEFAULT_RUBRIC,
        mode: "comment",
        forceTier: "full",
        generatedAt: "2026-12-01T00:00:00Z",
        runner: {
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
        } as Orch.ReviewRunner,
        getContent: async (p, side) => {
          await new Promise((r) => setTimeout(r, delay.get(p) ?? 0))
          const i = Number(/m(\d+)\.sql$/.exec(p)?.[1] ?? 0)
          return side === "old" ? `select ${i} as id` : `select ${i + 1} as id, now() as t`
        },
        isSymlink: async () => false,
        aiReview: runAiReview,
      })
    }
    const first = await run(1)
    const sent = (env: VerdictEnvelope) => (env.ai?.input ?? []).map((r) => r.path)
    // The quotas send some of the 50 files: which ones must not depend on the order.
    expect(sent(first).length).toBeGreaterThan(0)
    expect(sent(first).length).toBeLessThan(n)
    for (const seed of [2, 3]) {
      const again = await run(seed)
      expect(sent(again)).toEqual(sent(first))
      expect(again.ai?.unsent).toEqual(first.ai?.unsent)
      expect(stable(again)).toBe(stable(first))
    }
  }, 60_000)
})
