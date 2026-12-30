import { BusEvent } from "@/bus/bus-event"
import { Bus } from "@/bus"
import { Session } from "."
import { SessionID, MessageID, PartID } from "./schema"
import { Instance } from "../project/instance"
import { Provider } from "../provider/provider"
import { MessageV2 } from "./message-v2"
import { SessionReplay } from "./replay" // altimate_change
import z from "zod"
import { Token } from "../util/token"
import { Log } from "../util/log"
import { SessionProcessor } from "./processor"
import { fn } from "@/util/fn"
import { Agent } from "@/agent/agent"
import { Plugin } from "@/plugin"
import { Config } from "@/config/config"
import { ProviderTransform } from "@/provider/transform"
import { Telemetry } from "@/telemetry" // altimate_change — telemetry for compaction events
import { ModelID, ProviderID } from "@/provider/schema"
// altimate_change start — summarizer-integrity error
import { NamedError } from "@opencode-ai/util/error"
import type { LLM } from "./llm"
import { CompactionReuse, type ChatRequest } from "./compaction-reuse" // altimate_change — reuse the chat's cached prefix
// altimate_change start — completion-aware continue nudge via the nudge arbiter
import { DEFAULT_SAFETY_FRACTION } from "./tool-result-cap"
import { NudgeArbiter } from "./nudge"
import { SessionTermination } from "./termination"
import { Flag } from "@/flag/flag"
import { SystemPrompt } from "./system"
// altimate_change end
// altimate_change end
// altimate_change start — Effect Context.Service facade for the upstream runtime
import { Context, Effect, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { serviceUse } from "@opencode-ai/core/effect/service-use"
import path from "node:path"
import { stat } from "node:fs/promises" // altimate_change — ledger: drop snapshot-listed files that no longer exist
import { TraceContext } from "@/altimate/observability/trace-context" // altimate_change — client trace per turn
// altimate_change end
// altimate_change start — replay cleanup uses server-side lesson delivery provenance.
import type { Delivery as LessonDelivery } from "../altimate/learn/delivery"
// altimate_change end

export namespace SessionCompaction {
  const log = Log.create({ service: "session.compaction" })

  // altimate_change start — observation masks for pruned tool outputs
  function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  }

  /**
   * Redacts the string leaves of an argument value, preserving structure so a
   * legitimate argument still renders. Non-strings cannot carry a secret in a
   * form the pattern redactor recognizes and are left alone; a credential held
   * under a sensitive KEY is handled by the caller instead.
   */
  // redactLedgerDetail cost grows super-linearly with input length (measured:
  // 1 KB 2ms, 10 KB 77ms, 100 KB 6.2s), and tool output can be megabytes. Only
  // 80 characters of the redacted text are ever retained, so redaction runs
  // over a bounded window. A secret could in principle be cut at this boundary
  // and stop matching, but a fragment from position ~1024 can only reach the
  // first 80 characters if redaction collapsed nearly everything before it, in
  // which case what shows is redaction markers. Redacting unbounded input
  // instead hangs compaction outright, which is strictly worse.
  const MASK_REDACT_WINDOW = 1024

  function redactArgValue(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
    if (typeof value === "string") return redactLedgerDetail(value.slice(0, MASK_REDACT_WINDOW))
    if (value && typeof value === "object") {
      // Tool inputs are arbitrary and CAN be circular; walking one without this
      // guard hangs compaction outright. Track only the active recursion path:
      // a shared (non-circular) object must be redacted independently at every
      // alias, never returned raw on its second appearance.
      if (seen.has(value)) return value
      seen.add(value)
      try {
        if (Array.isArray(value)) return value.map((v) => redactArgValue(v, seen))
        const out: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(value)) {
          out[k] = isSensitiveArgName(k) ? "<redacted>" : redactArgValue(v, seen)
        }
        return out
      } finally {
        seen.delete(value)
      }
    }
    return value
  }

  function truncateArgs(input: Record<string, any> | null | undefined, maxLen: number): string {
    if (!input || typeof input !== "object") return ""
    let str: string
    try {
      str = Object.entries(input)
        // Redact the string LEAVES, not the joined text and not the JSON.
        // redactLedgerDetail begins with Telemetry.maskString, which collapses
        // any QUOTED string to "?" — so redacting JSON.stringify(v) would erase
        // every argument, and redacting the joined `k: v` text would read each
        // pair as an assignment shape and mask it wholesale. Redaction also
        // precedes truncation: truncating first can cut a secret mid-token so
        // it stops matching and then survives into the mask.
        .map(([k, v]) =>
          // A sensitive NAME marks its value as a credential whatever its
          // shape, which value-level redaction alone cannot see: an opaque
          // token such as { api_key: "sk-abc123" } matches no pattern.
          isSensitiveArgName(k) ? `${k}: <redacted>` : `${k}: ${JSON.stringify(redactArgValue(v))}`,
        )
        .join(", ")
    } catch {
      return "[unserializable]"
    }
    if (str.length <= maxLen) return str
    let end = maxLen
    const code = str.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end--
    return str.slice(0, end) + "…"
  }

  export function createObservationMask(part: MessageV2.ToolPart): string {
    const output = (part.state.status === "completed" ? part.state.output : "") || ""
    const lines = output.split("\n").length
    const bytes = Buffer.byteLength(output, "utf8")
    const args = truncateArgs(
      part.state.status === "completed" || part.state.status === "running" || part.state.status === "error"
        ? part.state.input
        : {},
      80,
    )
    // The mask REPLACES the cleared output and is replayed on every subsequent
    // provider request, so anything retained here outlives the clear. Both the
    // fingerprint and the serialized args go through the same redactor as the
    // facts ledger; redaction precedes truncation for the reason noted above.
    const firstLine = redactLedgerDetail(output.slice(0, MASK_REDACT_WINDOW).split("\n")[0] ?? "").slice(0, 80) || ""
    const fingerprint = firstLine ? ` — "${firstLine}"` : ""
    return `[Tool output cleared — ${part.tool}(${args}) returned ${lines} lines, ${formatBytes(bytes)}${fingerprint}]`
  }
  // altimate_change end

  export const Event = {
    Compacted: BusEvent.define(
      "session.compacted",
      z.object({
        sessionID: SessionID.zod,
      }),
    ),
  }

  const COMPACTION_BUFFER = 20_000

  // altimate_change start — improved isOverflow formula with safety guard and unified headroom
  // See PR #35 — fixes upstream bugs with limit.input models and small-context models
  //
  // Estimator safety margin: chars-based Token.estimate values substantially
  // undercount real tokenization of dense SQL/JSON (a request can exceed the
  // provider limit while the estimate still looks safe). The safety fraction
  // (context_safety_fraction, default 0.65) corrects for that — but ONLY where
  // estimates are involved: estimate-derived budgets (fitHead, pin sizing) are
  // computed against base * fraction, and the estimated component a caller
  // passes to isOverflow is inflated by 1/fraction. PROVIDER-REPORTED usage is
  // exact and is always compared against the raw limit minus headroom —
  // scaling exact counts by the fraction forfeited ~35% of every window for
  // sessions whose counts contain no estimate at all.
  // altimate_change start — was a second bare `0.65`, cross-referenced to
  // `tool-result-cap.ts` by comment only. The two had already drifted once;
  // a comment cannot keep them equal, so take the exported value. (review)
  const DEFAULT_CONTEXT_SAFETY_FRACTION = DEFAULT_SAFETY_FRACTION
  // altimate_change end
  // Trigger floor for small-context models where the safety fraction would push
  // the threshold to ~0 tokens — firing on a near-empty session would livelock
  // compaction. Clamped to the raw threshold so the margin can only ever make
  // the trigger MORE conservative than the pre-margin formula.
  const MIN_OVERFLOW_THRESHOLD = 4_000

  export function contextSafetyFraction(cfg?: { compaction?: { context_safety_fraction?: number } }) {
    // globalThis.process: SessionCompaction.process shadows the Node global here.
    // Number() over the full trimmed value — parseFloat would accept numeric
    // prefixes ("0.65junk") and silently override configuration.
    const raw = globalThis.process.env["ALTIMATE_CONTEXT_SAFETY_FRACTION"]?.trim()
    let env = Number.NaN
    if (raw) {
      env = Number(raw)
      if (!Number.isFinite(env)) log.warn("invalid ALTIMATE_CONTEXT_SAFETY_FRACTION ignored", { value: raw })
    }
    const value = Number.isFinite(env)
      ? env
      : (cfg?.compaction?.context_safety_fraction ?? DEFAULT_CONTEXT_SAFETY_FRACTION)
    if (!Number.isFinite(value)) return DEFAULT_CONTEXT_SAFETY_FRACTION
    return Math.min(1, Math.max(0.1, value))
  }

  /** Portion of a declared token limit treated as usable for estimate-vs-limit decisions. */
  export function effectiveContextLimit(base: number, fraction: number) {
    return Math.floor(base * fraction)
  }

  /**
   * THE compaction-trigger threshold — the single formula shared by isOverflow
   * (when to compact) and pinBudget (how much pinned content may survive
   * compaction). Any consumer computing its own boundary from `base - headroom`
   * risks admitting more retained content than the trigger allows, which
   * re-fires compaction immediately (livelock).
   */
  export function overflowThreshold(input: { base: number; headroom: number; fraction: number }) {
    const effectiveBase = effectiveContextLimit(input.base, input.fraction)
    return Math.min(input.base - input.headroom, Math.max(effectiveBase - input.headroom, MIN_OVERFLOW_THRESHOLD))
  }

  export async function isOverflow(input: {
    tokens: MessageV2.Assistant["tokens"]
    model: Provider.Model
    /**
     * Chars-based-estimated tokens included in the decision (e.g. the uncounted
     * tail appended since the last provider-reported usage reading). The safety
     * fraction applies ONLY to this component — it is inflated by 1/fraction to
     * cover worst-case estimator undercount. `tokens` itself is provider-reported
     * (exact) and is compared against the raw limit minus headroom.
     */
    estimatedTokens?: number
  }) {
    const config = await Config.get()
    if (config.compaction?.auto === false) return false
    const context = input.model.limit.context
    if (context === 0) return false

    const count =
      input.tokens.total ||
      input.tokens.input + input.tokens.output + input.tokens.cache.read + input.tokens.cache.write

    const maxOutput = ProviderTransform.maxOutputTokens(input.model)
    const reserved = config.compaction?.reserved ?? COMPACTION_BUFFER
    const headroom = Math.max(reserved, maxOutput)
    const base = input.model.limit.input ?? context
    if (base <= headroom) return false
    const estimated = input.estimatedTokens ?? 0
    const adjusted = estimated > 0 ? count + Math.ceil(estimated / contextSafetyFraction(config)) : count
    const threshold = overflowThreshold({ base, headroom, fraction: 1 })
    return adjusted >= threshold
  }
  // altimate_change end

  export const PRUNE_MINIMUM = 20_000
  export const PRUNE_PROTECT = 40_000

  const PRUNE_PROTECTED_TOOLS = ["skill"]

  // altimate_change start — upstream_fix: restore tail-preserving compaction selection
  const DEFAULT_TAIL_TURNS = 2
  const MIN_PRESERVE_RECENT_TOKENS = 2_000
  const MAX_PRESERVE_RECENT_TOKENS = 8_000

  type ConfigInfo = Awaited<ReturnType<typeof Config.get>>

  type Turn = {
    start: number
    end: number
    id: MessageID
  }

  type Tail = {
    start: number
    id: MessageID
  }

  type CompletedCompaction = {
    userIndex: number
    assistantIndex: number
  }

  function completedCompactions(messages: MessageV2.WithParts[]) {
    const users = new Map<MessageID, number>()
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i]
      if (msg.info.role !== "user") continue
      if (!msg.parts.some((part) => part.type === "compaction")) continue
      users.set(msg.info.id, i)
    }

    return messages.flatMap((msg, assistantIndex): CompletedCompaction[] => {
      if (msg.info.role !== "assistant") return []
      if (!msg.info.summary || !msg.info.finish || msg.info.error) return []
      const userIndex = users.get(msg.info.parentID)
      if (userIndex === undefined) return []
      return [{ userIndex, assistantIndex }]
    })
  }

  // Retained post-compaction content (verbatim tail + state ledger) may never
  // by itself approach the overflow trigger: on small-window models a tail
  // sized from the raw limit could exceed the threshold alone, so every
  // compaction immediately re-triggered (per-turn summarization churn). Cap
  // tail + ledger at this fraction of the trigger threshold.
  const MAX_RETAINED_THRESHOLD_FRACTION = 0.5

  /** Ledger/carry budget admitted by the same retention ceiling used for the tail. */
  export function effectiveLedgerBudget(input: { cfg: ConfigInfo; model: Provider.Model }) {
    const enabled = input.cfg.compaction?.state_ledger !== false || input.cfg.compaction?.summary_carry !== false
    if (!enabled) return 0
    const configured = Math.max(0, input.cfg.compaction?.ledger_max_tokens ?? LEDGER_MAX_TOKENS)
    const context = input.model.limit.context
    if (context === 0) return configured
    const maxOutput = ProviderTransform.maxOutputTokens(input.model)
    const headroom = Math.max(input.cfg.compaction?.reserved ?? COMPACTION_BUFFER, maxOutput)
    const base = input.model.limit.input ?? context
    if (base <= headroom) return 0
    const threshold = overflowThreshold({
      base,
      headroom,
      fraction: contextSafetyFraction(input.cfg),
    })
    return Math.min(configured, Math.max(0, Math.floor(threshold * MAX_RETAINED_THRESHOLD_FRACTION)))
  }

  export function preserveRecentBudget(input: { cfg: ConfigInfo; model: Provider.Model }) {
    const context = input.model.limit.context
    if (context === 0) return 0

    // Accept the V2 retained-tail name directly as well as the legacy V1 field.
    // The main config path currently migrates V1, but callers supplying an
    // already-V2 object must not silently lose keep.tokens.
    const compaction = input.cfg.compaction as
      | (NonNullable<ConfigInfo["compaction"]> & { keep?: { tokens?: number } })
      | undefined
    const maxOutput = ProviderTransform.maxOutputTokens(input.model)
    const reserved = compaction?.reserved ?? Math.min(COMPACTION_BUFFER, maxOutput)
    const usable = input.model.limit.input
      ? Math.max(0, input.model.limit.input - reserved)
      : Math.max(0, context - maxOutput)
    const candidate =
      compaction?.keep?.tokens ??
      compaction?.preserve_recent_tokens ??
      Math.min(MAX_PRESERVE_RECENT_TOKENS, Math.max(MIN_PRESERVE_RECENT_TOKENS, Math.floor(usable * 0.25)))
    // Clamp (applies to explicit config too — the no-churn invariant is
    // unconditional): tail budget + ledger budget <= fraction of the trigger.
    const triggerHeadroom = Math.max(compaction?.reserved ?? COMPACTION_BUFFER, maxOutput)
    const base = input.model.limit.input ?? context
    if (base <= triggerHeadroom) return candidate // compaction disabled entirely; no trigger to protect
    const threshold = overflowThreshold({
      base,
      headroom: triggerHeadroom,
      fraction: contextSafetyFraction(input.cfg),
    })
    // altimate_change start — reserve the ledger budget only when a ledger or
    // carry can actually be emitted. With both features off the reservation was
    // still taken out of the tail budget, and a large `ledger_max_tokens` could
    // drive the retained tail to zero for text that is never rendered.
    const ledgerMax = effectiveLedgerBudget(input)
    // altimate_change end
    const retainCap = Math.max(0, Math.floor(threshold * MAX_RETAINED_THRESHOLD_FRACTION) - ledgerMax)
    return Math.min(candidate, retainCap)
  }

  function turns(messages: MessageV2.WithParts[]) {
    const result: Turn[] = []
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i]
      if (msg.info.role !== "user") continue
      if (msg.parts.some((part) => part.type === "compaction")) continue
      result.push({
        start: i,
        end: messages.length,
        id: msg.info.id,
      })
    }
    for (let i = 0; i < result.length - 1; i++) {
      result[i].end = result[i + 1].start
    }
    return result
  }

  async function estimate(input: { messages: MessageV2.WithParts[]; model: Provider.Model }) {
    const msgs = await MessageV2.toModelMessages(input.messages, input.model, { stripMedia: true })
    return Token.estimate(JSON.stringify(msgs))
  }

  async function splitTurn(input: {
    messages: MessageV2.WithParts[]
    turn: Turn
    model: Provider.Model
    budget: number
  }) {
    if (input.budget <= 0) return undefined
    if (input.turn.end - input.turn.start <= 1) return undefined
    for (let start = input.turn.start + 1; start < input.turn.end; start++) {
      const size = await estimate({
        messages: input.messages.slice(start, input.turn.end),
        model: input.model,
      })
      if (size > input.budget) continue
      return {
        start,
        id: input.messages[start]!.info.id,
      } satisfies Tail
    }
    return undefined
  }

  // altimate_change start — head-truncation fallback for un-compactable sessions
  // A session can overflow so far past the window (huge tool result landing in
  // one turn) that the summarization request itself no longer fits, which used
  // to terminate the session with "too large to compact". Summarizing a
  // truncated head is lossy; killing the session loses everything.
  export async function fitHead(input: {
    head: MessageV2.WithParts[]
    model: Provider.Model
    fraction?: number
    /** Estimated tokens for the assembled summarizer prompt, system text, and request framing. */
    overheadTokens?: number
  }) {
    const context = input.model.limit.context
    if (context === 0) return { head: input.head, dropped: 0 }
    const maxOutput = ProviderTransform.maxOutputTokens(input.model)
    const base = input.model.limit.input ?? context
    // The summarization-request budget derives from the SAME safety-fraction
    // helper as the overflow trigger — Token.estimate undercounts dense
    // code/tool output, and a fallback sized against the raw limit can itself
    // overflow under that estimator error. Callers assembling a real summary
    // request pass its measured overhead; 2k remains a conservative default for
    // direct/test callers.
    const fraction = input.fraction ?? contextSafetyFraction()
    const overheadTokens = input.overheadTokens ?? 2_000
    const budget = Math.max(0, effectiveContextLimit(base, fraction) - maxOutput - overheadTokens)
    let head = input.head
    let dropped = 0
    // A non-positive history budget is the most constrained case, not a reason
    // to return every message. The boundary-aware loop below safely reduces a
    // multi-turn head to its newest user-led turn; a single-turn head still
    // fails closed rather than becoming assistant/tool-led.
    while (head.length > 1 && (await estimate({ messages: head, model: input.model })) > budget) {
      const step = Math.max(1, Math.floor(head.length / 8))
      // Round the cut forward to the next turn boundary: a head that starts
      // mid-turn (assistant/tool messages with no leading user turn) is
      // rejected by providers with a 400, defeating the fallback entirely.
      let cut = step
      while (cut < head.length && head[cut]!.info.role !== "user") cut++
      // No user boundary to cut at: fail closed with the current (still
      // user-leading) head rather than slice mid-turn — an assistant/tool-leading
      // head is rejected by providers with a 400, defeating the fallback.
      if (cut >= head.length) break
      head = head.slice(cut)
      dropped += cut
    }
    return { head, dropped }
  }
  // altimate_change end

  async function select(input: { messages: MessageV2.WithParts[]; cfg: ConfigInfo; model: Provider.Model }) {
    const compaction = input.cfg.compaction as
      | (NonNullable<ConfigInfo["compaction"]> & { keep?: { turns?: number } })
      | undefined
    const limit = compaction?.keep?.turns ?? compaction?.tail_turns ?? DEFAULT_TAIL_TURNS
    if (limit <= 0) return { head: input.messages, tail_start_id: undefined }
    const budget = preserveRecentBudget({ cfg: input.cfg, model: input.model })
    const all = turns(input.messages)
    if (!all.length) return { head: input.messages, tail_start_id: undefined }
    const recent = all.slice(-limit)
    const sizes = []
    for (const turn of recent) {
      sizes.push(
        await estimate({
          messages: input.messages.slice(turn.start, turn.end),
          model: input.model,
        }),
      )
    }

    let total = 0
    let keep: Tail | undefined
    for (let i = recent.length - 1; i >= 0; i--) {
      const turn = recent[i]!
      const size = sizes[i]!
      if (total + size <= budget) {
        total += size
        keep = { start: turn.start, id: turn.id }
        continue
      }
      const remaining = budget - total
      const split = await splitTurn({
        messages: input.messages,
        turn,
        model: input.model,
        budget: remaining,
      })
      if (split) keep = split
      else if (!keep) log.info("tail fallback", { budget, size, total })
      break
    }

    if (!keep || keep.start === 0) return { head: input.messages, tail_start_id: undefined }
    return {
      head: input.messages.slice(0, keep.start),
      tail_start_id: keep.id,
    }
  }

  async function selectCurrentTailStart(input: {
    sessionID: SessionID
    model: { providerID: ProviderID; modelID: ModelID }
  }) {
    try {
      const cfg = await Config.get()
      const model = await Provider.getModel(input.model.providerID, input.model.modelID)
      const messages = MessageV2.filterCompacted(MessageV2.stream(input.sessionID))
      const prior = completedCompactions(messages)
      const hidden = new Set(prior.flatMap((item) => [item.userIndex, item.assistantIndex]))
      const selected = await select({
        messages: messages.filter((_, index) => !hidden.has(index)),
        cfg,
        model,
      })
      return selected.tail_start_id
    } catch (e) {
      log.warn("tail selection failed", { error: e instanceof Error ? e.message : String(e) })
      return undefined
    }
  }
  // altimate_change end

  // goes backwards through parts until there are 40_000 tokens worth of tool
  // calls. then erases output of previous tool calls. idea is to throw away old
  // tool calls that are no longer relevant.
  export async function prune(input: { sessionID: SessionID }) {
    const config = await Config.get()
    if (config.compaction?.prune === false) return
    log.info("pruning")
    const msgs = await Session.messages({ sessionID: input.sessionID })
    let total = 0
    let pruned = 0
    const toPrune = []
    let turns = 0

    loop: for (let msgIndex = msgs.length - 1; msgIndex >= 0; msgIndex--) {
      const msg = msgs[msgIndex]
      if (msg.info.role === "user") turns++
      if (turns < 2) continue
      if (msg.info.role === "assistant" && msg.info.summary) break loop
      for (let partIndex = msg.parts.length - 1; partIndex >= 0; partIndex--) {
        const part = msg.parts[partIndex]
        if (part.type === "tool")
          if (part.state.status === "completed") {
            if (PRUNE_PROTECTED_TOOLS.includes(part.tool)) continue

            if (part.state.time.compacted) break loop
            const estimate = Token.estimate(part.state.output)
            total += estimate
            if (total > PRUNE_PROTECT) {
              pruned += estimate
              toPrune.push(part)
            }
          }
      }
    }
    log.info("found", { pruned, total })
    if (pruned > PRUNE_MINIMUM) {
      for (const part of toPrune) {
        if (part.state.status === "completed") {
          // altimate_change start — observation masks for pruned tool outputs
          const mask = createObservationMask(part)
          part.state.time.compacted = Date.now()
          part.state.metadata = {
            ...part.state.metadata,
            observation_mask: mask,
          }
          // altimate_change end
          await Session.updatePart(part)
        }
      }
      log.info("pruned", { count: toPrune.length })
      // altimate_change start — telemetry for pruning
      Telemetry.track({
        type: "tool_outputs_pruned",
        timestamp: Date.now(),
        session_id: input.sessionID,
        count: toPrune.length,
        tokens_pruned: pruned,
      })
      // altimate_change end
    }
  }

  // altimate_change start — post-compaction state ledger (5a),
  // append-only summary carry (5b), first-person summary reframe (5c).
  //
  // 5a: a corroborated-facts-only ledger appended to the synthetic
  // post-compaction continue message. Facts come from harness records:
  // write/edit/apply_patch completion events (path + event timestamp), the last N
  // tool calls with exit codes where recorded, and (altimate_change) per-step
  // workspace snapshot diffs, which list files changed during a step however they
  // were changed (bash, scripts, other processes). Snapshot entries are labelled as
  // such, capped so they cannot crowd out the rest, and never corroborate a carried
  // claim. Command-agnostic by design — no "build/test" classifier, no vertical
  // (dbt/warehouse) token matching. Shell changes in steps without a snapshot diff
  // are flagged as possible but unverified. The re-read directive is advisory and
  // mtime-anchored, never an absolute prohibition (the model's read-before-edit habit
  // is load-bearing, and external IDE edits can change disk mid-session).
  //
  // Thresholds are config-exposed (compaction.ledger_max_tokens / ledger_recent_calls).
  // Rationale: the 500-token cap (tail-truncate) keeps the ledger cheaper than the
  // duplicate re-reads it prevents (a single mid-size file re-read is ~1–3k tokens).
  // 10 recent calls covers several typical edit→verify cycles without dominating
  // the budget. Neither is fitted to any one workload.
  export const LEDGER_MAX_TOKENS = 500
  export const LEDGER_RECENT_CALLS = 10

  // Harness-corroborated write events: tools whose completion PROVES a file write.
  // Deliberately excludes bash — a shell write has no tool event; snapshot diffs
  // record it instead, as a `snapshot` entry (altimate_change).
  const LEDGER_WRITE_TOOLS = new Set(["write", "edit"])
  // altimate_change start — snapshot entries: per-step and overall caps on listed
  // paths, so one step that changes many files cannot fill the ledger budget.
  const LEDGER_SNAPSHOT = "snapshot"
  const LEDGER_SNAPSHOT_PER_STEP = 5
  const LEDGER_SNAPSHOT_MAX = 15
  // Collection keeps the newest LEDGER_SNAPSHOT_RETAIN snapshot-only paths, so
  // a long generator or formatter session cannot grow the ledger without bound.
  // Paths a write tool wrote are always kept: they corroborate carried claims.
  const LEDGER_SNAPSHOT_RETAIN = 200
  // At most this many existence checks per compaction; see `pruneMissing`.
  const LEDGER_EXISTS_CHECK_MAX = 64
  // altimate_change end
  const LEDGER_DETAIL_MAX = 100

  // A short acknowledgement can steer the live conversation but is not an
  // authoritative task specification worth pinning through compaction. Keep
  // this intentionally narrow: uncertain text remains task-bearing.
  export function isPinnableTaskText(value: string): boolean {
    const normalized = value
      .trim()
      .replace(/[.!?…]+$/u, "")
      .trim()
      .replace(/\s+/g, " ")
      .toLowerCase()
    if (!normalized) return false
    return !/^(?:yes|yep|yeah|ok|okay|sure|continue|proceed|go ahead|do it|looks good|sounds good|lgtm|approved|thanks|thank you)$/.test(
      normalized,
    )
  }

  export function hasPinnableTask(messages: MessageV2.WithParts[]): boolean {
    return messages.some((msg) => {
      if (msg.info.role !== "user" || msg.parts.some((part) => part.type === "compaction")) return false
      const text = msg.parts
        .filter((part): part is MessageV2.TextPart => part.type === "text" && part.synthetic !== true)
        .map((part) => part.text)
        .join("\n\n")
      return isPinnableTaskText(text)
    })
  }

  function shellSegmentBefore(value: string, end: number): string {
    let start = 0
    let quote: "'" | '"' | undefined
    let escaped = false
    for (let i = 0; i < end; i++) {
      const char = value[i]
      if (escaped) {
        escaped = false
        continue
      }
      if (char === "\\" && quote !== "'") {
        escaped = true
        continue
      }
      if (quote) {
        if (char === quote) quote = undefined
        continue
      }
      if (char === "'" || char === '"') {
        quote = char
        continue
      }
      if (char === ";" || char === "|" || char === "&" || char === "\n") start = i + 1
    }
    return value.slice(start, end)
  }

  /**
   * Ledger text is persisted into a later model prompt, so treat every tool
   * argument as sensitive. This intentionally over-redacts opaque credentials
   * and signed URL material; losing a diagnostic fragment is safer than
   * carrying a credential across compaction or provider changes.
   */
  const SENSITIVE_NAME =
    /(?:api[_-]?key|access[_-]?key|access[_-]?token|session[_-]?token|client[_-]?secret|private[_-]?key|(?:^|[_-])(?:key|token|secret|password|passwd|credential|signature|authorization|cookie)(?:$|[_-]))/i

  /** True when an argument NAME marks its value as a credential regardless of shape. */
  export function isSensitiveArgName(name: string): boolean {
    return SENSITIVE_NAME.test(name)
  }

  // altimate_change — the flag+value regex used both to redact `-u`/`--user`
  // below and (via redactLedgerDetail's raw-value precomputation) to locate
  // the same occurrences in the pre-mask text. Shared so the two passes stay
  // in lockstep by construction instead of by copy-pasted duplication.
  const USER_FLAG_RE =
    /(^|\s)(--user|-u)(?:(=|\s+)("[^"]*"|'[^']*'|[^\s,;]+)|([^\s,;]+))(?:(\s+)("[^"]*"|'[^']*'|[^\s,;]+))?/gi

  function isCurlContext(segment: string): boolean {
    // Windows invokes curl as `curl.exe`, and either platform may reach it
    // through a path such as /usr/bin/curl or a Windows System32 path.
    // Missing those spellings left the `-u` VALUE unredacted.
    return /(?:^|[\s/\\])curl(?:\.exe)?(?=\s|$)/i.test(segment)
  }

  export function redactLedgerDetail(value: string): string {
    const sensitiveName = SENSITIVE_NAME
    // altimate_change — keep the filesystem-path masking pass OFF here. Left
    // on, it collapses a path-qualified command like `/usr/bin/curl` down to
    // `<path>` before the curlContext lookback below ever runs, which both
    // destroys the write paths this ledger exists to report AND — the actual
    // security bug — erases the `curl` token the lookback needs, so a
    // path-qualified `curl -u user password` credential slips through
    // unredacted. Every other telemetry mask (api keys, bearer tokens,
    // emails, internal hosts, quote collapsing) still applies.
    let masked = Telemetry.maskString(value, { maskPaths: false })

    // altimate_change start — belt-and-suspenders curl detection. Derive
    // curlContext for each `-u`/`--user` occurrence from the RAW, pre-mask
    // `value` as well as from `masked`. maskPaths:false above is what keeps
    // the `curl` token intact today; this makes detection structurally
    // independent of that single flag, so a future masking rule that happens
    // to eat the command-name token can't quietly reopen this leak. The two
    // occurrence lists are correlated by ordinal position (same regex, same
    // match order); if a prior mask ever changes how many times the pattern
    // matches, this safely falls back to the masked-only signal — no worse
    // than before this change.
    const rawCurlByOrdinal = [...value.matchAll(USER_FLAG_RE)].map((m) =>
      isCurlContext(shellSegmentBefore(value, m.index + m[1].length)),
    )
    const maskedOccurrenceCount = [...masked.matchAll(USER_FLAG_RE)].length
    const ordinalsAligned = maskedOccurrenceCount === rawCurlByOrdinal.length
    let ordinal = 0
    // altimate_change end

    // `-u` is also a benign flag for commands such as `git push -u` and
    // `python -u`. Redact it as authentication only in the current curl shell
    // segment, or when the value itself has a user:password shape. Long
    // `--user` follows the same rule so task literals are not discarded merely
    // because an unrelated CLI chose that option name.
    masked = masked.replace(
      USER_FLAG_RE,
      (
        match,
        lead: string,
        flag: string,
        separator: string | undefined,
        separatedValue: string | undefined,
        attachedValue: string | undefined,
        followingSeparator: string | undefined,
        followingValue: string | undefined,
        offset: number,
        whole: string,
      ) => {
        // altimate_change — capture and advance the ordinal before any early
        // return so it always tracks this callback's position in `masked`'s
        // match sequence, matching how rawCurlByOrdinal was built.
        const currentOrdinal = ordinal++
        // Attached values are valid only for short `-u` (`-ualice:pass`).
        if (flag.toLowerCase() === "--user" && separator === undefined) return match
        const rawValue = (separatedValue ?? attachedValue ?? "").replace(/^["']|["']$/g, "")
        const maskedCurlContext = isCurlContext(shellSegmentBefore(whole, offset + lead.length))
        // altimate_change — OR in the raw-value signal (see block above).
        const curlContext =
          maskedCurlContext || (ordinalsAligned && (rawCurlByOrdinal[currentOrdinal] ?? false))
        // Outside a curl context a colon-shaped value is treated as
        // user:password. The ONE exemption is an explicitly recognized
        // all-numeric UID:GID pair (`docker run --user 1000:1000`), which is a
        // task detail the ledger exists to preserve. Exempting by "no
        // alphabetic character before the colon" instead would be wrong in the
        // leaking direction: a numeric username with a real password
        // (`--user 1234:secret`) is a credential and must still redact.
        const colonShaped = /^[^:/\s]+:[^/\s]+$/.test(rawValue)
        const uidGidPair = /^\d+:\d+$/.test(rawValue)
        const credentialShaped = colonShaped && !uidGidPair
        if (!curlContext && !credentialShaped) return match
        const rawFollowing = (followingValue ?? "").replace(/^["']|["']$/g, "")
        // curl accepts credentials as one `user:password` argument. Be
        // fail-safe for the common malformed two-token spelling (`-u user
        // password`) too, but preserve a following option or URL operand so a
        // normal `-u user https://host` invocation keeps its useful endpoint.
        const redactFollowing =
          curlContext &&
          !colonShaped &&
          rawFollowing.length > 0 &&
          !rawFollowing.startsWith("-") &&
          !URL.canParse(rawFollowing)
        return (
          `${lead}${flag}${separator ?? ""}<redacted>` +
          (followingValue === undefined
            ? ""
            : `${followingSeparator ?? ""}${redactFollowing ? "<redacted>" : followingValue}`)
        )
      },
    )

    // Strip URL userinfo and signed/query material before applying structural
    // command redaction. This works for HTTP-compatible and custom schemes.
    masked = masked.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s]+/gi, (raw) => {
      try {
        const url = new URL(raw)
        url.username = ""
        url.password = ""
        url.search = ""
        url.hash = ""
        return url.toString()
      } catch {
        return "<redacted-url>"
      }
    })

    // Match assignment and flag SHAPES first, then classify the complete name.
    // This catches provider-prefixed forms such as AWS_SECRET_ACCESS_KEY and
    // --aws-secret-access-key without turning ordinary words ending in "key"
    // (for example, "monkey") into secret names.
    masked = masked
      .replace(
        /\b([A-Za-z_][A-Za-z0-9_-]*)(\s*(?:=|:)\s*)(?:("[^"]*")|('[^']*')|([^\s,;]+))/g,
        (match, name: string, separator: string) =>
          sensitiveName.test(name) ? `${name}${separator}<redacted>` : match,
      )
      .replace(
        /(--[A-Za-z0-9_-]+)(=|\s+)(?:("[^"]*")|('[^']*')|([^\s,;]+))/g,
        (match, name: string, separator: string) =>
          sensitiveName.test(name.slice(2)) ? `${name}${separator}<redacted>` : match,
      )
      .replace(/\b(Bearer|Basic)\s+[^\s,;]+/gi, "$1 <redacted>")
      .replace(
        /\b(?:AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
        "<redacted>",
      )
      .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "<redacted>")

    // Header syntax is too permissive to identify a reliable shell-token end
    // after quote flattening. Once a sensitive header begins, drop the rest of
    // this diagnostic detail rather than risk retaining a short scheme tail,
    // another cookie field, or a following credential.
    return masked.replace(/\b((?:proxy-)?authorization|(?:set-)?cookie)\s*:[\s\S]*$/i, "$1: <redacted>")
  }

  export type LedgerWrite = {
    path: string
    mtime: number
    tool: string
    // altimate_change start — snapshot entries (`tool: "snapshot"`): the step
    // ordinal, whether that step ran bash, and whether a write tool wrote the path
    // earlier in the session (only that corroborates a carried claim).
    step?: number
    shell?: boolean
    toolWritten?: boolean
    // altimate_change end
  }
  export type LedgerCall = {
    tool: string
    detail: string
    exit?: number | null
    errored: boolean
  }
  // altimate_change start — `sawSnapshot`: some steps recorded snapshot diffs, so
  // their changes are in `writes`. `root`: the project root paths render against.
  // `snapshotOmitted`: snapshot-only file changes dropped past the retention cap.
  export type Ledger = {
    writes: LedgerWrite[]
    calls: LedgerCall[]
    sawBash: boolean
    sawSnapshot: boolean
    root?: string
    snapshotOmitted?: number
  }
  // altimate_change end

  function callDetail(input: Record<string, any> | null | undefined): string {
    if (!input || typeof input !== "object") return ""
    // Generic primary-argument pick — identical treatment for every tool.
    const candidate = input.command ?? input.filePath ?? input.path ?? input.pattern ?? ""
    const str = typeof candidate === "string" ? redactLedgerDetail(candidate.replace(/\s+/g, " ").trim()) : ""
    return str.length > LEDGER_DETAIL_MAX ? str.slice(0, LEDGER_DETAIL_MAX) + "…" : str
  }

  // altimate_change — output depends on the message list and, for sessions with
  // snapshot diffs, on which listed files still exist (`exists`).
  // altimate_change start — the ledger must be built from the UNFILTERED session
  // history. The compaction caller passes the compaction-FILTERED view, so from
  // the second compaction onward every tool event hidden by an earlier
  // compaction was already gone: the "session state ledger" forgot the files it
  // had recorded, precisely when cross-compaction fidelity matters most.
  // Fail-safe — a read failure falls back to the filtered view rather than
  // losing the ledger entirely.
  /** Full chronological history for the ledger; `fallback` on read failure. */
  export function ledgerHistory(sessionID: SessionID, fallback: MessageV2.WithParts[]): MessageV2.WithParts[] {
    try {
      // MessageV2.stream yields newest-first; buildLedger wants chronological.
      return [...MessageV2.stream(sessionID)].reverse()
    } catch (e) {
      log.warn("ledger history read failed, using filtered view", {
        sessionID,
        error: e instanceof Error ? e.message : String(e),
      })
      return fallback
    }
  }
  // altimate_change end

  function ledgerPathKey(value: string, root?: string): string {
    const normalized = path.normalize(value)
    return (root ? path.resolve(root, normalized) : normalized).replaceAll("\\", "/")
  }

  // altimate_change start — existence checks are async (`fs.stat`) and bounded,
  // so a session with many snapshot-listed files cannot stall the event loop.
  type LedgerExists = (file: string) => boolean | Promise<boolean>
  const fileExists: LedgerExists = (file) =>
    stat(file).then(
      () => true,
      () => false,
    )

  /**
   * Drop entries whose file is gone, checking only what the ledger can use:
   * tool-attributed entries (rendered and used for carry corroboration), newest
   * first, then snapshot entries in render order until each step's displayable
   * paths (LEDGER_SNAPSHOT_PER_STEP) and the overall LEDGER_SNAPSHOT_MAX are
   * confirmed. At most LEDGER_EXISTS_CHECK_MAX checks run; unchecked entries
   * stay (beyond the displayable set they only feed the "… and N more" counts).
   */
  async function pruneMissing(writes: Map<string, LedgerWrite>, exists: LedgerExists): Promise<void> {
    const ordered = [...writes.entries()].sort(([, a], [, b]) => b.mtime - a.mtime || a.path.localeCompare(b.path))
    let budget = LEDGER_EXISTS_CHECK_MAX
    const checked = new Set<string>()
    const attributed = ordered
      .filter(([, w]) => w.tool !== LEDGER_SNAPSHOT || w.toolWritten === true)
      .slice(0, budget)
      .map(([key]) => key)
    budget -= attributed.length
    const found = await Promise.all(attributed.map((key) => exists(key)))
    attributed.forEach((key, i) => {
      checked.add(key)
      if (!found[i]) writes.delete(key)
    })
    const steps = new Map<number, string[]>()
    for (const [key, w] of ordered) {
      if (w.tool !== LEDGER_SNAPSHOT) continue
      const group = steps.get(w.step ?? 0)
      if (group) group.push(key)
      else steps.set(w.step ?? 0, [key])
    }
    let shown = 0
    for (const group of steps.values()) {
      let kept = 0
      for (const key of group) {
        if (kept >= LEDGER_SNAPSHOT_PER_STEP || shown >= LEDGER_SNAPSHOT_MAX) break
        if (!checked.has(key)) {
          if (budget <= 0) return
          budget--
          checked.add(key)
          if (!(await exists(key))) {
            writes.delete(key)
            continue
          }
        }
        if (!writes.has(key)) continue
        kept++
        shown++
      }
      if (shown >= LEDGER_SNAPSHOT_MAX) return
    }
  }
  // altimate_change end

  export async function buildLedger(
    messages: MessageV2.WithParts[],
    root?: string,
    // altimate_change — injectable so unit tests need no real files
    exists: LedgerExists = fileExists,
  ): Promise<Ledger> {
    const writes = new Map<string, LedgerWrite>()
    const calls: LedgerCall[] = []
    let sawBash = false
    // altimate_change start — snapshot diffs record every file a step changed,
    // however it was changed (bash redirects, scripts, `sed -i`), which edit-tool
    // events alone miss. `evictable`: snapshot-only keys, oldest first, capped at
    // LEDGER_SNAPSHOT_RETAIN during collection.
    let sawSnapshot = false
    let step = 0
    const evictable = new Set<string>()
    let snapshotOmitted = 0
    // altimate_change end
    for (const msg of messages) {
      // altimate_change start — per-step state, reset at each step-start and patch part
      let toolWritten = new Set<string>()
      let stepBash = false
      let lastEnd: number | undefined
      // altimate_change end
      for (const part of msg.parts) {
        // altimate_change start — a step-start opens a new step: drop the previous
        // step's attribution state (a step's patch part follows its step-finish, so
        // resetting at step-finish would lose it). A patch part lists the files its
        // step changed. Files a write/edit tool wrote in this step keep that
        // attribution; files that no longer exist are swept after the loop.
        if (part.type === "step-start") {
          toolWritten = new Set()
          stepBash = false
          lastEnd = undefined
          continue
        }
        if (part.type === "patch") {
          sawSnapshot = true
          step++
          const time = msg.info.time as { created?: number; completed?: number } | undefined
          const at = lastEnd ?? time?.completed ?? time?.created ?? 0
          for (const file of part.files) {
            const key = ledgerPathKey(file, root)
            if (toolWritten.has(key)) continue
            const prior = writes.get(key)
            const attributed = prior !== undefined && (prior.tool !== LEDGER_SNAPSHOT || prior.toolWritten === true)
            writes.set(key, {
              path: file,
              mtime: at,
              tool: LEDGER_SNAPSHOT,
              step,
              shell: stepBash,
              toolWritten: attributed,
            })
            evictable.delete(key)
            if (attributed) continue
            evictable.add(key)
            if (evictable.size <= LEDGER_SNAPSHOT_RETAIN) continue
            const oldest = evictable.values().next().value as string
            evictable.delete(oldest)
            writes.delete(oldest)
            snapshotOmitted++
          }
          toolWritten = new Set()
          stepBash = false
          lastEnd = undefined
          continue
        }
        // altimate_change end
        if (part.type !== "tool") continue
        const state = part.state
        if (state.status !== "completed" && state.status !== "error") continue
        const errored = state.status === "error"
        const metadata: Record<string, any> = state.metadata ?? {}
        const exit = typeof metadata.exit === "number" || metadata.exit === null ? metadata.exit : undefined
        lastEnd = state.time.end // altimate_change — patch-part write time
        calls.push({ tool: part.tool, detail: callDetail(state.input), exit, errored })
        if (part.tool === "bash") {
          sawBash = true
          stepBash = true // altimate_change
        }
        if (errored) continue
        if (LEDGER_WRITE_TOOLS.has(part.tool)) {
          const filePath = typeof state.input?.filePath === "string" ? state.input.filePath : undefined
          // mtime = tool-event completion time, NOT an fs.stat — corroborated facts only.
          if (filePath) {
            writes.set(ledgerPathKey(filePath, root), { path: filePath, mtime: state.time.end, tool: part.tool })
            toolWritten.add(ledgerPathKey(filePath, root)) // altimate_change
            evictable.delete(ledgerPathKey(filePath, root)) // altimate_change
          }
        }
        if (part.tool === "apply_patch") {
          const files = Array.isArray(metadata.files) ? metadata.files : []
          for (const f of files) {
            const source = typeof f?.filePath === "string" ? f.filePath : undefined
            // A delete wrote nothing — recording it would advertise a file that
            // no longer exists as freshly written.
            if (f?.type === "delete") {
              if (source) writes.delete(ledgerPathKey(source, root))
              if (source) evictable.delete(ledgerPathKey(source, root)) // altimate_change
              continue
            }
            // On a move, `filePath` is the SOURCE and `movePath` is where the
            // content actually landed; the ledger must name the destination or
            // it sends the continuing agent back to the path that was removed.
            if (typeof f?.movePath === "string" && source) writes.delete(ledgerPathKey(source, root))
            if (typeof f?.movePath === "string" && source) evictable.delete(ledgerPathKey(source, root)) // altimate_change
            const target = typeof f?.movePath === "string" ? f.movePath : f?.filePath
            if (typeof target === "string") {
              writes.set(ledgerPathKey(target, root), {
                path: target,
                mtime: state.time.end,
                tool: "apply_patch",
              })
              toolWritten.add(ledgerPathKey(target, root)) // altimate_change
              evictable.delete(ledgerPathKey(target, root)) // altimate_change
            }
          }
        }
      }
    }
    // altimate_change start — with snapshot diffs, drop entries whose file is gone:
    // a shell rename lists only the new path, and a file written then deleted in
    // one step is skipped by the attribution check above. Bounded async checks.
    if (sawSnapshot) await pruneMissing(writes, exists)
    // altimate_change end
    return {
      writes: [...writes.values()].sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path)),
      calls,
      sawBash,
      // altimate_change start
      sawSnapshot,
      root: root ? ledgerPathKey(root) : undefined,
      ...(snapshotOmitted ? { snapshotOmitted } : {}),
      // altimate_change end
    }
  }

  /**
   * Render the ledger for the continue message. ≤ maxTokens, tail-truncated:
   * content is ordered by importance (verified writes → unverified-shell note →
   * advisory → recent calls newest-first) so truncation drops the oldest calls first.
   */
  // altimate_change start — snapshot entries, newest step first: at most
  // LEDGER_SNAPSHOT_PER_STEP paths per step and `limit` overall, with counts of
  // the rest, so a formatter or generator run cannot fill the ledger budget.
  function snapshotLines(
    entries: LedgerWrite[],
    limit: number,
    display: (w: LedgerWrite) => string,
    omitted = 0,
  ): string[] {
    const steps = new Map<number, LedgerWrite[]>()
    for (const w of entries) {
      const group = steps.get(w.step ?? 0)
      if (group) group.push(w)
      else steps.set(w.step ?? 0, [w])
    }
    const out: string[] = []
    let shown = 0
    let hiddenFiles = 0
    let hiddenSteps = 0
    for (const group of steps.values()) {
      const take = Math.min(group.length, LEDGER_SNAPSHOT_PER_STEP, limit - shown)
      if (take <= 0) {
        hiddenFiles += group.length
        hiddenSteps++
        continue
      }
      const at = new Date(group[0]!.mtime).toISOString()
      const how = group[0]!.shell ? "snapshot, via shell" : "snapshot"
      for (const w of group.slice(0, take)) out.push(`- ${display(w)} — changed during your step at ${at} (${how})`)
      shown += take
      if (group.length > take)
        out.push(`- … and ${group.length - take} more files changed during your step at ${at} (${how})`)
    }
    if (hiddenFiles)
      out.push(
        `- … and ${hiddenFiles} more files changed during ${hiddenSteps} earlier step${hiddenSteps === 1 ? "" : "s"} (snapshot)`,
      )
    if (omitted) out.push(`- … and ${omitted} older file changes not retained (snapshot)`)
    return out
  }
  // altimate_change end

  export function renderLedger(ledger: Ledger, opts?: { maxTokens?: number; recentCalls?: number }): string {
    const maxTokens = opts?.maxTokens ?? LEDGER_MAX_TOKENS
    const recentCalls = opts?.recentCalls ?? LEDGER_RECENT_CALLS
    if (!ledger.writes.length && !ledger.calls.length) return ""
    // altimate_change start — tool-written entries first, then capped snapshot
    // entries; paths inside the project root render relative to it.
    const root = ledger.root
    const display = (w: LedgerWrite) => {
      const key = ledgerPathKey(w.path, root)
      const rel = root ? path.posix.relative(root, key) : ""
      return redactLedgerDetail(
        rel && !rel.startsWith("../") && rel !== ".." && !path.posix.isAbsolute(rel) ? rel : w.path,
      )
    }
    const toolWrites = ledger.writes.filter((w) => w.tool !== LEDGER_SNAPSHOT)
    const snapshotWrites = ledger.writes.filter((w) => w.tool === LEDGER_SNAPSHOT)
    const compose = (snapshotLimit: number): { lines: string[]; callsAt: number } => {
      const lines: string[] = ["[Session state ledger — harness-recorded facts, generated automatically at compaction]"]
      if (toolWrites.length) {
        lines.push(
          root
            ? "Files you wrote this session (verified write/edit tool events; paths relative to the project root):"
            : "Files you wrote this session (verified write/edit tool events):",
        )
        for (const w of toolWrites) {
          lines.push(`- ${display(w)} — last written by you at ${new Date(w.mtime).toISOString()} via ${w.tool}`)
        }
      }
      if (snapshotWrites.length) {
        lines.push(
          "Files changed in the project during your steps (workspace snapshot diffs; may include changes by other processes such as IDE saves or formatters):",
        )
        lines.push(...snapshotLines(snapshotWrites, snapshotLimit, display, ledger.snapshotOmitted))
      }
      if (ledger.sawSnapshot && (ledger.sawBash || snapshotWrites.length)) {
        lines.push(
          "Workspace snapshot diffs list files changed during the steps that recorded one, including shell changes; they omit git-ignored files, files outside the project directory, and new files over 2 MB. Shell changes in steps without a snapshot diff are possible but unverified.",
        )
      } else if (ledger.sawBash) {
        lines.push(
          "Shell commands also ran this session; any file changes they made are possible but unverified (shell writes produce no edit event).",
        )
      }
      // altimate_change — the advisory covers write-tool entries only: a
      // snapshot entry may be an external change, which warrants a re-read.
      if (toolWrites.length)
        lines.push(
          snapshotWrites.length
            ? 'Advisory: the files marked "last written by you" were last written by you at the times shown — prefer this ledger over re-reading them; re-read a file only if a tool errored, you suspect external changes (e.g. IDE edits), or you are about to edit it. Snapshot-listed files may have been changed by another process.'
            : "Advisory: these files were last written by you at the times shown — prefer this ledger over re-reading them; re-read a file only if a tool errored, you suspect external changes (e.g. IDE edits), or you are about to edit it.",
        )
      const callsAt = lines.length
      // altimate_change start — `slice(-0)` is `slice(0)`, i.e. EVERY call, so a
      // configured `ledger_recent_calls: 0` (which the NonNegativeInt schema
      // accepts) rendered the entire call history instead of none.
      if (ledger.calls.length && recentCalls > 0) {
        const recent = ledger.calls.slice(-recentCalls).reverse()
        // altimate_change end
        lines.push(`Recent tool calls, newest first (last ${recent.length} of ${ledger.calls.length}):`)
        for (const c of recent) {
          const status = c.errored
            ? "errored"
            : c.exit === undefined
              ? "ok"
              : c.exit === null
                ? "exit ?"
                : `exit ${c.exit}`
          lines.push(`- ${c.tool} (${status})${c.detail ? ` — ${c.detail}` : ""}`)
        }
      }
      return { lines, callsAt }
    }
    // Fewer snapshot paths first: the note, advisory and recent calls outrank
    // a long list of snapshot-listed files.
    for (let limit = Math.min(LEDGER_SNAPSHOT_MAX, snapshotWrites.length); limit > 0; limit--) {
      const text = compose(limit).lines.join("\n")
      if (Token.estimate(text) <= maxTokens) return text
    }
    // Find the longest fitting prefix in O(n log n); repeatedly joining after
    // one pop made a many-file ledger quadratic on the recovery hot path.
    const fit = (lines: string[]) => {
      let low = 1
      let high = lines.length
      let best = 0
      while (low <= high) {
        const mid = Math.floor((low + high) / 2)
        if (Token.estimate(lines.slice(0, mid).join("\n")) <= maxTokens) {
          best = mid
          low = mid + 1
        } else high = mid - 1
      }
      return best
    }
    // Recent calls are the overflow: keep one snapshot filename and drop the
    // oldest calls, when everything before the calls still fits.
    if (snapshotWrites.length) {
      const one = compose(1)
      const best = fit(one.lines)
      if (best >= one.callsAt) return one.lines.slice(0, best).join("\n")
    }
    const { lines } = compose(0)
    // altimate_change end
    const best = fit(lines)
    // A bare header has no fact content and must not consume the configured cap.
    return best > 1 ? lines.slice(0, best).join("\n") : ""
  }

  // ── 5b: append-only summary carry ─────────────────────────────────────────
  // Previous round's Accomplished items are threaded into the next summarization
  // as anchors. An item carries as FACT ([verified]) only when a corroborating
  // ledger event exists (a write/edit event, or a zero-exit command naming the
  // artifact); otherwise it carries tagged "claimed, unverified". A naive carry
  // would REMEMBER invented deliverables (summaries can fabricate them) and
  // propagate them to every later summary and subagent.

  export type CarryStatus = "verified" | "claimed, unverified"
  export type CarryItem = { text: string; status: CarryStatus }

  const CARRY_TAG_RE = /^\[(verified|claimed, unverified)\]\s*(.*)$/i

  /** Extract bullet items under the "## Accomplished" heading of a summary. */
  export function extractAccomplished(summary: string): { text: string; priorStatus?: CarryStatus }[] {
    const out: { text: string; priorStatus?: CarryStatus }[] = []
    let inSection = false
    for (const raw of summary.split("\n")) {
      const line = raw.trim()
      if (/^#{1,6}\s/.test(line)) {
        inSection = /^#{1,6}\s*accomplished\b/i.test(line)
        continue
      }
      if (!inSection) continue
      const m = line.match(/^[-*]\s+(.*\S)\s*$/)
      if (!m) continue
      let text = m[1]!
      let priorStatus: CarryStatus | undefined
      const tag = text.match(CARRY_TAG_RE)
      if (tag) {
        priorStatus = tag[1]!.toLowerCase() as CarryStatus
        text = tag[2]!
      }
      if (text) out.push({ text, priorStatus })
    }
    return out
  }

  /** Path-like tokens (contain a dot or slash) — the artifact names a claim can be checked against. */
  function artifactTokens(text: string): string[] {
    // URLs and release identifiers are context, not filesystem evidence. If a
    // verified claim also mentions its docs URL or runtime version, treating
    // those tokens as artifacts makes the all-artifacts check demote the claim.
    const scrubbed = text.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s<>{}[\]"'`]+/gi, " ")
    return (scrubbed.match(/[A-Za-z0-9_@-]*[./][A-Za-z0-9_./-]+/g) ?? []).filter(
      (token) =>
        token.length >= 3 &&
        /[A-Za-z]/.test(token) &&
        !/^v?\d+(?:\.\d+)+(?:[-+][A-Za-z0-9.-]+)?$/i.test(token) &&
        !/@v?\d+(?:\.\d+)+(?:[-+][A-Za-z0-9.-]+)?$/i.test(token),
    )
  }

  function itemCorroborated(text: string, ledger: Ledger): boolean {
    const artifacts = artifactTokens(text)
    if (!artifacts.length) return false
    return artifacts.every((raw) => {
      // altimate_change start — a summary commonly writes a path as `./src/foo.ts`.
      // The leading `./` made the token look directory-qualified while matching
      // no ledger path, so a genuinely written artifact stayed unverified.
      const token = raw.startsWith("./") ? raw.slice(2) : raw
      // altimate_change end
      // Basename fallback only for a bare filename. A directory-qualified token
      // (`src/index.ts`) must match its own path — otherwise any unrelated
      // `test/index.ts` write corroborates it, and because carry status is
      // append-only that wrong [verified] fact survives every later compaction.
      const base = token.includes("/") ? "" : token
      for (const w of ledger.writes) {
        // altimate_change — a snapshot entry alone is not proof the agent wrote it
        if (w.tool === LEDGER_SNAPSHOT && !w.toolWritten) continue
        if (w.path === token || w.path.endsWith("/" + token)) return true
        if (base && w.path.split("/").pop() === base) return true
      }
      return false
    })
  }

  /**
   * Append-only status resolution: once [verified], always [verified] — the
   * corroborating event may have been compacted out of the retained window, so a
   * prior verified tag is preserved. Unverified claims may be promoted when
   * evidence appears, never silently demoted or dropped.
   */
  export function corroborateCarry(items: { text: string; priorStatus?: CarryStatus }[], ledger: Ledger): CarryItem[] {
    return items.map((item) => ({
      text: item.text,
      status:
        item.priorStatus === "verified" || itemCorroborated(item.text, ledger)
          ? "verified"
          : ("claimed, unverified" as const),
    }))
  }

  export function renderCarryAnchors(items: CarryItem[], maxTokens: number = LEDGER_MAX_TOKENS): string {
    if (!items.length) return ""
    const header = [
      "## Previous-summary anchors (append-only carry)",
      "Earlier compaction rounds recorded these Accomplished items. Carry EVERY item below into the new summary's Accomplished section with its tag verbatim, then append newly accomplished work after them:",
    ]
    const footer = [
      "Items tagged [claimed, unverified] had no corroborating write/edit tool event; keep the tag so later agents do not treat them as established fact. Never promote or remove a tag yourself.",
    ]
    let body = items.map((i) => `- [${i.status}] ${i.text}`)
    // Append-only carry grows monotonically; when over budget drop the OLDEST
    // items (front of the list) — the freshest anchors are the ones the next
    // round needs to not lose.
    while (body.length > 0 && Token.estimate([...header, ...body, ...footer].join("\n")) > maxTokens) {
      body = body.slice(1)
    }
    // Dropping the final oversized item preserves the item's integrity. A
    // truncated `[verified]` claim could point at the wrong artifact, while an
    // empty carry safely falls back to the fresh summary.
    if (!body.length) return ""
    const rendered = [...header, ...body, ...footer].join("\n")
    return Token.estimate(rendered) <= maxTokens ? rendered : ""
  }

  /** Most recent committed summary text, if any (assistant, summary, finished, no error). */
  export function latestSummaryText(messages: MessageV2.WithParts[]): string | undefined {
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i]!
      if (msg.info.role !== "assistant" || !msg.info.summary || !msg.info.finish || msg.info.error) continue
      const text = msg.parts
        .filter((p): p is MessageV2.TextPart => p.type === "text")
        .map((p) => p.text)
        .join("\n")
      return text.trim() ? text : undefined
    }
    return undefined
  }

  // ── 5c: first-person summary reframe — layered as an ADDITION to whatever
  // summary prompt is active (default or plugin-provided), never a replacement.
  export const FIRST_PERSON_REFRAME =
    'Additionally: write the summary in the first person, as your own working memory — you are summarizing YOUR OWN work in progress, and the agent reading it next is you, continuing the same task. Say "I edited…", "I verified…", "I still need to…" rather than describing the work as another agent\'s or the user\'s.'
  // altimate_change end

  // altimate_change start — compaction attempt tracking for loop protection
  const compactionAttempts = new Map<string, number>()
  // altimate_change end

  // altimate_change start — pin the original task
  // verbatim through compaction (budget math + livelock guard).
  //
  // Threshold rationale (config-exposed defaults, not fitted to any one workload):
  // - PIN_MAX_TOKENS 4096: task statements rarely exceed ~4k tokens; larger
  //   ones keep verbatim head+tail plus a contract card.
  // - PIN_WINDOW_FRACTION 0.175: the pin must stay a small minority of the
  //   post-overhead usable window so working context dominates.
  // - PIN_WORKING_SLACK 2000: hard invariant
  //   `pin + reserved + ≥2k working slack < compaction threshold`. A fixed 4k
  //   pin on a small window would otherwise produce a compaction livelock
  //   (fires, cannot reduce below threshold, re-fires). Shrink the pin, never
  //   violate the invariant.
  // - PIN_CARD_MAX_TOKENS 500: contract-card budget.
  export const PIN_MAX_TOKENS = 4_096
  export const PIN_WINDOW_FRACTION = 0.175
  export const PIN_WORKING_SLACK = 2_000
  export const PIN_CARD_MAX_TOKENS = 500

  const TASK_PIN_FRAME = {
    open: "<system-reminder>",
    description:
      "Original task — authoritative over any summary. The conversation above was compacted into a summary; the task below is the user's own instruction, reproduced verbatim. If the summary and this task conflict, this task wins.",
    close: "</system-reminder>",
  } as const

  // An interactive pin stays until the next compaction, so by then its request may be finished or replaced.
  const TASK_PIN_INTERACTIVE =
    "The user's last request before the conversation was compacted into a summary, reproduced verbatim. For what this request asked, rely on this text over the summary. It may already be finished: use the summary and the messages after it to tell, and do not redo finished work. Anything the user has asked for since then takes precedence over it."

  export function renderTaskPin(body: string, runMode: boolean): string {
    const description = runMode ? TASK_PIN_FRAME.description : TASK_PIN_INTERACTIVE
    return [TASK_PIN_FRAME.open, description, "", body, TASK_PIN_FRAME.close].join("\n")
  }

  /**
   * Run mode = the dedicated ALTIMATE_RUN_MODE marker (set by run.ts, never by
   * TUI/serve), with ALTIMATE_NON_INTERACTIVE=1 as a fallback signal for
   * headless drivers that predate the marker. An EXPLICITLY set run-mode value
   * always wins — a user exporting ALTIMATE_RUN_MODE=0 has opted out of
   * run-mode semantics and must not be flipped back by the legacy fallback;
   * the fallback applies only when the marker is undefined/blank.
   */
  export function resolvePinRunMode(env: Record<string, string | undefined> = globalThis.process.env): boolean {
    // A resumed run (`--continue` / `--session` / `--fork`, marked by run.ts)
    // carries earlier invocations' messages, so "first user message" is a
    // previous task, not this run's. Those sessions use interactive selection —
    // the latest substantive instruction — which is the request this invocation
    // actually supplied.
    if (env["ALTIMATE_RUN_RESUMED"] === "1") return false
    if (env["ALTIMATE_RUN_MODE"]?.trim()) return Flag.parseRunModeValue(env["ALTIMATE_RUN_MODE"])
    return env["ALTIMATE_NON_INTERACTIVE"] === "1"
  }

  /** Tokens available for the verbatim body after the fixed reminder frame. */
  export function taskPinBodyBudget(capTokens: number, runMode: boolean): number {
    return Math.max(0, capTokens - Token.estimate(renderTaskPin("", runMode)))
  }

  export function pinEnabled(cfg: ConfigInfo) {
    return cfg.compaction?.pin_task !== false
  }

  export function pinCardBudget(cfg: ConfigInfo) {
    return cfg.compaction?.pin_card_max_tokens ?? PIN_CARD_MAX_TOKENS
  }

  // Dynamic cap: min(pin_max_tokens, pin_window_fraction × post-overhead usable
  // window), clamped by the livelock invariant and any per-session livelock
  // halving. Returns 0 when no pin fits — the pin is then skipped entirely.
  export function pinBudget(input: { cfg: ConfigInfo; model: Provider.Model; sessionID?: string }): number {
    if (!pinEnabled(input.cfg)) return 0
    const context = input.model.limit.context
    if (context === 0) return 0
    const maxOutput = ProviderTransform.maxOutputTokens(input.model)
    const reserved = input.cfg.compaction?.reserved ?? COMPACTION_BUFFER
    const headroom = Math.max(reserved, maxOutput)
    const base = input.model.limit.input ?? context
    // The pin capacity derives from the shared overflowThreshold helper, at the
    // safety-fraction-scaled (estimate-domain) boundary: pin sizes are
    // Token.estimate values, so they are budgeted conservatively. This is always
    // <= the raw trigger isOverflow() compares provider-reported usage against,
    // so an admitted pin (plus reserved buffer and working slack) can never by
    // itself re-fire compaction immediately after a compaction.
    if (base <= headroom) return 0
    const threshold = overflowThreshold({ base, headroom, fraction: contextSafetyFraction(input.cfg) })
    if (threshold <= 0) return 0
    const maxTokens = input.cfg.compaction?.pin_max_tokens ?? PIN_MAX_TOKENS
    const fraction = input.cfg.compaction?.pin_window_fraction ?? PIN_WINDOW_FRACTION
    // Hard invariant: pin + ≥2k working slack < compaction threshold. The
    // threshold already excludes the reserved/headroom buffer (overflowThreshold
    // subtracts it from base), so subtracting `reserved` again here
    // double-counted it and silently zeroed the pin on smaller windows.
    const invariantCap = threshold - PIN_WORKING_SLACK
    const cap = Math.min(maxTokens, Math.floor(threshold * fraction), invariantCap)
    if (cap <= 0) return 0
    return Math.max(0, Math.floor(cap * pinScale(input.sessionID)))
  }

  // Livelock guard: two CONSECUTIVE auto-compactions that failed to get the
  // session below threshold halve the pin for the rest of the session (and
  // halve again on each further pair). "Failed to reduce below threshold" is
  // detected structurally: a new auto-compaction fires while at most one
  // finished non-summary assistant turn exists after the previous completed
  // summary — i.e. the session re-overflowed immediately.
  const pinState = new Map<string, { failures: number; scale: number }>()
  // altimate_change start — bound the map the way the starvation and nudge
  // stores added in this same change are bounded. Production never deleted an
  // entry (`resetPinState` is a test hook), so a long-lived server accumulated
  // one entry for every session that ever compacted. Least-recently-used is
  // evicted: an active long session must not lose its livelock state to churn
  // from short-lived ones. Losing an evicted entry is safe — the guard simply
  // restarts at scale 1 for that session.
  const MAX_PIN_STATE_SESSIONS = 128

  function pinStateBucket(sessionID: string): { failures: number; scale: number } {
    const existing = pinState.get(sessionID)
    if (existing) {
      // Refresh recency so Map iteration order tracks last access.
      pinState.delete(sessionID)
      pinState.set(sessionID, existing)
      return existing
    }
    if (pinState.size >= MAX_PIN_STATE_SESSIONS) {
      const oldest = pinState.keys().next().value
      if (oldest !== undefined) pinState.delete(oldest)
    }
    const fresh = { failures: 0, scale: 1 }
    pinState.set(sessionID, fresh)
    return fresh
  }
  // altimate_change end

  export function pinScale(sessionID?: string): number {
    if (!sessionID) return 1
    const state = pinState.get(sessionID)
    if (!state) return 1
    pinState.delete(sessionID)
    pinState.set(sessionID, state)
    return state.scale
  }

  /** Test hook: clear livelock state for one session, or all sessions. */
  export function resetPinState(sessionID?: string) {
    if (sessionID) pinState.delete(sessionID)
    else pinState.clear()
  }

  /** Called by the auto-overflow paths in prompt.ts BEFORE creating a new compaction. */
  export function notePinCompaction(sessionID: string, msgs: MessageV2.WithParts[]) {
    const state = pinStateBucket(sessionID)
    let lastSummary = -1
    for (let i = msgs.length - 1; i >= 0; i--) {
      const info = msgs[i].info
      if (info.role === "assistant" && info.summary && info.finish && !info.error) {
        lastSummary = i
        break
      }
    }
    let immediate = false
    if (lastSummary >= 0) {
      let finished = 0
      for (let i = lastSummary + 1; i < msgs.length; i++) {
        const info = msgs[i].info
        if (info.role === "assistant" && info.finish && !info.summary) finished++
      }
      immediate = finished <= 1
    }
    state.failures = immediate ? state.failures + 1 : 0
    if (state.failures >= 2) {
      state.scale /= 2
      state.failures = 0
      log.warn("task pin halved — consecutive compactions failed to reduce below threshold", {
        sessionID,
        scale: state.scale,
      })
    }
    pinState.set(sessionID, state)
  }

  // Summary-template line, layered as an ADDITION to the active summary prompt
  // (never a replacement — a plugin-supplied custom prompt REPLACES the
  // platform's preservation prompt, which is exactly the failure mode the plan
  // warns about; this constant is only ever appended).
  const PIN_SUMMARY_ADDITION =
    "Do NOT restate the original task requirements in the summary — the original task text is pinned separately and stays visible alongside this summary. If anything in this summary conflicts with the pinned original task, the pinned task is authoritative."

  // An interactive pin relies on the summary to tell whether its request is finished.
  const PIN_SUMMARY_ADDITION_INTERACTIVE =
    "Do NOT restate the requirements of the user's last request in the summary — its text is pinned separately and stays visible alongside this summary. Do state whether that request is finished, and what is left of it if not."

  export function pinSummaryAddition(runMode: boolean): string {
    return runMode ? PIN_SUMMARY_ADDITION : PIN_SUMMARY_ADDITION_INTERACTIVE
  }
  // altimate_change end

  // altimate_change start — the summary instruction when it follows the live chat
  const REUSED_REQUEST_ADDITION =
    "Summarize the conversation above. Do not continue the task or call tools. Reply only with the summary described below."
  // altimate_change end

  export async function process(input: {
    parentID: MessageID
    messages: MessageV2.WithParts[]
    sessionID: SessionID
    abort: AbortSignal
    auto: boolean
    overflow?: boolean
    // altimate_change start - let the prompt loop retain request-scoped answers across compaction
    onContinuation?: (messageID: MessageID) => void
    recoverCommittedAnswer?: boolean
    // altimate_change end
    // altimate_change start — keep nudge delivery scoped to the active prompt generation
    nudgeGeneration?: NudgeArbiter.Generation
    // altimate_change end
    // altimate_change start — the turn's workspace, for the summary's `generation` rows
    workspaceId?: number
    // altimate_change end
    // altimate_change start — optional one-pass history hydration from prompt loop
    unfilteredMessages?: MessageV2.WithParts[]
    // altimate_change end
    // altimate_change start — preserve request identity and trusted note ownership during replay.
    learnDelivery?: Pick<LessonDelivery, "requestParts">
    // altimate_change end
    // altimate_change start — the chat's last request, whose prefix the provider has cached
    chatRequest?: ChatRequest
    // altimate_change end
  }) {
    // altimate_change start — telemetry, attempt tracking, and circuit breaker
    const attempt = (compactionAttempts.get(input.sessionID) ?? 0) + 1
    compactionAttempts.set(input.sessionID, attempt)
    input.abort.addEventListener(
      "abort",
      () => {
        compactionAttempts.delete(input.sessionID)
      },
      { once: true },
    )
    Telemetry.track({
      type: "compaction_triggered",
      timestamp: Date.now(),
      session_id: input.sessionID,
      trigger: input.auto ? "overflow_detection" : "error_recovery",
      attempt,
    })
    if (attempt > 3) {
      // Returning undefined here made the prompt loop's `continue` re-enter
      // process() immediately (the pending compaction marker stays unresolved),
      // hot-spinning with a telemetry event per iteration. Throw a fatal error
      // so callers cannot report a clean stop; prompt-loop cleanup restores the
      // session to idle. Clear the counter so a later prompt gets a fresh
      // bounded set of attempts instead of tripping the breaker instantly.
      log.warn("compaction circuit breaker", { sessionID: input.sessionID, attempt })
      compactionAttempts.delete(input.sessionID)
      throw new NamedError.Unknown({
        message: `Compaction failed after ${attempt - 1} attempts; refusing to leave the session in an unresolved loop`,
      })
    }
    // altimate_change end
    const parent = input.messages.findLast((m) => m.info.id === input.parentID)
    if (!parent || parent.info.role !== "user") {
      // altimate_change — fail compaction with the intended validation error before model lookup.
      throw new Error(`Compaction parent must be a user message: ${input.parentID}`)
    }
    const userMessage = parent.info
    // altimate_change start — upstream_fix: restore tail-preserving compaction selection
    const compactionPart = parent.parts.find((part): part is MessageV2.CompactionPart => part.type === "compaction")
    // altimate_change end

    let messages = input.messages
    let replay: MessageV2.WithParts | undefined
    if (input.overflow) {
      const idx = input.messages.findIndex((m) => m.info.id === input.parentID)
      for (let i = idx - 1; i >= 0; i--) {
        const msg = input.messages[i]
        if (msg.info.role === "user" && !msg.parts.some((p) => p.type === "compaction")) {
          replay = msg
          messages = input.messages.slice(0, i)
          break
        }
      }
      const hasContent =
        replay && messages.some((m) => m.info.role === "user" && !m.parts.some((p) => p.type === "compaction"))
      if (!hasContent) {
        replay = undefined
        messages = input.messages
      }
    }

    const agent = await Agent.get("compaction")
    const model = agent.model
      ? // altimate_change start — re-brand core ProviderV2.ID/ModelV2.ID to fork ProviderID/ModelID
        await Provider.getModel(ProviderID.make(agent.model.providerID), ModelID.make(agent.model.modelID))
      : // altimate_change end
        await Provider.getModel(userMessage.model.providerID, userMessage.model.modelID)
    // altimate_change start — upstream_fix: the compaction agent may override its
    // own model (`agent.model` above), but pinBudget must be computed against the
    // SESSION's model — the pin is re-injected into the session's next turn, not
    // the compaction agent's. Reuse `model` when they're the same (the common,
    // no-override case) instead of resolving twice.
    const sessionModel = agent.model
      ? await Provider.getModel(userMessage.model.providerID, userMessage.model.modelID)
      : model
    // altimate_change end
    // altimate_change start — upstream_fix: restore tail-preserving compaction selection
    const cfg = await Config.get()
    // altimate_change start — state ledger + summary carry wiring
    const ledgerEnabled = cfg.compaction?.state_ledger !== false
    const carryEnabled = cfg.compaction?.summary_carry !== false
    const firstPersonEnabled = cfg.compaction?.summary_first_person !== false
    const ledgerMaxTokens = effectiveLedgerBudget({ cfg, model: sessionModel })
    const ledgerRecentCalls = cfg.compaction?.ledger_recent_calls ?? LEDGER_RECENT_CALLS
    // altimate_change start — the ledger must be built from the UNFILTERED
    // session history. `input.messages` is the compaction-filtered view, so on
    // the second and later compactions every tool event hidden by an earlier
    // compaction was already gone: the "session state ledger" forgot the files
    // it had recorded, precisely when cross-compaction fidelity matters most.
    // Reading the stream directly restores the full record. Fail-safe: a read
    // failure falls back to the filtered view rather than losing the ledger.
    const ledger: Ledger =
      ledgerEnabled || carryEnabled
        ? await buildLedger(
            input.unfilteredMessages ?? ledgerHistory(input.sessionID, input.messages),
            Instance.directory,
          )
        : { writes: [], calls: [], sawBash: false, sawSnapshot: false }
    // altimate_change end
    const history = compactionPart && messages.at(-1)?.info.id === input.parentID ? messages.slice(0, -1) : messages
    const prior = completedCompactions(history)
    const hidden = new Set(prior.flatMap((item) => [item.userIndex, item.assistantIndex]))
    const selected = await select({
      messages: history.filter((_, index) => !hidden.has(index)),
      cfg,
      // The retained tail and state ledger are re-injected into the SESSION
      // model's next request. Reserve and estimate both against that same model;
      // a compaction-agent model override may have a different context window.
      model: sessionModel,
    })
    // altimate_change end
    // altimate_change end
    const msg = (await Session.updateMessage({
      id: MessageID.ascending(),
      role: "assistant",
      parentID: input.parentID,
      sessionID: input.sessionID,
      mode: "compaction",
      agent: "compaction",
      variant: userMessage.variant,
      summary: true,
      path: {
        cwd: Instance.directory,
        root: Instance.worktree,
      },
      cost: 0,
      tokens: {
        output: 0,
        input: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      modelID: model.id,
      providerID: model.providerID,
      time: {
        created: Date.now(),
      },
    })) as MessageV2.Assistant
    // altimate_change start — a rejected summary attempt is followed by one with a clean processor
    const processorInput: Parameters<typeof SessionProcessor.create>[0] = {
      assistantMessage: msg,
      sessionID: input.sessionID,
      model,
      abort: input.abort,
      // altimate_change start — keep nudge delivery scoped to this prompt generation
      nudgeGeneration: input.nudgeGeneration,
      // altimate_change end
      // altimate_change start - the prompt owns the current request's committed answer
      recoverCommittedAnswer: input.recoverCommittedAnswer,
      // altimate_change end
      workspaceId: input.workspaceId, // altimate_change — the turn's workspace
    }
    let processor = SessionProcessor.create(processorInput)
    // altimate_change end
    // Allow plugins to inject context or replace compaction prompt
    const compacting = await Plugin.trigger(
      "experimental.session.compacting",
      { sessionID: input.sessionID },
      { context: [], prompt: undefined },
    )
    const defaultPrompt = `Provide a detailed prompt for continuing our conversation above.
Focus on information that would be helpful for continuing the conversation, including what we did, what we're doing, which files we're working on, and what we're going to do next.
The summary that you construct will be used so that another agent can read it and continue the work.

When constructing the summary, try to stick to this template:
---
## Goal

[What goal(s) is the user trying to accomplish?]

## Instructions

- [What important instructions did the user give you that are relevant]
- [If there is a plan or spec, include information about it so next agent can continue using it]

## Data Context (altimate_change start — data engineering context for compaction summaries)

- [What warehouse(s) or database(s) are we connected to?]
- [What schemas, tables, or columns were discovered or are relevant?]
- [What dbt models, sources, or tests are involved?]
- [Any lineage findings (upstream/downstream dependencies)?]
- [Any query patterns, anti-patterns, or optimization opportunities found?]
- [Skip this section entirely if the task is not data-engineering related]
(altimate_change end)

## Discoveries

[What notable things were learned during this conversation that would be useful for the next agent to know when continuing the work]

## Accomplished

[What work has been completed, what work is still in progress, and what work is left?]

## Relevant files / directories

[Construct a structured list of relevant files that have been read, edited, or created that pertain to the task at hand. If all the files in a directory are relevant, include the path to the directory.]
---`

    // altimate_change start — summary carry + first-person reframe: layered ADDITIONS to whichever
    // summary prompt is active (default or plugin-provided) — never a replacement.
    let promptText = compacting.prompt ?? [defaultPrompt, ...compacting.context].join("\n\n")
    if (carryEnabled) {
      const previousSummary = latestSummaryText(input.messages)
      if (previousSummary) {
        const anchors = renderCarryAnchors(
          corroborateCarry(extractAccomplished(previousSummary), ledger),
          ledgerMaxTokens,
        )
        if (anchors) promptText += "\n\n" + anchors
      }
    }
    if (firstPersonEnabled) promptText += "\n\n" + FIRST_PERSON_REFRAME
    // altimate_change end
    // altimate_change start — when task pinning is
    // active AND will actually fit a nonzero budget for the session's model,
    // tell the summarizer not to burn summary tokens restating the task (the
    // original task is pinned separately and re-injected after compaction).
    // pinEnabled(cfg) alone doesn't guarantee a pin: pinBudget can return 0 on a
    // small-window session, which would otherwise tell the summarizer to omit
    // the task while no pin exists to compensate. Layered as an ADDITION to
    // whichever summary prompt is active — never a replacement.
    const pinRunMode = resolvePinRunMode()
    const taskPinBudget = pinBudget({ cfg, model: sessionModel, sessionID: input.sessionID })
    // A newer request kept in the recent tail, or replayed after the summary, is the one an interactive pin selects.
    // The summarizer does not see it, so it would leave out an earlier request that nothing pins.
    const summarized = new Set(selected.head.map((message) => message.info.id))
    const newerRequestKept =
      !pinRunMode && hasPinnableTask(input.messages.filter((message) => !summarized.has(message.info.id)))
    if (
      !newerRequestKept &&
      pinEnabled(cfg) &&
      taskPinBodyBudget(taskPinBudget, pinRunMode) > 0 &&
      hasPinnableTask(input.unfilteredMessages ?? input.messages)
    )
      promptText += "\n\n" + pinSummaryAddition(pinRunMode)
    // altimate_change end
    // altimate_change start — measure the assembled summarizer request overhead
    const summaryPromptMessage = {
      role: "user" as const,
      content: [{ type: "text" as const, text: promptText }],
    }
    // Measure the actual assembled static request overhead. This includes a
    // plugin-supplied compaction prompt, carry anchors, the session/system
    // prompt, and the final user framing. Provider transforms may still add a
    // small amount of protocol metadata, so keep a bounded transport reserve.
    const summarizerOverheadTokens =
      Token.estimate(
        JSON.stringify({
          system: [
            ...(agent.prompt ? [agent.prompt] : SystemPrompt.provider(model)),
            ...(userMessage.system ? [userMessage.system] : []),
          ],
          messages: [summaryPromptMessage],
          tools: {},
          toolChoice: "none",
        }),
      ) + 512
    // altimate_change end
    // altimate_change start — summarizer integrity:
    // hoist the summarizer input so a failed attempt can be retried with identical
    // input, and pass an explicit toolChoice "none". Previously toolChoice was
    // undefined, which the AI SDK defaults to "auto" — models could spend the
    // summary step on a tool call and commit a summary with no text.
    const summarizerInput: LLM.StreamInput = {
      user: userMessage,
      agent,
      abort: input.abort,
      sessionID: input.sessionID,
      tools: {},
      system: [],
      toolChoice: "none" as const,
      messages: [
        // altimate_change start — upstream_fix: summarize only the selected head when preserving recent tail;
        // trim the head from the front when even the summarization request cannot fit the window
        ...(await MessageV2.toModelMessages(
          await (async () => {
            const fitted = await fitHead({
              head: selected.head,
              model,
              fraction: contextSafetyFraction(cfg),
              overheadTokens: summarizerOverheadTokens,
            })
            if (fitted.dropped > 0) {
              log.warn("compaction head truncated to fit window", {
                dropped: fitted.dropped,
                kept: fitted.head.length,
              })
              Telemetry.track({
                type: "compaction_head_truncated",
                timestamp: Date.now(),
                session_id: input.sessionID,
                dropped_messages: fitted.dropped,
                kept_messages: fitted.head.length,
              })
            }
            return fitted.head
          })(),
          model,
          { stripMedia: true },
        )),
        // altimate_change end
        summaryPromptMessage,
      ],
      model,
    }
    // A "continue" result was previously committed regardless of whether the
    // summary step produced any text — an empty summary erases history (the
    // post-compaction amnesia signature). Guard the commit: retry ONCE with
    // identical input, then stop with a recoverable cause for a committed answer
    // or mark the summary message as errored when there is no committed answer.
    const summaryHasText = () =>
      MessageV2.get({ sessionID: input.sessionID, messageID: msg.id }).parts.some(
        (part) => part.type === "text" && part.text.trim().length > 0,
      )
    // altimate_change start — ask for the summary at the end of the chat's own request when the provider has it cached
    const reusedRequest = input.overflow
      ? undefined
      : await CompactionReuse.summaryRequest({
          request: input.chatRequest,
          history: input.messages.filter((message) => message.info.id !== input.parentID),
          model,
          agent,
          messageID: msg.id,
          instruction: [agent.prompt, REUSED_REQUEST_ADDITION, promptText].filter(Boolean).join("\n\n"),
          safetyFraction: contextSafetyFraction(cfg),
          abort: input.abort,
        })
    let reusedError: unknown
    const reused =
      reusedRequest && (await processor.process({ ...reusedRequest, onError: (error) => void (reusedError = error) }))
    const summaryParts = () => MessageV2.get({ sessionID: input.sessionID, messageID: msg.id }).parts
    const keepReused =
      reused === "continue" &&
      !reusedError &&
      // Anything else is cut off, filtered, interrupted, or waiting for a tool; a dropped connection reads "other".
      processor.message.finish === "stop" &&
      summaryHasText() &&
      !summaryParts().some((part) => part.type === "tool")
    // Already reported by the first attempt; a second one would report it again.
    const cancelled = input.abort.aborted && processor.message.error !== undefined
    if (reused !== undefined && !keepReused) {
      log.warn("summary from the chat's request was unusable", {
        cancelled,
        sessionID: input.sessionID,
        result: reused,
        finish: processor.message.finish,
        error: reusedError,
      })
      // Reopen the stored message first: a finished summary without parts would hide the chat it replaced.
      processor.message.finish = undefined
      if (!cancelled) processor.message.error = undefined
      await Session.updateMessage(processor.message)
      for (const part of summaryParts()) {
        await Session.removePart({ sessionID: input.sessionID, messageID: msg.id, partID: part.id })
      }
      if (!cancelled) processor = SessionProcessor.create(processorInput)
    }
    let result =
      reused !== undefined && (keepReused || cancelled) ? reused : await processor.process(summarizerInput)
    // altimate_change end
    if (result === "continue" && !summaryHasText()) {
      log.warn("compaction summary empty, retrying once", { sessionID: input.sessionID })
      result = await processor.process(summarizerInput)
      if (result === "continue" && !summaryHasText()) {
        const error = new NamedError.Unknown({
          message: "Compaction summarizer produced no summary text after retry",
        }).toObject()
        if (input.recoverCommittedAnswer && !input.abort.aborted) {
          processor.message.metadata = {
            ...processor.message.metadata,
            answer_commit_echo_error: error,
          }
        } else {
          processor.message.error = error
          processor.message.finish = "error"
        }
        await Session.updateMessage(processor.message)
        result = "stop"
      }
    }
    // altimate_change end

    // altimate_change start - exit without a fatal summary or continuation before the prompt publishes the answer
    if (input.recoverCommittedAnswer && processor.message.metadata?.answer_commit_echo_error) {
      compactionAttempts.delete(input.sessionID)
      return "stop"
    }
    // altimate_change end

    if (result === "compact") {
      processor.message.error = new MessageV2.ContextOverflowError({
        message: replay
          ? "Conversation history too large to compact - exceeds model context limit"
          : "Session too large to compact - context exceeds model limit even after stripping media",
      }).toObject()
      processor.message.finish = "error"
      await Session.updateMessage(processor.message)
      compactionAttempts.delete(input.sessionID) // altimate_change — cleanup on too-large-to-compact stop
      return "stop"
    }

    // altimate_change start — upstream_fix: stamp retained tail boundary on compaction marker
    if (compactionPart && selected.tail_start_id && compactionPart.tail_start_id !== selected.tail_start_id) {
      await Session.updatePart({
        ...compactionPart,
        tail_start_id: selected.tail_start_id,
      })
    }
    // altimate_change end

    if (result === "continue" && input.auto) {
      if (replay) {
        const original = replay.info as MessageV2.User
        const replayMsg = await Session.updateMessage({
          id: MessageID.ascending(),
          role: "user",
          sessionID: input.sessionID,
          time: { created: Date.now() },
          agent: original.agent,
          model: original.model,
          format: original.format,
          tools: original.tools,
          system: original.system,
          variant: original.variant,
        })
        // altimate_change start — the replayed prompt continues the compacted turn (client trace)
        TraceContext.inherit(replayMsg.id, input.parentID)
        // altimate_change end
        // altimate_change start — regenerate verified request notes instead of cloning them under untracked IDs.
        const requestParts = await input.learnDelivery?.requestParts(input.sessionID, original.id).catch((error) => {
          log.warn("learn replay request parts unavailable", { error })
          return []
        }) ?? []
        const owned = new Map(requestParts.map((part) => [part.id, part.text]))
        const replayParts = replay.parts.filter((part) => !(part.type === "text"
          && part.sessionID === input.sessionID && part.messageID === original.id && owned.get(part.id) === part.text))
        for (const part of replayParts) {
          if (part.type === "compaction") continue
          const replayPart =
            part.type === "file" && MessageV2.isMedia(part.mime)
              ? { type: "text" as const, text: `[Attached ${part.mime}: ${part.filename ?? "file"}]` }
              : part
          await Session.updatePart({
            ...replayPart,
            // altimate_change start — lets the task pin see that this request is still in view
            ...(replayPart.type === "text"
              ? {
                  metadata: {
                    ...("metadata" in replayPart ? replayPart.metadata : {}),
                    ...SessionReplay.metadata(replay),
                  },
                }
              : {}),
            // altimate_change end
            // altimate_change start — replay is the same request for lesson retrieval.
            ...(input.learnDelivery && replayPart.type === "text"
              ? {
                  metadata: {
                    ...("metadata" in replayPart ? replayPart.metadata : {}),
                    ...SessionReplay.metadata(replay),
                    learnOriginalMessage:
                      ("metadata" in replayPart ? replayPart.metadata?.learnOriginalMessage : undefined) ?? original.id,
                  },
                }
              : {}),
            // altimate_change end
            id: PartID.ascending(),
            messageID: replayMsg.id,
            sessionID: input.sessionID,
          })
        }
        // altimate_change end
        // altimate_change start — attachment-only replays also need a text metadata carrier for lesson retrieval.
        if (input.learnDelivery && !replayParts.some((part) =>
          part.type === "text" || (part.type === "file" && MessageV2.isMedia(part.mime)),
        )) {
          await Session.updatePart({
            type: "text",
            text: "",
            synthetic: true,
            ignored: true,
            metadata: { ...SessionReplay.metadata(replay), learnOriginalMessage: original.id },
            sessionID: input.sessionID,
            messageID: replayMsg.id,
            id: PartID.ascending(),
          })
        }
        // altimate_change end
        // altimate_change start - report the persisted replay's identity, independent of its part flags
        input.onContinuation?.(replayMsg.id)
        // altimate_change end
      } else {
        // altimate_change start — the continue message
        // carries the original format/tools/system/variant, exactly as the replay
        // branch above copies them from the original user message. Dropping them made
        // the first auto-compaction silently reset the session's tool allowlist,
        // custom system prompt, output format, and variant. The compaction marker
        // (this branch's userMessage) never carries these fields, so source them from
        // the most recent real (non-compaction) user message; no-op when never set.
        const substantiveUsers = messages.filter(
          (m) =>
            m.info.role === "user" &&
            !m.parts.some((p) => p.type === "compaction") &&
            m.parts.some((p) => !("synthetic" in p) || p.synthetic !== true),
        )
        const latestField = <K extends "format" | "tools" | "system" | "variant">(field: K) =>
          (
            substantiveUsers.findLast((m) => (m.info as MessageV2.User)[field] !== undefined)?.info as
              | MessageV2.User
              | undefined
          )?.[field]
        const continueMsg = await Session.updateMessage({
          id: MessageID.ascending(),
          role: "user",
          sessionID: input.sessionID,
          time: { created: Date.now() },
          agent: userMessage.agent,
          model: userMessage.model,
          format: latestField("format") ?? userMessage.format,
          tools: latestField("tools") ?? userMessage.tools,
          system: latestField("system") ?? userMessage.system,
          variant: latestField("variant") ?? userMessage.variant,
        })
        // The continue message carries the compacted turn on (client trace).
        TraceContext.inherit(continueMsg.id, input.parentID)
        // altimate_change end
        // altimate_change start — deterministic corroborated-facts-only
        // state ledger appended to the synthetic continue message (all-modes, compaction-gated).
        const ledgerText = ledgerEnabled
          ? renderLedger(ledger, { maxTokens: ledgerMaxTokens, recentCalls: ledgerRecentCalls })
          : ""
        // altimate_change end
        // altimate_change start — completion-aware termination path:
        // (b) the continue message carries the three-option completion-aware nudge
        //     (continue / ask for clarification / assert DONE), giving a finished
        //     session a termination path. Delivered via the NudgeArbiter (Global
        //     rule 5): this injection point registers its candidate and takes the
        //     single winner, so pending lower-precedence directives (starvation
        //     breaker, budget reminder) are consumed here and the injected turn
        //     never carries two system-authored directive blocks. The termination
        //     nudge has top precedence, so it always wins at this site.
        // (d) the overflow notice is mechanism-accurate — the old text falsely
        //     blamed "large media attachments" (see SessionTermination.OVERFLOW_NOTICE).
        let continuation =
          "Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed."
        if (Flag.ALTIMATE_RUN_MODE) {
          NudgeArbiter.register(
            input.sessionID,
            {
              source: "termination_challenge",
              kind: "completion_nudge",
              text: SessionTermination.COMPLETION_NUDGE,
            },
            input.nudgeGeneration,
          )
          continuation =
            NudgeArbiter.take(input.sessionID, input.nudgeGeneration)?.text ?? SessionTermination.COMPLETION_NUDGE
        }
        const text =
          (input.overflow ? SessionTermination.OVERFLOW_NOTICE + "\n\n" : "") +
          continuation +
          // altimate_change end
          // altimate_change start — state ledger
          (ledgerText ? "\n\n" + ledgerText : "")
        // altimate_change end
        await Session.updatePart({
          id: PartID.ascending(),
          messageID: continueMsg.id,
          sessionID: input.sessionID,
          type: "text",
          synthetic: true,
          text,
          time: {
            start: Date.now(),
            end: Date.now(),
          },
        })
        // altimate_change start - report the persisted continuation's identity
        input.onContinuation?.(continueMsg.id)
        // altimate_change end
      }
    }
    if (processor.message.error) {
      compactionAttempts.delete(input.sessionID) // altimate_change — cleanup on error
      return "stop"
    }
    Bus.publish(Event.Compacted, { sessionID: input.sessionID })
    compactionAttempts.delete(input.sessionID) // altimate_change — cleanup on success
    return "continue"
  }

  export const create = fn(
    z.object({
      sessionID: SessionID.zod,
      agent: z.string(),
      model: z.object({
        providerID: ProviderID.zod,
        modelID: ModelID.zod,
      }),
      auto: z.boolean(),
      overflow: z.boolean().optional(),
    }),
    async (input) => {
      // altimate_change start — upstream_fix: stamp retained tail boundary when creating compaction marker
      const tailStartID = await selectCurrentTailStart(input)
      // altimate_change end
      const msg = await Session.updateMessage({
        id: MessageID.ascending(),
        role: "user",
        model: input.model,
        sessionID: input.sessionID,
        agent: input.agent,
        time: {
          created: Date.now(),
        },
      })
      await Session.updatePart({
        id: PartID.ascending(),
        messageID: msg.id,
        sessionID: msg.sessionID,
        type: "compaction",
        auto: input.auto,
        overflow: input.overflow,
        // altimate_change start — upstream_fix: persist first retained tail message
        tail_start_id: tailStartID,
        // altimate_change end
      })
    },
  )

  // altimate_change start — Effect Context.Service facade so the upstream runtime
  // (app-runtime defaultLayer, httpapi node, session handler `yield* Service`) can
  // compose this module. Each method delegates to the existing namespace fns, which
  // self-manage Instance/Session state, so no dependency layers are required.
  export interface Interface {
    readonly create: (input: {
      sessionID: SessionID
      agent: string
      model: { providerID: ProviderID; modelID: ModelID }
      auto: boolean
      overflow?: boolean
    }) => Effect.Effect<void>
  }

  export class Service extends Context.Service<Service, Interface>()("@opencode/SessionCompaction") {}

  export const use = serviceUse(Service)

  export const layer = Layer.succeed(
    Service,
    Service.of({
      create: (input) => Effect.promise(() => create(input)),
    }),
  )

  export const defaultLayer = layer

  export const node = LayerNode.make(layer, [])
  // altimate_change end
}
