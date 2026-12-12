import { Hosted } from "@opencode-ai/core/flag/hosted"
// altimate_change - new file
//
// Workspace rules sync for a linked project:
//
// - Pull (`POST /rules/sync`): the approved rules for this repository into the `workspace-rules` store mirror, the
//   workspace settings, and this person's proposals the owner reviewed since the last pull. Each review
//   becomes a notice (`rule.proposal.reviewed`): "approved", or "rejected" with the owner's reason.
// - Push: the outbox of proposals the person sent from a card (or bootstrap), then "Approve now" for an
//   owner who chose it. Offline-safe: an unsent proposal stays queued for the next run, across key rotations and
//   sign-ins of the same person (the scope is the user, not the key). One sender per checkout across processes.
// - Usage: per rule version, the sessions it was delivered in (`applied`, each session once) and sessions where the
//   person corrected the same topic after it was shown (`corrected_again`, from recurrence).
//
// Timing: a pull at session start (bounded wait), then every `REFRESH_MS` in the background, plus
// "Sync now". Never throws to an automatic caller: failures are recorded and reported.
import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import { Log } from "@/util/log"
import { Flock } from "@opencode-ai/core/util/flock"
import { learnEnabled, workspacesOn } from "../learn/config"
import * as SafeFS from "../learn/safe-fs"
import type { ActAs } from "../workspace/api-client"
import { Bus } from "@/bus"
import { RulesApi, RulesApiError, type ProposalItem, type ProposalResult } from "./api"
import { RuleEvents } from "./events"
import { RulesStore, type Scope, type State } from "./store"
import { RulesTelemetry, type SyncTrigger } from "./telemetry"

const log = Log.create({ service: "rules.sync" })
export const REFRESH_MS = 5 * 60_000
export const SESSION_WAIT_MS = 2_000
export const MAX_PROPOSALS = 50
const MAX_USAGE_DELTA = 50
/** How recently a session's snapshot must have been written for its rules to be counted. */
const USAGE_COUNT_MS = 30 * 24 * 60 * 60_000
/** How long a reported (session, rule) pair is remembered after its session's snapshot was last written: longer than
 * `USAGE_COUNT_MS`, so nothing countable is ever forgotten. */
const USAGE_PAIR_MS = 3 * USAGE_COUNT_MS
/** The server's per-batch limit on usage items (`MAX_USAGE_ITEMS`). */
const MAX_USAGE_ITEMS = 500

type LearnConfig = { enabled?: boolean } | undefined

/** `code`: a stable value for telemetry; `reason` is for people. */
export type Context =
  | { status: "off"; code: "learning_off"; reason: string }
  | { status: "skipped"; code: SkipCode; reason: string; unlinked?: boolean }
  | { status: "ready"; scope: Scope; actAs: ActAs }

type SkipCode = "not_signed_in" | "not_linked" | "link_unconfirmed" | "no_remote" | "account_changed" | "account_unconfirmed"

/** The signed-in user per credential digest, for this process: one `GET /users/me` per key, not per run. */
const principals = new Map<string, string>()

/** Rules need learning on and workspaces on. */
export function rulesEnabled(learn: LearnConfig, env: NodeJS.ProcessEnv = process.env): boolean {
  return !Hosted.enabled() && learnEnabled(learn, env) && workspacesOn(env)
}

/** Resolve the gate and scope. Binding resolution may ask the server; never call this under the learn lock. */
export async function context(directory: string, learn: LearnConfig): Promise<Context> {
  if (Hosted.enabled()) return { status: "off", code: "learning_off", reason: "hosted profile disables workspace rules sync" }
  if (!rulesEnabled(learn)) return { status: "off", code: "learning_off", reason: "learning or workspaces are turned off" }
  const [{ WorkspaceApi }, { resolveBindingOutcome, credentialDigest, accountDigest }] = await Promise.all([
    import("../workspace/api-client"),
    import("../workspace/state"),
  ])
  const actAs = await WorkspaceApi.captureCredentials()
  if (!actAs) return { status: "skipped", code: "not_signed_in", reason: "not signed in to Altimate" }
  const outcome = await resolveBindingOutcome(directory).catch(() => ({ status: "unknown" as const }))
  if (outcome.status === "unbound") return { status: "skipped", code: "not_linked", reason: "this project is not linked to a workspace", unlinked: true }
  if (outcome.status !== "bound") return { status: "skipped", code: "link_unconfirmed", reason: "the workspace link could not be confirmed" }
  if (!outcome.binding.repoRemote) return { status: "skipped", code: "no_remote", reason: "this project is linked by its path, and workspace rules need a git remote on the link (add a remote if the project has none, then run `altimate-code link`)" }
  const digest = credentialDigest(actAs.url, actAs.instance, actAs.apiKey)
  // The binding was resolved with the ambient credential: it must still be the captured one.
  if ((await accountDigest()) !== digest) return { status: "skipped", code: "account_changed", reason: "the Altimate account changed" }
  // Queued state belongs to a person, not to a key: rotating the key or signing in again keeps it, another user on
  // the same tenant does not. Unknown for now (the server did not answer): skipped, nothing reset.
  const account = await accountOf(actAs)
  if (!account) return { status: "skipped", code: "account_unconfirmed", reason: "the Altimate account could not be confirmed" }
  return {
    status: "ready",
    actAs,
    scope: {
      apiUrl: actAs.url.replace(/\/+$/, ""),
      tenant: actAs.instance,
      account,
      datamateId: outcome.binding.datamateId,
      repoRemote: outcome.binding.repoRemote,
    },
  }
}

/** Forget who each credential signs in as: a fresh process, for tests. */
export function forgetAccountsForTest(): void {
  principals.clear()
}

/** `accountOf` from what this process already knows, asking no server: undefined until `accountOf` has answered. */
export async function knownAccount(actAs: ActAs): Promise<string | undefined> {
  const { credentialDigest } = await import("../workspace/state")
  return principals.get(credentialDigest(actAs.url, actAs.instance, actAs.apiKey))
}

/** The person `actAs` signs in as (`user:<id>`), asked once per credential per process; undefined while the server
 * cannot say. Per-person state (rules, workspace review notices) is keyed by it, never by the key. */
export async function accountOf(actAs: ActAs): Promise<string | undefined> {
  const { WorkspaceApi } = await import("../workspace/api-client")
  const { credentialDigest } = await import("../workspace/state")
  const digest = credentialDigest(actAs.url, actAs.instance, actAs.apiKey)
  const known = principals.get(digest)
  if (known) return known
  const id = await WorkspaceApi.whoami(actAs).catch(() => undefined)
  if (id === undefined) return undefined
  const account = `user:${id}`
  principals.set(digest, account)
  return account
}

type Ready = Extract<Context, { status: "ready" }>

export interface PullResult {
  ok: boolean
  error?: string
  rules: number
  pending: number
  notices: State["notices"]
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** State pulled for another account, workspace or remote is dropped, outbox included: it never reaches this scope.
 * Decided and done in one locked write, so a proposal queued meanwhile is counted, never lost unsaid. */
export async function adopt(root: string, ctx: Ready): Promise<{ state: State; same: boolean }> {
  const state = await RulesStore.read(root)
  if (!state.scope || RulesStore.sameScope(state.scope, ctx.scope)) return { state, same: !!state.scope }
  let changed = false
  const after = await RulesStore.update(root, (s) => {
    if (!s.scope || RulesStore.sameScope(s.scope, ctx.scope)) return
    changed = true
    const dropped = s.outbox.length
    // The state now belongs to this scope: a run still finishing for the old one does not write into it (`pushLocked`).
    const next: State = { ...RulesStore.cleared(s), scope: ctx.scope }
    // Said, not silent: the person was told these were queued.
    if (dropped) next.scope_drop = { count: dropped, at: new Date().toISOString() }
    return next
  })
  return { state: after, same: !changed }
}

/** The state belongs to this run's account and workspace, or to none yet. */
const ownedBy = (state: State, ctx: Ready) => !state.scope || RulesStore.sameScope(state.scope, ctx.scope)

// altimate_change start — workspace review: request changes
/** How long a proposal closed from here is remembered against pulls that started before it (well past any pull). */
const CLOSED_LOCALLY_MS = 10 * 60_000
/** Statuses only the author sets (`actOnRule`): withdrawn, or replaced by a new wording. */
const AUTHOR_CLOSED: ReadonlySet<string> = new Set(["withdrawn", "superseded"])

/** The closures a pull that started at `startedSeq` (and `started`, for one recorded before sequence numbers) cannot
 * know about. */
function fenced(closed: State["closed_locally"], startedSeq: number, started: string): State["closed_locally"] {
  return closed.filter((c) => (c.seq !== undefined ? c.seq > startedSeq : c.at >= started))
}

/** A proposal sent back for changes that a pull no longer lists, while a new one of the same kind (`change`) on its rule
 * key appeared: sent again (this client's answer was lost, or another machine sent it). `/rules` lists `sent`, so the
 * old row reads replaced and the new one is added, to be withdrawn from here. Of two that fit, the latest one. */
function resentElsewhere(state: State, previous: State["my_pending"]): void {
  const listed = new Set(state.my_pending.map((p) => p.public_id))
  for (const next of state.my_pending) {
    if (state.sent.some((s) => s.public_id === next.public_id)) continue
    const old = previous
      .filter(
        (p) =>
          p.rule_key === next.rule_key &&
          p.change === next.change &&
          p.status === "changes_requested" &&
          !listed.has(p.public_id) &&
          state.sent.some((s) => s.public_id === p.public_id),
      )
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0]
    if (!old) continue
    const at = next.created_at
    const sent = state.sent.find((s) => s.public_id === old.public_id)!
    Object.assign(sent, { status: "superseded", updated_at: at })
    delete sent.reason
    delete sent.reviewer
    state.sent.push({ public_id: next.public_id, text: next.text, change: next.change, status: next.status ?? "pending", sent_at: at, updated_at: at })
  }
}

/** A sent row still read as waiting although a decision on it is recorded (an answer that came after the decision was
 * pulled wrote it back): it takes the latest recorded decision. */
function settleDecided(state: State, closed: ReadonlySet<string>): void {
  for (const sent of state.sent) {
    if (sent.status !== "pending" || closed.has(sent.public_id)) continue
    const latest = state.notices
      .filter((n) => n.public_id === sent.public_id)
      .reduce<State["notices"][number] | undefined>((a, n) => (!a || Date.parse(n.at) >= Date.parse(a.at) ? n : a), undefined)
    if (!latest) continue
    Object.assign(sent, { status: latest.status, updated_at: latest.at })
    if (latest.reason) sent.reason = latest.reason
    if (latest.reviewer) sent.reviewer = latest.reviewer
  }
}
// altimate_change end

export async function pull(root: string, ctx: Ready): Promise<PullResult> {
  const { credentialDigest } = await import("../workspace/state")
  const pulledWith = credentialDigest(ctx.actAs.url, ctx.actAs.instance, ctx.actAs.apiKey)
  const { state: before, same } = await adopt(root, ctx)
  // altimate_change start — workspace review: request changes
  const started = new Date().toISOString()
  // Closures recorded after this are later than anything this answer can know (`fenced`).
  const startedSeq = before.close_seq
  // altimate_change end
  try {
    const response = await RulesApi.sync(ctx.actAs, ctx.scope.datamateId, {
      repo_remote: ctx.scope.repoRemote,
      ...(same && before.revision !== undefined ? { known_revision: before.revision } : {}),
      ...(same && before.cursor ? { reviewed_since: before.cursor } : {}),
    })
    const fresh: State["notices"] = []
    let applied = true
    // Stamped only while the credential that pulled is still the one signed in: another process may have signed in as
    // someone else while this pull ran.
    const { accountDigest } = await import("../workspace/state")
    const current = (await accountDigest().catch(() => null)) === pulledWith
    const state = await RulesStore.update(root, (state) => {
      // Applied only to the state it was asked for: another process may have adopted another account or workspace, or
      // pulled a newer revision, while this answer was on its way.
      if (!ownedBy(state, ctx) || (state.revision !== undefined && response.revision < state.revision)) return void (applied = false)
      state.scope = ctx.scope
      state.workspace = {
        name: response.workspace_name,
        owner_name: response.owner_name ?? null,
        is_owner: response.is_owner,
        ...(response.role ? { role: response.role } : {}),
      }
      state.settings = response.settings
      // A rule this version could not read was skipped: without the revision, the next pull fetches the full list
      // (a known revision would answer `unchanged` and the rule would stay missing).
      state.revision = response.skipped ? undefined : response.revision
      state.cursor = response.cursor
      state.pulled_at = new Date().toISOString()
      if (current) state.pulled_with = pulledWith
      else delete state.pulled_with
      const unreadable = [
        response.skipped
          ? `${response.skipped} team ${response.skipped === 1 ? "rule" : "rules"} could not be read by this version of altimate-code, or did not pass the rule lint (one line, no commands, links or secrets), and ${response.skipped === 1 ? "is" : "are"} not delivered`
          : undefined,
        // The person's own proposals waiting for review reach their sessions too; one left out is said, not dropped.
        response.pending_skipped
          ? `${response.pending_skipped} of your proposals waiting for review could not be read by this version of altimate-code, or did not pass the rule lint, and ${response.pending_skipped === 1 ? "is" : "are"} not in your sessions until approved`
          : undefined,
      ].filter(Boolean)
      state.last_error = unreadable.length ? unreadable.join("; ") : undefined
      if (!response.unchanged) state.rules = response.rules
      // Always in the answer, `unchanged` or not (none from a server older than workspace review).
      // altimate_change start — workspace review: request changes
      // Closed here after this pull started: not brought back, and a resend's new proposal, which this answer cannot
      // know, stays open. The waiting count follows the same correction.
      const fence = fenced(state.closed_locally, startedSeq, started)
      const closed = new Set(fence.map((c) => c.public_id))
      const listed = response.my_pending.filter((p) => !closed.has(p.public_id))
      // Not one closed here since (the new proposal withdrawn too), nor one this answer, or an earlier one, says was
      // decided already.
      const decidedIds = new Set([...response.my_reviewed.map((r) => r.public_id), ...state.notices.map((n) => n.public_id)])
      const reopened = fence.flatMap((c) =>
        c.replaced_by &&
        !closed.has(c.replaced_by.public_id) &&
        !decidedIds.has(c.replaced_by.public_id) &&
        !listed.some((p) => p.public_id === c.replaced_by!.public_id)
          ? [c.replaced_by]
          : [],
      )
      const waiting = (p: { status?: string }) => (p.status ?? "pending") === "pending"
      const dropped = response.my_pending.filter((p) => closed.has(p.public_id) && waiting(p)).length
      state.pending_count = Math.max(0, response.pending_count - dropped + reopened.filter(waiting).length)
      const previous = state.my_pending
      state.my_pending = [...listed, ...reopened]
      resentElsewhere(state, previous)
      state.closed_locally = state.closed_locally.filter((c) => Date.now() - Date.parse(c.at) < CLOSED_LOCALLY_MS)
      // altimate_change end
      for (const reviewed of response.my_reviewed) {
        if (state.notices.some((n) => n.public_id === reviewed.public_id && n.status === reviewed.status)) continue
        const notice = {
          public_id: reviewed.public_id,
          status: reviewed.status,
          text: reviewed.text,
          ...(reviewed.review_reason ? { reason: reviewed.review_reason } : {}),
          ...(reviewed.reviewed_by_name ? { reviewer: reviewed.reviewed_by_name } : {}),
          at: reviewed.reviewed_at ?? reviewed.updated_at,
        }
        state.notices.push(notice)
        fresh.push(notice)
        const sent = state.sent.find((s) => s.public_id === reviewed.public_id)
        // altimate_change start — workspace review: request changes (the author's own closure is not undone by an
        // earlier send-back reported again)
        if (sent && !closed.has(sent.public_id) && !(AUTHOR_CLOSED.has(sent.status) && reviewed.status === "changes_requested"))
          Object.assign(sent, { status: reviewed.status, reason: notice.reason, reviewer: notice.reviewer, updated_at: notice.at })
        // altimate_change end
      }
      // altimate_change start — workspace review: request changes
      settleDecided(state, closed)
      // altimate_change end
    })
    if (!applied) log.info("rules pull answer superseded; not applied")
    return { ok: true, rules: state.rules.length, pending: state.pending_count, notices: fresh }
  } catch (error) {
    // Like an answer, a failure only changes the state it was for.
    if (error instanceof RulesApiError && (error.kind === "workspace_not_found" || error.kind === "repo_not_bound" || error.kind === "forbidden")) {
      // The link is gone or access was taken away: stop delivering its rules. Queued proposals stay (same scope).
      await RulesStore.update(root, (state) => (ownedBy(state, ctx) ? RulesStore.cleared(state, { keepOutbox: true }) : undefined))
    } else {
      await RulesStore.update(root, (state) => { if (ownedBy(state, ctx)) state.last_error = errorText(error) })
    }
    log.warn("rules pull failed", { error: errorText(error) })
    return { ok: false, error: errorText(error), rules: before.rules.length, pending: before.pending_count, notices: [] }
  }
}

export interface PushResult {
  sent: {
    /** The outbox entry this answers. */
    id: string
    text: string
    status: string
    public_id?: string
    /** Not stored: the server refused it, or answered with a non-storing status. */
    error?: string
    approved?: boolean
    /** Stored for review, but "Approve now" failed (e.g. verification_flagged). */
    approve_error?: string
    /** "Approve now" failed for a passing reason: it is retried on the next push. */
    approve_retry?: boolean
    /** The server's code for a refused item. */
    error_code?: string
    /** Refused because the rule an edit or retire was against changed or is gone: resending cannot succeed. */
    target_gone?: boolean
  }[]
  queued: number
  /** Proposals that were not sent (kept queued). */
  error?: string
  /** A retried "Approve now" failed (the proposals themselves may all have been sent). */
  approval_error?: string
}

type OutboxEntry = State["outbox"][number]
type Outcome = { entry: OutboxEntry; result?: ProposalResult; error?: RulesApiError }

/** Send `entries`. A batch the server refused outright is retried one item at a time, so one bad item
 * cannot hold back the rest. */
async function send(ctx: Ready, entries: OutboxEntry[], split = true): Promise<Outcome[]> {
  try {
    const results = await RulesApi.propose(ctx.actAs, ctx.scope.datamateId, {
      repo_remote: ctx.scope.repoRemote,
      items: entries.map((entry) => entry.item as ProposalItem),
    })
    const byIndex = new Map(results.map((result) => [result.index, result]))
    return entries.map((entry, index) => ({ entry, result: byIndex.get(index) }))
  } catch (error) {
    const failure = error instanceof RulesApiError ? error : RulesApi.classify(error)
    // Only a refusal of the content splits the batch. Scope and credential failures (`repo_not_bound`,
    // `workspace_not_found`, `forbidden`, `auth`, `unsupported`) are about the request: every item stays queued.
    if (split && entries.length > 1 && (failure.kind === "rejected" || uncodedContent(failure))) {
      const outcomes: Outcome[] = []
      for (const entry of entries) outcomes.push(...(await send(ctx, [entry])))
      if (failure.kind === "rejected") return outcomes
      // An uncoded 400/422 (e.g. a schema validation array) can be one item or the whole request: items that fail
      // alone, while others go through, are refused; when every item fails alike, it is the request and all stay queued.
      const alone = outcomes.filter((outcome) => outcome.error && uncodedContent(outcome.error))
      if (alone.length === outcomes.length) return entries.map((entry) => ({ entry, error: failure }))
      return outcomes.map((outcome) =>
        outcome.error && uncodedContent(outcome.error)
          ? { entry: outcome.entry, error: new RulesApiError("rejected", outcome.error.message, outcome.error.code, outcome.error.status) }
          : outcome)
    }
    return entries.map((entry) => ({ entry, error: failure }))
  }
}

/** A 400/422 without a code, which `classify` keeps `transient`: maybe about one item, maybe the whole request. */
const uncodedContent = (failure: RulesApiError) =>
  failure.kind === "transient" && !failure.code && (failure.status === 400 || failure.status === 422)

/** Per-item answers that leave nothing stored for the person: the rule an edit was against changed or went away. */
const TARGET_GONE = new Set(["target_changed", "target_not_found"])

/** A failed "Approve now" worth retrying: the moment or the credential, not a decision about the rule. */
const retryableApproval = (error: unknown) => {
  const kind = error instanceof RulesApiError ? error.kind : RulesApi.classify(error).kind
  return kind === "transient" || kind === "auth"
}
const MAX_APPROVAL_ATTEMPTS = 5
/** The review was refused because the rule is already active (`invalid_status`, status `active`). */
const alreadyActive = (error: unknown) => {
  const failure = error instanceof RulesApiError ? error : RulesApi.classify(error)
  return failure.code === "invalid_status" && failure.detail?.status === "active"
}
const MAX_PUSH_OUTCOMES = 200

/** Per-item answers that are about now, not about the proposal: it stays queued and is sent again later. */
const RETRY_LATER = new Set(["too_many_pending"])

/** Per project, the outbox (ids) whose items all failed alike, one by one, after an uncoded 400/422 of the whole batch:
 * the request itself is refused. Until the outbox changes it is sent as one batch, not split again on every refresh. */
const refusedWhole = new Map<string, string>()

/** `RulesStore.update`, tried again while the learn lock is busy: what it records was already sent. Only a lock that was
 * never acquired is retried: then `change` did not run. Any other failure may come after the state was written (the
 * mirror), and running `change` again would apply it twice. */
export async function record(root: string, change: (state: State) => State | void): Promise<State> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await RulesStore.update(root, change)
    } catch (error) {
      if (attempt >= RECORD_ATTEMPTS || !LEARN_LOCK_BUSY.test(errorText(error))) throw error
      log.warn("rules state busy; recording again", { attempt, error: errorText(error) })
      await new Promise((resolve) => setTimeout(resolve, 500 * attempt))
    }
  }
}
const RECORD_ATTEMPTS = 3
/** `Flock`'s message when the learn lock (`withLearnLock`) could not be acquired in time. */
const LEARN_LOCK_BUSY = /^Timed out waiting for lock: learn-state$/

/**
 * Send the outbox. An item leaves it once the server answered for it, or refused it (`rejected`, reported
 * as an error); a transient failure, or no answer for that item, keeps it queued.
 */
export async function push(root: string, ctx: Ready): Promise<PushResult> {
  // One sender per checkout across processes (the TUI's timer, a second TUI, `learn sync`): the per-process `inflight`
  // cannot stop two of them from reading the same outbox and posting it twice. A run that finds another one sending
  // waits for it; the outcome it recorded per outbox id then answers this run's card.
  await SafeFS.mkdir(root, RulesStore.dir(root))
  try {
    return await Flock.withLock("rules-push", () => pushLocked(root, ctx), {
      dir: RulesStore.dir(root),
      staleMs: 60_000,
      timeoutMs: PUSH_LOCK_WAIT_MS,
    })
  } catch (error) {
    // Only a push lock still held by another sender after the wait: any other failure (taking the lock, sending, the
    // learn lock) is a failure of this run.
    if (!PUSH_LOCK_BUSY.test(errorText(error))) throw error
    const queued = (await RulesStore.read(root)).outbox.length
    return { sent: [], queued, ...(queued ? { error: "another sync is still sending proposals" } : {}) }
  }
}

const PUSH_LOCK_WAIT_MS = 30_000
/** `Flock`'s message when the push lock was still held by another sender after `PUSH_LOCK_WAIT_MS`. */
const PUSH_LOCK_BUSY = /^Timed out waiting for lock: rules-push$/

async function pushLocked(root: string, ctx: Ready): Promise<PushResult> {
  const state = await RulesStore.read(root)
  // The state was taken over by another account or workspace since this run started: none of it is this run's to send.
  if (!ownedBy(state, ctx)) return { sent: [], queued: 0 }
  const batch = state.outbox.slice(0, MAX_PROPOSALS)
  const retried = await retryApprovals(root, ctx, state.pending_approvals)
  if (!batch.length) return { sent: [], queued: 0, ...(retried ? { approval_error: retried } : {}) }
  const signature = batch.map((entry) => entry.id).join(",")
  const outcomes = await send(ctx, batch, refusedWhole.get(root) !== signature)
  if (batch.length > 1 && outcomes.every((outcome) => outcome.error && uncodedContent(outcome.error))) refusedWhole.set(root, signature)
  else refusedWhole.delete(root)
  const sent: PushResult["sent"] = []
  const approvals: { entry: OutboxEntry; publicId: string; version: number }[] = []
  const done = new Set<string>()
  const failed = new Map<string, string>()
  for (const { entry, result, error } of outcomes) {
    if (error) {
      // Only a refusal of this item leaves the outbox. An item that failed alone in a split batch already arrives as
      // `rejected`; anything else (a request-level failure, an uncoded 400/422 nobody can pin on one item) stays
      // queued with its error, which the card, `/rules` and `learn status` show.
      if (error.kind === "rejected") {
        done.add(entry.id)
        sent.push({ id: entry.id, text: entry.item.text, status: "rejected", error: error.message || error.code || "rejected" })
      } else failed.set(entry.id, error.message)
      continue
    }
    if (!result) {
      failed.set(entry.id, "no result from the server")
      continue
    }
    if (result.error_code && RETRY_LATER.has(result.error_code)) {
      failed.set(entry.id, result.error_detail || result.error_code)
      continue
    }
    done.add(entry.id)
    const ok = result.status === "pending" || result.status === "exists" || result.duplicate
    sent.push({
      id: entry.id,
      text: entry.item.text,
      status: result.status,
      // A refused item's `public_id` is not the person's proposal (a `stale` edit carries its target's).
      ...(ok && result.public_id ? { public_id: result.public_id } : {}),
      // Never empty: a recorded outcome without an error reads as accepted (`proposal.ts` `acted`).
      ...(!ok ? { error: result.error_detail || result.error_code || result.status } : {}),
      ...(!ok && result.error_code ? { error_code: result.error_code } : {}),
      ...(!ok && result.error_code && TARGET_GONE.has(result.error_code) ? { target_gone: true } : {}),
    })
    if (entry.approve && result.status === "pending" && result.public_id && result.version)
      approvals.push({ entry, publicId: result.public_id, version: result.version })
  }
  // Recorded before any "Approve now": what was sent leaves the outbox, and an approval to make is kept as pending, so a
  // crash or a failed write before the approval answers retries it on the next push instead of losing it.
  const now = new Date().toISOString()
  let foreign = false
  const after = await record(root, (s) => {
    if (!ownedBy(s, ctx)) return void (foreign = true)
    // An entry queued again under its id while this send ran (`enqueue` replaces it) is not what was sent: it stays.
    const version = (entry: OutboxEntry) => JSON.stringify([entry.created_at, entry.item, entry.approve])
    const sentAs = new Map(batch.map((entry) => [entry.id, version(entry)]))
    s.outbox = s.outbox.filter((entry) => !done.has(entry.id) || version(entry) !== sentAs.get(entry.id))
    for (const entry of s.outbox) {
      const error = failed.get(entry.id)
      if (error === undefined) continue
      entry.attempts += 1
      entry.last_error = error
    }
    recordOutcomes(s, sent)
    for (const approval of approvals)
      if (!s.pending_approvals.some((p) => p.public_id === approval.publicId))
        s.pending_approvals.push({ public_id: approval.publicId, version: approval.version, action: approval.entry.approve!, attempts: 0 })
    for (const row of sent) {
      if (!row.public_id || row.status === "exists") continue
      const existing = s.sent.find((x) => x.public_id === row.public_id)
      const change = batch.find((b) => b.id === row.id)?.item.change ?? "add"
      if (existing) Object.assign(existing, { status: row.status, updated_at: now })
      else {
        s.sent.push({ public_id: row.public_id, text: row.text, change, status: row.status, sent_at: now, updated_at: now })
        // A proposal the server already had (a resend answered as a duplicate) is counted by the next pull, not again.
        if (row.status === "pending") s.pending_count += 1
      }
    }
  })
  if (foreign) {
    log.warn("rules state changed scope while proposals were sent; their answers were not recorded")
    return { sent: [], queued: after.outbox.length }
  }
  /** Approvals answered here, for good or not: they leave `pending_approvals`; a passing failure stays with one attempt. */
  const settled = new Set<string>()
  const retry = new Set<string>()
  for (const approval of approvals) {
    const row = sent.find((s) => s.public_id === approval.publicId)
    try {
      const reviewed = await RulesApi.review(ctx.actAs, ctx.scope.datamateId, approval.publicId, {
        action: approval.entry.approve!,
        expected_version: approval.version,
      })
      if (row) Object.assign(row, { status: reviewed.status, approved: true })
      settled.add(approval.publicId)
    } catch (error) {
      if (row) row.approve_error = errorText(error)
      if (retryableApproval(error)) {
        if (row) row.approve_retry = true
        retry.add(approval.publicId)
      } else settled.add(approval.publicId)
    }
  }
  if (approvals.length)
    await record(root, (s) => {
      if (!ownedBy(s, ctx)) return
      s.pending_approvals = s.pending_approvals.flatMap((p) =>
        settled.has(p.public_id) ? [] : retry.has(p.public_id) ? [{ ...p, attempts: Math.max(p.attempts, 1) }] : [p])
      const answered = sent.filter((row) => approvals.some((a) => a.publicId === row.public_id))
      recordOutcomes(s, answered)
      for (const row of answered) {
        const existing = s.sent.find((x) => x.public_id === row.public_id)
        if (!existing || existing.status === row.status) continue
        if (existing.status === "pending") s.pending_count = Math.max(0, s.pending_count - 1)
        Object.assign(existing, { status: row.status, updated_at: now })
      }
    })
  const error = failed.size ? [...failed.values()][0] : undefined
  return { sent, queued: after.outbox.length, ...(error ? { error } : {}), ...(retried ? { approval_error: retried } : {}) }
}

/** Keep each row's answer per outbox id (capped), for a card whose proposal another run sent. */
function recordOutcomes(s: State, rows: PushResult["sent"]) {
  for (const row of rows) s.push_outcomes[row.id] = toRecorded(row)
  // A stored proposal's outcome is kept while the proposal is: it says the send acted.
  const open = new Set(s.proposals.map((p) => p.card.id))
  const ids = Object.keys(s.push_outcomes).filter((id) => !open.has(id))
  for (const id of ids.slice(0, Math.max(0, ids.length - MAX_PUSH_OUTCOMES))) delete s.push_outcomes[id]
}

/**
 * Retry "Approve now" calls that failed for a passing reason. One that succeeds, or is refused for good (the rule
 * changed, is flagged, the person is no longer the owner), leaves the list; a refusal is recorded on the person's
 * proposal so `/rules` shows it. Gives up after `MAX_APPROVAL_ATTEMPTS`. Returns the last error, if any.
 */
async function retryApprovals(root: string, ctx: Ready, pending: RulesStore.State["pending_approvals"]): Promise<string | undefined> {
  if (!pending.length) return undefined
  const settled = new Map<string, { status?: string; reason?: string }>()
  const retry = new Map<string, number>()
  let last: string | undefined
  for (const approval of pending) {
    try {
      const reviewed = await RulesApi.review(ctx.actAs, ctx.scope.datamateId, approval.public_id, {
        action: approval.action,
        expected_version: approval.version,
      })
      settled.set(approval.public_id, { status: reviewed.status })
    } catch (error) {
      // An earlier attempt landed but its answer was lost: the rule is already active, which is what was asked.
      if (alreadyActive(error)) {
        settled.set(approval.public_id, { status: "active" })
        continue
      }
      last = `approving a proposal failed: ${errorText(error)}`
      if (retryableApproval(error) && approval.attempts + 1 < MAX_APPROVAL_ATTEMPTS) retry.set(approval.public_id, approval.attempts + 1)
      else settled.set(approval.public_id, { reason: `"Approve now" failed: ${errorText(error)}. Approve it in the workspace's Rules tab.` })
    }
  }
  const now = new Date().toISOString()
  await RulesStore.update(root, (s) => {
    s.pending_approvals = s.pending_approvals.flatMap((p) => {
      if (settled.has(p.public_id)) return []
      const attempts = retry.get(p.public_id)
      return [attempts === undefined ? p : { ...p, attempts }]
    })
    for (const [publicId, outcome] of settled) {
      const row = s.sent.find((x) => x.public_id === publicId)
      if (!row) continue
      if (outcome.status) Object.assign(row, { status: outcome.status, updated_at: now })
      if (outcome.reason) Object.assign(row, { reason: outcome.reason, updated_at: now })
    }
  })
  return last
}

type SentRow = PushResult["sent"][number]
type Recorded = State["push_outcomes"][string]

/** A push answer as kept per outbox id, and back: the two directions in one place so they cannot drift. */
function toRecorded(row: SentRow): Recorded {
  return {
    status: row.status,
    ...(row.public_id ? { public_id: row.public_id } : {}),
    ...(row.error ? { error: row.error } : {}),
    ...(row.error_code ? { error_code: row.error_code } : {}),
    ...(row.approved ? { approved: true } : {}),
    ...(row.approve_error ? { approve_error: row.approve_error } : {}),
    ...(row.approve_retry ? { approve_retry: true } : {}),
  }
}

function fromRecorded(id: string, recorded: Recorded): SentRow {
  return {
    id,
    text: "",
    ...recorded,
    ...(recorded.error_code && TARGET_GONE.has(recorded.error_code) ? { target_gone: true } : {}),
  }
}

/** The account or workspace changed since the proposal was shown: it is not queued for the new one. */
export class ScopeChangedError extends Error {
  constructor() {
    super("the account or workspace changed since this was shown")
    this.name = "ScopeChangedError"
  }
}

/** Queue proposals for the next push, in one write. Returns their outbox ids, in order. Refuses past `MAX_OUTBOX`, or
 * with `upTo`, queues only the first ones that fit (the ids returned say which). `scope`: the scope they were shown
 * for; checked in the same write, so they never join another scope's outbox. */
export async function enqueueMany(
  root: string,
  all: readonly { item: ProposalItem; approve?: "approve" | "approve_anyway"; id?: string }[],
  scope?: Scope,
  /** `forget`: the "remember" card these come from; its kept request ends in the same write that queues them. */
  options: { upTo?: boolean; forget?: string } = {},
): Promise<string[]> {
  let items = all
  let ids = items.map((entry) => entry.id ?? randomUUID())
  const at = new Date().toISOString()
  await RulesStore.update(root, (state) => {
    if (scope && !RulesStore.sameScope(state.scope, scope)) throw new ScopeChangedError()
    if (options.upTo) {
      const room = Math.max(0, RulesStore.MAX_OUTBOX - state.outbox.length)
      items = all.slice(0, room)
      ids = ids.slice(0, room)
    }
    // An item queued again under its id (a stored proposal answered again after its process died) replaces the queued
    // one: it is sent once.
    const queued = new Set(state.outbox.map((entry) => entry.id))
    const fresh = items.filter((_, index) => !queued.has(ids[index])).length
    if (state.outbox.length + fresh > RulesStore.MAX_OUTBOX)
      throw new Error(
        items.length > RulesStore.MAX_OUTBOX
          ? `${items.length} proposals are more than can wait to be sent at once (${RulesStore.MAX_OUTBOX}); send fewer`
          : `${state.outbox.length} proposals are already waiting to be sent, and ${items.length} more would pass the limit of ${RulesStore.MAX_OUTBOX}; sync before proposing more`,
      )
    items.forEach(({ item, approve }, index) => {
      const entry = { id: ids[index], created_at: at, attempts: 0, item, ...(approve ? { approve } : {}) }
      const existing = state.outbox.findIndex((queuedEntry) => queuedEntry.id === entry.id)
      if (existing >= 0) state.outbox[existing] = entry
      else state.outbox.push(entry)
    })
    if (options.forget) state.remember_requests = state.remember_requests.filter((r) => r.card !== options.forget)
  })
  return ids
}

/** Queue one proposal; it is sent by the next push. Returns its outbox id: `options.id` when given (still queued under
 * it: replaced). `options.forget` as for `enqueueMany`. */
export async function enqueue(
  root: string,
  item: ProposalItem,
  approve?: "approve" | "approve_anyway",
  scope?: Scope,
  options: { id?: string; forget?: string } = {},
): Promise<string> {
  const { id, forget } = options
  return (await enqueueMany(root, [{ item, ...(approve ? { approve } : {}), ...(id ? { id } : {}) }], scope, forget ? { forget } : {}))[0]
}

/**
 * Where an enqueued proposal stands after a run: still queued, or sent with the server's answer. Looked up by outbox
 * id: this run's report first, then the outcome another run (the timer, a session start, `learn sync`) recorded. Never
 * by text, which an older proposal can share.
 */
export function outcomeOf(state: State, report: RunReport | undefined, outboxId: string):
  | { status: "queued"; error?: string }
  | { status: "sent"; row: PushResult["sent"][number] | undefined; sent?: State["sent"][number] } {
  const queued = state.outbox.find((entry) => entry.id === outboxId)
  if (queued) return { status: "queued", ...(queued.last_error ? { error: queued.last_error } : {}) }
  const recorded = state.push_outcomes[outboxId]
  const row = report?.push?.sent.find((s) => s.id === outboxId) ?? (recorded ? fromRecorded(outboxId, recorded) : undefined)
  return { status: "sent", row, sent: row?.public_id ? state.sent.find((s) => s.public_id === row.public_id) : undefined }
}

type PendingUsage = NonNullable<State["pending_usage"]>

/** A usage refusal that resending the same batch cannot fix. */
function permanentUsageFailure(error: unknown) {
  const failure = error instanceof RulesApiError ? error : RulesApi.classify(error)
  return failure.kind === "rejected" || failure.kind === "conflict" || (failure.status === 404 && failure.kind !== "unsupported" && failure.kind !== "workspace_not_found")
}

/** Send one batch; on success advance the reported state and clear it from `pending_usage`. */
async function sendUsage(root: string, ctx: Ready, batch: PendingUsage): Promise<void> {
  await RulesApi.usage(ctx.actAs, ctx.scope.datamateId, { batch_id: batch.batch_id, items: batch.items })
  await markReported(root, batch)
}

/** A batch is done (acknowledged, or refused for good): its pairs and corrections count as reported, and it leaves
 * `pending_usage`. The one place that decides what "reported" means. */
async function markReported(root: string, batch: PendingUsage) {
  await RulesStore.update(root, (s) => {
    // Another account or workspace took the state over meanwhile: its own reports are not marked by this batch.
    if (batch.scope && !RulesStore.sameScope(s.scope, batch.scope)) return
    const known = new Set(s.usage_reported)
    s.usage_reported.push(...batch.pairs.filter((pair) => !known.has(pair)))
    s.corrected_reported = { ...s.corrected_reported, ...batch.corrected }
    if (s.pending_usage?.batch_id === batch.batch_id) s.pending_usage = undefined
  })
}

/**
 * Report usage of team rules: delivered sessions and "corrected again", each counted once. A batch is saved
 * (`pending_usage`) before it is sent and resent with the same `batch_id` until the server acknowledges it, so a
 * lost response cannot count twice. At most `MAX_USAGE_ITEMS` rules per batch; the rest go in the next run.
 */
export async function reportUsage(root: string, ctx: Ready): Promise<{ items: number; error?: string }> {
  const before = await RulesStore.read(root)
  // Only this run's account and workspace: a state another process adopted, or a batch built for another scope, is not
  // this run's to send (with its credential) or to mark reported.
  if (!ownedBy(before, ctx)) return { items: 0 }
  if (before.pending_usage?.scope && !RulesStore.sameScope(before.pending_usage.scope, ctx.scope)) return { items: 0 }
  if (before.pending_usage) {
    try {
      await sendUsage(root, ctx, before.pending_usage)
    } catch (error) {
      if (!permanentUsageFailure(error)) return { items: 0, error: errorText(error) }
      await dropUsage(root, before.pending_usage, error)
    }
  }
  const [{ readShownSnapshots, lessonTextHash, snapshotFiles, snapshotFile }, { analyzeRecurrence }] = await Promise.all([import("../learn/delivery"), import("../learn/recurrence")])
  // A session counts while its snapshot was written within `USAGE_COUNT_MS`; its reported pairs are remembered for
  // `USAGE_PAIR_MS`, which is longer, so a pair is never forgotten while its session can still be counted, and a session
  // resumed within that longer time is not counted again. One resumed after more than `USAGE_PAIR_MS` may be counted
  // once more (accepted: an advisory counter). Snapshots are never deleted, so the window also bounds the list. Without
  // the file times nothing is counted this run.
  const files = await snapshotFiles(root).catch(() => undefined)
  const sessionOf = (pair: string) => pair.slice(0, pair.lastIndexOf("|"))
  const now = Date.now()
  const within = (session: string, window: number) => {
    const written = files?.get(snapshotFile(session))
    return written !== undefined && now - written < window
  }
  const countable = (session: string) => within(session, USAGE_COUNT_MS)
  const remembered = (pair: string) => within(sessionOf(pair), USAGE_PAIR_MS)
  const unpruned = await RulesStore.read(root)
  if (files && unpruned.usage_reported.some((pair) => !remembered(pair)))
    await RulesStore.update(root, (s) => {
      s.usage_reported = s.usage_reported.filter(remembered)
    })
  const state = await RulesStore.read(root)
  if (!state.rules.length) return { items: 0 }
  const byLesson = new Map(state.rules.map((rule) => [RulesStore.lessonId(rule.rule_key), rule]))
  const { snapshots } = await readShownSnapshots(root)
  const reported = new Set(state.usage_reported)
  const counts = new Map<string, { applied: number; corrected_again: number }>()
  const pairs: string[] = []
  // Each (session, rule version) once: a session keeps showing rules on later turns, and a rule shown on turn 4 counts
  // even when the session was reported after turn 1. A rule counts at most `MAX_USAGE_DELTA` sessions per report, and
  // a batch at most `MAX_USAGE_ITEMS` rules: the rest waits for the next report.
  for (const snapshot of snapshots) {
    if (!countable(snapshot.session)) continue
    // Only against the version the session was shown: the lesson id (from `rule_key`) survives an approved edit, the
    // text does not. A session shown an earlier version is not counted against the current one.
    const shown = [...new Set(snapshot.shown
      .filter((entry) => entry.name === RulesStore.WORKSPACE_RULES_STORE)
      .flatMap((entry) => {
        const rule = byLesson.get(entry.id)
        return rule && entry.textHash === lessonTextHash(rule.text) ? [rule.public_id] : []
      }))]
    for (const publicId of shown) {
      const pair = `${snapshot.session}|${publicId}`
      if (reported.has(pair)) continue
      const row = counts.get(publicId) ?? { applied: 0, corrected_again: 0 }
      if (row.applied >= MAX_USAGE_DELTA) continue
      if (!counts.has(publicId) && counts.size >= MAX_USAGE_ITEMS) continue
      row.applied += 1
      counts.set(publicId, row)
      pairs.push(pair)
    }
  }
  // `recurred` is a window over recent snapshots and can fall as old ones age out. The reported baseline
  // follows it down, so a later rise is reported, and only what was sent is added to it.
  const corrected: Record<string, number> = {}
  const recurrence = await analyzeRecurrence(root).catch(() => undefined)
  for (const row of recurrence?.lessons ?? []) {
    if (row.name !== RulesStore.WORKSPACE_RULES_STORE) continue
    const rule = byLesson.get(row.id)
    if (!rule) continue
    // Keyed by rule key, which survives an approved edit (a new version gets a new public id), so the old version's
    // corrections are not reported again against the new one.
    const baseline = Math.min(state.corrected_reported[rule.rule_key] ?? 0, row.recurred)
    const delta = Math.min(row.recurred - baseline, MAX_USAGE_DELTA)
    if (delta > 0 && !counts.has(rule.public_id) && counts.size >= MAX_USAGE_ITEMS) continue
    corrected[rule.rule_key] = baseline + Math.max(0, delta)
    if (delta <= 0) continue
    const entry = counts.get(rule.public_id) ?? { applied: 0, corrected_again: 0 }
    entry.corrected_again += delta
    counts.set(rule.public_id, entry)
  }
  if (!counts.size) {
    if (Object.keys(corrected).length) await RulesStore.update(root, (s) => { s.corrected_reported = { ...s.corrected_reported, ...corrected } })
    return { items: 0 }
  }
  const batch: PendingUsage = {
    batch_id: randomUUID(),
    scope: ctx.scope,
    items: [...counts].map(([public_id, c]) => ({ public_id, applied: c.applied, helpful: 0, harmful: 0, corrected_again: c.corrected_again })),
    pairs,
    corrected,
  }
  // Another process (a second instance, `learn sync`) may have built a batch from the same unreported sessions in
  // the meantime: while it is pending, that one is sent (same batch id, so the server counts it once). If it was
  // already acknowledged, some of these sessions or corrections are reported: this batch is stale and is dropped
  // (the next run recounts from what is left).
  let stale = false
  const after = await RulesStore.update(root, (s) => {
    // A batch saved meanwhile is sent instead, only if it is this run's account and workspace's (checked below).
    if (!ownedBy(s, ctx)) return void (stale = true)
    if (s.pending_usage) return
    const reportedNow = new Set(s.usage_reported)
    stale = pairs.some((pair) => reportedNow.has(pair)) ||
      Object.keys(corrected).some((key) => (s.corrected_reported[key] ?? 0) !== (state.corrected_reported[key] ?? 0))
    if (!stale) s.pending_usage = batch
  })
  if (stale) return { items: 0 }
  const saved = after.pending_usage ?? batch
  // Never sent with this run's credential when it was built for another scope.
  if (saved.scope && !RulesStore.sameScope(saved.scope, ctx.scope)) return { items: 0 }
  try {
    await sendUsage(root, ctx, saved)
  } catch (error) {
    if (permanentUsageFailure(error)) await dropUsage(root, saved, error)
    return { items: 0, error: errorText(error) }
  }
  return { items: saved.items.length }
}

/**
 * Drop a batch the server refused for good (`batch_conflict`, a coded 400/422, a rule it no longer serves): resending
 * can never succeed and would block every later report. Its sessions and corrections are marked reported, so the same
 * batch is not rebuilt and refused again; those counts are lost, which is the lesser harm.
 */
async function dropUsage(root: string, batch: PendingUsage, error: unknown) {
  await markReported(root, batch)
  log.warn("rules usage batch refused; dropped", { error: errorText(error) })
}

export interface RunReport {
  context: Context
  push?: PushResult
  pull?: PullResult
  usage?: { items: number; error?: string }
}

/** A run report safe to hand to a client or print: the captured credential (`actAs`) is left out. */
export function publicReport(report: RunReport) {
  const { context, ...rest } = report
  return { ...rest, context: context.status === "ready" ? { status: context.status, scope: context.scope } : context }
}

/** Push, pull, then report usage: "Sync now", `learn sync`, and the background refresh. `trigger` says which,
 * for telemetry. */
export async function run(root: string, directory: string, learn: LearnConfig, trigger: SyncTrigger = "refresh"): Promise<RunReport> {
  const startedAt = Date.now()
  try {
    const report = await runUntracked(root, directory, learn)
    RulesTelemetry.synced(trigger, report, startedAt)
    return report
  } catch (error) {
    // A run that threw (the learn lock timed out, the state is not writable): still one `failed` sync.
    RulesTelemetry.syncThrew(trigger, startedAt)
    throw error
  }
}

async function runUntracked(root: string, directory: string, learn: LearnConfig): Promise<RunReport> {
  const key = await canonicalRoot(root)
  const ctx = await context(directory, learn)
  if (ctx.status !== "ready") return unready(root, key, ctx)
  const { state } = await adopt(root, ctx)
  const pushed = await push(root, ctx)
  // Usage before the pull: it is counted against the rule versions sessions were shown, which a pull that edits or
  // retires a rule would replace. Only for a workspace the last pull reached (`workspace` is cleared when it is gone).
  const usage = state.workspace ? await reportUsage(root, ctx).catch((error) => ({ items: 0, error: errorText(error) })) : undefined
  const pulled = await pull(root, ctx)
  if (pulled.ok) failedAt.delete(key)
  else failedAt.set(key, Date.now())
  return { context: ctx, push: pushed, pull: pulled, ...(usage ? { usage } : {}) }
}

/** A run that cannot sync. Unlinked, or signed out: nothing vouches for the pulled rules any more, so they stop being
 * delivered (the queue stays for when the link or the sign-in returns). Other skips (unconfirmed for now) keep them. */
async function unready(root: string, key: string, ctx: Exclude<Context, Ready>): Promise<RunReport> {
  if (ctx.status === "skipped" && (ctx.unlinked || ctx.code === "not_signed_in")) {
    const state = await RulesStore.read(root)
    if (state.workspace) await RulesStore.reset(root, { keepOutbox: true })
  }
  failedAt.set(key, Date.now())
  return { context: ctx }
}

/** A pull without a push or a usage report, for a process that may exit before it ends (a host's session-start hook):
 * abandoning it leaves nothing half-sent. Queued proposals and usage go with the next full run. */
export async function pullOnly(root: string, directory: string, learn: LearnConfig, trigger: SyncTrigger = "session_start"): Promise<RunReport> {
  const startedAt = Date.now()
  const key = await canonicalRoot(root)
  try {
    const ctx = await context(directory, learn)
    const report = ctx.status === "ready" ? { context: ctx, pull: await pull(root, ctx) } : await unready(root, key, ctx)
    if (report.pull?.ok) failedAt.delete(key)
    else if (report.pull) failedAt.set(key, Date.now())
    await recordPullOutcome(root, report, startedAt)
    RulesTelemetry.synced(trigger, report, startedAt)
    return report
  } catch (error) {
    // A pull that threw (the learn lock timed out): the next session start does not wait on it again.
    await recordPullOutcome(root, undefined, startedAt)
    RulesTelemetry.syncThrew(trigger, startedAt)
    throw error
  }
}

/** Context skips that are a failure to reach or confirm the workspace, not the person's setup. */
const TRANSIENT = new Set<string>(["link_unconfirmed", "account_unconfirmed"])

/**
 * Keep a run's pull outcome on disk (`pull_failed_at`, with the credential it failed under): each host hook is a new
 * process, so `failedAt` does not outlive it, and the next one does not wait on another pull for `REFRESH_MS`. Only a
 * pull that ran and failed, a run that threw (`report` undefined), or a link or account the server could not confirm
 * is a failure: signed out, unlinked or no remote is not one to back off from (signing in pulls at once).
 */
export async function recordPullOutcome(root: string, report: RunReport | undefined, startedAt: number): Promise<void> {
  const failed = !report || (report.pull ? !report.pull.ok : TRANSIENT.has(report.context.status === "skipped" ? report.context.code : ""))
  const { accountDigest, credentialDigest } = await import("../workspace/state")
  // Stamped with the credential the pull ran with, when it got that far: whoever signed in since gets a pull of their own.
  const ctx = report?.context.status === "ready" ? report.context : undefined
  const account = !failed ? null : ctx ? credentialDigest(ctx.actAs.url, ctx.actAs.instance, ctx.actAs.apiKey) : await accountDigest().catch(() => null)
  await RulesStore.update(root, (s) => {
    // Not written into a state another account or workspace has adopted meanwhile.
    if (ctx && !ownedBy(s, ctx)) return
    // A pull that succeeded after this run started is newer news than its failure (runs in other processes overlap).
    if (failed && s.pulled_at && Date.parse(s.pulled_at) > startedAt) return
    if (failed) {
      s.pull_failed_at = new Date().toISOString()
      if (account) s.pull_failed_with = account
      else delete s.pull_failed_with
    } else {
      delete s.pull_failed_at
      delete s.pull_failed_with
    }
  }).catch((error) => log.warn("rules pull outcome not recorded", { error: errorText(error) }))
}

/** A pull without a sync run failed within `REFRESH_MS` (`pullOnly`), under the credential signed in now: not worth
 * waiting on again yet. Signed in as someone else since, it is. */
export async function pullFailedRecently(state: State, now = Date.now()): Promise<boolean> {
  if (!state.pull_failed_at || !(now - Date.parse(state.pull_failed_at) < REFRESH_MS)) return false
  const { accountDigest } = await import("../workspace/state")
  return (state.pull_failed_with ?? null) === (await accountDigest().catch(() => null))
}

/** `pullOnly`, waited for at most `waitMs`; never throws. A pull still running then counts as failed (`pullFailedRecently`):
 * the caller's process may exit under it, and a server that hangs is not waited on again by every start. */
export async function pullWithin(root: string, directory: string, learn: LearnConfig, waitMs: number): Promise<void> {
  const startedAt = Date.now()
  let done = false
  const pulling = pullOnly(root, directory, learn)
    .catch((error) => log.warn("rules pull failed", { error: errorText(error) }))
    .finally(() => (done = true))
  await Promise.race([pulling, new Promise((resolve) => setTimeout(resolve, waitMs).unref?.())])
  if (!done) await recordPullOutcome(root, undefined, startedAt)
}

// Keyed by the real path: the service and the session loop may name one project through different paths.
const inflight = new Map<string, Promise<RunReport>>()
/** When the last run for a project failed or was skipped; a session start does not wait on it again. */
const failedAt = new Map<string, number>()

const canonicalRoot = (root: string) => fs.realpath(root).catch(() => root)

/** One run per project at a time; concurrent callers share it. */
export async function runShared(root: string, directory: string, learn: LearnConfig, trigger: SyncTrigger = "refresh"): Promise<RunReport> {
  return (await joinOrStart(root, directory, learn, trigger)).report
}

/** `runShared`, saying whether this call started the run. The run that starts announces what it pulled, once, whoever
 * waits on it (the timer, "Sync now", a session start, a card reply, `learn sync`). */
async function joinOrStart(root: string, directory: string, learn: LearnConfig, trigger: SyncTrigger) {
  const key = await canonicalRoot(root)
  const existing = inflight.get(key)
  if (existing) return { report: existing, started: false }
  const report = run(root, directory, learn, trigger)
    .then(async (done) => {
      await announce(directory, done)
      return done
    })
    .finally(() => inflight.delete(key))
  inflight.set(key, report)
  return { report, started: true }
}

/** Review notices from a pull become `rule.proposal.reviewed`, and clients refresh (`altimate.rules.changed`). On the
 * Bus of the instance the run started in; a run outside one (none to tell) publishes nothing. */
async function announce(directory: string, report: RunReport) {
  for (const notice of report.pull?.notices ?? [])
    await Bus.publish(RuleEvents.Event.Reviewed, {
      public_id: notice.public_id,
      text: notice.text,
      status: notice.status,
      ...(notice.reason ? { reason: notice.reason } : {}),
      ...(notice.reviewer ? { reviewer: notice.reviewer } : {}),
    }).catch(() => {})
  if (report.context.status === "ready") await Bus.publish(RuleEvents.Event.Changed, { directory }).catch(() => {})
}

/** A run that starts after anything already queued: waits out an in-flight run (which may have pushed
 * already) and starts a new one. */
export async function runFresh(root: string, directory: string, learn: LearnConfig, trigger: SyncTrigger = "refresh"): Promise<RunReport> {
  await inflight.get(await canonicalRoot(root))?.catch(() => undefined)
  return runShared(root, directory, learn, trigger)
}

/** A pull is due when none succeeded within `REFRESH_MS`, and no attempt failed within it. */
export async function due(root: string): Promise<boolean> {
  const failed = failedAt.get(await canonicalRoot(root))
  if (failed !== undefined && Date.now() - failed < REFRESH_MS) return false
  const state = await RulesStore.read(root)
  const at = state.pulled_at ? Date.parse(state.pulled_at) : 0
  return !Number.isFinite(at) || Date.now() - at >= REFRESH_MS
}

/** Session start: wait (at most `waitMs`) for a run in flight, or start one when due, so the first turn sees
 * fresh rules. */
export async function sessionStart(
  root: string,
  directory: string,
  learn: LearnConfig,
  options: { waitMs?: number; startIfDue?: boolean } = {},
): Promise<void> {
  if (!rulesEnabled(learn)) return
  const existing = inflight.get(await canonicalRoot(root))
  // With `startIfDue: false` only a run already in flight is waited on (the service's first pull of a freshly
  // linked project); nothing new is started on the prompt path.
  if (!existing && (options.startIfDue === false || !(await due(root)))) return
  // The run announces its own notices (`joinOrStart`), whether this call started it or joined it.
  const running = existing ?? joinOrStart(root, directory, learn, "session_start").then(({ report }) => report)
  const settled = running.catch((error) => log.warn("rules session sync failed", { error: errorText(error) }))
  await Promise.race([settled, new Promise((resolve) => setTimeout(resolve, options.waitMs ?? SESSION_WAIT_MS).unref?.())])
}

export * as RulesSync from "./sync"
