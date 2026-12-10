import { expect } from "bun:test"
import { Effect } from "effect"
import { MCP } from "../../src/mcp"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import path from "node:path"

const it = testEffect(MCP.defaultLayer)
it.instance(
  "hosted connects explicit MCP while ignoring project discovery",
  () =>
    Effect.gen(function* () {
      const previous = process.env.ALTIMATE_CODE_HOSTED
      process.env.ALTIMATE_CODE_HOSTED = "1"
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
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
  {
    config: {
      mcp: {
        explicit: {
          type: "local",
          command: [process.execPath, path.resolve(import.meta.dir, "../mcp/fixtures/echo-mcp-server.mjs")],
        },
      },
    },
  },
)
