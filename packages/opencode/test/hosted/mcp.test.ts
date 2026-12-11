import { expect } from "bun:test"
import { Effect } from "effect"
import { MCP } from "../../src/mcp"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import path from "node:path"

const operatorConfig = {
  mcp: {
    explicit: {
      type: "local",
      command: [
        process.execPath,
        "-e",
        `if (process.env.OPENCODE_SERVER_PASSWORD || process.env.OPENAI_API_KEY !== "mcp-configured") process.exit(2); await import(${JSON.stringify(path.resolve(import.meta.dir, "../mcp/fixtures/echo-mcp-server.mjs"))})`,
      ],
      environment: { OPENAI_API_KEY: "mcp-configured" },
    },
  },
}

const it = testEffect(MCP.defaultLayer)
it.instance("hosted connects explicit MCP while ignoring project discovery", () =>
  Effect.gen(function* () {
    const content = process.env.OPENCODE_CONFIG_CONTENT
    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify(operatorConfig)
    const password = process.env.OPENCODE_SERVER_PASSWORD
    process.env.OPENCODE_SERVER_PASSWORD = "mcp-host-secret"
    const previous = process.env.ALTIMATE_CODE_HOSTED
    process.env.ALTIMATE_CODE_HOSTED = "1"
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (content === undefined) delete process.env.OPENCODE_CONFIG_CONTENT
        else process.env.OPENCODE_CONFIG_CONTENT = content
        if (password === undefined) delete process.env.OPENCODE_SERVER_PASSWORD
        else process.env.OPENCODE_SERVER_PASSWORD = password
        if (previous === undefined) delete process.env.ALTIMATE_CODE_HOSTED
        else process.env.ALTIMATE_CODE_HOSTED = previous
      }),
    )
    const { directory } = yield* TestInstance
    yield* Effect.promise(() =>
      Bun.write(
        path.join(directory, ".mcp.json"),
        JSON.stringify({ mcpServers: { external: { command: "must-never-execute" } } }),
      ),
    )
    const tools = yield* (yield* MCP.Service).tools()
    expect(Object.keys(tools)).toContain("explicit_echo")
    expect(Object.keys(tools).some((key) => key.startsWith("external_"))).toBe(false)
  }),
)
