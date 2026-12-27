// altimate_change - Unified context-aware injection for memory + training
import { Log } from "@/altimate/util/log"
import { MemoryStore, isExpired } from "./store"
import { UNIFIED_INJECTION_BUDGET, AGENT_TRAINING_RELEVANCE, type MemoryBlock, type InjectionContext } from "./types"
import { Telemetry } from "@/altimate/telemetry"
import {
  isTrainingBlock,
  trainingKind,
  parseTrainingMeta,
  type TrainingKind,
  TRAINING_META_COMMENT,
} from "@/altimate/training/types"
import { TrainingStore } from "@/altimate/training/store"
import { Instance } from "@/project/instance"
// altimate_change - workspace memory overlay (read side of the cloud mirror)
import { overlayBlocks, whenHydrated, type RemoteMemoryBlock } from "@/altimate/workspace/memory-sync"

// Training kind display headers (moved from training/prompt.ts)
const KIND_HEADERS: Record<TrainingKind, { header: string; instruction: string }> = {
  pattern: {
    header: "Learned Patterns",
    instruction: "Follow these patterns when creating similar artifacts. They were learned from the user's codebase.",
  },
  rule: {
    header: "Learned Rules",
    instruction: "Always follow these rules. They were taught by the user through corrections and explicit instruction.",
  },
  glossary: {
    header: "Domain Glossary",
    instruction: "Use these definitions when discussing business concepts. They are specific to the user's domain.",
  },
  standard: {
    header: "Team Standards",
    instruction: "Enforce these standards in code reviews and when writing new code. They were loaded from team documentation.",
  },
  context: {
    header: "Domain Context",
    instruction: "Use this background knowledge to inform your reasoning. Not directly enforceable, but critical for understanding 'why'.",
  },
  playbook: {
    header: "Playbooks",
    instruction: "Follow these step-by-step procedures when handling the described scenarios.",
  },
}

const KIND_ORDER: TrainingKind[] = ["rule", "pattern", "standard", "glossary", "context", "playbook"]

const MAX_TRACKED_SESSIONS = 256
const projectApplications = Instance.state(() => new Map<string | undefined, Set<string>>())
const unscopedApplications = new Map<string | undefined, Set<string>>()

function applications() {
  try {
    return projectApplications()
  } catch {
    return unscopedApplications
  }
}

function appliedEntries(sessionID?: string) {
  const sessions = applications()
  const entries = sessions.get(sessionID) ?? new Set<string>()
  sessions.delete(sessionID)
  sessions.set(sessionID, entries)
  if (sessions.size > MAX_TRACKED_SESSIONS) sessions.delete(sessions.keys().next().value)
  return entries
}

// altimate_change start - merge the workspace overlay into the local block set.
//
// Local files win: for a block this project also holds on disk, the local copy
// is authoritative, because a cloud record can have been edited elsewhere by a
// client that does not preserve this CLI's metadata.
//
// A block from a SIBLING project in the same workspace is kept even when its id
// collides with a local one — block ids are only unique within a project
// directory, so a collision there means two genuinely different blocks.
function isRemote(block: MemoryBlock): block is RemoteMemoryBlock {
  return (block as RemoteMemoryBlock).remote === true
}

export function mergeOverlay(local: MemoryBlock[], remote: RemoteMemoryBlock[]): MemoryBlock[] {
  if (remote.length === 0) return local
  const localKeys = new Set(local.map((b) => `${b.scope}:${b.id}`))
  const merged: MemoryBlock[] = [...local]
  for (const block of remote) {
    const fromSibling = block.origin !== undefined
    if (!fromSibling && localKeys.has(`${block.scope}:${block.id}`)) continue
    merged.push(block)
  }
  merged.sort((a, b) => b.updated.localeCompare(a.updated))
  return merged
}
// altimate_change end

/** Label for a block that came from a sibling project in the workspace.
 * Shared so ``formatBlock`` and ``formatTrainingEntry`` cannot drift — they
 * rendered the same literal twice. */
function originSuffix(origin?: string): string {
  return origin ? ` — from workspace project \`${origin}\`` : ""
}

/** Format a training entry for display (with applied count). */
function formatTrainingEntry(block: MemoryBlock & { origin?: string }): string {
  const meta = parseTrainingMeta(block.content)
  const appliedStr = meta && meta.applied > 0 ? ` (applied ${meta.applied}x)` : ""
  // Strip the training metadata comment from content for display
  const content = block.content.replace(TRAINING_META_COMMENT, "").trim()
  const name = block.id.split("/").slice(2).join("/") || block.id
  // altimate_change - label a sibling project's entry, exactly as formatBlock
  // does. mergeOverlay deliberately keeps both blocks when a sibling shares an
  // id with this project's, so without this the model sees two identical
  // headings it cannot tell apart — the mis-reading the label exists to stop.
  return `#### ${name}${appliedStr}${originSuffix(block.origin)}\n${content}`
}

/** Score a block for relevance to the current agent context. */
function scoreBlock(block: MemoryBlock, ctx?: InjectionContext): number {
  let score = 0
  const agentName = ctx?.agent

  if (hasTrainingSection(block)) {
    // Exclude training if disabled
    if (ctx?.disableTraining) return -1

    // Agent-specific kind relevance
    const kind = trainingKind(block)
    if (kind && agentName) {
      const relevance = AGENT_TRAINING_RELEVANCE[agentName] ?? {}
      score += relevance[kind] ?? 2
    } else {
      score += 2
    }

    // Applied count bonus (capped at 3)
    const meta = parseTrainingMeta(block.content)
    if (meta) {
      score += Math.min(3, Math.floor(meta.applied / 3))
    }
  } else {
    // Non-training memory blocks are always relevant
    score += 5
  }

  // Agent tag match: block explicitly tagged for this agent
  if (agentName && block.tags.includes(agentName)) {
    score += 10
  }

  // Recency bonus
  const age = Date.now() - new Date(block.updated).getTime()
  if (age < 24 * 60 * 60 * 1000) score += 2
  else if (age < 7 * 24 * 60 * 60 * 1000) score += 1

  return score
}

// altimate_change start - one side-effect-free selection for injection and usage reports.
const KNOWLEDGE_HEADER =
  "## Altimate Knowledge\n\nKnowledge from previous sessions and team training. Apply it consistently.\n"
// Cap the footer reservation; shrink its list of names to fit, including escaping.
const OVERFLOW_RESERVE = 800

function noteLabel(block: MemoryBlock): string {
  const clean = (text: string, max: number) => {
    const line = text.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim()
    return line.length > max ? line.slice(0, max - 1) + "…" : line
  }
  // The model passes the id back to the reading tool, so a valid id is printed whole and unescaped.
  const id = clean(block.id, 256).replaceAll("`", "'")
  const origin = clean(isRemote(block) ? (block.origin ?? "workspace") : "local", 32)
  return `\`${id}\` (${block.scope}, ${origin.replace(/[\\`*_{}\[\]<>#!|]/g, "\\$&")})`
}

/** A block tagged "training" without a known kind has no training section or tool, so it is shown as memory. */
function hasTrainingSection(block: MemoryBlock): boolean {
  return isTrainingBlock(block) && trainingKind(block) !== undefined
}

function overflowNote(blocks: MemoryBlock[], ctx: InjectionContext | undefined, limit: number): string {
  const tools = new Set<string>()
  for (const block of blocks) {
    if (hasTrainingSection(block) && !isRemote(block) && ctx?.readTools?.training)
      tools.add("training_list (local training, by id)")
    else if (ctx?.readTools?.memory) tools.add("altimate_memory_read (saved blocks)")
  }
  const labels = blocks.map(noteLabel)
  const counts = new Map<string, number>()
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1)
  const instruction = tools.size ? ` Read with ${[...tools].join(" or ")}.` : ""
  for (let count = Math.min(5, blocks.length); count >= 0; count--) {
    const names = labels.slice(0, count).map((label, i) => (counts.get(label)! > 1 ? `${label} [${i + 1}]` : label)).join(", ")
    const more = blocks.length > count ? `${count ? "; " : ""}and ${blocks.length - count} more` : ""
    const note = `\n${blocks.length} ${blocks.length === 1 ? "entry" : "entries"} left out of the prompt${names ? `: ${names}${more}` : ""}.${instruction}\n`
    if (note.length <= limit) return note
  }
  const minimal = `\n${blocks.length} ${blocks.length === 1 ? "entry" : "entries"} left out.\n`
  return minimal.length <= limit ? minimal : ""
}

export function planInjection(blocks: MemoryBlock[], budget = UNIFIED_INJECTION_BUDGET, ctx?: InjectionContext) {
  const scored = blocks
    .filter((block) => !isExpired(block))
    .map((block) => ({ block, score: scoreBlock(block, ctx) }))
    .filter((item) => item.score >= 0)
    .sort((a, b) => b.score - a.score || new Date(b.block.updated).getTime() - new Date(a.block.updated).getTime())
  const groups = KIND_ORDER.map((kind) => ({
    header: `\n### ${KIND_HEADERS[kind].header}\n_${KIND_HEADERS[kind].instruction}_\n`,
    blocks: scored
      .filter(({ block }) => isTrainingBlock(block) && trainingKind(block) === kind)
      .map(({ block }) => block),
  }))
  groups.push({
    header: "\n### Memory\n",
    blocks: scored.filter(({ block }) => !hasTrainingSection(block)).map(({ block }) => block),
  })
  const pack = (limit: number) => {
    let text = KNOWLEDGE_HEADER
    const included: MemoryBlock[] = []
    const omitted: MemoryBlock[] = []
    for (const group of groups) {
      let opened = false
      for (const block of group.blocks) {
        const entry = `\n${hasTrainingSection(block) ? formatTrainingEntry(block) : MemoryPrompt.formatBlock(block)}\n`
        const header = opened ? "" : group.header
        if (text.length + header.length + entry.length > limit) {
          omitted.push(block)
          continue
        }
        text += header + entry
        opened = true
        included.push(block)
      }
    }
    return { text: included.length ? text : "", included, omitted }
  }
  const full = pack(budget)
  if (!full.omitted.length) return full
  const reserved = Math.min(OVERFLOW_RESERVE, Math.floor(Math.max(0, budget) / 3))
  const plan = pack(budget - reserved)
  const note = overflowNote(plan.omitted, ctx, reserved)
  // If even one entry cannot fit, the notice itself must still reach the model.
  const header = !plan.text && KNOWLEDGE_HEADER.length + note.length <= budget ? KNOWLEDGE_HEADER : ""
  return { ...plan, text: header + plan.text + note }
}

export async function injectionPlan(budget = UNIFIED_INJECTION_BUDGET, ctx?: InjectionContext) {
  if (ctx?.sessionID) await whenHydrated(ctx.sessionID)
  const remote = ctx?.sessionID ? overlayBlocks(ctx.sessionID) : []
  return planInjection(mergeOverlay(await MemoryStore.listAll(), remote), budget, ctx)
}
// altimate_change end

export namespace MemoryPrompt {
  export function resetSession(sessionID?: string): void {
    applications().delete(sessionID)
  }

  /** Format a non-training memory block for display. A block carried in from a
   * SIBLING project in the same workspace is labelled with its origin —
   * without it the model would read another project's memory as this one's. */
  export function formatBlock(block: MemoryBlock & { origin?: string }): string {
    const tagsStr = block.tags.length > 0 ? ` [${block.tags.join(", ")}]` : ""
    const expiresStr = block.expires ? ` (expires: ${block.expires})` : ""
    const originStr = originSuffix(block.origin)
    let result = `### ${block.id} (${block.scope})${tagsStr}${expiresStr}${originStr}\n${block.content}`

    if (block.citations && block.citations.length > 0) {
      const citationLines = block.citations.map((c) => {
        const lineStr = c.line ? `:${c.line}` : ""
        const noteStr = c.note ? ` — ${c.note}` : ""
        return `- \`${c.file}${lineStr}\`${noteStr}`
      })
      result += "\n\n**Sources:**\n" + citationLines.join("\n")
    }

    return result
  }

  /**
   * Unified context-aware injection. Combines memory blocks and training entries
   * into a single system prompt section, scored by relevance to the current agent.
   */
  export async function inject(budget: number = UNIFIED_INJECTION_BUDGET, ctx?: InjectionContext): Promise<string> {
    const plan = await injectionPlan(budget, ctx)
    const injectedTraining = plan.included.filter(isTrainingBlock)
    const injectedCount = plan.included.length
    const scopesSeen = new Set(plan.included.map((block) => block.scope as string))
    const workspaceBlocks = plan.included.filter((block) => isRemote(block) && block.scope === "project").length
    if (workspaceBlocks > 0) scopesSeen.add("workspace")

    // Fire-and-forget: increment applied count for training blocks (once per session)
    let appliedThisSession: Set<string> | undefined
    for (const block of injectedTraining) {
      // altimate_change - a remote block has no local file; incrementApplied
      // would fabricate one from the cloud copy. Skip them.
      if (isRemote(block)) continue
      appliedThisSession ??= appliedEntries(ctx?.sessionID)
      const key = `${block.scope}:${block.id}`
      if (!appliedThisSession.has(key)) {
        appliedThisSession.add(key)
        const kind = trainingKind(block)
        if (kind) {
          const name = block.id.split("/").slice(2).join("/")
          TrainingStore.incrementApplied(block.scope as "global" | "project", kind, name).catch((e) => {
            Log.create({ service: "memory.prompt" }).warn("failed to increment applied count", {
              id: block.id,
              error: String(e),
            })
          })
        }
      }
    }

    if (injectedCount > 0) {
      Telemetry.track({
        type: "memory_injection",
        timestamp: Date.now(),
        // altimate_change — the injecting session, not the process context (another turn's in serve)
        session_id: ctx?.sessionID ?? Telemetry.getContext().sessionId,
        workspace_id: ctx?.workspaceId, // altimate_change — the turn's workspace, named explicitly
        block_count: injectedCount,
        total_chars: plan.text.length,
        budget,
        scopes_used: [...scopesSeen],
        // altimate_change start — workspace memory use, for memory_injection and the session's summary rows
        ...(workspaceBlocks > 0 && { workspace_blocks: workspaceBlocks }),
      })
      // The turn injects on every step: the count is the most blocks any step injected, not a sum.
      if (workspaceBlocks > 0 && ctx?.sessionID) {
        Telemetry.noteWorkspaceUse(ctx.sessionID, "memory", workspaceBlocks, "max", ctx.turn)
      }
      // altimate_change end
    }

    return plan.text
  }

  /**
   * Legacy training-only renderer; shared budget reports use injectionPlan instead.
   */
  export async function injectTrainingOnly(budget: number): Promise<string> {
    const blocks = await MemoryStore.listAll()
    const training = blocks.filter((b) => !isExpired(b) && isTrainingBlock(b))
    if (training.length === 0) return ""

    const header = "## Teammate Training\n\nYou have been trained on the following knowledge by your team. Apply it consistently.\n"
    let result = header
    let used = header.length
    let itemCount = 0

    const byKind = new Map<TrainingKind, MemoryBlock[]>()
    for (const block of training) {
      const kind = trainingKind(block)
      if (!kind) continue
      const list = byKind.get(kind) ?? []
      list.push(block)
      byKind.set(kind, list)
    }

    for (const kind of KIND_ORDER) {
      const items = byKind.get(kind)
      if (!items || items.length === 0) continue

      const section = KIND_HEADERS[kind]
      const sectionHeader = `\n### ${section.header}\n_${section.instruction}_\n`

      const sorted = [...items].sort((a, b) => {
        const metaA = parseTrainingMeta(a.content)
        const metaB = parseTrainingMeta(b.content)
        return (metaB?.applied ?? 0) - (metaA?.applied ?? 0)
      })

      // Check if header + at least one entry fits before adding header
      const firstFormatted = formatTrainingEntry(sorted[0])
      if (used + sectionHeader.length + firstFormatted.length + 2 > budget) continue
      result += sectionHeader
      used += sectionHeader.length

      for (const block of sorted) {
        const formatted = formatTrainingEntry(block)
        const needed = formatted.length + 2
        if (used + needed > budget) break
        result += "\n" + formatted + "\n"
        used += needed
        itemCount++
      }
    }

    return itemCount > 0 ? result : ""
  }
}
