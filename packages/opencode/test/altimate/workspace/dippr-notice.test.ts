import { describe, expect, mock, test } from "bun:test"
import type { TuiKV } from "@opencode-ai/plugin/tui"
import { DISMISS_MS, dismissDipprNotice, loadDipprNotice } from "../../../src/altimate/workspace/dippr-notice"

const frontendUrl = "https://acme.app.myaltimate.com"

function fixture(info: unknown = { frontendUrl, dipprMigration: "offered" }, role_title: unknown = "Owner") {
  const values = new Map<string, unknown>()
  const kv: TuiKV = {
    ready: true,
    // The store implements the same caller-selected value type as the host KV API.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    get: <T>(key: string, fallback?: T) => (values.has(key) ? values.get(key) : fallback) as T,
    set: (key, value) => {
      values.set(key, value)
    },
  }
  const deps = {
    credentials: async () => ({ url: "https://api.myaltimate.com", instance: "acme", apiKey: "test" }),
    tenant: mock(async (): Promise<unknown> => info),
    user: mock(async (): Promise<unknown> => ({ role_title })),
    now: () => 1_000_000_000,
  }
  return { kv, deps, load: () => loadDipprNotice(kv, deps) }
}

describe("Dippr migration notice", () => {
  test.each([
    {},
    { frontendUrl, dipprMigration: "off" },
    { frontendUrl, dipprMigration: "off", dipprMigrationStatus: "migrated" },
  ])("off or missing shows nothing: %j", async (info) => {
    const f = fixture(info)
    expect(await f.load()).toBeUndefined()
    expect(f.deps.user).not.toHaveBeenCalled()
  })

  test.each([undefined, "not_started", "running", "failed"])("offered Owner sees Migrate: %s", async (status) => {
    const f = fixture({ frontendUrl, dipprMigration: "offered", dipprMigrationStatus: status })
    expect(await f.load()).toMatchObject({
      message: "Your Altimate workspace can move to Dippr.",
      action: { label: "Migrate", url: "https://acme.app.myaltimate.com/settings/migrate-to-dippr" },
    })
    expect(f.deps.tenant).toHaveBeenCalledTimes(1)
  })

  test.each(["Admin", "Member", "owner", null, {}])("non-Owner gets guidance only: %j", async (role_title) => {
    const notice = await fixture({ frontendUrl, dipprMigration: "offered" }, role_title).load()
    expect(notice?.message).toContain("Ask your Owner to move this workspace to Dippr.")
    expect(notice?.action).toBeUndefined()
  })

  test("migrated shows the moved notice and workspace link to everyone", async () => {
    const f = fixture({ frontendUrl, dipprMigration: "offered", dipprMigrationStatus: "migrated" }, "Member")
    expect(await f.load()).toMatchObject({
      message: "This workspace has moved to Dippr",
      action: { label: "View Dippr workspaces", url: "https://acme.app.myaltimate.com/settings/migrate-to-dippr" },
    })
    expect(f.deps.user).not.toHaveBeenCalled()
  })

  test.each([
    ["https://enterprise.example.com///", "https://enterprise.example.com/settings/migrate-to-dippr"],
    ["http://enterprise.example.com/", "http://enterprise.example.com/settings/migrate-to-dippr"],
  ])(
    "uses the tenant frontend URL for enterprise tenants: %s",
    async (frontendUrl, expectedUrl) => {
      const f = fixture({ frontendUrl, dipprMigration: "offered" })
      f.deps.credentials = async () => ({ url: "https://api.enterprise.example.com", instance: "acme", apiKey: "test" })
      expect((await f.load())?.action?.url).toBe(expectedUrl)
    },
  )

  test.each([undefined, null, 123, {}, "", "invalid", "/relative", "ftp://example.com", "javascript:alert(1)"])(
    "missing or invalid frontend URL shows nothing: %j",
    async (frontendUrl) => {
      const f = fixture({ frontendUrl, dipprMigration: "offered" })
      expect(await f.load()).toBeUndefined()
      expect(f.deps.user).not.toHaveBeenCalled()
    },
  )

  test.each(["not_started", "migrated"])("Not now persists for seven days: %s", async (status) => {
    const f = fixture({ frontendUrl, dipprMigration: "offered", dipprMigrationStatus: status })
    const notice = (await f.load())!
    const dismissedAt = f.deps.now()
    dismissDipprNotice(f.kv, notice, dismissedAt)
    f.deps.now = () => dismissedAt + DISMISS_MS - 1
    expect(await f.load()).toBeUndefined()
    expect(f.deps.tenant).toHaveBeenCalledTimes(1)
    f.deps.now = () => dismissedAt + DISMISS_MS
    expect(await f.load()).toEqual(notice)
  })

  test("dismissals are scoped to the tenant", async () => {
    const f = fixture()
    dismissDipprNotice(f.kv, (await f.load())!, f.deps.now())
    f.deps.credentials = async () => ({ url: "https://api.myaltimate.com", instance: "another", apiKey: "test" })
    f.deps.tenant.mockImplementation(async () => ({
      frontendUrl: "https://another.app.myaltimate.com",
      dipprMigration: "offered",
    }))
    expect((await f.load())?.action?.url).toBe("https://another.app.myaltimate.com/settings/migrate-to-dippr")
  })

  test("failed tenant-info fetch shows nothing", async () => {
    const f = fixture()
    f.deps.tenant.mockImplementation(async () => {
      throw new Error("offline")
    })
    expect(await f.load()).toBeUndefined()
    expect(f.deps.user).not.toHaveBeenCalled()
  })

  test("failed user fetch shows nothing", async () => {
    const f = fixture()
    f.deps.user.mockImplementation(async () => {
      throw new Error("offline")
    })
    expect(await f.load()).toBeUndefined()
  })

  test.each([
    null,
    [],
    "offered",
    { frontendUrl, dipprMigration: null },
    { frontendUrl, dipprMigration: true },
    { frontendUrl, dipprMigration: "unknown" },
    { frontendUrl, dipprMigration: "offered", dipprMigrationStatus: null },
    { frontendUrl, dipprMigration: "offered", dipprMigrationStatus: "unknown" },
    { frontendUrl, dipprMigration: "offered", dipprMigrationStatus: {} },
  ])("malformed fields show nothing: %j", async (info) => {
    expect(await fixture(info).load()).toBeUndefined()
  })
})
