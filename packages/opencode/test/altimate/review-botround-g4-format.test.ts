import { describe, test, expect } from "bun:test"
import { makeFinding, type Finding } from "../../src/altimate/review/finding"
import { buildEnvelope } from "../../src/altimate/review/verdict"
import { inlineComments, findingMarker } from "../../src/altimate/review/format"

function finding(over: Partial<Parameters<typeof makeFinding>[0]>): Finding {
  return makeFinding({
    severity: "warning",
    category: "pii_exposure",
    title: "m: a",
    body: "body",
    file: "models/m.sql",
    model: "m",
    startLine: 3,
    confidence: "high",
    tier: "inline",
    evidence: { tool: "test-coverage", result: {} },
    ...over,
  })
}

describe("inline comment titles", () => {
  test("a very long title is clipped, so one finding cannot push a comment past GitHub's body limit", () => {
    const cols = Array.from({ length: 8000 }, (_, i) => `col_${i}`).join(", ")
    const f = finding({ title: `m: exposes PII columns (${cols})` })
    const [c] = inlineComments(buildEnvelope({ findings: [f], tier: "lite", mode: "comment" })).comments
    expect(c.body.length).toBeLessThan(2_000)
    expect(c.body).toContain("m: exposes PII columns (col_0, col_1")
    expect(c.body).toContain(findingMarker(f.id))
  })

  test("a short title is kept whole", () => {
    const f = finding({ title: "m: exposes PII column (email)" })
    const [c] = inlineComments(buildEnvelope({ findings: [f], tier: "lite", mode: "comment" })).comments
    expect(c.body).toContain("**m: exposes PII column (email)**")
  })
})

describe("a finding folded into a lead's inline comment", () => {
  test("is folded only when its own line is commentable; otherwise it keeps its summary entry", async () => {
    const { collapsedFindings, renderSummary } = await import("../../src/altimate/review/format")
    const lead = finding({ file: "models/a.sql", model: "a", title: "a: convention", startLine: 3 })
    const member = { ...finding({ file: "models/b.sql", model: "b", title: "b: convention", startLine: 40 }), groupedInto: lead.id }
    const env = buildEnvelope({ findings: [lead, member], tier: "lite", mode: "comment" })
    const both = new Map([["models/a.sql", new Set([3])], ["models/b.sql", new Set([40])]])
    expect([...collapsedFindings(env, new Set(), both)]).toEqual([member.id])
    const leadOnly = new Map([["models/a.sql", new Set([3])], ["models/b.sql", new Set([1])]])
    expect([...collapsedFindings(env, new Set(), leadOnly)]).toEqual([])
    const [c] = inlineComments(env, new Set(), leadOnly).comments
    expect(c.body).not.toContain(findingMarker(member.id))
    expect(renderSummary(env, { commentable: leadOnly })).toContain("models/b.sql")
  })
})

describe("errorReason", () => {
  test("masks credentials before cutting the message", async () => {
    const { errorReason } = await import("../../src/altimate/review/verdict")
    const r = errorReason(new Error("connect failed\nAuthorization: Bearer not-a-real-token-123456"))
    expect(r).not.toContain("not-a-real-token")
    expect(r).toContain("connect failed")
    expect(errorReason(new Error("password=hunter2x at postgres://u@h/db"))).not.toContain("hunter2x")
    expect(errorReason("plain parse error near line 3")).toBe("plain parse error near line 3")
  })
})

describe("clampBody", () => {
  test("a clipped body with an open code fence stays within the cap, closing fence included", async () => {
    const { clampBody, BODY_MAX_CHARS } = await import("../../src/altimate/review/format")
    for (let pad = 0; pad < 40; pad++) {
      const body = "x".repeat(pad) + " intro\n```sql\n" + "select a from t where b = 1 ".repeat(60) + "\n```"
      const out = clampBody(body)
      expect(out.length).toBeLessThanOrEqual(BODY_MAX_CHARS)
      expect((out.match(/^```/gm) ?? []).length % 2).toBe(0)
    }
    expect(clampBody("short")).toBe("short")
  })
})
