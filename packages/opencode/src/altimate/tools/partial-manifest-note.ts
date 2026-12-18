// altimate_change - new file
import type { Tool } from "../../tool/tool"
import type { dbtPartialManifestNote } from "../native/connections/register"

type PartialManifestNote = NonNullable<Awaited<ReturnType<typeof dbtPartialManifestNote>>>

/**
 * Whether a call is read-only: one without write permission (MCP, `tool run`) or a plan-mode one. A
 * subagent started from plan mode runs under its own agent's permissions.
 */
export function isReadOnlyCall(ctx: Pick<Tool.Context, "agent" | "extra">): boolean {
  return ctx.extra?.forceReadOnly === true || ctx.agent === "plan"
}

/**
 * The answer, led by the running dbt adapter's note when its last parse had errors, so the manifest dbt
 * wrote is missing what failed to parse. `manifest` is the file the answer was read from, undefined when
 * the adapter itself answered. A read-only call never asks: it never uses the adapter.
 *
 * The note is read here, after the manifest: dbt writes the file before the adapter marks the parse, so
 * reading the mark first would leave more time for the two to come from different parses.
 */
export async function withPartialNote<M extends Record<string, unknown>>(
  ctx: Pick<Tool.Context, "agent" | "extra">,
  manifest: string | undefined,
  answer: { title: string; metadata: M; output: string },
): Promise<{ title: string; metadata: M & { partial_manifest?: PartialManifestNote }; output: string }> {
  if (isReadOnlyCall(ctx)) return answer
  const { dbtPartialManifestNote } = await import("../native/connections/register")
  const note = await dbtPartialManifestNote(manifest)
  if (!note) return answer
  // The note leads: a long answer can be cut off on its way to the reader.
  const errors = note.errors.map((e) => `  ${e.file_path}: ${e.message.split("\n").join("\n    ")}`)
  const more = note.omitted_errors ?? 0
  if (more > 0) errors.push(`  … ${more} more error${more === 1 ? "" : "s"}`)
  return {
    ...answer,
    metadata: { ...answer.metadata, partial_manifest: note },
    output: [note.message, ...errors, "", answer.output].join("\n"),
  }
}
