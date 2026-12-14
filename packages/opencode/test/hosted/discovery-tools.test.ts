import { afterEach, expect, spyOn, test } from "bun:test"
import { McpDiscoverTool } from "../../src/altimate/tools/mcp-discover"
import { DatamateManagerTool } from "../../src/altimate/tools/datamate"
import { AltimateApi } from "../../src/altimate/api/client"
import { initTool } from "../altimate/tool-fixture"

const previous = process.env.ALTIMATE_CODE_HOSTED
afterEach(() => {
  if (previous === undefined) delete process.env.ALTIMATE_CODE_HOSTED
  else process.env.ALTIMATE_CODE_HOSTED = previous
})

for (const action of ["list", "add"]) {
  test(`hosted MCP discovery ${action} explains operator configuration without accessing a project`, async () => {
    process.env.ALTIMATE_CODE_HOSTED = "1"
    const tool = await initTool(McpDiscoverTool)
    const result = await tool.execute({ action }, { metadata() {} })
    expect(result.output).toContain("disabled in hosted mode")
    expect(result.output).toContain("operator")
    expect(result.output).not.toContain("Checked:")
    expect(result.output).not.toContain("No MCP servers found")
  })
}

test("hosted Datamate add refuses before credential lookup or project access", async () => {
  process.env.ALTIMATE_CODE_HOSTED = "1"
  const credentials = spyOn(AltimateApi, "isConfigured").mockImplementation(async () => { throw new Error("credential lookup") })
  try {
    const tool = await initTool(DatamateManagerTool)
    const result = await tool.execute({ operation: "add", datamate_id: "5" }, { metadata() {} })
    expect(result.title).toContain("read-only")
    expect(result.output).toContain("operator")
    expect(credentials).not.toHaveBeenCalled()
  } finally {
    credentials.mockRestore()
  }
})
