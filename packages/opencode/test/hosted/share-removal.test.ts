import { expect, spyOn, test } from "bun:test"
import { ShareNext } from "../../src/share/share-next"
import { Database } from "../../src/storage/db"
import { Account } from "../../src/account"
import { Config } from "../../src/config/config"
import { SessionID } from "../../src/session/schema"

for (const status of [200, 503]) {
  test(`hosted share revocation handles remote status ${status} before local deletion`, async () => {
    const previous = process.env.ALTIMATE_CODE_HOSTED
    process.env.ALTIMATE_CODE_HOSTED = "1"
    const db = spyOn(Database, "use").mockReturnValueOnce({ id: "share-existing", secret: "revoke-secret", url: "https://share.example/link" } as never).mockReturnValue(undefined as never)
    const account = spyOn(Account, "active").mockResolvedValue(undefined)
    const config = spyOn(Config, "get").mockResolvedValue({ enterprise: { url: "https://share.example" } })
    const fetch = spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status }))
    try {
      const removal = ShareNext.remove(SessionID.make("ses_existing"))
      if (status === 200) await removal
      else await expect(removal).rejects.toThrow("Failed to remove share")
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(fetch.mock.calls[0][0]).toBe("https://share.example/api/share/share-existing")
      expect(fetch.mock.calls[0][1]).toMatchObject({ method: "DELETE", body: JSON.stringify({ secret: "revoke-secret" }) })
      expect(db).toHaveBeenCalledTimes(status === 200 ? 2 : 1)
    } finally {
      for (const spy of [db, account, config, fetch]) spy.mockRestore()
      if (previous === undefined) delete process.env.ALTIMATE_CODE_HOSTED
      else process.env.ALTIMATE_CODE_HOSTED = previous
    }
  })
}
