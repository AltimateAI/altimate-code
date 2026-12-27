import type { ConnectorResult } from "@altimateai/drivers/types"
import * as core from "@altimateai/altimate-core"
import { statementsOf } from "../tools/sql-tokenize"

export type Repair = (sql: string, engineError: string, dialect: string) => { sql: string; aliases: string[] } | null

// Absent from altimate-core 0.11.0 and earlier; without it DuckDB's error is returned as before.
export const coreRepair = (core as { repairBareAliases?: Repair }).repairBareAliases ?? null

/** Each retry fixes every alias spelled like the reported one, so this bounds distinct words. */
const MAX_REPAIRS = 32

export type RepairedResult = ConnectorResult & { sql_note?: string }

/**
 * Run `sql`, adding the `AS` DuckDB requires before a column alias that is a keyword
 * (`SELECT count(*) matched`). Only a statement DuckDB has already refused to parse is changed, so
 * nothing has run and SQL that parses keeps its meaning. The result, or the error if the adjusted
 * statement fails too, says what was added.
 */
export async function executeWithAliasRepair(
  type: string | null | undefined,
  sql: string,
  execute: (sql: string) => Promise<ConnectorResult>,
  repairWith: Repair | null = coreRepair,
): Promise<RepairedResult> {
  const added: string[] = []
  let current = sql
  while (true) {
    try {
      const result = await execute(current)
      return added.length ? { ...result, sql_note: describe("ran", added) } : result
    } catch (error) {
      const repair = type === "duckdb" && added.length < MAX_REPAIRS ? repairAlias(current, error, repairWith) : undefined
      if (!repair) {
        if (added.length && error instanceof Error) error.message += `\n${describe("was retried", added)}`
        throw error
      }
      added.push(...repair.aliases)
      current = repair.sql
    }
  }
}

function repairAlias(sql: string, error: unknown, repairWith: Repair | null) {
  if (!repairWith || !(error instanceof Error) || !error.message.startsWith("Parser Error: syntax error at")) return
  try {
    // An earlier statement may have run before a later one raised a nested query's syntax error.
    if (statementsOf(sql, "duckdb").length !== 1) return
    const repair = repairWith(sql, error.message, "duckdb")
    return repair?.aliases.length ? repair : undefined
  } catch {
    // DuckDB's own error is the useful one.
    return
  }
}

function describe(outcome: "ran" | "was retried", aliases: string[]): string {
  const names = [...new Set(aliases.map((alias) => alias.toLowerCase()))].map((name) => `"${name}"`)
  return `Note: the SQL ${outcome} with AS added before the column ${names.length > 1 ? "aliases" : "alias"} ${names.join(", ")}; DuckDB accepts a keyword as an alias only after AS.`
}
