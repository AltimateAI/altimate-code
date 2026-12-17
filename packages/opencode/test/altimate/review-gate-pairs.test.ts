import { describe, expect, test } from "bun:test"
import path from "node:path"
import { GATE_PAIRS, reviewPair } from "./fixtures/review-gate-pairs"
import { UNRESOLVED_COLUMNS_REASON } from "../../src/altimate/review/orchestrate"
import { Dispatcher } from "../../src/altimate/native"

// P1 (never worse than main) on a small fixed set: each pair's verdict with the previous
// release is recorded in the fixture (`main`); this release must give `branch`, and any
// difference names the listed behaviour change it comes from.
const ROOT = path.resolve(import.meta.dir, "../..")

describe("P1 regression set: verdicts against the previous release's", () => {
  for (const pair of GATE_PAIRS)
    test(pair.id, async () => {
      const { verdict } = await reviewPair(ROOT, pair)
      expect(verdict).toBe(pair.branch)
      if (pair.branch !== pair.main) expect(pair.why).toBeTruthy()
    }, 60_000)

  test("a column missing from documented columns blocks as on main; an undocumented upstream is listed, not silent", async () => {
    const three = GATE_PAIRS.find((p) => p.id === "column typo, three models")!
    const { env } = await reviewPair(ROOT, three)
    expect(env.findings.filter((f: any) => f.title.endsWith(": validate")).map((f: any) => [f.severity, f.body])).toEqual([
      ["warning", "Column 'statsu' not found"],
      ["warning", "Column 'statsu' not found"],
      ["warning", "Column 'statsu' not found"],
    ])
    const undocumented = GATE_PAIRS.find((p) => p.id === "column typo, upstream columns undocumented")!
    const { env: listed } = await reviewPair(ROOT, undocumented)
    expect(listed.scope?.unverified?.filter((u: any) => u.reason === UNRESOLVED_COLUMNS_REASON).map((u: any) => u.path)).toEqual([
      "models/marts/r0.sql",
    ])
    // APPROVE because the column check abstained, not because it found nothing.
    const star = GATE_PAIRS.find((p) => p.id === "column typo, upstream fully documented but `select *` over a source")!
    const { env: starred } = await reviewPair(ROOT, star)
    expect(starred.findings.filter((f: any) => f.title.endsWith(": validate"))).toEqual([])
    expect(starred.scope?.unverified?.filter((u: any) => u.reason === UNRESOLVED_COLUMNS_REASON).map((u: any) => u.path)).toEqual([
      "models/marts/r0.sql",
    ])
  }, 60_000)

  test("an engine fault on the base PII check keeps main's critical and names the engine error", async () => {
    const STG =
      "select\n    id as customer_id,\n    first_name,\n    email,\n    country\nfrom {{ source('shop', 'customers') }}\n"
    const YML =
      "version: 2\nmodels:\n  - name: stg_customers\n    columns:\n      - name: customer_id\n        data_type: integer\n      - name: email\n        data_type: varchar\n      - name: country\n        data_type: varchar\n"
    // The raw base reads every column through `select *`, so it never provably lacks `email`.
    const DIM = (cols: string) =>
      `{{ config(materialized='table') }}\n\nwith c as (\n    select * from {{ ref('stg_customers') }}\n)\nselect\n    ${cols}\nfrom c\n`
    const pair = {
      base: {
        "models/staging/stg_customers.sql": STG,
        "models/schema.yml": YML,
        "models/marts/dim_customers.sql": DIM("customer_id,\n    country"),
      },
      head: { "models/marts/dim_customers.sql": DIM("customer_id,\n    country,\n    email") },
    }
    try {
      for (const fault of [false, true]) {
        const { verdict, env } = await reviewPair(ROOT, pair, () => {
          if (fault)
            Dispatcher.register("altimate_core.check" as any, async () => {
              throw new Error("engine exploded")
            })
        })
        expect([fault, verdict]).toEqual([fault, "REQUEST_CHANGES"])
        expect(env.findings.filter((f: any) => f.category === "pii_exposure").map((f: any) => f.severity)).toContain(
          "critical",
        )
        expect((env.engineErrors ?? []).length > 0).toBe(fault)
      }
    } finally {
      ;(await import("../../src/altimate/native/altimate-core")).registerAll()
    }
  }, 60_000)
})
