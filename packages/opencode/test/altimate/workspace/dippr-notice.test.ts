import { describe, expect, mock, test } from "bun:test"
import type { TuiKV } from "@opencode-ai/plugin/tui"
import { DISMISS_MS, dismissDipprNotice, loadDipprNotice } from "../../../src/altimate/workspace/dippr-notice"

const frontendUrl = "https://acme.app.myaltimate.com"

const offered = { frontendUrl, dipprMigration: "offered", dipprMigrationStatus: "not_started" }

function fixture(info: unknown = offered, role_title: unknown = "Owner") {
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
    user: mock(async (): Promise<unknown> => ({ id: 7, role_title })),
    now: () => 1_000_000_000,
  }
  return { kv, deps, load: () => loadDipprNotice(kv, deps) }
}

describe("Dippr migration notice", () => {
  test.each([
    {},
    ...["not_started", "running", "failed"].flatMap((dipprMigrationStatus) =>
      [undefined, "off", true, "unknown"].map((dipprMigration) => ({
        frontendUrl,
        dipprMigration,
        dipprMigrationStatus,
      })),
    ),
  ])("an offer that is off or missing shows nothing before the move: %j", async (info) => {
    const f = fixture(info)
    expect(await f.load()).toBeUndefined()
    expect(f.deps.user).not.toHaveBeenCalled()
  })

  test.each([undefined, "off"])("the moved notice shows whatever the offer flag says: %j", async (dipprMigration) => {
    const f = fixture({ frontendUrl, dipprMigration, dipprMigrationStatus: "migrated" })
    expect(await f.load()).toMatchObject({ message: "This workspace has moved to Dippr", once: true, seen: false })
  })

  test.each([
    { frontendUrl, dipprMigration: "off" },
    { frontendUrl, dipprMigration: "off", dipprMigrationStatus: "unknown" },
    { dipprMigration: "off", dipprMigrationStatus: "migrated" },
    { frontendUrl: "http://acme.example.test", dipprMigration: "off", dipprMigrationStatus: "migrated" },
  ])("a moved tenant with the offer off still needs a status and a usable link: %j", async (info) => {
    const f = fixture(info)
    expect(await f.load()).toBeUndefined()
  })

  test.each(["not_started", "running", "failed"])("offered Owner sees Migrate: %s", async (status) => {
    const f = fixture({ frontendUrl, dipprMigration: "offered", dipprMigrationStatus: status })
    expect(await f.load()).toMatchObject({
      message: "Your Altimate workspace can move to Dippr.",
      action: { label: "Migrate", url: "https://acme.app.myaltimate.com/settings/migrate-to-dippr" },
    })
    expect(f.deps.tenant).toHaveBeenCalledTimes(1)
  })

  test.each(["Admin", "User", "Owner (Read Only)", "owner"])("non-Owner gets guidance only: %j", async (role_title) => {
    const notice = await fixture(offered, role_title).load()
    expect(notice?.message).toContain("Ask your Owner to move this workspace to Dippr.")
    expect(notice?.action).toBeUndefined()
  })

  test("migrated shows the moved notice and workspace link to everyone", async () => {
    const f = fixture({ frontendUrl, dipprMigration: "offered", dipprMigrationStatus: "migrated" }, "Member")
    expect(await f.load()).toMatchObject({
      message: "This workspace has moved to Dippr",
      action: { label: "View Dippr workspaces", url: "https://acme.app.myaltimate.com/settings/migrate-to-dippr" },
    })
    // Asked only for the user's id, which scopes the moved notice's seen marker.
    expect(f.deps.user).toHaveBeenCalledTimes(1)
  })

  test("the moved notice's seen marker is per user, keyed by a hash of the id", async () => {
    const f = fixture({ ...offered, dipprMigrationStatus: "migrated" })
    const first = (await f.load())!
    dismissDipprNotice(f.kv, first, f.deps.now())
    expect(await f.load()).toMatchObject({ seen: true })
    f.deps.user.mockImplementation(async () => ({ id: 8, role_title: "Owner" }))
    const second = (await f.load())!
    expect(second).toMatchObject({ seen: false })
    expect(second.key).not.toBe(first.key)
    for (const notice of [first, second]) {
      expect(notice.key).not.toContain("test") // the API key
      expect(notice.key).toMatch(/,"[0-9a-f]{16}"\]$/) // a hash, not the raw id
    }
  })

  test.each([null, {}, [], { id: null }, { id: "" }, { id: {} }, { id: Number.NaN }])(
    "a moved tenant without a readable user id shows nothing: %j",
    async (payload) => {
      const f = fixture({ ...offered, dipprMigrationStatus: "migrated" })
      f.deps.user.mockImplementation(async () => payload)
      expect(await f.load()).toBeUndefined()
    },
  )

  test("a failed users/me shows no moved notice", async () => {
    const f = fixture({ ...offered, dipprMigrationStatus: "migrated" })
    f.deps.user.mockImplementation(async () => {
      throw new Error("offline")
    })
    expect(await f.load()).toBeUndefined()
  })

  test.each([
    ["https://enterprise.example.com///", "https://enterprise.example.com/settings/migrate-to-dippr"],
    ["https://enterprise.example.com/app?x=1#frag", "https://enterprise.example.com/settings/migrate-to-dippr"],
    ["  https://enterprise.example.com  ", "https://enterprise.example.com/settings/migrate-to-dippr"],
    ["http://localhost:3000/", "http://localhost:3000/settings/migrate-to-dippr"],
    ["http://127.0.0.1:3000", "http://127.0.0.1:3000/settings/migrate-to-dippr"],
  ])("builds the migrate link from the parsed tenant frontend URL: %j", async (frontendUrl, expectedUrl) => {
    const f = fixture({ ...offered, frontendUrl })
    f.deps.credentials = async () => ({ url: "https://api.enterprise.example.com", instance: "acme", apiKey: "test" })
    expect((await f.load())?.action?.url).toBe(expectedUrl)
  })

  test.each([
    undefined,
    null,
    123,
    {},
    "",
    "invalid",
    "/relative",
    "ftp://example.com",
    "javascript:alert(1)",
    "file:///etc/passwd",
    "http://enterprise.example.com",
    "https://user:pw@enterprise.example.com",
    "https://user@enterprise.example.com",
  ])("missing, insecure or invalid frontend URL shows nothing: %j", async (frontendUrl) => {
    const f = fixture({ ...offered, frontendUrl })
    expect(await f.load()).toBeUndefined()
    expect(f.deps.user).not.toHaveBeenCalled()
  })

  test.each(["not_started", "running", "failed"])("Not now persists for seven days: %s", async (status) => {
    const f = fixture({ ...offered, dipprMigrationStatus: status })
    const notice = (await f.load())!
    const dismissedAt = f.deps.now()
    dismissDipprNotice(f.kv, notice, dismissedAt)
    f.deps.now = () => dismissedAt + DISMISS_MS - 1
    expect(await f.load()).toBeUndefined()
    f.deps.now = () => dismissedAt + DISMISS_MS
    expect(await f.load()).toEqual(notice)
  })

  test("each state has its own dismissal", async () => {
    const f = fixture()
    dismissDipprNotice(f.kv, (await f.load())!, f.deps.now())
    expect(await f.load()).toBeUndefined()
    for (const status of ["running", "failed"]) {
      f.deps.tenant.mockImplementation(async () => ({ ...offered, dipprMigrationStatus: status }))
      expect((await f.load())?.action?.label).toBe("Migrate")
    }
    f.deps.tenant.mockImplementation(async () => ({ ...offered, dipprMigrationStatus: "migrated" }))
    expect(await f.load()).toMatchObject({ once: true, seen: false })
  })

  test("the moved notice is seen once marked, with no seven-day return", async () => {
    const f = fixture({ ...offered, dipprMigrationStatus: "migrated" })
    const notice = (await f.load())!
    expect(notice).toMatchObject({ once: true, seen: false })
    dismissDipprNotice(f.kv, notice, f.deps.now())
    f.deps.now = () => 1_000_000_000 + 10 * DISMISS_MS
    expect(await f.load()).toMatchObject({ once: true, seen: true, action: notice.action })
  })

  test.each([null, 42, {}])("a users/me answer without a readable role shows nothing: %j", async (role_title) => {
    const f = fixture(offered, role_title)
    expect(await f.load()).toBeUndefined()
    expect(f.deps.user).toHaveBeenCalledTimes(1)
  })

  test.each([null, [], {}])("a malformed users/me answer shows nothing: %j", async (payload) => {
    const f = fixture()
    f.deps.user.mockImplementation(async () => payload)
    expect(await f.load()).toBeUndefined()
  })

  test("signed out, nothing is asked and nothing shows", async () => {
    const f = fixture()
    const deps = { ...f.deps, credentials: async () => null }
    expect(await loadDipprNotice(f.kv, deps)).toBeUndefined()
    expect(f.deps.tenant).not.toHaveBeenCalled()
    expect(f.deps.user).not.toHaveBeenCalled()
  })

  test("dismissals are scoped to the API URL", async () => {
    const f = fixture()
    dismissDipprNotice(f.kv, (await f.load())!, f.deps.now())
    expect(await f.load()).toBeUndefined()
    f.deps.credentials = async () => ({ url: "https://api.enterprise.example.com", instance: "acme", apiKey: "test" })
    expect((await f.load())?.action?.label).toBe("Migrate")
  })

  test("dismissals are scoped to the tenant", async () => {
    const f = fixture()
    dismissDipprNotice(f.kv, (await f.load())!, f.deps.now())
    f.deps.credentials = async () => ({ url: "https://api.myaltimate.com", instance: "another", apiKey: "test" })
    f.deps.tenant.mockImplementation(async () => ({ ...offered, frontendUrl: "https://another.app.myaltimate.com" }))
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
    { frontendUrl, dipprMigration: "offered" },
    { frontendUrl, dipprMigration: "offered", dipprMigrationStatus: undefined },
    { frontendUrl, dipprMigration: "offered", dipprMigrationStatus: null },
    { frontendUrl, dipprMigration: "offered", dipprMigrationStatus: "unknown" },
    { frontendUrl, dipprMigration: "offered", dipprMigrationStatus: {} },
  ])("malformed fields show nothing: %j", async (info) => {
    expect(await fixture(info).load()).toBeUndefined()
  })
})
