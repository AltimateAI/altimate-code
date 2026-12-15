import z from "zod"
import path from "node:path"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Tool } from "../../tool/tool"
import {
  DRIVER_PACKAGES,
  shellQuote,
  loadOptionalDriver,
  driverInstallDir,
  driverLabel,
  installLockPath,
  installOptionalDriver,
  isDriverInstalled,
  npmInstallArgs,
  runtimeCanInstall,
  runtimeInstallArgs,
  type DriverName,
} from "@altimateai/drivers/resolve"

// Listed literally rather than derived from DRIVER_PACKAGES so zod infers a
// concrete literal union. driver-catalogue.test.ts pins this list, and the alias
// map below, against DRIVER_PACKAGES and the registry's DRIVER_MAP.
const DRIVER_NAMES = [
  "postgres",
  "redshift",
  "snowflake",
  "bigquery",
  "databricks",
  "mysql",
  "sqlserver",
  "oracle",
  "duckdb",
  "mongodb",
  "clickhouse",
  "trino",
] as const

/**
 * Declared rather than inferred: Tool.define infers its metadata type from the
 * execute return, and cannot unify branches whose object literals carry
 * different keys.
 */
interface InstallDriverMetadata {
  [key: string]: any
  /** Read by Tool as the soft-failure signal (tool/tool.ts). */
  success: boolean
  driver: DriverName
  installed: boolean
  alreadyPresent: boolean
  dir: string
  error?: string
}

interface InstallDriverResult {
  title: string
  metadata: InstallDriverMetadata
  output: string
}

export const WarehouseInstallDriverTool = Tool.define("warehouse_install_driver", {
  description:
    "Install the database driver a warehouse type needs. Drivers are optional dependencies installed on demand; " +
    "use this when a connection reports that its driver is not installed. The driver is installed into Altimate " +
    "Code's own directory, so it survives CLI upgrades, and takes effect immediately — no session restart.",
  parameters: z.object({
    driver: z.enum(DRIVER_NAMES).describe("Warehouse type whose driver should be installed"),
  }),
  async execute(args, ctx): Promise<InstallDriverResult> {
    // The zod enum above guarantees one of the 12 driver names; the assertion
    // re-narrows it, since z.enum over a readonly tuple widens to string.
    const driver = args.driver as DriverName
    const label = driverLabel(driver)
    const dir = driverInstallDir()

    // Resolution is not usability. A package that resolves but throws on import —
    // a native addon built for another platform, or a half-written copy — used to
    // report "already installed", so the one command that could repair it refused
    // to run. Probe an actual load and only decline when it succeeds.
    const state = async () => {
      if (!isDriverInstalled(driver)) return "absent"
      return (await driverLoads(driver)) ? "usable" : "broken"
    }
    const before = await state()
    if (before === "usable") {
      return {
        title: `${label} driver: already installed`,
        metadata: { success: true, driver, installed: true, alreadyPresent: true, dir },
        output: `The ${label} driver is already installed and loads correctly. No action taken.`,
      }
    }

    const packages = DRIVER_PACKAGES[driver].join(" ")
    const externalPattern = FSUtil.normalizePathPattern(path.join(dir, "*"))
    // The cross-process install lock is a sibling of the managed directory, not
    // a child of it — it lives outside so npm never treats it as stray package
    // content. That puts it outside the pattern above, so it has to be approved
    // explicitly: this tool creates, writes and removes that directory, and
    // asking for `<dir>/*` alone would mutate an external path the user never
    // agreed to.
    const lockPattern = FSUtil.normalizePathPattern(path.join(installLockPath(dir), "*"))
    const externalPatterns = [externalPattern, lockPattern]
    const askToRun = (installCommand: string) =>
      ctx.ask({
        permission: "bash",
        patterns: [installCommand],
        always: [installCommand],
        metadata: { driver, dir, packages: DRIVER_PACKAGES[driver] },
      })

    // This tool bypasses the bash and edit tools, so it must broker the same
    // permissions itself before npm or bun (including lifecycle scripts) can run or
    // the managed directory can be changed. Keep the command exact: callers
    // choose only a driver enum, never shell text or package names.
    await ctx.ask({
      permission: "external_directory",
      patterns: externalPatterns,
      always: externalPatterns,
      metadata: { driver, dir, lockDir: installLockPath(dir) },
    })
    await askToRun(["npm", ...npmInstallArgs(DRIVER_PACKAGES[driver])].join(" "))

    let result = await installOptionalDriver(driver, { force: before === "broken" })
    // Without npm the runtime this CLI runs on can install the package. It is another command, so it is asked for too.
    const npmMissing = result.npmMissing === true
    if (npmMissing && runtimeCanInstall()) {
      await askToRun(["bun", ...runtimeInstallArgs(DRIVER_PACKAGES[driver])].join(" "))
      // Another session may have repaired the driver while the question was open: a forced install would delete its copy.
      result = await installOptionalDriver(driver, { force: (await state()) === "broken", installer: "bun" })
    }

    if (!result.installed) {
      return {
        title: `${label} driver: install FAILED`,
        metadata: {
          success: false,
          driver,
          installed: false,
          alreadyPresent: false,
          dir: result.dir,
          error: result.error ?? "unknown error",
        },
        output:
          `Could not install the ${label} driver (${packages}).\n` +
          `${result.error}\n\n` +
          `${npmMissing ? "Install Node.js, then install it manually with" : "Install it manually with"}:\n  npm install --prefix ${shellQuote(result.dir)} ${packages}`,
      }
    }

    return {
      title: `${label} driver: installed`,
      metadata: { success: true, driver, installed: true, alreadyPresent: false, dir: result.dir },
      output:
        `Installed the ${label} driver (${packages}) into ${result.dir}.\n` +
        `It is available now — connections using ${driver} will work without restarting the session.`,
    }
  },
})

/**
 * Aliases the connection registry accepts for a warehouse type.
 *
 * `DRIVER_MAP` in native/connections/registry.ts routes 18 type strings onto
 * 13 drivers. Matching only the 12 canonical names meant a connection added as
 * `postgresql`, `mariadb`, `mssql`, `fabric` or `mongo` never got a readiness
 * note — the exact silent-broken-connection case #61 is about.
 */
const DRIVER_TYPE_ALIASES: Record<string, DriverName> = {
  postgresql: "postgres",
  mariadb: "mysql",
  mssql: "sqlserver",
  fabric: "sqlserver",
  mongo: "mongodb",
}

/**
 * Driver name for a warehouse config `type`, or undefined when the type needs
 * no optional SDK (sqlite ships with the runtime) or is unrecognised.
 */
export function driverForWarehouseType(type: string): DriverName | undefined {
  const normalized = type.trim().toLowerCase()
  if ((DRIVER_NAMES as readonly string[]).includes(normalized)) return normalized as DriverName
  return DRIVER_TYPE_ALIASES[normalized]
}

export { DRIVER_PACKAGES, driverInstallDir, isDriverInstalled, installOptionalDriver, driverLabel }
export type { DriverName }

/**
 * True when every package the driver needs actually imports.
 *
 * Separates "resolvable" from "usable". Either failure mode — genuinely absent,
 * or present but unloadable — means the install should proceed, so both answer
 * false; the distinction is already reported in the error text the user sees.
 */
async function driverLoads(driver: DriverName): Promise<boolean> {
  for (const pkg of DRIVER_PACKAGES[driver]) {
    try {
      await loadOptionalDriver(driver, pkg)
    } catch {
      return false
    }
  }
  return true
}
