import { expect, test } from "bun:test"
import { fail } from "../../src/cli/cmd/apps"
import * as Dippr from "../../src/altimate/dippr/apps"

function captureJson(fn: () => void): Record<string, unknown> {
  const lines: string[] = []
  const orig = console.log
  console.log = (v: unknown) => lines.push(String(v))
  try {
    fn()
  } finally {
    console.log = orig
    process.exitCode = 0
  }
  return JSON.parse(lines.join("\n"))
}

test("an API-key refusal tells the person to sign in as themselves", () => {
  const out = captureJson(() =>
    fail(
      new Dippr.Refusal(
        "connecting an app needs you signed in as yourself, not an API key",
        "permission_denied",
        "unset DIPPR_API_KEY",
      ),
      true,
    ),
  )
  expect(out).toEqual({
    status: "failed",
    code: "permission_denied",
    message: "connecting an app needs you signed in as yourself, not an API key",
    next_action: Dippr.API_KEY_HINT,
  })
})

test("any other refusal keeps Dippr's own next step", () => {
  const out = captureJson(() =>
    fail(new Dippr.Refusal("Linear is turned off for you", "connector_off", "ask a workspace admin"), true),
  )
  expect(out.next_action).toBe("ask a workspace admin")
})

test("Dippr not configured is a plain failure", () => {
  const out = captureJson(() => fail(new Error(Dippr.NOT_CONFIGURED), true))
  expect(out).toEqual({ status: "failed", message: Dippr.NOT_CONFIGURED })
})
