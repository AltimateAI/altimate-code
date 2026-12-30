// The pinned-task reminder through the real session store: what `insertReminders` returns is what the loop puts in the
// system prompt on models that take reminders there, so it has to stay the same while the conversation continues.
import { afterEach, beforeEach, expect, spyOn } from "bun:test"
import { Effect, Layer } from "effect"
import type { Agent } from "../../src/agent/agent"
import type { Provider } from "../../src/provider/provider"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { Session } from "../../src/session"
import { MessageV2 } from "../../src/session/message-v2"
import { SessionPrompt } from "../../src/session/prompt"
import { MessageID, PartID } from "../../src/session/schema"
import { Database } from "../../src/storage/db"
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
// Reads reminders from the conversation instead of the system prompt.
const claude = {
  ...model,
  api: { id: "claude-sonnet-4-5", npm: "@ai-sdk/anthropic" },
  capabilities: { input: {}, output: {} },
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
  /** The conversation as a Claude model receives it. */
  async function sent() {
    const messages = await MessageV2.filterCompacted(SessionPrompt.orderedStream(session.id))
    const result = await SessionPrompt.insertReminders({ messages, agent, session, model: claude })
    return MessageV2.toModelMessages(result.messages, claude)
  }
  return { session, user, assistant, compact, reminders, sent }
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

const pinned = (messages: Awaited<ReturnType<typeof MessageV2.toModelMessages>>) =>
  messages.filter((message) => JSON.stringify(message).includes("last request before the conversation was compacted"))

for (const tail of [false, true]) {
  it.instance(
    `a Claude model gets each earlier message unchanged on later turns${tail ? ", with a retained tail" : ""}`,
    () =>
      inConversation(async ({ session, user, assistant, compact, sent }) => {
        const task = await user("Rename the output file to final_report.csv and keep every column.")
        await assistant(task.id, "Done.")
        // A tail can start in the middle of a turn, which leaves its request out.
        const kept = tail ? await user() : undefined
        if (kept) await assistant(kept.id, "Checked the columns.")
        await compact({ tail: kept?.id })

        let previous: Awaited<ReturnType<typeof sent>> = []
        for (const request of ["Document the file.", "Add a test.", "Update the changelog."]) {
          // IDs that sort backwards, because a caller's IDs say nothing about order.
          const next = await user(request, { id: `msg_zz${9 - previous.length}_${session.id}` })
          const messages = await sent()
          expect(pinned(messages)).toHaveLength(1)
          expect(JSON.stringify(pinned(messages))).toContain("Document the file.")
          expect(messages.slice(0, previous.length)).toEqual(previous)
          previous = messages
          await assistant(next.id, "Finished.")
        }
      }),
    { git: true },
  )
}

it.instance(
  "the next compaction moves the pin on a Claude model to the message after it",
  () =>
    inConversation(async ({ user, assistant, compact, sent }) => {
      await user("Rename the output file.")
      await compact()
      const second = await user("Document the new file.")
      await assistant(second.id, "Documented.")
      await compact()
      await user("Add a test.")
      const messages = pinned(await sent())
      expect(messages).toHaveLength(1)
      expect(JSON.stringify(messages)).toContain("Add a test.")
      expect(JSON.stringify(messages)).toContain("Document the new file.")
      expect(JSON.stringify(messages)).not.toContain("Rename the output file.")
    }),
  { git: true },
)

it.instance(
  "a database read that fails skips the reminder, not the turn",
  () =>
    inConversation(async ({ session, user, compact }) => {
      await user("Rename the output file.")
      await compact()
      await user("Document the new file.")
      const messages = await MessageV2.filterCompacted(SessionPrompt.orderedStream(session.id))
      const use = Database.use
      /** Fails the given read, counted from 1, and reports how many there were. */
      async function insert(failing: number) {
        let reads = 0
        const spy = spyOn(Database, "use").mockImplementation(((callback: Parameters<typeof use>[0]) => {
          if (++reads === failing) throw new Error("database is locked")
          return use(callback)
        }) as typeof use)
        try {
          const input = { messages: structuredClone(messages), agent, session, model: claude }
          const { trustedReminderParts } = await SessionPrompt.insertReminders(input)
          return { reads, pins: trustedReminderParts.length }
        } finally {
          spy.mockRestore()
        }
      }
      const normal = await insert(0)
      expect(normal.pins).toBe(1)
      expect(normal.reads).toBeGreaterThan(1)
      for (let read = 1; read <= normal.reads; read++) expect((await insert(read)).pins).toBe(0)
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
