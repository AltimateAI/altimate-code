// altimate_change start — debug report: runtime health (versions, native modules, sizes, disk)
/**
 * Versions of the runtimes and native modules, whether each native module loads in this process,
 * the size of the log, database and cache, free disk space, and a newer release the upgrade check
 * has already cached. Local reads only. Loading a native module is the check: a binding built for
 * another platform or a missing shared library fails here the way it fails in the app.
 */
import fs from "fs"
import path from "path"
import { createRequire } from "module"
import { Global } from "@opencode-ai/core/global"
import type { NativeModuleFact, RuntimeHealthFacts } from "./report"

/** Folder walks stop after this many entries; the size is then a lower bound. */
const SIZE_WALK_CAP = 200_000

export function errorName(err: unknown): string {
  const e = err as { code?: unknown; name?: unknown } | undefined
  const pick = (v: unknown) => (typeof v === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(v) ? v : undefined)
  return pick(e?.code) ?? pick(e?.name) ?? "Error"
}

function packageVersion(name: string): string | undefined {
  try {
    return (createRequire(import.meta.url)(`${name}/package.json`) as { version?: string }).version
  } catch {
    return undefined
  }
}

/** The version in the nearest `package.json` named `name` above a resolved entry file. */
export function versionAbove(entry: string | undefined, name: string): string | undefined {
  if (!entry) return undefined
  for (let dir = path.dirname(entry); path.dirname(dir) !== dir; dir = path.dirname(dir)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf-8")) as {
        name?: string
        version?: string
      }
      if (pkg.name === name) return pkg.version
    } catch {
      // no package.json here
    }
  }
  return undefined
}

/** Imports `name`. A loader that resolves to `undefined` means "not installed" (`loadOptionalPackage` does this when
 * the package is absent); any thrown error is a load failure, including a missing dependency of the package. */
export async function nativeModule(
  name: string,
  load: () => Promise<unknown>,
  opts: { version?: string } = {},
): Promise<NativeModuleFact> {
  const version = opts.version ?? packageVersion(name)
  try {
    const mod = await load()
    if (mod === undefined) return { name, loads: "not installed" }
    return { name, version, loads: "yes" }
  } catch (err) {
    return { name, version, loads: "no", error: errorName(err) }
  }
}

/** Bytes in a file, or in a folder's files (walked without following symlinks below it, up to the cap). The target
 * itself is followed when it is a symlink, so a linked log or database is measured, not the link. `partial` is set
 * when the cap stopped the walk with entries left, or a folder could not be read in full, so the bytes are a lower
 * bound. Folders are read entry by entry, so a huge one is
 * not listed in full before the cap applies. */
export function sizeOf(target: string, cap = SIZE_WALK_CAP): { bytes: number; partial?: true } | undefined {
  let st: fs.Stats
  try {
    st = fs.statSync(target)
  } catch {
    return undefined
  }
  if (!st.isDirectory()) return { bytes: st.size }
  let total = 0
  let seen = 0
  let partial = false
  let capped = false
  const stack = [target]
  while (stack.length && !capped) {
    const d = stack.pop()!
    let dir: fs.Dir
    try {
      dir = fs.opendirSync(d)
    } catch {
      partial = true
      continue
    }
    try {
      for (let e = dir.readSync(); e; e = dir.readSync()) {
        if (seen >= cap) {
          capped = partial = true
          break
        }
        seen++
        const p = path.join(d, e.name)
        if (e.isDirectory()) stack.push(p)
        else if (e.isFile()) {
          try {
            total += fs.lstatSync(p).size
          } catch {
            // vanished while walking
          }
        }
      }
    } catch {
      // unreadable part way through; keep what was counted
      partial = true
    } finally {
      dir.closeSync()
    }
  }
  return partial ? { bytes: total, partial: true } : { bytes: total }
}

function freeDisk(dir: string): number | undefined {
  try {
    const s = fs.statfsSync(dir)
    return Number(s.bavail) * Number(s.bsize)
  } catch {
    return undefined
  }
}

/** The newer version the TUI's upgrade check stored, if any. */
function updateAvailable(): string | undefined {
  try {
    const kv = JSON.parse(fs.readFileSync(path.join(Global.Path.state, "kv.json"), "utf-8")) as Record<string, unknown>
    const v = kv["update_available_version"]
    return typeof v === "string" && /^[0-9A-Za-z.+-]{1,40}$/.test(v) ? v : undefined
  } catch {
    return undefined
  }
}

export async function runtimeFacts(dbPath: string): Promise<RuntimeHealthFacts> {
  const { isDriverInstalled, loadOptionalPackage, resolveOptionalPackage } = await import("@altimateai/drivers/resolve")
  const native = [
    await nativeModule("@altimateai/altimate-core", () => import("@altimateai/altimate-core")),
    await nativeModule("@parcel/watcher", () => import("@parcel/watcher")),
    // A warehouse driver installed on demand: absent until a DuckDB connection is first used.
    isDriverInstalled("duckdb")
      ? await nativeModule("duckdb", () => loadOptionalPackage("duckdb"), {
          version: versionAbove(resolveOptionalPackage("duckdb"), "duckdb"),
        })
      : { name: "duckdb", loads: "not installed" as const },
  ]
  return {
    node: process.versions.node,
    bun: process.versions.bun,
    native,
    sizes: [
      { item: "log file", ...sizeOf(path.join(Global.Path.log, "opencode.log")) },
      { item: "log folder", ...sizeOf(Global.Path.log) },
      { item: "database", ...(dbPath === ":memory:" ? undefined : sizeOf(dbPath)) },
      { item: "database write-ahead log", ...(dbPath === ":memory:" ? undefined : sizeOf(`${dbPath}-wal`)) },
      { item: "cache folder", ...sizeOf(Global.Path.cache) },
    ],
    freeDiskBytes: freeDisk(Global.Path.data),
    updateAvailable: updateAvailable(),
  }
}
// altimate_change end
