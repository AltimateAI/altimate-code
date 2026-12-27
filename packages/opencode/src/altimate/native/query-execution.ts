import type { ConnectionConfig, ExecuteOptions } from "@altimateai/drivers/types"
import { QueryTimeoutError } from "@altimateai/drivers/types"
import { MAX_TIMER_MS, resolveQueryTimeout } from "@altimateai/drivers/query-timeout"
import { RunBudget } from "../run-budget"

export interface QueryContext {
  signal?: AbortSignal
  sessionID?: string
  /** MCP source reads request database protection even when SQL classifies as a read. */
  forceReadOnly?: boolean
}

/** Share the session cutoff across probes, extraction and scratch writes. */
export async function executeQuery<T>(
  config: ConnectionConfig | undefined,
  options: ExecuteOptions,
  context: QueryContext | undefined,
  work: (options: ExecuteOptions) => Promise<T>,
): Promise<T> {
  const parents = [...new Set([context?.signal, options.signal].filter((signal): signal is AbortSignal => !!signal))]
  for (const signal of parents) signal.throwIfAborted()
  const cutoff = context?.sessionID ? RunBudget.queryDeadline(context.sessionID) : undefined
  const remaining = cutoff === undefined ? undefined : Math.min(MAX_TIMER_MS, Math.max(0, cutoff - Date.now()))
  const configured = resolveQueryTimeout(config, options).ms
  const timeout = remaining === undefined ? configured : Math.min(configured ?? remaining, remaining)
  // Local engines time execution themselves, from dispatch: time queued behind another query on the
  // same connection does not count, and their timeout error says what the restart discarded. Only the
  // run cutoff applies here; its signal also removes queued work before it can execute late.
  const type = config?.type.toLowerCase()
  const local = type === "sqlite" || type === "duckdb"
  const outer = local ? remaining : timeout
  const runCutoff = remaining !== undefined && (local || configured === undefined || remaining <= configured)
  const expired = (unsent = false) =>
    new QueryTimeoutError({
      engine: config?.type ?? "database",
      timeoutMs: outer!,
      cancelled: local,
      unsent,
      ...(local && !unsent && { detail: "Temporary tables, session settings and any open transaction may have been discarded." }),
      ...(runCutoff && { advice: "The run's time budget is used up, so raising the query timeout will not help." }),
    })
  if (outer === 0) throw expired(true)

  const controller = new AbortController()
  const abort = (event: Event) => controller.abort((event.target as AbortSignal).reason)
  for (const signal of parents) signal.addEventListener("abort", abort, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  let stop: (() => void) | undefined
  try {
    const cancelled = new Promise<never>((_, reject) => {
      stop = () => reject(controller.signal.reason)
      controller.signal.addEventListener("abort", stop, { once: true })
    })
    if (outer !== undefined) timer = setTimeout(() => controller.abort(expired()), outer)
    return await Promise.race([
      work({ ...options, queryTimeoutMs: timeout, signal: controller.signal }),
      cancelled,
    ])
  } finally {
    clearTimeout(timer)
    if (stop) controller.signal.removeEventListener("abort", stop)
    for (const signal of parents) signal.removeEventListener("abort", abort)
  }
}

export * as QueryExecution from "./query-execution"
