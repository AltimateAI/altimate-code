// altimate_change start — module-scope echo transport predicate
import { MessageV2, isEchoTransportError } from "./message-v2"
// altimate_change end
import { Log } from "@/util/log"
// altimate_change start — client trace propagation
import { TraceContext } from "@/altimate/observability/trace-context"
// altimate_change end
// altimate_change start — request-only run budget interruption
import { RunBudget } from "@/altimate/run-budget"
import { defer } from "@/util/defer"
// altimate_change end
import { Session } from "."
import { Agent } from "@/agent/agent"
import { Snapshot } from "@/snapshot"
import { SessionSummary } from "./summary"
import { Bus } from "@/bus"
import { SessionRetry } from "./retry"
import { SessionStatus } from "./status"
import { Plugin } from "@/plugin"
import type { Provider } from "@/provider/provider"
import { LLM } from "./llm"
import { Config } from "@/config/config"
// altimate_change start — recognize pre-send context budget refusals
import {
  isContextBudgetError,
  REQUEST_ESTIMATE_METADATA_KEY,
  REQUEST_MEDIA_METADATA_KEY,
  REQUEST_SHAPE_METADATA_KEY,
} from "@/provider/output-token-budget"
import { NamedError } from "@opencode-ai/util/error"
// altimate_change end
import { SessionCompaction } from "./compaction"
import { PermissionNext } from "@/permission/next"
import { Question } from "@/question"
import { PartID } from "./schema"
import type { SessionID, MessageID } from "./schema"
// altimate_change start — import Telemetry for per-generation token tracking
import { Telemetry } from "@/altimate/telemetry"
// altimate_change end
// altimate_change start — write-starvation breaker + loop detection (fork-only
// modules) and the run-mode flag that gates armed behavior.
import { SessionStarvation } from "./starvation"
import { NudgeArbiter } from "./nudge"
// completion-token contract for the explicit-DONE stop path
import { SessionTermination } from "./termination"
import { Flag } from "@/flag/flag"
// altimate_change end
// altimate_change start — per-tool-result dispatch cap (fork-only module)
import { ToolResultCap } from "./tool-result-cap"
// altimate_change end
// altimate_change start — Effect Context.Service facade so the upstream Effect runtime
// (app-runtime AppLayer + httpapi server LayerNode list) can compose SessionProcessor as
// a Service. The fork keeps the imperative `create()` namespace function below; this is a
// thin delegating facade that preserves behavior exactly.
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Context, Effect, Layer } from "effect"
import { isDeepStrictEqual } from "node:util"
// altimate_change end
// altimate_change start — upstream_fix: cancel stalled provider reads independently of transport events
import { abortableStream } from "./abortable-stream"
// altimate_change end
// altimate_change start — upstream_fix: preserve child findings even when parent cancellation wins the tool-result race
import { interruptedTaskOutput } from "./task-output"

async function interruptedToolPart(part: MessageV2.ToolPart, capTokens: number): Promise<MessageV2.ToolPart> {
  const state = part.state
  if (state.status !== "running" && state.status !== "pending") return part
  const metadata = state.status === "running"
    ? ToolResultCap.capInterruptedMetadata(state.metadata, capTokens)
    : { interrupted: true }
  const time = { start: state.status === "running" ? state.time.start : Date.now(), end: Date.now() }
  if (
    part.tool === "task" && state.status === "running" &&
    typeof state.metadata?.sessionId === "string" && typeof state.metadata.messageID === "string"
  ) {
    const output = await interruptedTaskOutput(
      state.metadata.sessionId as SessionID,
      state.metadata.messageID as MessageID,
    )
    if (output) return {
      ...part,
      state: {
        status: "completed",
        input: state.input,
        title: state.title ?? part.tool,
        output: ToolResultCap.apply(output, capTokens).content,
        metadata,
        time,
      },
    }
  }
  return { ...part, state: { ...state, status: "error", error: "Tool execution aborted", metadata, time } }
}
// altimate_change end

// altimate_change start — track each directive once across a pre-send refusal and retry
const trackedDirectives = new WeakSet<NudgeArbiter.Directive>()
// altimate_change end

export namespace SessionProcessor {
  const DOOM_LOOP_THRESHOLD = 3
  // altimate_change start — per-tool repeat threshold to catch varied-input loops (e.g. todowrite 2,080x)
  // Legitimate tool use rarely exceeds 20-25 calls per tool per session.
  // 30 catches pathological patterns while avoiding false positives for power users.
  const TOOL_REPEAT_THRESHOLD = 30
  // altimate_change end
  const log = Log.create({ service: "session.processor" })

  export type Info = Awaited<ReturnType<typeof create>>
  export type Result = Awaited<ReturnType<Info["process"]>>

  // altimate_change start — per-processor tool-call id coercer. Malformed
  // (non-string) ids from OpenAI-compatible servers are regenerated deterministically
  // via MessageV2.sanitizeToolCallID; the raw→sanitized alias map (keyed on the JSON
  // form) makes the propagation to paired tool-result/tool-error events atomic — even
  // when the provider flips the value's type mid-pair (numeric call id, string result
  // id), both halves resolve to the SAME sanitized id. A regenerated call id with an
  // un-regenerated result id would 400 every subsequent provider request.
  // Exported as a factory so the ingestion half is unit-testable against the replay
  // half in message-v2.ts (they must produce identical output for a pair).
  // The alias table is a Map, never a plain object: adversarial ids like
  // "__proto__"/"constructor"/"toString" hit inherited Object.prototype members
  // on a plain-object index and return non-strings as the "sanitized id",
  // erroring the stream loop. `salt` (per processor/step) keeps regenerated
  // ids for empty/duplicate malformed raw values from colliding across steps.
  // altimate_change start — the step-finish outcome ordering, extracted so the
  // production path and its unit gate share ONE implementation. The previous
  // test re-implemented this ladder locally, so it stayed green no matter how
  // processor.ts changed — false confidence on the termination ordering three
  // benchmark runs depend on.
  //
  // Ordering rationale (unchanged):
  //  1. An errorless turn that asserts completion terminates EVEN under
  //     overflow. Returning "compact" there is the termination-impossibility
  //     triangle: the finished session gets summarized and the post-compaction
  //     continue message breeds further turns.
  //  2. Terminal outcomes (blocked / errored / doom-loop stop) must actually
  //     stop; returning "compact" first made them no-ops under overflow.
  //  3. Deferring compaction is safe in every mode — prompt.ts's pre-dispatch
  //     overflow check compacts before the next request is sent.
  export type FinishOutcome = "stop" | "compact" | "continue"

  export function resolveFinishOutcome(state: {
    needsCompaction: boolean
    /** errorless turn that finished with "stop" AND asserted completion; never the summarizer. */
    explicitDone: boolean
    blocked: boolean
    error: boolean
    starvationStop: boolean
  }): FinishOutcome {
    if (state.needsCompaction && state.explicitDone) return "stop"
    if (state.blocked) return "stop"
    if (state.error) return "stop"
    if (state.starvationStop) return "stop"
    if (state.needsCompaction) return "compact"
    return "continue"
  }
  // altimate_change end

  // altimate_change start — a MessageAbortedError raised after the session's
  // own abort signal fired is a requested cancellation (Stop/Esc, dispose,
  // harness challenge abort), already recorded as the session's "aborted"
  // outcome; it is not a CLI failure. An abort the session did not request
  // (signal not aborted) is unexpected and is still reported.
  /** @internal Exported for focused telemetry tests. */
  export function shouldTrackStreamingError(error: unknown, sessionAborted: boolean): boolean {
    return !(sessionAborted && MessageV2.AbortedError.isInstance(error))
  }
  // altimate_change end

  // A provider may repeat one malformed raw tool-call id for concurrent calls.
  // FIFO is correct only when those calls settle in start order; use the
  // tool-name/input identity carried by execution and result events to select
  // the one unambiguous running part. Returning undefined is deliberate:
  // silently attaching an output to the wrong call corrupts the transcript.
  export type ToolCallIdentity = { toolName?: string; input?: unknown }
  export type ToolExecution = { raw: unknown; occurrence: number }

  /** @internal Exported for focused pairing tests. */
  export function matchToolCallID(
    candidates: readonly string[],
    identity: ToolCallIdentity,
    parts: ReadonlyMap<string, MessageV2.ToolPart>,
  ): string | undefined {
    if (candidates.length <= 1) return candidates[0]
    const matches = candidates.filter((id) => {
      const part = parts.get(id)
      if (!part || part.state.status !== "running") return false
      if (identity.toolName !== undefined && part.tool !== identity.toolName) return false
      return identity.input === undefined || isDeepStrictEqual(part.state.input, identity.input)
    })
    return matches.length === 1 ? matches[0] : undefined
  }

  export function createToolCallIDCoercer(salt?: string) {
    const aliases = new Map<string, string>()
    const owners = new Map<string, string>()
    const used = new Set<string>()
    const occurrences = new Map<string, number>()
    const allocated = new Map<string, string[]>()
    const started = new Map<string, string[]>()
    const awaitingResult = new Map<string, string[]>()
    const executionOccurrences = new Map<string, number>()
    const settledExecutions = new Map<string, number[]>()
    const keyOf = (raw: unknown) => (typeof raw === "string" ? raw : (JSON.stringify(raw) ?? String(raw)))
    const stable = (raw: unknown): string => {
      const key = keyOf(raw)
      const existing = aliases.get(key)
      if (existing !== undefined) return existing
      const base = MessageV2.sanitizeToolCallID(raw, salt)
      let sanitized = base
      for (
        let suffix = 1;
        (owners.has(sanitized) && owners.get(sanitized) !== key) ||
        (used.has(sanitized) && owners.get(sanitized) !== key);
        suffix++
      ) {
        sanitized = `${base}_${suffix}`
      }
      aliases.set(key, sanitized)
      owners.set(sanitized, key)
      return sanitized
    }
    const allocate = (raw: unknown) => {
      const key = keyOf(raw)
      const base = stable(raw)
      let occurrence = occurrences.get(key) ?? 0
      let candidate = occurrence === 0 ? base : `${base}_${occurrence}`
      while (used.has(candidate)) candidate = `${base}_${++occurrence}`
      occurrences.set(key, occurrence + 1)
      used.add(candidate)
      const ids = allocated.get(key) ?? []
      ids.push(candidate)
      allocated.set(key, ids)
      return candidate
    }
    const enqueue = (table: Map<string, string[]>, raw: unknown, value: string) => {
      const key = keyOf(raw)
      const queue = table.get(key) ?? []
      queue.push(value)
      table.set(key, queue)
    }
    const dequeue = (table: Map<string, string[]>, raw: unknown, expected?: string) => {
      const key = keyOf(raw)
      const queue = table.get(key)
      const value = (() => {
        if (!queue) return undefined
        if (expected === undefined) return queue.shift()
        const index = queue.indexOf(expected)
        if (index < 0) return undefined
        return queue.splice(index, 1)[0]
      })()
      if (queue?.length === 0) table.delete(key)
      return value
    }
    // The callable preserves the original stable raw→sanitized contract used
    // by replay tests. Phase methods add occurrence-aware FIFO pairing for a
    // provider that repeats the same malformed ID within one response.
    return Object.assign(stable, {
      start(raw: unknown) {
        const id = allocate(raw)
        enqueue(started, raw, id)
        return id
      },
      call(raw: unknown) {
        const id = dequeue(started, raw) ?? allocate(raw)
        enqueue(awaitingResult, raw, id)
        return id
      },
      result(raw: unknown, expected?: string) {
        return dequeue(awaitingResult, raw, expected) ?? expected ?? stable(raw)
      },
      peek(raw: unknown) {
        return awaitingResult.get(keyOf(raw))?.[0] ?? stable(raw)
      },
      pending(raw: unknown) {
        return [...(awaitingResult.get(keyOf(raw)) ?? [])]
      },
      beginExecution(raw: unknown): ToolExecution {
        const key = keyOf(raw)
        const occurrence = executionOccurrences.get(key) ?? 0
        executionOccurrences.set(key, occurrence + 1)
        return { raw, occurrence }
      },
      finishExecution(execution: ToolExecution) {
        const key = keyOf(execution.raw)
        const queue = settledExecutions.get(key) ?? []
        queue.push(execution.occurrence)
        settledExecutions.set(key, queue)
      },
      settled(raw: unknown) {
        const key = keyOf(raw)
        const queue = settledExecutions.get(key)
        const occurrence = queue?.shift()
        if (queue?.length === 0) settledExecutions.delete(key)
        if (occurrence === undefined) return undefined
        return allocated.get(key)?.[occurrence]
      },
      executionID(execution: ToolExecution) {
        return allocated.get(keyOf(execution.raw))?.[execution.occurrence]
      },
    })
  }
  // altimate_change end

  export function create(input: {
    assistantMessage: MessageV2.Assistant
    sessionID: SessionID
    model: Provider.Model
    abort: AbortSignal
    // altimate_change start — keep nudge delivery scoped to the active prompt generation
    nudgeGeneration?: NudgeArbiter.Generation
    // altimate_change end
    // altimate_change start - recover summarizer failures only when the prompt retains this request's committed answer
    recoverCommittedAnswer?: boolean
    // altimate_change end
    // altimate_change start — the turn's workspace, named on its `generation` rows like its other rows
    workspaceId?: number
    // altimate_change end
  }) {
    // altimate_change start — Map (not plain object) so adversarial ids can
    // never resolve to inherited Object.prototype members.
    const toolcalls = new Map<string, MessageV2.ToolPart>()
    // coerce malformed tool-call ids at ingestion; sanitized ids are used as
    // BOTH the persisted callID and the pairing key. Salted per processor so
    // regenerated ids for empty/duplicate raw values cannot collide across steps.
    const coerceToolCallID = createToolCallIDCoercer(input.assistantMessage.id)
    const consumeToolCallID = (raw: unknown, identity: ToolCallIdentity) => {
      // Local tool wrappers preserve the exact execution occurrence through
      // settlement, even when the provider repeats one malformed raw ID and
      // omits input from tool-result/tool-error. Prefer that association over
      // heuristic identity matching; provider-executed tools fall back below.
      const executed = coerceToolCallID.settled(raw)
      // altimate_change start — protect completed tool results until their stream event is consumed
      if (executed !== undefined) {
        pendingToolExecutions--
        return coerceToolCallID.result(raw, executed)
      }
      // altimate_change end
      const candidates = coerceToolCallID.pending(raw)
      const matched = matchToolCallID(candidates, identity, toolcalls)
      if (candidates.length > 1 && matched === undefined) {
        throw new Error("Cannot safely pair an out-of-order result for a repeated malformed tool-call id")
      }
      return coerceToolCallID.result(raw, matched)
    }
    // per-tool call counter for varied-input loop detection
    const toolCallCounts = new Map<string, number>()
    // altimate_change end
    // altimate_change start — execution remains pending until its result reaches the processor
    let pendingToolExecutions = 0
    // altimate_change end
    let snapshot: string | undefined
    let blocked = false
    let attempt = 0
    let needsCompaction = false
    // altimate_change start — the pending compaction comes from a pre-send budget refusal (nothing was sent)
    let refusedBeforeSend = false
    // altimate_change end
    // altimate_change start — per-step generation telemetry
    let stepStartTime = Date.now()
    // altimate_change end
    // altimate_change start — plan-agent tool-call-refusal detection
    // Some models (observed: qwen3-coder-next, occasionally gpt-5.4) end plan-agent
    // steps with finish_reason=stop and never emit tool calls. User abandons the
    // session thinking it's stuck. Track whether the session has ever produced a
    // tool call; if plan agent finishes its first step with stop-no-tools, warn.
    let sessionToolCallsMade = 0
    let planNoToolWarningEmitted = false
    // altimate_change end

    const result = {
      get message() {
        return input.assistantMessage
      },
      // altimate_change start — see refusedBeforeSend above
      get refusedBeforeSend() {
        return refusedBeforeSend
      },
      // altimate_change end
      // altimate_change start — disambiguate repeated concurrent tool-call ids
      partFromToolCall(toolCallID: string, identity: ToolCallIdentity = {}) {
        // Tool metadata may arrive out of order too. Skip an ambiguous update
        // instead of mutating a different concurrent call's persisted part.
        const candidates = coerceToolCallID.pending(toolCallID)
        const matched = matchToolCallID(candidates, identity, toolcalls)
        if (candidates.length > 1 && matched === undefined) return undefined
        return toolcalls.get(matched ?? coerceToolCallID.peek(toolCallID))
      },
      beginToolExecution(toolCallID: string) {
        // altimate_change start — execution can begin before its streamed tool-call arrives
        const execution = coerceToolCallID.beginExecution(toolCallID)
        pendingToolExecutions++
        return execution
        // altimate_change end
      },
      finishToolExecution(execution: ToolExecution) {
        coerceToolCallID.finishExecution(execution)
      },
      partFromToolExecution(execution: ToolExecution) {
        const id = coerceToolCallID.executionID(execution)
        return id === undefined ? undefined : toolcalls.get(id)
      },
      // altimate_change end
      // altimate_change start - opt-in text buffering for committed-answer echoes
      async process({
        deferText,
        compactable,
        compactBlockedByMedia,
        requestMedia,
        ...streamInput
      }: LLM.StreamInput & {
        deferText?: MessageV2.TextPart[]
        // The prompt loop can compact this conversation (a finished non-summary turn exists).
        compactable?: boolean
        compactBlockedByMedia?: boolean
        requestMedia?: string[]
      }) {
        // altimate_change end
        log.info("process")
        needsCompaction = false
        // altimate_change start — see refusedBeforeSend above
        refusedBeforeSend = false
        // altimate_change end
        // altimate_change start - let the prompt's exit guard publish a recovered compaction answer
        let recoveredCommittedAnswer = false
        // altimate_change end
        // altimate_change start — resolve breaker config + arm state once per step.
        // ANNOTATE-ONLY by default (mode "annotate"): directives and the hard stop
        // require mode "armed" AND run mode. Skipped entirely for plan/review-class
        // agents (read-only deliverables are their normal outcome). Interactive
        // TUI/serve sessions never set ALTIMATE_RUN_MODE, so they can at most
        // receive informational annotations — never directives or stops.
        const processConfig = await Config.get()
        const shouldBreak = processConfig.experimental?.continue_loop_on_deny !== true
        const sbConfig = SessionStarvation.resolveConfig(
          processConfig.experimental?.starvation_breaker as SessionStarvation.ConfigShape | undefined,
        )
        const runMode = Flag.ALTIMATE_RUN_MODE
        // The compaction summarizer runs through this same processor under the
        // session's OWN id, so it would otherwise share the working agent's
        // per-session tracker: its single mutation-free step increments
        // `turnsWithoutMutation`, inflating the real agent's counter (spurious
        // would-fire telemetry in annotate mode, a premature directive in armed
        // mode). It can only produce a summary, so it is exempt from starvation
        // accounting entirely — the same reason it is excluded from directive
        // delivery below.
        const sbGate = SessionStarvation.resolveGate({
          config: sbConfig,
          runMode,
          agent: input.assistantMessage.agent,
          summary: input.assistantMessage.summary === true,
        })
        const starvation = sbGate.tracks ? SessionStarvation.forSession(input.sessionID, sbConfig) : undefined
        const sbArmed = sbGate.armed
        // A directive may have been registered on the previous step while the
        // breaker was armed. If this working turn is now off, annotate-only, or
        // agent-exempt, discard only that stale source; compaction summaries
        // intentionally leave all pending directives for the next working turn.
        if (!input.assistantMessage.summary && !sbArmed) {
          NudgeArbiter.discardSource(input.sessionID, "starvation_breaker", input.nudgeGeneration)
        }
        const sbMode = sbConfig.mode === "armed" ? ("armed" as const) : ("annotate" as const)
        let starvationStop = false
        // altimate_change start — per-tool-result dispatch cap, resolved once
        // per step. Hard bound on the token estimate any single tool result may
        // contribute to the conversation — closes the observed bypass where one
        // giant query dump jumped a ~4K-token session past a 65K window in one step.
        const toolResultCapTokens = ToolResultCap.resolve({
          config: processConfig,
          model: input.model,
          safetyFraction: SessionCompaction.contextSafetyFraction(processConfig),
        })
        // altimate_change end
        // Nudge arbiter delivery: at most ONE system-authored
        // directive block per injected turn, highest precedence wins. Run-mode-only.
        // altimate_change start — upstream_fix: never let the compaction summarizer
        // consume a pending nudge/starvation/doom-loop directive — it can only
        // produce a summary and cannot act on it, so the real working turn right
        // after compaction would silently never see the breaker/loop nudge.
        let effectiveStreamInput = streamInput
        // Kept so a pre-send refusal can hand the directive to the retry.
        let takenDirective: ReturnType<typeof NudgeArbiter.take> = undefined
        if (runMode && !input.assistantMessage.summary) {
          const directive = NudgeArbiter.take(input.sessionID, input.nudgeGeneration)
          // altimate_change end
          takenDirective = directive // altimate_change — see takenDirective above
          if (directive) {
            // Attribute the injection to the DIRECTIVE that won arbitration,
            // not a hardcoded "nudge" — otherwise every injected doom-loop
            // status-check, starvation, and repeat-signature directive is
            // indistinguishable in telemetry.
            const telemetryKind = (() => {
              if (directive.kind.startsWith("doom_loop")) return "doom_loop" as const
              if (directive.kind === "repeat_signature") return "repeat_signature" as const
              if (directive.kind === "starvation") return "starvation" as const
              return "nudge" as const
            })()
            // A handed-back directive has already been counted.
            if (!trackedDirectives.has(directive)) {
              trackedDirectives.add(directive)
              Telemetry.track({
                type: "starvation_breaker",
                timestamp: Date.now(),
                session_id: input.sessionID,
                mode: sbMode,
                kind: telemetryKind,
                action: "injected",
              })
            }
            log.info("nudge arbiter directive injected", {
              sessionID: input.sessionID,
              source: directive.source,
              kind: directive.kind,
            })
            effectiveStreamInput = {
              ...streamInput,
              messages: [
                ...streamInput.messages,
                {
                  role: "user" as const,
                  content: `<system-directive source="${directive.source}">\n${directive.text}\n</system-directive>`,
                },
              ],
            }
          }
        }
        // altimate_change end
        // altimate_change start — per-attempt run budget cancellation preserves session continuation
        while (true) {
          // altimate_change start — cancel only this attempt, keeping the session and tools alive
          const requestController = new AbortController()
          let interruptRequested = false
          let currentText: MessageV2.TextPart | undefined
          const reasoningMap: Record<string, MessageV2.ReasoningPart> = {}
          let requestEstimate: Record<string, unknown> | undefined
          const interruptRequest = () => {
            if (!interruptRequested || requestController.signal.aborted || input.abort.aborted) return
            if (pendingToolExecutions || [...toolcalls.values()].some((part) => part.state.status === "running")) return
            requestController.abort(new DOMException("Time budget soft deadline interrupted generation", "AbortError"))
            void Bus.publish(RunBudget.GenerationInterrupted, { sessionID: input.sessionID, timestamp: Date.now() })
          }
          // altimate_change end
          try {
            // altimate_change start — track decoded content separately from optional provider usage
            let stepHasContent = false
            // altimate_change end
            if (snapshot === undefined) {
              // altimate_change — upstream_fix: capture the pre-tool snapshot
              // before the LLM stream can execute provider-side tools.
              snapshot = await Snapshot.track()
            }
            // altimate_change start — stream with the (possibly directive-augmented) input
            using generation = defer(RunBudget.registerGeneration(input.sessionID, () => {
              interruptRequested = true
              interruptRequest()
            }))
            // upstream_fix: cancellation must also end a stalled stream open or read
            const signal = AbortSignal.any([input.abort, effectiveStreamInput.abort, requestController.signal])
            const stream = abortableStream(
              async () =>
                (
                  await LLM.stream({
                    ...effectiveStreamInput,
                    abort: signal,
                    onRequestEstimate: (tokens, shape) => {
                      requestEstimate = {
                        [REQUEST_ESTIMATE_METADATA_KEY]: tokens,
                        [REQUEST_SHAPE_METADATA_KEY]: shape,
                        [REQUEST_MEDIA_METADATA_KEY]: requestMedia,
                      }
                    },
                  })
                ).fullStream,
              signal,
            )

            for await (const value of stream) {
              // altimate_change end
              input.abort.throwIfAborted()
              // altimate_change start — content belongs to this step, not a prior step or retry
              if (value.type === "start-step") stepHasContent = false
              if (
                value.type === "text-start" ||
                value.type === "reasoning-start" ||
                value.type === "tool-input-start" ||
                value.type === "tool-call"
              ) {
                stepHasContent = true
              }
              // altimate_change end
              switch (value.type) {
                case "start":
                  // altimate_change start — SessionStatus.set became async in v1.4.0; await so busy state flushes
                  await SessionStatus.set(input.sessionID, { type: "busy" })
                  // altimate_change end
                  break

                case "reasoning-start":
                  if (value.id in reasoningMap) {
                    continue
                  }
                  const reasoningPart = {
                    id: PartID.ascending(),
                    messageID: input.assistantMessage.id,
                    sessionID: input.assistantMessage.sessionID,
                    type: "reasoning" as const,
                    text: "",
                    time: {
                      start: Date.now(),
                    },
                    metadata: value.providerMetadata,
                  }
                  reasoningMap[value.id] = reasoningPart
                  await Session.updatePart(reasoningPart)
                  break

                case "reasoning-delta":
                  if (value.id in reasoningMap) {
                    const part = reasoningMap[value.id]
                    part.text += value.text
                    if (value.providerMetadata) part.metadata = value.providerMetadata
                    await Session.updatePartDelta({
                      sessionID: part.sessionID,
                      messageID: part.messageID,
                      partID: part.id,
                      field: "text",
                      delta: value.text,
                    })
                  }
                  break

                case "reasoning-end":
                  if (value.id in reasoningMap) {
                    const part = reasoningMap[value.id]
                    part.text = part.text.trimEnd()

                    part.time = {
                      ...part.time,
                      end: Date.now(),
                    }
                    if (value.providerMetadata) part.metadata = value.providerMetadata
                    await Session.updatePart(part)
                    delete reasoningMap[value.id]
                  }
                  break

                // altimate_change start — sanitize the incoming id before it becomes the persisted callID and pairing key; braced so the consts do not leak into sibling clauses
                case "tool-input-start": {
                  const inputStartCallID = coerceToolCallID.start(value.id)
                  const part = await Session.updatePart({
                    id: toolcalls.get(inputStartCallID)?.id ?? PartID.ascending(),
                    messageID: input.assistantMessage.id,
                    sessionID: input.assistantMessage.sessionID,
                    type: "tool",
                    tool: value.toolName,
                    callID: inputStartCallID,
                    state: {
                      status: "pending",
                      input: {},
                      raw: "",
                    },
                  })
                  toolcalls.set(inputStartCallID, part as MessageV2.ToolPart)
                  break
                }
                // altimate_change end

                case "tool-input-delta":
                  break

                case "tool-input-end":
                  break

                case "tool-call": {
                  // altimate_change start — resolve the pair via the coerced id
                  const toolCallCallID = coerceToolCallID.call(value.toolCallId)
                  const match = toolcalls.get(toolCallCallID)
                  // altimate_change end
                  if (match) {
                    const part = await Session.updatePart({
                      ...match,
                      tool: value.toolName,
                      state: {
                        status: "running",
                        input: value.input,
                        time: {
                          start: Date.now(),
                        },
                      },
                      // altimate_change start — upstream_fix: preserve the provider-executed flag on the
                      // tool part's metadata. native-runtime already SKIPS local execution for
                      // provider-executed tools (they run server-side); tagging the part lets rendering/
                      // serialization distinguish them from client-executed tool calls, matching upstream.
                      metadata: value.providerExecuted
                        ? { ...value.providerMetadata, providerExecuted: true }
                        : value.providerMetadata,
                      // altimate_change end
                    })
                    // altimate_change start — key by the coerced id
                    toolcalls.set(toolCallCallID, part as MessageV2.ToolPart)
                    // altimate_change end
                    // altimate_change start — session has now tool-called; suppresses plan refusal warning
                    sessionToolCallsMade++
                    // altimate_change end

                    // altimate_change start — doom-loop guard re-keyed + escalation ladder.
                    // Interactive sessions keep the existing (toolName + identical args)
                    // permission ask EXACTLY as before. Run mode with the ladder ARMED
                    // replaces the permission channel with the ladder below (nudge →
                    // forced status-check → stop; never straight to stop). Run mode with
                    // the ladder NOT armed (default annotate mode) KEEPS the legacy ask:
                    // yolo auto-approves it (no-op there), but a non-yolo headless run
                    // auto-rejects it — the hard brake that previously converted an
                    // identical-args loop into a stop, which must not regress to
                    // telemetry-only during the annotate validation period.
                    if (!runMode || !sbArmed) {
                      const parts = await MessageV2.parts(input.assistantMessage.id)
                      const lastThree = parts.slice(-DOOM_LOOP_THRESHOLD)

                      if (
                        lastThree.length === DOOM_LOOP_THRESHOLD &&
                        lastThree.every(
                          (p) =>
                            p.type === "tool" &&
                            p.tool === value.toolName &&
                            p.state.status !== "pending" &&
                            JSON.stringify(p.state.input) === JSON.stringify(value.input),
                        )
                      ) {
                        const agent = await Agent.get(input.assistantMessage.agent)
                        await PermissionNext.ask({
                          permission: "doom_loop",
                          patterns: [value.toolName],
                          sessionID: input.assistantMessage.sessionID,
                          metadata: {
                            tool: value.toolName,
                            input: value.input,
                          },
                          always: [value.toolName],
                          ruleset: agent.permission,
                        })
                      }
                    }
                    // altimate_change end

                    // altimate_change start — per-tool repeat counter, DEMOTED to telemetry only.
                    // The per-NAME counter (30 calls of any kind per tool) was crossed by
                    // legitimate multi-step work — attaching any hard consequence to it would
                    // kill ~half of legitimate work. It remains as telemetry; consequences
                    // hang off the (toolName + normalized args) ladder below instead.
                    toolCallCounts.set(value.toolName, (toolCallCounts.get(value.toolName) ?? 0) + 1)
                    if ((toolCallCounts.get(value.toolName) ?? 0) >= TOOL_REPEAT_THRESHOLD) {
                      Telemetry.track({
                        type: "doom_loop_detected",
                        timestamp: Date.now(),
                        session_id: input.sessionID,
                        tool_name: value.toolName,
                        repeat_count: toolCallCounts.get(value.toolName) ?? 0,
                      })
                      toolCallCounts.set(value.toolName, 0)
                    }
                    // altimate_change end

                    // altimate_change start — (toolName + normalized args) escalation ladder.
                    // Polling patterns (sleep/watch/status probes) get a raised threshold
                    // inside the tracker. Annotate mode only logs would-fire events; armed
                    // run mode registers outcome-neutral directives via the nudge arbiter
                    // and hard-stops only at the ladder's final rung.
                    if (starvation) {
                      const call = starvation.onToolCall({ tool: value.toolName, input: value.input })
                      if (call.doomLoop) {
                        const wouldStop = call.doomLoop.escalation === "stop"
                        // The stream can keep yielding calls after the first
                        // terminal rung. Record one logical stop per step; the
                        // tracker may start a new ladder before this stream
                        // drains, but that is not a new generation.
                        if (sbArmed && starvationStop && wouldStop) break
                        Telemetry.track({
                          type: "starvation_breaker",
                          timestamp: Date.now(),
                          session_id: input.sessionID,
                          mode: sbMode,
                          kind: "doom_loop",
                          action: sbArmed ? (wouldStop ? "stop" : "registered") : "would_fire",
                          tool_name: value.toolName,
                          count: call.doomLoop.count,
                          escalation: call.doomLoop.escalation,
                        })
                        log.warn("doom-loop ladder rung crossed", {
                          sessionID: input.sessionID,
                          tool: value.toolName,
                          count: call.doomLoop.count,
                          escalation: call.doomLoop.escalation,
                          armed: sbArmed,
                        })
                        if (sbArmed) {
                          if (wouldStop) {
                            starvationStop = true
                            const stopMessage =
                              `altimate-code: stopping — the same \`${value.toolName}\` call with identical ` +
                              `arguments was repeated ${call.doomLoop.count} times despite a nudge and a ` +
                              `forced status-check (doom-loop escalation ladder, run mode).`
                            // A harness hard stop is a failed run, not an
                            // ordinary model stop. Persist and publish the
                            // error so RunAccounting emits rc=1 and
                            // why_harness_stopped="error".
                            input.assistantMessage.error = MessageV2.fromError(new Error(stopMessage), {
                              providerID: input.model.providerID,
                            })
                            input.assistantMessage.finish = "error"
                            await Bus.publish(Session.Event.Error, {
                              sessionID: input.assistantMessage.sessionID,
                              error: input.assistantMessage.error,
                            })
                            await Session.updatePart({
                              id: PartID.ascending(),
                              messageID: input.assistantMessage.id,
                              sessionID: input.assistantMessage.sessionID,
                              type: "text",
                              synthetic: true,
                              text: stopMessage,
                              time: { start: Date.now(), end: Date.now() },
                            })
                          } else {
                            NudgeArbiter.register(
                              input.sessionID,
                              {
                                source: "starvation_breaker",
                                kind:
                                  call.doomLoop.escalation === "nudge" ? "doom_loop_nudge" : "doom_loop_status_check",
                                text: call.doomLoop.directive,
                              },
                              input.nudgeGeneration,
                            )
                          }
                        }
                      }
                    }
                    // altimate_change end
                  }
                  break
                }
                case "tool-result": {
                  // altimate_change start — resolve the pair via the coerced id
                  const toolResultCallID = consumeToolCallID(value.toolCallId, {
                    toolName: value.toolName,
                    input: value.input,
                  })
                  const match = toolcalls.get(toolResultCallID)
                  // altimate_change end
                  if (match && match.state.status === "running") {
                    // altimate_change start — unchanged-read annotation (content hash
                    // at read time; annotate, NEVER suppress — generated paths exempt) and
                    // repeat-signature loop detection on successful results. The annotation
                    // is appended to the persisted output in run mode only (interactive
                    // sessions get a telemetry-only shadow); the loop directive is
                    // arbiter-registered only when armed (run mode).
                    let toolResultOutput = value.output.output
                    if (starvation) {
                      const resultInput = value.input ?? match.state.input
                      const touched = (resultInput as any)?.filePath
                      const outcome = starvation.onToolResult({
                        tool: match.tool,
                        input: resultInput,
                        output: typeof toolResultOutput === "string" ? toolResultOutput : undefined,
                        touchedFiles: typeof touched === "string" ? [touched] : undefined,
                      })
                      if (outcome.readAnnotation && typeof toolResultOutput === "string") {
                        // Persisted-output mutation is run-mode-only: interactive
                        // (TUI/serve) sessions keep tool output byte-identical and
                        // get a telemetry-only shadow event instead.
                        toolResultOutput = SessionStarvation.applyReadAnnotation(
                          toolResultOutput,
                          outcome.readAnnotation,
                          runMode,
                        )
                        Telemetry.track({
                          type: "starvation_breaker",
                          timestamp: Date.now(),
                          session_id: input.sessionID,
                          mode: sbMode,
                          kind: "unchanged_read",
                          action: runMode ? "annotated" : "would_annotate",
                          tool_name: match.tool,
                        })
                      }
                      if (outcome.repeatLoop) {
                        Telemetry.track({
                          type: "starvation_breaker",
                          timestamp: Date.now(),
                          session_id: input.sessionID,
                          mode: sbMode,
                          kind: "repeat_signature",
                          action: sbArmed ? "registered" : "would_fire",
                          tool_name: match.tool,
                          count: outcome.repeatLoop.count,
                        })
                        if (sbArmed) {
                          NudgeArbiter.register(
                            input.sessionID,
                            {
                              source: "starvation_breaker",
                              kind: "repeat_signature",
                              text: outcome.repeatLoop.directive,
                            },
                            input.nudgeGeneration,
                          )
                        }
                      }
                    }
                    // altimate_change end
                    // altimate_change start — hard per-result dispatch cap. Every
                    // completed tool result is bounded here regardless of which tool
                    // path produced it — the tool-level truncation service can be
                    // bypassed, and one uncapped result overflows the whole window.
                    let toolResultAttachments = value.output.attachments
                    if (typeof toolResultOutput === "string") {
                      const capped = ToolResultCap.applyWithAttachments(
                        toolResultOutput,
                        toolResultAttachments,
                        toolResultCapTokens,
                      )
                      if (capped.truncated) {
                        toolResultOutput = capped.content
                        log.info("tool result capped at dispatch", {
                          tool: match.tool,
                          capTokens: toolResultCapTokens,
                          droppedAttachments: capped.droppedAttachments,
                        })
                      }
                      toolResultAttachments = capped.attachments
                    }
                    // altimate_change end
                    await Session.updatePart({
                      ...match,
                      state: {
                        status: "completed",
                        input: value.input ?? match.state.input,
                        // altimate_change start — annotated output (append-only)
                        output: toolResultOutput,
                        // altimate_change end
                        metadata: value.output.metadata,
                        title: value.output.title,
                        time: {
                          start: match.state.time.start,
                          end: Date.now(),
                        },
                        // altimate_change start — persist only dispatch-capped attachments
                        attachments: toolResultAttachments,
                        // altimate_change end
                      },
                    })

                    // altimate_change start — delete by the coerced id
                    toolcalls.delete(toolResultCallID)
                    // altimate_change end
                  }
                  break
                }

                case "tool-error": {
                  // altimate_change start — resolve the pair via the coerced id
                  const toolErrorCallID = consumeToolCallID(value.toolCallId, {
                    toolName: value.toolName,
                    input: value.input,
                  })
                  const match = toolcalls.get(toolErrorCallID)
                  // altimate_change end
                  if (match && match.state.status === "running") {
                    // altimate_change start — repeat-signature loop detection on
                    // failures — hash(tool + normalized args + touched files + failure
                    // message). Catches edit-verify-fail-revert-reedit loops that mutate
                    // files every turn but make no progress.
                    if (starvation) {
                      const errorInput = value.input ?? match.state.input
                      const touched = (errorInput as any)?.filePath
                      const outcome = starvation.onToolResult({
                        tool: match.tool,
                        input: errorInput,
                        failureMessage: (value.error as any)?.toString?.() ?? String(value.error),
                        touchedFiles: typeof touched === "string" ? [touched] : undefined,
                      })
                      if (outcome.repeatLoop) {
                        Telemetry.track({
                          type: "starvation_breaker",
                          timestamp: Date.now(),
                          session_id: input.sessionID,
                          mode: sbMode,
                          kind: "repeat_signature",
                          action: sbArmed ? "registered" : "would_fire",
                          tool_name: match.tool,
                          count: outcome.repeatLoop.count,
                        })
                        if (sbArmed) {
                          NudgeArbiter.register(
                            input.sessionID,
                            {
                              source: "starvation_breaker",
                              kind: "repeat_signature",
                              text: outcome.repeatLoop.directive,
                            },
                            input.nudgeGeneration,
                          )
                        }
                      }
                    }
                    // altimate_change end
                    // altimate_change start — the dispatch cap applies to FAILED
                    // results too. It was enforced only on the success branch,
                    // so a failed MCP or shell call with very large stderr still
                    // entered the conversation unbounded — the same single-result
                    // overflow the cap exists to prevent.
                    const toolErrorText = (() => {
                      const raw = (value.error as any).toString()
                      if (typeof raw !== "string") return raw
                      const capped = ToolResultCap.apply(raw, toolResultCapTokens, { outcome: "error" })
                      if (capped.truncated)
                        log.info("tool error capped at dispatch", {
                          tool: match.tool,
                          capTokens: toolResultCapTokens,
                        })
                      return capped.content
                    })()
                    await Session.updatePart({
                      ...match,
                      state: {
                        status: "error",
                        input: value.input ?? match.state.input,
                        error: toolErrorText, // altimate_change — dispatch-capped (see above)
                        // altimate_change start — a rejection that stops the session is recorded as such, so a
                        // provider holding the call open (Claude Agent) ends its turn instead of resuming it
                        ...((value.error instanceof PermissionNext.RejectedError ||
                          value.error instanceof Question.RejectedError) &&
                        shouldBreak
                          ? { metadata: { rejected: true } }
                          : {}),
                        // altimate_change end
                        time: {
                          start: match.state.time.start,
                          end: Date.now(),
                        },
                      },
                    })
                    // altimate_change end

                    if (
                      value.error instanceof PermissionNext.RejectedError ||
                      value.error instanceof Question.RejectedError
                    ) {
                      blocked = shouldBreak
                    }
                    // altimate_change start — delete by the coerced id
                    toolcalls.delete(toolErrorCallID)
                    // altimate_change end
                  }
                  break
                }
                case "error":
                  throw value.error

                case "start-step":
                  if (snapshot === undefined) snapshot = await Snapshot.track()
                  // altimate_change start — record step start time for generation telemetry duration
                  stepStartTime = Date.now()
                  // altimate_change end
                  await Session.updatePart({
                    id: PartID.ascending(),
                    messageID: input.assistantMessage.id,
                    sessionID: input.sessionID,
                    snapshot,
                    type: "step-start",
                  })
                  break

                case "finish-step": {
                  // altimate_change start — flag a likely decode failure only when no content arrived;
                  // compatible providers can omit usage or map unfamiliar finish reasons to "other".
                  if (
                    value.finishReason === "other" &&
                    !stepHasContent &&
                    !value.usage.inputTokens &&
                    !value.usage.outputTokens &&
                    !value.usage.totalTokens &&
                    !value.usage.reasoningTokens &&
                    !value.usage.cachedInputTokens &&
                    !value.usage.inputTokenDetails?.noCacheTokens &&
                    !value.usage.inputTokenDetails?.cacheReadTokens &&
                    !value.usage.inputTokenDetails?.cacheWriteTokens &&
                    !value.usage.outputTokenDetails?.textTokens &&
                    !value.usage.outputTokenDetails?.reasoningTokens
                  ) {
                    throw new Error(
                      `Provider stream ended with no content or token usage (finish reason "other") for ${input.model.providerID}/${input.model.id}; the response likely could not be decoded`,
                    )
                  }
                  // altimate_change end
                  const usage = Session.getUsage({
                    model: input.model,
                    usage: value.usage,
                    metadata: value.providerMetadata,
                  })
                  input.assistantMessage.finish = value.finishReason
                  input.assistantMessage.cost += usage.cost
                  input.assistantMessage.tokens = usage.tokens
                  // altimate_change start — persist a request estimate only after the provider responds
                  // Only a completed provider step can confirm which request and media it saw.
                  if (requestEstimate) {
                    input.assistantMessage.metadata = { ...input.assistantMessage.metadata, ...requestEstimate }
                  }
                  // altimate_change end
                  if (value.finishReason === "content-filter") {
                    // altimate_change start — upstream_fix: content-filter
                    // finishes are session errors, not successful stops.
                    input.assistantMessage.error = new MessageV2.ContentFilterError({
                      message: "The response was blocked by the provider's content filter",
                    }).toObject()
                    await Bus.publish(Session.Event.Error, {
                      sessionID: input.assistantMessage.sessionID,
                      error: input.assistantMessage.error,
                    })
                    // altimate_change end
                  }
                  // altimate_change start — emit per-generation telemetry with token breakdown
                  // Optional fields are only included when the provider actually returns them.
                  Telemetry.track({
                    type: "generation",
                    timestamp: Date.now(),
                    session_id: input.sessionID,
                    message_id: input.assistantMessage.id,
                    model_id: input.model.id,
                    provider_id: input.model.providerID,
                    agent: input.assistantMessage.agent,
                    workspace_id: input.workspaceId,
                    finish_reason: value.finishReason ?? "unknown",
                    cost: usage.cost,
                    duration_ms: Date.now() - stepStartTime,
                    tokens_input: usage.tokens.input,
                    tokens_output: usage.tokens.output,
                    // altimate_change start — always emit tokens_input_total so dashboard
                    // queries can rely on it without null-handling. Pre-2026-05-22 this
                    // was conditional on `inputTotal !== input` to save 12 bytes per event,
                    // but the absent field looked like a bug in queries that didn't know
                    // to coalesce — the false-positive "Anthropic tokens_input=0 broken"
                    // finding in telemetry-2026-05-21 was driven by this. See the comment
                    // block on the `generation` event type in telemetry/index.ts for the
                    // canonical semantics. Cost: ~12 bytes × generations/day, negligible.
                    tokens_input_total: usage.tokens.inputTotal,
                    // altimate_change end
                    ...(value.usage.reasoningTokens !== undefined && { tokens_reasoning: usage.tokens.reasoning }),
                    ...(value.usage.cachedInputTokens !== undefined && { tokens_cache_read: usage.tokens.cache.read }),
                    ...(usage.tokens.cache.write > 0 && { tokens_cache_write: usage.tokens.cache.write }),
                  })
                  // altimate_change end
                  // altimate_change start — detect plan-agent tool-call refusal
                  // A plan-agent step that ends with finish=stop and NO tool calls
                  // (ever) in the session means the model wrote text and gave up.
                  // Users read the text, see no progress, and abandon. Surface a
                  // warning + telemetry so the pattern is measurable and the user
                  // knows to try a different model.
                  //
                  // sessionToolCallsMade tracks tool calls in the CURRENT step only
                  // — SessionProcessor.create() is called per-step by loop() (see
                  // prompt.ts), so the closure variable resets each step. A multi-
                  // step plan-mode session (read → grep → read → … → final text)
                  // would then false-positive on the final text-only step. Also
                  // scan streamInput.messages for any prior assistant tool-call
                  // content; if found, the session has used tools and the warning
                  // should be suppressed.
                  const sessionHasPriorToolCalls =
                    sessionToolCallsMade > 0 ||
                    streamInput.messages.some(
                      (m) =>
                        m.role === "assistant" &&
                        Array.isArray(m.content) &&
                        m.content.some((p) => p.type === "tool-call"),
                    )
                  if (
                    input.assistantMessage.agent === "plan" &&
                    value.finishReason === "stop" &&
                    !sessionHasPriorToolCalls &&
                    !planNoToolWarningEmitted
                  ) {
                    planNoToolWarningEmitted = true
                    Telemetry.track({
                      type: "plan_no_tool_generation",
                      timestamp: Date.now(),
                      session_id: input.sessionID,
                      message_id: input.assistantMessage.id,
                      model_id: input.model.id,
                      provider_id: input.model.providerID,
                      finish_reason: value.finishReason,
                      tokens_output: usage.tokens.output,
                    })
                    log.warn("plan agent stopped without tool calls — model may not be tool-calling properly", {
                      sessionID: input.sessionID,
                      modelID: input.model.id,
                      providerID: input.model.providerID,
                      tokensOutput: usage.tokens.output,
                    })
                    // synthetic: true so this warning is shown in the TUI but
                    // excluded when the transcript is replayed to the LLM next turn
                    // (prompt.ts filters synthetic text parts — see lines 648, 795).
                    await Session.updatePart({
                      id: PartID.ascending(),
                      messageID: input.assistantMessage.id,
                      sessionID: input.assistantMessage.sessionID,
                      type: "text",
                      synthetic: true,
                      text:
                        `⚠️ altimate-code: the \`plan\` agent on \`${input.model.providerID}/${input.model.id}\` ` +
                        `stopped without calling any tools — it neither read, searched, nor explored the codebase. ` +
                        `Common causes: (a) the model wrote a plan from prompt context alone, (b) the model declined ` +
                        `to engage with the request (content-policy refusal), or (c) the request may need more detail. ` +
                        `To recover, try one of: reply asking it to investigate first (\`read\`/\`grep\`/\`glob\`/\`explore\`); ` +
                        `rephrase the request more concretely; or, if it keeps refusing, \`/model\` to a tier that's more ` +
                        `eager to explore (e.g. Claude Sonnet/Opus).`,
                      time: { start: Date.now(), end: Date.now() },
                    })
                  }
                  // altimate_change end
                  await Session.updatePart({
                    id: PartID.ascending(),
                    reason: value.finishReason,
                    snapshot: await Snapshot.track(),
                    messageID: input.assistantMessage.id,
                    sessionID: input.assistantMessage.sessionID,
                    type: "step-finish",
                    tokens: usage.tokens,
                    cost: usage.cost,
                  })
                  // altimate_change start - buffered echoes publish authoritative text before a finished message
                  if (!deferText || input.assistantMessage.error) await Session.updateMessage(input.assistantMessage)
                  // altimate_change end
                  // altimate_change start — capture the snapshot diff as the generic,
                  // command-agnostic mutation ground truth (also catches bash-mediated
                  // writes like `sed -i`/heredocs, which emit no edit event).
                  let stepPatchFiles: string[] = []
                  // altimate_change end
                  if (snapshot) {
                    const patch = await Snapshot.patch(snapshot)
                    if (patch.files.length) {
                      await Session.updatePart({
                        id: PartID.ascending(),
                        messageID: input.assistantMessage.id,
                        sessionID: input.sessionID,
                        type: "patch",
                        hash: patch.hash,
                        files: patch.files,
                      })
                    }
                    // altimate_change start
                    stepPatchFiles = [...patch.files]
                    // altimate_change end
                    snapshot = undefined
                  }
                  // altimate_change start — per-step write-starvation evaluation.
                  // Annotate mode only logs a would-fire event; armed run mode registers
                  // the outcome-neutral directive (with its DONE alternative) via the
                  // nudge arbiter for delivery on the next generation.
                  if (starvation) {
                    const stepOutcome = starvation.onStepFinish({ mutatedFiles: stepPatchFiles })
                    if (stepOutcome.starvation) {
                      Telemetry.track({
                        type: "starvation_breaker",
                        timestamp: Date.now(),
                        session_id: input.sessionID,
                        mode: sbMode,
                        kind: "starvation",
                        action: sbArmed ? "registered" : "would_fire",
                        turns_without_mutation: stepOutcome.turnsWithoutMutation,
                      })
                      log.warn("write-starvation breaker", {
                        sessionID: input.sessionID,
                        turnsWithoutMutation: stepOutcome.turnsWithoutMutation,
                        armed: sbArmed,
                      })
                      if (sbArmed) {
                        NudgeArbiter.register(
                          input.sessionID,
                          {
                            source: "starvation_breaker",
                            kind: "starvation",
                            text: stepOutcome.starvation.directive,
                          },
                          input.nudgeGeneration,
                        )
                      }
                    }
                  }
                  // altimate_change end
                  SessionSummary.summarize({
                    sessionID: input.sessionID,
                    messageID: input.assistantMessage.parentID,
                  })
                  if (
                    !input.assistantMessage.summary &&
                    (await SessionCompaction.isOverflow({ tokens: usage.tokens, model: input.model }))
                  ) {
                    needsCompaction = true
                  }
                  break
                }

                case "text-start":
                  currentText = {
                    id: PartID.ascending(),
                    messageID: input.assistantMessage.id,
                    sessionID: input.assistantMessage.sessionID,
                    type: "text",
                    text: "",
                    time: {
                      start: Date.now(),
                    },
                    metadata: value.providerMetadata,
                  }
                  // altimate_change start - retain the live part through text deltas and completion
                  if (deferText) deferText.push(currentText)
                  else await Session.updatePart(currentText)
                  // altimate_change end
                  break

                case "text-delta":
                  if (currentText) {
                    currentText.text += value.text
                    if (value.providerMetadata) currentText.metadata = value.providerMetadata
                    // altimate_change start - unvalidated echo deltas must not reach clients
                    if (deferText) break
                    // altimate_change end
                    await Session.updatePartDelta({
                      sessionID: currentText.sessionID,
                      messageID: currentText.messageID,
                      partID: currentText.id,
                      field: "text",
                      delta: value.text,
                    })
                  }
                  break

                case "text-end":
                  if (currentText) {
                    currentText.text = currentText.text.trimEnd()
                    const textOutput = await Plugin.trigger(
                      "experimental.text.complete",
                      {
                        sessionID: input.sessionID,
                        messageID: input.assistantMessage.id,
                        partID: currentText.id,
                      },
                      { text: currentText.text },
                    )
                    currentText.text = textOutput.text
                    currentText.time = {
                      start: currentText.time?.start ?? Date.now(),
                      end: Date.now(),
                    }
                    if (value.providerMetadata) currentText.metadata = value.providerMetadata
                    // altimate_change start - publish the echo only after finish validation
                    if (!deferText) await Session.updatePart(currentText)
                    // altimate_change end
                  }
                  currentText = undefined
                  break

                case "finish":
                  break

                default:
                  log.info("unhandled", {
                    ...value,
                  })
                  continue
              }
              // altimate_change start — completed/error tool results are persisted before the request aborts
              interruptRequest()
              // altimate_change end
              // altimate_change start — an armed doom-loop stop must terminate the stream immediately
              if (needsCompaction || starvationStop) break
              // altimate_change end
            }
          } catch (e: any) {
            // altimate_change start — an intentional request interruption is neither retryable nor a session error
            if (requestController.signal.aborted && !input.abort.aborted) {
              log.info("generation interrupted at run budget soft deadline", { sessionID: input.sessionID })
            } else {
            // altimate_change end
              // altimate_change start — join this failure to its turn's client trace (when traced)
              const traceId = TraceContext.traceId(input.assistantMessage.parentID)
              // altimate_change end
              log.error("process", {
                error: e,
                stack: JSON.stringify(e.stack),
                // altimate_change start — client trace (see above)
                ...(traceId && { trace: traceId }),
                // altimate_change end
              })
              // altimate_change start — a pre-send budget refusal on a compactable conversation is a
              // context overflow: compact and retry, as for a provider-reported overflow. Right after
              // a compaction (or on a first turn) it stays the fatal budget error, so it cannot loop.
              // A committed-answer echo recovers from an overflow without compacting (the arm below), so a
              // refusal there converts whether or not the conversation could be compacted.
              const echoRecovery =
                (deferText !== undefined || (input.recoverCommittedAnswer && input.assistantMessage.summary)) &&
                !input.abort.aborted &&
                input.assistantMessage.finish !== "content-filter"
              refusedBeforeSend = compactable === true && !echoRecovery && isContextBudgetError(e)
              if (refusedBeforeSend) {
                log.warn("pre-send context budget refusal; compacting before retrying", {
                  sessionID: input.sessionID,
                  providerID: input.model.providerID,
                  modelID: input.model.id,
                })
                // Nothing was sent: hand the directive back for the retry. It reaches the retry on the
                // turn-start replay path; a mid-turn continuation registers its own completion nudge,
                // which takes precedence, and detectors re-register theirs on later steps.
                if (takenDirective) NudgeArbiter.register(input.sessionID, takenDirective, input.nudgeGeneration)
              }
              let error = MessageV2.fromError(e, { providerID: input.model.providerID })
              if (refusedBeforeSend) {
                error = new MessageV2.ContextOverflowError(
                  { message: "The request would not fit the model's context window; compacting the conversation and retrying." },
                  { cause: e },
                ).toObject()
              } else if (echoRecovery && isContextBudgetError(e)) {
                error = new MessageV2.ContextOverflowError({ message: e.message }, { cause: e }).toObject()
              } else if (compactBlockedByMedia && isContextBudgetError(e)) {
                error = new NamedError.Unknown(
                  {
                    message: "The conversation plus a new image or PDF (attached or returned by a tool) does not fit the model's context window or input limit. Run /compact, then retry; re-attach the file if you attached it.",
                  },
                  { cause: e },
                ).toObject()
              }
              // altimate_change end
              // altimate_change start — committed echoes and summaries retain recoverable causes without a fatal event
              if (
                (deferText || (input.recoverCommittedAnswer && input.assistantMessage.summary)) &&
                !input.abort.aborted &&
                input.assistantMessage.finish !== "content-filter" &&
                (isEchoTransportError(error) || MessageV2.ContextOverflowError.isInstance(error))
              ) {
                input.assistantMessage.metadata = {
                  ...input.assistantMessage.metadata,
                  answer_commit_echo_error: error,
                }
                recoveredCommittedAnswer = input.recoverCommittedAnswer === true && input.assistantMessage.summary === true
              } else if (MessageV2.ContextOverflowError.isInstance(error)) {
              // altimate_change end
                if ((await Config.get()).compaction?.auto === false && !input.assistantMessage.summary) {
                  // altimate_change start — upstream_fix: honor
                  // compaction.auto=false on reactive provider overflow.
                  input.assistantMessage.error = error
                  input.assistantMessage.finish = "error"
                  await Bus.publish(Session.Event.Error, {
                    sessionID: input.sessionID,
                    error,
                  })
                  // The prompt loop publishes idle after flushing deferred text.
                  if (!deferText) await SessionStatus.set(input.sessionID, { type: "idle" })
                  // altimate_change end
                } else {
                  needsCompaction = true
                  Bus.publish(Session.Event.Error, {
                    sessionID: input.sessionID,
                    error,
                  })
                }
              } else {
                const retry = SessionRetry.retryable(error)
                // altimate_change start — cap retries to avoid infinite loops, log on exhaustion
                if (retry !== undefined && attempt < SessionRetry.RETRY_MAX_ATTEMPTS) {
                  // altimate_change end
                  attempt++
                  const delay = SessionRetry.delay(attempt, error.name === "APIError" ? error : undefined)
                  // altimate_change start — SessionStatus.set became async in v1.4.0; await so retry state flushes before sleep
                  await SessionStatus.set(input.sessionID, {
                    type: "retry",
                    attempt,
                    message: retry,
                    next: Date.now() + delay,
                  })
                  // altimate_change end
                  await SessionRetry.sleep(delay, input.abort).catch(() => {})
                  continue
                }
                // altimate_change start — log when retries exhausted for debugging
                if (retry !== undefined) {
                  log.warn("max retry attempts reached, giving up", {
                    attempt,
                    message: retry,
                    providerID: input.model.providerID,
                    modelID: input.model.id,
                  })
                }
                // altimate_change end
                // altimate_change start — order terminal error before idle publication
                // Publish the error before idle. The run harness drains this
                // generation through idle before opening a challenge stream; an
                // unawaited publish can otherwise arrive on that fresh stream.
                input.assistantMessage.error = error
                await Bus.publish(Session.Event.Error, {
                  sessionID: input.assistantMessage.sessionID,
                  error: input.assistantMessage.error,
                })
                // altimate_change end
                // altimate_change start — telemetry for unhandled streaming errors (non-retry, non-overflow)
                // Covers: UnknownError (SSE chunk timeout), APIError (provider failures after
                // retry exhaustion), AuthError, unrequested aborts, and any other streaming
                // error. Requested aborts are excluded — see shouldTrackStreamingError.
                if (shouldTrackStreamingError(error, input.abort.aborted))
                  Telemetry.track({
                    type: "error",
                    timestamp: Date.now(),
                    session_id: input.assistantMessage.sessionID,
                    error_name: error.name,
                    error_message: (error.data as any)?.message ?? String((e as any)?.message ?? ""),
                    context: "streaming",
                  })
                // altimate_change end
                // altimate_change start — await idle after abort cleanup or prompt-owned deferred text publication
                // Requested aborts publish idle below; deferred text leaves it to the prompt loop.
                if (!deferText && !input.abort.aborted) await SessionStatus.set(input.sessionID, { type: "idle" })
                // altimate_change end
              }
            // altimate_change start — end ordinary provider/session error handling
            }
            // altimate_change end
          }
          // altimate_change start — retain and close unfinished emitted parts before continuing with the nudge
          if (requestController.signal.aborted || input.abort.aborted) {
            if (!input.abort.aborted) input.assistantMessage.finish = undefined
            const end = Date.now()
            if (currentText) {
              currentText.time = { start: currentText.time?.start ?? end, end }
              if (!deferText) await Session.updatePart(currentText)
            }
            for (const part of Object.values(reasoningMap)) {
              part.time = { ...part.time, end }
              await Session.updatePart(part)
            }
          }
          // altimate_change end
          if (snapshot) {
            const patch = await Snapshot.patch(snapshot)
            if (patch.files.length) {
              await Session.updatePart({
                id: PartID.ascending(),
                messageID: input.assistantMessage.id,
                sessionID: input.sessionID,
                type: "patch",
                hash: patch.hash,
                files: patch.files,
              })
            }
            snapshot = undefined
          }
          const p = await MessageV2.parts(input.assistantMessage.id)
          for (const part of p) {
            if (part.type === "tool" && part.state.status !== "completed" && part.state.status !== "error") {
              // altimate_change start — upstream_fix: retain interrupted child results before closing the parent generation
              await Session.updatePart(await interruptedToolPart(part, toolResultCapTokens))
              // altimate_change end
            }
          }
          input.assistantMessage.time.completed = Date.now()
          // altimate_change start — finalize buffered echoes in the prompt; flush interrupted results before idle
          if (!deferText || input.assistantMessage.error) await Session.updateMessage(input.assistantMessage)
          // The prompt loop still commits deferred text on abort and publishes idle after that flush.
          if (input.abort.aborted && !deferText) await SessionStatus.set(input.sessionID, { type: "idle" })
          // altimate_change end
          // altimate_change start — explicit model DONE is the PRIMARY
          // termination path. A turn that finished with "stop", has no error, and
          // asserts completion (trailing DONE token per the SessionTermination
          // contract) terminates the session EVEN IF overflow was detected.
          // Returning "compact" here is the termination-impossibility triangle:
          // the finished session gets summarized and the post-compaction continue
          // message breeds further turns. Deferring compaction is safe in every
          // mode — prompt.ts's pre-dispatch overflow check compacts before the
          // next request. Never bare finishReason "stop" (that ends nearly every
          // ordinary text turn), and never for the compaction summarizer itself.
          const explicitDone =
            !input.assistantMessage.summary &&
            SessionTermination.explicitDoneStop({
              finish: input.assistantMessage.finish,
              hasError: input.assistantMessage.error !== undefined,
              parts: p,
            })
          if (needsCompaction && explicitDone) {
            log.info("explicit DONE with pending compaction — terminating instead of compacting", {
              sessionID: input.sessionID,
              messageID: input.assistantMessage.id,
            })
          }
          // altimate_change end
          // altimate_change start — the ordering itself lives in the exported
          // `resolveFinishOutcome` so the unit gate can exercise the REAL
          // decision instead of a hand-written copy of it (PR #1171 review).
          if (recoveredCommittedAnswer) return "stop" as const
          return resolveFinishOutcome({
            needsCompaction,
            explicitDone,
            blocked,
            error: input.assistantMessage.error !== undefined,
            starvationStop,
          })
          // altimate_change end
        }
        // altimate_change end
      },
    }
    return result
  }

  // altimate_change start — Effect Context.Service facade (delegates to the namespace `create` above)
  // Upstream's Effect-shaped processor handle, referenced by session/tools.ts and the
  // processor effect tests. Pure type — the fork's imperative `create()` Promise wrappers
  // are unaffected; consumers pick/construct from this type independently.
  export interface Handle {
    readonly message: MessageV2.Assistant
    readonly updateToolCall: (
      toolCallID: string,
      update: (part: MessageV2.ToolPart) => MessageV2.ToolPart,
    ) => Effect.Effect<MessageV2.ToolPart | undefined>
    readonly completeToolCall: (
      toolCallID: string,
      output: {
        title: string
        metadata: Record<string, any>
        output: string
        attachments?: MessageV2.FilePart[]
      },
    ) => Effect.Effect<void>
    readonly process: (streamInput: LLM.StreamInput) => Effect.Effect<Result>
  }

  type CreateInput = Parameters<typeof create>[0]

  export interface Interface {
    readonly create: (input: CreateInput) => Effect.Effect<Info>
  }

  export class Service extends Context.Service<Service, Interface>()("@opencode/SessionProcessor") {}

  export const layer = Layer.succeed(
    Service,
    Service.of({
      create: (input: CreateInput) => Effect.sync(() => create(input)),
    }),
  )

  export const defaultLayer = layer

  export const node = LayerNode.make(layer, [])
  // altimate_change end
}
