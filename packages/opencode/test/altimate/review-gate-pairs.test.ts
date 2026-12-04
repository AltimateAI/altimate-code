import { describe, expect, test } from "bun:test"
import path from "node:path"
import { GATE_PAIRS, reviewPair } from "./fixtures/review-gate-pairs"
import { UNRESOLVED_COLUMNS_REASON } from "../../src/altimate/review/orchestrate"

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
  }, 60_000)
})
