// altimate_change - new file
//
// Runs the compiled binary (OPENCODE_TEST_CLI) through one Amazon Bedrock turn per AWS credential source, against
// local fakes of Bedrock, STS, the SSO portal, EC2 IMDS and the ECS credentials endpoint. Each run gets a scratch
// HOME and an environment holding only its own source; each credential endpoint issues a distinct fake key, and the
// fake Bedrock checks the request was signed with exactly that key (and session token) and its secret. No AWS
// account, no network, no secrets. Skipped unless OPENCODE_TEST_CLI points at a compiled binary: the source run
// resolves the AWS SDK's Node entries anyway, and what this guards is the bundled binary.
import { afterAll, describe, expect, test } from "bun:test"
import { createHash } from "crypto"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs"
import os from "os"
import path from "path"
import {
  ECS_CREDENTIALS_PATH,
  FAKE_BEDROCK_REPLY,
  fakeCredentials,
  startFakeAws,
  startFakeProxy,
  type FakeAwsIssuance,
  type FakeCall,
  type FakeCredentials,
} from "../fixture/aws-fake-endpoints"

const cli = process.env.OPENCODE_TEST_CLI ? path.resolve(process.env.OPENCODE_TEST_CLI) : undefined
// Unset means skip; set to a path that isn't there (a renamed build output) must fail, not skip.
if (cli && !existsSync(cli)) throw new Error(`OPENCODE_TEST_CLI is set but ${cli} does not exist`)

const MODEL_ID = "anthropic.claude-haiku-4-5-20251001-v1:0"
const REGION = "eu-west-1"
/** Where the provider sends a turn: the model id with the region's cross-region inference prefix. */
const turnPath = (prefix: string) => `/model/${encodeURIComponent(`${prefix}.${MODEL_ID}`)}/converse-stream`
/** The model id a Bedrock call addressed. */
const calledModel = (call: FakeCall) => decodeURIComponent(call.path.split("/")[2] ?? "")
const RUN_TIMEOUT_MS = 45_000

const STATIC = fakeCredentials("static")
const PROFILE = fakeCredentials("profile", false)
const issuance: FakeAwsIssuance = {
  sts: fakeCredentials("webidentity"),
  sso: fakeCredentials("sso"),
  imds: fakeCredentials("imds"),
  ecs: fakeCredentials("ecs"),
  webIdentityToken: ["fake", "oidc", "token"].join("-"),
  roleArn: "arn:aws:iam::123456789012:role/fake-irsa-role",
  ssoAccessToken: ["fake", "sso", "access", "token"].join("-"),
  ssoAccountId: "123456789012",
  ssoRoleName: "FakeSsoRole",
  extraKeys: [STATIC, PROFILE],
}

const root = mkdtempSync(path.join(os.tmpdir(), "bedrock-compiled-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const timings: string[] = []
afterAll(() => {
  if (timings.length) console.log(["bedrock compiled-binary runs:", ...timings].join("\n  "))
})

type Home = { dir: string; aws: string }

/** A scratch HOME (also the project directory) with an empty ~/.aws. */
function scratchHome(name: string): Home {
  const dir = path.join(root, name)
  const aws = path.join(dir, ".aws")
  mkdirSync(path.join(aws, "sso", "cache"), { recursive: true })
  return { dir, aws }
}

/** The isolated CLI environment, AWS endpoint overrides pointing at the fakes, and nothing from this process. */
function baseEnv(home: Home, fakeUrl: string): Record<string, string> {
  const config = {
    formatter: false,
    lsp: false,
    small_model: `amazon-bedrock/${MODEL_ID}`,
    provider: {
      "amazon-bedrock": {
        options: { endpoint: fakeUrl },
        models: {
          [MODEL_ID]: {
            id: MODEL_ID,
            name: "Fake Bedrock model",
            attachment: false,
            reasoning: false,
            temperature: false,
            tool_call: true,
            release_date: "2025-01-01",
            limit: { context: 100_000, output: 10_000 },
            cost: { input: 0, output: 0 },
            options: {},
          },
        },
      },
    },
  }
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home.dir,
    OPENCODE_TEST_HOME: home.dir,
    XDG_CONFIG_HOME: path.join(home.dir, ".config"),
    XDG_DATA_HOME: path.join(home.dir, ".local/share"),
    XDG_STATE_HOME: path.join(home.dir, ".local/state"),
    XDG_CACHE_HOME: path.join(home.dir, ".cache"),
    // No host state: an empty managed config dir in place of /etc/opencode, no OS keychain, no workspace sync.
    OPENCODE_TEST_MANAGED_CONFIG_DIR: path.join(home.dir, "managed"),
    ALTIMATE_CODE_DISABLE_OS_CREDENTIAL_STORE: "1",
    ALTIMATE_DISABLE_WORKSPACE: "1",
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_PURE: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_AUTOCOMPACT: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_AUTH_CONTENT: "{}",
    OPENCODE_DISABLE_EMBEDDED_WEB_UI: "1",
    OPENCODE_DISABLE_FFF: "1",
    ALTIMATE_TELEMETRY_DISABLED: "1",
    // No startup call leaves the machine: Altimate Base registration and sharing off (models, update and
    // telemetry are off above).
    ALTIMATE_BASE_AUTO_REGISTER: "0",
    OPENCODE_DISABLE_SHARE: "1",
    // The SDK's files and endpoints: scratch files, and the fakes. IMDS points at the fake in every run, so a
    // source that silently fails falls through to the instance role and its key fails the assertion.
    AWS_CONFIG_FILE: path.join(home.aws, "config"),
    AWS_SHARED_CREDENTIALS_FILE: path.join(home.aws, "credentials"),
    AWS_EC2_METADATA_SERVICE_ENDPOINT: fakeUrl,
    AWS_ENDPOINT_URL_STS: fakeUrl,
    AWS_ENDPOINT_URL_SSO: fakeUrl,
  }
}

type RunResult = { exitCode: number | null; timedOut: boolean; ms: number; stdout: string; stderr: string }

async function runTurn(home: Home, env: Record<string, string>): Promise<RunResult> {
  const start = Date.now()
  const proc = Bun.spawn([cli!, "run", "--model", `amazon-bedrock/${MODEL_ID}`, "Reply with ok."], {
    cwd: home.dir,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    proc.kill("SIGKILL")
  }, RUN_TIMEOUT_MS)
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  clearTimeout(timer)
  return { exitCode, timedOut, ms: Date.now() - start, stdout, stderr }
}

type Source = {
  name: string
  /** Writes the source's files into the scratch HOME and returns its environment. */
  setup: (home: Home, fakeUrl: string) => Record<string, string>
  expected: FakeCredentials
  /** The credential endpoints the source must call; every other one must stay untouched. */
  endpoints: FakeCall["kind"][]
  /** A gap on main: the case runs only under `bun test --todo`, where it fails until the gap is fixed. */
  knownGap?: string
  /** Also run behind the fake HTTP proxy. */
  proxied?: boolean
}

const CREDENTIAL_ENDPOINTS: FakeCall["kind"][] = ["sts", "sso", "imds", "ecs"]

const staticEnv = (creds: FakeCredentials) => ({
  AWS_ACCESS_KEY_ID: creds.accessKeyId,
  AWS_SECRET_ACCESS_KEY: creds.secretAccessKey,
  ...(creds.sessionToken ? { AWS_SESSION_TOKEN: creds.sessionToken } : {}),
})

function writeSsoProfile(home: Home): Record<string, string> {
  writeFileSync(
    path.join(home.aws, "config"),
    [
      "[profile fake-sso]",
      "sso_session = fake-session",
      `sso_account_id = ${issuance.ssoAccountId}`,
      `sso_role_name = ${issuance.ssoRoleName}`,
      `region = ${REGION}`,
      "[sso-session fake-session]",
      "sso_start_url = https://fake-sso.example.invalid/start",
      `sso_region = ${REGION}`,
      "sso_registration_scopes = sso:account:access",
      "",
    ].join("\n"),
  )
  // The SDK reads the cached token at ~/.aws/sso/cache/<sha1 of the session name>.json.
  const cacheKey = createHash("sha1").update("fake-session").digest("hex")
  writeFileSync(
    path.join(home.aws, "sso", "cache", `${cacheKey}.json`),
    JSON.stringify({
      accessToken: issuance.ssoAccessToken,
      expiresAt: "2099-01-01T00:00:00Z",
      region: REGION,
      startUrl: "https://fake-sso.example.invalid/start",
    }),
  )
  return { AWS_PROFILE: "fake-sso", AWS_REGION: REGION }
}

function writeWebIdentityToken(home: Home): Record<string, string> {
  const file = path.join(home.dir, "web-identity-token")
  writeFileSync(file, issuance.webIdentityToken)
  return {
    AWS_WEB_IDENTITY_TOKEN_FILE: file,
    AWS_ROLE_ARN: issuance.roleArn,
    AWS_ROLE_SESSION_NAME: "fake-session",
    AWS_REGION: REGION,
  }
}

const SOURCES: Source[] = [
  {
    name: "access keys in the environment, with a session token",
    setup: () => ({ ...staticEnv(STATIC), AWS_REGION: REGION }),
    expected: STATIC,
    endpoints: [],
    proxied: true,
  },
  {
    name: "AWS_PROFILE with ~/.aws/credentials and ~/.aws/config",
    setup: (home) => {
      writeFileSync(
        path.join(home.aws, "credentials"),
        `[fake-profile]\naws_access_key_id = ${PROFILE.accessKeyId}\naws_secret_access_key = ${PROFILE.secretAccessKey}\n`,
      )
      writeFileSync(path.join(home.aws, "config"), `[profile fake-profile]\nregion = ${REGION}\n`)
      return { AWS_PROFILE: "fake-profile", AWS_REGION: REGION }
    },
    expected: PROFILE,
    endpoints: [],
  },
  {
    name: "an SSO profile with a cached SSO token",
    setup: writeSsoProfile,
    expected: issuance.sso,
    endpoints: ["sso"],
    proxied: true,
  },
  {
    name: "web identity (AWS_WEB_IDENTITY_TOKEN_FILE + AWS_ROLE_ARN, as on EKS IRSA)",
    setup: writeWebIdentityToken,
    expected: issuance.sts,
    endpoints: ["sts"],
    proxied: true,
  },
  {
    name: "the ECS container credentials endpoint (AWS_CONTAINER_CREDENTIALS_FULL_URI)",
    setup: (_home, fakeUrl) => ({
      AWS_CONTAINER_CREDENTIALS_FULL_URI: fakeUrl + ECS_CREDENTIALS_PATH,
      AWS_REGION: REGION,
    }),
    expected: issuance.ecs,
    endpoints: ["ecs"],
  },
  {
    name: "an EC2 instance role from IMDSv2",
    setup: () => ({ AWS_REGION: REGION }),
    expected: issuance.imds,
    endpoints: ["imds"],
    // The amazon-bedrock loader in src/provider/provider.ts autoloads only on a profile, access key, bearer token,
    // web identity token file, container credentials or config apiKey. An instance role has none of these, so no
    // credentialProvider is set, the SDK falls back to AWS_ACCESS_KEY_ID and the turn fails before IMDS is asked.
    knownGap: "AltimateAI/altimate-code#1882: no EC2 instance-role signal in the amazon-bedrock autoload gate",
  },
]

function describeCalls(calls: FakeCall[]) {
  return calls.map((c) => `${c.kind} ${c.method} ${c.path}${c.viaProxy ? " (via proxy)" : ""}`).join("\n")
}

/**
 * Asserts every Bedrock request was signed with exactly `expected` for `region` and addressed a model with the
 * region's inference `prefix`, the user's turn went to the turn path, and only the source's endpoints were used.
 */
function expectSignedWith(
  calls: FakeCall[],
  expected: FakeCredentials,
  region: string,
  prefix: string,
  endpoints: FakeCall["kind"][],
) {
  const bedrock = calls.filter((c) => c.kind === "bedrock")
  expect(bedrock.length).toBeGreaterThan(0)
  expect(bedrock.filter((c) => !calledModel(c).startsWith(`${prefix}.`)).map((c) => c.path)).toEqual([])
  expect(bedrock.some((c) => c.path === turnPath(prefix))).toBe(true)
  for (const call of bedrock) {
    expect(call.sigv4).toEqual({
      accessKeyId: expected.accessKeyId,
      region,
      service: "bedrock",
      sessionToken: expected.sessionToken,
      signatureValid: true,
    })
  }
  for (const kind of CREDENTIAL_ENDPOINTS) {
    const used = calls.some((c) => c.kind === kind)
    expect({ endpoint: kind, used }).toEqual({ endpoint: kind, used: endpoints.includes(kind) })
  }
  expect(calls.filter((c) => c.kind === "unknown")).toEqual([])
}

/** The run exited 0 in time and printed the fake Bedrock's reply as its answer (stdout is not a TTY: plain text). */
function expectCleanTurn(run: RunResult, calls: FakeCall[]) {
  const context = `stderr:\n${run.stderr.slice(-4000)}\nstdout:\n${run.stdout.slice(-2000)}\ncalls:\n${describeCalls(calls)}`
  expect({
    timedOut: run.timedOut,
    exitCode: run.exitCode,
    answered: run.stdout.includes(FAKE_BEDROCK_REPLY),
    noAnswerLine: /No (final )?answer was produced/.test(run.stdout + run.stderr),
    context,
  }).toMatchObject({ timedOut: false, exitCode: 0, answered: true, noAnswerLine: false })
}

describe.skipIf(!cli)("the compiled binary signs Bedrock requests with each AWS credential source", () => {
  for (const source of SOURCES) {
    const define = source.knownGap ? test.todo : test
    define(
      source.knownGap ? `${source.name} (known gap, ${source.knownGap})` : source.name,
      async () => {
        const fake = startFakeAws(issuance)
        try {
          const home = scratchHome(source.name.replace(/[^a-z0-9]+/gi, "-").slice(0, 40))
          const env = { ...baseEnv(home, fake.url), ...source.setup(home, fake.url) }
          const run = await runTurn(home, env)
          timings.push(`${source.name}: ${run.ms} ms, exit ${run.exitCode}${run.timedOut ? " (timed out)" : ""}`)
          expectCleanTurn(run, fake.calls)
          expectSignedWith(fake.calls, source.expected, REGION, "eu", source.endpoints)
        } finally {
          fake.stop()
        }
      },
      RUN_TIMEOUT_MS + 15_000,
    )
  }

  test(
    "with no region set anywhere, it signs for us-east-1 and uses the us. inference profile",
    async () => {
      const fake = startFakeAws(issuance)
      try {
        const home = scratchHome("no-region")
        const env = { ...baseEnv(home, fake.url), ...staticEnv(STATIC) }
        const run = await runTurn(home, env)
        timings.push(`no region: ${run.ms} ms, exit ${run.exitCode}${run.timedOut ? " (timed out)" : ""}`)
        expectCleanTurn(run, fake.calls)
        expectSignedWith(fake.calls, STATIC, "us-east-1", "us", [])
      } finally {
        fake.stop()
      }
    },
    RUN_TIMEOUT_MS + 15_000,
  )
})

describe.skipIf(!cli)("the compiled binary behind an HTTP proxy", () => {
  // Each run sets the standard proxy variables and nothing else differs from the direct runs above. The fakes see
  // a mark on every request the proxy forwarded, so a call that went direct shows up by kind.
  for (const source of SOURCES.filter((s) => s.proxied)) {
    test(
      `${source.name}: Bedrock and credential calls go through HTTP_PROXY`,
      async () => {
        const fake = startFakeAws(issuance)
        const proxy = startFakeProxy()
        try {
          const home = scratchHome(`proxy-${source.name.replace(/[^a-z0-9]+/gi, "-").slice(0, 30)}`)
          const env = {
            ...baseEnv(home, fake.url),
            ...source.setup(home, fake.url),
            HTTP_PROXY: proxy.url,
            HTTPS_PROXY: proxy.url,
            http_proxy: proxy.url,
            https_proxy: proxy.url,
          }
          const run = await runTurn(home, env)
          timings.push(`proxy, ${source.name}: ${run.ms} ms, exit ${run.exitCode}${run.timedOut ? " (timed out)" : ""}`)
          expectCleanTurn(run, fake.calls)
          expectSignedWith(fake.calls, source.expected, REGION, "eu", source.endpoints)
          const direct = fake.calls.filter((c) => !c.viaProxy).map((c) => `${c.kind} ${c.method} ${c.path}`)
          expect(direct).toEqual([])
          // The mark alone could be spoofed: the proxy must have forwarded every request the fakes saw.
          expect(proxy.forwarded()).toBe(fake.calls.length)
        } finally {
          proxy.stop()
          fake.stop()
        }
      },
      RUN_TIMEOUT_MS + 15_000,
    )
  }
})
