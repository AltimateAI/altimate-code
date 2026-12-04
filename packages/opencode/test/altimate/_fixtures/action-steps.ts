// Runs steps of the review GitHub Action (github/review/action.yml) the way the runner does: the
// step's `run` text in a file, executed by its `shell` (`bash` is `bash --noprofile --norc -eo
// pipefail {0}`; a custom shell is split on spaces with `{0}` replaced by the file).
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import YAML from "yaml"

export const ACTION_PATH = path.join(import.meta.dir, "../../../../../github/review/action.yml")

export interface ActionStep {
  name: string
  id?: string
  shell?: string
  run?: string
  env?: Record<string, string>
  if?: string
}

export async function actionSteps(): Promise<ActionStep[]> {
  return YAML.parse(await fs.readFile(ACTION_PATH, "utf8")).runs.steps
}

export async function actionStep(name: string): Promise<ActionStep> {
  const step = (await actionSteps()).find((s) => s.name === name)
  if (!step?.run) throw new Error(`no run step named ${name}`)
  return step
}

/** The argv the runner would start for `step` with its script at `file`. */
export function shellArgv(step: ActionStep, file: string): string[] {
  const shell = step.shell === "bash" || !step.shell ? "bash --noprofile --norc -eo pipefail {0}" : step.shell
  return shell.split(/\s+/).map((part) => (part === "{0}" ? file : part))
}

/** Start `step` (not awaited): the script goes to a file under `dir`. */
export async function spawnStep(step: ActionStep, env: Record<string, string | undefined>, opts: { cwd?: string; dir?: string } = {}) {
  const dir = opts.dir ?? (await fs.mkdtemp(path.join(os.tmpdir(), "action-step-")))
  const file = path.join(dir, `step-${Math.random().toString(36).slice(2)}.sh`)
  await fs.writeFile(file, step.run!)
  const clean = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)) as Record<string, string>
  return Bun.spawn(shellArgv(step, file), { cwd: opts.cwd, env: clean, stdout: "pipe", stderr: "pipe" })
}

/** Run `step` to the end. */
export async function runStep(step: ActionStep, env: Record<string, string | undefined>, opts: { cwd?: string; dir?: string } = {}) {
  const proc = await spawnStep(step, env, opts)
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { stdout, stderr, exitCode }
}

/** `KEY=value` lines of a `$GITHUB_OUTPUT` file. */
export async function readOutputs(file: string): Promise<Record<string, string>> {
  const text = await fs.readFile(file, "utf8").catch(() => "")
  return Object.fromEntries(
    text
      .split("\n")
      .filter((l) => l.includes("="))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  )
}

/** Run `Pin the review tools` with `home` and `PATH` (where `jq`, and `altimate` when not under
 *  `$HOME/.altimate/bin`, are found); returns the review step's `PIN_*` variables. */
export async function pinTools(home: string, env: Record<string, string | undefined> = {}): Promise<Record<string, string>> {
  const out = path.join(home, `pin-output-${Math.random().toString(36).slice(2)}`)
  const r = await runStep(await actionStep("Pin the review tools"), { PATH: process.env.PATH, HOME: home, GITHUB_OUTPUT: out, ...env })
  if (r.exitCode !== 0) throw new Error(`pin step failed: ${r.stdout}${r.stderr}`)
  const o = await readOutputs(out)
  return {
    PIN_ALT: o.altimate,
    PIN_ALT_SHA: o.altimate_sha,
    PIN_JQ: o.jq,
    PIN_JQ_SHA: o.jq_sha,
    PIN_HASH: o.hash,
    PIN_HOME: o.home,
    PIN_GITDIR: o.gitdir,
    PIN_STATE: o.state,
  }
}

/** A stub `altimate` at `$home/.altimate/bin/altimate` running `body` (bash). */
export async function stubAltimate(home: string, body: string): Promise<string> {
  const file = path.join(home, ".altimate", "bin", "altimate")
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, `#!/bin/bash\n${body}\n`, { mode: 0o755 })
  await fs.chmod(file, 0o755)
  return file
}
