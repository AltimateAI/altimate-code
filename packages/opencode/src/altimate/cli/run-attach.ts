// altimate_change - new file
import { statSync } from "fs"

export type AttachmentKind = "file" | "directory" | "missing" | "special"

/**
 * Classify a `run --file` path without opening it. Opening a FIFO, socket or device to read it
 * blocks until a writer appears, so `run` would hang; `stat` never blocks.
 */
export function attachmentKind(filePath: string): AttachmentKind {
  const stat = statSync(filePath, { throwIfNoEntry: false })
  if (!stat) return "missing"
  if (stat.isDirectory()) return "directory"
  if (stat.isFile()) return "file"
  return "special"
}
