import { describe, expect, test, beforeEach, afterEach } from "bun:test"
import path from "path"
import os from "os"
import fsp from "fs/promises"

import { AltimateApi } from "../../src/altimate/api/client"

const tmpRoot = path.join(os.tmpdir(), "sign-out-test-" + process.pid + "-" + Math.random().toString(36).slice(2))
const originalTestHome = process.env.OPENCODE_TEST_HOME

const datamateEntry = (key: string) => ({
  type: "remote",
  url: "https://mcp.test",
  oauth: false,
  headers: { Authorization: `Bearer ${key}`, "x-datamate-id": "1", "x-tenant": "tenant" },
})

async function writeJson(file: string, value: unknown) {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  await fsp.writeFile(file, JSON.stringify(value))
}

const readJson = async (file: string) => JSON.parse(await fsp.readFile(file, "utf8"))

describe("AltimateApi.signOut", () => {
  const home = path.join(tmpRoot, "home")
  const outside = path.join(tmpRoot, "outside")
  const repo = path.join(outside, "repo")
  const subdir = path.join(repo, "models", "staging")
  const rootConfig = path.join(repo, ".altimate-code", "altimate-code.json")
  const outsideConfig = path.join(outside, "altimate-code.json")

  beforeEach(async () => {
    process.env.OPENCODE_TEST_HOME = home
    await fsp.mkdir(path.join(repo, ".git"), { recursive: true })
    await fsp.mkdir(subdir, { recursive: true })
  })

  afterEach(async () => {
    if (originalTestHome === undefined) delete process.env.OPENCODE_TEST_HOME
    else process.env.OPENCODE_TEST_HOME = originalTestHome
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {})
  })

  test("from a subdirectory, removes entries in configs up to the git root and no further", async () => {
    await writeJson(AltimateApi.credentialsPath(), {
      altimateUrl: "https://api.test",
      altimateInstanceName: "tenant",
      altimateApiKey: "gateway-test-key",
    })
    await writeJson(rootConfig, { mcp: { "datamate-sales": datamateEntry("gateway-test-key") } })
    await writeJson(outsideConfig, { mcp: { "datamate-other": datamateEntry("gateway-test-key") } })

    const removed = await AltimateApi.signOut(subdir)

    expect(removed).toEqual([{ name: "datamate-sales", path: rootConfig }])
    expect(await readJson(rootConfig)).toEqual({ mcp: {} })
    // Above the git root, outside what a session in the repo loads.
    expect(await readJson(outsideConfig)).toEqual({ mcp: { "datamate-other": datamateEntry("gateway-test-key") } })
    expect(await AltimateApi.isConfigured()).toBe(false)
  })

  test("outside git, removes entries in every ancestor config and in ~/.altimate-code", async () => {
    const plain = path.join(tmpRoot, "plain")
    const plainConfig = path.join(plain, ".altimate-code", "altimate-code.json")
    const homeConfig = path.join(home, ".altimate-code", "altimate-code.json")
    await writeJson(AltimateApi.credentialsPath(), {
      altimateUrl: "https://api.test",
      altimateInstanceName: "tenant",
      altimateApiKey: "gateway-test-key",
    })
    await writeJson(plainConfig, { mcp: { "datamate-sales": datamateEntry("gateway-test-key") } })
    await writeJson(homeConfig, { mcp: { "datamate-ops": datamateEntry("gateway-test-key") } })

    const removed = await AltimateApi.signOut(path.join(plain, "a", "b"))

    expect(removed).toContainEqual({ name: "datamate-sales", path: plainConfig })
    expect(removed).toContainEqual({ name: "datamate-ops", path: homeConfig })
    expect(await readJson(plainConfig)).toEqual({ mcp: {} })
    expect(await readJson(homeConfig)).toEqual({ mcp: {} })
  })

  test("keeps the credential file and MCP entries when the saved key can't be read", async () => {
    delete process.env.SIGN_OUT_TEST_MISSING_KEY
    await writeJson(AltimateApi.credentialsPath(), {
      altimateUrl: "https://api.test",
      altimateInstanceName: "tenant",
      altimateApiKey: "${env:SIGN_OUT_TEST_MISSING_KEY}",
    })
    await writeJson(rootConfig, { mcp: { "datamate-sales": datamateEntry("gateway-test-key") } })

    await expect(AltimateApi.signOut(subdir)).rejects.toThrow("could not read the saved key")

    expect(await AltimateApi.isConfigured()).toBe(true)
    expect(await readJson(rootConfig)).toEqual({ mcp: { "datamate-sales": datamateEntry("gateway-test-key") } })
  })

  test("in assessment mode it still removes the credentials and the MCP entries carrying the key, and sends nothing", async () => {
    const saved = process.env.ALTIMATE_ASSESSMENT_MODE
    const originalFetch = globalThis.fetch
    let requests = 0
    globalThis.fetch = (async () => {
      requests++
      throw new Error("no request expected")
    }) as unknown as typeof fetch
    process.env.ALTIMATE_ASSESSMENT_MODE = "1"
    try {
      await writeJson(AltimateApi.credentialsPath(), {
        altimateUrl: "https://api.test",
        altimateInstanceName: "tenant",
        altimateApiKey: "gateway-test-key",
      })
      await writeJson(rootConfig, { mcp: { "datamate-sales": datamateEntry("gateway-test-key") } })

      const removed = await AltimateApi.signOut(subdir)

      expect(removed).toEqual([{ name: "datamate-sales", path: rootConfig }])
      expect(await readJson(rootConfig)).toEqual({ mcp: {} })
      expect(await fsp.stat(AltimateApi.credentialsPath()).then(() => true, () => false)).toBe(false)
      expect(await AltimateApi.isConfigured()).toBe(false)
      expect(requests).toBe(0)
    } finally {
      globalThis.fetch = originalFetch
      if (saved === undefined) delete process.env.ALTIMATE_ASSESSMENT_MODE
      else process.env.ALTIMATE_ASSESSMENT_MODE = saved
    }
  })

  test.each([
    ["a blank key", { altimateUrl: "https://api.test", altimateInstanceName: "tenant", altimateApiKey: "" }],
    ["a whitespace key", { altimateUrl: "https://api.test", altimateInstanceName: "tenant", altimateApiKey: "  " }],
    ["no fields at all", {}],
  ])("clears a credential file with %s, leaving MCP entries alone", async (_, content) => {
    // Such a file holds no key to protect, and no MCP entry can carry it. Refusing to clear it
    // left people who were never signed in unable to sign out.
    await writeJson(AltimateApi.credentialsPath(), content)
    await writeJson(rootConfig, { mcp: { "datamate-sales": datamateEntry("gateway-test-key") } })

    expect(await AltimateApi.signOut(subdir)).toEqual([])

    expect(await AltimateApi.isConfigured()).toBe(false)
    expect(await readJson(rootConfig)).toEqual({ mcp: { "datamate-sales": datamateEntry("gateway-test-key") } })
  })

  test("clears a keyless file even when another field names an unset env var", async () => {
    delete process.env.SIGN_OUT_TEST_UNSET_URL
    await writeJson(AltimateApi.credentialsPath(), {
      altimateUrl: "${env:SIGN_OUT_TEST_UNSET_URL}",
      altimateInstanceName: "tenant",
      altimateApiKey: "",
    })

    expect(await AltimateApi.signOut(subdir)).toEqual([])
    expect(await AltimateApi.isConfigured()).toBe(false)
  })

  test("removes entries carrying a readable key even when another field is blank", async () => {
    await writeJson(AltimateApi.credentialsPath(), {
      altimateUrl: "https://api.test",
      altimateInstanceName: "",
      altimateApiKey: "gateway-test-key",
    })
    await writeJson(rootConfig, { mcp: { "datamate-sales": datamateEntry("gateway-test-key") } })

    expect(await AltimateApi.signOut(subdir)).toEqual([{ name: "datamate-sales", path: rootConfig }])

    expect(await AltimateApi.isConfigured()).toBe(false)
    expect(await readJson(rootConfig)).toEqual({ mcp: {} })
  })

  test("is a no-op when there is no credential file", async () => {
    await writeJson(rootConfig, { mcp: { "datamate-sales": datamateEntry("gateway-test-key") } })

    expect(await AltimateApi.signOut(subdir)).toEqual([])
    expect(await readJson(rootConfig)).toEqual({ mcp: { "datamate-sales": datamateEntry("gateway-test-key") } })
  })
})
