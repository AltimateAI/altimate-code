// altimate_change start — debug report: the project's workspace link and last sync, from local state only
/**
 * Whether this folder is linked to an Altimate workspace, how, and how its skills and memory last
 * synced. Read from the binding cache and the sync-state files, with no server call and no write
 * (`readLocalBinding` migrates cache keys on first read, so it is not used). The workspace name and
 * the sync error text are left out: the error is reduced to its class.
 */
import { peekRowUnscoped, rowMatchesCurrentAccount } from "@/altimate/workspace/state"
import * as SyncState from "@/altimate/workspace/sync-state"
import type { WorkspaceFacts } from "./report"

const iso = (ms: number | null | undefined) =>
  typeof ms === "number" && ms > 0 ? new Date(ms).toISOString() : undefined

export async function workspaceFacts(directory: string = process.cwd()): Promise<WorkspaceFacts> {
  const row = peekRowUnscoped(directory)
  if (!row) return { linked: false, sync: [] }
  const sameAccount = await rowMatchesCurrentAccount(row).catch(() => undefined)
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
    method: row.adopted ? "adopted" : "linked",
    linkedAt: iso(row.linkedAt),
    ...(sameAccount === false ? { otherAccount: true } : {}),
    sync,
  }
}
// altimate_change end
