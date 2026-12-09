/**
 * Runs the `open` package down its Windows branch without launching anything.
 *
 * Usage: OPEN_PROBE_TARGETS=<base64 of a JSON array of targets> bun open-win32-probe.ts <path to open's entry>
 * (The targets travel in the environment so no command-line quoting can alter them.)
 *
 * `open` and its dependencies read `process.platform` when they load, so the
 * platform is set before they are imported (on Windows this changes nothing).
 * `child_process.spawn` is replaced by a stub that records each command and
 * reports a clean exit. Prints the recorded launches as one line of JSON.
 */

import childProcess from "node:child_process"
import { EventEmitter } from "node:events"

Object.defineProperty(process, "platform", { value: "win32" })

const launches: Array<{ command: string; args: string[] }> = []
Object.assign(childProcess, {
  spawn: (command: string, args: string[]) => {
    launches.push({ command, args })
    const child = Object.assign(new EventEmitter(), { exitCode: 0, unref() {} })
    queueMicrotask(() => {
      child.emit("spawn")
      child.emit("close", 0)
    })
    return child
  },
})

const targets = JSON.parse(Buffer.from(process.env.OPEN_PROBE_TARGETS ?? "", "base64").toString()) as string[]
const { default: open } = await import(process.argv[2])
for (const target of targets) await open(target)
process.stdout.write(JSON.stringify(launches))
