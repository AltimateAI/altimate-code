import { Octokit } from "@octokit/rest"
import { promises as fs } from "node:fs"
import { type VerdictEnvelope, VCS_EVENT, reviewIncomplete } from "./verdict"
import {
  commentableLines,
  inlineComments,
  postedFindingIds,
  renderSummary,
  REVIEW_MARKER,
  verdictHeadline,
} from "./format"

/**
 * Post a verdict envelope to a GitHub pull request: an upserted summary comment
 * (deduped by the review marker, so re-reviews update in place) plus a single
 * batched review with inline comments. The review event is never a formal
 * GitHub APPROVE (a bot approval could satisfy branch protection): an APPROVE
 * verdict posts COMMENT. In `comment` mode REQUEST_CHANGES is also softened to
 * COMMENT; in `gate` mode REQUEST_CHANGES maps through as a blocking review.
 *
 * Self-contained (uses GITHUB_TOKEN) so it works from CI without the GitHub App
 * flow. Defensive: inline comments outside the diff fall back to an event-only
 * review rather than failing the job.
 */

export interface GitHubTarget {
  token: string
  owner: string
  repo: string
  prNumber: number
  /** The account the token posts as, when set explicitly (`ALTIMATE_REVIEW_BOT_LOGIN`,
   *  e.g. `my-app[bot]` for a GitHub App installation token). */
  botLogin?: string
  /** Running in GitHub Actions (`GITHUB_ACTIONS=true`). */
  actions?: boolean
}

/** Resolve owner/repo/prNumber from the GitHub Actions environment. */
export async function resolveGitHubTarget(): Promise<GitHubTarget | undefined> {
  const token = process.env["GITHUB_TOKEN"] ?? process.env["GH_TOKEN"]
  const repoSlug = process.env["GITHUB_REPOSITORY"]
  if (!token || !repoSlug) return undefined
  const [owner, repo] = repoSlug.split("/")
  if (!owner || !repo) return undefined

  let prNumber: number | undefined
  const eventPath = process.env["GITHUB_EVENT_PATH"]
  if (eventPath) {
    try {
      const event = JSON.parse(await fs.readFile(eventPath, "utf8"))
      prNumber = event.pull_request?.number ?? event.issue?.number ?? event.number
    } catch {
      /* ignore */
    }
  }
  const fromEnv = process.env["ALTIMATE_PR_NUMBER"]
  if (!prNumber && fromEnv) prNumber = Number(fromEnv)
  if (!prNumber) return undefined
  const botLogin = process.env["ALTIMATE_REVIEW_BOT_LOGIN"]?.trim() || undefined
  return { token, owner, repo, prNumber, botLogin, actions: process.env["GITHUB_ACTIONS"] === "true" }
}

export interface PostResult {
  summaryCommentId?: number
  reviewId?: number
  /** True when every inline comment was dropped after a 422 positioning error
   *  (the review was posted without them). */
  inlineFellBack: boolean
  /** Inline comments dropped after a positioning 422 when the retry with only
   *  the comments on files with a known patch succeeded. */
  inlineDropped?: number
  /** Set when the review event could not be posted for a non-positioning reason. */
  postError?: string
  /** Inline comments not re-posted because the same finding is already on the PR. */
  inlineSkippedAsPosted?: number
  /** True when no review was submitted: nothing new inline, the verdict is not
   *  blocking, and this bot's latest review already carries the same headline
   *  (the summary comment was updated). */
  reviewSkipped?: boolean
  /** Earlier blocking altimate reviews dismissed because this run no longer blocks. */
  dismissedReviews?: number
}

/** Only a 422 that is actually about line POSITIONING justifies silently
 *  dropping inline comments. A generic 422 (and any other status) is a real
 *  error and must be reported, not masqueraded as "lines outside diff". */
function isPositioningError(e: any): boolean {
  const status = e?.status ?? e?.response?.status
  const detail = `${e?.message ?? ""} ${JSON.stringify(e?.response?.data?.errors ?? e?.errors ?? "")}`.toLowerCase()
  return status === 422 && /(position|\bline\b|diff|commit)/.test(detail)
}

function describeError(e: any): string {
  return `${e?.status ?? e?.response?.status ?? ""} ${e?.message ?? e}`.trim()
}

/** True when every check ran (no engine error, no failed file, no abstained
 *  check, no model without compiled head SQL), so missing findings mean
 *  "fixed", not "not checked". What the run had to check with is judged
 *  separately, against each earlier block (`runCapabilities`). */
export function runCompleted(env: VerdictEnvelope): boolean {
  return !reviewIncomplete(env)
}

/** Inputs a run had to check with. A rerun clears an earlier block only if it
 *  had every input the blocking run had: a rerun that could check less (its
 *  `dbt compile` failed, the base was not compiled, the build is stale) may
 *  simply not have produced the blocking finding. Runs that never had an input
 *  (the default Action never compiles the base) still clear each other. */
export type RunCapability = "manifest" | "base" | "fresh"
const ALL_CAPABILITIES: readonly RunCapability[] = ["manifest", "base", "fresh"]

/** `manifest`: a manifest was available (not lint-only: no manifest while model
 *  files changed). `base`: no changed model lacks compiled base SQL. `fresh`:
 *  the manifest was not older than the changed files. */
export function runCapabilities(env: VerdictEnvelope): Set<RunCapability> {
  const caps = new Set<RunCapability>()
  if (!env.summary.degraded) caps.add("manifest")
  if (!(env.scope?.unverified ?? []).some((u) => u.kind === "not_compiled" && u.side === "base")) caps.add("base")
  if (!env.staleManifest) caps.add("fresh")
  return caps
}

/** Bases resolved from the CI provider's PR target branch (see git.ts `resolveReviewBase`). */
const PR_TARGET_SOURCES = new Set(["github_event", "github_env", "gitlab_env"])

/** True when the reviewed range starts at the PR's own branch point, so the run
 *  covered every commit of the PR: the base came from the PR's target branch, or
 *  (an explicit `--base`, a default-branch guess) its merge-base is the PR
 *  target's current tip. A narrowed `--base` (a later PR commit, the head
 *  itself) reviews only part of the PR. */
export function reviewedWholePr(scope: VerdictEnvelope["scope"], prBaseSha: string | undefined): boolean {
  if (scope?.baseSource && PR_TARGET_SOURCES.has(scope.baseSource)) return true
  return !!scope?.baseSha && scope.baseSha === prBaseSha
}

/** Headline of a review this bot posted (see verdictHeadline). */
const BOT_REVIEW_RE = /(Approved|Reviewed with comments|Changes requested)\b.*\((trivial|lite|full) tier/
/** Hidden marker in the body of every review this bot posts; reviews of a
 *  dbt project below the repository root also name it (`project=<dir>`,
 *  URI-encoded so a directory with spaces stays one token). A blocking review
 *  also lists the capabilities of the run that posted it (`caps=<a,b,...>`,
 *  comma-separated `RunCapability` names, possibly empty), e.g.
 *  `<!-- altimate-code-review:verdict project=dbt caps=manifest,fresh -->`.
 *  A marker without `caps=` reads as every capability (the strictest). */
const BOT_REVIEW_MARKER_RE = /<!-- altimate-code-review:verdict(?: project=(\S+))?(?: caps=([a-z,]*))? -->/

function botReviewMarker(projectRoot: string | undefined, caps?: Set<RunCapability>): string {
  const project = projectRoot ? ` project=${encodeURI(projectRoot)}` : ""
  const capField = caps ? ` caps=${ALL_CAPABILITIES.filter((c) => caps.has(c)).join(",")}` : ""
  return `<!-- altimate-code-review:verdict${project}${capField} -->`
}

/** Capabilities recorded in a review's marker; every capability when none is recorded. */
export function markerCapabilities(body: string): Set<string> {
  const field = BOT_REVIEW_MARKER_RE.exec(body)?.[2]
  return new Set(field === undefined ? ALL_CAPABILITIES : field.split(",").filter(Boolean))
}

function markerProject(encoded: string | undefined): string {
  if (!encoded) return ""
  try {
    return decodeURI(encoded)
  } catch {
    return encoded
  }
}

type ReviewLike = { body?: string | null; user?: { type?: string; login?: string } | null }

/** A review this bot posted for this dbt project. The author must be a bot
 *  (GitHub App / `github-actions[bot]`) or the token's own login: a human
 *  review that quotes the bot's body, marker included, is never the bot's.
 *  The marker then scopes it to a project, so in a monorepo one project's run
 *  never touches another project's review. A bot review without the marker
 *  (posted before it existed) may belong to any project, so only a run of the
 *  repository-root project counts it, and only for the repeated-headline skip:
 *  no run dismisses it (see `staleBlocking`). */
function isBotReview(r: ReviewLike, projectRoot: string | undefined, selfLogin: string | undefined): boolean {
  const body = r.body ?? ""
  if (!BOT_REVIEW_RE.test(body)) return false
  const byBot = r.user?.type === "Bot" || (!!selfLogin && r.user?.login === selfLogin)
  if (!byBot) return false
  const marker = BOT_REVIEW_MARKER_RE.exec(body)
  if (!marker) return !projectRoot
  return markerProject(marker[1]) === (projectRoot ?? "")
}

/** True only when the run is known to have reviewed the PR's current head:
 *  the reviewed commit is the head itself, or GitHub's own test merge of it
 *  (`refs/pull/N/merge`, the `merge_commit_sha` of the same `pulls.get`, whose
 *  second parent is the head). Any other merge with the head as a parent (a
 *  local merge) can carry content the PR does not, so it does not count.
 *  Unknown on either side means "not proven", so a block is kept. */
export function reviewedPrHead(
  scope: VerdictEnvelope["scope"],
  prHeadSha: string | undefined,
  mergeCommitSha?: string | null,
): boolean {
  const headSha = scope?.headSha
  if (!headSha || !prHeadSha) return false
  if (headSha === prHeadSha) return true
  return !!mergeCommitSha && headSha === mergeCommitSha && (scope?.headParents ?? []).slice(1).includes(prHeadSha)
}

/** The Octokit surface the poster uses; injectable so the posting rules
 *  (dedup, dismissal, skip) are testable without the network. `users` is
 *  optional: it only resolves the token's login for non-bot tokens. */
export type GitHubClient = Pick<Octokit, "paginate"> & {
  rest: Pick<Octokit["rest"], "issues" | "pulls"> & Partial<Pick<Octokit["rest"], "users">>
}

const statusOf = (e: any): number | undefined => e?.status ?? e?.response?.status

/** Wait before retrying a transient `/user` failure, so a 429 or a brief 5xx can clear. */
const SELF_RETRY_DELAY_MS = 1000

/** The account Actions' own `GITHUB_TOKEN` posts as. */
const ACTIONS_BOT_LOGIN = "github-actions[bot]"

/** The token's own login, or `undefined` for a token that cannot read `/user`
 *  (an app or Actions token). A transient failure is retried once, then thrown. */
async function authenticatedLogin(octo: GitHubClient): Promise<string | undefined> {
  if (!octo.rest.users) return undefined
  for (let attempt = 0; ; attempt++) {
    try {
      return (await octo.rest.users.getAuthenticated()).data.login
    } catch (e: any) {
      const status = statusOf(e)
      if (status === 401 || status === 403 || status === 404) return undefined
      if (attempt > 0) throw e
      await new Promise((resolve) => setTimeout(resolve, SELF_RETRY_DELAY_MS))
    }
  }
}

export async function postGitHubReview(
  env: VerdictEnvelope,
  target: GitHubTarget,
  client?: GitHubClient,
): Promise<PostResult> {
  const octo = client ?? new Octokit({ auth: target.token })
  const { owner, repo, prNumber } = target
  const result: PostResult = { inlineFellBack: false }

  // 1. Upsert the summary comment (dedup by marker). Paginate ALL comments —
  //    on a busy PR the prior marker comment can be past the first page, and
  //    missing it would post a duplicate summary on every rerun.
  const summary = renderSummary(env)
  const existing = await octo.paginate(octo.rest.issues.listComments, {
    owner,
    repo,
    issue_number: prNumber,
    per_page: 100,
  })
  // Only a summary this token's own account posted is ours to update: anyone
  // can post the marker, and a token with write access may be able to edit a
  // comment another account posted, so the account is decided before writing:
  // `ALTIMATE_REVIEW_BOT_LOGIN` when set, else the `/user` login (a PAT), else
  // `github-actions[bot]` for a token in Actions that cannot read `/user`. A
  // transient `/user` failure is retried once, then fails the post. With no
  // known account (an app token outside Actions without the override) no
  // marker comment is adopted and a new summary is created each run: a
  // duplicate summary is recoverable, overwriting another bot's comment and
  // taking its finding markers as ours is not. With no marker comment at all
  // there is nothing to decide, so `/user` is not read.
  const markers = existing.filter((c) => c.body?.includes(REVIEW_MARKER))
  let selfLogin = target.botLogin
  if (!selfLogin && markers.length) selfLogin = (await authenticatedLogin(octo)) ?? (target.actions ? ACTIONS_BOT_LOGIN : undefined)
  const candidates = selfLogin ? markers.filter((c) => c.user?.login === selfLogin) : []
  let upserted: { data: { id: number; user?: { login?: string } | null } } | undefined
  for (const c of candidates) {
    try {
      upserted = await octo.rest.issues.updateComment({ owner, repo, comment_id: c.id, body: summary })
      break
    } catch (e: any) {
      // A comment this token may not edit after all (403) or one deleted
      // meanwhile (404): try the next candidate, else create a new summary.
      const status = statusOf(e)
      if (status !== 403 && status !== 404) throw e
    }
  }
  upserted ??= await octo.rest.issues.createComment({ owner, repo, issue_number: prNumber, body: summary })
  result.summaryCommentId = upserted.data.id
  // The account this token posts as: the summary comment's author.
  const botLogin = upserted.data.user?.login ?? selfLogin

  // 2. Post a review. `env.verdict` arrives already mode-gated from
  //    buildEnvelope (comment mode softened REQUEST_CHANGES → COMMENT upstream);
  //    this map only translates verdict → GitHub event. APPROVE always maps to a
  //    COMMENT event — the bot must never submit a formal GitHub approval.
  const event = VCS_EVENT[env.verdict]
  const headline = verdictHeadline(env)
  const projectRoot = env.scope?.projectRoot || undefined
  const caps = runCapabilities(env)
  const reviewBody = `${headline}\n\n${botReviewMarker(projectRoot, event === "REQUEST_CHANGES" ? caps : undefined)}`

  // Rerun dedup: a finding already commented inline (same fingerprint, which
  // ignores line numbers) is not posted again on the next push.
  let posted = new Set<string>()
  let lastBotHeadline: string | undefined
  let staleBlocking: { id: number; body: string }[] = []
  try {
    const [reviewComments, reviews] = await Promise.all([
      octo.paginate(octo.rest.pulls.listReviewComments, { owner, repo, pull_number: prNumber, per_page: 100 }),
      octo.paginate(octo.rest.pulls.listReviews, { owner, repo, pull_number: prNumber, per_page: 100 }),
    ])
    // Only this bot's own comments count: a marker anyone else posts (or quotes)
    // must not suppress a finding. Unknown bot login: dedup nothing.
    posted = postedFindingIds(reviewComments.filter((c) => !!botLogin && c.user?.login === botLogin).map((c) => c.body))
    // Reviews are listed oldest first; only this bot's own reviews count. The
    // summary comment's author is the token's login; when it is unknown, ask
    // the API (only needed for a marked review by a non-bot author), match on
    // bot authorship alone for dismissal, and never skip (no own-review
    // headline to compare).
    const needsLogin =
      !botLogin && reviews.some((r) => r.user?.type !== "Bot" && BOT_REVIEW_MARKER_RE.test(r.body ?? ""))
    const reviewerLogin = botLogin ?? (needsLogin ? await authenticatedLogin(octo) : undefined)
    const botReviews = reviews.filter(
      (r) => isBotReview(r, projectRoot, reviewerLogin) && (!botLogin || r.user?.login === botLogin),
    )
    lastBotHeadline = botLogin ? botReviews.at(-1)?.body?.replace(BOT_REVIEW_MARKER_RE, "").trim() : undefined
    // Which project an unmarked (pre-marker) block was for is unknown, so none
    // is dismissed automatically: it is dismissed by hand once.
    staleBlocking = botReviews
      .filter((r) => r.state === "CHANGES_REQUESTED" && BOT_REVIEW_MARKER_RE.test(r.body ?? ""))
      .map((r) => ({ id: r.id, body: r.body ?? "" }))
  } catch {
    /* listing failed: post everything rather than nothing */
  }

  // Inline comments only on lines GitHub accepts (inside the PR's diff hunks),
  // and only on files the PR lists. If the file list can't be read, or a file
  // has no `patch` (GitHub omits it for large diffs), post those lines and rely
  // on the 422 fallback.
  let commentable: Map<string, Set<number> | undefined> | undefined
  try {
    const files = await octo.paginate(octo.rest.pulls.listFiles, { owner, repo, pull_number: prNumber, per_page: 100 })
    commentable = new Map(files.map((f) => [f.filename, f.patch ? commentableLines(f.patch) : undefined]))
  } catch {
    /* fall back to the positioning retry below */
  }
  // One pass: the eligible comments, less those this bot already posted.
  const eligible = inlineComments(env, new Set(), commentable)
  const comments = eligible.filter((c) => ![...postedFindingIds([c.body])].some((id) => posted.has(id)))
  result.inlineSkippedAsPosted = eligible.length - comments.length

  // Anchor inline comments to the PR head commit. Without commit_id, GitHub's
  // line-positioning is fragile and can 422 even on valid lines.
  let commitId: string | undefined
  let mergeCommitSha: string | null | undefined
  let prBaseSha: string | undefined
  try {
    const pr = await octo.rest.pulls.get({ owner, repo, pull_number: prNumber })
    commitId = pr.data.head.sha
    mergeCommitSha = pr.data.merge_commit_sha
    prBaseSha = pr.data.base?.sha
  } catch {
    /* fall back to default head resolution */
  }

  // Gate lifecycle: when this run no longer blocks, an earlier blocking
  // altimate review would keep the PR blocked forever. Dismiss it, pointing at
  // the new verdict. (Requires `pull-requests: write`; a failure is non-fatal.)
  // Only a run that actually completed may clear a block: when an engine call
  // or a file failed, a check abstained, or a model had no compiled SQL, the
  // blocking finding may simply not have been produced. Only a run proven to
  // have reviewed the PR's current head clears a block: a run on an older push,
  // or one whose reviewed commit or PR head is unknown, keeps it. So does a
  // run over part of the PR (a narrowed `--base`), and a blocking verdict that
  // `--mode comment` softened to COMMENT. Each block is then judged on its
  // own: only a run that had every capability the blocking run had clears it.
  const onCurrentHead = reviewedPrHead(env.scope, commitId, mergeCommitSha)
  const wholePr = reviewedWholePr(env.scope, prBaseSha)
  const dismissStale = async () => {
    if (event !== "COMMENT" || env.idealVerdict === "REQUEST_CHANGES" || !staleBlocking.length) return
    if (!runCompleted(env) || !onCurrentHead || !wholePr) return
    let dismissed = 0
    for (const { id, body } of staleBlocking) {
      if (![...markerCapabilities(body)].every((c) => caps.has(c as RunCapability))) continue
      try {
        await octo.rest.pulls.dismissReview({
          owner,
          repo,
          pull_number: prNumber,
          review_id: id,
          message: `Superseded by a newer altimate review: ${headline}`,
        })
        dismissed++
      } catch {
        /* keep going; the summary still shows the current verdict */
      }
    }
    result.dismissedReviews = dismissed
  }

  // Nothing new inline, not blocking, and this bot's latest review already says
  // the same thing: the updated summary comment covers it; another identical
  // timeline entry per push is noise. A blocking verdict always posts, and a
  // changed headline (e.g. after "Changes requested") posts a new review.
  if (!comments.length && event === "COMMENT" && lastBotHeadline === headline) {
    result.reviewSkipped = true
    await dismissStale()
    return result
  }

  try {
    const r = await octo.rest.pulls.createReview({
      owner,
      repo,
      pull_number: prNumber,
      commit_id: commitId,
      event,
      body: reviewBody,
      comments: comments.length ? comments : undefined,
    })
    result.reviewId = r.data.id
    await dismissStale()
  } catch (e: any) {
    // Only a line-positioning error (422 Unprocessable) justifies dropping the
    // inline comments — anchoring outside the diff hunk. Other errors (auth,
    // can't-approve-own-PR, 5xx) should NOT masquerade as "lines outside diff",
    // so we still retry event-only but record the real reason.
    const isPositioning = isPositioningError(e)
    result.inlineFellBack = isPositioning
    result.postError = isPositioning ? undefined : describeError(e)
    // Lines on files without a known hunk (no `patch`) are the likely cause of a
    // positioning 422: retry once with only the comments on verified files
    // before dropping every inline comment.
    const verified = isPositioning && commentable ? comments.filter((c) => commentable!.get(c.path)) : []
    if (verified.length && verified.length < comments.length) {
      try {
        const r = await octo.rest.pulls.createReview({
          owner,
          repo,
          pull_number: prNumber,
          commit_id: commitId,
          event,
          body: reviewBody,
          comments: verified,
        })
        result.reviewId = r.data.id
        result.inlineFellBack = false
        result.inlineDropped = comments.length - verified.length
        await dismissStale()
        return result
      } catch (e3: any) {
        // Another positioning 422 falls through to the event-only review; any
        // other failure is recorded even if that review then succeeds.
        if (!isPositioningError(e3)) result.postError = describeError(e3)
      }
    }
    try {
      const r = await octo.rest.pulls.createReview({
        owner,
        repo,
        pull_number: prNumber,
        commit_id: commitId,
        event,
        body: reviewBody,
      })
      result.reviewId = r.data.id
      await dismissStale()
    } catch (e2: any) {
      // The replacement review did not land: keep the earlier block.
      // Summary comment already landed; don't fail CI on a review-post error.
      result.postError = describeError(e2)
    }
  }
  return result
}
