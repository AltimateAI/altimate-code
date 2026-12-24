// Real processes in throwaway homes: altimate-core writes `~/.altimate/machine-id` when its own usage
// event is on, so the file's absence shows the event was silenced.
import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import path from "node:path"
import { tmpdir } from "../fixture/fixture"

const root = path.join(import.meta.dir, "../..")
const script = `
const { CoreTelemetry } = await import(${JSON.stringify(path.join(root, "src/altimate/native/core-telemetry.ts"))})
await CoreTelemetry.silenceIfOff(process.env.PROJECT)
const core = await import("@altimateai/altimate-core")
if (core.isSafe("select 1") !== true) throw new Error("core did not answer")
core.formatSql("select 1", "snowflake")
// Core writes the id from a background thread: wait for it, up to a bound when it never comes.
const { existsSync } = await import("node:fs")
const until = Date.now() + 5_000
while (!existsSync(process.env.HOME + "/.altimate/machine-id") && Date.now() < until) await Bun.sleep(50)
`

async function machineIdWritten(config: object | undefined) {
  await using tmp = await tmpdir()
  const home = path.join(tmp.path, "home")
  const project = path.join(tmp.path, "project")
  await Bun.write(path.join(home, ".keep"), "")
  await Bun.write(path.join(project, ".keep"), "")
  if (config) await Bun.write(path.join(project, "opencode.json"), JSON.stringify(config))
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(ALTIMATE_|OPENCODE_|DO_NOT_TRACK$|XDG_)/.test(key)),
  )
  const child = Bun.spawn([process.execPath, "-e", script], {
    cwd: root,
    // A dead proxy: the control's event goes nowhere.
    env: { ...env, HOME: home, USERPROFILE: home, PROJECT: project, HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9" },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()])
  expect(code, err).toBe(0)
  return existsSync(path.join(home, ".altimate", "machine-id"))
}

test("telemetry.disabled in the project's config silences altimate-core's own usage event", async () => {
  expect(await machineIdWritten({ telemetry: { disabled: true } })).toBe(false)
  // Controls: without the opt-out the same run leaves core's event on.
  expect(await machineIdWritten(undefined)).toBe(true)
  expect(await machineIdWritten({ telemetry: { disabled: false } })).toBe(true)
}, 60_000)
