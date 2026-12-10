import { Octokit } from "@octokit/rest"
import { promises as fs } from "node:fs"
import { type VerdictEnvelope, VCS_EVENT, reviewIncomplete } from "./verdict"
import {
  commentableLines,
  inlineComments,
  inlineEligible,
  aiThreadTargets,
  commentRange,
  LEGACY_SUMMARY,
  markerProject,
  postedFindingIds,
  postingPolicy,
  renderSummary,
  replyBody,
  summaryProject,
  type ThreadRange,
  verdictHeadline,
} from "./format"
import { reportFailure } from "./failure"

/**
 * Post a verdict envelope to a GitHub pull request: an upserted summary comment
 * (deduped by the review marker, one per dbt project, so re-reviews update in place) plus a single
 * batched review with inline comments. The review event is never a formal
 * GitHub APPROVE (a bot approval could satisfy branch protection): an APPROVE
 * verdict posts COMMENT. In `comment` mode REQUEST_CHANGES is softened to
 * COMMENT upstream; in `gate` mode it maps through as a blocking review. No
 * review is ever dismissed or replaced.
 *
 * A clean run under `silentWhenClean` posts nothing, unless an earlier summary
 * needs replacing, or a request for changes from this tool may still stand
 * (its own latest decisive review requested changes, or the reviews could not
 * be read): the summary then says so. That check only changes the summary,
 * never the verdict, the review event or the exit code.
 *
 * Self-contained (uses GITHUB_TOKEN) so it works from CI without the GitHub App
 * flow. Defensive: inline comments outside the diff fall back to an event-only
 * review rather than failing the job. GitHub API error text never reaches the
 * PR or the result: failures carry fixed text, and the detail goes to the job
 * log through `reportFailure`.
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
  /** True when a summary comment was created or updated by this run. */
  summaryWritten?: boolean
  /** True when this run created the summary comment rather than updating an existing one. */
  summaryCreated?: boolean
  reviewId?: number
  /** The review event posted. */
  event?: "COMMENT" | "REQUEST_CHANGES"
  /** True when every inline comment was dropped after a 422 positioning error
   *  (the review was posted without them; the summary lists them in full). */
  inlineFellBack: boolean
  /** Inline comments dropped after a positioning 422 when the retry with only
   *  the comments on files with a known patch succeeded (the summary lists the
   *  dropped findings in full). */
  inlineDropped?: number
  /** Fixed text when the review event could not be posted for a
   *  non-positioning reason; the error itself is in the job log. */
  postError?: string
  /** Inline comments not re-posted because the same finding is already on the PR. */
  inlineSkippedAsPosted?: number
  /** Inline findings posted as a reply in the thread of an earlier AI comment next to them. */
  inlineReplied?: number
  /** True when no review was submitted: nothing new inline, the verdict is not
   *  blocking, and this bot's latest review already carries the same headline
   *  (the summary comment was updated). */
  reviewSkipped?: boolean
  /** True when a clean run under `silentWhenClean` posted no review (and no
   *  summary, unless one from an earlier run needed replacing, or the run created its project's
   *  first summary next to an older release's bare-marker summary). Implies `reviewSkipped`. */
  silent?: boolean
  /** True when this tool's own latest decisive review on the PR requested
   *  changes, so that request still stands; the summary says so. */
  ownBlockStands?: boolean
  /** True when the PR's reviews could not be read, so whether an earlier
   *  request for changes stands is unknown; the summary says so. */
  reviewsUnread?: boolean
}

/** Only a 422 that is actually about line POSITIONING justifies silently
 *  dropping inline comments. A generic 422 (and any other status) is a real
 *  error and must be reported, not masqueraded as "lines outside diff". */
function isPositioningError(e: any): boolean {
  const status = e?.status ?? e?.response?.status
  const detail = `${e?.message ?? ""} ${JSON.stringify(e?.response?.data?.errors ?? e?.errors ?? "")}`.toLowerCase()
  return status === 422 && /(position|\bline\b|diff|commit)/.test(detail)
}

/** Headline of a review this tool posted (see verdictHeadline): the marker a
 *  review must carry, besides the bot's own login, to count as this tool's. */
const BOT_REVIEW_RE = /(Approved|Reviewed with comments|Changes requested)\b.*\((trivial|lite|full) tier/

const statusOf = (e: any): number | undefined => e?.status ?? e?.response?.status

/** Record a GitHub API failure: masked detail to the job log, fixed text back. */
function postFailure(check: string, e: unknown): string {
  const status = statusOf(e)
  return reportFailure("post_failed", { check, ...(status ? { code: String(status) } : {}) }, e).message
}

/** Wait before retrying a transient `/user` failure, so a 429 or a brief 5xx can clear. */
const SELF_RETRY_DELAY_MS = 1000

/** The account Actions' own `GITHUB_TOKEN` posts as. */
const ACTIONS_BOT_LOGIN = "github-actions[bot]"

/** The token's own login, or `undefined` for a token that cannot read `/user`
 *  (an app or Actions token). A transient failure is retried once, then thrown. */
async function authenticatedLogin(octo: Octokit): Promise<string | undefined> {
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

type ListedReview = { id: number; body?: string | null; state?: string; user?: { login?: string } | null }
type ListedComment = {
  id?: number
  body?: string | null
  user?: { login?: string } | null
  line?: number | null
  start_line?: number | null
  path?: string
  in_reply_to_id?: number
}

/** What this tool already has on the PR, read from content its own account posted (its inline
 *  comments and its replies in their threads; `shown`: those GitHub still shows on the diff). */
function ownState(login: string | undefined, reviewComments: ListedComment[], reviews: ListedReview[]) {
  if (!login)
    return {
      posted: new Set<string>(),
      outdated: new Set<string>(),
      shown: [],
      ranges: new Map<string, ThreadRange>(),
      lastHeadline: undefined,
      blockStands: false,
    }
  // Only this bot's own comments count: a marker anyone else posts (or quotes)
  // must not suppress a finding. An outdated comment (GitHub reports no `line` once a later
  // commit moved or removed it) no longer shows on the diff: its finding is posted again.
  const shown = reviewComments.filter((c) => c.user?.login === login && c.line !== null)
  const posted = postedFindingIds(shown.map((c) => c.body))
  // The thread lines each reply's lead finding shows on (a reply reports its thread's), for the
  // summary pointers. Only replies: a new comment's pointer is its finding's own line (GitHub
  // reports a multi-line suggestion's comment on its last line). Only the lead (its marker comes
  // first): a folded finding keeps its own location, which may be on another file.
  const ranges = new Map<string, ThreadRange>()
  for (const c of shown) {
    const [lead] = postedFindingIds([c.body])
    const range = commentRange(c)
    if (lead && range && c.in_reply_to_id) ranges.set(lead, range)
  }
  // Still on the PR, so still counted toward the inline budget.
  const outdated = postedFindingIds(
    reviewComments.filter((c) => c.user?.login === login && c.line === null).map((c) => c.body),
  )
  // Reviews are listed oldest first; only this bot's own marked reviews count.
  const mine = reviews.filter((r) => r.user?.login === login && BOT_REVIEW_RE.test(r.body ?? ""))
  // A reviewer's latest approve or request-changes review is their standing
  // decision; a COMMENT review does not change it, a dismissal ends it.
  const decisive = mine.filter((r) => r.state === "APPROVED" || r.state === "CHANGES_REQUESTED" || r.state === "DISMISSED")
  return {
    posted,
    outdated,
    shown,
    ranges,
    lastHeadline: mine.at(-1)?.body?.trim(),
    blockStands: decisive.at(-1)?.state === "CHANGES_REQUESTED",
  }
}

/** Each review thread on the PR, whether resolved, and the database id of its first comment. */
const REVIEW_THREADS_QUERY = `query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { isResolved comments(first: 1) { nodes { databaseId } } }
      }
    }
  }
}`

type ThreadPage = {
  repository?: {
    pullRequest?: {
      reviewThreads?: {
        pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }
        nodes?: Array<{ isResolved?: boolean; comments?: { nodes?: Array<{ databaseId?: number | null } | null> } } | null>
      }
    }
  }
}

/** Most pages of review threads read (100 threads each). */
export const MAX_THREAD_PAGES = 50

/** The ids of the comments that start a review thread no one resolved. REST does not report
 *  resolution, so this reads GraphQL. Undefined when the threads cannot be read. Past
 *  MAX_THREAD_PAGES, or when a page repeats its cursor, reading stops: the threads not read are
 *  left out, so they take no reply. */
async function unresolvedThreadRoots(
  octo: Octokit,
  owner: string,
  repo: string,
  number: number,
): Promise<Set<number> | undefined> {
  const out = new Set<number>()
  const seen = new Set<string>()
  try {
    let cursor: string | null = null
    for (let pages = 0; ; pages++) {
      if (pages === MAX_THREAD_PAGES) {
        postFailure("graphql.reviewThreads", new Error(`stopped after ${MAX_THREAD_PAGES} pages of review threads`))
        break
      }
      const page: ThreadPage = await octo.graphql<ThreadPage>(REVIEW_THREADS_QUERY, { owner, repo, number, cursor })
      const threads = page.repository?.pullRequest?.reviewThreads
      if (!threads) throw new Error("no review threads in the response")
      for (const t of threads.nodes ?? []) {
        const id = t?.comments?.nodes?.[0]?.databaseId
        if (t && t.isResolved === false && typeof id === "number") out.add(id)
      }
      cursor = threads.pageInfo?.hasNextPage ? (threads.pageInfo.endCursor ?? null) : null
      if (!cursor) break
      if (seen.has(cursor)) {
        postFailure("graphql.reviewThreads", new Error("review thread cursor repeated"))
        break
      }
      seen.add(cursor)
    }
  } catch (e) {
    postFailure("graphql.reviewThreads", e)
    return undefined
  }
  return out
}

const BLOCK_STANDS =
  "An earlier request for changes from this tool on this pull request is still in place (with several dbt projects in the repository, it may belong to another project); " +
  "this tool never dismisses or replaces a review. " +
  "A maintainer can dismiss it once the findings are resolved."
const BLOCK_STANDS_CLEAN = " This run found nothing blocking."
const BLOCK_MAY_STAND =
  "A request for changes carrying this tool's marker, from an account this run cannot confirm as its own, is in place on this pull request; " +
  "if this tool posted it, it still stands. This tool never dismisses or replaces a review. " +
  "Set `ALTIMATE_REVIEW_BOT_LOGIN` to the account this tool posts as; a maintainer can dismiss the request once the findings are resolved."
export const OLDER_SUMMARY_NOTE =
  "A summary above from a previous version of this tool may be outdated for this project; it can be deleted once each project has posted its own summary."
const REVIEWS_UNREAD =
  "Earlier reviews on this PR could not be read, so an earlier request for changes from this tool may still be in place. " +
  "A maintainer can dismiss it once the findings are resolved."

export async function postGitHubReview(
  env: VerdictEnvelope,
  target: GitHubTarget,
  octo: Octokit = new Octokit({ auth: target.token }),
): Promise<PostResult> {
  const { owner, repo, prNumber } = target
  const result: PostResult = { inlineFellBack: false }

  // 1. Read what is on the PR. Paginate ALL comments: on a busy PR the prior
  //    marker comment can be past the first page, and missing it would post a
  //    duplicate summary on every rerun. Without the comment list nothing can
  //    be upserted safely, so that failure fails the post (with fixed text).
  let existing: Array<ListedComment & { id: number }>
  try {
    existing = await octo.paginate(octo.rest.issues.listComments, { owner, repo, issue_number: prNumber, per_page: 100 })
  } catch (e) {
    throw new Error(postFailure("issues.listComments", e))
  }
  // A listing that fails posts everything rather than nothing.
  let reviewsUnread = false
  const list = <T>(check: string, fn: any): Promise<T[]> =>
    (octo.paginate(fn, { owner, repo, pull_number: prNumber, per_page: 100 }) as Promise<T[]>).catch((e: unknown) => {
      postFailure(check, e)
      if (check === "pulls.listReviews") reviewsUnread = true
      return []
    })
  const [reviewComments, reviews] = await Promise.all([
    list<ListedComment>("pulls.listReviewComments", octo.rest.pulls.listReviewComments),
    list<ListedReview>("pulls.listReviews", octo.rest.pulls.listReviews),
  ])
  // Inline comments only on lines GitHub accepts (inside the PR's diff hunks),
  // and only on files the PR lists. If the file list can't be read, or a file
  // has no `patch` (GitHub omits it for large diffs), post those lines and rely
  // on the 422 fallback.
  let commentable: Map<string, Set<number> | undefined> | undefined
  try {
    const files = await octo.paginate(octo.rest.pulls.listFiles, { owner, repo, pull_number: prNumber, per_page: 100 })
    commentable = new Map(files.map((f) => [f.filename, f.patch ? commentableLines(f.patch) : undefined]))
  } catch (e) {
    postFailure("pulls.listFiles", e)
  }

  // Only content this token's own account posted is ours: anyone can post the
  // markers, and a token with write access may be able to edit a comment
  // another account posted, so the account is decided before writing:
  // `ALTIMATE_REVIEW_BOT_LOGIN` when set, else the `/user` login (a PAT), else
  // `github-actions[bot]` for a token in Actions that cannot read `/user`. A
  // transient `/user` failure is retried once, then fails the post. With no
  // known account (an app token outside Actions without the override) nothing
  // on the PR is adopted as ours before this run writes; the summary it writes
  // then names the account. With no marker comment at all there is no summary
  // to adopt, so `/user` is not read and the account is learned from the
  // summary this run writes.
  // Every summary of this tool counts toward learning the account; only one keyed on this
  // run's project is adopted and updated, so each dbt project reviewed on its own keeps its own
  // summary. A root or `--all-projects` run falls back to an older release's bare summary, which
  // its first write rekeys; a subproject run never takes one over.
  const project = summaryProject(env)
  const markers = existing.filter((c) => markerProject(c.body) !== undefined)
  const legacy = markers.filter((c) => markerProject(c.body) === LEGACY_SUMMARY)
  const sameProject = [...markers.filter((c) => markerProject(c.body) === project), ...(project === "" ? legacy : [])]
  let selfLogin = target.botLogin
  // The Actions fallback is a guess: an app token in Actions posts as the app, not as
  // `github-actions[bot]`.
  let loginGuessed = false
  if (!selfLogin && markers.length) {
    try {
      const fromUser = await authenticatedLogin(octo)
      selfLogin = fromUser ?? (target.actions ? ACTIONS_BOT_LOGIN : undefined)
      loginGuessed = !fromUser && !!selfLogin
    } catch (e) {
      throw new Error(postFailure("users.getAuthenticated", e))
    }
  }
  let own = ownState(selfLogin, reviewComments, reviews)
  // With a guessed account, a marked request for changes standing from another account may be
  // this tool's own: the run is never silent and says so.
  const blockMayStand =
    loginGuessed &&
    [...new Set(reviews.map((r) => r.user?.login).filter((l): l is string => !!l && l !== selfLogin))].some(
      (login) => ownState(login, [], reviews).blockStands,
    )

  // 2. Whether a request for changes from this tool may still stand. It only
  //    decides whether the run may be silent and what the summary says.
  const complete = !reviewIncomplete(env)
  const priorBlockNote = () =>
    reviewsUnread
      ? REVIEWS_UNREAD
      : own.blockStands && VCS_EVENT[env.verdict] !== "REQUEST_CHANGES"
        ? BLOCK_STANDS + (complete && env.verdict === "APPROVE" ? BLOCK_STANDS_CLEAN : "")
        : blockMayStand && VCS_EVENT[env.verdict] !== "REQUEST_CHANGES"
          ? BLOCK_MAY_STAND
          : undefined
  // Lead findings this run posted as a reply in an earlier comment's thread, mapped to that thread's lines.
  const threadRange = new Map<string, ThreadRange>()
  // Set below, once the run's own summaries are known; `render(true)` is "" either way.
  let olderSummary = false
  const render = (
    allowSilent: boolean,
    extra: { commentable?: typeof commentable; inline?: boolean; onPr?: Set<string> } = {},
  ) =>
    renderSummary(env, {
      alreadyPosted: own.posted,
      outdated: own.outdated,
      commentable: extra.commentable ?? commentable,
      inline: extra.inline,
      onPr: extra.onPr,
      allowSilent,
      priorBlockNote: priorBlockNote(),
      threadRange: new Map([...own.ranges, ...threadRange]),
      olderSummaryNote: olderSummary ? OLDER_SUMMARY_NOTE : undefined,
    })
  // Silent only when nothing of ours can be standing: with an unknown account
  // and a marked review on the PR, the run posts so the account becomes known.
  const ownUnknown = !selfLogin && reviews.some((r) => BOT_REVIEW_RE.test(r.body ?? ""))
  // 3. Upsert the summary comment. A silent clean run still overwrites an
  //    earlier summary so it does not keep showing findings that are gone.
  const candidates = selfLogin ? sameProject.filter((c) => c.user?.login === selfLogin) : []
  // A guessed account that owns none of the marked summaries: one of them may be this tool's
  // under its real account, so a clean run writes a new summary instead of leaving it standing.
  // For a subproject an older release's bare summary from another account counts too, though
  // it is never adopted.
  const mayBeOurs = project === "" ? sameProject : [...sameProject, ...legacy.filter((c) => c.user?.login !== selfLogin)]
  const guessMissed = loginGuessed && mayBeOurs.length > 0 && candidates.length === 0
  const silent =
    render(true) === "" && !own.blockStands && !ownUnknown && !reviewsUnread && !blockMayStand && !guessMissed
  // Earlier versions wrote every summary under the bare marker, which this one never writes: a
  // bare summary is an older release's, maybe for this subproject, and is not adopted here. A
  // subproject run that creates its first summary next to one says the older summary may be
  // stale; a clean run writes that summary (no review) for the note alone. The older one is not
  // touched: another project may own it. Under a guessed account any bare summary may be this
  // tool's under its real account.
  olderSummary =
    project !== "" &&
    candidates.length === 0 &&
    !!selfLogin &&
    legacy.some((c) => loginGuessed || c.user?.login === selfLogin)
  // Until this run's inline comments have landed, the summary carries their findings in full:
  // pointers only for comments already on the PR. Switched to pointers once the review lands.
  const firstPass = () => render(false, { onPr: new Set(own.posted) })
  let summary = firstPass()
  let botLogin = selfLogin
  const writeSummary = async (body: string) => {
    let upserted: { data: { id: number; user?: { login?: string } | null } } | undefined
    try {
      if (result.summaryCommentId !== undefined) {
        upserted = await octo.rest.issues.updateComment({ owner, repo, comment_id: result.summaryCommentId, body })
      } else {
        for (const c of candidates) {
          try {
            upserted = await octo.rest.issues.updateComment({ owner, repo, comment_id: c.id, body })
            break
          } catch (e: any) {
            // A comment this token may not edit after all (403) or one deleted
            // meanwhile (404): try the next candidate, else create a new summary.
            const status = statusOf(e)
            if (status !== 403 && status !== 404) throw e
          }
        }
        if (!upserted) {
          upserted = await octo.rest.issues.createComment({ owner, repo, issue_number: prNumber, body })
          result.summaryCreated = true
        }
      }
    } catch (e) {
      throw new Error(postFailure("issues.upsertComment", e))
    }
    result.summaryCommentId = upserted.data.id
    result.summaryWritten = true
    // An unknown or guessed account is replaced by the author of the summary this run wrote.
    if (!selfLogin || loginGuessed) botLogin = upserted.data.user?.login ?? botLogin
  }
  if (!silent || candidates.length || olderSummary) await writeSummary(summary)
  if (botLogin && botLogin !== selfLogin) {
    // The account became known (or the guess was corrected) from the comment this run wrote:
    // read what it already has on the PR, and re-render the summary if that changes it. That
    // second write failing does not stop the review: the first summary stands.
    own = ownState(botLogin, reviewComments, reviews)
    // An account unknown until now may own an older bare summary: the same rule as above.
    if (!selfLogin)
      olderSummary = project !== "" && candidates.length === 0 && legacy.some((c) => c.user?.login === botLogin)
    const again = firstPass()
    if (again !== summary) {
      try {
        await writeSummary(again)
        summary = again
      } catch (e) {
        result.postError = e instanceof Error ? e.message : String(e)
      }
    }
  }

  if (silent) {
    // A silent clean run adds no review: the check status records the run.
    result.silent = true
    result.reviewSkipped = true
    return result
  }

  // 4. Post a review. `env.verdict` arrives already mode-gated from
  //    buildEnvelope; VCS_EVENT translates verdict → GitHub event. APPROVE
  //    always maps to a COMMENT event.
  const event: PostResult["event"] = VCS_EVENT[env.verdict]
  const reviewBody = verdictHeadline(env)
  if (own.blockStands) result.ownBlockStands = true
  if (reviewsUnread) result.reviewsUnread = true

  const plan = inlineComments(env, own.posted, commentable, own.outdated)
  const foldedNow = plan.folded
  const withFolded = (f: (typeof plan.posted)[number]) => [f, ...foldedNow.filter((x) => x.groupedInto === f.id)]
  const posting = postingPolicy(env)
  result.inlineSkippedAsPosted = env.findings.filter(
    (f) => inlineEligible(f, posting, commentable) && own.posted.has(f.id),
  ).length

  // Rewrite the summary after inline comments landed or were dropped, so every finding
  // that is not on the PR as a comment is listed there in full.
  // A failed rewrite is reported (`postError`); the summary then still lists every finding of
  // this run in full, so none loses its text.
  const rewriteSummary = async (extra: Parameters<typeof render>[1]) => {
    if (result.summaryCommentId === undefined) return
    const body = render(false, extra)
    if (body === summary) return
    try {
      await writeSummary(body)
      summary = body
    } catch (e) {
      result.postError ??= e instanceof Error ? e.message : String(e)
    }
  }

  // An AI finding next to an earlier AI comment of the same category (reworded, moved, or a
  // related problem) is posted as a reply in that comment's thread, not as a new thread. A reply
  // counts toward the inline budget like a comment. A reply that fails is posted as a normal
  // inline comment instead. A thread a maintainer resolved takes no reply; when the threads'
  // state cannot be read, none does.
  let threads = aiThreadTargets(env, own.shown, plan.posted)
  if (threads.size) {
    const open = await unresolvedThreadRoots(octo, owner, repo, prNumber)
    const shownOpen = own.shown.filter((c) => typeof c.id === "number" && open?.has(c.id))
    threads = open ? aiThreadTargets(env, shownOpen, plan.posted) : new Map()
  }
  // What is on the PR as a comment or a reply: the summary's pointers are built from it, never
  // from a new plan, so a finding that did not land is listed in full.
  const landed = new Set(own.posted)
  const comments: typeof plan.comments = []
  const postedNow: typeof plan.posted = []
  for (const [i, f] of plan.posted.entries()) {
    const thread = threads.get(f.id)
    if (thread) {
      const members = withFolded(f)
      try {
        await octo.rest.pulls.createReplyForReviewComment({
          owner,
          repo,
          pull_number: prNumber,
          comment_id: thread.commentId,
          body: replyBody(f, thread, members.slice(1)),
        })
        for (const x of members) landed.add(x.id)
        threadRange.set(f.id, { start: thread.start, line: thread.line })
        result.inlineReplied = (result.inlineReplied ?? 0) + 1
        continue
      } catch (e) {
        postFailure("pulls.createReplyForReviewComment", e)
      }
    }
    comments.push(plan.comments[i])
    postedNow.push(f)
  }
  /** `landed` plus the given new comments' findings and the findings folded into them. */
  const landedWith = (posted: typeof plan.posted) =>
    new Set([...landed, ...posted.flatMap(withFolded).map((x) => x.id)])

  // Nothing new inline, not blocking, and this bot's latest review already says
  // the same thing: the updated summary comment covers it; another identical
  // timeline entry per push is noise. A blocking verdict always posts, and a
  // changed headline (e.g. after "Changes requested") posts a new review.
  if (!comments.length && event === "COMMENT" && own.lastHeadline === reviewBody) {
    result.reviewSkipped = true
    // Replies landed: their findings become pointers in the summary.
    if (threadRange.size) await rewriteSummary({ onPr: landed })
    return result
  }

  // Anchor inline comments to the PR head commit. Without commit_id, GitHub's
  // line-positioning is fragile and can 422 even on valid lines.
  let commitId: string | undefined
  try {
    const pr = await octo.rest.pulls.get({ owner, repo, pull_number: prNumber })
    commitId = pr.data.head.sha
  } catch {
    /* fall back to default head resolution */
  }

  const create = (ev: "COMMENT" | "REQUEST_CHANGES", withComments?: typeof comments) =>
    octo.rest.pulls.createReview({
      owner,
      repo,
      pull_number: prNumber,
      commit_id: commitId,
      event: ev,
      body: reviewBody,
      comments: withComments?.length ? withComments : undefined,
    })
  try {
    const r = await create(event, comments)
    result.reviewId = r.data.id
    result.event = event
    // The inline comments landed: their findings become pointers in the summary.
    if (comments.length || threadRange.size) await rewriteSummary({ onPr: landedWith(postedNow) })
    return result
  } catch (e: any) {
    const isPositioning = isPositioningError(e)
    // Only a line-positioning error (422 Unprocessable) justifies dropping the
    // inline comments — anchoring outside the diff hunk. Other errors (auth,
    // can't-approve-own-PR, 5xx) should NOT masquerade as "lines outside diff",
    // so we still retry event-only but record the failure.
    result.inlineFellBack = isPositioning
    if (isPositioning) postFailure("pulls.createReview", e)
    else result.postError = postFailure("pulls.createReview", e)
    // Lines on files without a known hunk (no `patch`) are the likely cause of a
    // positioning 422: retry once with only the comments on verified files
    // before dropping every inline comment.
    const verified = isPositioning && commentable ? comments.filter((c) => commentable!.get(c.path)) : []
    if (verified.length && verified.length < comments.length) {
      try {
        const r = await create(event, verified)
        result.reviewId = r.data.id
        result.event = event
        result.inlineFellBack = false
        result.inlineDropped = comments.length - verified.length
        // Only the comments that landed (with the findings folded into them), the replies and
        // earlier comments are pointers; every dropped finding renders in full in the summary.
        const landedNow = postedNow.filter((_, i) => commentable!.get(comments[i].path))
        await rewriteSummary({ onPr: landedWith(landedNow) })
        return result
      } catch (e3: any) {
        // Another positioning 422 falls through to the event-only review; any
        // other failure is recorded even if that review then succeeds.
        if (isPositioningError(e3)) postFailure("pulls.createReview", e3)
        else result.postError = postFailure("pulls.createReview", e3)
      }
    }
    // With this run's inline comments gone, only the replies that landed and earlier comments
    // are pointers; every other finding renders in full so none loses its body.
    if (comments.length || threadRange.size) await rewriteSummary({ onPr: landed })
    try {
      const r = await create(event)
      result.reviewId = r.data.id
      result.event = event
    } catch (e2: any) {
      // Summary comment already landed; don't fail CI on a review-post error.
      result.postError = postFailure("pulls.createReview", e2)
    }
  }
  return result
}
