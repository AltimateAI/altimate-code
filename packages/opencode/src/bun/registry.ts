// altimate_change start — filter inherited credentials before Bun dispatch
import { Hosted } from "@opencode-ai/core/flag/hosted"
// altimate_change end
import semver from "semver"
import { Log } from "../util/log"
import { Process } from "../util/process"

export namespace PackageRegistry {
  const log = Log.create({ service: "bun" })

  function which() {
    return process.execPath
  }

  export async function info(pkg: string, field: string, cwd?: string): Promise<string | null> {
    const { code, stdout, stderr } = await Process.run([which(), "info", pkg, field], {
      cwd,
      env: {
        // altimate_change start — trusted Bun marker is added after filtering
        ...Hosted.toolEnv(),
        // altimate_change end
        BUN_BE_BUN: "1",
      },
      nothrow: true,
    })

    if (code !== 0) {
      log.warn("bun info failed", { pkg, field, code, stderr: stderr.toString() })
      return null
    }

    const value = stdout.toString().trim()
    if (!value) return null
    return value
  }

  export async function isOutdated(pkg: string, cachedVersion: string, cwd?: string): Promise<boolean> {
    const latestVersion = await info(pkg, "version", cwd)
    if (!latestVersion) {
      log.warn("Failed to resolve latest version, using cached", { pkg, cachedVersion })
      return false
    }

    const isRange = /[\s^~*xX<>|=]/.test(cachedVersion)
    if (isRange) return !semver.satisfies(latestVersion, cachedVersion)

    // Guard against non-semver cachedVersion (e.g., dev versions like
    // "0.0.0-branch/with/slashes-..." that contain invalid prerelease chars).
    if (!semver.valid(cachedVersion) || !semver.valid(latestVersion)) return false
    return semver.lt(cachedVersion, latestVersion)
  }
}
