import { describe, test, expect } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { findDbtV2Binary } from "@altimateai/dbt-integration"
import { create } from "../src/adapter"

// altimate-code's dbt tools tell a Fusion adapter that started without a dbt 2.x binary by asking the
// integration beneath it (`currentIntegration.fusionBinaryMissing()`), not by reading its error text, which
// is written for the editor. This pins that the locked dbt-integration answers it. It runs in a `bun test`
// process of its own: dbt-cli.test.ts mocks the execFile that the binary lookup runs, for every later file.
const skipped = process.platform === "win32"

// dbt-integration also looks in ~/.local/bin by os.homedir(), which a running test can't redirect: a machine
// with dbt Fusion installed there always finds one. Looked for only where the test runs.
const fusionAtHome = !skipped && !!(await findDbtV2Binary({ env: { PATH: "" }, skipScripts: false, timeoutMs: 15_000 }))

describe.skipIf(skipped)("a Fusion adapter's missing binary", () => {
  test.skipIf(fusionAtHome)("is reported by the integration beneath the adapter, and is why its dbt commands fail", async () => {
    const root = mkdtempSync(join(tmpdir(), "dbt-tools-fusion-missing-"))
    const project = join(root, "project")
    mkdirSync(project)
    mkdirSync(join(root, "empty"))
    writeFileSync(join(project, "dbt_project.yml"), "name: p\nversion: '1.0'\nprofile: p\n")
    const saved = process.env.PATH
    // No dbt next to the Python, nor on PATH.
    process.env.PATH = join(root, "empty")
    try {
      const adapter: any = await create({
        projectRoot: project,
        pythonPath: join(root, "venv", "bin", "python"),
        dbtIntegration: "fusion",
        queryLimit: 500,
      } as any)
      try {
        expect(adapter.currentIntegration?.fusionBinaryMissing?.()).toBe(true)
        const failure = await adapter.immediatelyExecuteSQLWithLimit("select 1", "m", 1).then(
          () => "",
          (e: unknown) => (e instanceof Error ? e.message : String(e)),
        )
        expect(failure).toStartWith("dbt Fusion was not found")
      } finally {
        await adapter.dispose()
      }
    } finally {
      process.env.PATH = saved
      rmSync(root, { recursive: true, force: true })
    }
  })
})
