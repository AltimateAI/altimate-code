// altimate_change start — `altimate debug probe`: test the chat model and the title model with one request each
import { Effect } from "effect"
import { effectCmd } from "../../effect-cmd"

export const ProbeCommand = effectCmd({
  command: "probe",
  // Needs the project instance: models resolve from its config and providers. `debug bundle` stays
  // instance-free so it cannot hang on what it diagnoses; this command is the one that may.
  describe:
    "send one short request to the chat model and to the model used for session titles, and report status and latency (no reply text)",
  builder: (yargs) => yargs,
  handler: Effect.fn("Cli.debug.probe")(function* () {
    const { probe, renderProbe } = yield* Effect.promise(() => import("@/altimate/debug/probe"))
    const { redact } = yield* Effect.promise(() => import("@/altimate/debug/report"))
    const { redactContext } = yield* Effect.promise(() => import("@/altimate/debug/collect"))
    process.stderr.write("Sending one test request to each model…\n")
    const results = yield* Effect.promise(() => probe())
    process.stdout.write(redact(renderProbe(results), redactContext()))
    if (results.some((r) => !r.ok)) process.exitCode = 1
  }),
})
// altimate_change end
