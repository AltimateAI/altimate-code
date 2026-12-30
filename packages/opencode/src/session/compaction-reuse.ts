// altimate_change start — summarize a chat with the request the provider already has cached
import type { ModelMessage, Tool } from "ai"
import { ClaudeAgent } from "@/altimate/provider/claude-agent"
import type { Agent } from "@/agent/agent"
import type { Provider } from "@/provider/provider"
import { ProviderTransform } from "@/provider/transform"
import { Retrieval } from "@/tool/retrieval"
import { Token } from "@/util/token"
import { LLM } from "./llm"
import { MessageV2 } from "./message-v2"
import type { MessageID } from "./schema"

/** The last ordinary request of a chat, kept so that compaction can send the same prefix again. */
export type ChatRequest = {
  input: LLM.StreamInput
  /** The stored messages the request was built from. */
  included: ReadonlySet<MessageID>
  sentAt: number
}

// A full reread is only cheaper than a separate summary request when most of it is billed at the cached rate.
const MIN_CACHED_SHARE = 0.75
// Room kept for the summary, including any thinking. OpenCode v2 reserves the same.
const SUMMARY_TOKENS = 16_000
const FRAMING_TOKENS = 512
// Prompt caches commonly expire five minutes after their last use; the tools the chat ran since then may take longer.
const CACHE_LIFETIME_MS = 4.5 * 60_000

export function capture(input: LLM.StreamInput, history: MessageV2.WithParts[]): ChatRequest {
  return {
    input: { ...input, tools: { ...input.tools } },
    included: new Set(history.map((message) => message.info.id)),
    sentAt: Date.now(),
  }
}

/**
 * OpenCode v2 summarizes this way too: the normal request, unchanged, then the summary prompt.
 *
 * The chat's last request with the reply to it and the summary instruction appended, or undefined when that request
 * cannot be reused: compaction then sends its own request.
 *
 * The tools stay declared and the tool choice stays unset, because both are part of what providers cache. They carry
 * no `execute`, so a tool call made here never runs.
 */
export async function summaryRequest(input: {
  request: ChatRequest | undefined
  history: MessageV2.WithParts[]
  model: Provider.Model
  /** The compaction agent. The chat's agent sends this request, so one with its own request settings rules it out. */
  agent: Agent.Info
  /** The summary being written. */
  messageID: MessageID
  instruction: string
  safetyFraction: number
  abort: AbortSignal
}): Promise<LLM.StreamInput | undefined> {
  const { request, model, agent } = input
  if (!request || Date.now() - request.sentAt > CACHE_LIFETIME_MS) return undefined
  if (agent.model || agent.temperature !== undefined || agent.topP !== undefined) return undefined
  if (Object.keys(agent.options).length > 0) return undefined
  const chat = request.input
  if (chat.model.id !== model.id || chat.model.providerID !== model.providerID) return undefined
  if (ClaudeAgent.matches(model) || Retrieval.enabled()) return undefined
  if ((await LLM.sessionRunBudget(chat.sessionID))?.toolsDisabled) return undefined

  const added = input.history.filter((message) => !request.included.has(message.info.id))
  const reply = added[0]?.info
  // Otherwise the request in hand is not the one the provider saw last.
  if (reply?.role !== "assistant" || reply.id !== chat.messageID || reply.error) return undefined
  const { cache, input: uncached, output, reasoning } = reply.tokens
  const sent = uncached + cache.read + cache.write
  if (sent === 0 || cache.read / sent < MIN_CACHED_SHARE) return undefined

  const appended = [
    ...(await MessageV2.toModelMessages(added, model, { stripMedia: true })),
    { role: "user" as const, content: [{ type: "text" as const, text: input.instruction }] },
  ].map((message): ModelMessage => ({
    ...message,
    providerOptions: { ...message.providerOptions, altimate: { sentOnce: true } },
  }))
  const estimated = Math.ceil((Token.estimate(JSON.stringify(appended)) + FRAMING_TOKENS) / input.safetyFraction)
  const prompt = sent + output + reasoning + estimated
  const room = Math.min(SUMMARY_TOKENS, ProviderTransform.maxOutputTokens(model))
  // Some models cap the prompt separately; the summary only has to fit the whole window.
  if (model.limit.input && prompt > model.limit.input) return undefined
  if (model.limit.context && prompt + room > model.limit.context) return undefined

  const tools = Object.fromEntries(
    Object.entries(chat.tools).map(([name, tool]): [string, Tool] => [name, { ...tool, execute: undefined } as Tool]),
  )
  return { ...chat, messageID: input.messageID, abort: input.abort, tools, messages: [...chat.messages, ...appended] }
}

export * as CompactionReuse from "./compaction-reuse"
// altimate_change end
