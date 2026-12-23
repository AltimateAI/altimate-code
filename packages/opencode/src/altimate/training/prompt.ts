// altimate_change - Training prompt (deprecated — delegates to unified MemoryPrompt.inject)
// Kept for backward compatibility with training tools (budgetUsage) and tests.
import { MemoryPrompt, injectionPlan } from "../../memory/prompt"
import { UNIFIED_INJECTION_BUDGET, type InjectionContext, type MemoryBlock } from "../../memory/types"
import { Flag } from "../../flag/flag"
import type { Tool } from "../../tool/tool"
import type { TrainingEntry } from "./store"

export namespace TrainingPrompt {
  /** Format a training entry for display. */
  export function formatEntry(entry: TrainingEntry): string {
    const meta = entry.meta.applied > 0 ? ` (applied ${entry.meta.applied}x)` : ""
    return `#### ${entry.name}${meta}\n${entry.content}`
  }

  /** @deprecated — Use MemoryPrompt.resetSession(). Kept for backward compat. */
  export function resetSession(): void {
    MemoryPrompt.resetSession()
  }

  /** @deprecated — Use MemoryPrompt.inject() with context. Kept for training tool compat. */
  export async function inject(budget: number = UNIFIED_INJECTION_BUDGET): Promise<string> {
    return MemoryPrompt.injectTrainingOnly(budget)
  }

  export async function budgetUsage(budget = UNIFIED_INJECTION_BUDGET, ctx?: InjectionContext): Promise<BudgetUsage> {
    const plan = Flag.ALTIMATE_DISABLE_MEMORY
      ? { text: "", included: [], omitted: [] }
      : await injectionPlan(budget, { ...ctx, disableTraining: ctx?.disableTraining ?? Flag.ALTIMATE_DISABLE_TRAINING })
    return {
      used: plan.text.length,
      budget,
      percent: budget > 0 ? Math.round((plan.text.length / budget) * 100) : 0,
      loaded: plan.included.length,
      omitted: plan.omitted,
      disabled: Flag.ALTIMATE_DISABLE_MEMORY,
    }
  }
}

// altimate_change start - training and memory share the prompt's actual selection and budget.
interface BudgetUsage {
  used: number
  budget: number
  percent: number
  loaded?: number
  omitted?: MemoryBlock[]
  disabled?: boolean
}

const entryCount = (count: number) => `${count} ${count === 1 ? "entry" : "entries"}`

export function formatBudgetUsage(usage: BudgetUsage): string {
  const status = usage.disabled
    ? "Memory injection is disabled; entries are not loaded."
    : `${entryCount(usage.loaded ?? 0)} loaded; ${entryCount(usage.omitted?.length ?? 0)} not loaded.`
  return `Training usage: ${usage.used}/${usage.budget} chars (${usage.percent}% full), shared with memory. ${status}`
}

// Tool reports use the same agent, overlay and reading instructions as the calling turn.
export function budgetContext(ctx: Pick<Tool.Context, "agent" | "sessionID" | "extra">): InjectionContext {
  return {
    agent: ctx.agent,
    sessionID: ctx.sessionID,
    readTools: ctx.extra?.knowledgeReadTools as InjectionContext["readTools"],
  }
}
// altimate_change end
