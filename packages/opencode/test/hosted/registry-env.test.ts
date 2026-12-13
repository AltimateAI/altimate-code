import { expect, spyOn, test } from "bun:test"
import { PackageRegistry } from "../../src/bun/registry"
import { Process } from "../../src/util/process"

test.each([false, true])("hosted=%s registry lookup filters inherited secrets and retains Bun dispatch", async (hosted) => {
  const values = { ALTIMATE_CODE_HOSTED: hosted ? "1" : "0", OPENAI_API_KEY: "secret", OPENCODE_SERVER_PASSWORD: "secret" }
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]))
  const run = spyOn(Process, "run").mockResolvedValue({ code: 0, stdout: Buffer.from("1.0.0"), stderr: Buffer.from("") })
  try {
    Object.assign(process.env, values)
    expect(await PackageRegistry.info("example", "version")).toBe("1.0.0")
    const env = run.mock.calls[0]?.[1]?.env
    expect(env?.BUN_BE_BUN).toBe("1")
    expect(env?.OPENAI_API_KEY).toBe(hosted ? undefined : "secret")
    expect(env?.OPENCODE_SERVER_PASSWORD).toBe(hosted ? undefined : "secret")
  } finally {
    run.mockRestore()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})
