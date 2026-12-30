// The pinned-task reminder through the real session store: what `insertReminders` returns is what the loop puts in the
// system prompt on models that take reminders there, so it has to stay the same while the conversation continues.
import { afterEach, beforeEach, expect } from "bun:test"
import { Effect, Layer } from "effect"
import type { Agent } from "../../src/agent/agent"
import type { Provider } from "../../src/provider/provider"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { Session } from "../../src/session"
import { MessageV2 } from "../../src/session/message-v2"
import { SessionPrompt } from "../../src/session/prompt"
import { MessageID, PartID } from "../../src/session/schema"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { withLegacyInstanceRunner } from "./legacy-instance"

const ref = { providerID: ProviderID.make("test"), modelID: ModelID.make("test") }
const model = {
  id: ref.modelID,
  providerID: ref.providerID,
  limit: { context: 200_000, output: 32_000 },
  api: { id: "test", npm: "@ai-sdk/openai-compatible" },
  options: {},
} as unknown as Provider.Model
const agent = { name: "build", mode: "primary", permission: [], options: {} } as unknown as Agent.Info

// These tests are about interactive sessions, also when they run in a headless environment.
const mode = { run: process.env.ALTIMATE_RUN_MODE }
beforeEach(() => {
  process.env.ALTIMATE_RUN_MODE = "0"
})
afterEach(() => {
  if (mode.run === undefined) delete process.env.ALTIMATE_RUN_MODE
  else process.env.ALTIMATE_RUN_MODE = mode.run
})

async function conversation(directory: string) {
  const session = await Session.create({})
  const text = (messageID: MessageID, value: string, metadata?: Record<string, unknown>) =>
    Session.updatePart({
      id: PartID.ascending(),
      messageID,
      sessionID: session.id,
      type: "text",
      text: value,
      ...(metadata ? { metadata } : {}),
    })
  async function user(value?: string, opts: { id?: string; created?: number; metadata?: Record<string, unknown> } = {}) {
    const info = await Session.updateMessage({
      id: opts.id ? MessageID.make(opts.id) : MessageID.ascending(),
      sessionID: session.id,
      role: "user",
      time: { created: opts.created ?? Date.now() },
      agent: "build",
      model: ref,
    })
    if (value) await text(info.id, value, opts.metadata)
    return info
  }
  async function assistant(parentID: MessageID, value: string, summary = false) {
    const info = await Session.updateMessage({
      id: MessageID.ascending(),
      sessionID: session.id,
      role: "assistant",
      parentID,
      mode: "build",
      agent: "build",
      path: { cwd: directory, root: directory },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      ...ref,
      time: { created: Date.now(), completed: Date.now() },
      finish: "stop",
      ...(summary ? { summary: true } : {}),
    })
    await text(info.id, value)
  }
  async function compact(opts: { created?: number; tail?: MessageID; during?: () => Promise<unknown> } = {}) {
    const marker = await user(undefined, { created: opts.created })
    await Session.updatePart({
      id: PartID.ascending(),
      messageID: marker.id,
      sessionID: session.id,
      type: "compaction",
      auto: true,
      ...(opts.tail ? { tail_start_id: opts.tail } : {}),
    })
    await opts.during?.()
    await assistant(marker.id, "Summary of earlier work.", true)
  }
  async function reminders(target = session) {
    const messages = await MessageV2.filterCompacted(SessionPrompt.orderedStream(target.id))
    const result = await SessionPrompt.insertReminders({ messages, agent, session: target, model })
    return result.trustedReminderParts.map((part) => part.text)
  }
  return { session, user, assistant, compact, reminders }
}

const it = withLegacyInstanceRunner(testEffect(Layer.empty))

const inConversation = (run: (chat: Awaited<ReturnType<typeof conversation>>) => Promise<void>) =>
  Effect.gen(function* () {
    const { directory } = yield* TestInstance
    yield* Effect.promise(async () => run(await conversation(directory)))
  })

it.instance(
  "the system-prompt reminder is identical before and after the user's next message",
  () =>
    inConversation(async ({ user, assistant, compact, reminders }) => {
      const task = await user("Rename the output file to final_report.csv and keep every column.")
      await assistant(task.id, "Done.")
      expect(await reminders()).toEqual([])

      await compact()
      const before = await reminders()
      expect(before).toHaveLength(1)
      expect(before[0]).toContain("Rename the output file to final_report.csv")

      const next = await user("Now also document the new file in the README.")
      expect(await reminders()).toEqual(before)
      await assistant(next.id, "Documented.")
      expect(await reminders()).toEqual(before)
    }),
  { git: true },
)

it.instance(
  "a request stored in the same millisecond as the compaction is still the one pinned",
  () =>
    inConversation(async ({ user, compact, reminders }) => {
      const created = Date.now()
      await user("Old request: migrate the staging schema.", { created: created - 10 })
      // A caller-provided ID that sorts after the compaction marker's.
      await user("Newer request: rename the output file.", { id: "msg_zzz_custom", created })
      await compact({ created })
      expect((await reminders()).join()).toContain("rename the output file")
    }),
  { git: true },
)

it.instance(
  "an earlier summary inside the retained tail does not bring back an older request",
  () =>
    inConversation(async ({ user, assistant, compact, reminders }) => {
      await user("Old request: migrate the staging schema.")
      let kept!: MessageID
      // Sent while the first summary is written, so a tail that starts here contains that summary.
      await compact({ during: async () => void (kept = (await user("Kept request: rename the output file.")).id) })
      const latest = await user("Latest request: document the new file.")
      await assistant(latest.id, "Documented.")
      await compact({ tail: kept })
      expect(await reminders()).toEqual([])
    }),
  { git: true },
)

it.instance(
  "a deleted request is no longer pinned",
  () =>
    inConversation(async ({ session, user, compact, reminders }) => {
      await user("Older request: list the tables.")
      const task = await user("Newer request: rename the output file.")
      await compact()
      expect((await reminders()).join()).toContain("rename the output file")
      await Session.removeMessage({ sessionID: session.id, messageID: task.id })
      expect((await reminders()).join()).toContain("list the tables")
    }),
  { git: true },
)

it.instance(
  "a replayed request is not pinned as well, also after a second replay or in a fork",
  () =>
    inConversation(async ({ session, user, compact, reminders }) => {
      const task = await user("Describe the attached chart in detail.")
      const replay = () => user("Describe the attached chart in detail.", { metadata: { replayOf: task.id } })
      await compact()
      expect(await reminders()).toHaveLength(1)
      await replay()
      expect(await reminders()).toEqual([])
      expect(await reminders(await Session.fork({ sessionID: session.id }))).toEqual([])
      await compact()
      await replay()
      expect(await reminders()).toEqual([])
      expect(await reminders(await Session.fork({ sessionID: session.id }))).toEqual([])
    }),
  { git: true },
)

it.instance(
  "replays of a deleted request are still one request in a fork",
  () =>
    inConversation(async ({ session, user, compact, reminders }) => {
      const task = await user("Describe the attached chart in detail.")
      const replay = () => user("Describe the attached chart in detail.", { metadata: { replayOf: task.id } })
      await compact()
      await replay()
      await compact()
      await replay()
      await Session.removeMessage({ sessionID: session.id, messageID: task.id })
      expect(await reminders()).toEqual([])
      expect(await reminders(await Session.fork({ sessionID: session.id }))).toEqual([])
    }),
  { git: true },
)

it.instance(
  "metadata that is not a message ID does not link two requests in a fork",
  () =>
    inConversation(async ({ session, user, compact, reminders }) => {
      const metadata = { replayOf: true }
      await user("First request: rename the output file.", { metadata })
      await compact()
      await user("Second request: document the new file.", { metadata })
      const before = await reminders()
      expect(before.join()).toContain("rename the output file")
      expect(await reminders(await Session.fork({ sessionID: session.id }))).toEqual(before)
    }),
  { git: true },
)
