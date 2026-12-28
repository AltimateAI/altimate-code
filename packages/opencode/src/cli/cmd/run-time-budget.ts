/** Fractional seconds are useful for short runs; all budgets must be finite and positive. */
export function isValidTimeBudget(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value > 0
}

// Both reserves are a fifth of the budget on short runs. The caps keep long runs working:
// a fifth of an hour is far more than an answer needs.
const RESERVE_FRACTION = 0.2
const ANSWER_RESERVE_S = 300
const INTERRUPT_RESERVE_S = 120

/** The hard deadline takes precedence when a step crosses both boundaries. */
export function deadline(elapsedS: number, budgetS: number | undefined): "soft" | "hard" | undefined {
  if (budgetS === undefined) return undefined
  if (elapsedS >= budgetS) return "hard"
  if (elapsedS >= budgetS - Math.min(ANSWER_RESERVE_S, budgetS * RESERVE_FRACTION)) return "soft"
  return undefined
}

/** Past the soft deadline a model step may still finish; past this point it is cut off to leave time to answer. */
export function interruptDue(elapsedS: number, budgetS: number): boolean {
  return elapsedS >= budgetS - Math.min(INTERRUPT_RESERVE_S, budgetS * RESERVE_FRACTION)
}

/** Leave answer time inside the work budget, scaling the reserve for short runs. */
export function queryDeadline(startedAt: number, budgetS: number | undefined): number | undefined {
  if (budgetS === undefined) return undefined
  return Math.min(Number.MAX_SAFE_INTEGER, startedAt + budgetS * 1000 - Math.min(90_000, budgetS * 200))
}

export * as RunTimeBudget from "./run-time-budget"
