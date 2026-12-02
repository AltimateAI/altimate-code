import { type Finding, type Severity, type Confidence, SEVERITY_ORDER, blankNames, groupKeyTitle, verifierDemoted } from "./finding"
import { type VerdictEnvelope, type PostingPolicy, DEFAULT_POSTING_POLICY, isOutsideProjectReason } from "./verdict"
import { SAME_APPLIES_RE, sameAppliesLine } from "./conventions"

/**
 * Render a verdict envelope for humans (PR summary markdown) and for the VCS
 * inline-comment API. Kept separate from the engine so posting surfaces
 * (GitHub/GitLab/TUI) share one renderer.
 */

export const REVIEW_MARKER = "<!-- altimate-code-review -->"

const SEVERITY_EMOJI: Record<Severity, string> = {
  critical: "🛑",
  warning: "⚠️",
  suggestion: "💡",
}

const VERDICT_LABEL: Record<VerdictEnvelope["verdict"], string> = {
  APPROVE: "✅ Approved",
  COMMENT: "💬 Reviewed with comments",
  REQUEST_CHANGES: "🛑 Changes requested",
}

/** One-line headline used at the top of the summary and as the check title. */
export function verdictHeadline(env: VerdictEnvelope): string {
  const { critical, warning, suggestion } = env.summary
  const counts =
    [critical && `${critical} critical`, warning && `${warning} warning`, suggestion && `${suggestion} suggestion`]
      .filter(Boolean)
      .join(", ") || "no findings"
  // tierClassified is optional in the schema — guard against externally-built
  // envelopes that mark tierForced without threading the original classification.
  const tierLabel = env.tierForced
    ? `${env.tier} tier — forced (was ${env.tierClassified ?? "unknown"})`
    : `${env.tier} tier`
  return `${VERDICT_LABEL[env.verdict]} — ${counts} (${tierLabel})`
}

/** Default size budget for the posted PR comment (characters). */
export const SUMMARY_BUDGET_CHARS = 5_000
/** The same finding on this many models or more, at one severity, collapses into one bullet. */
export const GROUP_MIN_MODELS = 2

export interface RenderOptions {
  /** Character budget for the comment; findings beyond it are counted, not listed.
   *  `Infinity` renders everything (local CLI output). */
  maxChars?: number
  /** Finding ids already commented inline on the PR (see postedFindingIds). */
  alreadyPosted?: Set<string>
  /** False when the summary is the only output (local CLI, agent tool): every
   *  finding is then rendered in full instead of as an inline one-liner. */
  inline?: boolean
  /** False renders a clean run even under `silentWhenClean` (to replace an
   *  earlier summary that listed findings). */
  allowSilent?: boolean
  /** Every file the PR lists, mapped to its head-side commentable lines
   *  (`undefined` when unknown; see commentableLines and inlineEligible):
   *  findings outside them are not posted inline, so they render in full here. */
  commentable?: Map<string, Set<number> | undefined>
}

/** Full PR/MR summary comment body (markdown), prefixed with the dedup marker.
 *  Returns `""` for a clean run under `silentWhenClean`: nothing to post. */
export function renderSummary(env: VerdictEnvelope, opts: RenderOptions = {}): string {
  const maxChars = opts.maxChars ?? SUMMARY_BUDGET_CHARS
  // Uncapped (local) output lists every finding with its own location and whole titles.
  const group = maxChars !== Infinity
  const titleOf = (text: string) => (group ? clipTitle(text, BULLET_TITLE_MAX) : text)
  const notes = coverageNotes(env, budget(maxChars, NOTES_SHARE))
  if (
    !env.findings.length &&
    !notes.length &&
    !env.summary.degraded &&
    !env.override &&
    env.verdict === "APPROVE" &&
    opts.allowSilent !== false &&
    postingPolicy(env).silentWhenClean
  )
    return ""

  const lines: string[] = [REVIEW_MARKER, "", `## ${verdictHeadline(env)}`, ""]
  const projects = env.scope?.projects ?? []
  if (projects.length > 1) lines.push(`Reviewed ${projects.length} dbt projects: ${projects.map((p) => p.root || ".").join(", ")}`, "")

  if (env.summary.degraded) {
    lines.push(
      "> ⚙️ **Lint-only run** — no changed model resolved against a dbt manifest, so lineage, equivalence and",
      "> data-impact checks were skipped. Wire `manifest_path` (and optionally warehouse creds) for the full verdict.",
      "",
    )
  }
  lines.push(...notes)
  // A blocking verdict must be explainable from the comment: rule findings that were not posted
  // but still count toward it are listed with why they were withheld.
  if (env.withheld?.length) {
    lines.push(
      `### Withheld rule findings that count toward this verdict (${env.withheld.length})`,
      "",
      "Not posted as comments, but the verdict counts them:",
      "",
      ...env.withheld
        .slice(0, WITHHELD_RENDER_CAP)
        .map((w) => `- \`${w.file}${w.startLine ? `:${w.startLine}` : ""}\` — ${titleOf(w.title)} (${WITHHELD_REASON[w.reason]})`),
      ...(env.withheld.length > WITHHELD_RENDER_CAP
        ? [`- … and ${env.withheld.length - WITHHELD_RENDER_CAP} more in the verdict envelope`]
        : []),
      "",
    )
  }

  const tail: string[] = []
  // G1 (Round 18) — surface classifier reasons when --explain-tier populated
  // them, so a customer can see why the review ran at this tier. Also surfaces
  // when --force-tier bypassed the classifier (tierReasons is auto-populated).
  // Truncate the rendered summary on very large diffs: classifyPR appends one
  // reason per file forcing FULL tier (e.g. every touched schema.yml or every
  // PII column), which bloats the comment on wide PRs. The full list stays in
  // the signed envelope's tierReasons[]; the summary shows the first 8.
  if (env.tierReasons && env.tierReasons.length) {
    const RENDER_CAP = 8
    // Pick an inline-code-span fence longer than any backtick run inside `r`
    // so a path like `packages/…/foo`bar`.sql` cannot terminate the span
    // (cubic-review P3).
    const spans = env.tierReasons.slice(0, RENDER_CAP).map(codeSpan)
    // Whole reasons only, within the tier line's share of the budget.
    const prefix = `> 🧭 **Tier: ${env.tier}** — `
    const shown = takeWhole(spans, budget(maxChars, TIER_SHARE) - prefix.length - 60, ", ")
    const rest = env.tierReasons.length - shown.length
    const overflow = rest ? `${shown.length ? " " : ""}(+${rest} more in verdict envelope)` : ""
    tail.push(`${prefix}${shown.join(", ")}${overflow}`, "")
  }
  if (env.override) {
    tail.push(
      `> 🔓 **Break-glass override** by @${env.override.by}: ${clip(env.override.reason, budget(maxChars, OVERRIDE_SHARE))}`,
      `> (would have been \`${env.override.priorVerdict}\`)`,
      "",
    )
  }
  tail.push(
    "---",
    `<sub>altimate dbt-pr-review · verdict \`${env.verdict}\`` +
      (env.signature ? ` · signed \`${env.signature.slice(0, 18)}…\`` : "") +
      (env.manifestHash ? ` · manifest \`${env.manifestHash.slice(0, 10)}\`` : "") +
      (env.scope?.baseRef ? ` · base \`${env.scope.baseRef}\`` : "") +
      (env.ai?.state === "ok" && env.ai.model ? ` · AI \`${env.ai.model}\`` : "") +
      (env.ai?.tokens ? ` · tokens ${(env.ai.tokens.inputTotal + env.ai.tokens.output).toLocaleString("en-US")}` : "") +
      "</sub>",
  )

  if (!env.findings.length) {
    lines.push(
      env.withheld?.length
        ? "No findings posted; the verdict rests on the withheld rule findings above."
        : "No issues found in the changed dbt models. 🎉",
      "",
    )
    return [...lines, ...tail].join("\n")
  }

  // Findings posted inline get a one-line pointer here; the comment on the
  // diff carries the detail. Pre-existing findings sit in a collapsed list.
  const deferredIds = new Set(inlineComments(env, opts.alreadyPosted, opts.commentable).deferred.map((f) => f.id))
  const posting = postingPolicy(env)
  // Findings shown through their lead's inline comment (`groupedInto`) get no line of their own;
  // without inline comments every finding is listed.
  const collapsed = opts.inline === false ? new Set<string>() : collapsedFindings(env, opts.alreadyPosted, opts.commentable)
  const shown = env.findings.filter((f) => !collapsed.has(f.id))
  const inline =
    opts.inline === false
      ? []
      : shown.filter((f) => inlineEligible(f, posting, opts.commentable) && !deferredIds.has(f.id))
  const inlineIds = new Set(inline.map((f) => f.id))
  const preExisting = shown.filter((f) => f.preExisting && !inlineIds.has(f.id))
  const rest = shown.filter((f) => !f.preExisting && !inlineIds.has(f.id))
  if (inline.length) {
    lines.push(
      `### Inline (${inline.length})`,
      "",
      ...inline.map((f) => `- \`${f.file}:${f.startLine}\` — ${titleOf(f.title)}`),
      "",
    )
  }

  // Findings fill the budget left after the fixed parts, most severe first.
  // Listing stops at the first bullet that does not fit, so a later, shorter
  // finding is never shown while a more severe one is hidden. What does not fit
  // is counted per severity, never silently dropped: the envelope keeps every
  // finding. The reserve keeps room for the "… N more finding(s)" line.
  const overflowReserve = 260
  let used = [...lines, ...tail].join("\n").length + overflowReserve
  const hidden: Record<Severity, number> = { critical: 0, warning: 0, suggestion: 0 }
  let full = false
  // `head(count)` is a section's heading lines; `close` ends the section.
  const fit = (head: (count: string) => string[], total: number, bullets: Bullet[], close: string[]) => {
    const listed: string[] = []
    let listedCount = 0
    // Room for the heading in its longest form (`k of N`).
    let headCost = head(`${total} of ${total}`).join("\n").length + close.join("\n").length + 2
    for (const b of bullets) {
      const cost = b.text.length + 1 + headCost
      if (full || used + cost > maxChars) {
        full = true
        hidden[b.severity] += b.count
        continue
      }
      listed.push(b.text)
      listedCount += b.count
      used += cost
      headCost = 0
    }
    if (!listed.length) return
    lines.push(...head(listedCount < total ? `${listedCount} of ${total}` : `${total}`), ...listed, ...close, "")
  }
  const grouped = groupBySeverity(rest)
  for (const sev of ["critical", "warning", "suggestion"] as const) {
    const items = grouped[sev]
    if (!items.length) continue
    fit((count) => [`### ${SEVERITY_EMOJI[sev]} ${capitalize(sev)} (${count})`, ""], items.length, bulletsFor(items, group), [])
  }
  if (preExisting.length) {
    // Most severe first, so the listing stops at the same point as above.
    const pre = groupBySeverity(preExisting)
    fit(
      (count) => [`<details><summary>Pre-existing (${count})</summary>`, ""],
      preExisting.length,
      bulletsFor([...pre.critical, ...pre.warning, ...pre.suggestion], group),
      ["", "</details>"],
    )
  }
  const hiddenTotal = hidden.critical + hidden.warning + hidden.suggestion
  if (hiddenTotal) {
    const bySeverity = (["critical", "warning", "suggestion"] as const)
      .filter((sev) => hidden[sev])
      .map((sev) => `${hidden[sev]} ${sev}`)
      .join(", ")
    lines.push(
      `> … ${hiddenTotal} more finding(s) not shown (${bySeverity}) to keep this comment short — the full list is in the job log ` +
        "and in the verdict envelope (`altimate review --json --output <file>`).",
      "",
    )
  }
  return [...lines, ...tail].join("\n")
}

/** A finding's body without the grouping's "same applies" sentence: a summary bullet lists each
 *  finding it shows, and the sentence may name findings dropped later. */
const shownBody = (f: Finding) => f.body.replace(SAME_APPLIES_RE, "")

// Shares of the comment budget for the fixed metadata, so it never crowds out
// the findings or pushes the comment past the budget on its own.
const TIER_SHARE = 0.15
const NOTES_SHARE = 0.25
const OVERRIDE_SHARE = 0.1

/** `share` of a finite budget; unlimited stays unlimited. */
function budget(maxChars: number, share: number): number {
  return maxChars === Infinity ? Infinity : Math.floor(maxChars * share)
}

/** The leading whole units whose `sep`-joined length fits in `max`. */
function takeWhole(units: string[], max: number, sep: string): string[] {
  const out: string[] = []
  let len = 0
  for (const u of units) {
    const next = len + (out.length ? sep.length : 0) + u.length
    if (next > max) break
    out.push(u)
    len = next
  }
  return out
}

/** Free text cut at a word boundary to fit `max` (with `…`). */
function clip(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = text.slice(0, Math.max(0, max - 1))
  return `${cut.replace(/\s+\S*$/, "") || cut}…`
}

/** `groupKeyTitle` with the finding's model, named as a whole word mid-title
 *  (`Model orders modified — …`, `unique test removed from orders.id`), blanked
 *  too: the title half of the summary's grouping key. */
function summaryKeyTitle(f: Finding): string {
  const title = groupKeyTitle(f)
  if (!f.model) return title
  return title.replace(new RegExp(`(?<![\\w.])${f.model.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w])`, "g"), "…")
}

/** The backticked values in a finding's title and body other than its own model
 *  and file: what tells one member of a group from another. */
function distinguishingValues(f: Finding): string[] {
  const own = new Set([f.model, f.file].filter(Boolean))
  const values = [...`${f.title} ${shownBody(f)}`.matchAll(/`([^`]*)`/g)].map((m) => m[1]).filter((v) => !own.has(v))
  return [...new Set(values)]
}

// A budgeted bullet's body is clipped to this, so one long finding cannot fill
// the comment and hide the titles of the most severe findings.
const BULLET_BODY_MAX = 600
// As for the title (a wide model's PII title lists every column), so a single
// bullet always fits the room the capped notes leave.
const BULLET_TITLE_MAX = 200
// A grouped bullet's model list; its body and per-model detail share
// BULLET_BODY_MAX, so a grouped bullet is no larger than a single one.
const BULLET_NAMES_MAX = 200

/** `clip`, never ending inside a code span: a span left open is cut back to
 *  its opening run. A span opens on a run of backticks and closes on the next
 *  run of the same length (a double-backtick span may hold a single backtick),
 *  and a run the cut splits is dropped whole. Used for titles and for a grouped
 *  bullet's shortened body. */
function clipTitle(text: string, max: number): string {
  const clipped = clip(text, max)
  if (clipped === text) return clipped
  let body = clipped.slice(0, -1)
  if (body.endsWith("`") && text[body.length] === "`") body = body.replace(/`+$/, "")
  let open: { len: number; at: number } | undefined
  for (const m of body.matchAll(/`+/g)) {
    if (!open) open = { len: m[0].length, at: m.index }
    else if (m[0].length === open.len) open = undefined
  }
  if (open) body = body.slice(0, open.at)
  return body === clipped.slice(0, -1) ? clipped : `${body.trimEnd()}…`
}

/** One summary bullet and the findings it stands for (all of one severity). */
type Bullet = { text: string; count: number; severity: Severity }
/** Render findings as bullets. With `group`, findings that say the same thing
 *  (same category and severity, title and body once names are blanked) on
 *  GROUP_MIN_MODELS or more distinct models collapse into one bullet. */
function bulletsFor(items: Finding[], group: boolean): Bullet[] {
  // Budgeted (grouped) output clamps bodies; local output keeps them whole.
  const bodyOf = (text: string) => oneLine(group ? clampBody(text, BULLET_BODY_MAX) : text)
  const titleOf = (text: string) => (group ? clipTitle(text, BULLET_TITLE_MAX) : text)
  const groups = new Map<string, Finding[]>()
  for (const f of items) {
    // The body is part of the key: one rule with different messages (e.g. a
    // dialect check naming different functions) is different findings. The
    // severity is too: a group is listed under one severity.
    const key = group
      ? JSON.stringify([f.category, f.severity, summaryKeyTitle(f), blankNames(oneLine(shownBody(f)))])
      : f.id
    const g = groups.get(key)
    if (g) g.push(f)
    else groups.set(key, [f])
  }
  const out: Bullet[] = []
  for (const g of groups.values()) {
    // Group by distinct models: several findings of one rule on the SAME model
    // (e.g. two different columns) are distinct issues and stay separate bullets.
    const names = [...new Set(g.map((f) => f.model ?? f.file))]
    if (group && names.length >= GROUP_MIN_MODELS) {
      // A name longer than the whole list's budget is only counted, so it does
      // not stop the shorter names after it from being listed.
      const listed = takeWhole(
        names
          .map((n) => `\`${n}\``)
          .filter((n) => n.length <= BULLET_NAMES_MAX)
          .slice(0, 8),
        BULLET_NAMES_MAX,
        ", ",
      )
      const shown = listed.join(", ")
      const more = names.length > listed.length ? `${listed.length ? " " : ""}(+${names.length - listed.length} more)` : ""
      // Members that differ by more than their model (another function, a second
      // column on one model): list each member's own values.
      const values = g.map((f) => ({ f, v: distinguishingValues(f) }))
      const differ = values.some(({ v }) => v.join("\u0000") !== values[0].v.join("\u0000"))
      const hasDetail = differ && values.some(({ v }) => v.length)
      // Show a body verbatim only when every member says exactly that;
      // otherwise its names belong to one model, so show the blanked form. With
      // a per-model detail the body takes half the budget and the detail the rest.
      const lead = shownBody(g[0])
      const bodyText = g.every((f) => shownBody(f) === lead) ? lead : blankNames(lead)
      const body = hasDetail ? clipTitle(oneLine(bodyText), BULLET_BODY_MAX / 2) : bodyOf(bodyText)
      // Whole entries that fit, so a cut never lands inside a code span or drops
      // the count of the rest.
      const entries = values
        .slice(0, 8)
        .map(({ f, v }) => `\`${f.model ?? f.file}\`: ${v.map((x) => `\`${x}\``).join(", ") || "—"}`)
      const kept = takeWhole(entries, BULLET_BODY_MAX - body.length, " · ")
      const rest = values.length - kept.length
      const detail = hasDetail ? `  ${kept.join(" · ")}${rest ? `${kept.length ? " " : ""}(+${rest} more)` : ""}  \n` : ""
      const unverified = g.some((f) => f.degraded) ? " · _unverified_" : ""
      out.push({
        text:
          `- **${titleOf(summaryKeyTitle(g[0]))}** — ${g.length} findings across ${names.length} model(s): ${shown}${more}  \n` +
          `  ${body}  \n${detail}  <sub>${g[0].category}${unverified}</sub>`,
        count: g.length,
        severity: g[0].severity,
      })
      continue
    }
    for (const f of g) {
      const loc = f.file + (f.startLine ? `:${f.startLine}` : "")
      out.push({
        text:
          `- **${titleOf(f.title)}**  \n` +
          (f.evidenceLine ? `  ${evidenceText(f, group ? BULLET_TITLE_MAX : Infinity)}  \n` : "") +
          `  ${bodyOf(shownBody(f))}  \n  <sub>\`${loc}\`${f.degraded ? " · _unverified_" : ""} · ${f.category}</sub>`,
        count: 1,
        severity: f.severity,
      })
    }
  }
  return out
}

const WITHHELD_REASON: Record<NonNullable<VerdictEnvelope["withheld"]>[number]["reason"], string> = {
  rule_type_off: "rule type not posted while the AI review runs",
  refuted: "refuted by the verifier",
  unverifiable_high_sev: "the verifier could not check it",
  noisy_type_not_confirmed: "noisy rule type the verifier did not confirm",
}

/** Withheld findings listed in the summary at most; the envelope keeps every one. */
const WITHHELD_RENDER_CAP = 10

/**
 * What the review could not fully check, each on its own line: undecidable
 * findings, models without compiled SQL, files outside the dbt project, and
 * the advisory AI lane when it did not run. Kept separate from the lint-only
 * banner so one undecidable finding never mislabels a manifest-backed run.
 */
export function coverageNotes(env: VerdictEnvelope, maxChars = Infinity): string[] {
  const notes: string[] = []
  // Diagnostic reasons are clipped only in a budgeted comment; local output is whole.
  const clipReason = (text: string) => (maxChars === Infinity ? text : clip(text, 200))
  // Engine and unverified reasons quote engine error text: shown as code spans.
  const reasonOf = (text: string) => codeSpan(clipReason(text))
  const undecided = env.findings.filter((f) => f.degraded).length
  if (undecided) notes.push(`${undecided} finding(s) could not be decided by the engine and are marked _unverified_.`)
  const unverified = env.scope?.unverified ?? []
  const byReason = new Map<string, string[]>()
  for (const u of unverified) {
    const paths = byReason.get(u.reason)
    if (paths) paths.push(u.path)
    else byReason.set(u.reason, [u.path])
  }
  for (const [reason, paths] of byReason) {
    const label = `${paths.length} model(s) not fully verified — ${reasonOf(reason)}`
    const hint = /compiled SQL/.test(reason)
      ? " Run `dbt compile` (and compile the base into `target-base/`) for equivalence and lineage checks."
      : ""
    // Whole paths only: at most 5, and within an even share of the notes budget.
    const shown = takeWhole(
      paths.slice(0, 5).map((p) => `\`${p}\``),
      maxChars / (byReason.size + 1) - label.length - hint.length - 30,
      ", ",
    )
    const more = paths.length > shown.length ? `${shown.length ? " and " : " "}${paths.length - shown.length} more` : ""
    notes.push(`${label}:${shown.length ? " " : ""}${shown.join(", ")}${more}.${hint}`)
  }
  // A failed check or a failed AI lane is why the verdict is not clean: these
  // notes go first, so the notes budget never hides them behind longer ones.
  const failures: string[] = []
  if (env.engineErrors?.length) {
    // Whole entries within a third of the notes budget (always the first); the rest are counted.
    const entries = env.engineErrors.map((e) => `${e.method} ×${e.count} (${reasonOf(e.reason)})`)
    const shown = takeWhole(entries.slice(1), maxChars / 3 - entries[0].length - 2, "; ")
    const more = entries.length > shown.length + 1 ? `; and ${entries.length - shown.length - 1} more` : ""
    failures.push(
      `Some engine checks failed and did not run: ${[entries[0], ...shown].join("; ")}${more}. This verdict is not a clean approval.`,
    )
  }
  // The ledger lists out-of-scope and moved files by path; the count lines are
  // for envelopes that carry only the counts.
  const ledger = notReviewedLedger(env)
  const listed = new Set(ledger.map((e) => e.path))
  const scopePaths = env.scope?.notReviewed ?? []
  if (env.scope?.outOfScopeFiles && !scopePaths.some((e) => isOutsideProjectReason(e.reason) && listed.has(e.path)))
    notes.push(`${env.scope.outOfScopeFiles} changed file(s) outside the dbt project were not reviewed.`)
  if (env.scope?.movedUnchangedFiles && !scopePaths.some((e) => /^moved without edits/.test(e.reason) && listed.has(e.path)))
    notes.push(
      `${env.scope.movedUnchangedFiles} file(s) moved without edits (no content changes to review). ${MOVED_HINT}`,
    )
  if (env.policy?.changedInPr?.length) {
    notes.push(
      `This PR changes the review policy (\`.altimate/review.yml\`: ${env.policy.changedInPr.join(", ")}). ` +
        "The base branch's policy was applied; the change takes effect after merge.",
    )
  }
  if (env.ai && env.ai.state !== "ok") {
    const what = { skipped: "skipped", timeout: "timed out", error: "failed" }[env.ai.state]
    // A lane that was skipped is a plain note; one that timed out or failed goes with the failures.
    ;(env.ai.state === "skipped" ? notes : failures).push(
      `Advisory AI review ${what}${env.ai.reason ? `: ${clipReason(env.ai.reason)}` : ""}.`,
    )
  } else if (env.ai?.reason) {
    // Some calls answered and some failed: the files in the failed calls were not reviewed by the AI.
    failures.push(`Advisory AI review partly failed: ${clipReason(env.ai.reason)}.`)
  }
  // Files over the AI coverage quotas still went through the deterministic checks,
  // so they are a note on the AI lane, not entries in the "Not reviewed" ledger.
  const aiUnsent = env.ai?.unsent ?? []
  if (aiUnsent.length) {
    const head = aiUnsent.slice(0, 5).map(codeSpan).join(", ")
    const more = aiUnsent.length > 5 ? ` and ${aiUnsent.length - 5} more` : ""
    notes.push(
      `${aiUnsent.length} file(s) were not sent to the advisory AI review (file quota); the deterministic checks still ran on them: ${head}${more}.`,
    )
  }
  // Rule findings the rule-noise steps withheld (rule types off, refuted, the rule-post policy).
  const offCount = Object.values(env.rulesOff ?? {}).reduce((a, b) => a + b, 0)
  const refutedCount = env.rulesRefuted ?? 0
  const policyCount = env.rulePolicy ? env.rulePolicy.dropped.unverifiable_high_sev + env.rulePolicy.dropped.noisy_type_not_confirmed : 0
  if (offCount + refutedCount + policyCount)
    notes.push(
      `${offCount + refutedCount + policyCount} rule finding(s) not posted (rule types off: ${offCount}, refuted by the verifier: ${refutedCount}, rule-post policy: ${policyCount}); the envelope lists the counts.`,
    )
  notes.unshift(...failures)
  // Whole notes within the budget; the rest are counted.
  const lines = takeWhole(
    notes.map((n) => `> ℹ️ ${n}`),
    maxChars - 80,
    "\n",
  )
  if (lines.length < notes.length) lines.push(`> ℹ️ +${notes.length - lines.length} more note(s) in the verdict envelope.`)
  const out = lines.length ? [...lines, ""] : []
  // The ledger gets what the notes leave of the budget.
  return [...out, ...ledgerBlock(ledger, maxChars - out.join("\n").length)]
}

/** Paths shown in the "Not reviewed" block at most; the rest are counted. */
export const LEDGER_MAX_PATHS = 30

/** The coverage ledger minus the `unverified` entries, which have their own
 *  note above it. */
function notReviewedLedger(env: VerdictEnvelope): Array<{ path: string; reason: string }> {
  const unverified = new Set((env.scope?.unverified ?? []).map((u) => `${u.path}\0${u.reason}`))
  return (env.scope?.notReviewed ?? []).filter((e) => !unverified.has(`${e.path}\0${e.reason}`))
}

const MOVED_HINT =
  "Folder-level config in `dbt_project.yml` (`+schema`, `+materialized`, `+tags`) can still change where and how a moved model builds."

/** Collapsed "Not reviewed: n file(s)" block, grouped by reason: whole paths
 *  within `maxChars`, the rest counted. */
function ledgerBlock(ledger: Array<{ path: string; reason: string }>, maxChars = Infinity): string[] {
  if (!ledger.length) return []
  const byReason = new Map<string, string[]>()
  for (const e of ledger) {
    const paths = byReason.get(e.reason)
    if (paths) paths.push(e.path)
    else byReason.set(e.reason, [e.path])
  }
  const lines = [`<details><summary>Not reviewed: ${ledger.length} file(s)</summary>`, ""]
  // Room left after the opening, the closing and the "… and N more" line.
  let room = maxChars - lines.join("\n").length - 40
  let shown = 0
  for (const [reason, paths] of byReason) {
    if (shown >= LEDGER_MAX_PATHS) break
    // Escape Markdown emphasis so a glob like `**/*.md` in a reason renders literally.
    const label = `${reason.replace(/([*_])/g, "\\$1")} (${paths.length}):`
    const hint = /^moved without edits/.test(reason) ? ["", MOVED_HINT] : []
    const take = takeWhole(
      paths.slice(0, LEDGER_MAX_PATHS - shown).map((p) => `- ${codeSpan(p)}`),
      room - label.length - [...hint, ""].join("\n").length - 2,
      "\n",
    )
    if (!take.length) break
    shown += take.length
    const block = [label, ...take, ...hint, ""]
    lines.push(...block)
    room -= block.join("\n").length + 1
  }
  if (ledger.length > shown) lines.push(`… and ${ledger.length - shown} more`, "")
  lines.push("</details>", "")
  return lines
}

/** GitHub `pulls.createReview` inline comments — only findings with a line.
 *  A multi-line range (a suggestion block) sets `start_line`/`start_side`. */
export interface InlineComment {
  path: string
  line: number
  side: "RIGHT"
  start_line?: number
  start_side?: "RIGHT"
  body: string
}

/** Rendered length cap for a finding body; the envelope keeps the full text. */
export const BODY_MAX_CHARS = 600

/** Cut `body` to at most `max` characters at a sentence boundary (a word
 *  boundary when no sentence ends late enough) and append "…". A code fence
 *  left open by the cut is closed. */
export function clampBody(body: string, max = BODY_MAX_CHARS): string {
  if (body.length <= max) return body
  const cutTo = (limit: number) => {
    const head = body.slice(0, limit - 1)
    const sentence = Math.max(...[". ", "! ", "? ", ".\n", "\n\n"].map((t) => head.lastIndexOf(t)))
    const word = head.search(/\s\S*$/)
    const cut = sentence >= limit / 2 ? sentence + 1 : word > 0 ? word : head.length
    return head.slice(0, cut).trimEnd() + "…"
  }
  const out = cutTo(max)
  const FENCE = "\n```"
  // The closing fence counts against the cap.
  if ((out.match(/^```/gm) ?? []).length % 2) {
    const shorter = cutTo(max - FENCE.length)
    return (shorter.match(/^```/gm) ?? []).length % 2 ? shorter + FENCE : shorter
  }
  return out
}

/** Inline code span for `s`, fenced longer than any backtick run inside it. */
function codeSpan(s: string): string {
  const runs = s.match(/`+/g)
  const fence = "`".repeat((runs ? Math.max(...runs.map((r) => r.length)) : 0) + 1)
  // A leading/trailing backtick needs a space so it isn't glued to the fence.
  const pad = /^`|`$/.test(s) ? " " : ""
  return `${fence}${pad}${s}${pad}${fence}`
}

/** `` `file:line` — `<source line>` ``: the line a finding quotes as evidence,
 *  cut to `max` characters before it is fenced. */
function evidenceText(f: Finding, max = Infinity): string {
  const loc = f.file + (f.startLine ? `:${f.startLine}` : "")
  return `\`${loc}\` — ${codeSpan(clip(oneLine(f.evidenceLine ?? ""), max))}`
}

/** A GitHub suggestion block replacing the comment's line range. */
function suggestionBlock(replacement: string): string {
  const runs = replacement.match(/`{3,}/g)
  const fence = "`".repeat(Math.max(3, ...(runs ?? []).map((r) => r.length + 1)))
  return `${fence}suggestion\n${replacement}\n${fence}`
}

/** Hidden per-finding marker on inline comments, keyed by the finding's stable
 *  fingerprint (rule, file, model, column — not the line), so a rerun can tell
 *  which findings are already on the PR. */
export function findingMarker(id: string): string {
  return `<!-- altimate-finding:${id} -->`
}

/** Finding ids already posted, read from existing inline comment bodies. Only
 *  the markers `inlineComments` appends at the very end count (a lead comment
 *  ends with its own marker and one per finding folded into it): one inside
 *  the body can be echoed PR text (SQL or an AI finding quoting it). */
export function postedFindingIds(bodies: Array<string | null | undefined>): Set<string> {
  const out = new Set<string>()
  for (const b of bodies) {
    const tail = /(?:<!-- altimate-finding:[\w-]+ -->\s*)+$/.exec(b ?? "")
    for (const m of tail?.[0].matchAll(/<!-- altimate-finding:([\w-]+) -->/g) ?? []) out.add(m[1])
  }
  return out
}

/** Line numbers on the head side of a unified diff that GitHub accepts for an
 *  inline comment: added lines and context lines inside a hunk. */
export function commentableLines(diff: string | undefined): Set<number> {
  const out = new Set<number>()
  if (!diff) return out
  let right = 0
  let inHunk = false
  const rows = diff.split("\n")
  if (rows[rows.length - 1] === "") rows.pop() // the diff's trailing newline, not a line
  for (const line of rows) {
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
    if (h) {
      right = Number(h[1])
      inHunk = true
      continue
    }
    // File headers (`--- a/…`, `+++ b/…`) only occur outside a hunk.
    if (!inHunk || line.startsWith("\\")) continue
    // A blank context line may have lost its leading space in transit.
    if (line.startsWith("+") || line.startsWith(" ") || line === "") out.add(right++)
    else if (!line.startsWith("-")) inHunk = false
  }
  return out
}

/** The posting policy an envelope was produced under (defaults for envelopes
 *  from releases that did not record one). */
export function postingPolicy(env: Pick<VerdictEnvelope, "policy">): PostingPolicy {
  return env.policy?.posting ?? DEFAULT_POSTING_POLICY
}

const CONFIDENCE_ORDER: Record<Confidence, number> = { high: 3, medium: 2, low: 1, unknown: 0 }

/** Whether a finding may be posted as an inline comment: an inline-tier rule
 *  (AI findings default to inline in `ruleTier`) that the verifier did not move
 *  to the summary, on a line the PR added, at or above the severity floor.
 *  With `commentable` (every file the PR lists, mapped to its head-side
 *  commentable lines, see `commentableLines`), the line must also be inside the
 *  PR's diff hunks: GitHub rejects the whole batch over one line outside the
 *  diff. A file listed with `undefined` lines has unknown hunks (GitHub omits
 *  the patch for large diffs): its lines are attempted, and the 422 fallback
 *  covers a miss. A file the PR does not list gets no inline comment. */
export function inlineEligible(
  f: Finding,
  posting: PostingPolicy,
  commentable?: Map<string, Set<number> | undefined>,
): boolean {
  // The verifier's demotion wins over any tier, including a config rule that
  // re-tiers AI findings to `inline` after the AI lane ran.
  if (verifierDemoted(f) || f.tier !== "inline") return false
  if (f.preExisting || typeof f.startLine !== "number") return false
  if (commentable) {
    if (!commentable.has(f.file)) return false
    const lines = commentable.get(f.file)
    if (lines && !lines.has(f.startLine)) return false
  }
  return SEVERITY_ORDER[f.severity] >= SEVERITY_ORDER[posting.inlineSeverityFloor]
}

/**
 * Findings folded into a lead comment (`groupedInto`, see `groupConventionFindings`) that this
 * run shows only through the lead: the lead is in the envelope, is posted inline by this run
 * (eligible, not yet on the PR, within the inline budget). Once the lead is on the PR it is not
 * posted again, so a finding newly folded into it is posted on its own; those the posted lead
 * already listed carry its markers and count as posted. When the lead does not go inline this
 * run (ineligible, or over the budget), each folded finding stands on its own.
 */
export function collapsedFindings(
  env: Pick<VerdictEnvelope, "findings" | "policy">,
  alreadyPosted: Set<string> = new Set(),
  commentable?: Map<string, Set<number> | undefined>,
): Set<string> {
  return inlinePlan(env, alreadyPosted, commentable).collapsed
}

/** Which findings this run posts inline, which are deferred, and which are folded into a posted lead. */
function inlinePlan(
  env: Pick<VerdictEnvelope, "findings" | "policy">,
  alreadyPosted: Set<string>,
  commentable?: Map<string, Set<number> | undefined>,
): { posted: Finding[]; deferred: Finding[]; collapsed: Set<string> } {
  const posting = postingPolicy(env)
  const leads = new Map(env.findings.map((f) => [f.id, f]))
  // Folded into a lead that may go inline; settled below against the budget.
  // A finding already on the PR (listed by an earlier lead's comment) is not folded again, so a
  // lead picked anew on a later push neither re-lists it nor re-emits its marker.
  // Grouping ignores the verifier's demotions and runs before findings are marked pre-existing,
  // so a finding is folded only when it could go inline itself (tier, verifier, pre-existing,
  // severity floor, a line inside the PR's diff); otherwise it keeps its own summary entry.
  const foldable = env.findings.filter((f) => {
    const lead = f.groupedInto ? leads.get(f.groupedInto) : undefined
    return (
      !!lead &&
      !alreadyPosted.has(f.id) &&
      !alreadyPosted.has(lead.id) &&
      inlineEligible(lead, posting, commentable) &&
      inlineEligible(f, posting, commentable)
    )
  })
  const foldableIds = new Set(foldable.map((f) => f.id))
  const fresh = env.findings
    .filter((f) => !foldableIds.has(f.id) && inlineEligible(f, posting, commentable) && !alreadyPosted.has(f.id))
    .sort(
      (a, b) =>
        SEVERITY_ORDER[b.severity] - SEVERITY_ORDER[a.severity] ||
        CONFIDENCE_ORDER[b.confidence] - CONFIDENCE_ORDER[a.confidence] ||
        a.file.localeCompare(b.file) ||
        a.startLine! - b.startLine!,
    )
  const posted = fresh.slice(0, posting.inlineBudget)
  const postedIds = new Set(posted.map((f) => f.id))
  const collapsed = new Set(foldable.filter((f) => postedIds.has(f.groupedInto!)).map((f) => f.id))
  // A finding whose lead is over the budget stands on its own; the budget is spent, so it is deferred.
  const released = foldable.filter((f) => !collapsed.has(f.id) && inlineEligible(f, posting, commentable) && !alreadyPosted.has(f.id))
  return { posted, deferred: [...fresh.slice(posting.inlineBudget), ...released], collapsed }
}

/**
 * Inline comments for this run: eligible findings not already on the PR, most
 * severe and most confident first, capped at the posting budget. Findings over
 * the budget are `deferred` and stay in the summary. A finding whose line is
 * outside the diff (see `commentable`) keeps its line in the envelope and is
 * listed in the summary instead. With `commentable` (every file the PR lists,
 * mapped to its head-side commentable lines), a file listed with `undefined`
 * lines has unknown hunks and its lines are attempted; a file the PR does not
 * list gets no inline comment (see `inlineEligible`).
 */
export function inlineComments(
  env: VerdictEnvelope,
  alreadyPosted: Set<string> = new Set(),
  commentable?: Map<string, Set<number> | undefined>,
): { comments: InlineComment[]; deferred: Finding[] } {
  const { posted, deferred, collapsed } = inlinePlan(env, alreadyPosted, commentable)
  const byId = new Map(env.findings.map((f) => [f.id, f]))
  const foldedInto = new Map<string, string[]>()
  for (const f of env.findings) if (collapsed.has(f.id)) foldedInto.set(f.groupedInto!, [...(foldedInto.get(f.groupedInto!) ?? []), f.id])
  const comments = posted.map((f): InlineComment => {
    const parts = [`${SEVERITY_EMOJI[f.severity]} **${clipTitle(f.title, BULLET_TITLE_MAX)}**`]
    if (f.evidenceLine) parts.push(evidenceText(f))
    // A lead's list of folded files is its own part, after the clamp: a long body must not cut it
    // while the folded findings' markers below count them as posted.
    const folded = foldedInto.get(f.id) ?? []
    // The grouping's own "same applies" sentence is always replaced: it may name findings that
    // were dropped later or are already on the PR.
    parts.push(clampBody(f.body.replace(SAME_APPLIES_RE, "")))
    if (folded.length) parts.push(sameAppliesLine(folded.map((id) => byId.get(id)!.file)))
    const s = f.suggestion
    if (s) parts.push(suggestionBlock(s.replacement))
    parts.push(findingMarker(f.id))
    // The folded findings this comment lists count as posted on the next run, so they are not
    // posted again on their own once this comment is on the PR.
    for (const id of foldedInto.get(f.id) ?? []) parts.push(findingMarker(id))
    const body = parts.join("\n\n")
    // GitHub applies a suggestion to the comment's line range, so the
    // comment spans exactly the replaced lines.
    if (!s) return { path: f.file, line: f.startLine!, side: "RIGHT", body }
    return {
      path: f.file,
      line: s.endLine,
      side: "RIGHT",
      ...(s.startLine !== s.endLine ? { start_line: s.startLine, start_side: "RIGHT" as const } : {}),
      body,
    }
  })
  return { comments, deferred }
}

function groupBySeverity(findings: Finding[]): Record<Severity, Finding[]> {
  const out: Record<Severity, Finding[]> = { critical: [], warning: [], suggestion: [] }
  for (const f of findings) out[f.severity].push(f)
  return out
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1)
}

function oneLine(s: string): string {
  return s.replace(/\s*\n\s*/g, " ").trim()
}
