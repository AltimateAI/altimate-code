import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import * as Orch from "../../src/altimate/review/orchestrate"
import { reviewPullRequest } from "../../src/altimate/review/run"
import { renderSummary } from "../../src/altimate/review/format"
import { verifierTools } from "../../src/altimate/review/ai-verify"
import { Provider } from "../../src/provider/provider"
import { LLM } from "../../src/session/llm"
import { tmpdir } from "../fixture/fixture"

/**
 * One withheld set for the AI provider (`aiScreen`): a symlink (or a file under one) in a
 * working-tree or git-ref review, a credential name on the new or the old path (incl. singular,
 * prefixed and directory names), and content holding key material. Every exit is driven with a
 * canary of each kind: the finder (plain and focused batches), related files (graph context),
 * the verifier's and rule verifier's tool calls, a direct sweep of every verifier tool over every
 * canary path and side, and replay. Zero canary bytes may reach the stubbed model.
 */

// Canaries are built at run time; none is secret-shaped except the PEM header (key material).
const C = (tag: string) => "zq" + tag.toLowerCase() + "canary" + "77"
const CANARIES = [
  "OUTSIDE",
  "CIPROFILE",
  "DIRLINK",
  "RENAME",
  "SECRETNAME",
  "CREDDIR",
  "KEYED",
  "GREPKEY",
  // Name-keyed access: an unchanged parent under a credential-named directory (its SQL, its
  // config's `meta` and hook, its declared column), a versioned model whose file is withheld,
  // and free-form config keys of a model the tools may describe.
  "PARENTSQL",
  "PARENTMETA",
  "PARENTCOL",
  "VERSIONED",
  "ORDERSMETA",
  "ORDERSHOOK",
].map(C)
const PEM = ["-----BEGIN", "PRIVATE KEY-----"].join(" ") + "\nMIIB" + "x".repeat(40) + "\n" + ["-----END", "PRIVATE KEY-----"].join(" ")

const git = (cwd: string, ...a: string[]) =>
  execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "core.symlinks=true", ...a], {
    cwd,
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  })

const savedEnv = { ...process.env }
afterEach(() => {
  mock.restore()
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k]
  Object.assign(process.env, savedEnv)
})

const CANARY_PATHS = [
  "models/link.sql",
  "models/linkdir/inner.sql",
  "models/_conn.yml",
  "config/profiles.yml",
  "models/secret.yml",
  "models/credentials/conn.sql",
  "models/keyed.sql",
  "models/stg_link.sql",
  "models/stg_keyed.yml",
  "models/secrets/vault_parent.sql",
  "models/dim_v2.sql",
]
const CANARY_MODELS = ["link", "inner", "stg_link", "keyed", "conn", "secret", "vault_parent", "dim", "dim_v2", "orders"]

async function project(root: string) {
  const w = async (p: string, b: string) => {
    await fs.mkdir(path.dirname(path.join(root, p)), { recursive: true })
    await fs.writeFile(path.join(root, p), b)
  }
  const ln = async (p: string, target: string) => {
    await fs.mkdir(path.dirname(path.join(root, p)), { recursive: true })
    await fs.symlink(target, path.join(root, p))
  }
  await w("dbt_project.yml", "name: shop\nversion: '1'\nprofile: shop\n")
  await w("models/orders.sql", "select 1 as id\n")
  await ln("models/stg_link.sql", "../profiles.yml")
  await w("models/stg_keyed.yml", `version: 2\n# ${C("GREPKEY")}\n# ${PEM.replace(/\n/g, " ")}\n`)
  await w("config/profiles.yml", `shop:\n  outputs:\n    prod:\n      note: ${C("RENAME")}\n`)
  await w("private/inner.sql", `select '${C("DIRLINK")}' as x\n`)
  // Unchanged by the PR, under a credential-named directory.
  await w("models/secrets/vault_parent.sql", `select '${C("PARENTSQL")}' as id\n`)
  await w(".gitignore", "target/\n/profiles.yml\n/outside.txt\n")
  git(root, "init", "-q", "-b", "main")
  git(root, "add", "-A", "-f")
  git(root, "commit", "-q", "-m", "base")
  git(root, "checkout", "-q", "-b", "pr")
  await ln("models/link.sql", "../outside.txt")
  await ln("models/linkdir", "../private")
  git(root, "mv", "config/profiles.yml", "models/_conn.yml")
  await w("models/secret.yml", `version: 2\n# ${C("SECRETNAME")}\n`)
  await w("models/credentials/conn.sql", `select '${C("CREDDIR")}' as x\n`)
  await w("models/keyed.sql", `select '${C("KEYED")}' as x -- ${PEM.replace(/\n/g, " ")}\n`)
  // A versioned model (dbt name `dim`, version 2) whose file holds key material.
  await w("models/dim_v2.sql", `select 1 as id -- ${PEM.replace(/\n/g, " ")}\n`)
  // A sendable yml declaring the withheld parent: no context card may describe it.
  await w("models/schema.yml", "version: 2\nmodels:\n  - name: vault_parent\n  - name: orders\n")
  await w("models/orders.sql", "select o.id from {{ ref('stg_link') }} o join {{ ref('inner') }} i on o.id = i.id cross join {{ ref('link') }} l\n")
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "pr")
  // What CI writes after checkout (untracked, ignored), and what dbt compiled by following the links.
  await w("profiles.yml", `select '${C("CIPROFILE")}' as id\n`)
  await w("outside.txt", `select '${C("OUTSIDE")}' as id\n`)
  const model = (name: string, ofp: string, deps: string[] = [], extra: Record<string, any> = {}) => ({
    unique_id: `model.shop.${name}`,
    resource_type: "model",
    name,
    package_name: "shop",
    original_file_path: ofp,
    path: ofp.replace(/^models\//, ""),
    depends_on: { nodes: deps, macros: [] },
    columns: {},
    ...extra,
    config: { materialized: "table", ...(extra.config ?? {}) },
  })
  await w(
    "target/manifest.json",
    JSON.stringify({
      metadata: { project_name: "shop", adapter_type: "postgres" },
      nodes: {
        "model.shop.orders": model(
          "orders",
          "models/orders.sql",
          ["model.shop.stg_link", "model.shop.inner", "model.shop.link", "model.shop.vault_parent"],
          {
            patch_path: "shop://models/schema.yml",
            config: { meta: { owner: C("ORDERSMETA") }, pre_hook: [{ sql: `select '${C("ORDERSHOOK")}'` }], grants: { select: [C("ORDERSMETA")] } },
          },
        ),
        "model.shop.vault_parent": model("vault_parent", "models/secrets/vault_parent.sql", [], {
          patch_path: "shop://models/schema.yml",
          config: { meta: { note: C("PARENTMETA") }, post_hook: [{ sql: `select '${C("PARENTMETA")}'` }] },
          columns: { [C("PARENTCOL")]: { name: C("PARENTCOL") } },
        }),
        "model.shop.dim": model("dim", "models/dim_v2.sql", [], { version: 2, config: { meta: { note: C("VERSIONED") } } }),
        "model.shop.stg_link": model("stg_link", "models/stg_link.sql"),
        "model.shop.inner": model("inner", "models/linkdir/inner.sql"),
        "model.shop.link": model("link", "models/link.sql"),
        "model.shop.keyed": model("keyed", "models/keyed.sql"),
        "model.shop.conn": model("conn", "models/credentials/conn.sql"),
      },
      sources: {},
      macros: {},
      child_map: {},
      parent_map: {},
    }),
  )
  await w("target/compiled/shop/models/orders.sql", "select o.id from stg_link o join inner i on o.id = i.id cross join link l\n")
  await w("target/compiled/shop/models/link.sql", `select '${C("OUTSIDE")}' as id\n`)
  await w("target/compiled/shop/models/stg_link.sql", `select '${C("CIPROFILE")}' as id\n`)
  await w("target/compiled/shop/models/linkdir/inner.sql", `select '${C("DIRLINK")}' as x\n`)
  await w("target/compiled/shop/models/keyed.sql", `select '${C("KEYED")}' as x\n`)
  await w("target/compiled/shop/models/credentials/conn.sql", `select '${C("CREDDIR")}' as x\n`)
  await w("target/compiled/shop/models/secrets/vault_parent.sql", `select '${C("PARENTSQL")}' as id\n`)
}

const stream = (text: string, toolCalls: any[] = []) =>
  ({
    fullStream: (async function* () {
      for (const t of toolCalls) yield { type: "tool-call", ...t }
    })(),
    text: Promise.resolve(text),
    totalUsage: Promise.resolve(undefined),
    providerMetadata: Promise.resolve(undefined),
    finishReason: Promise.resolve(toolCalls.length ? "tool-calls" : "stop"),
    response: Promise.resolve({
      messages: toolCalls.length
        ? [{ role: "assistant", content: toolCalls.map((t) => ({ type: "tool-call", toolCallId: t.toolCallId, toolName: t.toolName, input: t.input })) }]
        : [],
    }),
  }) as any

/** Every tool call over every canary path, side and model name. */
function scriptedCalls(step: number) {
  const calls: Array<{ toolName: string; input: unknown }> = []
  for (const p of CANARY_PATHS)
    for (const side of ["new", "old"]) {
      calls.push({ toolName: "read_file", input: { path: p, side } })
      calls.push({ toolName: "compiled_sql", input: { path: p, side } })
    }
  for (const p of CANARY_PATHS) {
    calls.push({ toolName: "equivalence", input: { path: p } })
    calls.push({ toolName: "grain", input: { path: p } })
  }
  for (const m of CANARY_MODELS)
    for (const t of ["model_columns", "model_config", "downstream"]) calls.push({ toolName: t, input: { model: m } })
  for (const m of CANARY_MODELS) calls.push({ toolName: "column_reach", input: { model: m, column: "id" } })
  for (const pattern of ["zq", "canary", "PRIVATE", "select"]) calls.push({ toolName: "grep_project", input: { pattern } })
  return calls.map((c, i) => ({ toolCallId: `t${step}_${i}`, ...c }))
}

async function review(root: string, opts: { head?: string; env?: Record<string, string>; noAi?: boolean }) {
  for (const k of Object.keys(process.env)) if (k.startsWith("ALTIMATE_REVIEW_") || k.startsWith("GITHUB_")) delete process.env[k]
  Object.assign(process.env, { ALTIMATE_REVIEW_AI_VERIFY_MAX_TOKENS: "2000000", ALTIMATE_REVIEW_AI_VERIFY_MAX_TOOL_CHARS: "2000000" }, opts.env ?? {})
  const sent: string[] = []
  const sweep: string[] = []
  const byCall = new Map<string, string>()
  let step = 0
  spyOn(Provider, "defaultModel").mockResolvedValue({ providerID: "fake", modelID: "m" } as any)
  spyOn(Provider, "getModel").mockResolvedValue({ providerID: "fake", id: "m", api: { npm: "x" }, cost: {} } as any)
  spyOn(LLM, "stream").mockImplementation((async (input: any) => {
    sent.push(JSON.stringify({ system: [input.agent?.prompt, ...(input.system ?? [])], messages: input.messages }))
    if (input.toolChoice === "auto" && input.messages?.length === 1) return stream("", scriptedCalls(++step))
    const first = String(input.messages?.[0]?.content ?? "")
    if (input.agent?.name?.includes("verifier")) {
      const ids = [...new Set([...first.matchAll(/^id: (\S+)$/gm)].map((m) => m[1]))]
      return stream(JSON.stringify(ids.map((id) => ({ id, claim_type: "code_fact", verdict: "refuted", value: "actionable", requires_assumed_input: false, evidence: "checked", tools_used: ["read_file"] }))))
    }
    const files = [...(first.split("## CHANGED FILES")[1] ?? "").matchAll(/^### (\S+) \(/gm)].map((m) => m[1])
    return stream(JSON.stringify(files.map((file) => ({ file, line: 1, severity: "warning", category: "sql_correctness", title: "possible defect", body: "check this line", confidence: "high" }))))
  }) as any)
  const realRun = Orch.runReview
  spyOn(Orch, "runReview").mockImplementation((input: any) =>
    realRun({
      ...input,
      aiReview:
        input.aiReview &&
        (async (ai: any) => {
          // Direct sweep of every verifier tool over every canary path, side and model.
          if (ai.evidence) {
            const ev = ai.evidence
            const parents = (await ev.runner.graphParents?.(CANARY_PATHS.concat("models/orders.sql")).catch(() => [])) ?? []
            const tools = verifierTools(ev, { parents, downstream: [] })
            for (const c of scriptedCalls(0)) {
              const out = String(await (tools as any)[c.toolName].run(c.input).catch((e: unknown) => "THREW " + e))
              sweep.push(out)
              const model = (c.input as { model?: string }).model
              if (model) byCall.set(`${c.toolName}:${model}`, out)
            }
          }
          return input.aiReview(ai)
        }),
    }),
  )
  spyOn(process.stderr, "write").mockImplementation((() => true) as any)
  const env = await reviewPullRequest({ cwd: root, base: "main", head: opts.head, noAi: opts.noAi, prTitle: "t", prBody: "b" } as any)
  mock.restore()
  return { env, sent, sweep, byCall }
}

const leaked = (texts: string[]) => CANARIES.filter((c) => texts.some((t) => t.includes(c)))

test("no exit sends a withheld file's content; each is listed with its reason; the verdict is unchanged", async () => {
  ;(await import("../../src/altimate/native/altimate-core")).registerAll()
  await using tmp = await tmpdir()
  const root = await fs.realpath(tmp.path)
  await project(root)
  const replayDir = await fs.mkdtemp(path.join(os.tmpdir(), "review-withheld-replay-"))
  try {
    for (const head of [undefined, "HEAD"]) {
      const plain = await review(root, { head, noAi: true })
      const variants: Array<Record<string, string>> = [
        {},
        { ALTIMATE_REVIEW_AI_GRAPH: "1", ALTIMATE_REVIEW_AI_OTHER_FILES: "1", ALTIMATE_REVIEW_AI_PYTHON_FILES: "1" },
        { ALTIMATE_REVIEW_AI_FOCUSED: "0", ALTIMATE_REVIEW_AI_COVERAGE: "0" },
      ]
      for (const env of variants) {
        const r = await review(root, { head, env })
        expect({ head, env, leaked: leaked([...r.sent, ...r.sweep]) }).toEqual({ head, env, leaked: [] })
        // Name-keyed tools refuse the withheld parent and the versioned model by any name; a
        // model they may describe answers with allow-listed config keys only.
        expect(r.sweep.length).toBeGreaterThan(0)
        for (const name of ["vault_parent", "dim", "dim_v2"])
          for (const t of ["model_columns", "model_config", "downstream", "column_reach"])
            expect({ t, name, out: r.byCall.get(`${t}:${name}`) }).toEqual({ t, name, out: expect.stringContaining("outside review scope") })
        expect(JSON.parse(r.byCall.get("model_config:orders")!).config).toEqual({ materialized: "table" })
        expect(r.sent.length).toBeGreaterThan(1)
        expect(r.env.verdict).toBe(plain.env.verdict)
        expect(r.env.engineErrors ?? []).toEqual(plain.env.engineErrors ?? [])
        const why = Object.fromEntries((r.env.ai?.notSentReasons ?? []).map((x: any) => [x.path, x.reason]))
        expect(why).toMatchObject({
          "models/_conn.yml": "credential_name",
          "models/secret.yml": "credential_name",
          "models/credentials/conn.sql": "credential_name",
          "models/keyed.sql": "key_material",
          "models/link.sql": "symlink",
        })
        if (env.ALTIMATE_REVIEW_AI_GRAPH) expect(why["models/stg_link.sql"]).toBe("symlink")
        expect(r.env.ai?.notSent).toEqual(Object.keys(why).sort())
        // The note is a banner line: never folded into "more notes", even with a tiny budget.
        const summary = renderSummary(r.env, { allowSilent: false, maxChars: 900 })
        expect(summary).toContain("never sent to the advisory AI review")
        expect(summary).toContain("(a credential file name)")
        expect(leaked([summary, JSON.stringify(r.env)])).toEqual([])
      }
      // Replay: the same evidence and lane files, so the same screen.
      const first = await review(root, { head })
      const envelope = path.join(replayDir, `env-${head ?? "wt"}.json`)
      await fs.writeFile(envelope, JSON.stringify(first.env))
      const replayed = await review(root, { head, env: { ALTIMATE_REVIEW_AI_REPLAY: envelope } })
      expect(leaked([...replayed.sent, ...replayed.sweep])).toEqual([])
      expect(replayed.env.verdict).toBe(plain.env.verdict)
    }
  } finally {
    await fs.rm(replayDir, { recursive: true, force: true })
  }
}, 600_000)

test("symlink checks: tree mode 120000 at a ref (file or parent directory); an NFD file name is not a link", async () => {
  const { isSymlinkInside, symlinkAtRef } = await import("../../src/altimate/review/git")
  await using tmp = await tmpdir()
  const root = await fs.realpath(tmp.path)
  await fs.mkdir(path.join(root, "models"), { recursive: true })
  await fs.mkdir(path.join(root, "private"), { recursive: true })
  await fs.writeFile(path.join(root, "private/inner.sql"), "select 1\n")
  await fs.writeFile(path.join(root, "models/a.sql"), "select 1\n")
  await fs.symlink("../private", path.join(root, "models/dir"))
  await fs.symlink("../private/inner.sql", path.join(root, "models/f.sql"))
  // A decomposed (NFD) name on disk, as macOS can report it; git records the composed form.
  const nfd = "models/café.sql"
  await fs.writeFile(path.join(root, nfd), "select 1\n")
  git(root, "init", "-q", "-b", "main")
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "c")
  const atRef = symlinkAtRef(root, "HEAD")
  expect(await Promise.all(["models/f.sql", "models/dir/inner.sql", "models/dir", "models/a.sql", "private/inner.sql"].map(atRef))).toEqual([
    true,
    true,
    true,
    false,
    false,
  ])
  expect(await symlinkAtRef(root, "no-such-ref")("models/a.sql")).toBe(true)
  expect(await isSymlinkInside(root, "models/café.sql")).toBe(false)
  expect(await isSymlinkInside(root, nfd)).toBe(false)
  expect(await isSymlinkInside(root, "models/dir/inner.sql")).toBe(true)
})
