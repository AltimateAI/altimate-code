import { expect, test } from "bun:test"
import { resolveNetworkOptionsNoConfig } from "../../src/cli/network"

test("hosted mDNS cannot implicitly broaden the listener", () => {
  const previous = process.env.ALTIMATE_CODE_HOSTED
  const argv = process.argv
  process.argv = []
  const args = { hostname: "127.0.0.1", port: 0, mdns: false, "mdns-domain": "test.local", cors: [] }
  try {
    process.env.ALTIMATE_CODE_HOSTED = "0"
    expect(resolveNetworkOptionsNoConfig(args, { server: { mdns: true } }).hostname).toBe("0.0.0.0")
    process.env.ALTIMATE_CODE_HOSTED = "1"
    expect(resolveNetworkOptionsNoConfig(args, { server: { mdns: true } })).toMatchObject({ hostname: "127.0.0.1", mdns: false })
    expect(resolveNetworkOptionsNoConfig(args, { server: { mdns: true, hostname: "0.0.0.0" } }).hostname).toBe("0.0.0.0")
    process.argv = ["--mdns"]
    expect(resolveNetworkOptionsNoConfig({ ...args, mdns: true }).hostname).toBe("127.0.0.1")
  } finally {
    process.argv = argv
    if (previous === undefined) delete process.env.ALTIMATE_CODE_HOSTED
    else process.env.ALTIMATE_CODE_HOSTED = previous
  }
})
