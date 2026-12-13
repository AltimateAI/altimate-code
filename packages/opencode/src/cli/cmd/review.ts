import { promises as fs } from "node:fs"
import { UI } from "../ui"
import { cmd } from "./cmd"
import { bootstrap } from "../bootstrap"
import { CliError } from "../effect-cmd"
import { Installation } from "../../installation"
import { prContextFromEnv, reviewPullRequest } from "../../altimate/review/run"
import { reviewAllProjects } from "../../altimate/review/multi-project"
import { renderSummary } from "../../altimate/review/format"
import { type PostResult, postGitHubReview, resolveGitHubTarget } from "../../altimate/review/post-github"
// altimate_change — review feature telemetry
import { classifyPostOutcome, emitReviewPostOutcome, emitReviewRun } from "../../altimate/review/telemetry"
import type { ReviewMode, VerdictEnvelope } from "../../altimate/review/verdict"
import type { Severity } from "../../altimate/review/finding"

/**
 * `altimate review` — run the dbt PR review locally or in CI.
 *
 * Local:  altimate review                      (working tree vs origin/main)
 * CI:     altimate review --post --mode gate    (posts verdict + gates merge)
 *
 * Shares the exact engine the reviewer agent / dbt_pr_review tool use, so the
 * CLI, the agent, and the GitHub Action can never diverge.
 */
export const ReviewCommand = cmd({
  command: "review",
  describe: "review dbt/SQL changes and emit a signed verdict (APPROVE/COMMENT/REQUEST_CHANGES)",
  builder: (yargs) =>
    yargs
      // Disable yargs' `--no-<option>` auto-negation for this command. Without this,
      // yargs interprets bare `--no-ai` as "set option `ai` to false" — which is
      // NOT a declared option, so the command silently falls into the help path
      // (exit 0, no review runs). With `boolean-negation: false`, `--no-ai` binds
      // to the declared `noAi` boolean flag as authored. B1 fix, Round 18.
      .parserConfiguration({ "boolean-negation": false })
      .option("base", { type: "string", describe: "base git ref (default: the PR target branch from CI, else the remote default branch; always reduced to the merge-base)" })
      .option("head", { type: "string", describe: "head git ref (default: working tree)" })
      .option("manifest", { type: "string", describe: "path to dbt manifest.json (auto-discovered under target/ when omitted)" })
      .option("mode", {
        type: "string",
        choices: ["comment", "gate"] as const,
        describe: "comment = never block; gate = exit non-zero on REQUEST_CHANGES",
      })
      .option("severity", {
        type: "string",
        choices: ["critical", "warning", "suggestion"] as const,
        describe: "minimum severity to surface",
      })
      .option("json", { type: "boolean", default: false, describe: "print the verdict envelope as JSON" })
      .option("output", { type: "string", describe: "write the verdict envelope JSON to this file" })
      .option("post", {
        type: "boolean",
        default: false,
        describe: "post the review to the GitHub PR (uses GITHUB_TOKEN + the Actions event)",
      })
      .option("no-ai", {
        type: "boolean",
        default: false,
        describe: "disable the advisory LLM reviewer lane (no model calls / cost)",
      })
      .option("explain-tier", {
        type: "boolean",
        default: false,
        describe: "emit tierReasons[] in the verdict envelope explaining the tier classification",
      })
      .option("force-tier", {
        type: "string",
        choices: ["trivial", "lite", "full"] as const,
        describe: "[EXPERIMENTAL / bench debug] override the tier classifier — verdict envelope carries tierForced: true",
      })
      .option("ai-model", {
        type: "string",
        describe: "provider/model for the advisory AI lane (default: the configured default model)",
      })
      .option("all-projects", {
        type: "boolean",
        default: false,
        describe:
          "review every dbt project the PR changes (mono-repo; projects as on the base branch) and emit one merged " +
          "verdict / one comment; --manifest then applies only to the project that contains it, or, when it lies " +
          "outside every project, to the project the command runs in (--cwd)",
      })
      .option("cwd", { type: "string", describe: "project directory (default: current dir)" }),
  async handler(args) {
    const cwd = (args.cwd as string) || process.cwd()
    if (args.forceTier) {
      process.stderr.write(
        `⚠️  --force-tier=${args.forceTier} is EXPERIMENTAL (bench / debug only). ` +
          `Classifier bypassed; verdict envelope will carry tierForced: true.\n`,
      )
    }
    await bootstrap(cwd, async () => {
      // altimate_change start — auto-register Altimate Base before the AI lane resolves a
      // provider, mirroring cli/cmd/run.ts. Without this, a fresh install's `altimate review`
      // (including the `--post --mode gate` CI path) fails the AI lane's Provider.defaultModel()
      // silently — no provider was ever registered — and the deterministic verdict ships with
      // zero AI findings and no visible signal. Kept outside the latency timer below.
      {
        const { FreeTier } = await import("../../altimate/free/client")
        const { FreeTierConsent } = await import("../../altimate/free/consent")
        const result = await FreeTier.autoRegisterWithin(undefined, () => void FreeTierConsent.printDisclosureOnceForHeadless(true))
        await FreeTierConsent.printDisclosureOnceForHeadless(result.status === "registered")
      }
      // altimate_change end

      // altimate_change — time the engine only. Output writing and posting happen after this and
      // must not be counted as review latency, nor turn a computed review into a failed one.
      const startedAt = Date.now()
      // PR title/description from the CI event, for the AI lane's intent check.
      const prContext = await prContextFromEnv()
      let env
      try {
        const review = args.allProjects === true ? reviewAllProjects : reviewPullRequest
        env = await review({
          ...prContext,
          aiModel: args.aiModel as string | undefined,
          cwd,
          base: args.base as string | undefined,
          head: args.head as string | undefined,
          manifestPath: args.manifest as string | undefined,
          mode: args.mode as ReviewMode | undefined,
          severityThreshold: args.severity as Severity | undefined,
          // With `boolean-negation: false` above, `--no-ai` binds to `noAi` and
          // the historical `--ai=false` programmatic path stays supported.
          noAi: args.noAi === true || args.ai === false,
          explainTier: args.explainTier === true,
          forceTier: args.forceTier as "trivial" | "lite" | "full" | undefined,
          // Stamp the CLI version into engine.cliVersion so an auditor can
          // reconstruct which policy version generated a stored verdict long
          // after the binary that ran it is gone.
          cliVersion: Installation.VERSION,
        })
      } catch (err) {
        emitReviewRun({ invocation: "cli", durationMs: Date.now() - startedAt, sessionID: "", error: err })
        throw err
      }
      emitReviewRun({ invocation: "cli", durationMs: Date.now() - startedAt, sessionID: "", envelope: env })

      // altimate_change start — publication is its own event: it happens after the review is
      // computed and can partially succeed, so it must not fold into review_run.
      //
      // CONTRACT: exactly one review_post_outcome per COMPLETED review. A review that threw
      // returned above with `review_run: failed` and never reached a publication phase, so the
      // absence of a post event means "the review failed" and never "telemetry was lost".
      //
      // Enforced by a latch plus the finally below rather than by the control flow being
      // obviously exhaustive — it was not. The `not_requested` emit used to sit AFTER the
      // `--output` write and the stdout render, so a bad `--output` path produced a completed
      // review with no post event at all, indistinguishable from a dropped event.
      let postOutcomeEmitted = false
      function emitPostOnce(outcome: Parameters<typeof emitReviewPostOutcome>[0]["outcome"], durationMs: number) {
        if (postOutcomeEmitted) return
        postOutcomeEmitted = true
        emitReviewPostOutcome({ outcome, durationMs, sessionID: "" })
      }

      try {
        // Emitted before anything that can throw, so the no-publication case cannot be lost.
        if (!args.post) emitPostOnce("not_requested", 0)

        if (args.output) await fs.writeFile(args.output as string, JSON.stringify(env, null, 2))

        // Primary output → stdout (pipeable). Diagnostics below → stderr via UI.
        if (args.json) {
          process.stdout.write(JSON.stringify(env, null, 2) + "\n")
        } else {
          // Local output is complete; the size budget applies to the posted comment.
          process.stdout.write(renderSummary(env, { maxChars: Infinity, inline: false, allowSilent: false, terminal: true }) + "\n")
        }

        if (args.post) {
          // Started here, not above: the `not_requested` path reports 0 and never reads these, and
          // capturing them earlier made that hardcoded 0 look like an oversight.
          const postStartedAt = Date.now()
          const postDuration = () => Date.now() - postStartedAt
          let target
          try {
            target = await resolveGitHubTarget()
          } catch (err) {
            // Defensive today — the resolver returns undefined rather than throwing — but the
            // contract should not rest on that staying true. No summary was attempted.
            emitPostOnce("target_unresolved", postDuration())
            throw err
          }
          if (!target) {
            emitPostOnce("target_unresolved", postDuration())
            UI.println(
              "⚠️  --post requested but GITHUB_TOKEN / GITHUB_REPOSITORY / PR number could not be resolved; skipping post.",
            )
          } else {
            let r
            try {
              r = await postGitHubReview(env, target)
            } catch (err) {
              // A throw here means the summary comment itself failed; nothing was published.
              emitPostOnce("summary_failed", postDuration())
              throw err
            }
            emitPostOnce(classifyPostOutcome(r), postDuration())
            const where = `${target.owner}/${target.repo}#${target.prNumber}`
            UI.println(postOutcomeLine(r, where))
          }
        }
      } catch (err) {
        throw publicationError(err, env)
      } finally {
        // Anything that threw between the completed review and the post attempt — a bad
        // `--output` path, a stdout write error. Latched, so a real outcome always wins.
        emitPostOnce("not_attempted", 0)
      }
      // altimate_change end

      const code = reviewExitCode(env)
      if (code) process.exitCode = code
    })
  },
})

/**
 * The error to throw when writing `--output`, printing or posting fails after the review
 * completed. Exit code precedence: 3 (the review hit an internal failure) wins over 1 (the
 * write or post failed), which wins over 2 (gate mode blocks). The error itself is printed.
 */
export function publicationError(err: unknown, env: Pick<VerdictEnvelope, "mode" | "verdict" | "internalFailure">): unknown {
  if (reviewExitCode(env) !== EXIT_INTERNAL_FAILURE) return err
  return new CliError({ message: err instanceof Error ? err.message : String(err), exitCode: EXIT_INTERNAL_FAILURE })
}

/** Exit code when the review hit an internal exception (see `internalFailure`). */
export const EXIT_INTERNAL_FAILURE = 3
/** Exit code in gate mode when the verdict blocks. */
export const EXIT_BLOCKED = 2

/** The process exit code for a completed review: an internal failure fails the
 *  job in every mode (an uncaught exception did, before failures were caught
 *  and reported); gate mode also fails it on a blocking verdict. */
export function reviewExitCode(env: Pick<VerdictEnvelope, "mode" | "verdict" | "internalFailure">): number {
  if (env.internalFailure) return EXIT_INTERNAL_FAILURE
  if (env.mode === "gate" && env.verdict === "REQUEST_CHANGES") return EXIT_BLOCKED
  return 0
}

/** The one line the CLI prints after posting. `postError` is fixed text; the GitHub error itself is in the job log. */
export function postOutcomeLine(r: PostResult, where: string): string {
  if (r.postError)
    return r.reviewId !== undefined
      ? `⚠️  Posted the review to ${where}, but part of the post failed (inline comments or the summary update): ${r.postError}`
      : r.silent || r.reviewSkipped
        ? // No review event was attempted: the failure is a later summary update.
          `⚠️  ${r.summaryCreated ? "Posted the summary comment to" : "Updated the summary comment on"} ${where}, but a later summary update failed: ${r.postError}`
        : `⚠️  Posted the summary comment to ${where}, but the review event failed: ${r.postError}`
  if (r.silent && !r.summaryWritten) return `Nothing posted to ${where} (clean run)`
  const summaryVerb = r.summaryCreated ? "Posted the summary to" : "Updated the summary on"
  return (
    (r.silent
      ? `${summaryVerb} ${where} (clean run; no review posted)`
      : r.reviewSkipped
        ? `${summaryVerb} ${where}`
        : `Posted review to ${where}`) +
    (r.inlineFellBack ? " (inline comments could not be posted; the summary lists their findings in full)" : "") +
    (r.inlineDropped ? ` (${r.inlineDropped} inline comment(s) on files without a known patch dropped; listed in full in the summary)` : "") +
    (r.inlineSkippedAsPosted ? ` (${r.inlineSkippedAsPosted} inline already on the PR)` : "") +
    (r.inlineReplied ? ` (${r.inlineReplied} inline posted as a reply in an earlier comment's thread)` : "") +
    (r.silent ? "" : r.reviewSkipped ? " (no new review needed)" : "") +
    (r.reviewsUnread
      ? " (earlier reviews could not be read)"
      : r.ownBlockStands
        ? " (an earlier request for changes from this tool is still in place)"
        : "")
  )
}
