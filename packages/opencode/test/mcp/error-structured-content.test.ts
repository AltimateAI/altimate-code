// altimate_change - new file
//
// A tool error that carries structuredContent not matching the tool's declared
// outputSchema must reach the catalog's error path with the result's text, not
// the SDK's output-schema validation error. Successful results are still validated.
import path from "node:path"
import { describe, expect, test } from "bun:test"

describe("mcp tool error with structuredContent", () => {
  test("isError results skip output-schema validation; successful results do not", async () => {
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "../fixture/mcp-error-structured-content.ts")], {
      cwd: path.join(import.meta.dir, "../.."),
      stdout: "pipe",
      stderr: "pipe",
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      Bun.readableStreamToText(child.stdout),
      Bun.readableStreamToText(child.stderr),
    ])

    expect(code, stderr).toBe(0)
    const outcomes = JSON.parse(stdout)
    expect(outcomes.refused).toEqual({ error: "Access denied.\n\nAsk an admin for access." })
    expect(outcomes.mismatched.error).toContain("Structured content does not match the tool's output schema")
    expect(outcomes.ok).toEqual({ ok: ['{"answer":"42"}'] })
    expect(outcomes.legacyFalse.error).toContain("Structured content does not match the tool's output schema")
  })
})
