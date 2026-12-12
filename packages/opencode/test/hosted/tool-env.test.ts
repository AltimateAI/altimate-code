import { afterEach, expect, test } from "bun:test"
import { Effect } from "effect"
import { ChildProcess } from "effect/unstable/process"
import { AppProcess } from "@opencode-ai/core/process"
import { Hosted } from "@opencode-ai/core/flag/hosted"
import { BashTool } from "../../src/tool/bash"
import { shellChildEnv } from "../../src/tool/shell"
import { Instance } from "../../src/project/instance"
import { Config } from "../../src/config/config"
import { Provider } from "../../src/provider/provider"
import { SessionID, MessageID } from "../../src/session/schema"
import { tmpdir, provideTestInstance } from "../fixture/fixture"
import { initTool } from "../altimate/tool-fixture"
import { testEffect } from "../lib/effect"

const injected = {
  OPENCODE_SERVER_PASSWORD: "host-secret-sentinel",
  ALTIMATE_CLI_SERVER_PASSWORD: "alias-secret-sentinel",
  OPENAI_API_KEY: "provider-secret-sentinel",
  AWS_BEARER_TOKEN_BEDROCK: "config-promoted-secret-sentinel",
  AICORE_SERVICE_KEY: "config-service-secret-sentinel",
  UNLISTED_VALUE: "unlisted-sentinel",
  BUILD_REGION: "test-region",
  LANG: "C",
  LC_ALL: "C",
  TZ: "UTC",
  TERM: "dumb",
  USER: "hosted-test",
  ALTIMATE_CODE_HOSTED_TOOL_ENV:
    " BUILD_REGION,OPENAI_API_KEY,OPENCODE_SERVER_PASSWORD,ALTIMATE_CLI_SERVER_PASSWORD,AICORE_SERVICE_KEY,AWS_BEARER_TOKEN_BEDROCK ",
}
const previous = Object.fromEntries(
  [...Object.keys(injected), "ALTIMATE_CODE_HOSTED"].map((key) => [key, process.env[key]]),
)
afterEach(() => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

const context = {
  sessionID: SessionID.make("ses_hosted_env"),
  messageID: MessageID.make("msg_hosted_env"),
  callID: "env-test",
  agent: "build",
  abort: AbortSignal.any([]),
  messages: [],
  metadata: () => {},
  ask: async () => {},
}

for (const hosted of [true, false]) {
  test(`hosted=${hosted}: bash env excludes server/provider credentials only when hosted`, async () => {
    Object.assign(process.env, injected, { ALTIMATE_CODE_HOSTED: hosted ? "1" : "0" })
    await using tmp = await tmpdir({
      config: {
        shell: "/bin/sh",
        provider: {
          mock: {
            npm: "@ai-sdk/openai-compatible",
            options: { apiKey: "config-only-secret-sentinel", baseURL: "http://127.0.0.1:1/v1" },
            models: { mock: { name: "Mock" } },
          },
        },
      },
    })
    await provideTestInstance({
      directory: tmp.path,
      fn: (instance) =>
        Instance.restore(instance, async () => {
          // Load both config and providers: config credentials stay in server-side provider state.
          expect((await Config.get()).provider?.mock?.options?.apiKey).toBe(
            hosted ? undefined : "config-only-secret-sentinel",
          )
          await Provider.list()
          const bash = await initTool(BashTool)
          const result = await bash.execute({ command: "env", description: "Check child environment" }, context)
          expect(result.metadata.exit).toBe(0)
          const env = Object.fromEntries(
            result.output.split("\n").map((line) => {
              const index = line.indexOf("=")
              return [line.slice(0, index), line.slice(index + 1)]
            }),
          )
          for (const key of [
            "OPENCODE_SERVER_PASSWORD",
            "ALTIMATE_CLI_SERVER_PASSWORD",
            "OPENAI_API_KEY",
            "AWS_BEARER_TOKEN_BEDROCK",
            "AICORE_SERVICE_KEY",
            "UNLISTED_VALUE",
          ] as const) {
            expect<string | undefined>(env[key]).toEqual(hosted ? undefined : injected[key])
          }
          for (const key of ["BUILD_REGION", "LANG", "LC_ALL", "TZ", "TERM", "USER"] as const)
            expect(env[key]).toBe(injected[key])
          expect<string | undefined>(env.HOME).toEqual(process.env.HOME)
          expect<string | undefined>(env.TMPDIR).toEqual(process.env.TMPDIR)
          expect(env.PATH).toContain(process.env.PATH!)
          expect(result.output.includes("config-only-secret-sentinel")).toBe(false)
          expect(process.env.OPENCODE_SERVER_PASSWORD).toBe(injected.OPENCODE_SERVER_PASSWORD)
        }),
    })
  })
}

test("persistent shell filters plugin overrides and cannot override host opt-in policy", () => {
  Object.assign(process.env, injected, { ALTIMATE_CODE_HOSTED: "1" })
  const env = shellChildEnv({
    OPENAI_API_KEY: "plugin-secret",
    UNLISTED_VALUE: "plugin-value",
    ALTIMATE_CODE_HOSTED_TOOL_ENV: "UNLISTED_VALUE",
  })
  expect(env.OPENAI_API_KEY).toBeUndefined()
  expect(env.UNLISTED_VALUE).toBeUndefined()
  expect(env.BUILD_REGION).toBe("test-region")
  expect(
    Hosted.toolEnv({
      OPENCODE_CONFIG_CONTENT: "config-only-secret-sentinel",
      ALTIMATE_CLI_CONFIG: "/private/server.json",
    }),
  ).toEqual({ ALTIMATE_CODE_HOSTED: "1" })
})

const it = testEffect(AppProcess.defaultLayer)
for (const hosted of [true, false]) {
  it.live(`hosted=${hosted}: process spawner filters inheritance and preserves trusted overrides`, () =>
    Effect.gen(function* () {
      Object.assign(process.env, injected, { ALTIMATE_CODE_HOSTED: hosted ? "1" : "0" })
      const processService = yield* AppProcess.Service
      const inherited = yield* processService.run(ChildProcess.make("/usr/bin/env", [], { extendEnv: true }))
      for (const name of ["OPENAI_API_KEY", "OPENCODE_SERVER_PASSWORD", "UNLISTED_VALUE"])
        expect(inherited.stdout.toString().includes(`${name}=`)).toBe(!hosted)
      const result = yield* processService.run(
        ChildProcess.make("/usr/bin/env", [], {
          extendEnv: true,
          env: {
            OPENAI_API_KEY: "override-secret",
            BUILD_REGION: "override-region",
            BUN_BE_BUN: "1",
            GIT_TERMINAL_PROMPT: "0",
            GIT_DIR: "/tmp/repo.git",
            GIT_WORK_TREE: "/tmp/repo",
          },
        }),
      )
      const output = result.stdout.toString()
      expect(output.includes("OPENAI_API_KEY=override-secret")).toBe(true)
      expect(output.includes("OPENCODE_SERVER_PASSWORD=")).toBe(!hosted)
      expect(output.includes("BUILD_REGION=override-region")).toBe(true)
      for (const item of ["BUN_BE_BUN=1", "GIT_TERMINAL_PROMPT=0", "GIT_DIR=/tmp/repo.git", "GIT_WORK_TREE=/tmp/repo"])
        expect(output).toContain(item)
    }),
  )
}

test("hosted child flag survives even with an empty or hostile source", () => {
  process.env.ALTIMATE_CODE_HOSTED = "true"
  expect(Hosted.toolEnv({})).toEqual({ ALTIMATE_CODE_HOSTED: "1" })
  expect(Hosted.toolEnv({ ALTIMATE_CODE_HOSTED: "0" }).ALTIMATE_CODE_HOSTED).toBe("1")
})

test("hosted inherited environment preserves proxy and CA configuration", () => {
  process.env.ALTIMATE_CODE_HOSTED = "1"
  const names = [
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "NO_PROXY",
    "https_proxy",
    "http_proxy",
    "no_proxy",
    "SSL_CERT_FILE",
    "NODE_EXTRA_CA_CERTS",
    "REQUESTS_CA_BUNDLE",
  ]
  const source = Object.fromEntries(names.map((name) => [name, "sentinel"]))
  const filtered = Hosted.toolEnv(source)
  for (const name of names) expect(filtered[name]).toBe("sentinel")
})

test("hosted preserves Windows process startup and cleanup variables case-insensitively", () => {
  process.env.ALTIMATE_CODE_HOSTED = "1"
  const source = {
    Path: "C:\\Windows\\System32",
    SystemRoot: "C:\\Windows",
    windir: "C:\\Windows",
    ComSpec: "C:\\Windows\\System32\\cmd.exe",
    PATHEXT: ".EXE;.CMD",
    USERPROFILE: "C:\\Users\\runner",
    TEMP: "C:\\Temp",
    TMP: "C:\\Temp",
    OPENAI_API_KEY: "secret",
  }
  const { OPENAI_API_KEY, ...expected } = source
  expect(Hosted.toolEnv(source)).toMatchObject(expected)
  expect(Hosted.toolEnv(source)).not.toHaveProperty("OPENAI_API_KEY")
})
