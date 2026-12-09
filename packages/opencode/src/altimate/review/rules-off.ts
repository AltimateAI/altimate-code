// altimate_change - new file: rule types not posted on files the AI lane reviewed
//
// `NOISY_RULES_OFF` lists rule ids (`Finding.rule`) whose findings were almost never real
// defects when judged on replayed public dbt PRs, with the AI lane reviewing the same PRs.
// On a file the AI lane reviewed (sent in a call that answered), a finding with one of these
// ids is treated like a rule set to `off` in `rules:` (rule-tiers.ts): it is not posted, it
// still counts toward the verdict when it is verdict-eligible, and it is listed in the signed
// envelope's `withheld` list (reason `not_posted`); the comment counts it per rule and names it
// whenever it counts toward the verdict. AI findings and `critical` findings are never hidden.
// The list holds no engine rule (engine PII findings are always shown) and no rule the summary
// tier keeps for a real catch in the benchmark (rule-tiers.ts `SUMMARY`); a test pins it. The one
// PII rule on it, the catalog's `select-pii-columns` name match, fired on nearly every input with
// no true positive.
//
// `ai.rulesOff: false` or `ALTIMATE_REVIEW_RULES_OFF=0` turns it off; `ai.rulesOn: [ids]` takes
// single ids back out; `ALTIMATE_REVIEW_RULES_OFF_FILE=<absolute path>` replaces the list with a
// JSON list of rule ids from a file outside the checkout (`trustedFilePath`). Rule ids compare
// in one spelling (`normalizeRuleId`).
import { readFileSync } from "node:fs"
import { trustedFilePath } from "./trusted-file"
import { type Finding, findingOrigin, normalizeRuleId } from "./finding"
import type { ReviewConfig } from "./config"
import type { AiSwitches } from "./ai-switches"
import { reportFailure } from "./failure"

export const NOISY_RULES_OFF: readonly string[] = [
  "dbt-patterns:leading-wildcard",
  "dbt-patterns:multi-count-distinct",
  "dbt-patterns:partition-function",
  "rule-catalog:adapter-call",
  "rule-catalog:bq-datetime-vs-timestamp",
  "rule-catalog:cast-chain",
  "rule-catalog:count-distinct-large",
  "rule-catalog:dateadd-from-now",
  "rule-catalog:datediff-arg-order",
  "rule-catalog:full-outer-join",
  "rule-catalog:lateral-join",
  "rule-catalog:nested-case",
  "rule-catalog:now-in-filter",
  "rule-catalog:ref-to-source-table",
  "rule-catalog:regexp-heavy",
  "rule-catalog:select-pii-columns",
  "rule-catalog:select-star-in-cte-final",
  "rule-catalog:staging-as-table",
  "rule-catalog:where-cast-column",
]

/** The env variable naming a replacement list file. */
export const RULES_OFF_FILE_ENV = "ALTIMATE_REVIEW_RULES_OFF_FILE"

/** The list applied to one review: the rule ids, or a fixed-text error when the list file named by
 *  `ALTIMATE_REVIEW_RULES_OFF_FILE` could not be used (then no rule is hidden). */
export interface RulesOff {
  ids: Set<string>
  /** Where the list came from. */
  source: "default" | "file"
  /** Fixed text; the file's path and the error are in the job log only. */
  error?: string
}

/**
 * The rule ids hidden on AI-reviewed files for this review, or undefined when the switch is off.
 * A list file that cannot be used (not absolute, inside a checkout, unreadable, not a JSON list of
 * strings) hides nothing: every rule finding is posted and the run says so in fixed text.
 */
export function resolveRulesOff(
  cfg: Pick<ReviewConfig, "ai">,
  switches: Pick<AiSwitches, "rulesOff">,
  env: Record<string, string | undefined> = process.env,
  reviewDir?: string,
): RulesOff | undefined {
  if (!switches.rulesOff) return undefined
  const on = new Set((typeof cfg.ai === "object" ? (cfg.ai.rulesOn ?? []) : []).map(normalizeRuleId))
  const keep = (list: readonly string[]) => new Set(list.map(normalizeRuleId).filter((r) => !on.has(r)))
  const file = env[RULES_OFF_FILE_ENV]?.trim()
  if (!file) return { ids: keep(NOISY_RULES_OFF), source: "default" }
  try {
    // The list decides which rule findings are posted: a file in the PR checkout would let a PR
    // choose. `trustedFilePath` fails closed; the realpath it checked is the one read.
    const parsed: unknown = JSON.parse(readFileSync(trustedFilePath(RULES_OFF_FILE_ENV, file, [reviewDir]), "utf8"))
    if (!Array.isArray(parsed) || parsed.some((r) => typeof r !== "string")) throw new Error("not a JSON list of rule ids")
    return { ids: keep(parsed as string[]), source: "file" }
  } catch (err) {
    const failure = reportFailure("ai_error", { check: "rules_off_file" }, err)
    return { ids: new Set(), source: "file", error: failure.message }
  }
}

/** Whether `rules` hides `f` (pure): a rule finding, not AI, not critical, whose rule id is listed. */
export function hiddenByRulesOff(f: Pick<Finding, "rule" | "severity" | "evidence" | "origin">, rules: Set<string> | undefined): boolean {
  if (!rules?.size || !f.rule || f.severity === "critical" || findingOrigin(f) === "ai") return false
  return rules.has(normalizeRuleId(f.rule))
}
