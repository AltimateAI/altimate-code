// altimate_change - new file
//
// The release build bundles with the "browser" export condition, where the AWS SDK's node-only exports are stubs
// (`parseKnownFiles` is `Symbol.for("node-only")`), and every Bedrock request in a compiled binary failed with
// "parseKnownFiles is not a function". These tests bundle the credential chain the way the build does and run it
// offline against a fake profile in scratch files: no network, and the real ~/.aws is never read.
import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs"
import os from "os"
import path from "path"
import { nodeOnlyStubCount } from "../../script/aws-node-resolve"

const dir = mkdtempSync(path.join(os.tmpdir(), "aws-node-resolve-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const builder = path.join(import.meta.dir, "..", "fixture", "aws-credential-chain-build.ts")

/** Bundles the fixture in its own process, with or without awsNodeResolvePlugin; returns the bundle's path. */
function bundle(mode: "plugin" | "plain"): string {
  const run = Bun.spawnSync([process.execPath, builder, path.join(dir, mode), mode])
  expect(run.stderr.toString()).toBe("")
  expect(run.exitCode).toBe(0)
  return run.stdout.toString().trim()
}

/** Runs a bundled credential chain with a fake profile; only the scratch AWS files are visible to it. */
function resolveFakeProfile(file: string) {
  const credentials = path.join(dir, "credentials")
  const config = path.join(dir, "config")
  writeFileSync(credentials, "[fake]\naws_access_key_id = fake-access-key-id\naws_secret_access_key = fake-secret\n")
  writeFileSync(config, "[profile fake]\nregion = us-east-1\n")
  const run = Bun.spawnSync([process.execPath, file], {
    env: {
      PATH: process.env.PATH ?? "",
      HOME: dir,
      AWS_PROFILE: "fake",
      AWS_CONFIG_FILE: config,
      AWS_SHARED_CREDENTIALS_FILE: credentials,
      AWS_EC2_METADATA_DISABLED: "true",
    },
  })
  return { exitCode: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() }
}

describe("the AWS credential chain under the release build's browser condition", () => {
  test("with awsNodeResolvePlugin, the bundle has no node-only stub and reads the profile", () => {
    const file = bundle("plugin")
    expect(nodeOnlyStubCount(readFileSync(file))).toBe(0)
    const run = resolveFakeProfile(file)
    expect(run.stderr).not.toContain("parseKnownFiles")
    expect(run.exitCode).toBe(0)
    expect(JSON.parse(run.stdout.trim())).toEqual({ accessKeyId: "fake-access-key-id" })
  }, 60_000)

  test("without it, the same bundle gets the browser stubs and the chain fails as it did in the binary", () => {
    const file = bundle("plain")
    expect(nodeOnlyStubCount(readFileSync(file))).toBeGreaterThan(0)
    const run = resolveFakeProfile(file)
    expect(run.exitCode).not.toBe(0)
    expect(run.stderr).toContain("parseKnownFiles is not a function")
  }, 60_000)

  test("the release build registers the plugin and refuses a binary with a node-only stub", () => {
    const build = readFileSync(path.join(import.meta.dir, "..", "..", "script", "build.ts"), "utf8")
    expect(build).toMatch(/plugins: \[[^\]]*\bawsNodeResolvePlugin\b[^\]]*\]/)
    expect(build).toContain("nodeOnlyStubCount(fs.readFileSync(builtBinary))")
  })

  test("nodeOnlyStubCount counts every stub", () => {
    const stub = 'Symbol.for("node-only")'
    expect(nodeOnlyStubCount(Buffer.from(`a ${stub} b ${stub}${stub}`))).toBe(3)
    expect(nodeOnlyStubCount(Buffer.from("leader-node-only function"))).toBe(0)
  })
})
