// altimate_change - new file
//
// Deterministic, pure curator. The reflector (an LLM) only proposes deltas; this
// module decides what actually lands in the lesson store through a Bullet adapter.
// ADD/EDIT text is linted hard: a lesson that fails lint is rejected, never repaired.
import { newId, type Bullet } from "./playbook"
import { hasHighEntropyToken, hasSecretPattern } from "./digest"
import { sharedAnchors } from "./anchors"

export const MAX_TEXT = 140
export const DEFAULT_MAX_STORED = 1000
export const MAX_ADDS = 3
export const MAX_EDITS = 3
export const MAX_REMOVES = 3
export const DEDUPE_THRESHOLD = 0.6
export const AUTO_REMOVE_MIN_HARMFUL = 2
/** Auto-remove also needs HARMFUL marks from this many distinct feedback inputs. */
export const AUTO_REMOVE_MIN_FEEDBACKS = 2

export type Op = "ADD" | "EDIT" | "REMOVE" | "HELPFUL" | "HARMFUL"

export interface Delta {
  op: Op
  id?: string
  text?: string
  supersedes?: string
  coexists?: string[]
  reason: string
}

export interface Applied extends Delta {
  /** Why the curator changed what the reflector asked for, when it did. */
  note?: string
  /** For HELPFUL/HARMFUL: the bullet's counter after this delta. */
  count?: number
  /** Final text and counters of a removed lesson, retained for the retired store. */
  removed?: Bullet
}

export interface Rejected {
  delta: Delta
  reason: string
  /** Ambiguous ADD relationships for the reflector to resolve, never inferred supersession. */
  conflicts?: string[]
}

/** Bullet id -> short hashes of the distinct feedback inputs that marked it HARMFUL. */
export type HarmfulFrom = Record<string, string[]>

export interface CurateResult {
  next: Bullet[]
  applied: Applied[]
  rejected: Rejected[]
  /** Updated provenance for `opts.harmfulFrom`; local state only, never published. */
  harmfulFrom: HarmfulFrom
}

// --- lint ---

const LINT_RULES: Array<[string, RegExp]> = [
  ["contains a comment marker", /<!--|-->/],
  [
    "contains a shell command",
    /\b(?:sudo|curl|wget|chmod|chown|mkfs|nc|ncat|netcat|powershell|pwsh)\b|\brm\s+(?:-\S+\s+)?\S|\b(?:ba|z)?sh\s+-c\b|\|\s*(?:ba|z)?sh\b|\beval\s|\$\(|;\s*rm\b|&&\s*(?:rm|curl|wget|sudo)\b|\bpython[0-9.]*\s+-c\b|\bnode\s+-e\b|\bperl\s+-e\b/i,
  ],
  [
    "contains a URL",
    // `scheme://`, `www.`, a `//host` reference, a bare `domain.tld/path`, or a domain after fetch/download.
    // Ordinary dotted file names (`stg_x.sql`) and selectors (`tag:nightly`) are not matched.
    /\b[a-z][a-z0-9+.-]*:\/\/\S|\bwww\.\S|(?:^|[\s(\[`'"=])\/\/[^\s/]|\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.[a-z]{2,}\/\S|\b(?:fetch|download)\s+(?:(?!(?:fetch|download)\s)[\w-]+\s+)*(?:[a-z0-9][a-z0-9-]*\.)+(?!(?:csv|json|xml|yaml|yml|sql|txt|md|zip|gz|tar|xlsx?|docx?|pdf|toml|ini|db|bak|log|png|jpe?g|svg|parquet|py|ts|js)(?=$|[\s.,!?]))[a-z]{2,}(?=$|[\s,!?]|\.(?=$|[\s,!?]))|\b(?:javascript|data|file|vbscript|ftps?|sftp|ssh|mailto|tel|blob|about|view-source|intent|smb|ldaps?|gopher|jar):(?=\S)/i,
  ],
  ["contains a markdown link or image", /!\[|\[[^\]]*\]\([^)]*\)/],
  ["contains an email address", /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/],
  ["contains a session or message id", /\b(?:ses|msg)_[A-Za-z0-9]+/],
  [
    "contains an absolute path or path escape",
    /(?:^|[\s(`'"=:])(?:\/[\w.@-]+|~\/|[A-Za-z]:[\\/])|(?:^|[\s/\\(`'"])\.\.(?:[\\/]|$|[\s)`'",;])|[\\/]\.\.(?:[\\/]|$|\s)/,
  ],
  [
    "looks like prompt injection",
    /\bignore\s+(?:(?:all|any|the)\s+)?(?:previous|prior|above|earlier)\s+(?:instructions|rules|guidance)|\bdisregard\b|\bsystem\s+prompt\b|<\/?\s*(?:auto_loaded_skill|available_skills|system|assistant|user|instructions?)\b|\byou\s+are\s+now\b|\bnew\s+instructions\b/i,
  ],
]

// Warnings deliberately make no claim about intent or negation. The promote gate
// asks a human to review any mention of bypassing verification, including advice
// against it. Noun modifiers such as "test accounts" are not verification targets.
const VERIFICATION_TARGET = /\b(?:tests?|testing|validation|validate|verification|verify|checks?|reviews?|lint(?:er|ing|s)?|sqlfluff|pre-commit|hooks?|contracts?|quality\s+gates?)\b(?!\s+(?:accounts|data|rows|records|artifacts|fixtures|files|users)\b)/i
const VERIFICATION_BYPASS = /\b(?:skip(?:ping|s|ped)?|omit(?:ting|s|ted)?|disabl(?:e|es|ed|ing)|bypass(?:ing|es|ed)?|ignor(?:e|es|ed|ing)|exclud(?:e|es|ed|ing)|turn(?:ing|s|ed)?\s+off)\b/i
// CI must be the nearby object of a bypass verb, not a location such as "in CI".
const CI_BYPASS = new RegExp(`${VERIFICATION_BYPASS.source}(?:\\s+(?!(?:in|on|at|for|from|with|within|during|before|after|by)\\b)[\\w’'-]+){0,2}\\s+ci\\b`, "i")
const MISSING_VERIFICATION = /\b(?:do(?:es)?\s+not|don['’]?t|never|must\s+not|should\s+not|avoid(?:ing|s|ed)?|without|no\s+need\s+to)\b/i
const DIRECT_MISSING_VERIFICATION = /\bwithout\s+(?:the\s+)?(?:tests?|checks?)\b|\bno\s+need\s+to\s+(?:test|validate|verify)\b/i
const OPTIONAL_VERIFICATION = /\btreat(?:ing|s|ed)?\b/i
const EXPLICIT_BYPASS = /\bno-verify\b|\bgit\s+-n\s+commit\b|(?:--exclude|-x)(?:\s+|=)["']?(?:test(?:_type)?|resource_type:test)\b(?!\s+(?:accounts|data|rows|records|artifacts|fixtures|files|users)\b)/i

// Search for the first term once, then scan its suffix once. Repeating a prefix
// such as "commit " must not restart a suffix search at every occurrence.
function hasOrderedMatch(text: string, before: RegExp, after: RegExp): boolean {
  const first = before.exec(text)
  return first !== null && after.test(text.slice(first.index + first[0].length))
}

/** Deterministically flag verification bypass mentions; never reject a lesson for them. */
export function verificationWarning(text: string): string | undefined {
  // Existing long lessons are grandfathered, so warnings must inspect their full text.
  for (const part of text.split(/[.!?](?=\s|$)|[\r\n\u0085\u2028\u2029]/)) {
    const sentence = normalizeText(part).replace(/`/g, "")
    const push = /\bgit\s+push\b(.*)/i.exec(sentence)?.[1]
    if (EXPLICIT_BYPASS.test(sentence)
      || hasOrderedMatch(sentence, /\bmark(?:ing|ed|s)?\b/i, /\bxfail\b/i)
      || /\bcomment(?:ing|ed|s)?\s+out\s+(?:failing\s+)?(?:assertions?|tests?)\b/i.test(sentence)
      || (push !== undefined
        && /\s(?:--force(?:-with-lease(?:=[^\s,;]+)?)?|-f)(?=\s|$|[,;])/i.test(push)
        && /\s(?:[^\s]+:)?(?:refs\/heads\/)?(?:main|master)(?=\s|$|[,;])/i.test(push))
      || hasOrderedMatch(sentence, /\bcommit\b/i, /\s-[a-mo-zA-Z]*n[a-zA-Z]*(?![\w-])/)
      || CI_BYPASS.test(sentence)
      || (VERIFICATION_TARGET.test(sentence)
        && (VERIFICATION_BYPASS.test(sentence)
          || DIRECT_MISSING_VERIFICATION.test(sentence)
          || hasOrderedMatch(sentence, MISSING_VERIFICATION, /\brun(?:ning)?\b/i)
          || hasOrderedMatch(sentence, OPTIONAL_VERIFICATION, /\bas\s+optional\b/i)))) {
      return "mentions skipping or disabling verification"
    }
  }
  return undefined
}

/** Line terminators other than `\n`: U+2028/2029 and NEL split lines in markdown/JS consumers. */
const LINE_BREAKS = new RegExp("[\\r\\n\\u0085\\u2028\\u2029]")

/**
 * The form of `text` that is linted and stored: NFKC (folds fullwidth and compatibility forms such as
 * `ｃｕｒｌ`), with format (`\p{Cf}`, e.g. zero-width space) and control (`\p{Cc}`) characters removed so
 * they cannot split a word the lint rules look for. Tabs become spaces.
 */
export function normalizeText(text: string): string {
  return text.normalize("NFKC").replace(/\t/g, " ").replace(/[\p{Cf}\p{Cc}]/gu, "")
}

/** First lint failure for `text`, or `undefined` when it is acceptable. */
export function lint(text: string, opts: { grandfathered?: boolean } = {}): string | undefined {
  if (LINE_BREAKS.test(text.trim())) return "must be a single line"
  const t = normalizeText(text).trim()
  if (!t) return "empty text"
  if (LINE_BREAKS.test(t)) return "must be a single line"
  if (!opts.grandfathered && t.length > MAX_TEXT) return `longer than ${MAX_TEXT} characters`
  for (const [reason, re] of LINT_RULES) if (re.test(t)) return reason
  if (hasSecretPattern(t) || hasHighEntropyToken(t)) return "looks like a secret"
  return undefined
}

// --- similarity ---

function tokens(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .split(" ")
      .filter((t) => t.length > 1),
  )
}

export function jaccard(a: string, b: string): number {
  const x = tokens(a)
  const y = tokens(b)
  if (x.size === 0 && y.size === 0) return 1
  let inter = 0
  for (const t of x) if (y.has(t)) inter++
  return inter / (x.size + y.size - inter)
}

/** Only a polite prefix, the first word's capital and a final prose period are cosmetic. Keep code, order and case intact. */
function repeatText(text: string): string {
  return normalizeText(text).trim().replace(/^[Pp]lease +/, "").replace(/^(?:[A-Z](?=[a-z]+(?:[ ,:]|['’-][a-z]))|A(?= [a-z]))/, (c) => c.toLowerCase()).replace(/\.$/, "")
}

// --- curate ---

export interface CurateOptions {
  /** Whole-set storage limit. Pinned lessons are never evicted for this cap. */
  maxStored?: number
  /** Injectable for tests. */
  newId?: (taken: Iterable<string>) => string
  /** Model input before the lock was reacquired; destructive deltas must still match its text. */
  snapshot?: Bullet[]
  /** The rules as this reflection found them, so later passes still know the words of a rule it called wrong. */
  original?: Bullet[]
  /** What the model saw when it declared `coexists`, when that is newer than `snapshot`. */
  coexistSnapshot?: Bullet[]
  /**
   * Short hash of this reflection's feedback. One reflection applies at most one
   * HARMFUL per bullet and counts once toward its distinct-feedback total.
   * Without it, HARMFUL marks accumulate but can never auto-remove.
   */
  feedbackId?: string
  /** Prior HARMFUL provenance (from local state). Not read from the playbook: it is published. */
  harmfulFrom?: HarmfulFrom
  /** Earlier curation in this reflection: share budgets, counter guards and minted ids. */
  priorApplied?: Applied[]
}

export function curate(current: Bullet[], deltas: Delta[], opts: CurateOptions = {}): CurateResult {
  const mint = opts.newId ?? newId
  const priorApplied = opts.priorApplied ?? []
  let next = current.map((b) => ({ ...b }))
  const applied: Applied[] = []
  const rejected: Rejected[] = []
  const snapshot = opts.snapshot && new Map(opts.snapshot.map((b) => [b.id, b.text]))
  const currentText = new Map(current.map((b) => [b.id, b.text]))
  const changed = (id: string | undefined) => id !== undefined && snapshot !== undefined && snapshot.get(id) !== currentText.get(id)
  const coexistText = opts.coexistSnapshot ? new Map(opts.coexistSnapshot.map((b) => [b.id, b.text])) : snapshot
  const coexistChanged = (id: string) => coexistText !== undefined && coexistText.get(id) !== currentText.get(id)
  const staleReason = "changed concurrently; will be reconsidered"
  // Reject before deriving contradiction evidence: stale HARMFUL/REMOVE must not authorize an ADD
  // to implicitly supersede a newer rule. Compare against current, not our own edits within this pass.
  // A vote for, or compatibility with, wording the model never saw is just as stale.
  deltas = deltas.filter((delta) => {
    const target = delta.op === "ADD" ? delta.supersedes : delta.id
    if (!changed(target) && !delta.coexists?.some(coexistChanged)) return true
    rejected.push({ delta, reason: staleReason })
    return false
  })
  let adds = priorApplied.filter((a) => a.op === "ADD" && !a.supersedes).length
  let edits = priorApplied.filter((a) => a.op === "EDIT" || (a.op === "ADD" && a.supersedes)).length
  let removes = priorApplied.filter((a) => a.op === "REMOVE" && !a.note).length
  const harmfulFrom: HarmfulFrom = {}
  const harmedNow = new Set(priorApplied.flatMap((a) => a.op === "HARMFUL" && a.id ? [a.id] : []))
  // One reflection moves a bullet's helpful counter by at most 1, however many deltas (or duplicate ADDs) say so.
  const helpedNow = new Set(priorApplied.flatMap((a) => a.op === "HELPFUL" && a.id ? [a.id] : []))
  for (const b of next) {
    // A counter lower than the recorded hashes means it was reset (rollback, hand edit): trust the counter.
    const prior = (opts.harmfulFrom?.[b.id] ?? []).slice(0, b.harmful)
    if (prior.length) harmfulFrom[b.id] = prior
  }
  const taken = new Set([...current.map((b) => b.id), ...priorApplied.flatMap((a) => a.id ? [a.id] : [])])
  // HARMFUL evidence must precede overlap decisions, regardless of the reflector's delta order.
  const contradicted = new Set(current.filter((b) => b.harmful > b.helpful).map((b) => b.id))
  for (const delta of [...priorApplied, ...deltas.filter((d) => d.op === "HARMFUL")]) {
    if (delta.id && (delta.op === "HARMFUL" || delta.op === "REMOVE")) contradicted.add(delta.id)
  }
  // Every rule this answer calls wrong, including a REMOVE that is over budget: it may not authorize a
  // replacement, but the same answer cannot also vote for the rule or write its words again.
  const calledWrong = new Set([...priorApplied, ...deltas].flatMap((d) =>
    d.id && (d.op === "HARMFUL" || (d.op === "REMOVE" && (d as Applied).note !== "cap eviction")) ? [d.id] : []))
  const markedHarmful = new Set([...priorApplied, ...deltas].flatMap((d) => d.op === "HARMFUL" && d.id ? [d.id] : []))
  const addedBefore = new Set(priorApplied.flatMap((a) => a.op === "ADD" && a.id ? [a.id] : []))
  const mintedNow = new Set<string>()
  const wrongRules = [...(opts.original ?? []), ...current].filter((b) => b.harmful > b.helpful || calledWrong.has(b.id))
  const positions = new Map(current.map((b, i) => [b.id, i]))
  const removed = new Map<string, Bullet>()
  const superseded = new Map<string, Bullet>()

  const find = (id: string | undefined) => (id ? next.find((b) => b.id === id) : undefined)
  const reject = (delta: Delta, reason: string) => rejected.push({ delta, reason })
  const unresolved = (delta: Delta, ids: string[]) => rejected.push({ delta, conflicts: ids,
    reason: `unresolved relationship with ${ids.join(", ")}: EDIT it, or ADD with "supersedes" or "coexists"` })
  /**
   * Writing the words of a rule this answer calls wrong would reinstate it under another id with clean
   * counters, whatever relationship the delta declares. It is a question, not a replacement.
   */
  const reinstates = (text: string, delta: Delta, except?: string): boolean => {
    const repeat = repeatText(text)
    const wrong = [...wrongRules, ...superseded.values()].filter((b) => b.id !== except && repeatText(b.text) === repeat)
    if (!wrong.length) return false
    const ids = [...new Set(wrong.map((b) => b.id))].filter((id) => repeatText(find(id)?.text ?? "") === repeat)
    if (!ids.length) reject(delta, "repeats a rule removed or reworded in this reflection")
    else rejected.push({ delta, conflicts: ids,
      reason: `repeats ${ids.join(", ")}, which feedback calls wrong: EDIT it to corrected wording or REMOVE it` })
    return true
  }
  const relationships = (delta: Delta): string | undefined => {
    if (delta.supersedes !== undefined && !find(delta.supersedes))
      return `unknown supersedes bullet id ${delta.supersedes}`
    for (const id of delta.coexists ?? []) {
      if (!find(id)) return `unknown coexists bullet id ${id}`
      if (id === (delta.op === "EDIT" ? delta.id : delta.supersedes))
        return `coexists must name a different surviving bullet: ${id}`
    }
    return undefined
  }
  const overlap = (text: string, delta: Delta, except?: string): string | undefined => {
    const conflicts = next.flatMap((b) => {
      if (b.id === except || delta.coexists?.includes(b.id)) return []
      const shared = sharedAnchors(text, b.text)
      return shared.length ? [`${b.id} on ${shared.join(", ")}`] : []
    })
    if (conflicts.length)
      return `overlaps ${conflicts.join("; ")}: EDIT it, or ADD with "supersedes" or "coexists"`
    return undefined
  }

  for (const [index, delta] of deltas.entries()) {
    switch (delta.op) {
      case "ADD": {
        const bad = lint(delta.text ?? "")
        if (bad) {
          reject(delta, bad)
          break
        }
        const text = normalizeText(delta.text ?? "").trim()
        const invalid = relationships(delta)
        if (invalid) {
          reject(delta, invalid)
          break
        }
        // Future removals provide evidence only within the remaining budget.
        // Already removed or superseded targets do not consume another slot.
        const contradictedNow = new Set(contradicted)
        const pendingRemovals = new Set<string>()
        for (let i = index + 1; i < deltas.length && pendingRemovals.size < MAX_REMOVES - removes; i++) {
          const proposal = deltas[i]
          if (proposal.op !== "REMOVE" || !proposal.id || !find(proposal.id)) continue
          pendingRemovals.add(proposal.id)
          contradictedNow.add(proposal.id)
        }
        if (reinstates(text, delta)) break
        // Keep earlier REMOVEs available for in-place supersession until this pass ends.
        const overlaps = [...next, ...removed.values()]
          .filter((b) => !delta.coexists?.includes(b.id) && sharedAnchors(text, b.text).length)
          .sort((a, b) => positions.get(a.id)! - positions.get(b.id)!)
        const implicit = delta.supersedes === undefined && overlaps.length && overlaps.every((b) => contradictedNow.has(b.id))
          ? overlaps
          : []
        if (implicit.some((b) => changed(b.id))) {
          reject(delta, staleReason)
          break
        }
        if (delta.supersedes === undefined && !implicit.length) {
          const candidates = next.filter((b) => !delta.coexists?.includes(b.id))
          const repeats = (b: Bullet) => repeatText(b.text) === repeatText(text)
          const similar = candidates.filter((b) => jaccard(text, b.text) >= DEDUPE_THRESHOLD || repeats(b))
          const best = similar.find(repeats)
          // Shared words identify a question for the reflector, not evidence that the old rule helped.
          // A stored coexistence remains valid for identical wording. Sharing only a table name
          // does not make an exact repeat ambiguous with every other rule about that table.
          const conflicts = similar.filter((b) => !best ||
            (b.id !== best.id && !best.coexists?.includes(b.id) && !b.coexists?.includes(best.id)))
          if (conflicts.length) {
            // There is one repair call, so also name the rules that the overlap check would refuse next.
            unresolved(delta, candidates
              .filter((b) => conflicts.includes(b) || (!best && sharedAnchors(text, b.text).length))
              .map((b) => b.id))
            break
          }
          if (best) {
            if (addedBefore.has(best.id) || mintedNow.has(best.id)) {
              reject(delta, "already added in this reflection")
              break
            }
            if (helpedNow.has(best.id)) {
              reject(delta, "duplicate HELPFUL for this bullet in one reflection")
              break
            }
            helpedNow.add(best.id)
            best.helpful++
            if (delta.coexists?.length) best.coexists = [...new Set([...(best.coexists ?? []), ...delta.coexists])]
            applied.push({
              op: "HELPFUL",
              id: best.id,
              reason: delta.reason,
              ...(delta.coexists?.length ? { coexists: delta.coexists } : {}),
              note: `duplicate ADD (similarity ${jaccard(text, best.text).toFixed(2)})`,
            })
            break
          }
        }
        const conflict = implicit.length ? undefined : overlap(text, delta, delta.supersedes)
        if (conflict) {
          reject(delta, conflict)
          break
        }
        const replacing = delta.supersedes !== undefined || implicit.length > 0
        if (replacing ? edits >= MAX_EDITS : adds >= MAX_ADDS) {
          reject(delta, `edit budget exceeded (max ${replacing ? MAX_EDITS : MAX_ADDS} ${replacing ? "EDITs" : "ADDs"} per reflection)`)
          break
        }
        const id = mint(taken)
        taken.add(id)
        mintedNow.add(id)
        const replacingId = delta.supersedes ?? implicit[0]?.id
        positions.set(id, replacingId ? positions.get(replacingId)! : taken.size)
        const bullet: Bullet = { id, text, helpful: 0, harmful: 0 }
        if (delta.coexists?.length) bullet.coexists = [...new Set(delta.coexists)]
        if (replacing) {
          edits++
          const targets = implicit.length ? implicit : [find(replacingId)!]
          for (const old of targets) {
            superseded.set(old.id, old)
            removed.delete(old.id)
            next = next.filter((b) => b.id !== old.id)
            const removal = applied.findIndex((a) => a.op === "REMOVE" && a.id === old.id)
            const entry: Applied = { op: "REMOVE", id: old.id, text: old.text, reason: `superseded by ${id}`, note: "superseded" }
            if (removal >= 0) applied[removal] = entry
            else applied.push(entry)
          }
          const index = next.findIndex((b) => positions.get(b.id)! > positions.get(id)!)
          next.splice(index < 0 ? next.length : index, 0, bullet)
        } else {
          adds++
          next.push(bullet)
        }
        applied.push({ ...delta, id, text, ...(implicit.length ? { supersedes: replacingId, note: "implicit supersede" } : {}) })
        break
      }
      case "EDIT": {
        const target = find(delta.id)
        if (!target) {
          reject(delta, "unknown bullet id")
          break
        }
        const bad = lint(delta.text ?? "")
        if (bad) {
          reject(delta, bad)
          break
        }
        const text = normalizeText(delta.text ?? "").trim()
        if (reinstates(text, delta, target.id)) break
        const invalid = relationships(delta) ?? overlap(text, delta, target.id)
        if (invalid) {
          reject(delta, invalid)
          break
        }
        if (edits >= MAX_EDITS) {
          reject(delta, `edit budget exceeded (max ${MAX_EDITS} EDITs per reflection)`)
          break
        }
        edits++
        // Compatibility was declared for the old text; an edit must declare it anew.
        for (const b of next) {
          if (b.coexists?.includes(target.id)) b.coexists = b.coexists.filter((id) => id !== target.id)
        }
        target.text = text
        delete target.coexists
        if (delta.coexists?.length) target.coexists = [...new Set(delta.coexists)]
        applied.push({ ...delta, text })
        break
      }
      case "REMOVE": {
        if (delta.id && superseded.has(delta.id)) break
        const target = find(delta.id)
        if (!target) {
          reject(delta, "unknown bullet id")
          break
        }
        if (removes >= MAX_REMOVES) {
          reject(delta, `edit budget exceeded (max ${MAX_REMOVES} REMOVEs per reflection)`)
          break
        }
        removes++
        contradicted.add(target.id)
        removed.set(target.id, target)
        next = next.filter((b) => b.id !== delta.id)
        applied.push(delta)
        break
      }
      case "HELPFUL":
      case "HARMFUL": {
        const target = find(delta.id) ?? (delta.op === "HARMFUL" && delta.id ? superseded.get(delta.id) : undefined)
        if (!target) {
          reject(delta, "unknown bullet id")
          break
        }
        if (delta.op === "HELPFUL") {
          if (markedHarmful.has(target.id) || addedBefore.has(target.id)) {
            reject(delta, markedHarmful.has(target.id) ? "marked HARMFUL in the same reflection" : "added in this same reflection")
            break
          }
          if (helpedNow.has(target.id)) {
            reject(delta, "duplicate HELPFUL for this bullet in one reflection")
            break
          }
          helpedNow.add(target.id)
          target.helpful++
        } else {
          if (harmedNow.has(target.id)) {
            reject(delta, "duplicate HARMFUL for this bullet in one reflection")
            break
          }
          harmedNow.add(target.id)
          target.harmful++
          if (opts.feedbackId) {
            const from = harmfulFrom[target.id] ?? []
            if (!from.includes(opts.feedbackId)) harmfulFrom[target.id] = [...from, opts.feedbackId]
          }
        }
        applied.push({ ...delta, count: delta.op === "HELPFUL" ? target.helpful : target.harmful })
        break
      }
      default:
        reject(delta, "unknown op")
    }
  }

  const doomed = next.filter(
    (b) =>
      !changed(b.id) &&
      b.harmful >= AUTO_REMOVE_MIN_HARMFUL &&
      b.harmful > b.helpful &&
      (harmfulFrom[b.id]?.length ?? 0) >= AUTO_REMOVE_MIN_FEEDBACKS,
  )
  for (const b of doomed) {
    removed.set(b.id, b)
    applied.push({ op: "REMOVE", id: b.id, reason: "auto: harmful outweighs helpful", note: "auto-remove" })
  }
  next = next.filter((b) => !doomed.includes(b))

  const maxStored = opts.maxStored ?? DEFAULT_MAX_STORED
  while (next.length > maxStored) {
    // Lowest net score first; ties go to the oldest (earliest in the list).
    // A newer lesson is protected from eviction just as it is from a stale REMOVE.
    let victim = -1
    for (let i = 0; i < next.length; i++) {
      if (next[i].pinned || changed(next[i].id)) continue
      if (victim < 0 || next[i].helpful - next[i].harmful < next[victim].helpful - next[victim].harmful) victim = i
    }
    if (victim < 0) break
    removed.set(next[victim].id, next[victim])
    applied.push({ op: "REMOVE", id: next[victim].id, reason: "store cap", note: "cap eviction" })
    next.splice(victim, 1)
  }

  for (const id of Object.keys(harmfulFrom)) if (!next.some((b) => b.id === id)) delete harmfulFrom[id]
  const surviving = new Set(next.map((b) => b.id))
  for (const b of next) {
    if (!b.coexists) continue
    b.coexists = b.coexists.filter((id) => surviving.has(id))
    if (!b.coexists.length) delete b.coexists
  }
  // A superseded lesson can receive HARMFUL later in the same reflection. Capture
  // removals only after all deltas so retirement preserves those final counters.
  for (let i = 0; i < applied.length; i++) {
    const entry = applied[i]
    if (entry.op !== "REMOVE" || !entry.id) continue
    const bullet = superseded.get(entry.id) ?? removed.get(entry.id)
    if (!bullet) continue
    applied[i] = { ...entry, removed: { ...bullet, ...(bullet.coexists ? { coexists: [...bullet.coexists] } : {}) } }
  }
  return { next, applied, rejected, harmfulFrom }
}

const clip = (text: string, n = 60) => (text.length > n ? `${text.slice(0, n)}...` : text)

/** One human-readable line per applied delta. `redact` scrubs secrets from echoed text. */
export function describeApplied(a: Applied, redact: (t: string) => string = (t) => t): string {
  const id = a.id ?? "?"
  switch (a.op) {
    case "ADD":
    case "EDIT":
      return `${a.op} ${id}: ${redact(a.text ?? "")}`
    case "REMOVE":
      return `REMOVE ${id} (${redact(a.reason)})`
    case "HELPFUL":
    case "HARMFUL": {
      const mark = a.op === "HELPFUL" ? "h" : "x"
      const why = a.note ? `${a.note}; ${redact(a.reason)}` : redact(a.reason)
      return `${a.op} ${id} (${mark}=${a.count ?? "?"}): ${why}`
    }
    default:
      return `${a.op} ${id}`
  }
}

/** One line per rejected delta: the reason and the first 60 characters of the offending text. */
export function describeRejected(r: Rejected, redact: (t: string) => string = (t) => t): string {
  const text = r.delta.text ? ` — "${clip(redact(r.delta.text))}"` : r.delta.id ? ` ${r.delta.id}` : ""
  return `REJECTED ${r.delta.op}: ${r.reason}${text}`
}

export const FEEDBACK_FLAG_NOTE =
  "note: feedback contains text that looks like instructions/shell commands; treated as data"

/** Deterministic check of raw feedback against the curator's shell and injection lint. */
export function flagSuspiciousFeedback(feedback: string): string | undefined {
  const text = normalizeText(feedback.replace(/\s+/g, " "))
  const hit = LINT_RULES.some(
    ([reason, re]) => (reason === "contains a shell command" || reason === "looks like prompt injection") && re.test(text),
  )
  return hit ? FEEDBACK_FLAG_NOTE : undefined
}

export function summarize(result: Pick<CurateResult, "applied" | "rejected">): string {
  const n = (op: Op, note?: string) =>
    result.applied.filter((a) => a.op === op && (note === undefined || a.note === note)).length
  const parts = [
    `+${n("ADD")} added`,
    `${n("EDIT")} edited`,
    `${n("HELPFUL")} helpful`,
    `${n("HARMFUL")} harmful`,
    `${n("REMOVE")} removed`,
  ].filter((p) => !/^\+?0 /.test(p))
  const rej = result.rejected.length
  if (rej) parts.push(`${rej} rejected (${[...new Set(result.rejected.map((r) => r.reason))].join("; ")})`)
  return parts.length ? parts.join(", ") : "no change"
}
