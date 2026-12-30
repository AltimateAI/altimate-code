/**
 * Shared helpers for dbt native handlers.
 *
 * Extracted from lineage.ts to avoid duplication across dbt handlers.
 */

import * as fs from "fs"
import { setTimeout as delay } from "timers/promises"
import type { ModelColumn } from "../types"

/**
 * Load and parse a manifest.json file, returning the raw JSON object.
 * Returns null if the file doesn't exist.
 * Throws with a descriptive message if the file exists but can't be parsed.
 *
 * Caches by absolute path + mtime so repeated calls within the same
 * request (e.g. unit-tests → lineage) don't re-read 128 MB from disk.
 *
 * IMPORTANT: The returned object is shared across callers via the cache.
 * Callers MUST NOT mutate the returned object or its nested properties.
 * Mutations would corrupt the cache for all subsequent callers.
 */
let _manifestCache: { path: string; mtimeMs: number; data: any } | null = null

export function loadRawManifest(manifestPath: string): any | null {
  if (!fs.existsSync(manifestPath)) return null
  const resolved = fs.realpathSync(manifestPath)
  const mtimeMs = fs.statSync(resolved).mtimeMs

  if (_manifestCache && _manifestCache.path === resolved && _manifestCache.mtimeMs === mtimeMs) {
    return _manifestCache.data
  }

  const raw = fs.readFileSync(resolved, "utf-8")
  const parsed = JSON.parse(raw)
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("Manifest is not a JSON object")
  }
  _manifestCache = { path: resolved, mtimeMs, data: parsed }
  return parsed
}

/** Raised when the manifest kept changing while it was read: dbt is still writing it. */
export class ManifestBusyError extends Error {
  constructor(manifestPath: string) {
    super(`The manifest at ${manifestPath} is still being written by dbt. Wait for the dbt command to finish, then retry.`)
    this.name = "ManifestBusyError"
  }
}

const MANIFEST_READ_ATTEMPTS = 4
const MANIFEST_RETRY_DELAY_MS = 200

const manifestStamp = (manifestPath: string) => {
  try {
    const stat = fs.statSync(manifestPath)
    return `${stat.size}:${stat.mtimeMs}`
  } catch {
    return undefined
  }
}

/**
 * `loadRawManifest` for tools that run beside dbt, which writes the manifest in place: a read that fails on
 * half-written JSON, or on a file being replaced, is tried again for up to 600 ms without blocking the process.
 * A file that never changed meanwhile is damaged, not busy, and its own error is thrown.
 */
export async function loadSettledManifest(manifestPath: string, signal?: AbortSignal): Promise<any | null> {
  const first = manifestStamp(manifestPath)
  for (let attempt = 1; ; attempt++) {
    let failure: unknown
    try {
      const manifest = loadRawManifest(manifestPath)
      // Absent from the start is the answer; gone after a failed read means dbt is replacing it.
      if (manifest !== null || attempt === 1) return manifest
    } catch (e) {
      const transient = e instanceof SyntaxError || ["ENOENT", "EBUSY", "EPERM"].includes((e as NodeJS.ErrnoException)?.code ?? "")
      if (!transient) throw e
      failure = e
    }
    if (attempt === MANIFEST_READ_ATTEMPTS) {
      if (failure && manifestStamp(manifestPath) === first) throw failure
      throw new ManifestBusyError(manifestPath)
    }
    await delay(MANIFEST_RETRY_DELAY_MS, undefined, { signal })
  }
}

/**
 * Find a model node in the manifest by name or unique_id.
 * Only returns nodes where resource_type === "model".
 */
export function findModel(nodes: Record<string, any>, model: string): any | null {
  if (model in nodes && nodes[model]?.resource_type === "model") return nodes[model]
  for (const [, node] of Object.entries(nodes)) {
    if (node.resource_type !== "model") continue
    if (node.name === model) return node
  }
  return null
}

/**
 * Get the unique_id for a model (by name or unique_id lookup).
 * Only matches nodes where resource_type === "model".
 */
export function getUniqueId(nodes: Record<string, any>, model: string): string | undefined {
  if (model in nodes && nodes[model]?.resource_type === "model") return model
  for (const [nodeId, node] of Object.entries(nodes)) {
    if (node.resource_type === "model" && node.name === model) return nodeId
  }
  return undefined
}

/**
 * Detect SQL dialect from manifest metadata.adapter_type.
 */
export function detectDialect(manifest: any): string {
  const type: unknown = manifest.metadata?.adapter_type
  // Always a string: a JSON value that isn't one passes through as its JSON text, which the engine reports as unknown.
  const adapter = typeof type === "string" ? type : type ? JSON.stringify(type) : ""
  const dialectMap: Record<string, string> = {
    snowflake: "snowflake",
    bigquery: "bigquery",
    databricks: "databricks",
    spark: "spark",
    postgres: "postgres",
    redshift: "redshift",
    duckdb: "duckdb",
    clickhouse: "clickhouse",
    mysql: "mysql",
    sqlserver: "tsql",
    trino: "trino",
  }
  // Own keys only: an adapter named like an Object method (`constructor`) passes through as its name, like any other.
  return (Object.hasOwn(dialectMap, adapter) && dialectMap[adapter]) || adapter || "snowflake"
}

/**
 * Build a schema context object from upstream dependency nodes, keyed by bare table name.
 * Returns the { tables, version } format expected by core.Schema.fromJson().
 */
export function buildSchemaContext(
  nodes: Record<string, any>,
  sources: Record<string, any>,
  upstreamIds: string[],
  /** Columns found beyond the declared ones (e.g. from the node's own SQL), added after them. */
  moreColumns: (uid: string) => { name: string; type: string }[] = () => [],
): Record<string, any> | null {
  const tables: Record<string, any> = {}

  for (const uid of upstreamIds) {
    const node = nodes[uid] || sources[uid]
    if (!node) continue

    const tableName = node.alias || node.name || ""
    if (!tableName) continue

    const cols = Object.entries(node.columns || {}).map(([colName, col]: [string, any]) => ({
      name: col.name || colName,
      type: col.data_type || col.type || "",
    }))
    const declared = new Set(cols.map((col) => col.name.toLowerCase()))
    for (const col of moreColumns(uid)) if (!declared.has(col.name.toLowerCase())) cols.push(col)

    if (cols.length > 0) {
      tables[tableName] = { columns: cols }
    }
  }

  if (Object.keys(tables).length === 0) return null
  return { tables, version: "1" }
}

/**
 * Extract typed ModelColumn[] from a raw node's columns dict.
 */
export function extractColumns(columnsDict: Record<string, any>): ModelColumn[] {
  return Object.entries(columnsDict).map(([colName, col]: [string, any]) => ({
    name: col.name || colName,
    data_type: col.data_type || col.type || "",
    description: col.description || undefined,
  }))
}

/**
 * List model names from manifest nodes (for error messages).
 */
export function listModelNames(nodes: Record<string, any>): string[] {
  return Object.values(nodes)
    .filter((n: any) => n.resource_type === "model")
    .map((n: any) => n.name)
}
