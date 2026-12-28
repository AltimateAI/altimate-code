export * as ClaudeProbe from "./probe"

import type { AccountInfo, ModelInfo, Options, Query } from "@anthropic-ai/claude-agent-sdk"
import { Effect, Schema } from "effect"
import { ClaudeSDK } from "./sdk"

/** Why `claude` may not start in time; the probe and a chat turn both show it. */
export const START_TIMEOUT_MESSAGE =
  "claude did not start within 30 seconds. Check the network, and any proxy (HTTPS_PROXY) or custom CA (NODE_EXTRA_CA_CERTS) it needs"

export interface Model extends ModelInfo {
  contextWindow?: number
}

export interface Result {
  readonly version: string | undefined
  readonly account: AccountInfo
  readonly models: readonly Model[]
}

export class ProbeError extends Schema.TaggedErrorClass<ProbeError>()("ClaudeProbe.ProbeError", {
  cause: Schema.Defect,
}) {}

// Older binaries silently ignore verbatimPrompts and can interpret user text as Claude commands, and
// releases before 2.1.296 do not report their version at startup, so their compatibility can't be checked.
export const MINIMUM_VERSION = "2.1.296"
// Older binaries do not support summary-only context usage. Their models keep the conservative fallback.
const CONTEXT_DISCOVERY_VERSION = "2.1.257"

export function versionError(version: string | undefined) {
  if (version && atLeast(version, MINIMUM_VERSION)) return
  const message = version
    ? `Claude Code ${version} is too old; ${MINIMUM_VERSION} or later is required.`
    : `This Claude Code is older than ${MINIMUM_VERSION}, which Altimate Code needs.`
  return new Error(`${message} Run \`claude update\`, then check \`claude --version\`.`)
}

// Reads `claude --version` without starting a session, so /connect can name an old install before
// the login check. Undefined when the version can't be read; the login check still decides then.
export async function installedVersion(executable: string): Promise<string | undefined> {
  try {
    const proc = Bun.spawn([executable, "--version"], { stdout: "pipe", stderr: "ignore", stdin: "ignore" })
    const timer = setTimeout(() => proc.kill(), 10_000)
    const output = await new Response(proc.stdout).text()
    const code = await proc.exited
    clearTimeout(timer)
    if (code !== 0) return
    return output.match(/^\s*(\d+\.\d+\.\d+)/)?.[1]
  } catch {
    return
  }
}

// Compares release numbers like 2.1.296. A pre-release or build suffix is ignored.
function atLeast(version: string, minimum: string) {
  const parse = (value: string) => value.split(/[-+]/)[0].split(".").map(Number)
  const current = parse(version)
  const required = parse(minimum)
  const index = required.findIndex((part, position) => (current[position] ?? 0) !== part)
  return index === -1 || (current[index] ?? 0) > required[index]
}

// The input never sends a message, so no model call is made and no tokens are used.
export const run = Effect.fn("ClaudeProbe.run")(function* (options: Options) {
  const stop = Promise.withResolvers<void>()
  return yield* Effect.acquireUseRelease(
    Effect.tryPromise({
      try: async () => {
        const { query } = await ClaudeSDK.load()
        return query({ prompt: waitFor(stop.promise), options: { ...options, persistSession: false } })
      },
      catch: (cause) => new ProbeError({ cause }),
    }),
    (session) =>
      Effect.gen(function* () {
        const init = yield* Effect.tryPromise({
          try: () => session.initializationResult(),
          catch: (cause) => new ProbeError({ cause }),
        }).pipe(
          Effect.timeoutOrElse({
            duration: "30 seconds",
            orElse: () => Effect.fail(new ProbeError({ cause: new Error(START_TIMEOUT_MESSAGE) })),
          }),
        )
        // No prompt is sent here, so an old Claude Code can still list its models.
        // The version is checked when a chat starts, and that chat's error tells the user to update.
        const version = init.claude_code_version
        const models: Model[] = init.models.map((model) => ({ ...model }))
        if (version && atLeast(version, CONTEXT_DISCOVERY_VERSION)) yield* discoverContext(session, models)
        return { version, account: init.account, models } satisfies Result
      }),
    (session) =>
      Effect.sync(() => {
        stop.resolve()
        session.close()
      }),
  )
})

// The capacity of the session's current model. No prompt is sent, so no tokens are used.
export async function contextWindow(session: Pick<Query, "getContextUsage">) {
  const usage = await session.getContextUsage({ detail: "summary" })
  // rawMaxTokens is capacity; maxTokens can reflect Claude's own compaction window.
  if (!Number.isSafeInteger(usage.rawMaxTokens) || usage.rawMaxTokens <= 0) {
    throw new Error("Claude Code did not report a valid context window")
  }
  return usage.rawMaxTokens
}

// Sets each model's context window in place, so models discovered before a timeout keep theirs.
const discoverContext = Effect.fn("ClaudeProbe.discoverContext")(
  function* (session: Query, models: readonly Model[]) {
    for (const model of models) {
      if (model.value === "default") continue
      yield* Effect.tryPromise(async () => {
        await session.setModel(model.value)
        model.contextWindow = await contextWindow(session)
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Claude Code context discovery failed", {
            model: model.value,
            cause: error.cause,
          }),
        ),
      )
    }
  },
  Effect.timeoutOrElse({
    duration: "30 seconds",
    // A stuck control must not become a login failure. Closing this query cancels the pending request.
    orElse: () =>
      Effect.logWarning("Claude Code context discovery timed out; undiscovered models use conservative limits"),
  }),
)

export function isLoggedIn(account: AccountInfo) {
  return account.tokenSource !== "none" || account.apiKeySource !== undefined
}

async function* waitFor(done: Promise<void>): AsyncGenerator<never> {
  await done
}
