// altimate_change start — debug report: the project's workspace link and last sync, from local state only
/**
 * Whether this folder is linked to an Altimate workspace, how, and how its skills and memory last
 * synced. Read from the binding cache and the sync-state files, with no server call and no write
 * (`readLocalBinding` migrates cache keys on first read, so it is not used). The workspace name and
 * the sync error text are left out: the error is reduced to its class.
 */
import fs from "fs"
import { cachePath, canonicalDirectory, peekRowUnscoped } from "@/altimate/workspace/state"
import * as SyncState from "@/altimate/workspace/sync-state"
import type { WorkspaceFacts } from "./report"

const iso = (ms: number | null | undefined) =>
  typeof ms === "number" && ms > 0 ? new Date(ms).toISOString() : undefined

/** Whether the cache row for this link was adopted from the server rather than linked by the user. */
function adopted(directory: string, datamateId: number, linkedAt: number): boolean | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath(), "utf-8")) as {
      bindings?: Record<string, { datamateId?: number; linkedAt?: number; adopted?: boolean }>
    }
    const rows = Object.entries(raw.bindings ?? {})
    const row =
      raw.bindings?.[canonicalDirectory(directory)] ??
      rows.map(([, r]) => r).find((r) => r.datamateId === datamateId && r.linkedAt === linkedAt)
    return row ? row.adopted === true : undefined
  } catch {
    return undefined
  }
}

export async function workspaceFacts(directory: string = process.cwd()): Promise<WorkspaceFacts> {
  const row = peekRowUnscoped(directory)
  if (!row) return { linked: false, sync: [] }
  const a = adopted(directory, row.datamateId, row.linkedAt)
  const state = await SyncState.read(directory, row.datamateId).catch(() => null)
  const sync: WorkspaceFacts["sync"] = []
  for (const [kind, e] of Object.entries(state?.entities ?? {})) {
    if (!e) continue
    sync.push({
      kind,
      status: e.status,
      items: e.count,
      lastSucceededAt: iso(e.lastSucceededAt),
      ...(e.status === "error" ? { errorClass: SyncState.syncFailureReason(e.error) } : {}),
    })
  }
  return {
    linked: true,
    ...(a === undefined ? {} : { method: a ? "adopted" : "linked" }),
    linkedAt: iso(row.linkedAt),
    sync,
  }
}
// altimate_change end
