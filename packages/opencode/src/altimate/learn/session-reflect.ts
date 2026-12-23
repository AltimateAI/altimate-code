// altimate_change - new file
//
// The reflect pipeline shared by `learn reflect`, `learn reflect --pending` and the auto-reflect hook at
// the end of `run`: digest -> reflector -> curator -> candidate + history. Kept free of CLI and Effect
// so it can run in-process with an injected `generate`.
import fs from "node:fs/promises"
import path from "node:path"
import type { InstanceContext } from "@/project/instance-context"
import { Log } from "@/util/log"
import * as Playbook from "./playbook"
import * as Store from "./store"
import * as Lessons from "./lesson"
import * as Signals from "./signals"
import {
  curate, DEDUPE_THRESHOLD, flagSuspiciousFeedback, jaccard, MAX_ADDS, MAX_EDITS, normalizeText,
  type Applied, type CurateResult, type Delta, type Rejected,
} from "./curator"
import { buildDigest, redactSecrets, sourceFromMessages, type DigestSource } from "./digest"
import { FEEDBACK_CAP, feedbackText, reflect, replace, type FeedbackKind, type Generate } from "./reflect"
import { analyzeRecurrence, recurrenceHint } from "./recurrence"
import { sharedAnchors } from "./anchors"
import { processClaims } from "./claims"
import { createUsageTracker, type UsageSummary } from "./usage"

const log = Log.create({ service: "learn.reflect" })
const MAX_REPLACEMENTS = 3
const MAX_REPLACEMENT_ATTEMPTS = 5
const HISTORY_TEXT_CAP = 500
/** Marks a history rejection that the follow-up call settled, so it is not counted as rejected. */
export const REPAIRED_PREFIX = "repaired on retry: "

const historyText = (text: string) => redactSecrets(text).slice(0, HISTORY_TEXT_CAP)

/** Unclear proposals sent to the follow-up call; it could not apply more. */
const MAX_REPAIRS = MAX_ADDS + MAX_EDITS

/**
 * Whether the follow-up call settled `rejection`: every rule it was unclear about has an explicit, accepted
 * disposition. Text that lands beside a rule only settles a proposal it is about, and when several proposals
 * were unclear about the same rule, an answer settles the one closest to it.
 */
function settled(rejection: Rejected, all: Rejected[], before: Playbook.Bullet[], repaired: CurateResult): boolean {
  if (!rejection.conflicts?.length) return false
  const proposed = (r: Rejected) => normalizeText(r.delta.text ?? "")
  return rejection.conflicts.every((id) => {
    const rivals = all.filter((r) => r !== rejection && r.conflicts?.includes(id))
    const replaced = repaired.applied.find((a) => a.id === id && a.note === "superseded")
    const removedFirst = !before.some((b) => b.id === id)
    return repaired.applied.some((a) => {
      const final = repaired.next.find((b) => b.id === a.id)?.text
      // Wording that a later answer in the same call replaced settles nothing.
      if ((a.op === "ADD" || a.op === "EDIT") && a.text !== undefined && a.text !== final) return false
      const text = a.text ?? final ?? ""
      const score = jaccard(text, proposed(rejection))
      const closest = !rivals.some((r) => jaccard(text, proposed(r)) > score)
      const about = text !== "" && closest &&
        (score >= DEDUPE_THRESHOLD || sharedAnchors(text, proposed(rejection)).length > 0)
      if (a.coexists?.includes(id)) return about
      if (a.op === "REMOVE") return a.id === id && !a.note
      if (a.op === "HELPFUL") return a.id === id && closest
      if ((a.op === "EDIT" && a.id === id) || a.supersedes === id ||
        replaced?.reason === `superseded by ${a.id}`) return about
      // The first pass already removed the rule, so nothing is left to disagree with.
      return removedFirst && (a.op === "ADD" || a.op === "EDIT") && about
    })
  })
}

/** Reflection history is local evidence, including proposals that failed secret lint. */
async function appendReflectionHistory(
  root: string,
  name: string,
  entry: Store.HistoryEntry & { outcome: "rejected" | "applied" | "noop" },
) {
  const file = Store.paths(root, name).history
  const previous = await fs.readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return ""
    throw error
  })
  const full = { ts: new Date().toISOString(), ...entry }
  // The caller holds the learn transaction lock; every temporary and final version stays private.
  await Store.writeAtomic(root, file, previous + JSON.stringify(full) + "\n", 0o600)
  return full
}

/** Named errors (e.g. ModelNotFoundError) carry their detail in `data`, not `message`. */
export function errText(e: unknown): string {
  if (!(e instanceof Error)) return String(e)
  const data = (e as { data?: unknown }).data
  if (e.message && e.message !== e.name) return e.message
  return data ? `${e.name}: ${JSON.stringify(data)}` : e.name
}

export interface ReflectCoreInput {
  root: string
  name: string
  source: DigestSource
  feedback: string
  kind: FeedbackKind
  /** Session id or trajectory path: scopes the distinct-feedback count. */
  origin: string
  session?: string
  generate: Generate
  applyPaths?: string[]
  maxStored?: number
  /** Shown in the error when the model call fails, e.g. `--model x` or `the default model`. */
  modelLabel?: string
  /** Consumed in the same locked transition as the candidate and history. */
  signalIDs?: string[]
  /** A signal claim must still be owned when the model result is published. */
  beforeCommit?: () => Promise<void>
  /** Scope-limited imports must not send another session's queued replacement feedback. */
  recoverPending?: boolean
}

export interface ReflectCoreResult {
  curated: CurateResult
  proposed: number
  flagged: string | undefined
  history: Awaited<ReturnType<typeof appendReflectionHistory>>
  usage: UsageSummary
  /** Hash of the candidate this reflection staged, read under the same lock; absent when nothing was staged. */
  candidateHash?: string
  /** The candidate as it was before this reflection staged its changes, if one existed. */
  previousCandidate?: Lessons.Lesson[]
}

/** Decode and screen persisted state before resolving or calling a model. */
export async function prepareReflection(root: string, name: string, applyPaths?: string[]) {
  return Store.transaction(root, async () => {
    const raw = (await Store.readCandidate(root, name)) ?? (await Store.readPromoted(root, name))
    if (raw !== undefined) {
      const bad = Store.validateCandidate(name, raw, { allowOverlap: true, grandfathered: await Store.grandfathered(root, name) })
      if (bad) throw new Error(`Unsafe rule store: ${bad}. Repair it or run \`learn reject\` before reflecting.`)
    }
    const pb = await Store.loadCandidate(root, name, { applyPaths })
    await Store.readHarmfulFrom(root, name)
    await Store.readPendingReplacements(root, name)
    return pb
  })
}

export async function reflectCore(input: ReflectCoreInput): Promise<ReflectCoreResult> {
  const { root, name } = input
  const tracker = createUsageTracker()
  const generate: Generate = (request) => input.generate(request, tracker.add)
  const flagged = flagSuspiciousFeedback(input.feedback)
  const digest = buildDigest(input.source)
  const snapshot = await prepareReflection(root, name, input.applyPaths)
  const originalText = new Map(Playbook.bullets(snapshot).map((b) => [b.id, b.text]))
  const recurrence = await analyzeRecurrence(root, { name }).catch((error) => {
    log.warn("learn recurrence unavailable", { error })
    return undefined
  })
  const bullets = Playbook.bullets(snapshot).map((bullet) => ({
    ...bullet, ...(recurrence ? { recurred: recurrenceHint(recurrence, name, bullet) } : {}),
  }))
  const propose = (request: Parameters<typeof reflect>[0]) => reflect(request, generate).catch((e) => {
    throw new Error(`Model call failed (${input.modelLabel ?? "the default model"}): ${errText(e)}`)
  })
  const deltas = await propose({ digest, feedback: input.feedback, kind: input.kind, bullets })
  let repairs: Delta[] = []
  let repairSnapshot: Playbook.Bullet[] = []
  // Reuse provisional ADD ids when re-curating after replacement generation so any model-declared
  // coexistence still names the same bullet. Freshness checks below reject changed relationships.
  const allocated: string[] = []
  const allocator = () => {
    let index = 0
    return (taken: Iterable<string> = []) => {
      const used = new Set(taken)
      if (!allocated[index] || used.has(allocated[index])) allocated[index] = Playbook.newId(used)
      return allocated[index++]
    }
  }
  const relationships = (result: CurateResult) => {
    for (const rejection of result.rejected) {
      if (!rejection.reason.startsWith("overlaps ")) continue
      const delta = rejection.delta
      const text = normalizeText(delta.text ?? "")
      const conflicts = result.next.filter((b) => b.id !== delta.supersedes && b.id !== (delta.op === "EDIT" ? delta.id : undefined) &&
        !delta.coexists?.includes(b.id) && sharedAnchors(text, b.text).length).map((b) => b.id)
      if (conflicts.length) rejection.conflicts = conflicts
    }
  }
  const prepare = async (newId: typeof Playbook.newId) => {
    if (input.signalIDs) {
      const open = new Set((await Signals.listSignals(root, {}, name)).map((s) => s.id))
      if (input.signalIDs.some((id) => !open.has(id)))
        throw new Error("Some feedback signals were already consumed by another reflection; re-run reflect for the remaining signals.")
    }
    // The model ran without the lock. Re-read and re-curate against the current candidate so
    // intervening reflections, promotions, and manual edits cannot be overwritten by this snapshot.
    const pb = await prepareReflection(root, name, input.applyPaths)
    const bullets = Playbook.bullets(pb)
    // Compare before our own ADDs and EDITs so replacement eviction can distinguish them from
    // concurrent changes that must remain protected for this entire reflection.
    const protectedIDs = new Set(bullets.filter((b) => originalText.get(b.id) !== b.text).map((b) => b.id))
    const curated = curate(bullets, deltas, {
      newId,
      maxStored: input.maxStored,
      snapshot: Playbook.bullets(snapshot),
      feedbackId: Store.feedbackId(input.feedback, input.origin),
      harmfulFrom: await Store.readHarmfulFrom(root, name),
    })
    relationships(curated)
    const retried = [] as CurateResult["rejected"]
    if (repairs.length) {
      const repaired = curate(curated.next, repairs, {
        newId, maxStored: input.maxStored, snapshot: repairSnapshot,
        feedbackId: Store.feedbackId(input.feedback, input.origin),
        harmfulFrom: curated.harmfulFrom, priorApplied: curated.applied, original: bullets,
      })
      // A retry may abstain or propose unrelated work; then the original rejection stands.
      const sent = curated.rejected.filter((r) => r.conflicts?.length).slice(0, MAX_REPAIRS)
      curated.rejected = curated.rejected.filter((r) => {
        if (!sent.includes(r) || !settled(r, sent, curated.next, repaired)) return true
        retried.push(r)
        return false
      })
      curated.next = repaired.next
      curated.harmfulFrom = repaired.harmfulFrom
      curated.applied.push(...repaired.applied)
      curated.rejected.push(...repaired.rejected)
    }
    // Stale proposals keep feedback open, as before. All other rejections consume it after a
    // successful model call, even if no safe proposal remains. Repair deltas share that outcome.
    const proposals = deltas.length + repairs.length
    const onlyRejected = proposals > 0 && curated.rejected.length === proposals
    const removed = bullets.filter((b) =>
      !curated.next.some((n) => n.id === b.id) &&
      curated.applied.some((a) => a.op === "REMOVE" && a.id === b.id && a.note !== "cap eviction") &&
      !curated.next.some((n) => {
        // Only the final text and its relationship declarations can replace a removed rule.
        const change = curated.applied.findLast((a) => (a.op === "ADD" || a.op === "EDIT") && a.id === n.id)
        return change && (change.supersedes === b.id ||
          (!change.coexists?.includes(b.id) && sharedAnchors(n.text, b.text).length > 0))
      }),
    )
    const pending = await Store.readPendingReplacements(root, name)
    for (const bullet of removed) {
      if (pending.some((p) => p.id === bullet.id && p.text === bullet.text)) continue
      pending.push({
        id: bullet.id,
        text: redactSecrets(bullet.text),
        reasons: [...new Set([...deltas, ...repairs, ...curated.applied]
          .filter((d) => d.id === bullet.id && (d.op === "HARMFUL" || d.op === "REMOVE"))
          .map((d) => feedbackText(d.reason)))],
        feedback: feedbackText(input.feedback),
        kind: input.kind,
        attempts: 0,
      })
    }
    return { pb, bullets, curated, pending, onlyRejected, protectedIDs, retried }
  }
  const key = (record: Store.PendingReplacement) => JSON.stringify([
    record.id, record.text, record.reasons, record.feedback, record.kind, record.attempts,
  ])
  const overlaps = (bullets: Playbook.Bullet[], record: Store.PendingReplacement) =>
    bullets.filter((b) => sharedAnchors(b.text, record.text).length > 0)
  const context = (bullets: Playbook.Bullet[]) => JSON.stringify(bullets.map((b) => [b.id, b.text, b.coexists ?? []]))
  const applyReplacement = (
    curated: CurateResult,
    record: Store.PendingReplacement,
    replacement: NonNullable<Awaited<ReturnType<typeof replace>>>,
    newId: typeof Playbook.newId,
    snapshot: Playbook.Bullet[],
    protectedIDs: Set<string>,
    original: Playbook.Bullet[],
  ) => {
    const result = curate(curated.next, [{ op: "ADD", ...replacement, reason: `replacement for ${record.id}` }], {
      newId,
      // Omitted ids also count as changed. Preserve edits from either unlocked model call.
      snapshot: snapshot.filter((b) => !protectedIDs.has(b.id)),
      coexistSnapshot: snapshot,
      original,
      harmfulFrom: curated.harmfulFrom,
      priorApplied: curated.applied,
      maxStored: input.maxStored,
    })
    curated.next = result.next
    curated.harmfulFrom = result.harmfulFrom
    curated.applied.push(...result.applied.map((a) => a.op === "ADD" ? { ...a, note: "replacement" } : a))
    curated.rejected.push(...result.rejected)
    return result.applied.find((a) => a.op === "ADD")?.id
  }
  let newId = allocator()
  let planned = await Store.transaction(root, () => prepare(newId))
  // A fresh reflection must reconsider stale evidence; do not launder it through a repair snapshot.
  const ambiguous = planned.curated.rejected.some((r) => r.reason === "changed concurrently; will be reconsidered")
    ? [] : planned.curated.rejected.filter((r) => r.conflicts?.length).slice(0, MAX_REPAIRS)
  // Spend one of the existing three follow-up slots on relationship repair. Never remove a rule
  // merely to enter pending-replacement recovery; the reflector must name the relationship first.
  if (ambiguous.length) {
    repairSnapshot = planned.curated.next.map((b) => ({ ...b }))
    repairs = await propose({ digest, feedback: input.feedback, kind: input.kind,
      bullets: repairSnapshot, rejected: ambiguous })
    newId = allocator()
    planned = await Store.transaction(root, () => prepare(newId))
  }
  const generated = new Map<string, {
    snapshot: Playbook.Bullet[]
    replacement: Awaited<ReturnType<typeof replace>> | undefined
  }>()
  // Both model calls run outside the lock. Nothing from this plan is published until the final
  // transaction re-reads the candidate, signals and recovery queue and checks each model's context.
  for (const record of planned.pending.slice(0, input.recoverPending === false ? 0 : MAX_REPLACEMENTS - (ambiguous.length ? 1 : 0))) {
    const snapshot = planned.curated.next
    const replacement = await replace({
      ...record,
      feedbackExcerpt: record.feedback,
      bullets: overlaps(snapshot, record),
    }, generate).catch((e) => {
      log.warn("replacement failed; keeping removal", { id: record.id, error: redactSecrets(errText(e)) })
      return undefined
    })
    generated.set(key(record), { snapshot, replacement })
    if (replacement) applyReplacement(planned.curated, record, replacement, newId, snapshot, planned.protectedIDs, planned.bullets)
  }
  return Store.transaction(root, async () => {
    await input.beforeCommit?.()
    const newId = allocator()
    const { pb, bullets, curated, pending, onlyRejected, protectedIDs, retried } = await prepare(newId)
    const resolved = new Set<Store.PendingReplacement>()
    const replacements = new Map<Store.PendingReplacement, string>()
    // New or changed recoveries remain queued, unattempted. Older recoveries keep their priority.
    for (const record of pending.slice(0, MAX_REPLACEMENTS)) {
      const proposal = generated.get(key(record))
      if (!proposal) continue
      const { snapshot, replacement } = proposal
      if (context(overlaps(snapshot, record)) !== context(overlaps(curated.next, record))) {
        if (replacement) curated.rejected.push({
          delta: { op: "ADD", ...replacement, reason: `replacement for ${record.id}` },
          reason: "changed concurrently; will be reconsidered",
        })
        continue
      }
      record.attempts++
      if (replacement === null) {
        resolved.add(record)
        continue
      }
      if (!replacement) continue
      const id = applyReplacement(curated, record, replacement, newId, snapshot, protectedIDs, bullets)
      if (id) replacements.set(record, id)
    }
    const remaining = pending.filter((record) => {
      if (input.recoverPending === false) return true
      if (resolved.has(record) || curated.next.some((b) => b.id === replacements.get(record))) return false
      if (record.attempts < MAX_REPLACEMENT_ATTEMPTS) return true
      log.warn("pending replacement expired", { id: record.id, attempts: record.attempts })
      return false
    })
    await input.beforeCommit?.()
    const previousCandidate = curated.applied.length > 0 ? await Store.loadCandidateLessons(root, name) : undefined
    if (curated.applied.length > 0) {
      const replacements = Object.fromEntries(
        curated.applied.flatMap((a) => (a.op === "ADD" && a.supersedes && a.id ? [[a.supersedes, a.id]] : [])),
      )
      await Store.saveCandidate(root, name, Playbook.withBullets(pb, curated.next, replacements), curated.applied)
    }
    // Auto-promote must publish exactly this snapshot, never a candidate edited after the lock is released.
    const staged = curated.applied.length > 0 ? await Store.readCandidate(root, name) : undefined
    const candidateHash = staged === undefined ? undefined : Store.sha256(Lessons.canonical(Lessons.parse(staged)))
    await Store.writePendingReplacements(root, name, remaining)
    await Store.writeHarmfulFrom(root, name, curated.harmfulFrom)
    const history = await appendReflectionHistory(root, name, {
      action: "reflect",
      outcome: onlyRejected ? "rejected" : curated.applied.length ? "applied" : "noop",
      session: input.session,
      feedbackKind: input.kind,
      feedbackHash: Store.sha256(input.feedback),
      feedbackFlagged: flagged ? true : undefined,
      applied: curated.applied.map((delta) => ({
        ...delta,
        text: delta.text === undefined ? undefined : historyText(delta.text),
        reason: historyText(delta.reason),
        ...(delta.removed ? { removed: { ...delta.removed, text: historyText(delta.removed.text) } } : {}),
      })),
      rejected: [...retried.map((r) => ({ ...r, reason: REPAIRED_PREFIX + r.reason })), ...curated.rejected].map(({ delta, reason }) => ({
        delta: { ...delta, text: delta.text === undefined ? undefined : historyText(delta.text), reason: historyText(delta.reason) },
        reason: historyText(reason),
      })),
      usage: tracker.usage,
    })
    const changedConcurrently = curated.rejected.some((r) => r.reason === "changed concurrently; will be reconsidered")
    if (input.signalIDs && !changedConcurrently) {
      // Publication has started, so finish consumption even if cancellation arrives during writes.
      // Returning cancellation here would let a retry apply the already-published feedback twice.
      await Signals.consumeSignals(root, input.signalIDs, `reflect@${history.ts}`, name)
    }
    return { curated, proposed: deltas.length + repairs.length, flagged, history, usage: tracker.usage, candidateHash, previousCandidate }
  })
}

export async function sourceFromSession(sessionID: string, context?: InstanceContext): Promise<DigestSource> {
  const { SessionID } = await import("../../session/schema")
  const sid = SessionID.make(sessionID)
  if (context) {
    const [{ Effect }, { Session }, { AppRuntime }, { InstanceRef }] = await Promise.all([
      import("effect"),
      import("../../session/session"),
      import("@/effect/app-runtime"),
      import("@/effect/instance-ref"),
    ])
    return AppRuntime.runPromise(Effect.gen(function* () {
      const session = yield* Session.Service
      yield* session.get(sid).pipe(Effect.mapError(() => new Error(
        `Session not found: ${sessionID}. For a session from another project, use --trajectory.`,
      )))
      const messages = yield* session.messages({ sessionID: sid })
      // The Effect facade exposes core message brands; its runtime values are the same MessageV2 records.
      return sourceFromMessages(messages as unknown as Parameters<typeof sourceFromMessages>[0])
    }).pipe(Effect.provideService(InstanceRef, context)))
  }
  const { Session } = await import("../../session")
  try {
    await Session.get(sid)
  } catch {
    throw new Error(`Session not found: ${sessionID}. For a session from another project, use --trajectory.`)
  }
  return sourceFromMessages(await Session.messages({ sessionID: sid }))
}

export interface ReflectSessionInput {
  root: string
  name: string
  sessionID: string
  /** Called only when the session has open signals, so a model is not resolved for nothing. */
  getGenerate: (source: DigestSource) => Promise<Generate>
  applyPaths?: string[]
  maxStored?: number
  modelLabel?: string
  loadSource?: (sessionID: string) => Promise<DigestSource>
  /** Startup recovery only includes feedback present in its initial snapshot. */
  signalIDs?: readonly string[]
  /** Rechecked after async preparation and before every model call/publication. */
  shouldContinue?: () => boolean
  claimManager?: typeof processClaims
  recoverPending?: boolean
}

export type ReflectSessionResult =
  | { status: "none" }
  | { status: "done"; result: ReflectCoreResult; signals: Signals.Signal[]; kind: FeedbackKind }

/**
 * Reflects on a session's open signals. They are marked consumed (by the history entry) only after the
 * reflection succeeded; any failure leaves them open for a retry.
 */
export async function reflectSessionSignals(input: ReflectSessionInput): Promise<ReflectSessionResult> {
  if (input.shouldContinue?.() === false) return { status: "none" }
  await Signals.flushWrites()
  const wanted = input.signalIDs && new Set(input.signalIDs)
  const open = (await Signals.listSignals(input.root, { session: input.sessionID }, input.name))
    .filter((signal) => !wanted || wanted.has(signal.id))
  if (open.length === 0) return { status: "none" }
  // Include whole signals only. feedbackText clips by this same budget, so anything left out
  // stays open for the next reflection, including after a successful no-op response.
  const signals: Signals.Signal[] = []
  for (const signal of open) {
    if (Signals.feedbackFromSignals([...signals, signal]).text.trim().length > FEEDBACK_CAP) break
    signals.push(signal)
  }
  if (signals.length === 0) throw new Error("The first signal exceeds the reflection feedback budget.")
  const ids = signals.map((signal) => signal.id)
  const claim = await (input.claimManager ?? processClaims).acquire(input.root, input.name, ids)
  if (!claim) return { status: "none" }
  let cancelled = false
  const continuing = () => {
    if (input.shouldContinue?.() !== false) return
    cancelled = true
    throw new Error("Learning reflection cancelled; signals remain open.")
  }
  const check = async () => {
    await claim.assert()
    continuing()
  }
  try {
    await check()
    const { kind, text } = Signals.feedbackFromSignals(signals)
    // The CLI's explicit external bucket accepts user feedback as well as review and CI text.
    // altimate_change start — workspace rules: a host agent's session has no transcript here either
    const external = input.sessionID === Signals.EXTERNAL_SESSION || Signals.isHostSession(input.sessionID) ||
      signals.every((s) => s.kind === "review" || s.kind === "ci")
    // altimate_change end
    const load = input.loadSource ?? sourceFromSession
    const source = await load(input.sessionID).catch((e) => {
      if (external) return { prompts: [], calls: [] } as DigestSource
      throw e
    })
    await prepareReflection(input.root, input.name, input.applyPaths)
    await check()
    continuing()
    const generate = await input.getGenerate(source)
    const result = await reflectCore({
      root: input.root,
      name: input.name,
      source,
      feedback: text,
      kind,
      origin: input.sessionID,
      session: input.sessionID,
      generate: async (request, onUsage) => {
        await check()
        // No async boundary between the last disposal/deadline check and invoking the provider.
        continuing()
        return generate(request, onUsage)
      },
      beforeCommit: check,
      applyPaths: input.applyPaths,
      maxStored: input.maxStored,
      modelLabel: input.modelLabel ?? (source.model ? `model ${source.model.providerID}/${source.model.modelID}` : undefined),
      signalIDs: ids,
      recoverPending: input.recoverPending,
    })
    return { status: "done", result, signals, kind }
  } catch (error) {
    if (cancelled) return { status: "none" }
    throw error
  } finally {
    await claim.release()
  }
}

export const candidatePath = (root: string, name: string) => path.relative(root, Store.paths(root, name).candidate)
