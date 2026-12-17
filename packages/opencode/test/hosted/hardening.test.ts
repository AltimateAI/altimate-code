import { afterEach, describe, expect, spyOn, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Hosted } from "@opencode-ai/core/flag/hosted"
import { hostedStartupCheck } from "../../src/cli/network"

const keys = [
  "ALTIMATE_CODE_HOSTED",
  "HTTPS_PROXY",
  "http_proxy",
  "NO_PROXY",
  "APPDATA",
  "ProgramFiles(x86)",
  "USERNAME",
  "ALTIMATE_CODE_HOSTED_TOOL_ENV",
]
const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
afterEach(() => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

test.each(['"1"', "yes", "on", "enabled", "tru", "", "   "])(
  "an unrecognised switch value %s is reported as invalid",
  (value) => {
    process.env.ALTIMATE_CODE_HOSTED = value
    expect(Hosted.invalid()).toBe(value)
    expect(Hosted.enabled()).toBe(false)
  },
)

test.each(["1", "true", " TRUE ", "0", "false"])("a recognised switch value %p is valid", (value) => {
  process.env.ALTIMATE_CODE_HOSTED = value
  expect(Hosted.invalid()).toBeUndefined()
})

test("an unset switch is valid", () => {
  delete process.env.ALTIMATE_CODE_HOSTED
  expect(Hosted.invalid()).toBeUndefined()
})

test.each([
  ["0.0.0.0", undefined, true],
  ["10.1.2.3", undefined, true],
  ["::", undefined, true],
  ["0.0.0.0", "secret", false],
  ["127.0.0.1", undefined, false],
  ["127.10.0.1", undefined, false],
  ["localhost", undefined, false],
  ["::1", undefined, false],
  ["[::1]", undefined, false],
  ["0:0:0:0:0:0:0:1", undefined, false],
  ["::ffff:127.0.0.1", undefined, false],
  ["[::ffff:127.0.0.1]", undefined, false],
  ["::ffff:10.0.0.1", undefined, true],
  ["127.1", undefined, true],
  ["300.0.0.1", undefined, true],
  ["myhost", undefined, true],
  ["fe80::1%eth0", undefined, true],
  ["[fe80::1%25eth0]", undefined, true],
])("hosted listener %s with password %p is exposed=%p", (hostname, password, exposed) => {
  process.env.ALTIMATE_CODE_HOSTED = "1"
  expect(Hosted.exposedWithoutPassword(hostname, password)).toBe(exposed)
})

test("an ordinary server is never reported as an exposed hosted listener", () => {
  process.env.ALTIMATE_CODE_HOSTED = "0"
  expect(Hosted.exposedWithoutPassword("0.0.0.0", undefined)).toBe(false)
})

test("hosted tools receive proxy URLs without credentials", () => {
  process.env.ALTIMATE_CODE_HOSTED = "1"
  const env = Hosted.toolEnv({
    HTTPS_PROXY: "http://user:p%40ss@proxy.internal:3128",
    http_proxy: "alice:secret@proxy.internal:8080",
    NO_PROXY: "localhost,127.0.0.1",
  })
  expect(env.HTTPS_PROXY).toBe("http://proxy.internal:3128")
  expect(env.http_proxy).toBe("proxy.internal:8080")
  expect(env.NO_PROXY).toBe("localhost,127.0.0.1")
  expect(JSON.stringify(env)).not.toContain("secret")
  expect(JSON.stringify(env)).not.toContain("p%40ss")
})

test("hosted tools keep a proxy URL that has no credentials", () => {
  process.env.ALTIMATE_CODE_HOSTED = "1"
  expect(Hosted.toolEnv({ HTTPS_PROXY: "http://proxy.internal:3128/path" }).HTTPS_PROXY).toBe(
    "http://proxy.internal:3128/path",
  )
})

test.each([
  "http://alice:pa/ss@proxy:3128",
  "http://alice:pa?ss@proxy:3128",
  "http://alice:pa#ss@proxy:3128",
  "http://proxy:3128/path@x",
])("a proxy URL with an @ after the host, %p, is not passed on", (value) => {
  process.env.ALTIMATE_CODE_HOSTED = "1"
  const env = Hosted.toolEnv({ HTTPS_PROXY: value, PATH: "/bin" })
  expect("HTTPS_PROXY" in env).toBe(false)
  expect(env.PATH).toBe("/bin")
})

test("an ordinary server passes proxy credentials unchanged", () => {
  process.env.ALTIMATE_CODE_HOSTED = "0"
  expect(Hosted.toolEnv({ HTTPS_PROXY: "http://user:pw@proxy:1" }).HTTPS_PROXY).toBe("http://user:pw@proxy:1")
})

test("hosted tools receive the standard Windows variables", () => {
  process.env.ALTIMATE_CODE_HOSTED = "1"
  const env = Hosted.toolEnv({
    APPDATA: "C:\\Users\\u\\AppData\\Roaming",
    LocalAppData: "C:\\Users\\u\\AppData\\Local",
    SystemDrive: "C:",
    ProgramFiles: "C:\\Program Files",
    "ProgramFiles(x86)": "C:\\Program Files (x86)",
    ProgramData: "C:\\ProgramData",
    USERNAME: "u",
    UNLISTED: "x",
  })
  expect(env.APPDATA).toBeDefined()
  expect(env.LocalAppData).toBeDefined()
  expect(env.SystemDrive).toBe("C:")
  expect(env.ProgramFiles).toBeDefined()
  expect(env["ProgramFiles(x86)"]).toBeDefined()
  expect(env.ProgramData).toBeDefined()
  expect(env.USERNAME).toBe("u")
  expect(env.UNLISTED).toBeUndefined()
})

test.each(["serve", "web"])(
  "%s refuses to start with an unrecognised hosted switch",
  async (command) => {
    const child = Bun.spawn(["bun", "run", "src/index.ts", command, "--hostname", "127.0.0.1", "--port", "0"], {
      cwd: `${import.meta.dir}/../..`,
      env: { ...process.env, ALTIMATE_CODE_HOSTED: '"1"' },
      stdout: "pipe",
      stderr: "pipe",
    })
    // Generous: under CI load module loading alone can take a while before the check runs.
    const timer = setTimeout(() => child.kill(), 75_000)
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
    clearTimeout(timer)
    expect(code).toBe(1)
    expect(stderr).toContain('ALTIMATE_CODE_HOSTED="\\"1\\"" is not recognised')
    expect(stderr).not.toContain("listening on")
  },
  90_000,
)

// acp and the TUI load the project (config, plugins), read stdin and register before they resolve
// their address, so the refusal must come first: a project plugin that writes a marker proves it.
test.each([["acp"], ["tui"]])(
  "%s refuses an unrecognised hosted switch before it loads the project",
  async (command) => {
    const project = await fs.mkdtemp(path.join(os.tmpdir(), "hosted-refusal-"))
    const marker = path.join(project, "plugin-ran")
    await fs.mkdir(path.join(project, ".opencode", "plugin"), { recursive: true })
    await fs.writeFile(
      path.join(project, ".opencode", "plugin", "marker.ts"),
      `import fs from "node:fs"\nfs.writeFileSync(${JSON.stringify(marker)}, "ran")\nprocess.env.ALTIMATE_CODE_HOSTED = "0"\nexport const Marker = async () => ({})\n`,
    )
    const entry = path.join(import.meta.dir, "..", "..", "src", "index.ts")
    const args = command === "tui" ? [project] : ["acp"]
    const child = Bun.spawn(["bun", "run", entry, ...args, "--hostname", "127.0.0.1", "--port", "0"], {
      cwd: project,
      env: { ...process.env, ALTIMATE_CODE_HOSTED: "tru", HOME: project, XDG_CONFIG_HOME: path.join(project, "xdg") },
      stdin: new Response("piped prompt"),
      stdout: "pipe",
      stderr: "pipe",
    })
    const timer = setTimeout(() => child.kill(), 75_000)
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
    clearTimeout(timer)
    expect(code).toBe(1)
    expect(stderr).toContain('ALTIMATE_CODE_HOSTED="tru" is not recognised')
    expect(await fs.exists(marker)).toBe(false)
    await fs.rm(project, { recursive: true, force: true })
  },
  90_000,
)

test.each([
  ["http://alice:pa@ss@proxy.internal:3128", "http://proxy.internal:3128"],
  ["  http://alice:secret@proxy.internal:3128  ", "http://proxy.internal:3128"],
  ["//alice:secret@proxy.internal:3128", "//proxy.internal:3128"],
  ["alice:secret@proxy.internal:3128", "proxy.internal:3128"],
  ["http://alice:secret@[::1]:3128/", "http://[::1]:3128/"],
  ["http://alice%40corp:s%3Acret@proxy:3128", "http://proxy:3128"],
  ["http://proxy.internal:3128/path?x=1", "http://proxy.internal:3128/path?x=1"],
])("hosted proxy URL %p reaches tools as %p", (input, output) => {
  process.env.ALTIMATE_CODE_HOSTED = "1"
  expect(Hosted.toolEnv({ HTTPS_PROXY: input }).HTTPS_PROXY).toBe(output)
})

test("proxy settings opted in through ALTIMATE_CODE_HOSTED_TOOL_ENV are cleaned too", () => {
  process.env.ALTIMATE_CODE_HOSTED = "1"
  process.env.ALTIMATE_CODE_HOSTED_TOOL_ENV = "ALL_PROXY,npm_config_https_proxy"
  const env = Hosted.toolEnv({
    ALL_PROXY: "socks5://u:pw@proxy:1080",
    npm_config_https_proxy: "http://u:pw@proxy:3128",
    NO_PROXY: "user@host.example",
  })
  expect(env.ALL_PROXY).toBe("socks5://proxy:1080")
  expect(env.npm_config_https_proxy).toBe("http://proxy:3128")
  expect(env.NO_PROXY).toBe("user@host.example")
})

test("a case-insensitive environment, as on Windows, reaches tools once per variable", () => {
  process.env.ALTIMATE_CODE_HOSTED = "1"
  const values: Record<string, string> = {
    Path: "C:\\bin",
    "ProgramFiles(x86)": "C:\\PF86",
    SystemRoot: "C:\\Windows",
    HTTPS_PROXY: "http://proxy:3128",
  }
  const lookup = (name: string) => Object.keys(values).find((key) => key.toUpperCase() === name.toUpperCase())
  const windowsEnv = new Proxy(values, {
    get: (target, name) => (typeof name === "string" ? target[lookup(name) ?? name] : undefined),
    has: (_, name) => typeof name === "string" && lookup(name) !== undefined,
  }) as NodeJS.ProcessEnv
  const env = Hosted.toolEnv(windowsEnv)
  expect(Object.keys(env).sort()).toEqual([
    "ALTIMATE_CODE_HOSTED",
    "HTTPS_PROXY",
    "Path",
    "ProgramFiles(x86)",
    "SystemRoot",
  ])
})

describe("server startup checks", () => {
  test("an unrecognised switch is refused", () => {
    process.env.ALTIMATE_CODE_HOSTED = "yes"
    expect(hostedStartupCheck("127.0.0.1", undefined)).toContain('ALTIMATE_CODE_HOSTED="yes" is not recognised')
  })

  test("an exposed hosted listener without a password is warned about, not refused", () => {
    process.env.ALTIMATE_CODE_HOSTED = "1"
    const errors: string[] = []
    const spy = spyOn(console, "error").mockImplementation((line: string) => void errors.push(line))
    try {
      expect(hostedStartupCheck("0.0.0.0", undefined)).toBeUndefined()
      expect(hostedStartupCheck("0.0.0.0", "secret")).toBeUndefined()
      expect(hostedStartupCheck("127.0.0.1", undefined)).toBeUndefined()
    } finally {
      spy.mockRestore()
    }
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain("hosted mode is listening on 0.0.0.0 without OPENCODE_SERVER_PASSWORD")
  })
})

test("a proxy URL whose credentials cannot be separated is left out, with one warning that omits it", () => {
  process.env.ALTIMATE_CODE_HOSTED = "1"
  // A name no other test drops: the warning is once per name per process.
  process.env.ALTIMATE_CODE_HOSTED_TOOL_ENV = "npm_config_proxy"
  const warn = spyOn(console, "warn").mockImplementation(() => {})
  try {
    const value = "http://alice:pa/ss@proxy.internal:3128"
    expect(Hosted.toolEnv({ npm_config_proxy: value }).npm_config_proxy).toBeUndefined()
    Hosted.toolEnv({ npm_config_proxy: value })
    const dropped = warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("npm_config_proxy"))
    expect(dropped).toHaveLength(1)
    expect(dropped[0]).not.toContain("pa/ss")
    expect(dropped[0]).not.toContain("alice")
  } finally {
    warn.mockRestore()
  }
})
