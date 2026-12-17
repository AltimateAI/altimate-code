import { expect, test } from "bun:test"

for (const value of ["yes", "tru", "unexpected-secret", "1", " TRUE ", "0", "false", "", "   "]) {
  test(`hosted startup validates switch ${JSON.stringify(value)}`, async () => {
    const child = Bun.spawn([process.execPath, "-e", 'import { Hosted } from "@opencode-ai/core/flag/hosted"; console.log(Hosted.enabled()); Hosted.enabled()'], {
      cwd: import.meta.dir,
      env: { ...process.env, ALTIMATE_CODE_HOSTED: value },
      stdout: "pipe", stderr: "pipe",
    })
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    expect(code, stderr).toBe(0)
    expect(stdout.trim()).toBe(String(["1", "true"].includes(value.trim().toLowerCase())))
    const invalid = ["yes", "tru", "unexpected-secret", "", "   "].includes(value)
    expect(stderr.split("Unrecognized ALTIMATE_CODE_HOSTED").length - 1).toBe(invalid ? 1 : 0)
    if (invalid) {
      expect(stderr).toContain("Servers refuse to start with it; other commands run without the hosted profile.")
      expect(stderr).not.toContain("unexpected-secret")
    }
  })
}

test("hosted switch warns at startup without calling enabled", async () => {
  const child = Bun.spawn([process.execPath, "-e", 'import "@opencode-ai/core/flag/hosted"'], {
    cwd: import.meta.dir,
    env: { ...process.env, ALTIMATE_CODE_HOSTED: "tru" },
    stdout: "pipe", stderr: "pipe",
  })
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
  expect(code, stderr).toBe(0)
  expect(stderr).toContain("Unrecognized ALTIMATE_CODE_HOSTED")
})
