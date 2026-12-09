// altimate_change - new file: what the AI review lane does, resolved once per review
//
// Each switch is set by, in order: its env variable (`1`/`true`/`on`/`yes` on,
// `0`/`false`/`off`/`no` off; any other non-empty value means off, with a
// warning), the `ai:` object in `.altimate/review.yml` (read from the base
// branch; the same spellings, any other value off with a warning), then the
// product default. An unrecognised value never falls back to the default: these
// switches decide what leaves the repository and what a review costs.
// `reviewPullRequest` resolves the switches and passes them down; code called
// without them (direct callers, unit tests) reads only the env variable, so an
// unset variable means off there.
import type { ReviewConfig } from "./config"

export type AiSwitchName =
  | "coverage"
  | "contextCard"
  | "focused"
  | "otherFiles"
  | "pythonFiles"
  | "verify"
  | "conventions"
  | "rulesOff"
  | "verifyRules"

export type AiSwitches = Record<AiSwitchName, boolean>

/** The env variable that overrides each switch. */
export const AI_SWITCH_ENV: Record<AiSwitchName, string> = {
  coverage: "ALTIMATE_REVIEW_AI_COVERAGE",
  contextCard: "ALTIMATE_REVIEW_AI_CONTEXT_CARD",
  focused: "ALTIMATE_REVIEW_AI_FOCUSED",
  otherFiles: "ALTIMATE_REVIEW_AI_OTHER_FILES",
  pythonFiles: "ALTIMATE_REVIEW_AI_PYTHON_FILES",
  verify: "ALTIMATE_REVIEW_AI_VERIFY",
  conventions: "ALTIMATE_REVIEW_AI_CONVENTIONS",
  rulesOff: "ALTIMATE_REVIEW_RULES_OFF",
  verifyRules: "ALTIMATE_REVIEW_AI_VERIFY_RULES",
}

/**
 * Product defaults when neither env nor config sets a switch: the configuration measured
 * together (wider input, related files batched, context cards, the verifier, the team
 * conventions) is on, each opt-out with `ai: { <switch>: false }` or its env variable set to
 * `0`. Files no rule lane reads (`otherFiles`, `pythonFiles`) are opt-in: they can hold CI or
 * script secrets. `rulesOff` hides the rule types in rules-off.ts on files the AI lane reviewed;
 * `verifyRules` sends rule findings to the verifier (ai-verify-rules.ts) and needs `verify`.
 */
export const AI_SWITCH_DEFAULTS: AiSwitches = {
  coverage: true,
  contextCard: true,
  focused: true,
  otherFiles: false,
  pythonFiles: false,
  verify: true,
  conventions: true,
  rulesOff: true,
  verifyRules: true,
}

type Env = Record<string, string | undefined>

const ENV_TRUE = new Set(["1", "true", "on", "yes"])
const ENV_FALSE = new Set(["0", "false", "off", "no"])

/** The env override for a switch: true for `1`/`true`/`on`/`yes`, false for `0`/`false`/`off`/`no`
 *  (case-insensitive), undefined otherwise. */
export function envSwitch(name: AiSwitchName, env: Env = process.env): boolean | undefined {
  return envBool(env[AI_SWITCH_ENV[name]])
}

/** An env value as a boolean: `1`/`true`/`on`/`yes` true, `0`/`false`/`off`/`no` false (trimmed,
 *  any case), undefined for anything else or unset. */
export function envBool(raw: string | undefined): boolean | undefined {
  const v = raw?.trim().toLowerCase()
  if (v === undefined) return undefined
  return ENV_TRUE.has(v) ? true : ENV_FALSE.has(v) ? false : undefined
}

/** A switch value as set: a boolean, or one of the env spellings; anything else is off.
 *  `undefined` (and an empty string) means unset. */
export function switchValue(raw: unknown): { value: boolean | undefined; unrecognised: boolean } {
  if (typeof raw === "boolean") return { value: raw, unrecognised: false }
  if (raw === undefined || raw === null || (typeof raw === "string" && !raw.trim())) return { value: undefined, unrecognised: false }
  const parsed = typeof raw === "string" ? envBool(raw) : undefined
  return parsed === undefined ? { value: false, unrecognised: true } : { value: parsed, unrecognised: false }
}

const WARNED = new Set<string>()

/** One warning per setting and value per process (`--all-projects` resolves the switches per
 *  project). Fixed text: the setting's name only, never its value. */
export function warnUnrecognisedSwitch(setting: string, raw?: unknown, taken: "on" | "off" = "off"): void {
  const key = `${setting}\0${String(raw)}`
  if (WARNED.has(key)) return
  WARNED.add(key)
  process.stderr.write(`⚠️  ${setting} has an unrecognised value, so it is ${taken}; use 1/0 (or true/false, on/off, yes/no)\n`)
}

/**
 * A boolean env switch outside the `ai:` switches (`ALTIMATE_REVIEW_AI_DRYRUN`, `_TEST_GAP`,
 * `_GRAPH`, the verifier's triage knobs), read like every switch (`envBool`): unset or empty is
 * `fallback`; an unrecognised value is `unrecognised` (off unless a switch must fail safe on), with
 * one warning naming the variable.
 */
export function envFlag(name: string, opts: { fallback: boolean; unrecognised?: boolean }, env: Env = process.env): boolean {
  const raw = env[name]
  if (raw === undefined || !raw.trim()) return opts.fallback
  const v = envBool(raw)
  if (v !== undefined) return v
  const taken = opts.unrecognised ?? false
  warnUnrecognisedSwitch(name, raw, taken ? "on" : "off")
  return taken
}

/** Every switch for one review: env, then the `ai:` config object, then the default. */
export function resolveAiSwitches(
  cfg: Pick<ReviewConfig, "ai">,
  env: Env = process.env,
  opts: { warn?: boolean } = {},
): AiSwitches {
  const configured: Record<string, unknown> = typeof cfg.ai === "object" ? cfg.ai : {}
  const out = { ...AI_SWITCH_DEFAULTS }
  for (const name of Object.keys(AI_SWITCH_ENV) as AiSwitchName[]) {
    const fromEnv = switchValue(env[AI_SWITCH_ENV[name]])
    const fromConfig = switchValue(configured[name])
    // No warning for a lane that will not run (`warn: false`).
    if (opts.warn !== false) {
      if (fromEnv.unrecognised) warnUnrecognisedSwitch(AI_SWITCH_ENV[name], env[AI_SWITCH_ENV[name]])
      else if (fromEnv.value === undefined && fromConfig.unrecognised)
        warnUnrecognisedSwitch(`ai.${name} in .altimate/review.yml`, configured[name])
    }
    out[name] = fromEnv.value ?? fromConfig.value ?? AI_SWITCH_DEFAULTS[name]
  }
  // The rule findings go to the same verifier: `verify` off turns `verifyRules` off too.
  out.verifyRules &&= out.verify
  return out
}

/** A switch from resolved switches when given, else from its env variable alone (unset = off). */
export function switchOn(name: AiSwitchName, switches: Partial<AiSwitches> | undefined, env: Env = process.env): boolean {
  return switches?.[name] ?? envSwitch(name, env) ?? false
}
