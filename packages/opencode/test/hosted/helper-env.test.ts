import { afterEach, expect, test } from "bun:test"
import { buildHelperEnv } from "@altimateai/drivers/local-engine"
import { ClaudeQueryOptions } from "../../src/altimate/provider/claude-agent/claude/query-options"
import { ClaudeIO } from "../../src/altimate/provider/claude-agent/claude/io"

const keys = ["ALTIMATE_CODE_HOSTED", "OPENCODE_CONFIG_CONTENT", "HOST_SECRET"]
const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
afterEach(() => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

test("hosted native helper removes inherited cloud secrets and keeps internal Bun mode", () => {
  process.env.ALTIMATE_CODE_HOSTED = "1"
  const env = buildHelperEnv("/tmp/helper", {
    AWS_BEARER_TOKEN_BEDROCK: "aws-sentinel",
    AZURE_CLIENT_SECRET: "azure-sentinel",
    MOTHERDUCK_TOKEN: "duck-sentinel",
    PATH: "/bin",
    HTTPS_PROXY: "http://proxy.example",
    SSL_CERT_FILE: "/cert.pem",
  })
  expect(JSON.stringify(env)).not.toContain("sentinel")
  expect(env).toMatchObject({
    BUN_BE_BUN: "1",
    ALTIMATE_CODE_HOSTED: "1",
    HTTPS_PROXY: "http://proxy.example",
    SSL_CERT_FILE: "/cert.pem",
  })
})

test("hosted Claude options filter inheritance before adding explicit connection credentials", () => {
  process.env.ALTIMATE_CODE_HOSTED = "1"
  const options = ClaudeQueryOptions.base({
    executable: "/bin/claude",
    io: {
      ...ClaudeIO.real,
      env: () => ({
        OPENCODE_SERVER_PASSWORD: "server-sentinel",
        AWS_BEARER_TOKEN_BEDROCK: "aws-sentinel",
        ANTHROPIC_API_KEY: "inherited-sentinel",
      }),
    },
    connection: ClaudeQueryOptions.connectionEnv({ settings: { apiKey: "explicit-credential" } }),
  })
  expect(JSON.stringify(options.env)).not.toContain("sentinel")
  expect(options.env).toMatchObject({ ANTHROPIC_API_KEY: "explicit-credential", ALTIMATE_CODE_HOSTED: "1" })
})

test("hosted scratch helpers keep cloud CLI directories private even when opted in", () => {
  process.env.ALTIMATE_CODE_HOSTED = "1"
  const previous = process.env.ALTIMATE_CODE_HOSTED_TOOL_ENV
  process.env.ALTIMATE_CODE_HOSTED_TOOL_ENV = "AZURE_CONFIG_DIR,CLOUDSDK_CONFIG"
  try {
    const source = { AZURE_CONFIG_DIR: "/operator/azure", CLOUDSDK_CONFIG: "/operator/gcloud" }
    const scratch = buildHelperEnv("/tmp/helper", source, true)
    expect(scratch.AZURE_CONFIG_DIR).toBeUndefined()
    expect(scratch.CLOUDSDK_CONFIG).toBeUndefined()
    expect(buildHelperEnv("/tmp/helper", source)).toMatchObject(source)
  } finally {
    if (previous === undefined) delete process.env.ALTIMATE_CODE_HOSTED_TOOL_ENV
    else process.env.ALTIMATE_CODE_HOSTED_TOOL_ENV = previous
  }
})
