// The pinned-task reminder through the real session store: what `insertReminders` returns is what the loop puts in the
// system prompt on models that take reminders there, so it has to stay the same while the conversation continues.
import { expect, test } from "bun:test"
import type { Agent } from "../../src/agent/agent"
import { Instance } from "../../src/project/instance"
import type { Provider } from "../../src/provider/provider"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { Session } from "../../src/session"
import { MessageV2 } from "../../src/session/message-v2"
import { SessionPrompt } from "../../src/session/prompt"
import { MessageID, PartID } from "../../src/session/schema"
import { tmpdir } from "../fixture/fixture"

const ref = { providerID: ProviderID.make("test"), modelID: ModelID.make("test") }
const model = {
  id: ref.modelID,
  providerID: ref.providerID,
  limit: { context: 200_000, output: 32_000 },
  api: { id: "test", npm: "@ai-sdk/openai-compatible" },
  options: {},
} as unknown as Provider.Model
const agent = { name: "build", mode: "primary", permission: [], options: {} } as unknown as Agent.Info

test("the system-prompt reminder is identical before and after the user's next message", async () => {
  await using dir = await tmpdir({ git: true })
  await Instance.provide({
    directory: dir.path,
    fn: async () => {
      const session = await Session.create({})
      const text = (messageID: MessageID, value: string) =>
        Session.updatePart({ id: PartID.ascending(), messageID, sessionID: session.id, type: "text", text: value })
      async function user(value?: string) {
        const info = await Session.updateMessage({
          id: MessageID.ascending(),
          sessionID: session.id,
          role: "user",
          time: { created: Date.now() },
          agent: "build",
          model: ref,
        })
        if (value) await text(info.id, value)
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
          path: { cwd: dir.path, root: dir.path },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          ...ref,
          time: { created: Date.now(), completed: Date.now() },
          finish: "stop",
          ...(summary ? { summary: true } : {}),
        })
        await text(info.id, value)
      }
      async function reminders() {
        const messages = await MessageV2.filterCompacted(MessageV2.stream(session.id))
        const result = await SessionPrompt.insertReminders({ messages, agent, session, model })
        return result.trustedReminderParts.map((part) => part.text)
      }

      const task = await user("Rename the output file to final_report.csv and keep every column.")
      await assistant(task.id, "Done.")
      expect(await reminders()).toEqual([])

      const marker = await user()
      await Session.updatePart({
        id: PartID.ascending(),
        messageID: marker.id,
        sessionID: session.id,
        type: "compaction",
        auto: true,
      })
      await assistant(marker.id, "Summary of earlier work.", true)
      const before = await reminders()
      expect(before).toHaveLength(1)
      expect(before[0]).toContain("Rename the output file to final_report.csv")

      const next = await user("Now also document the new file in the README.")
      expect(await reminders()).toEqual(before)
      await assistant(next.id, "Documented.")
      expect(await reminders()).toEqual(before)
    },
  })
})
