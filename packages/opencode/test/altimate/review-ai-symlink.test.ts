import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { promises as fs } from "node:fs"
import path from "node:path"
import * as Orch from "../../src/altimate/review/orchestrate"
import { reviewPullRequest } from "../../src/altimate/review/run"
import { renderSummary } from "../../src/altimate/review/format"
import { Provider } from "../../src/provider/provider"
import { LLM } from "../../src/session/llm"
import { tmpdir } from "../fixture/fixture"

/**
 * A working-tree review follows a symlink inside the checkout: a PR that adds `models/x.sql ->
 * ../profiles.yml` would hand the AI lane the profile a CI step writes from secrets. No lane sends
 * such a file, nor one renamed from a credential name, nor one whose content holds key material.
 */

// Secret-shaped values, built at run time.
const PW = "zq" + "ciprofile" + "secret" + "pw"
const KEY_ID = "AK" + "IA" + "QWERTYUIOPASDFGH"
const PEM = ["-----BEGIN", "PRIVATE KEY-----"].join(" ") + "\nMIIB" + "x".repeat(40) + "\n" + ["-----END", "PRIVATE KEY-----"].join(" ")

const git = (cwd: string, ...a: string[]) =>
  execFileSync("git", ["-c", "commit.gpgsign=false", ...a], {
    cwd,
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  })

const savedEnv = { ...process.env }
afterEach(() => {
  mock.restore()
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k]
  Object.assign(process.env, savedEnv)
})

test("symlinks, a file renamed from a credential name and key material never reach the provider", async () => {
  ;(await import("../../src/altimate/native/altimate-core")).registerAll()
  await using tmp = await tmpdir()
  const root = await fs.realpath(tmp.path)
  const w = async (p: string, b: string) => {
    await fs.mkdir(path.dirname(path.join(root, p)), { recursive: true })
    await fs.writeFile(path.join(root, p), b)
  }
  await w("dbt_project.yml", "name: shop\nversion: '1'\nprofile: shop\n")
  await w("models/a.sql", "select 1 as id\n")
  await w("config/profiles.yml", "version: 2\nmodels: []\n")
  await w(".gitignore", "profiles.yml\ntarget/\n")
  git(root, "init", "-q", "-b", "main")
  git(root, "add", "-A", "-f")
  git(root, "commit", "-q", "-m", "b")
  git(root, "checkout", "-q", "-b", "pr")
  await fs.symlink("../profiles.yml", path.join(root, "models/leak.sql"))
  await fs.symlink("../profiles.yml", path.join(root, "models/leak.yml"))
  git(root, "mv", "-f", "config/profiles.yml", "models/_conn.yml")
  await w("models/keyed.sql", `select '${PEM.replace(/\n/g, " ")}' as k\n`)
  await w("models/a.sql", "select 1 as id, 2 as b\n")
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "pr")
  // What a CI step writes from secrets after checkout (untracked, ignored).
  await w("profiles.yml", `shop:\n  outputs:\n    ci:\n      type: snowflake\n      password: ${PW}\n      private_key_id: ${KEY_ID}\n`)

  const sent: string[] = []
  spyOn(Provider, "defaultModel").mockResolvedValue({ providerID: "fake", modelID: "m" } as any)
  spyOn(Provider, "getModel").mockResolvedValue({ providerID: "fake", id: "m", api: { npm: "x" }, cost: {} } as any)
  spyOn(LLM, "stream").mockImplementation((async (input: any) => {
    sent.push(JSON.stringify(input.messages))
    return {
      fullStream: (async function* () {})(),
      text: Promise.resolve("[]"),
      totalUsage: Promise.resolve(undefined),
      providerMetadata: Promise.resolve(undefined),
      finishReason: Promise.resolve("stop"),
      response: Promise.resolve({ messages: [] }),
    }
  }) as any)
  let laneFiles: string[] = []
  const realRun = Orch.runReview
  spyOn(Orch, "runReview").mockImplementation((input: any) =>
    realRun({
      ...input,
      aiReview:
        input.aiReview &&
        (async (ai: any) => {
          laneFiles = ai.files.map((f: any) => f.path)
          return input.aiReview(ai)
        }),
    }),
  )
  spyOn(process.stderr, "write").mockImplementation((() => true) as any)
  for (const k of Object.keys(process.env)) if (k.startsWith("ALTIMATE_REVIEW_") || k.startsWith("GITHUB_")) delete process.env[k]

  const env = await reviewPullRequest({ cwd: root, base: "main", prTitle: "t", prBody: "b" })
  const all = sent.join("\n") + JSON.stringify(laneFiles)
  expect(all).not.toContain(PW)
  expect(all).not.toContain(KEY_ID)
  expect(all).not.toContain("PRIVATE KEY")
  expect(laneFiles).toEqual(["models/a.sql"])
  expect(env.ai?.notSent).toEqual(["models/_conn.yml", "models/keyed.sql", "models/leak.sql", "models/leak.yml"])
  const summary = renderSummary(env, { allowSilent: false })
  expect(summary).toContain("never sent to the advisory AI review")
  expect(summary).not.toContain(PW)
}, 120_000)
