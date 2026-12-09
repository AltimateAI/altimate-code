import { normRuleToken } from "./finding"

/**
 * Per-rule posting policy. Every finding carries a stable `rule` id
 * (`tool:rule`, see `ruleId` in finding.ts); this table decides whether a rule
 * is posted inline on the diff, kept to the summary, or not reported at all.
 *
 * The defaults come from blind per-rule judging of replayed public dbt pull
 * requests: rules whose findings were mostly judged valuable go inline, rules
 * that were wrong at least half the time with nothing valuable and no real
 * catch in the benchmark are off, and everything else stays in the summary.
 * Teams override any entry with `rules:` in `.altimate/review.yml`.
 */

export type RuleTier = "inline" | "summary" | "off"

const INLINE = [
  "dbt-project-rules:incremental-filter-created-only",
  "dbt-project-rules:temporary-code-marker",
  "dbt.manifest:removed-final-layer-columns",
  "dbt-project-rules:microbatch-granularity-mismatch",
  "altimate-core.check:non-deterministic-dedup",
  "dbt-patterns:dedup-no-tiebreaker",
  "dbt-semantics:incremental-partition-change",
  "dbt-project-rules:ref-target-missing",
  "rule-catalog:qualify-unsupported",
  "dbt-project-rules:macro-param-shifted",
  "rule-catalog:case-duplicate-when",
  "dbt-patterns:macro-var-no-default",
  "dbt.manifest:removed-columns-declared-consumers",
  "rule-catalog:ignore-nulls-inside-call",
  // A removed column a downstream model still reads: critical, it decides the verdict, so it
  // is the comment posted on the line (a declared-consumer duplicate folds into it).
  "altimate-core.column-lineage:removed-columns",
]

const OFF = [
  "dbt-patterns:case-no-else",
  "dbt-patterns:comma-join",
  "rule-catalog:cast-float-to-int",
  "altimate-core.lexical:reserved-word-alias",
  "rule-catalog:self-join-no-inequality",
  "rule-catalog:not-exists-suggested",
  "rule-catalog:string-truncate-left",
  "altimate-core.structural-diff:type-narrowing",
  "rule-catalog:join-without-schema-prefix",
  "rule-catalog:bq-generate-array-large",
  "rule-catalog:intersect-perf",
  "altimate-core.grain:conflicts-declared-uniqueness",
  "rule-catalog:distinct-with-window",
  "rule-catalog:lag-lead-no-default",
  "rule-catalog:boolean-as-int",
  "altimate-core.source-filters:sibling-mismatch",
  "rule-catalog:double-aggregation-alias",
  "rule-catalog:empty-string-eq",
  "rule-catalog:join-no-on",
  "rule-catalog:bq-cross-join-unnest",
  "altimate-core.structural-diff:coalesce-removed",
  "dbt-patterns:window-no-partition",
  "rule-catalog:inequality-join",
  "altimate-core.structural-diff:group-by-change",
  "rule-catalog:bq-array-no-offset",
  "rule-catalog:large-in-list",
  "rule-catalog:count-distinct-multiple-cols",
  "rule-catalog:varchar-fixed-size",
  "rule-catalog:boolean-eq-literal",
  "dbt-patterns:boolean-precedence",
  "rule-catalog:bq-legacy-sql",
  "rule-catalog:run-query-parse",
]

/** Summary rules listed explicitly: the high-volume ones, and rules judged
 *  mostly wrong that still produced a real catch in the benchmark. */
const SUMMARY = [
  "dbt.manifest:new-model-no-grain-test",
  "rule-catalog:union-select-star",
  "rule-catalog:multiple-left-joins",
  "dbt-semantics:incremental-history-plan",
  "test-adequacy:test-inherits-threshold",
  "dbt.manifest:left-join-key-not-unique",
  "rule-catalog:join-on-cast",
  "dbt-patterns:removed-tests",
  "rule-catalog:group-by-positional",
  "dbt-project-rules:incremental-filter-not-partition",
  "altimate-core.structural-diff:removed-predicate",
  "dbt-project-rules:partition-not-in-merge-key",
  "dbt-project-rules:models-disabled",
  "rule-catalog:greatest-least-null",
  "rule-catalog:hardcoded-year-filter",
  "dbt-patterns:hardcoded-date",
  "altimate-core.dbt-config:incremental-no-guard",
  "altimate-core.dbt-config:unique-key-change",
  "dbt-patterns:fanout-join",
  "dbt-patterns:self-join",
  "rule-catalog:join-case-folded-one-side",
  "dbt-project-rules:test-on-null-column",
  // The one structural check that can block (a changed join key silently
  // corrupts row sets): one line in the summary, never inline, and it counts
  // toward the verdict.
  "altimate-core.structural-diff:join-key-regression",
  "rule-catalog:distinct-and-group-by",

  // Off by dev judging, but the tier moved when one repo was left out of the
  // judging sample; kept at summary until re-judged on held-out repos.
  "altimate-core.check:aggregation-before-join",
  "altimate-core.check:non-portable-function",
  "altimate-core.check:non-portable-type",
  "altimate-core.structural-diff:join-type-change",
  "dbt-patterns:pii-into-mart",
  "rule-catalog:bq-string-comparison-collation",
  "rule-catalog:count-star-nullable",
  "rule-catalog:count-star-with-left-join",
  "rule-catalog:hardcoded-env-name",
  "rule-catalog:having-row-filter",
  "rule-catalog:implicit-cross-join-comma",
  "rule-catalog:null-concat",
  "rule-catalog:select-now-column",
  "rule-catalog:self-equality",
  "rule-catalog:top-n-no-order",
  "rule-catalog:trailing-semicolon",
  "rule-catalog:union-not-all",
  "rule-catalog:unqualified-column-multi-table",
  "rule-catalog:where-1-eq-1",
  // Macro, test and yml rules: summary until each is judged on replayed PRs.
  "rule-catalog:macro-group-by-ordinal",
  "dbt-project-rules:macro-param-no-default",
  "dbt-project-rules:dispatch-kwarg-not-in-variant",
  "dbt-project-rules:test-window-shrunk",
  "dbt-project-rules:yaml-parse-error",
  "dbt-project-rules:quickstart-public-model-missing",
  "dbt-project-rules:doc-block-missing",
  "dbt-project-rules:package-lock-in-package",
  "dbt-project-rules:merge-no-incremental-predicates",
  "dbt-patterns:redundant-join-predicate",
  "rule-catalog:jinja-concat-missing-space",
  // Real catches that were hidden by default (a running total without ORDER BY is
  // nondeterministic; float equality misses rows): shown in the summary, never inline.
  "rule-catalog:running-total-no-order",
  "dbt-patterns:float-equality",
  // Off only on the dialects where the operator is valid (`DIALECT_OFF`).
  "altimate-core.lexical:op-pg-regex-match",
]

/** Rules whose default is `off` only on the listed dialects (elsewhere their table tier):
 *  `~` is Postgres regex match, an error on other warehouses. */
export const DIALECT_OFF: Record<string, readonly string[]> = {
  "altimate-core.lexical:op-pg-regex-match": ["postgres", "redshift"],
}

const dialectOff = (rule: string, dialect: string | undefined) =>
  !!dialect && (DIALECT_OFF[rule] ?? []).includes(dialect.toLowerCase() === "postgresql" ? "postgres" : dialect.toLowerCase())

export const DEFAULT_RULE_TIERS: Record<string, RuleTier> = {
  ...Object.fromEntries(SUMMARY.map((r) => [r, "summary" as const])),
  ...Object.fromEntries(OFF.map((r) => [r, "off" as const])),
  ...Object.fromEntries(INLINE.map((r) => [r, "inline" as const])),
}

/** Engine rules (equivalence, lineage, impact, PII, contracts, data diff) that
 *  are never off by default: a glob override cannot drop them, only an exact
 *  id. Other engine rules are not on the floor; a few (structural-diff, grain,
 *  source-filters detectors judged mostly wrong) default to `off` in the table
 *  above. `off` never removes a blocking finding from the verdict (a verdict-eligible one
 *  still counts, and the summary says so); a non-blocking finding that is `off` does not
 *  count toward COMMENT (see orchestrate.ts). */
const ENGINE_FLOOR = [
  "altimate-core.equivalence:",
  "altimate-core.column-lineage:",
  "impact-analysis:",
  "schema.detect-pii:",
  "altimate-core.classify-pii:",
  "contract-check:",
  "consumer-column-list:",
  "data.diff:",
]

/** A rule id or override key in the spelling finding ids use (`ruleId`):
 *  `dbt_patterns:self_join` matches `dbt-patterns:self-join`. A trailing `*`
 *  glob is kept. */
function normRuleKey(key: string): string {
  const glob = key.endsWith("*")
  const body = glob ? key.slice(0, -1) : key
  const i = body.indexOf(":")
  const norm = i < 0 ? normRuleToken(body) : `${normRuleToken(body.slice(0, i))}:${normRuleToken(body.slice(i + 1))}`
  return glob ? norm + "*" : norm
}

const isFloor = (rule: string) => ENGINE_FLOOR.some((p) => rule.startsWith(p))

/** The tier a `rules:` override gives the rule (exact, then the longest glob), or undefined
 *  when no override applies and the default table decides. */
export function overrideTier(rule: string, rawOverrides: Record<string, RuleTier> = {}): RuleTier | undefined {
  rule = normRuleKey(rule)
  const overrides = Object.fromEntries(Object.entries(rawOverrides).map(([k, v]) => [normRuleKey(k), v]))
  const exact = overrides[rule]
  if (exact) return exact
  const floor = isFloor(rule)
  const globs = Object.entries(overrides)
    .filter(([k]) => k.endsWith("*") && rule.startsWith(k.slice(0, -1)))
    .sort(([a], [b]) => b.length - a.length)
  for (const [, tier] of globs) {
    if (floor && tier === "off") continue
    return tier
  }
  return undefined
}

/**
 * Resolve a rule's tier: exact override, then the most specific glob override
 * (`tool:*`, longest prefix wins), then the default table, then `summary`.
 * An engine-floor rule can be turned off only by an exact override. `dialect` applies the
 * per-dialect defaults (`DIALECT_OFF`); an override wins over them.
 */
export function ruleTier(rule: string | undefined, rawOverrides: Record<string, RuleTier> = {}, dialect?: string): RuleTier {
  if (!rule) return "summary"
  const overridden = overrideTier(rule, rawOverrides)
  if (overridden) return overridden
  rule = normRuleKey(rule)
  const floor = isFloor(rule)
  // AI reviewer findings were judged per finding by the verifier, not per rule:
  // they default to inline, and an explicit override still wins above.
  if (rule.startsWith("ai-review:")) return "inline"
  const tier = dialectOff(rule, dialect) ? "off" : (DEFAULT_RULE_TIERS[rule] ?? "summary")
  return floor && tier === "off" ? "summary" : tier
}
