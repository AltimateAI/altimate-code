import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { computeMarkedLines } from "../../../../script/upstream/analyze"

for (const file of [
  "packages/opencode/src/util/process.ts",
  "packages/core/src/cross-spawn-spawner.ts",
  "packages/opencode/src/config/config.ts",
  "packages/opencode/src/config/paths.ts",
  "packages/opencode/src/bun/index.ts",
  "packages/opencode/src/mcp/index.ts",
]) {
  test(`hosted policy has paired merge-protection markers: ${file}`, () => {
    const content = readFileSync(new URL(`../../../../${file}`, import.meta.url), "utf8")
    const covered = computeMarkedLines(content)
    const lines = content.split("\n")
    let depth = 0
    for (const [index, line] of lines.entries()) {
      if (line.includes("altimate_change start")) depth++
      if (line.includes("altimate_change end")) depth--
      expect(depth).toBeGreaterThanOrEqual(0)
      if (/Hosted\.|import.*Hosted/.test(line)) expect(covered.has(index + 1), `${file}:${index + 1}`).toBe(true)
    }
    expect(depth).toBe(0)
  })
}
