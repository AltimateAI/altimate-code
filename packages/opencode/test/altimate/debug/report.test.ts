// altimate_change start — debug report analysis
import { describe, expect, test } from "bun:test"
import { analyzeLog, detectProblems, parseLog, redact, renderReport, withLiveness, type Facts } from "../../../src/altimate/debug/report"

const L = (ts: string, level: string, run: string, rest: string) => `timestamp=${ts} level=${level} run=${run} ${rest}`

const SAMPLE = [
  L("2026-10-02T11:07:43.000Z", "INFO", "aaaa1111", 'message="creating instance" directory="C:\\\\Users\\\\jdoe\\\\proj"'),
  L("2026-10-02T11:07:45.000Z", "WARN", "aaaa1111", 'message="server unavailable" key=dbt type=local status=failed error="MCP error -32000: Connection closed"'),
  L("2026-10-02T11:07:59.000Z", "INFO", "bbbb2222", 'service=debug message="altimate-code started" version=0.12.5 pid=4242'),
  L("2026-10-02T11:08:00.000Z", "INFO", "bbbb2222", 'service=debug message="tool start" tool=warehouse_test call=call_1'),
  L("2026-10-02T11:08:00.100Z", "INFO", "bbbb2222", 'service=warehouse-sign-in message="browser sign-in" phase=waiting url=https://idp.example.com/sso'),
  L("2026-10-02T11:08:15.000Z", "INFO", "bbbb2222", 'service=debug message="still running" calls=warehouse_test#call_1:15s'),
  L("2026-10-02T11:11:45.000Z", "INFO", "cccc3333", 'message="creating instance" directory="C:\\\\Users\\\\jdoe\\\\proj"'),
  L("2026-10-02T11:11:46.000Z", "WARN", "cccc3333", 'message="server unavailable" key=dbt type=local status=failed error="MCP error -32000: Connection closed"'),
  L("2026-10-02T11:12:00.000Z", "INFO", "dddd4444", 'service=debug message="tool start" tool=sql_execute call=call_2'),
  L("2026-10-02T11:12:01.000Z", "INFO", "dddd4444", 'service=debug message="tool end" tool=sql_execute call=call_2 status=success duration_ms=900'),
  L("2026-10-02T11:12:02.000Z", "WARN", "dddd4444", 'service=warehouse-connect message="connect failed" name=sf category=sso_not_completed'),
  L("2026-10-02T11:12:03.000Z", "WARN", "dddd4444", 'service=telemetry message="event loop stall" thread=worker blocked_ms=42000'),
  L("2026-10-02T11:12:04.000Z", "WARN", "dddd4444", 'message="failed to add snapshot files" exitCode=128 stderr="x"'),
  "not a log line",
].join("\n")

function facts(over: Partial<Facts> = {}): Facts {
  return {
    generatedAt: "2026-10-05T00:00:00.000Z",
    version: "0.12.5",
    os: "Windows_NT 10.0",
    arch: "x64",
    runtime: "Bun 1.3.14",
    terminal: { TERM_PROGRAM: "vscode" },
    proxy: {},
    envFlags: [],
    debugMode: true,
    telemetry: { enabled: true },
    account: { configured: true, instance: "acme", apiHost: "api.myaltimate.com" },
    connections: [],
    mcpServers: [{ name: "dbt", type: "local", enabled: true }],
    network: [],
    logTail: [],
    // pid 4242's process is gone: the run really ended mid-tool.
    log: withLiveness(analyzeLog(parseLog(SAMPLE)), () => false),
    ...over,
  }
}

describe("redact", () => {
  const ctx = { home: "C:\\Users\\jdoe", username: "jdoe" }
  test("removes keys recognisable by shape alone, with no key name before them", () => {
    // Fake keys, assembled at run time so secret scanners do not flag this file.
    const keys = [
      ["sk-proj-", "Ab3dEf6hIj9kLm2nOp5q"].join(""),
      ["sk-ant-api03-", "Zx8cVb7nM6aS5dF4gH3j"].join(""),
      ["ghp_", "aB1cD2eF3gH4iJ5kL6mN7oP8qR9s"].join(""),
      ["github_pat_", "11ABCDEFG0aBcDeFgHiJkLmNoP"].join(""),
      ["AKIA", "IOSFODNN7EXAMPLE"].join(""),
      ["xoxb-", "1234567890-abcdefghij"].join(""),
      ["AIza", "SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q"].join(""),
      ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "SflKxwRJSMeKKF2QT4fwpMeJf36P"].join("."),
      ["Q7mZ2xR9", "kL4pV8nT1wY6bH3jD5sF0gAz"].join(""),
    ]
    for (const key of keys) {
      const out = redact(`model openai/${key} plugin git+https://github.com/org/p.git#${key} "${key}"`, ctx)
      expect(out).not.toContain(key)
    }
  })

  test("removes a long key after a prefix or before a suffix", () => {
    const key = ["Q7mZ2xR9", "kL4pV8nT1wY6bH3jD5sF0gAz"].join("")
    for (const text of [`api_${key}`, `x_${key}`, `${key}-prod`]) expect(redact(text, ctx)).not.toContain(key)
  })

  test("leaves model names, ids, hashes and timestamps alone", () => {
    const text = [
      "anthropic/claude-haiku-4-5",
      "openai/gpt-5-mini",
      "1c8b833a-54b8-4918-9f50-08d4982834c1",
      "ses_01JZ8Q2V3W4X5Y6Z7A8B9C0D1E",
      "96ac7661ee0f1d2c3b4a5968778695a4b3c2d1e0",
      "2026-11-30T10:20:30.123Z",
      "@altimateai/altimate-core",
    ].join(" ")
    expect(redact(text, ctx)).toBe(text)
  })

  test("removes secrets, keys, tokens, emails and URL queries", () => {
    // Fake secrets, assembled at run time so secret scanners do not flag this file.
    const pw = ["hun", "ter2"].join("")
    const token = ["abc", "123"].join("")
    const bearer = ["abcdefghij", "0123"].join("")
    const pem = ["-----BEGIN ", "PRIVATE KEY-----\nMIIE\n-----END ", "PRIVATE KEY-----"].join("")
    const out = redact(
      `${"pass" + "word"}=${pw} "${"tok" + "en"}": "${token}" Authorization: Bearer ${bearer} user a.b@corp.example.com ` +
        `https://idp.example.com/sso?SAMLRequest=xyz ${pem}`,
      ctx,
    )
    expect(out).not.toContain(pw)
    expect(out).not.toContain(token)
    expect(out).not.toContain(bearer)
    expect(out).not.toContain("a.b@corp.example.com")
    expect(out).not.toContain("SAMLRequest")
    expect(out).not.toContain("MIIE")
    expect(out).toContain("https://idp.example.com/sso?<query removed>")
  })

  test("secret keys are matched as suffixes, in any case, quoted or not, and in non-HTTP URLs", () => {
    // Fake values, assembled at run time so secret scanners do not flag this file.
    const v = (n: number) => ["val", "ue", String(n)].join("")
    const k = (...parts: string[]) => parts.join("")
    const input = [
      `${k("client_", "sec", "ret")}=${v(1)}`,
      `${k("access_", "tok", "en")}=${v(2)}`,
      `${k("refresh_", "tok", "en")}: ${v(3)}`,
      `${k("aws_sec", "ret_access_key")}=${v(4)}`,
      `${k("db_pass", "word")}=${v(5)}`,
      `${k("PGPASS", "WORD")}=${v(6)}`,
      `{"${k("access", "Token")}":"${v(7)}"}`,
      `{"${k("client", "Secret")}": "${v(8)}"}`,
      `${k("pass", "word")}="${v(9)} horse ${v(10)}"`,
      `snowflake://acct/db?${k("pass", "word")}=${v(11)}`,
      `jdbc:postgresql://h:5432/db?${k("pass", "word")}=${v(12)}`,
      `snowflake://u:${v(13)}@acct/db`,
    ].join("\n")
    const out = redact(input)
    for (let i = 1; i <= 13; i++) expect(out).not.toContain(v(i))
    // Any scheme's query goes, not only http's: it can carry settings that identify the account.
    expect(redact("snowflake://acct/db?warehouse=W&role=R")).toBe("snowflake://acct/db?<query removed>")
    // Ordinary fields that merely contain a secret word keep their values.
    expect(redact("input_tokens=100 tokens=5 password_available=true")).toBe("input_tokens=100 tokens=5 password_available=true")
  })

  test("a user name that is an ordinary word is replaced only where it is used as a name", () => {
    const c = { username: "code" }
    expect(redact("Altimate code debug report", c)).toBe("Altimate code debug report")
    expect(redact("/Users/code/proj -Users-code-x user=code", c)).toBe("/Users/<user>/proj -Users-<user>-x user=<user>")
  })

  test("the machine's host name is removed, with or without its domain", () => {
    const out = redact("on Janes-MacBook-Pro.local and pid.tty.Janes-MacBook-Pro", { hostname: "Janes-MacBook-Pro.local" })
    expect(out).not.toContain("Janes")
    expect(out).toContain("<host>")
  })

  test("replaces the home folder and the user name in every path spelling", () => {
    const out = redact('C:\\Users\\jdoe\\proj "C:\\\\Users\\\\jdoe\\\\x" /c/Users/jdoe/y D:\\work\\jdoe\\z /tmp/-Users-jdoe-proj/x', ctx)
    expect(out).not.toMatch(/jdoe/i)
    // a longer word that merely contains the name is left alone
    expect(redact("jdoes jdoe2 ajdoe", ctx)).toBe("jdoes jdoe2 ajdoe")
    expect(out).toContain("~\\proj")
  })
})

describe("analyzeLog", () => {
  const log = analyzeLog(parseLog(SAMPLE))

  test("counts starts per day, MCP failures, sign-ins, stalls and snapshot errors", () => {
    expect(log.lines).toBe(13)
    // Three processes: two older runs known only by their project loads, one with a start line.
    expect(log.starts).toBe(3)
    expect(log.startsByDay).toEqual([{ day: "2026-10-02", starts: 3 }])
    expect(log.mcpFailures).toEqual([{ server: "dbt", count: 2, lastError: "MCP error -32000: Connection closed" }])
    expect(log.signIns).toEqual({ waiting: 1, completed: 0, failed: 0 })
    expect(log.stalls).toEqual([{ at: "2026-10-02T11:12:03.000Z", thread: "worker", blockedMs: 42000 }])
    expect(log.snapshotFailures).toBe(1)
    expect(log.connectFailures).toEqual([{ category: "sso_not_completed", count: 1, lastAt: "2026-10-02T11:12:02.000Z" }])
  })

  test("a run whose last trace shows a tool still running is reported as ended mid-tool; a finished one is not", () => {
    expect(log.endedMidTool).toEqual([{ run: "bbbb2222", at: "2026-10-02T11:08:15.000Z", tools: "warehouse_test", pid: 4242 }])
    expect(log.debugTracing).toBe(true)
  })

  test("a process counts once however many projects it loads; the TUI worker is not a second process", () => {
    const l = analyzeLog(
      parseLog(
        [
          L("2026-10-03T09:00:00.000Z", "INFO", "m1", 'service=debug message="altimate-code started" thread=main pid=1'),
          L("2026-10-03T09:00:01.000Z", "INFO", "w1", 'service=debug message="altimate-code started" thread=worker pid=1'),
          L("2026-10-03T09:00:02.000Z", "INFO", "w1", 'message="creating instance" directory=/a'),
          L("2026-10-03T09:00:03.000Z", "INFO", "w1", 'message="creating instance" directory=/b'),
        ].join("\n"),
      ),
    )
    expect(l.starts).toBe(1)
  })

  test("project loads with no run id are reported on their own, not counted as app starts", () => {
    const l = analyzeLog(
      parseLog(
        [
          'timestamp=2026-10-04T09:00:00.000Z level=INFO message="creating instance" directory=/a',
          'timestamp=2026-10-04T09:00:01.000Z level=INFO message="creating instance" directory=/b',
        ].join("\n"),
      ),
    )
    expect(l.starts).toBe(0)
    expect(l.unattributedLoads).toBe(2)
    expect(renderReport(facts({ log: l }), [])).toContain("plus 2 project loads in older lines that cannot be tied to a process")
  })

  test("debug mode on with no tool calls is not reported as debug mode off", () => {
    const l = analyzeLog(parseLog(L("2026-10-03T09:00:00.000Z", "INFO", "m1", 'service=debug message="altimate-code started" thread=main debug=true pid=1')))
    const titles = detectProblems(facts({ log: l })).map((x) => x.title)
    expect(titles).toContain("Debug mode was on, but no tool calls were traced")
    expect(titles).not.toContain("Debug mode was not on")
  })

  test("repeats of one warning collapse into one row", () => {
    const mcp = log.problems.find((p) => p.template.startsWith("server unavailable"))
    expect(mcp?.count).toBe(2)
  })
})

describe("detectProblems", () => {
  test("the mid-tool exit and the unfinished sign-in come first, as problems", () => {
    const f = detectProblems(facts())
    expect(f[0].severity).toBe("problem")
    const titles = f.map((x) => x.title)
    expect(titles.some((t) => t.startsWith("Altimate Code ended while a tool was still running (1 time)"))).toBe(true)
    expect(titles).toContain("Browser sign-ins to the warehouse were not completed")
    expect(titles.some((t) => t.startsWith("The app was unresponsive for 30 s or more"))).toBe(true)
  })

  test("a run that left a tool unfinished is a problem only if its process has ended", () => {
    const raw = analyzeLog(parseLog(SAMPLE))
    const titles = (alive: (pid: number) => boolean) => detectProblems(facts({ log: withLiveness(raw, alive) })).map((x) => x.title)
    // Still running in another window: the tool may simply still be working.
    expect(titles(() => true).some((t) => t.includes("tool"))).toBe(false)
    expect(titles(() => false).some((t) => t.startsWith("Altimate Code ended while a tool was still running"))).toBe(true)
    // No pid in the log: reported, but as unconfirmed rather than as a crash.
    const noPid = detectProblems(facts({ log: analyzeLog(parseLog(SAMPLE.replace(" pid=4242", ""))) }))
    expect(noPid.some((x) => x.title.startsWith("Altimate Code ended"))).toBe(false)
    const w = noPid.find((x) => x.title.includes("unconfirmed"))
    expect(w?.severity).toBe("warning")
  })

  test("a BigQuery connection with no key file uses default credentials and is not a problem", () => {
    const f = detectProblems(facts({ connections: [{ name: "bq", type: "bigquery", auth: "unknown", fields: ["project"], passwordAvailable: false }] }))
    expect(f.some((x) => x.title.includes("'bq'"))).toBe(false)
  })

  test("telemetry that was not checked is not reported as off", () => {
    const f = detectProblems(facts({ telemetry: { enabled: false, checked: false, reason: "not started with --no-network" } }))
    expect(f.some((x) => x.title === "Telemetry is off")).toBe(false)
  })

  test("a password connection with no password available is a problem", () => {
    const f = detectProblems(facts({ connections: [{ name: "sf", type: "snowflake", auth: "password", fields: ["account", "user"], passwordAvailable: false }] }))
    expect(f.map((x) => x.title)).toContain("Connection 'sf' has no password or other sign-in details")
  })

  test("a connection with no sign-in method at all is a problem, unless it is a local file engine", () => {
    const f = detectProblems(
      facts({
        connections: [
          { name: "bare", type: "snowflake", auth: "unknown", fields: ["account", "user"], passwordAvailable: false },
          { name: "local", type: "duckdb", auth: "unknown", fields: ["path"], passwordAvailable: false },
        ],
      }),
    )
    const titles = f.map((x) => x.title)
    expect(titles).toContain("Connection 'bare' has no password or other sign-in details")
    expect(titles.some((t) => t.includes("'local'"))).toBe(false)
  })

  test("an unreachable host and telemetry being off are reported", () => {
    const f = detectProblems(
      facts({ network: [{ target: "Snowflake (sf)", host: "acme.snowflakecomputing.com", ok: false, detail: "no response within 8 s" }], telemetry: { enabled: false, reason: "ALTIMATE_TELEMETRY_DISABLED is set" } }),
    )
    const titles = f.map((x) => x.title)
    expect(titles).toContain("Cannot reach Snowflake (sf)")
    expect(titles).toContain("Telemetry is off")
  })

  test("without debug traces the report asks for a rerun with debug mode on", () => {
    const f = detectProblems(facts({ debugMode: false, log: analyzeLog(parseLog(SAMPLE.replace(/tool (start|end)/g, "x"))) }))
    expect(f.map((x) => x.title)).toContain("Debug mode was not on")
  })
})

describe("renderReport", () => {
  test("findings lead, and table cells cannot break the table", () => {
    const md = renderReport(facts({ connections: [{ name: "a|b", type: "snowflake", auth: "sso", fields: [] }] }), detectProblems(facts()))
    expect(md.indexOf("## Findings")).toBeLessThan(md.indexOf("## Environment"))
    expect(md).toContain("a\\|b")
  })
})

// The broader facts: configuration, credentials, workspace, runtime health, sessions.
const SMALL = (ts: string, extra: string) =>
  L(ts, "WARN", "eeee5555", `service=small-model message="small model call failed" purpose=title providerID=anthropic modelID=claude-haiku-4-5 ${extra}`)

describe("analyzeLog: small-model failures, launch ids, debug runs", () => {
  test("failures group by call, model and error, with first and last seen", () => {
    const log = analyzeLog(
      parseLog(
        [
          SMALL("2026-11-01T10:00:00.000Z", "errorType=AI_APICallError errorClass=auth status=401 attempt=1"),
          SMALL("2026-11-01T11:00:00.000Z", "errorType=AI_APICallError errorClass=auth status=401 attempt=2"),
          SMALL("2026-11-02T09:00:00.000Z", "errorType=ProviderModelNotFoundError attempt=1"),
        ].join("\n"),
      ),
    )
    expect(log.smallModelFailures).toEqual([
      { purpose: "title", model: "anthropic/claude-haiku-4-5", errorType: "AI_APICallError", errorClass: "auth", status: "401", count: 2, firstAt: "2026-11-01T10:00:00.000Z", lastAt: "2026-11-01T11:00:00.000Z" },
      { purpose: "title", model: "anthropic/claude-haiku-4-5", errorType: "ProviderModelNotFoundError", count: 1, firstAt: "2026-11-02T09:00:00.000Z", lastAt: "2026-11-02T09:00:00.000Z" },
    ])
  })

  test("the last launch id skips debug commands, and a debug run is not an app start", () => {
    const log = analyzeLog(
      parseLog(
        [
          L("2026-11-01T10:00:00.000Z", "INFO", "aaaa0001", 'service=debug message="altimate-code started" thread=main command=tui launch=11111111-1111-4111-8111-111111111111 pid=1'),
          L("2026-11-01T10:00:01.000Z", "INFO", "aaaa0002", 'service=debug message="altimate-code started" thread=worker pid=1'),
          L("2026-11-01T12:00:00.000Z", "INFO", "aaaa0003", 'service=debug message="altimate-code started" thread=main command=debug launch=22222222-2222-4222-8222-222222222222 pid=2'),
        ].join("\n"),
      ),
    )
    expect(log.lastLaunch).toEqual({ id: "11111111-1111-4111-8111-111111111111", at: "2026-11-01T10:00:00.000Z", command: "tui" })
    expect(log.starts).toBe(1)
  })

  test("quoted values are read back without the logger's escapes", () => {
    const [line] = parseLog(L("2026-11-01T10:00:00.000Z", "WARN", "aaaa0001", 'message="server unavailable" key=dbt error="Path \\"C:\\\\x\\" not found"'))
    expect(line.fields.error).toBe('Path "C:\\x" not found')
  })
})

/** Facts with every newer section filled, using the home folder, user name and secret-looking values that the
 * report must not carry. */
function fullFacts(over: Partial<Facts> = {}): Facts {
  const home = "/Users/jdoe"
  return facts({
    generatedAt: "2026-11-30T00:00:00.000Z",
    account: { configured: true, instance: "acme", apiHost: "api.myaltimate.com", freeTier: "registered" },
    machineId: "1c8b833a-54b8-4918-9f50-08d4982834c1",
    config: {
      files: [
        { path: `${home}/.config/altimate-code/altimate-code.json`, status: "parsed" },
        { path: `${home}/proj/opencode.jsonc`, status: "failed", error: "ConfigJsonError" },
      ],
      notInspected: ["Altimate account config"],
      model: { value: "anthropic/claude-sonnet-4", source: `${home}/.config/altimate-code/altimate-code.json` },
      smallModel: { value: "anthropic/claude-haiku-4-5", source: `${home}/proj/opencode.json` },
      lastPick: "anthropic/claude-sonnet-4",
      toggles: ["autoupdate=false"],
      permission: { default: "ask", "pattern rules": "2 deny" },
      telemetryDisabled: { value: false, source: `${home}/.config/altimate-code/altimate-code.json` },
      plugins: ["some-plugin"],
      skillDirs: [{ dir: `${home}/.claude/skills`, skills: 3 }],
      skillUrls: 1,
      rulesFiles: [`${home}/proj/AGENTS.md`],
      instructions: 2,
      providers: [{ id: "anthropic", apiKey: true }],
      projectRoot: { kind: "git", path: `${home}/proj` },
    },
    credentials: {
      providers: [
        { provider: "anthropic", sources: ["auth.json (api)", "config (apiKey)"] },
        { provider: "github-copilot", sources: ["auth.json (oauth)"], expiresAt: "2026-11-01T00:00:00.000Z" },
      ],
      authFileChangedAt: "2026-11-12T17:06:02.326Z",
    },
    workspace: { linked: true, method: "linked", linkedAt: "2026-11-01T00:00:00.000Z", sync: [{ kind: "skills", status: "error", items: 4, errorClass: "auth" }] },
    runtimeHealth: {
      node: "24.3.0",
      bun: "1.3.14",
      native: [
        { name: "@altimateai/altimate-core", version: "0.9.0", loads: "no", error: "ERR_DLOPEN_FAILED" },
        { name: "duckdb", loads: "not installed" },
      ],
      sizes: [{ item: "log file", bytes: 5_500_000 }],
      freeDiskBytes: 500 * 1024 ** 2,
      updateAvailable: "0.13.0",
    },
    sessions: {
      db: `${home}/.local/share/altimate-code/opencode.db`,
      days: 14,
      sessions: 10,
      placeholderTitles: 7,
      endedInError: 3,
      medianFirstResponseMs: 4200,
      providerErrors: [
        { errorType: "APIError", status: 401, count: 4, lastAt: "2026-11-29T00:00:00.000Z" },
        { errorType: "APIError", status: 429, count: 3, lastAt: "2026-11-28T00:00:00.000Z" },
      ],
    },
    log: analyzeLog(
      parseLog(
        [1, 2, 3].map((i) => SMALL(`2026-11-2${i}T00:00:00.000Z`, `errorType=AI_APICallError errorClass=auth status=401 attempt=${i} errorMessage="the user's prompt text"`)).join("\n"),
      ),
    ),
    ...over,
  })
}

describe("detectProblems: config, small-model, session and health findings", () => {
  const titles = () => detectProblems(fullFacts()).map((x) => `${x.severity}: ${x.title}`)

  test("a broken small_model names the model, its file, the failure count and the error class", () => {
    const f = detectProblems(fullFacts()).find((x) => x.title.startsWith("Session titles failed"))
    expect(f?.severity).toBe("problem")
    expect(f?.title).toBe("Session titles failed on anthropic/claude-haiku-4-5 (3×)")
    expect(f?.detail).toContain("AI_APICallError (HTTP 401) [auth] ×3")
    expect(f?.detail).toContain("`small_model` is set to anthropic/claude-haiku-4-5 in /Users/jdoe/proj/opencode.json")
    expect(f?.detail).toContain("7 of 10 sessions")
  })

  test("a config file the loader rejects, rejected sign-ins, rate limits, a broken native module, low disk, an expired sign-in and a failing sync", () => {
    const t = titles()
    expect(t).toContain("problem: Config file /Users/jdoe/proj/opencode.jsonc does not load (ConfigJsonError)")
    expect(t).toContain("problem: The model provider rejected the sign-in (HTTP 401, 4×)")
    expect(t).toContain("warning: Replies failed with APIError (HTTP 429) 3×")
    expect(t).toContain("problem: Native module @altimateai/altimate-core does not load (ERR_DLOPEN_FAILED)")
    expect(t).toContain("warning: Low disk space (500.0 MB free)")
    expect(t).toContain("warning: The stored sign-in for github-copilot has expired")
    expect(t).toContain("warning: Workspace skills sync is failing (auth)")
    expect(t).toContain("info: A newer release is available (0.13.0)")
  })

  test("placeholder titles with no failure in the log are a warning of their own", () => {
    const f = fullFacts({ log: analyzeLog([]) })
    expect(detectProblems(f).map((x) => x.title)).toContain("7 of 10 sessions in the last 14 days kept the placeholder title")
  })

  test("a title failure older than the session window does not hide the placeholder warning", () => {
    const old = analyzeLog(parseLog(SMALL("2026-10-01T00:00:00.000Z", "errorType=AI_APICallError status=401")))
    expect(detectProblems(fullFacts({ log: old })).map((x) => x.title)).toContain(
      "7 of 10 sessions in the last 14 days kept the placeholder title",
    )
  })

  test("small_model is named as the cause only when it is the model that failed", () => {
    const f = fullFacts()
    f.config!.smallModel = { value: "openai/gpt-5-mini", source: "/Users/jdoe/proj/opencode.json" }
    const detail = detectProblems(f).find((x) => x.title.startsWith("Session titles failed"))?.detail
    expect(detail).toContain("`small_model` is now set to openai/gpt-5-mini")
    expect(detail).toContain("not to this model")
  })

  test("a broken legacy TOML file is skipped, not a startup failure", () => {
    const f = fullFacts()
    f.config!.files = [{ path: "/Users/jdoe/.config/altimate-code/config", status: "failed", error: "SyntaxError", skippedOnError: true }]
    const x = detectProblems(f).find((y) => y.title.includes("/config"))
    expect(x).toMatchObject({ severity: "warning", title: "Config file /Users/jdoe/.config/altimate-code/config is skipped (SyntaxError)" })
  })
})

describe("renderReport: config, credential, workspace, health and session sections", () => {
  test("telemetry off leaves the machine id out; a collector that failed is named", () => {
    const f = fullFacts({ uncollected: [{ section: "Sessions", error: "SQLiteError" }] })
    f.config!.telemetryDisabled = { value: true, source: "/Users/jdoe/.config/altimate-code/opencode.json" }
    const md = renderReport(f, detectProblems(f))
    expect(md).toContain("| Telemetry machine id | not shown (telemetry is off) |")
    expect(md).not.toContain("1c8b833a-54b8-4918-9f50-08d4982834c1")
    expect(md).toContain("**WARNING: Some sections could not be collected: Sessions (SQLiteError).**")
    expect(md).not.toContain("No problems detected")
  })

  test("every new section renders, and after the bundle's redaction no home folder, user name or message text is left", () => {
    const f = fullFacts()
    const md = redact(renderReport(f, detectProblems(f)), { home: "/Users/jdoe", username: "jdoe" })
    for (const heading of [
      "## Configuration",
      "### Config files, in merge order (later wins)",
      "### Models",
      "### Skill folders",
      "### Rules files",
      "## Credentials",
      "### Provider credentials",
      "## Workspace",
      "### Workspace sync",
      "## Runtime health",
      "### Native modules",
      "### Disk use",
      "## Sessions (last 14 days)",
      "### Failed replies by error",
      "### Small-model call failures",
    ]) {
      expect(md).toContain(heading)
    }
    expect(md).toContain("| small_model | anthropic/claude-haiku-4-5 | ~/proj/opencode.json |")
    expect(md).toContain("| Telemetry machine id | 1c8b833a-54b8-4918-9f50-08d4982834c1 |")
    expect(md).not.toContain("/Users/jdoe")
    expect(md).not.toContain("jdoe")
    expect(md).not.toContain("the user's prompt text")
  })

  test("a model setting that is not a provider/model id is only measured", () => {
    const f = fullFacts()
    const pasted = ["Q7mZ2xR9", "kL4pV8nT1wY6bH3jD5sF0gAz", " extra"].join("")
    f.config!.model = { value: pasted, source: "/Users/jdoe/proj/opencode.json" }
    const md = renderReport(f, detectProblems(f))
    expect(md).toContain(`| model | <unusual value, ${pasted.length} characters> |`)
    expect(md).not.toContain(pasted)
  })
})
// altimate_change end
