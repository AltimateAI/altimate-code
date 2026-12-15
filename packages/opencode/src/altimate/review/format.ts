import { aiFailureMessage, workflowInert } from "./failure"
import { type Confidence, type Finding, type Severity, CODE_SPAN, SEVERITY_ORDER, blankNames, findingOrigin, verifierDemoted } from "./finding"
import {
  type PostingPolicy,
  type VerdictEnvelope,
  DEFAULT_POSTING_POLICY,
  holdsBackApproval,
  reviewIncomplete,
} from "./verdict"

/**
 * Render a verdict envelope for humans (PR summary markdown) and for the VCS
 * inline-comment API. Kept separate from the engine so posting surfaces
 * (GitHub/GitLab/TUI) share one renderer.
 */

/** The bare summary marker. Releases before per-project summaries wrote it for every project;
 *  this release's dbt PR review never writes it (the GitLab merge-request review still does, on
 *  GitLab), so a GitHub summary that starts with it is an older release's. */
export const REVIEW_MARKER = "<!-- altimate-code-review -->"

/** Summary marker of the repository-root project, and of a multi-project run. `/` cannot be the
 *  encoding of a subproject: every segment of one is non-empty. */
export const ROOT_SUMMARY_MARKER = "<!-- altimate-code-review project=/ -->"

/** What `markerProject` returns for the bare marker: an older release's summary, project unknown. */
export const LEGACY_SUMMARY: unique symbol = Symbol("legacy summary")

/** A summary marker at the very start of a comment, where `renderSummary` writes it: the bare one,
 *  or one keyed on a project (`summaryMarker`). Group 1 is the encoded project. Anchored, so a
 *  marker inside the body (a file path in a code span) never counts. The value charset leaves no
 *  way to end the HTML comment early. */
const SUMMARY_MARKER_RE = /^<!-- altimate-code-review(?: project=([A-Za-z0-9%._/]+))? -->/

/** A project root relative to the repository root, with forward slashes and no leading `./`
 *  or trailing slash; `""` for the repository root. A `\` counts as a separator, as everywhere
 *  else in the review: roots come from `repoRelative` in run.ts, which already turns `\` into `/`. */
export function normalizeProjectRoot(root: string | undefined): string {
  return (root ?? "")
    .replace(/\\/g, "/")
    .split("/")
    .filter((s) => s !== "" && s !== ".")
    .join("/")
}

/** Percent-encode one path segment down to `[A-Za-z0-9._]`, so `-`, `>` and spaces cannot appear. */
function encodeSegment(s: string): string {
  let out = ""
  for (const b of new TextEncoder().encode(s)) {
    const c = String.fromCharCode(b)
    out += /[A-Za-z0-9._]/.test(c) ? c : "%" + b.toString(16).toUpperCase().padStart(2, "0")
  }
  return out
}

/** The summary marker for a project: `ROOT_SUMMARY_MARKER` for the repository root, otherwise
 *  `<!-- altimate-code-review project=<root> -->` with each segment percent-encoded. */
export function summaryMarker(projectRoot: string | undefined): string {
  const root = normalizeProjectRoot(projectRoot)
  if (!root) return ROOT_SUMMARY_MARKER
  return `<!-- altimate-code-review project=${root.split("/").map(encodeSegment).join("/")} -->`
}

/** The project a comment's leading summary marker names (`""` for the repository root),
 *  `LEGACY_SUMMARY` for the bare marker, or `undefined` when the comment does not start with a
 *  marker, its value does not decode, or it is not the exact marker `summaryMarker` writes for
 *  that project (`project=.`, `project=a//b`). */
export function markerProject(body: string | null | undefined): string | typeof LEGACY_SUMMARY | undefined {
  const m = SUMMARY_MARKER_RE.exec(body ?? "")
  if (!m) return undefined
  if (m[1] === undefined) return LEGACY_SUMMARY
  let project: string
  try {
    project = decodeURIComponent(m[1])
  } catch {
    return undefined
  }
  return summaryMarker(project) === m[0] ? normalizeProjectRoot(project) : undefined
}

/** The project a review's summary is keyed on: the reviewed project's root, or the repository
 *  root for a multi-project run (`scope.projects` set), which keeps one combined summary. */
export function summaryProject(env: Pick<VerdictEnvelope, "scope">): string {
  return env.scope?.projects ? "" : normalizeProjectRoot(env.scope?.projectRoot)
}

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
      .join(", ") ||
    // Without findings, a run that broke would otherwise read as merely quiet.
    (reviewIncomplete(env)
      ? "no findings, the review did not complete"
      : env.findings.some((f) => f.preExisting)
        ? `no new findings (${env.findings.filter((f) => f.preExisting).length} pre-existing)`
        : "no findings")
  // tierClassified is optional in the schema — guard against externally-built
  // envelopes that mark tierForced without threading the original classification.
  const tierLabel = env.tierForced
    ? `${env.tier} tier — forced (was ${env.tierClassified ?? "unknown"})`
    : `${env.tier} tier`
  // An approval with checks left unverified says so where it is read first.
  const unverified = unverifiedFiles(env)
  // So does a run without counted findings, whatever its verdict: "no
  // findings" alone would read as fully checked.
  const quiet = !(critical || warning || suggestion) && !reviewIncomplete(env)
  const partial = (env.verdict === "APPROVE" || quiet) && unverified ? ` (${unverified} not fully verified)` : ""
  return `${VERDICT_LABEL[env.verdict]} — ${counts}${partial} (${tierLabel})`
}

/** Distinct files listed as not fully verified. A base without compiled SQL
 *  is not counted: it is the default CI setup and only weakens the base
 *  comparison (it stays in the coverage notes). */
function unverifiedFiles(env: VerdictEnvelope): number {
  const counted = (env.scope?.unverified ?? []).filter((u) => !isBaseCompileGap(u))
  return new Set(counted.map((u) => u.path)).size
}

type AiTokens = NonNullable<NonNullable<VerdictEnvelope["ai"]>["tokens"]>
const tokenCount = (t: AiTokens | undefined) => (t ? t.inputTotal + t.output : 0)
const fmtTokens = (n: number) => n.toLocaleString("en-US")

/** The footer's token count: finder, verifier and rule verifier together, broken down when more
 *  than one part is named. A replayed run's finder tokens were spent by the earlier run: they are
 *  named, not counted. */
function tokenFooter(env: VerdictEnvelope): string {
  const ai = env.ai
  if (!ai) return ""
  const finder = ai.replayed ? 0 : tokenCount(ai.tokens)
  const verifier = tokenCount(ai.verifier?.tokens)
  const ruleVerifier = tokenCount(ai.ruleVerifier?.tokens)
  const total = finder + verifier + ruleVerifier
  if (!total) return ""
  const parts = [
    ...(ai.replayed && ai.tokens ? ["finder replayed"] : finder ? [`finder ${fmtTokens(finder)}`] : []),
    ...(verifier ? [`verifier ${fmtTokens(verifier)}`] : []),
    ...(ruleVerifier ? [`rule verifier ${fmtTokens(ruleVerifier)}`] : []),
  ]
  const breakdown = parts.length > 1 ? ` (${parts.join(" · ")})` : ""
  return ` · tokens ${fmtTokens(total)}${breakdown}`
}

const isBaseCompileGap = (u: { kind?: string; side?: string }) => u.kind === "not_compiled" && u.side === "base"

/** Default size budget for the posted PR comment (characters). */
export const SUMMARY_BUDGET_CHARS = 5_000
/** The same finding on this many models or more collapses into one bullet. */
export const GROUP_MIN_MODELS = 2

export interface RenderOptions {
  /** Character budget for the comment; findings beyond it are counted, not listed.
   *  `Infinity` renders everything (local CLI output). */
  maxChars?: number
  /** Finding ids already commented inline on the PR by this tool (see postedFindingIds). */
  alreadyPosted?: Set<string>
  /** Finding ids of this tool's inline comments GitHub reports outdated: they still count toward the budget. */
  outdated?: Set<string>
  /** False when the summary is the only output (local CLI, agent tool, or the
   *  inline comments could not be posted): every finding is then rendered in
   *  full instead of as an inline one-line pointer. */
  inline?: boolean
  /** False renders a clean run even under `silentWhenClean` (to replace an
   *  earlier summary that listed findings). */
  allowSilent?: boolean
  /** Every file the PR lists, mapped to its head-side commentable lines (see
   *  `commentableLines`; `undefined` lines: unknown hunks). Findings outside
   *  them are not posted inline, so they render in full here. */
  commentable?: Map<string, Set<number> | undefined>
  /** The exact findings that are on the PR as inline comments, when the
   *  poster knows them (after a partial post): replaces the budget estimate. */
  onPr?: Set<string>
  /** Text for a terminal or an agent, not GitHub: finding text is printed as
   *  written, without the escapes that make it inert in a GitHub comment. */
  terminal?: boolean
  /** A sentence about the earlier blocking review this run leaves standing
   *  (see post-github.ts), shown under the headline. */
  priorBlockNote?: string
  /** Lead findings posted as a reply in an earlier comment's thread (see `aiThreadTargets`) mapped
   *  to the thread's lines (see `pointerLine`); they stay pointers whatever their own line.
   *  Only leads: a finding folded into a lead keeps its own location, which may be on another file. */
  threadRange?: Map<string, ThreadRange>
  /** A sentence about an older summary this run leaves standing (see post-github.ts), shown under the headline. */
  olderSummaryNote?: string
}

/** The lines a review thread shows on the diff, as GitHub reports its comments: `start` is
 *  `start_line` (a multi-line comment) or else `line`. */
export interface ThreadRange {
  start: number
  line: number
}

/**
 * True when a run has nothing to post under `silentWhenClean`: an approval
 * with no findings, no override, no lint-only banner and no coverage note.
 * A deliberately skipped AI lane (tier, `ai: false`, no model configured) and
 * findings withheld by `rules:` that do not count toward the verdict are policy
 * choices, not coverage gaps, so they do not force a post: their per-rule
 * count stays in the signed envelope. A withheld finding that counts toward
 * the verdict is never silent.
 */
export function isSilentClean(env: VerdictEnvelope): boolean {
  if (env.verdict !== "APPROVE" || env.findings.length || env.summary.degraded || env.override) return false
  // A withheld finding that counts toward the verdict is always shown.
  if ((env.withheld ?? []).some((w) => w.verdict > 0)) return false
  if (!postingPolicy(env).silentWhenClean) return false
  // A lane the `--all-projects` time budget turned off is a coverage gap, not a policy choice.
  const quiet: VerdictEnvelope = {
    ...env,
    ai: env.ai?.state === "skipped" && !BUDGET_SKIP.test(env.ai.reason ?? "") ? undefined : env.ai,
    withheld: [],
  }
  return coverageNotes(quiet).length === 0 && ledgerBlock(quiet).length === 0
}

/** The `--all-projects` time budget turned an AI lane off (multi-project.ts `BUDGET_AI_REASON`, budget note). */
const BUDGET_SKIP = /`--all-projects` time budget left no time/

/** Full PR/MR summary comment body (markdown), prefixed with the dedup marker.
 *  Returns `""` for a clean run under `silentWhenClean` (see isSilentClean). */
export function renderSummary(env: VerdictEnvelope, opts: RenderOptions = {}): string {
  const previous = terminal
  terminal = !!opts.terminal
  try {
    // Printed to a CI job log: no line may read as a workflow command.
    return terminal ? workflowInert(renderSummaryWith(env, opts)) : renderSummaryWith(env, opts)
  } finally {
    terminal = previous
  }
}

/** True while a summary renders for a terminal or an agent: finding text is printed as written. */
let terminal = false

/** Our own free text (reasons, engine and rule text) made inert for a GitHub comment (`safeText`). */
function inert(text: string): string {
  return terminal ? postable(text) : safeText(text)
}

/** A finding's title or body made inert: model-written text (an AI finding) is plain text
 *  (`plainText`), anything else goes through `safeText`. `line` joins the text into one line. */
function findingText(f: Pick<Finding, "evidence" | "origin">, text: string, line = false): string {
  const t = line ? oneLine(text) : text
  if (terminal) return postable(t)
  return findingOrigin(f) === "ai" ? plainText(t, line) : safeText(t)
}

function renderSummaryWith(env: VerdictEnvelope, opts: RenderOptions): string {
  const maxChars = opts.maxChars ?? SUMMARY_BUDGET_CHARS
  if (opts.allowSilent !== false && isSilentClean(env)) return ""
  const lines: string[] = [summaryMarker(summaryProject(env)), "", `## ${verdictHeadline(env)}`, ""]
  if (opts.priorBlockNote) lines.push(`> ℹ️ ${opts.priorBlockNote}`, "")
  if (opts.olderSummaryNote) lines.push(`> ℹ️ ${opts.olderSummaryNote}`, "")
  const projects = env.scope?.projects ?? []
  lines.push(...projectLines(projects))
  // In a multi-project review the banner names the lint-only projects when not every project is.
  const lintOnly = projects.filter((p) => p.lintOnly && !p.removed)
  if (env.summary.degraded && lintOnly.length && lintOnly.length < projects.filter((p) => !p.status && !p.removed).length) {
    lines.push(
      `> ⚙️ **Lint-only** for ${listProjects(lintOnly)} — no changed model there resolved against a dbt manifest, so`,
      "> lineage, equivalence and data-impact checks were skipped for it. The other projects were reviewed with their manifest.",
      "",
    )
  } else if (env.summary.degraded) {
    lines.push(
      "> ⚙️ **Lint-only run** — no changed model resolved against a dbt manifest, so lineage, equivalence and",
      "> data-impact checks were skipped. Wire `manifest_path` (and optionally warehouse creds) for the full verdict.",
      "",
    )
  }
  lines.push(...coverageNotes(env, budget(maxChars, NOTES_SHARE)))

  // G1 (Round 18) — surface classifier reasons when --explain-tier populated
  // them, so a customer can see why the review ran at this tier. Also surfaces
  // when --force-tier bypassed the classifier (tierReasons is auto-populated).
  // Truncate the rendered summary on very large diffs: classifyPR appends one
  // reason per file forcing FULL tier (e.g. every touched schema.yml or every
  // PII column), which bloats the comment on wide PRs. The full list stays in
  // the signed envelope's tierReasons[]; the summary shows the first 8.
  if (env.tierReasons && env.tierReasons.length) {
    const RENDER_CAP = 8
    const spans = env.tierReasons.slice(0, RENDER_CAP).map(codeSpan)
    // Whole reasons only, within the tier line's share of the budget.
    const prefix = `> 🧭 **Tier: ${env.tier}** — `
    const shown = takeWhole(spans, budget(maxChars, TIER_SHARE) - prefix.length - 60, ", ")
    const rest = env.tierReasons.length - shown.length
    const overflow = rest ? `${shown.length ? " " : ""}(+${rest} more in verdict envelope)` : ""
    lines.push(`${prefix}${shown.join(", ")}${overflow}`, "")
  }

  const tail: string[] = []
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
      (env.scope?.baseRef ? ` · base ${codeSpan(env.scope.baseRef)}` : "") +
      (env.ai?.state === "ok" && env.ai.model ? ` · AI ${codeSpan(env.ai.model)}` : "") +
      tokenFooter(env) +
      "</sub>",
  )

  if (!env.findings.length) {
    // With a broken run, no findings means not checked, not clean; with files
    // left unverified it is clean only as far as the checks reached; a
    // lint-only run checked less, so its empty result is not an all-clear.
    const unverified = unverifiedFiles(env)
    const hiddenBehind = (env.withheld ?? []).some((w) => w.verdict > 0 || (w.reason !== undefined && w.reason !== "rule_off"))
    lines.push(
      reviewIncomplete(env)
        ? hiddenBehind
          ? "No findings are listed: the findings this run produced are hidden (see above), and the review did not complete (see above)."
          : "No issues were reported, but the review did not complete (see above)."
        : hiddenBehind
          ? "No findings are listed: the findings behind this verdict are hidden (see above)."
          : unverified
          ? `No issues found; ${unverified} file(s) not fully verified (see above).`
          : env.summary.degraded
            ? "No lint findings in the changed dbt models."
            : "No issues found in the changed dbt models. 🎉",
      "",
    )
    lines.push(...ledgerBlock(env, Math.max(120, maxChars - [...lines, ...tail].join("\n").length)))
    return [...lines, ...tail].join("\n")
  }

  // Findings posted inline get a one-line pointer here; the comment on the
  // diff carries the detail. Findings over the inline budget, below the floor
  // or outside the diff render in full. Pre-existing findings sit in a
  // collapsed list.
  // A finding folded into a lead comment (`groupedInto`) that this run posts is listed with
  // the lead's pointers; one whose text differs from its lead's renders in full below.
  const inline =
    opts.inline === false
      ? []
      : (opts.onPr
          ? onPrPointers(env, opts.onPr, opts.commentable, opts.threadRange)
          : inlinePointers(env, opts.alreadyPosted ?? new Set(), opts.commentable, opts.outdated)
        ).filter((f) => !foldedWithOwnText(f, env.findings))
  const inlineIds = new Set(inline.map((f) => f.id))
  const preExisting = env.findings.filter((f) => f.preExisting && !inlineIds.has(f.id))
  const rest = env.findings.filter((f) => !f.preExisting && !inlineIds.has(f.id))
  if (inline.length) {
    lines.push(
      `### Inline (${inline.length})`,
      "",
      ...inline.map(
        (f) => `- ${codeSpan(`${ledgerPath(f.file)}:${pointerLine(f, opts.threadRange?.get(f.id))}`)} — ${titleLine(f, f.title, BULLET_TITLE_MAX)}`,
      ),
      "",
    )
  }

  // Findings fill the budget left after the fixed parts, most severe first.
  // Listing stops at the first bullet that does not fit, so a later, shorter
  // finding is never shown while a more severe one is hidden. What does not fit
  // is counted per severity, never silently dropped: the envelope keeps every
  // finding. The reserve keeps room for the "… N more finding(s)" line.
  const overflowReserve = 260
  // The "Not reviewed" block comes after the findings with the room they leave; its heading
  // and count are always kept.
  const ledgerReserve = notReviewedLedger(env).length ? 120 : 0
  let used = [...lines, ...tail].join("\n").length + overflowReserve + ledgerReserve
  const hidden: Record<Severity, number> = { critical: 0, warning: 0, suggestion: 0 }
  let full = false
  // Uncapped (local) output lists every finding with its own location.
  const group = maxChars !== Infinity
  let anyShown = false
  // One block: the bullets that fit, under a heading in its longest form (`k of N`).
  const fit = (items: Finding[], heading: (count: string) => string, close: string[]) => {
    const shown: string[] = []
    let shownCount = 0
    let headCost = heading(`${items.length} of ${items.length}`).length + close.join("\n").length + 3
    for (const b of bulletsFor(items, group)) {
      const cost = b.text.length + 1 + headCost
      // The first bullet of the most severe block is always shown: the finding that decides
      // the verdict is never pushed out by notes.
      const first = !anyShown
      anyShown = true
      if (!first && (full || used + cost > maxChars)) {
        full = true
        for (const f of b.members) hidden[f.severity]++
        continue
      }
      shown.push(b.text)
      shownCount += b.count
      used += cost
      headCost = 0
    }
    if (!shown.length) return
    const count = shownCount < items.length ? `${shownCount} of ${items.length}` : `${items.length}`
    lines.push(heading(count), "", ...shown, ...close, "")
  }
  const grouped = groupBySeverity(rest)
  for (const sev of ["critical", "warning", "suggestion"] as const) {
    if (grouped[sev].length) fit(grouped[sev], (n) => `### ${SEVERITY_EMOJI[sev]} ${capitalize(sev)} (${n})`, [])
  }
  if (preExisting.length)
    fit(preExisting, (n) => `<details><summary>Pre-existing (${n})</summary>`, ["", "</details>"])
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
  lines.push(...ledgerBlock(env, Math.max(ledgerReserve, maxChars - used + ledgerReserve)))
  // Uncapped (terminal, agent) output is not a GitHub comment: GitHub's limit does not apply.
  const body = [...lines, ...tail].join("\n")
  return maxChars === Infinity ? body : hardCap(body)
}

/** Largest summary posted, below GitHub's 65,536-character comment limit. */
export const SUMMARY_HARD_MAX = 60_000

/** The summary within `SUMMARY_HARD_MAX`: whole lines from the top (the headline, banners and the
 *  most severe findings come first), open `<details>` closed, and a line counting what was cut. */
function hardCap(body: string): string {
  if (body.length <= SUMMARY_HARD_MAX) return body
  const kept: string[] = []
  let used = 0
  for (const line of body.split("\n")) {
    if (used + line.length + 1 > SUMMARY_HARD_MAX - 400) break
    kept.push(line)
    used += line.length + 1
  }
  const text = kept.join("\n")
  const open = (text.match(/<details>/g) ?? []).length - (text.match(/<\/details>/g) ?? []).length
  return [
    text,
    ...Array.from({ length: Math.max(0, open) }, () => "</details>"),
    "",
    `> ℹ️ The rest of this summary (${body.length - used} characters) was cut to fit GitHub's comment limit; the verdict envelope (\`altimate review --json\`) has every finding.`,
  ].join("\n")
}

/** Most project names listed on one line; the rest are counted. */
const PROJECTS_LISTED_MAX = 20

type ProjectEntry = NonNullable<NonNullable<VerdictEnvelope["scope"]>["projects"]>[number]

/** Longest project root shown in the comment; longer ones are cut (the envelope keeps them whole). */
const PROJECT_LABEL_MAX = 100

/** A dbt project root for the comment: one code span (newline-safe), "." for the repository root. */
export function projectLabel(root: string): string {
  const name = root || "."
  return codeSpan(name.length > PROJECT_LABEL_MAX ? `${clipUnits(name, PROJECT_LABEL_MAX - 1)}…` : name)
}

/** Project roots as code spans, the rest counted. */
function listProjects(projects: ProjectEntry[]): string {
  const shown = projects.slice(0, PROJECTS_LISTED_MAX).map((p) => projectLabel(p.root) + (p.added ? " (new in this PR)" : ""))
  const rest = projects.length - shown.length
  return shown.join(", ") + (rest ? ` and ${rest} more` : "")
}

/** The `--all-projects` header: the projects reviewed, and those not reviewed or whose review failed (fixed text). */
function projectLines(projects: ProjectEntry[]): string[] {
  const reviewed = projects.filter((p) => !p.status && !p.removed)
  const removed = projects.filter((p) => p.removed)
  const budget = projects.filter((p) => p.status === "budget")
  const failed = projects.filter((p) => p.status === "failed")
  const notCheckedOut = projects.filter((p) => p.status === "not_checked_out")
  if (projects.length < 2 && !budget.length && !failed.length && !notCheckedOut.length && !projects.some((p) => p.added)) return []
  const out: string[] = []
  if (reviewed.length)
    out.push(`Reviewed ${reviewed.length} dbt project${reviewed.length === 1 ? "" : "s"}: ${listProjects(reviewed)}`, "")
  if (removed.length) out.push(`Removed by this PR (not reviewed): ${listProjects(removed)}`, "")
  if (budget.length)
    out.push(
      `> ℹ️ Not reviewed: the \`--all-projects\` time budget ran out before ${listProjects(budget)} started; this verdict is not a clean approval.`,
      "",
    )
  if (failed.length)
    out.push(
      `> ℹ️ The review of ${listProjects(failed)} hit an internal error; this verdict is not a clean approval. See the job log for details.`,
      "",
    )
  if (notCheckedOut.length)
    out.push(
      `> ℹ️ Not reviewed: ${listProjects(notCheckedOut)} exists at the head commit but not in the checked-out tree; this verdict is not a clean approval.`,
      "",
    )
  return out
}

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

/** A complete HTML entity at the start of a string (`&#8203;`, `&#x1F;`, `&lt;`). */
const ENTITY_AT = /^&(?:#\d{1,7}|#[xX][0-9A-Fa-f]{1,6}|[A-Za-z][A-Za-z0-9]{1,30});/

/** The first `n` UTF-16 units of `text`, never ending inside a surrogate pair (a lone half
 *  renders as U+FFFD) or inside an HTML entity (`&#8203` without its `;` shows as text). Only a
 *  cut that falls inside a complete entity of `text` is moved back: raw text such as `R&D` keeps
 *  its `&D`. Every clip of posted text goes through here. */
export function clipUnits(text: string, n: number): string {
  if (text.length <= n) return text
  let cut = text.slice(0, Math.max(0, n))
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1)
  const amp = cut.lastIndexOf("&")
  if (amp >= 0 && cut.length - amp <= 40) {
    const entity = ENTITY_AT.exec(text.slice(amp))?.[0]
    if (entity && amp + entity.length > cut.length) cut = cut.slice(0, amp)
  }
  return cut
}

/** The last `n` UTF-16 units of `text`, never starting inside a surrogate pair. */
function tailUnits(text: string, n: number): string {
  if (text.length <= n) return text
  const tail = text.slice(-n)
  return /^[\uDC00-\uDFFF]/.test(tail) ? tail.slice(1) : tail
}

/** Free text cut at a word boundary to fit `max` (with `…`). */
function clip(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = clipUnits(text, Math.max(0, max - 1))
  return `${cut.replace(/\s+\S*$/, "") || cut}…`
}

/** A finding's title without its leading `model: ` or `file: ` or a merged
 *  `(+N more)` suffix, with its model name and backticked names blanked: the
 *  title half of the grouping key. */
function groupKeyTitle(f: Finding): string {
  const prefixes = [f.model, f.file, f.file.split("/").pop()].filter((p): p is string => !!p)
  const lead = prefixes.find((p) => f.title.startsWith(`${p}: `))
  let title = (lead ? f.title.slice(lead.length + 2) : f.title).replace(/ \(\+\d+ more\)$/, "")
  // `Model orders modified — …`: the model named mid-title, as a whole word.
  if (f.model)
    title = title.replace(new RegExp(`(?<![\\w.])${f.model.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w])`, "g"), "…")
  return blankNames(title)
}

/** The backticked values in a finding's title and body other than its own model
 *  and file: what tells one member of a group from another. */
function distinguishingValues(f: Finding): string[] {
  const own = new Set([f.model, f.file].filter(Boolean))
  // `codeSpan` pads a value that starts or ends with a backtick by one space.
  const values = [...`${f.title} ${f.body}`.matchAll(CODE_SPAN)]
    .map((m) => (m[1].length > 1 && /^ [\s\S]* $/.test(m[2]) ? m[2].slice(1, -1) : m[2]))
    .filter((v) => !own.has(v))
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

/** URLs with their `user:password@` / `token@` userinfo removed, so a credential
 *  written into a package or remote URL is never printed. */
export function stripUrlUserinfo(text: string): string {
  // Up to the first `@`, `/` included: a raw token can hold one (`https://<a>/<b>@host`), and
  // dropping a path before an `@` is the safe mistake.
  return text.replace(/\b([a-z][a-z0-9+.-]{0,30}:\/\/)[^\s@'"]+@/gi, "$1")
}

/** `text` as one inline code span, so a reason quoting `@user`, backticks or
 *  `<!--` can neither ping anyone nor break the comment. The fence is longer
 *  than any backtick run inside `text`, so a path like `packages/…/foo`bar`.sql`
 *  cannot terminate the span; a leading or trailing backtick
 *  is padded with a space so it isn't glued to the fence. */
export function codeSpan(raw: string): string {
  // A code span cannot hold a blank line: one would end the paragraph and let
  // the rest of a path render as markdown. A control character shows as U+FFFD
  // rather than vanishing, and a value with nothing visible left is a fixed
  // placeholder: an empty span ("``") would pair with the next span's opener and
  // turn that span inside out.
  const text = postable(raw.replace(CONTROL_CHARS, "\uFFFD")).replace(/\n/g, " ")
  if (!text.trim()) return EMPTY_SPAN
  const runs = text.match(/`+/g)
  const fence = "`".repeat((runs ? Math.max(...runs.map((run) => run.length)) : 0) + 1)
  const pad = /^`|`$/.test(text) ? " " : ""
  return `${fence}${pad}${text}${pad}${fence}`
}

/** `clip`, never ending inside a code span (`withoutOpenSpan`). Used for titles,
 *  reasons and a grouped bullet's shortened body. */
function clipTitle(text: string, max: number): string {
  const clipped = clip(text, max)
  if (clipped === text) return clipped
  const body = withoutOpenSpan(clipped.slice(0, -1), text)
  return body === clipped.slice(0, -1) ? clipped : `${body.trimEnd()}…`
}

/** The fence of a fenced block `text` leaves open, if any. CommonMark's rules: a backtick
 *  fence's info string holds no backtick (otherwise the line is a code span); a closing fence
 *  is the fence alone, at least as long as the opener. */
function openFence(text: string): string | undefined {
  let open: string | undefined
  for (const line of text.split("\n")) {
    if (open) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1]
      if (close && close[0] === open[0] && close.length >= open.length) open = undefined
      continue
    }
    open = (/^ {0,3}(`{3,})[^`]*$/.exec(line) ?? /^ {0,3}(~{3,}).*$/.exec(line))?.[1]
  }
  return open
}

/** `cut`, a prefix of `full`, with a code span the cut left open removed from its opening
 *  run: otherwise that run would pair with a backtick written after the cut and turn the
 *  text between inside out. A span opens on a run of backticks and closes on the next run
 *  of the same length on its line (a double-backtick span may hold a single backtick); a
 *  run the cut splits is dropped whole. A line inside an open fenced block is left alone
 *  (the caller closes the fence). Every clip of text that may hold code spans goes
 *  through here. */
function withoutOpenSpan(cut: string, full: string): string {
  let body = cut
  if (body.endsWith("`") && full[body.length] === "`") body = body.replace(/`+$/, "")
  const lineStart = body.lastIndexOf("\n") + 1
  if (openFence(body.slice(0, lineStart))) return body
  let open: { len: number; at: number } | undefined
  for (const m of body.slice(lineStart).matchAll(/`+/g)) {
    if (!open) open = { len: m[0].length, at: m.index }
    else if (m[0].length === open.len) open = undefined
  }
  return open ? body.slice(0, lineStart + open.at) : body
}

/** A finding title as one line within `max`: model text is clipped before it is escaped, so a cut
 *  never splits an escape; other text is escaped, then clipped outside code spans and entities. */
function titleLine(f: Finding, text: string, max: number): string {
  return findingOrigin(f) === "ai" ? findingText(f, clip(oneLine(text), max), true) : clipTitle(findingText(f, text, true), max)
}

/** Render findings of one severity as bullets. With `group`, findings that say
 *  the same thing (same category, title and body once names are blanked) on
 *  GROUP_MIN_MODELS or more distinct models collapse into one bullet. */
function bulletsFor(items: Finding[], group: boolean): Array<{ text: string; count: number; members: Finding[] }> {
  // Budgeted (grouped) output clips bodies; local output keeps them whole.
  // Titles and bodies can quote PR text or model output: `findingText` first. Model text is
  // clipped before it is escaped, so a cut never splits an escape.
  const bodyOf = (f: Finding, text: string) =>
    findingOrigin(f) === "ai"
      ? findingText(f, group ? clampBody(text, BULLET_BODY_MAX) : text, true)
      : group
        ? clampBody(findingText(f, text), BULLET_BODY_MAX)
        : findingText(f, text)
  const titleOf = (f: Finding, text: string) => (group ? titleLine(f, text, BULLET_TITLE_MAX) : findingText(f, text, true))
  const groups = new Map<string, Finding[]>()
  for (const f of items) {
    // The body is part of the key: one rule with different messages (e.g. a
    // dialect check naming different functions) is different findings.
    const key = group ? JSON.stringify([f.category, groupKeyTitle(f), blankNames(oneLine(f.body))]) : f.id
    const g = groups.get(key)
    if (g) g.push(f)
    else groups.set(key, [f])
  }
  const out: Array<{ text: string; count: number; members: Finding[] }> = []
  for (const g of groups.values()) {
    // Group by distinct models: several findings of one rule on the SAME model
    // (e.g. two different columns) are distinct issues and stay separate bullets.
    const names = [...new Set(g.map((f) => f.model ?? f.file))]
    if (group && names.length >= GROUP_MIN_MODELS) {
      // A name longer than the whole list's budget is only counted, so it does
      // not stop the shorter names after it from being listed.
      const listed = takeWhole(
        names
          .map((n) => codeSpan(n))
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
      const same = g.every((f) => f.body === g[0].body)
      const bodyText = same ? oneLine(g[0].body) : blankNames(oneLine(g[0].body))
      // A group with a model-written member is rendered as model text.
      const lead = g.find((f) => findingOrigin(f) === "ai") ?? g[0]
      const body =
        hasDetail && findingOrigin(lead) !== "ai"
          ? clipTitle(findingText(lead, bodyText), BULLET_BODY_MAX / 2)
          : hasDetail
            ? findingText(lead, clip(bodyText, BULLET_BODY_MAX / 2), true)
            : bodyOf(lead, bodyText)
      // Whole entries that fit, so a cut never lands inside a code span or drops
      // the count of the rest.
      const entries = values
        .slice(0, 8)
        .map(({ f, v }) => `${codeSpan(f.model ?? f.file)}: ${v.map((x) => codeSpan(x)).join(", ") || "—"}`)
      const kept = takeWhole(entries, BULLET_BODY_MAX - body.length, " · ")
      const rest = values.length - kept.length
      const detail = hasDetail ? `  ${kept.join(" · ")}${rest ? `${kept.length ? " " : ""}(+${rest} more)` : ""}  \n` : ""
      const unverified = g.some((f) => f.degraded) ? " · _unverified_" : ""
      out.push({
        text:
          `- **${titleOf(lead, groupKeyTitle(g[0]))}** — ${g.length} findings across ${names.length} model(s): ${shown}${more}  \n` +
          `  ${body}  \n${detail}  <sub>${g[0].category}${unverified}</sub>`,
        count: g.length,
        members: g,
      })
      continue
    }
    for (const f of g) {
      const loc = f.file + (f.startLine ? `:${f.startLine}` : "")
      out.push({
        text:
          `- **${titleOf(f, f.title)}**  \n` +
          `  ${bodyOf(f, oneLine(f.body))}  \n  <sub>${codeSpan(loc)}${f.degraded ? " · _unverified_" : ""} · ${f.category}</sub>`,
        count: 1,
        members: [f],
      })
    }
  }
  return out
}

/**
 * What the review could not fully check, each on its own line: undecidable
 * findings, models without compiled SQL, files outside the dbt project, and
 * the advisory AI lane when it did not run. Kept separate from the lint-only
 * banner so one undecidable finding never mislabels a manifest-backed run.
 */
export function coverageNotes(env: VerdictEnvelope, maxChars = Infinity): string[] {
  const notes: string[] = []
  // Diagnostic reasons are clipped only in a budgeted comment; local output is whole.
  const clipReason = (text: string) => (maxChars === Infinity ? text : clipTitle(text, 200))
  // Engine and unverified reasons quote engine error text: shown as code spans. The backticks
  // of a reason that marks its own spans (fixed text naming a flag or a setting) are dropped,
  // so they do not show literally inside the span.
  const reasonOf = (text: string) => codeSpan(clipReason(text).replace(/`/g, ""))
  const undecided = env.findings.filter((f) => f.degraded).length
  if (undecided) notes.push(`${undecided} finding(s) could not be decided by the engine and are marked _unverified_.`)
  // The banner is outside the budget: a failed check must always be visible.
  // Its details lead the other notes but may be cut. Entries are told apart by
  // category: an engine call that failed, or the review's own code that threw.
  const failedChecks = env.engineErrors ?? []
  const internal = failedChecks.filter((e) => e.category === "internal_error")
  const engine = failedChecks.filter((e) => e.category !== "internal_error")
  const banner = failedChecks.length
    ? `> ℹ️ ${[
        engine.length && `${engine.length} engine check(s) failed`,
        internal.length && `${internal.length} review check(s) hit an internal error`,
      ]
        .filter(Boolean)
        .join(" and ")}; this verdict is not a clean approval.`
    : undefined
  // Check names and counts only: the error text is in the job log.
  const listOf = (entries: typeof failedChecks) => entries.map((e) => `${codeSpan(e.method)} ×${e.count}`).join(", ")
  if (engine.length) notes.push(`Engine checks that failed and did not run: ${listOf(engine)}. See the job log for details.`)
  if (internal.length)
    notes.push(`Review checks that hit an internal error and did not run: ${listOf(internal)}. See the job log for details.`)
  // One line per set of reasons: a file appears once whatever number of checks
  // gave up on it, and files with the same reasons share the line.
  // A file whose only gap is its compiled base is not called "not fully
  // verified", matching the headline count (`unverifiedFiles`).
  // Files that keep the run from approving (a failed review, no compiled head
  // SQL) lead the list and are named in a banner outside the budget, so the
  // reason for a non-approval is never the note that gets cut.
  type PathEntry = { reasons: string[]; notCompiled: boolean; baseOnly: boolean; holdsBack: boolean }
  const reasonsByPath = new Map<string, PathEntry>()
  for (const u of env.scope?.unverified ?? []) {
    const entry = reasonsByPath.get(u.path) ?? { reasons: [], notCompiled: false, baseOnly: true, holdsBack: false }
    if (!entry.reasons.includes(u.reason)) entry.reasons.push(u.reason)
    entry.notCompiled ||= u.kind === "not_compiled"
    entry.baseOnly &&= isBaseCompileGap(u)
    entry.holdsBack ||= holdsBackApproval(u)
    reasonsByPath.set(u.path, entry)
  }
  const heldBackBy = [...reasonsByPath].filter(([, e]) => e.holdsBack).map(([path]) => path)
  const incompleteBanner = heldBackBy.length
    ? `> ℹ️ ${heldBackBy.length} file(s) failed review or have no compiled head SQL; this verdict is not a clean approval: ` +
      `${heldBackBy.slice(0, 3).map(codeSpan).join(", ")}${heldBackBy.length > 3 ? ` and ${heldBackBy.length - 3} more` : ""}.`
    : undefined
  type Group = { reasons: string[]; paths: string[]; notCompiled: boolean; baseOnly: boolean; holdsBack: boolean }
  const byReason = new Map<string, Group>()
  for (const [path, { reasons, notCompiled, baseOnly, holdsBack }] of reasonsByPath) {
    const key = `${baseOnly}\n${holdsBack}\n${reasons.join("\n")}`
    const group = byReason.get(key) ?? { reasons, paths: [], notCompiled, baseOnly, holdsBack }
    group.paths.push(path)
    byReason.set(key, group)
  }
  const groups = [...byReason.values()].sort((a, b) => Number(b.holdsBack) - Number(a.holdsBack))
  for (const { reasons, paths, baseOnly } of groups) {
    const what = baseOnly ? "compared without compiled base SQL" : "not fully verified"
    const label = `${paths.length} file(s) ${what} — ${reasons.map(reasonOf).join("; ")}`
    // Whole paths only: at most 5, within an even share of the notes budget,
    // and always the first, so a line never names no file at all.
    const listed = paths.slice(0, 5).map(codeSpan)
    const fits = takeWhole(listed, maxChars / (byReason.size + 1) - label.length - 30, ", ")
    const shown = fits.length ? fits : listed.slice(0, 1)
    const more = paths.length > shown.length ? ` and ${paths.length - shown.length} more` : ""
    notes.push(`${label}: ${shown.join(", ")}${more}.`)
  }
  if ([...byReason.values()].some((g) => g.notCompiled))
    notes.push("Run `dbt compile` (and compile the base into `target-base/`) for equivalence and lineage checks.")
  if ((env.scope?.unverified ?? []).some((u) => u.kind === "abstained"))
    // The PII sentence only when such a warning exists: the notes share a
    // budget, and a longer note crowds out the ones after it.
    notes.push(
      "A check that could not reach a decision on a model is listed here; it does not hold back approval by itself." +
        (env.findings.some((f) => f.category === "pii_exposure" && f.confidence === "unknown")
          ? " A PII column whose newness it leaves undecided is shown as a warning."
          : ""),
    )
  if (env.scope?.disabledModels?.length) {
    const paths = env.scope.disabledModels
    notes.push(
      `${paths.length} model(s) disabled in this manifest: dbt does not build them, so no compiled SQL is expected; ` +
        // Lane-neutral: which checks ran depends on the configured lanes and on whether the raw SQL is plain SQL.
        "checks that read the raw SQL may still have run; checks that need compiled SQL may have been skipped: " +
        `${paths.slice(0, 5).map(codeSpan).join(", ")}${paths.length > 5 ? ` and ${paths.length - 5} more` : ""}.`,
    )
  }
  // The ledger lists out-of-scope and moved files by path; the count lines are
  // for envelopes that carry only the counts.
  const ledger = notReviewedLedger(env)
  const listed = new Set(ledger.map((e) => e.path))
  const scopePaths = env.scope?.notReviewed ?? []
  const inLedger = (reason: RegExp) => scopePaths.some((e) => reason.test(e.reason) && listed.has(e.path))
  // `outOfScopeFiles` counts files outside the project no deterministic check covered; those the
  // AI lane reviewed (`pythonFiles`) are said so, not called "not reviewed".
  const aiOutside = env.scope?.aiReviewedOutside?.length ?? 0
  const outsideNotReviewed = Math.max(0, (env.scope?.outOfScopeFiles ?? 0) - aiOutside)
  if (outsideNotReviewed && !inLedger(/^outside the dbt project/))
    notes.push(`${outsideNotReviewed} changed file(s) outside the dbt project were not reviewed.`)
  if (aiOutside)
    notes.push(`${aiOutside} changed file(s) outside the dbt project were reviewed by the advisory AI only (no deterministic check covers them).`)
  if (env.scope?.movedUnchangedFiles && !inLedger(/^moved without edits/))
    notes.push(`${env.scope.movedUnchangedFiles} file(s) moved without edits (no content changes to review). ${MOVED_HINT}`)
  if (env.policy?.changedInPr?.length) {
    notes.push(
      `This PR changes the review policy (\`.altimate/review.yml\`: ${env.policy.changedInPr.join(", ")}). ` +
        "The base branch's policy was applied; the change takes effect after merge.",
    )
  }
  // The files the advisory AI did not review (failed calls, or calls the lane deadline stopped), named.
  const aiLost = (lost: string[]) =>
    lost.length
      ? ` The advisory AI did not review ${lost.length} file(s): ${lost.slice(0, 5).map(codeSpan).join(", ")}${lost.length > 5 ? ` +${lost.length - 5} more` : ""}.`
      : ""
  if (env.ai && env.ai.state !== "ok") {
    const what = { skipped: "skipped", timeout: "timed out", error: "failed" }[env.ai.state]
    // The reason is fixed text (`failure.ts`), never the model's or provider's message.
    const lost = env.ai.state === "skipped" ? [] : (env.ai.unreviewed ?? (env.ai.input ?? []).filter((r) => r.failed).map((r) => r.path))
    notes.push(`Advisory AI review ${what}${env.ai.reason ? `: ${clipReason(env.ai.reason).replace(/\.$/, "")}` : ""}.${aiLost(lost)}`)
  } else if (env.ai?.reason) {
    // Some calls answered and some failed: the files in the failed calls were not reviewed by the AI.
    // A lane the `--all-projects` time budget turned off, with nothing failed, was skipped.
    const skippedOnly = BUDGET_SKIP.test(env.ai.reason) && !env.ai.unreviewed?.length && !env.ai.failedCalls
    notes.push(
      `Advisory AI review partly ${skippedOnly ? "skipped" : "failed"}: ${clipReason(env.ai.reason).replace(/\.$/, "")}.${aiLost(env.ai.unreviewed ?? [])}`,
    )
  }
  // Files over the AI coverage quotas: a note on the AI lane. Only files the
  // deterministic checks reached are said to be checked; the others are in
  // the "Not reviewed" ledger with their own reason.
  const aiUnsent = env.ai?.unsent ?? []
  if (aiUnsent.length) {
    const unchecked = new Set(scopePaths.map((e) => e.path))
    const checked = aiUnsent.filter((p) => !unchecked.has(p))
    const list = (paths: string[]) =>
      `${paths.slice(0, 5).map(codeSpan).join(", ")}${paths.length > 5 ? ` and ${paths.length - 5} more` : ""}`
    const tail =
      checked.length === aiUnsent.length
        ? `; the deterministic checks still ran on them: ${list(aiUnsent)}`
        : checked.length
          ? `: ${list(aiUnsent)}; the deterministic checks ran on ${checked.length} of them: ${list(checked)}`
          : `: ${list(aiUnsent)}`
    notes.push(`${aiUnsent.length} file(s) were not sent to the advisory AI review (file quota)${tail}.`)
  }
  const aiCut = env.ai?.state === "ok" ? (env.ai.truncated ?? []) : []
  if (aiCut.length)
    notes.push(
      `The advisory AI saw ${aiCut.length} file(s) cut to fit its input (later hunks or file text left out); rules on the not-posted list are still posted there: ` +
        `${aiCut.slice(0, 5).map(codeSpan).join(", ")}${aiCut.length > 5 ? ` and ${aiCut.length - 5} more` : ""}.`,
    )
  // Files withheld from the AI provider: a banner line outside the notes budget, so it is never
  // folded into the "more notes" count. Each path carries its fixed reason.
  const aiNotSent = env.ai?.notSent ?? []
  const notSentWhy = new Map((env.ai?.notSentReasons ?? []).map((r) => [r.path, NOT_SENT_REASON[r.reason]]))
  const notSentBanner = aiNotSent.length
    ? `> ℹ️ ${aiNotSent.length} file(s) were never sent to the advisory AI review; the deterministic checks still ran on the changed ones: ` +
      `${aiNotSent
        .slice(0, 5)
        .map((p) => codeSpan(ledgerPath(p)) + (notSentWhy.has(p) ? ` (${notSentWhy.get(p)})` : ""))
        .join(", ")}${aiNotSent.length > 5 ? ` and ${aiNotSent.length - 5} more` : ""}.`
    : undefined
  if (env.ai?.foreignDropped)
    notes.push(`The advisory AI named a file outside its call in ${env.ai.foreignDropped} finding(s); those were dropped.`)
  if (env.ai?.state === "ok" && env.ai.capped)
    notes.push("The advisory AI answered with more findings than one call keeps (8); the rest of that call's findings were dropped.")
  if (env.ai?.cardsFailed)
    notes.push(`${env.ai.cardsFailed} dbt context card(s) could not be built; those files were sent to the advisory AI review without one.`)
  const cardsOmitted = (env.ai?.input ?? []).filter((r) => r.cardOmitted).length
  if (cardsOmitted)
    notes.push(`${cardsOmitted} dbt context card(s) were left out of the advisory AI review for the per-call card budget.`)
  const verifierNote = aiVerifierNote(env)
  if (verifierNote) notes.push(verifierNote)
  const ruleNote = ruleVerifierNote(env)
  if (ruleNote) notes.push(ruleNote)
  if (env.ai?.notPosted?.error) notes.push(sentenceCase(env.ai.notPosted.error))
  // Hidden findings (`withheld`), per rule and reason. Every one that counts
  // toward the verdict is named (rule, `file:line`) in a banner outside the
  // budget, also next to a posted critical: after the author fixes that, the
  // next run must not be the first time they see the rest. The others are
  // counted per rule in a note; the envelope lists every one.
  const withheld = env.withheld ?? []
  const policyFrom = env.policy?.source === "base" ? "the base branch's review policy" : "the review policy"
  const decisive = withheld.filter((w) => w.verdict > 0)
  const withheldBanner = decisive.length ? decisiveBanner(decisive, policyFrom, env.withheldDecides !== false) : undefined
  notes.push(...quietWithheldNotes(withheld))
  // Whole notes within the budget; one that does not fit is skipped, not the
  // end of the list, so a long note cannot push out every later one. The
  // skipped ones are counted.
  const banners = [banner, incompleteBanner, withheldBanner, notSentBanner].filter((b): b is string => !!b)
  const budgetLeft = maxChars - 80 - banners.reduce((n, b) => n + b.length + 1, 0)
  const lines: string[] = []
  let used = 0
  for (const note of notes) {
    const line = `> ℹ️ ${note}`
    const next = used + (lines.length ? 1 : 0) + line.length
    if (next > budgetLeft) continue
    lines.push(line)
    used = next
  }
  if (lines.length < notes.length) lines.push(`> ℹ️ +${notes.length - lines.length} more note(s) in the verdict envelope.`)
  lines.unshift(...banners)
  return lines.length ? [...lines, ""] : []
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

/** Longest path shown in the ledger; a longer one keeps its start and its file name. */
const LEDGER_PATH_MAX = 100
/** Fixed text for why a file was never sent to the AI provider (`ai.notSentReasons`). */
const NOT_SENT_REASON = {
  symlink: "a symlink",
  credential_name: "a credential file name",
  key_material: "key material in the file",
  not_screened: "could not be screened (read or link check failed)",
} as const
const ledgerPath = (p: string) =>
  p.length > LEDGER_PATH_MAX ? `${clipUnits(p, 40)}…${tailUnits(p, LEDGER_PATH_MAX - 41)}` : p

/** Collapsed "Not reviewed: n file(s)" block, grouped by reason, within `maxChars`: the
 *  heading and the count always, then whole reason lines and paths while they fit (at most
 *  LEDGER_MAX_PATHS paths); the rest is counted. The summary renders it after the findings,
 *  with the room they leave. */
export function ledgerBlock(env: VerdictEnvelope, maxChars = Infinity): string[] {
  const ledger = notReviewedLedger(env)
  if (!ledger.length) return []
  const byReason = new Map<string, string[]>()
  for (const e of ledger) {
    const paths = byReason.get(e.reason)
    if (paths) paths.push(e.path)
    else byReason.set(e.reason, [e.path])
  }
  const lines = [`<details><summary>Not reviewed: ${ledger.length} file(s)</summary>`, ""]
  const closing = ["</details>", ""]
  // Room for the closing tag and the "… and N more" line.
  let used = lines.join("\n").length + 40
  let shown = 0
  const fits = (more: string[]) => {
    const cost = more.join("\n").length + 1
    if (used + cost > maxChars) return false
    used += cost
    return true
  }
  for (const [reason, paths] of byReason) {
    if (shown >= LEDGER_MAX_PATHS) break
    // Escape Markdown emphasis so a glob like `**/*.md` in a reason renders literally: in a
    // GitHub comment only, and never inside a code span (shown literally there already).
    const head = [`${terminal ? postable(oneLine(reason)) : escapeEmphasis(inert(oneLine(reason)))} (${paths.length}):`]
    const hint = /^moved without edits/.test(reason) ? ["", MOVED_HINT] : []
    if (!fits([...head, ...hint, ""])) break
    const take: string[] = []
    for (const p of paths.slice(0, LEDGER_MAX_PATHS - shown)) {
      const line = `- ${codeSpan(ledgerPath(p))}`
      if (!fits([line])) break
      take.push(line)
    }
    shown += take.length
    lines.push(...head, ...take, ...hint, "")
    if (take.length < paths.length && used >= maxChars - 40) break
  }
  if (ledger.length > shown) lines.push(`… and ${ledger.length - shown} more`, "")
  lines.push(...closing)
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

/** The replay's verifier skip when no verifier model resolves (ai-replay.ts), alone or behind a
 *  multi-project `<project>: ` prefix. */
const NO_VERIFIER_MODEL = aiFailureMessage("model")
const isNoModel = (reason: string | undefined) => reason === NO_VERIFIER_MODEL || !!reason?.endsWith(`: ${NO_VERIFIER_MODEL}`)

/** Whether an AI finding went through the verifier: every finding `runAiVerify` returns, kept or
 *  moved to the summary (also one left without a verdict), carries `evidence.result.verification`. */
const verifierChecked = (f: Finding) =>
  !!(f.evidence?.result as { verification?: unknown } | undefined)?.verification

/**
 * What the AI verifier did, from `ai.verifier`: its state and counts, fixed wording only (never
 * the stored reason). Silent when it had nothing to verify. A finding with no verdict is moved to
 * the summary (fail-open) or discarded (fail-closed), so `unreviewed` is a part of `discarded` +
 * `summary` and is said as "of these", not as a third group. A fail-closed timeout that discards
 * findings is visible here.
 *
 * Whether AI findings were checked is decided per finding, not from the record: with
 * `--all-projects` one project can have the verifier off while another's record is merged in.
 * With no verifier line and every AI finding unchecked, the note says the verifier is off; when
 * only some are unchecked, it counts them after the verifier line.
 */
export function aiVerifierNote(env: Pick<VerdictEnvelope, "ai"> & Partial<Pick<VerdictEnvelope, "findings">>): string | undefined {
  const ai = (env.findings ?? []).filter((f) => findingOrigin(f) === "ai")
  const unchecked = ai.filter((f) => !verifierChecked(f)).length
  const line = verifierLine(env.ai?.verifier)
  if (!unchecked) return line
  if (!line && unchecked === ai.length) return "Advisory AI findings were not checked by the verifier (it is off)."
  const some = `${unchecked} AI finding(s) ${unchecked === 1 ? "was" : "were"} not checked by the verifier (it is off for their project).`
  return line ? `${line} ${some}` : some
}

/** The verifier record's line; undefined without a record or when it had nothing to verify. */
function verifierLine(v: NonNullable<VerdictEnvelope["ai"]>["verifier"]): string | undefined {
  if (!v || (v.state === "skipped" && !v.unreviewed)) return undefined
  const what = {
    // `ok` with findings left without a verdict: some batches failed (a partial failure).
    ok: v.unreviewed ? "checked part of the AI findings" : "checked the AI findings",
    budget: "stopped early at its budget",
    timeout: "timed out",
    error: "failed",
    skipped: isNoModel(v.reason) ? "was skipped (no usable model)" : "was skipped",
  }[v.state]
  const discarded = v.discarded ?? 0
  const summary = v.summary ?? 0
  const unreviewed = v.unreviewed ?? 0
  const decided = discarded + summary
  // Counts where `unreviewed` is not a part of the two groups (a hand-built envelope) are said apart.
  const notReviewed = !unreviewed
    ? ""
    : unreviewed > decided
      ? `; ${unreviewed} not reviewed`
      : unreviewed === decided
        ? "; none of these were reviewed"
        : `; ${unreviewed} of these ${decided} ${unreviewed === 1 ? "was" : "were"} not reviewed`
  return `Advisory AI verifier ${what}: ${discarded} AI finding(s) discarded, ${summary} moved to the summary${notReviewed}.`
}

type WithheldEntry = NonNullable<VerdictEnvelope["withheld"]>[number]
const WITHHELD_REASONS = ["rule_off", "not_posted", "refuted"] as const
type Reason = (typeof WITHHELD_REASONS)[number]
/** What hides a reason's findings (fixed text). `rule_off` names the default tier table or the
 *  `rules:` policy, whichever turned the rule off. */
const HIDDEN_BY: Record<Reason, (n: number, policyFrom: string, byDefault: boolean) => string> = {
  rule_off: (n, policyFrom, byDefault) =>
    byDefault
      ? `${n} finding(s) hidden by the default rule tiers (the rule is \`off\` by default)`
      : `${n} finding(s) that ${policyFrom} hides (\`rules:\` sets the rule to \`off\`)`,
  not_posted: (n) => `${n} finding(s) on the not-posted rule list, not posted on files the advisory AI review covered`,
  refuted: (n) => `${n} finding(s) the rule verifier refuted with a tool result, not posted`,
}
/** Hidden verdict-eligible findings: "This verdict counts …" only when they change the verdict. */
const decisiveWhy = (hidden: string, decides: boolean) =>
  decides ? `This verdict counts ${hidden}` : `The verdict is the same without ${hidden}`
/** Hidden findings that do not count toward the verdict, by reason (fixed text). */
const QUIET_WHY: Record<Reason, string> = {
  rule_off: "not posted under the `rules:` policy (`off`)",
  not_posted: "not posted: on the not-posted rule list, on files the advisory AI review covered",
  refuted: "not posted: refuted by the rule verifier with a tool result",
}
/** `rule_off` for a rule that is `off` in the default tier table, not by a `rules:` entry. */
const QUIET_BY_DEFAULT = "not posted: the rule is `off` in the default rule tiers"
/** What a reader can do to see them in the comment (fixed text). */
const WITHHELD_HOW: Record<Reason, string> = {
  rule_off: "set the rule to `summary` under `rules:` in `.altimate/review.yml` to list them here",
  not_posted: "add the rule to `ai.rulesOn` to post it",
  refuted: "set `ai.verifyRules: false` to post them unverified",
}
/** Locations named in the withheld banner at most; the rest are counted (all are in the envelope). */
export const WITHHELD_LIST_MAX = 50
/** Rules the banner names per reason (the rest are counted), and the longest rule name shown. */
const WITHHELD_RULES_MAX = 20
const RULE_NAME_MAX = 120

const reasonOf = (w: WithheldEntry): Reason => w.reason ?? "rule_off"

/** The banner for hidden findings that count toward the verdict: each one by rule and `file:line`. */
function decisiveBanner(decisive: WithheldEntry[], policyFrom: string, decides: boolean): string {
  let named = 0
  const parts: string[] = []
  const how: string[] = []
  const groups: Array<{ reason: Reason; byDefault: boolean; entries: WithheldEntry[] }> = WITHHELD_REASONS.flatMap((reason) =>
    reason === "rule_off"
      ? [true, false].map((byDefault) => ({ reason: reason as Reason, byDefault, entries: decisive.filter((w) => reasonOf(w) === reason && !!w.byDefault === byDefault) }))
      : [{ reason: reason as Reason, byDefault: false, entries: decisive.filter((w) => reasonOf(w) === reason) }],
  )
  for (const { reason, byDefault, entries } of groups) {
    if (!entries.length) continue
    const items = entries.slice(0, WITHHELD_RULES_MAX).map((w) => {
      // Envelopes from older releases carry up to five `at` locations instead of the full list.
      const locs = w.findings
        ? w.findings.filter((f) => f.verdict).map((f) => f.file + (f.line ? `:${f.line}` : ""))
        : (w.at ?? [])
      const shown = locs.slice(0, Math.max(0, WITHHELD_LIST_MAX - named))
      named += shown.length
      const more = w.verdict - shown.length
      return `${codeSpan(clip(w.rule, RULE_NAME_MAX))} ×${w.verdict}${shown.length ? ` at ${shown.map((l) => codeSpan(ledgerPath(l))).join(", ")}` : ""}${more > 0 ? ` and ${more} more` : ""}`
    })
    if (entries.length > WITHHELD_RULES_MAX) items.push(`and ${entries.length - WITHHELD_RULES_MAX} more rule(s)`)
    const n = entries.reduce((k, w) => k + w.verdict, 0)
    parts.push(`${decisiveWhy(HIDDEN_BY[reason](n, policyFrom, byDefault), decides)}: ${items.join("; ")}.`)
    if (!how.includes(WITHHELD_HOW[reason])) how.push(WITHHELD_HOW[reason])
  }
  return `> ℹ️ ${parts.join(" ")} The findings are in the verdict envelope (\`altimate review --json\`); ${how.join("; ")}.`
}

/** Per reason, one note counting the hidden findings that do not count toward the verdict. */
function quietWithheldNotes(withheld: WithheldEntry[]): string[] {
  const total = withheld.reduce((n, w) => n + w.count, 0)
  // `rule_off` splits by what turned the rule off: the default tier table or a `rules:` entry.
  const groups: Array<{ why: string; quiet: WithheldEntry[] }> = WITHHELD_REASONS.flatMap((reason: Reason) => {
    const quiet = withheld.filter((w) => reasonOf(w) === reason && w.count > w.verdict)
    return reason === "rule_off"
      ? [
          { why: QUIET_BY_DEFAULT, quiet: quiet.filter((w) => !!w.byDefault) },
          { why: QUIET_WHY[reason], quiet: quiet.filter((w) => !w.byDefault) },
        ]
      : [{ why: QUIET_WHY[reason], quiet }]
  })
  return groups.flatMap(({ why, quiet }) => {
    if (!quiet.length) return []
    const n = quiet.reduce((k, w) => k + w.count - w.verdict, 0)
    return [`${n} of ${total} finding(s) ${why}: ${quiet.map((w) => `${codeSpan(w.rule)} ×${w.count - w.verdict}`).join(", ")}.`]
  })
}

/** The rule verifier's note (fixed wording): what it did, that it failed or timed out, or that it did not run. */
export function ruleVerifierNote(env: Pick<VerdictEnvelope, "ai">): string | undefined {
  const rv = env.ai?.ruleVerifier
  if (!rv || !rv.candidates) return undefined
  const ran = rv.state === "ok" || rv.state === "budget" || rv.withheld > 0
  if (!ran && rv.state === "error") return "The rule verifier failed; rule findings are shown unverified."
  if (!ran && rv.state === "timeout") return "The rule verifier timed out; rule findings are shown unverified."
  if (!ran) return "The rule verifier did not run; rule findings are shown unverified."
  const posted = rv.candidates - rv.withheld
  const unverified = Math.max(0, rv.candidates - rv.reviewed)
  return (
    `The rule verifier was given ${rv.candidates} rule finding(s), repeats of a rule in one file counted once (${rv.sent} sent to the model): ${rv.withheld} not posted (refuted with a tool result), ` +
    `${posted} posted, ${unverified} of them without a verdict. Hidden findings still count toward the verdict.`
  )
}

function sentenceCase(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

/** Rendered length cap for a finding body; the envelope keeps the full text. */
export const BODY_MAX_CHARS = 600

/** Cut `body` to at most `max` characters at a sentence boundary (a word
 *  boundary when no sentence ends late enough) and append "…". A code fence
 *  left open by the cut is closed. */
export function clampBody(body: string, max = BODY_MAX_CHARS): string {
  if (body.length <= max) return body
  const head = clipUnits(body, max - 1)
  const sentence = Math.max(...[". ", "! ", "? ", ".\n", "\n\n"].map((t) => head.lastIndexOf(t)))
  const word = head.search(/\s\S*$/)
  const cut = sentence >= max / 2 ? sentence + 1 : word > 0 ? word : head.length
  let out = withoutOpenSpan(head.slice(0, cut).trimEnd(), body).trimEnd() + "…"
  // A fenced block the cut left open is closed with a fence as long as its opener (a shorter
  // one would not close it, and the rest of the comment would render as code).
  const open = openFence(out)
  if (open) out += "\n" + open
  return out
}

/**
 * Free text that may quote the PR or a model (finding titles and bodies, AI
 * output, reasons), made inert for a GitHub comment. Outside code:
 * - `<` is escaped: no raw HTML, no `<!--` that hides the rest of the comment
 *   or forges this tool's hidden markers, no autolink;
 * - `&` is escaped unless it starts an escape this function writes, so
 *   `&#64;name` cannot decode into a mention;
 * - an `@` before a name gets a zero-width space: no mention or team ping;
 * - `[` is escaped: no link or image;
 * - `<`, `&`, `[` and a stray backtick are escaped even after a backslash
 *   (the backslash is doubled, so it still shows), because a bare-URL
 *   autolink can swallow that backslash;
 * - a line-leading `#`, and a `===`/`---` line under text, are escaped: no
 *   forged heading;
 * - a backtick that does not open a code span is escaped, so it cannot pair
 *   with a code span written later.
 * Code spans (an opening run not preceded by a backslash escape) and closed
 * fenced blocks (a backtick fence only when its info string has no backtick)
 * are kept: GitHub renders them literally. Anything else that looks like a
 * fence is plain text. Applying it twice gives the same text.
 */
export function safeText(text: string): string {
  const lines = postable(text).split("\n")
  const out: string[] = []
  let plain: string[] = []
  const flush = () => {
    if (plain.length) out.push(safeInline(plain.join("\n")))
    plain = []
  }
  for (let i = 0; i < lines.length; i++) {
    // Kept raw only at the top level (no indent, so no list item or quote can hold it) and
    // only when closed; anything else is escaped like plain text.
    const open = /^(`{3,})[^`]*$/.exec(lines[i]) ?? /^(~{3,}).*$/.exec(lines[i])
    if (open) {
      const fence = open[1]
      const close = new RegExp(`^ {0,3}${fence[0] === "`" ? "`" : "~"}{${fence.length},}[ \\t]*$`)
      const end = lines.findIndex((l, j) => j > i && close.test(l))
      if (end > i) {
        flush()
        out.push(lines.slice(i, end + 1).join("\n"))
        i = end
        continue
      }
    }
    plain.push(lines[i])
  }
  flush()
  return out.join("\n")
}

/** True when `text[i]` is backslash-escaped (an odd run of backslashes before it). */
function escapedAt(text: string, i: number): boolean {
  let n = 0
  while (i - n - 1 >= 0 && text[i - n - 1] === "\\") n++
  return n % 2 === 1
}

/** Code spans as CommonMark reads them: an opening backtick run that is not
 *  backslash-escaped, closed by the next run of the same length on the same
 *  line. Returns [start, end) ranges. */
function codeSpanRanges(text: string): Array<[number, number]> {
  const out: Array<[number, number]> = []
  const runAt = (i: number) => {
    let n = 0
    while (text[i + n] === "`") n++
    return n
  }
  let i = 0
  while (i < text.length) {
    if (text[i] !== "`" || escapedAt(text, i) || (i > 0 && text[i - 1] === "`" && !escapedAt(text, i - 1))) {
      i++
      continue
    }
    const n = runAt(i)
    let j = i + n
    let close = -1
    while (j < text.length) {
      if (text[j] === "`") {
        const m = runAt(j)
        if (m === n) {
          close = j
          break
        }
        j += m
      } else j++
    }
    // One line only: a line break could be followed by a line that starts a
    // block (a fence, a heading), which ends the paragraph and the span with it.
    if (close >= 0 && !/[\r\n]/.test(text.slice(i, close))) {
      out.push([i, close + n])
      i = close + n
    } else i += n
  }
  return out
}

/** What may precede a block's first character on its line: indentation, then list markers
 *  (`-`, `+`, `*`, `1.`, `1)`) and quote markers (`>`), each followed by whitespace. */
const CONTAINER_PREFIX = /^[ \t]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+|>[ \t]*)*$/
/** Escapes this module writes, kept as they are on a second pass. */
const OWN_ENTITY = /^&(?:lt|amp|#8203|#91|#96|#46|#47);/
/** Characters escaped whatever precedes them. */
const ALWAYS_ESCAPED = new Set(["`", "<", "[", "&"])

/** `*` and `_` backslash-escaped outside the code spans of `text` (inside one a backslash shows). */
function escapeEmphasis(text: string): string {
  let out = ""
  let at = 0
  for (const [start, end] of codeSpanRanges(text)) {
    out += text.slice(at, start).replace(/([*_])/g, "\\$1") + text.slice(start, end)
    at = end
  }
  return out + text.slice(at).replace(/([*_])/g, "\\$1")
}

/** `safeText` for text outside fenced blocks: code spans kept, the rest escaped. */
function safeInline(text: string): string {
  const plain = (t: string, lineStart: boolean): string => {
    let out = ""
    for (let i = 0; i < t.length; i++) {
      const c = t[i]
      const esc = escapedAt(t, i)
      const nl = i > 0 ? t.lastIndexOf("\n", i - 1) : -1
      const atLineStart = /^[ \t]*$/.test(t.slice(nl + 1, i)) && (nl >= 0 || lineStart)
      // At the start of a block: the line start, or right after list markers and quote markers.
      const atBlockStart = CONTAINER_PREFIX.test(t.slice(nl + 1, i)) && (nl >= 0 || lineStart)
      if (c === "@" && /[\w-]/.test(t[i + 1] ?? "")) out += "@&#8203;"
      else if (ALWAYS_ESCAPED.has(c)) {
        // An author's backslash is never trusted here: a GFM bare-URL autolink
        // swallows it (`www.x/a\<img>`), which would leave the character live.
        // One more backslash makes the run even, so it renders as written.
        if (esc) out += "\\"
        if (c === "`") out += "&#96;"
        else if (c === "<") out += "&lt;"
        else if (c === "[") out += "&#91;"
        else out += OWN_ENTITY.test(t.slice(i)) ? "&" : "&amp;"
      } else if (esc) out += c
      else if ((c === "#" || c === ">") && atBlockStart) out += "\\" + c
      else if (c === "~" && atBlockStart && t.startsWith("~~~", i)) out += "\\~"
      else out += c
    }
    return inertUrls(out)
  }
  let out = ""
  let at = 0
  for (const [start, end] of codeSpanRanges(text)) {
    out += plain(text.slice(at, start), at === 0 || text[at - 1] === "\n") + text.slice(start, end)
    at = end
  }
  out += plain(text.slice(at), at === 0 || text[at - 1] === "\n")
  // A line of only `=` or `-` would make the line above it a heading (or be a rule): always
  // escaped. A `--- | ---` line would turn the lines around it into a table.
  return out
    .replace(/(^|\n)([ ]{0,3})([=-])(?=\3*[ \t]*(\n|$))/g, "$1$2\\$3")
    .replace(/(^|\n)([ \t]*\|?[ \t]*:?)(-)(?=[-: \t|]*\|[-: \t|]*(\n|$))/g, "$1$2\\$3")
}

/** Escapes `plainText` writes, kept as they are on a second pass. */
const PLAIN_ENTITY = /^&(?:lt|gt|amp|#8203|#96|#91|#93|#42|#95|#126|#124|#92|#36|#35|#45|#43|#61|#46|#41|#47);/
/** Characters `plainText` escapes wherever they are. */
const PLAIN_ESCAPES: Record<string, string> = {
  "`": "&#96;",
  "<": "&lt;",
  ">": "&gt;",
  "[": "&#91;",
  "]": "&#93;",
  "*": "&#42;",
  _: "&#95;",
  "~": "&#126;",
  "|": "&#124;",
  "\\": "&#92;",
  $: "&#36;",
}
/** Characters that start a block at the start of a line (heading, list, setext underline). */
const PLAIN_LINE_START: Record<string, string> = { "#": "&#35;", "-": "&#45;", "+": "&#43;", "=": "&#61;" }

/**
 * Model-written text (AI finding titles and bodies) for a GitHub comment, as plain text: no
 * markdown or HTML of the model's survives. Each line is trimmed and becomes its own paragraph
 * (`line`: the lines are joined into one); every markdown- or HTML-significant character is an
 * HTML entity (backtick, `<`, `>`, `&`, `[`, `]`, `*`, `_`, `~`, `|`, backslash, `$`), as is a
 * line-leading `#`, `-`, `+`, `=` and the `.`/`)` of a line-leading number; an `@` before a name
 * gets a zero-width space. No code span or fenced block is kept. A bare URL may still autolink.
 * Applying it twice gives the same text.
 */
export function plainText(text: string, line = false): string {
  const lines = postable(text)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
  const escaped = lines.map((l) => {
    let out = ""
    for (let i = 0; i < l.length; i++) {
      const c = l[i]
      if (c === "@" && /[\w-]/.test(l[i + 1] ?? "")) out += "@&#8203;"
      else if (c === "&") out += PLAIN_ENTITY.test(l.slice(i)) ? "&" : "&amp;"
      else if (PLAIN_ESCAPES[c]) out += PLAIN_ESCAPES[c]
      else if (i === 0 && PLAIN_LINE_START[c]) out += PLAIN_LINE_START[c]
      else out += c
    }
    // `1.` / `1)` at the start of a line would open an ordered list.
    return inertUrls(out.replace(/^(\d+)([.)])/, (_m, n: string, p: string) => `${n}${p === "." ? "&#46;" : "&#41;"}`))
  })
  return escaped.join(line ? " " : "\n\n")
}

/** A fenced code block whose fence is longer than any backtick run in `text`,
 *  so the text cannot close it early and continue as markdown. */
export function codeBlock(info: string, text: string): string {
  const runs = text.match(/`{3,}/g)
  const fence = "`".repeat(Math.max(3, ...(runs ?? []).map((r) => r.length + 1)))
  return `${fence}${info}\n${text}\n${fence}`
}

/** A GitHub suggestion block replacing the comment's line range. */
export function suggestionBlock(replacement: string): string {
  return codeBlock("suggestion", replacement)
}

/** Hidden per-finding marker on inline comments, keyed by the finding's stable
 *  fingerprint (rule, file, model, column — not the line), so a rerun can tell
 *  which findings are already on the PR. */
export function findingMarker(id: string): string {
  return `<!-- altimate-finding:${id} -->`
}

/** Finding ids already posted, read from existing inline comment bodies. Only
 *  the markers `inlineComments` appends at the very end count (the lead's, then
 *  its folded findings'): one inside the body can be echoed PR text (SQL or an
 *  AI finding quoting it). */
export function postedFindingIds(bodies: Array<string | null | undefined>): Set<string> {
  const out = new Set<string>()
  for (const b of bodies) {
    // The trailing run of markers: a lead comment ends with its own and its folded findings'.
    const run = /(?:<!-- altimate-finding:[\w-]+ -->\s*)+$/.exec(b ?? "")
    for (const m of run?.[0].matchAll(/<!-- altimate-finding:([\w-]+) -->/g) ?? []) out.add(m[1])
  }
  return out
}

/** Hidden marker on an AI finding's inline comment, just before its finding markers: the
 *  finding's category, so a rerun can reply in that comment's thread (see `aiThreadTargets`). */
function aiFindingMarker(category: string): string {
  return `<!-- altimate-ai:${category} -->`
}

/** Most lines from an AI finding an earlier AI comment of the same category may sit and still
 *  take the finding as a reply in its thread. */
const AI_MATCH_WINDOW = 3

/** One of this tool's own inline comments on the PR, as GitHub lists it. */
interface OwnInlineComment {
  id?: number
  path?: string
  line?: number | null
  start_line?: number | null
  body?: string | null
  in_reply_to_id?: number
}

/** The lines a review comment shows on (see `ThreadRange`); undefined when it has no `line`. */
export function commentRange(c: { line?: number | null; start_line?: number | null }): ThreadRange | undefined {
  if (typeof c.line !== "number") return undefined
  return { start: typeof c.start_line === "number" ? c.start_line : c.line, line: c.line }
}

/** The category an AI finding's inline comment carries, read only from the marker right before
 *  its trailing finding markers. Undefined for rule findings and for comments from earlier releases. */
function aiCommentCategory(body: string | null | undefined): string | undefined {
  return /<!-- altimate-ai:([\w-]+) -->\s*(?:<!-- altimate-finding:[\w-]+ -->\s*)+$/.exec(body ?? "")?.[1]
}

/** The line a finding's inline comment sits on: a suggestion's last line (GitHub applies it to
 *  the comment's range), else the finding's start line. */
export const commentLine = (f: Finding) => f.suggestion?.endLine ?? f.startLine!

/**
 * The thread each of this run's AI findings is posted into as a reply instead of a new comment: the
 * model reworded or moved a finding (so its id changed), or found another problem of the same kind
 * next to an earlier one. Only the AI findings this run posts inline take part (`planned`: the
 * `posted` list of `inlineComments`). A thread qualifies when it starts with one of this tool's AI inline comments
 * (`comments`: GitHub still shows it on the diff; replies cannot be replied to) on the same file, of
 * the same category, within AI_MATCH_WINDOW lines, whose own finding is not in this run. The nearest
 * thread wins; ties go to the lower line, then the lower comment id. Several findings may share one
 * thread. Nothing is suppressed: every finding is still posted, only where changes.
 */
export function aiThreadTargets(
  env: VerdictEnvelope,
  comments: OwnInlineComment[],
  planned: Finding[],
): Map<string, { commentId: number } & ThreadRange> {
  const known = new Set(env.findings.map((f) => f.id))
  const threads = comments.flatMap((c) => {
    const category = aiCommentCategory(c.body)
    if (!category || !c.path || typeof c.line !== "number" || typeof c.id !== "number" || c.in_reply_to_id) return []
    if ([...postedFindingIds([c.body])].some((id) => known.has(id))) return []
    return [{ id: c.id, path: c.path, line: c.line, start: commentRange(c)!.start, category }]
  })
  const out = new Map<string, { commentId: number } & ThreadRange>()
  for (const f of planned) {
    if (!isAi(f)) continue
    const line = commentLine(f)
    const [t] = threads
      .filter((c) => c.path === f.file && c.category === f.category && Math.abs(c.line - line) <= AI_MATCH_WINDOW)
      .sort((a, b) => Math.abs(a.line - line) - Math.abs(b.line - line) || a.line - b.line || a.id - b.id)
    if (t) out.set(f.id, { commentId: t.id, start: t.start, line: t.line })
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
export function postingPolicy(env: VerdictEnvelope): PostingPolicy {
  return env.policy?.posting ?? DEFAULT_POSTING_POLICY
}

const CONFIDENCE_ORDER: Record<Confidence, number> = { high: 3, medium: 2, low: 1, unknown: 0 }

/** Whether a finding may be posted as an inline comment: an inline-tier rule
 *  (AI findings default to inline in `ruleTier`) that the AI verifier did not
 *  move to the summary, not pre-existing, at or above
 *  the severity floor, on a line GitHub accepts. With `commentable` (every file
 *  the PR lists, mapped to its head-side commentable lines, see
 *  `commentableLines`), only lines inside the PR's diff hunks qualify: GitHub
 *  rejects the whole batch over one line outside the diff. A file listed with
 *  `undefined` lines has unknown hunks (GitHub omits the patch for large
 *  diffs): its lines are attempted, and the 422 fallback covers a miss. A file
 *  the PR does not list gets no inline comment. */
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

/** Eligible findings in posting order: most severe first; within a severity, deterministic
 *  (engine and catalog) findings before advisory AI ones, then most confident first. */
function eligibleInOrder(env: VerdictEnvelope, commentable?: Map<string, Set<number> | undefined>): Finding[] {
  const posting = postingPolicy(env)
  const ai = (f: Finding) => (isAi(f) ? 1 : 0)
  return env.findings
    .filter((f) => inlineEligible(f, posting, commentable))
    .sort(
      (a, b) =>
        SEVERITY_ORDER[b.severity] - SEVERITY_ORDER[a.severity] ||
        ai(a) - ai(b) ||
        CONFIDENCE_ORDER[b.confidence] - CONFIDENCE_ORDER[a.confidence] ||
        a.file.localeCompare(b.file) ||
        a.startLine! - b.startLine!,
    )
}

/** The findings that are on the PR as inline comments after this run: those
 *  already posted by this tool, plus the new ones within the budget. */
function inlinePointers(
  env: VerdictEnvelope,
  alreadyPosted: Set<string>,
  commentable?: Map<string, Set<number> | undefined>,
  outdated?: Set<string>,
): Finding[] {
  const plan = inlineComments(env, alreadyPosted, commentable, outdated)
  const fresh = new Set(plan.posted.map((f) => f.id))
  const folded = new Set(plan.folded.map((f) => f.id))
  const posting = postingPolicy(env)
  // Folded findings are shown through their lead's comment, whatever their own line.
  return eligibleInOrder(env).filter(
    (f) => folded.has(f.id) || (inlineEligible(f, posting, commentable) && (alreadyPosted.has(f.id) || fresh.has(f.id))),
  )
}

/** The pointers for findings on the PR as an inline comment or a reply (`onPr`): those
 *  inline-eligible on the diff, and, whatever their own line, those posted as a reply (in
 *  `threadRange`: shown through the thread) and those folded into a lead on the PR. */
function onPrPointers(
  env: VerdictEnvelope,
  onPr: Set<string>,
  commentable?: Map<string, Set<number> | undefined>,
  threadRange?: Map<string, ThreadRange>,
): Finding[] {
  const posting = postingPolicy(env)
  return eligibleInOrder(env).filter(
    (f) =>
      onPr.has(f.id) &&
      (inlineEligible(f, posting, commentable) || !!threadRange?.has(f.id) || (!!f.groupedInto && onPr.has(f.groupedInto))),
  )
}

/** The lines a finding's own inline comment would span: its suggestion's lines when it has one
 *  (see `inlineComments`), else its start line through `commentLine`. */
const findingRange = (f: Finding): ThreadRange => ({ start: f.suggestion?.startLine ?? f.startLine!, line: commentLine(f) })

const sameRange = (a: ThreadRange, b: ThreadRange) => a.start === b.start && a.line === b.line

/** The line a pointer names: the finding's start line, or for a reply (`thread`: its thread's
 *  lines) whose finding would span other lines, the thread's line, where the reply shows. */
function pointerLine(f: Finding, thread?: ThreadRange): number {
  return thread && !sameRange(thread, findingRange(f)) ? thread.line : f.startLine!
}

/** A finding folded into a lead (`groupedInto`) whose own body differs from the lead's (other
 *  names, a merged repeat): the lead lists only its location, so the summary shows it in full. */
function foldedWithOwnText(f: Finding, findings: Finding[]): boolean {
  if (!f.groupedInto) return false
  const lead = findings.find((x) => x.id === f.groupedInto)
  return !!lead && lead.body !== f.body
}

/** Most findings folded into one lead comment; the rest are deferred to the summary. */
export const FOLD_MAX = 50
/** Longest inline comment title; the summary and the envelope keep it whole. */
const INLINE_TITLE_MAX = 300
/** GitHub's inline comment body limit, less a margin. Every part of a body is capped (title,
 *  clamped body, at most FOLD_MAX locations, a suggestion of at most 2,000 characters by the
 *  finding schema, the markers), so a body stays far below it. */
export const INLINE_BODY_MAX = 60_000

/** The line a lead comment gains for the findings folded into it: each one's `file:line`. */
function sameAppliesLine(folded: Finding[]): string {
  const locs = folded.map((f) => codeSpan(ledgerPath(f.file) + (typeof f.startLine === "number" ? `:${f.startLine}` : "")))
  return `The same applies to: ${locs.join(", ")}.`
}

/** One inline comment body. Titles and bodies go through `safeText` (model text through
 *  `plainText`), so PR text or model output can neither ping, inject HTML, nor forge the
 *  marker appended last. The flagged source line is never quoted: the comment sits on it. */
function inlineBody(f: Finding, folded: Finding[] = [], thread?: ThreadRange): string {
  const reply = thread !== undefined
  const ai = findingOrigin(f) === "ai"
  const title = ai ? plainText(clip(oneLine(f.title), INLINE_TITLE_MAX), true) : clipTitle(safeText(oneLine(f.title)), INLINE_TITLE_MAX)
  const parts = [`${SEVERITY_EMOJI[f.severity]} **${title}**`]
  // A reply shows on its thread's lines: when the finding's own lines differ, it names them.
  const own = findingRange(f)
  if (thread && !sameRange(thread, own)) {
    const lines = own.start === own.line ? `${own.start}` : `${own.start}–${own.line}`
    parts.unshift(`Also at ${codeSpan(`${ledgerPath(f.file)}:${lines}`)}, next to this comment:`)
  }
  parts.push(ai ? plainText(clampBody(f.body)) : safeText(clampBody(f.body)))
  // The folded findings' locations are their own part, after the clamp, so a long body cannot cut them.
  if (folded.length) parts.push(sameAppliesLine(folded))
  // GitHub applies a suggestion in a reply to the thread's lines, so a reply shows it as plain code.
  if (f.suggestion) parts.push(reply ? codeBlock("", f.suggestion.replacement) : suggestionBlock(f.suggestion.replacement))
  // The lead's marker, then one per folded finding: the trailing run counts them as posted.
  // An AI finding's comment carries its category first (see `aiThreadTargets`).
  parts.push([...(ai ? [aiFindingMarker(f.category)] : []), ...[f, ...folded].map((x) => findingMarker(x.id))].join("\n"))
  return parts.join("\n\n")
}

/** The body of a reply posting `f` (and the findings folded into it) in the thread of an earlier
 *  comment on `thread`'s lines (see `aiThreadTargets`): the inline comment's text and markers, after
 *  a line naming the finding's own lines when they differ from the thread's. */
export function replyBody(f: Finding, thread: ThreadRange, folded: Finding[] = []): string {
  return inlineBody(f, folded, thread)
}

/**
 * Inline comments for this run: eligible findings not already on the PR, most
 * severe and most confident first. The per-PR budget (`inlineBudget`) counts
 * the eligible findings this tool already posted, so findings deferred on one
 * push do not trickle in on the next. This tool's outdated comments (`outdated`: GitHub no
 * longer shows them on the diff, so their findings are posted again) still count. Findings
 * over the budget are `deferred` and render in full in the summary.
 */
export function inlineComments(
  env: VerdictEnvelope,
  alreadyPosted: Set<string> = new Set(),
  commentable?: Map<string, Set<number> | undefined>,
  outdated: Set<string> = new Set(),
): { comments: InlineComment[]; posted: Finding[]; deferred: Finding[]; folded: Finding[] } {
  const posting = postingPolicy(env)
  const byId = new Map(env.findings.map((f) => [f.id, f]))
  // Findings that may be folded into a lead comment (`groupedInto`): not on the PR, their lead
  // not on the PR either, and each eligible inline itself. Settled once the leads are chosen.
  const foldable = new Set(
    env.findings.filter((f) => {
      const lead = f.groupedInto ? byId.get(f.groupedInto) : undefined
      return !!lead && lead !== f && !alreadyPosted.has(f.id) && !alreadyPosted.has(lead.id) && inlineEligible(f, posting)
    }),
  )
  const eligible = eligibleInOrder(env, commentable).filter((f) => !foldable.has(f))
  const budget = posting.inlineBudget
  // A folded finding listed in a lead comment already on the PR is covered by that comment.
  const onPr = eligible.filter((f) => alreadyPosted.has(f.id) && !(f.groupedInto && alreadyPosted.has(f.groupedInto)))
  const stale = [...outdated].filter((id) => !alreadyPosted.has(id)).length
  let room = Math.max(0, budget - onPr.length - stale)
  // Advisory AI comments take at most half the budget, counting those already on the PR.
  let aiRoom = Math.max(0, Math.floor(budget / 2) - onPr.filter(isAi).length)
  const fresh = eligible.filter((f) => !alreadyPosted.has(f.id))
  const posted: Finding[] = []
  for (const f of fresh) {
    if (!room) break
    if (isAi(f)) {
      if (!aiRoom) continue
      aiRoom--
    }
    posted.push(f)
    room--
  }
  const chosen = new Set(posted)
  const foldedInto = new Map<string, Finding[]>()
  for (const f of foldable) {
    const into = foldedInto.get(f.groupedInto!) ?? []
    // At most FOLD_MAX per lead, so one comment stays within GitHub's size limit.
    if (chosen.has(byId.get(f.groupedInto!)!) && into.length < FOLD_MAX) foldedInto.set(f.groupedInto!, [...into, f])
  }
  const folded = [...foldedInto.values()].flat()
  // A foldable finding whose lead is not posted this run stands on its own: the budget is spent, so it is deferred.
  const released = eligibleInOrder(env, commentable).filter((f) => foldable.has(f) && !folded.includes(f))
  const comments = posted.map((f): InlineComment => {
    const body = inlineBody(f, foldedInto.get(f.id))
    const s = f.suggestion
    // GitHub applies a suggestion to the comment's line range, so the
    // comment spans exactly the replaced lines.
    if (!s) return { path: f.file, line: commentLine(f), side: "RIGHT", body }
    return {
      path: f.file,
      line: commentLine(f),
      side: "RIGHT",
      ...(s.startLine !== s.endLine ? { start_line: s.startLine, start_side: "RIGHT" as const } : {}),
      body,
    }
  })
  return { comments, posted, deferred: [...fresh.filter((f) => !chosen.has(f)), ...released], folded }
}

/** A finding from the advisory AI lane. */
function isAi(f: Finding): boolean {
  return findingOrigin(f) === "ai"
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
  return postable(s).replace(/\s*\n\s*/g, " ").trim()
}

/** Text with every line break as `\n` (a lone CR ends a line in CommonMark, so code that
 *  reasons about lines must see it) and no other control character (`\t` kept). */
export function postable(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(CONTROL_CHARS, "")
}
/** C0 and C1 control characters except tab, LF and CR, and bidirectional controls (they can
 *  make posted text read in another order than it is). */
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g
/** What `codeSpan` shows for a value with nothing visible in it. */
export const EMPTY_SPAN = "`(empty)`"

/** Text outside code with bare URLs made inert: `://` and `www.` hold an entity, so they
 *  render as written but a GFM autolink, which can run across backticks and swallow the
 *  opening run of a code span after it, never starts. */
function inertUrls(text: string): string {
  // `www.` anywhere: some renderers autolink it inside a word too.
  return text.replace(/:\/\//g, ":&#47;/").replace(/(www)\./gi, "$1&#46;")
}
