import { Octokit } from "@octokit/rest"
import { promises as fs } from "node:fs"
import { type VerdictEnvelope, VCS_EVENT, reviewIncomplete } from "./verdict"
import {
  commentableLines,
  inlineComments,
  inlineEligible,
  postedFindingIds,
  postingPolicy,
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
  /** True when a clean run under `silentWhenClean` posted no review (and no
   *  summary, unless one from an earlier run needed replacing). Implies `reviewSkipped`. */
  silent?: boolean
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
 *  the manifest was not older than the changed files. An `--all-projects`
 *  envelope merges `summary.degraded` and `staleManifest` with "any project" and
 *  concatenates `scope.unverified`, so a merged run has a capability only when
 *  every project's run had it (the intersection). */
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

/** Headline of a review this bot posted (see verdictHeadline). */
const BOT_REVIEW_RE = /(Approved|Reviewed with comments|Changes requested)\b.*\((trivial|lite|full) tier/
/** Hidden marker in the body of every review this bot posts; reviews of a
 *  dbt project below the repository root also name it (`project=<dir>`,
 *  URI-encoded so a directory with spaces stays one token). An `--all-projects`
 *  review names every project it covers (`projects=<dir>,<dir>`, each
 *  URI-component-encoded, "." for the repository root). A blocking review also
 *  lists the capabilities of the run that posted it (`caps=<a,b,...>`,
 *  comma-separated `RunCapability` names, possibly empty), after the project
 *  field, e.g. `<!-- altimate-code-review:verdict project=dbt caps=manifest,fresh -->`.
 *  A marker without `caps=` reads as every capability (the strictest). */
const BOT_REVIEW_MARKER_RE = /<!-- altimate-code-review:verdict(?: project=(\S+)| projects=(\S+))?(?: caps=([a-z,]*))? -->/

function botReviewMarker(
  projectRoot: string | undefined,
  coveredProjects: string[] | undefined,
  caps?: Set<RunCapability>,
): string {
  const project = coveredProjects?.length
    ? ` projects=${coveredProjects.map((r) => encodeURIComponent(r || ".")).join(",")}`
    : projectRoot
      ? ` project=${encodeURI(projectRoot)}`
      : ""
  const capField = caps ? ` caps=${ALL_CAPABILITIES.filter((c) => caps.has(c)).join(",")}` : ""
  return `<!-- altimate-code-review:verdict${project}${capField} -->`
}

/** Capabilities recorded in a review's marker; every capability when none is recorded. */
export function markerCapabilities(body: string): Set<string> {
  const field = BOT_REVIEW_MARKER_RE.exec(body)?.[3]
  return new Set(field === undefined ? ALL_CAPABILITIES : field.split(",").filter(Boolean))
}

function markerProjects(encoded: string): string[] {
  return encoded.split(",").map((e) => {
    let r = e
    try {
      r = decodeURIComponent(e)
    } catch {
      /* keep as written */
    }
    return r === "." ? "" : r
  })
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

/** A review this bot posted for the projects this run covers. The author must
 *  be a bot (GitHub App / `github-actions[bot]`) or the token's own login: a
 *  human review that quotes the bot's body, marker included, is never the bot's.
 *  The marker then scopes it to projects, so in a monorepo one project's run
 *  never touches another project's review: it is this run's only when every
 *  project it names is in `covered` (one project's root, or every project an
 *  `--all-projects` run covers). A bot review without the marker (posted
 *  before it existed) may belong to any project, so only a run that covers the
 *  whole repository (`wholeRepo`) counts it, and only for the repeated-headline
 *  skip: no run dismisses it (see `staleBlocking`). */
function isBotReview(r: ReviewLike, covered: Set<string>, wholeRepo: boolean, selfLogin: string | undefined): boolean {
  const body = r.body ?? ""
  if (!BOT_REVIEW_RE.test(body)) return false
  const byBot = r.user?.type === "Bot" || (!!selfLogin && r.user?.login === selfLogin)
  if (!byBot) return false
  const marker = BOT_REVIEW_MARKER_RE.exec(body)
  if (!marker) return wholeRepo
  const named = marker[2] !== undefined ? markerProjects(marker[2]) : [markerProject(marker[1])]
  return named.every((p) => covered.has(p))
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
  const projectRoot = env.scope?.projectRoot || undefined
  const coveredProjects = env.scope?.coveredProjects
  const covered = new Set(coveredProjects?.length ? coveredProjects : [projectRoot ?? ""])
  // The whole repository: the root project, or an `--all-projects` run, whose
  // `coveredProjects` lists every dbt project discovered at the head.
  const wholeRepo = !!coveredProjects?.length || !projectRoot

  // 1. Read what is already on the PR. Rerun dedup: a finding already
  //    commented inline (same fingerprint, which ignores line numbers) is not
  //    posted again on the next push.
  let reviewComments: Array<{ body?: string | null; user?: { login?: string } | null }> = []
  let reviews: Array<{ id: number; body?: string | null; state?: string; user?: { type?: string; login?: string } | null }> = []
  try {
    const [listedComments, listed] = await Promise.all([
      octo.paginate(octo.rest.pulls.listReviewComments, { owner, repo, pull_number: prNumber, per_page: 100 }),
      octo.paginate(octo.rest.pulls.listReviews, { owner, repo, pull_number: prNumber, per_page: 100 }),
    ])
    reviewComments = listedComments
    reviews = listed
  } catch {
    /* listing failed: post everything rather than nothing */
  }
  // Only this bot's own comments count: a marker anyone else posts (or quotes)
  // must not suppress a finding. Unknown bot login: dedup nothing.
  const postedBy = (login: string | undefined) =>
    postedFindingIds(reviewComments.filter((c) => !!login && c.user?.login === login).map((c) => c.body))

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

  // 2. Upsert the summary comment (dedup by marker). Paginate ALL comments —
  //    on a busy PR the prior marker comment can be past the first page, and
  //    missing it would post a duplicate summary on every rerun. A silent clean
  //    run posts nothing, but still overwrites an earlier summary so it does
  //    not keep showing findings that are gone.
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
  let posted = postedBy(selfLogin)
  const summary = renderSummary(env, { alreadyPosted: posted, commentable })
  const silent = summary === ""
  const priorBody = silent ? renderSummary(env, { alreadyPosted: posted, commentable, allowSilent: false }) : summary
  let upserted: { data: { id: number; user?: { login?: string } | null } } | undefined
  for (const c of candidates) {
    try {
      upserted = await octo.rest.issues.updateComment({ owner, repo, comment_id: c.id, body: priorBody })
      break
    } catch (e: any) {
      // A comment this token may not edit after all (403) or one deleted
      // meanwhile (404): try the next candidate, else create a new summary.
      const status = statusOf(e)
      if (status !== 403 && status !== 404) throw e
    }
  }
  if (!upserted && !silent)
    upserted = await octo.rest.issues.createComment({ owner, repo, issue_number: prNumber, body: summary })
  if (upserted) result.summaryCommentId = upserted.data.id
  // The account this token posts as: the summary comment's author.
  const botLogin = upserted?.data.user?.login ?? selfLogin
  // A new summary's author can name the account only after it is written; when
  // that changes which findings count as already posted, re-render the summary
  // so its inline pointers match the inline comments this run posts.
  if (upserted && botLogin !== selfLogin) {
    const own = postedBy(botLogin)
    if (own.size !== posted.size || [...own].some((id) => !posted.has(id))) {
      posted = own
      try {
        const body = renderSummary(env, { alreadyPosted: posted, commentable })
        await octo.rest.issues.updateComment({ owner, repo, comment_id: upserted.data.id, body })
      } catch {
        /* the summary as first written still records the verdict */
      }
    }
  }

  // Reviews are listed oldest first; only this bot's own reviews count. When
  // the summary author is unknown, ask the API (only needed for a marked
  // review by a non-bot author), match on bot authorship alone for dismissal,
  // and never skip (no own-review headline to compare).
  const needsLogin =
    !botLogin && reviews.some((r) => r.user?.type !== "Bot" && BOT_REVIEW_MARKER_RE.test(r.body ?? ""))
  // Needed only when a marked review has a non-bot author (a personal token
  // posts as a User); a failed lookup leaves only Bot-authored reviews as ours.
  const reviewerLogin = botLogin ?? (needsLogin ? await authenticatedLogin(octo).catch(() => undefined) : undefined)
  const botReviews = reviews.filter(
    (r) => isBotReview(r, covered, wholeRepo, reviewerLogin) && (!botLogin || r.user?.login === botLogin),
  )
  const lastBotHeadline = botLogin ? botReviews.at(-1)?.body?.replace(BOT_REVIEW_MARKER_RE, "").trim() : undefined
  // Which project an unmarked (pre-marker) block was for is unknown, so none
  // is dismissed automatically, not even by a whole-repository run: it is
  // dismissed by hand once.
  const staleBlocking = botReviews
    .filter((r) => r.state === "CHANGES_REQUESTED" && BOT_REVIEW_MARKER_RE.test(r.body ?? ""))
    .map((r) => ({ id: r.id, body: r.body ?? "" }))

  // 3. Post a review. `env.verdict` arrives already mode-gated from
  //    buildEnvelope (comment mode softened REQUEST_CHANGES → COMMENT upstream);
  //    this map only translates verdict → GitHub event. APPROVE always maps to a
  //    COMMENT event — the bot must never submit a formal GitHub approval.
  const event = VCS_EVENT[env.verdict]
  const headline = verdictHeadline(env)
  const caps = runCapabilities(env)
  const reviewBody = `${headline}\n\n${botReviewMarker(projectRoot, coveredProjects, event === "REQUEST_CHANGES" ? caps : undefined)}`
  const { comments } = inlineComments(env, posted, commentable)
  const posting = postingPolicy(env)
  result.inlineSkippedAsPosted = env.findings.filter(
    (f) => inlineEligible(f, posting, commentable) && posted.has(f.id),
  ).length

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
    // A push while this run was posting leaves an unreviewed head: re-read it just before dismissing.
    let headNow: string | undefined
    let mergeNow: string | null | undefined
    try {
      const pr = (await octo.rest.pulls.get({ owner, repo, pull_number: prNumber })).data
      headNow = pr.head.sha
      mergeNow = pr.merge_commit_sha
    } catch {
      return
    }
    if (!reviewedPrHead(env.scope, headNow, mergeNow)) return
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

  // A silent clean run adds no review: the check status records the run.
  if (silent) {
    result.silent = true
    result.reviewSkipped = true
    await dismissStale()
    return result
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

  // The summary listed inline findings as one-line pointers; when inline comments are
  // dropped, rewrite it with every finding in full so none loses its body.
  const rewriteSummaryInFull = async () => {
    if (!comments.length || result.summaryCommentId === undefined) return
    try {
      const body = renderSummary(env, { alreadyPosted: posted, inline: false, allowSilent: false })
      await octo.rest.issues.updateComment({ owner, repo, comment_id: result.summaryCommentId, body })
    } catch {
      /* the review still records the verdict */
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
        await rewriteSummaryInFull()
        await dismissStale()
        return result
      } catch (e3: any) {
        // Another positioning 422 falls through to the event-only review; any
        // other failure is recorded even if that review then succeeds.
        if (!isPositioningError(e3)) result.postError = describeError(e3)
      }
    }
    await rewriteSummaryInFull()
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
