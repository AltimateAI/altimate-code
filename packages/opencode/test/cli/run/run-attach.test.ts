import { describe, expect, test } from "bun:test"
import { spawnSync } from "child_process"
import { mkdir, writeFile } from "fs/promises"
import path from "path"
import { attachmentKind } from "../../../src/altimate/cli/run-attach"
import { tmpdir } from "../../fixture/fixture"

describe("attachmentKind", () => {
  test("classifies regular files, directories and missing paths", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "a.txt")
    const dir = path.join(tmp.path, "dir")
    await writeFile(file, "hello")
    await mkdir(dir)

    expect(attachmentKind(file)).toBe("file")
    expect(attachmentKind(dir)).toBe("directory")
    expect(attachmentKind(path.join(tmp.path, "nope"))).toBe("missing")
  })

  test.skipIf(process.platform === "win32")("rejects a FIFO without blocking on it", async () => {
    await using tmp = await tmpdir()
    const fifo = path.join(tmp.path, "pipe")
    expect(spawnSync("mkfifo", [fifo]).status).toBe(0)

    const started = performance.now()
    expect(attachmentKind(fifo)).toBe("special")
    expect(performance.now() - started).toBeLessThan(1000)
  })
})
