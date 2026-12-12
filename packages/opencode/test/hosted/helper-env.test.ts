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

for (const hosted of [false, true]) {
  test(`hosted=${hosted}: scratch helpers isolate AWS files and inherited settings`, () => {
    process.env.ALTIMATE_CODE_HOSTED = hosted ? "1" : "0"
    const previous = process.env.ALTIMATE_CODE_HOSTED_TOOL_ENV
    process.env.ALTIMATE_CODE_HOSTED_TOOL_ENV = "AWS_CONFIG_FILE,AWS_PROFILE"
    try {
      for (const overrides of [{}, { AWS_CONFIG_FILE: "/operator/aws-config", AWS_SHARED_CREDENTIALS_FILE: "/operator/credentials" }]) {
        const parent = { HOME: "/operator", AWS_PROFILE: "operator-profile", AWS_ACCESS_KEY_ID: "secret", ...overrides }
        const scratch = buildHelperEnv("/tmp/helper", parent, true)
        expect(scratch.AWS_CONFIG_FILE).toBe("/tmp/helper/.aws/config")
        expect(scratch.AWS_SHARED_CREDENTIALS_FILE).toBe("/tmp/helper/.aws/credentials")
        expect(scratch.AWS_PROFILE).toBeUndefined()
        expect(scratch.AWS_ACCESS_KEY_ID).toBeUndefined()
        const ordinary = buildHelperEnv("/tmp/helper", parent)
        expect(ordinary.AWS_CONFIG_FILE).toBe(overrides.AWS_CONFIG_FILE ?? "/operator/.aws/config")
        expect(ordinary.AWS_PROFILE).toBe("operator-profile")
      }
    } finally {
      if (previous === undefined) delete process.env.ALTIMATE_CODE_HOSTED_TOOL_ENV
      else process.env.ALTIMATE_CODE_HOSTED_TOOL_ENV = previous
    }
  })
}
