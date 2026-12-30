// altimate_change start — a compaction can replay the user's request as a new message; this keeps track of which one
import type { MessageV2 } from "./message-v2"
import { MessageID } from "./schema"

/** Metadata key on a replayed request's text: the ID of the message the user sent. */
const REPLAY_OF = "replayOf"

/** Callers can send their own metadata, so anything that is not a message ID is ignored. */
function sentID(metadata: Record<string, any> | undefined): MessageID | undefined {
  const id = metadata?.[REPLAY_OF]
  return typeof id === "string" && id.startsWith("msg") ? MessageID.make(id) : undefined
}

/** The message the user sent, for a request that may have been replayed any number of times. */
export function requestID(message: MessageV2.WithParts): MessageID {
  for (const part of message.parts) {
    const id = part.type === "text" ? sentID(part.metadata) : undefined
    if (id) return id
  }
  return message.info.id
}

/** Metadata for the text of a message that replays `message`. */
export function metadata(message: MessageV2.WithParts) {
  return { [REPLAY_OF]: requestID(message) }
}

/**
 * Metadata of a part copied to a forked session. `ids` maps the copied messages to their new IDs. A sent message that
 * was deleted has none, so its replays share a new one: they are still the same request.
 */
export function forkMetadata<T extends Record<string, any> | undefined>(value: T, ids: Map<string, MessageID>): T {
  const sent = sentID(value)
  if (!sent) return value
  if (!ids.has(sent)) ids.set(sent, MessageID.ascending())
  return { ...value, [REPLAY_OF]: ids.get(sent) }
}

export * as SessionReplay from "./replay"
// altimate_change end
