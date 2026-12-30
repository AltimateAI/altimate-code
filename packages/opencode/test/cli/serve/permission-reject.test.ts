import { describe, expect } from "bun:test"
import { createOpencodeClient } from "@opencode-ai/sdk/v2"
import { Effect } from "effect"
import { cliIt, type OpencodeCli } from "../../lib/cli-process"
import { testProviderConfig } from "../../lib/test-provider"
import { reply } from "../../lib/llm-server"

const COMMAND = { command: "git status --short", description: "Show changed files" }

/** Starts a turn in `serve`, the way the editor does, and returns once its command waits for approval. */
const waitForApproval = (opencode: OpencodeCli, home: string, env?: Record<string, string>) =>
  Effect.gen(function* () {
    const server = yield* opencode.serve({ env })
    const client = createOpencodeClient({ baseUrl: server.url, directory: home, throwOnError: true })
    return yield* Effect.promise(async () => {
      const sessionID = await start(client)
      const requestID = await until(async () => (await client.permission.list()).data!.at(0)?.id)
      return { client, sessionID, requestID }
    })
  })

async function until<T>(read: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const value = await read()
    if (value !== undefined) return value
    await Bun.sleep(50)
  }
  throw new Error("Timed out")
}

type Client = ReturnType<typeof createOpencodeClient>

async function start(client: Client) {
  const sessionID = (await client.session.create({ title: "approval" })).data!.id
  await client.session.promptAsync({
    sessionID,
    model: { providerID: "test", modelID: "test-model" },
    parts: [{ type: "text", text: "what changed?" }],
  })
  return sessionID
}

const finished = (client: Client, sessionID: string) =>
  until(async () => {
    const status = (await client.session.status()).data![sessionID]
    if (status && status.type !== "idle") return
    return (await client.session.messages({ sessionID })).data!
  })

const text = (messages: Awaited<ReturnType<typeof finished>>) =>
  messages
    .filter((message) => message.info.role === "assistant")
    .flatMap((message) => message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])))
    .join("\n")

describe("opencode serve: rejecting an approval", () => {
  cliIt.live(
    "the model answers without the rejected command",
    ({ llm, opencode, home }) =>
      Effect.gen(function* () {
        yield* llm.tool("bash", COMMAND)
        yield* llm.text("I could not run git, but here is what the files show.")
        const { client, sessionID, requestID } = yield* waitForApproval(opencode, home)
        yield* Effect.promise(() => client.permission.reply({ requestID, reply: "reject" }))
        const messages = yield* Effect.promise(() => finished(client, sessionID))
        expect(text(messages)).toContain("here is what the files show")
      }),
    90_000,
  )

  cliIt.live(
    "Stop ends the turn: the pending approval is rejected and the model is not asked again",
    ({ llm, opencode, home }) =>
      Effect.gen(function* () {
        yield* llm.tool("bash", COMMAND)
        yield* llm.text("SHOULD NOT BE REQUESTED")
        const { client, sessionID, requestID } = yield* waitForApproval(opencode, home)
        // The editor's Stop: abort, then reject what was pending.
        yield* Effect.promise(async () => {
          await client.session.abort({ sessionID })
          await client.permission.reply({ requestID, reply: "reject" }).catch(() => undefined)
        })
        const messages = yield* Effect.promise(() => finished(client, sessionID))
        expect(text(messages)).not.toContain("SHOULD NOT BE REQUESTED")
      }),
    90_000,
  )

  // altimate_change start — two approvals at once: Reject leaves the other, Stop clears both
  cliIt.live(
    "rejecting one of two waiting approvals leaves the other to answer",
    ({ llm, opencode, home }) =>
      Effect.gen(function* () {
        yield* llm.push(reply().tool("bash", COMMAND).tool("bash", { command: "touch notes.txt", description: "Create a notes file" }))
        yield* llm.text("Answered without git status.")
        const server = yield* opencode.serve()
        const client = createOpencodeClient({ baseUrl: server.url, directory: home, throwOnError: true })
        yield* Effect.promise(async () => {
          const sessionID = await start(client)
          const both = await until(async () => {
            const list = (await client.permission.list()).data!
            return list.length === 2 ? list : undefined
          })
          await client.permission.reply({ requestID: both[0].id, reply: "reject" })
          expect((await client.permission.list()).data!.map((p) => p.id)).toEqual([both[1].id])
          await client.permission.reply({ requestID: both[1].id, reply: "reject" })
          await finished(client, sessionID)
        })
      }),
    90_000,
  )

  cliIt.live(
    "Stop with two approvals waiting clears both and does not ask the model again",
    ({ llm, opencode, home }) =>
      Effect.gen(function* () {
        yield* llm.push(reply().tool("bash", COMMAND).tool("bash", { command: "touch notes.txt", description: "Create a notes file" }))
        yield* llm.text("SHOULD NOT BE REQUESTED")
        const server = yield* opencode.serve()
        const client = createOpencodeClient({ baseUrl: server.url, directory: home, throwOnError: true })
        const { messages, left } = yield* Effect.promise(async () => {
          const sessionID = await start(client)
          const both = await until(async () => {
            const list = (await client.permission.list()).data!
            return list.length === 2 ? list : undefined
          })
          // The editor's Stop: abort, then reject the approval on screen.
          await client.session.abort({ sessionID })
          await client.permission.reply({ requestID: both[0].id, reply: "reject" }).catch(() => undefined)
          const messages = await finished(client, sessionID)
          return { messages, left: (await client.permission.list()).data! }
        })
        expect(left).toEqual([])
        expect(text(messages)).not.toContain("SHOULD NOT BE REQUESTED")
      }),
    90_000,
  )
  // altimate_change end

  cliIt.live(
    "`continue_loop_on_deny: false` ends the turn at the rejection",
    ({ llm, opencode, home }) =>
      Effect.gen(function* () {
        yield* llm.tool("bash", COMMAND)
        yield* llm.text("SHOULD NOT BE REQUESTED")
        const config = { ...testProviderConfig(llm.url), experimental: { continue_loop_on_deny: false } }
        const env = { OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }
        const { client, sessionID, requestID } = yield* waitForApproval(opencode, home, env)
        yield* Effect.promise(() => client.permission.reply({ requestID, reply: "reject" }))
        const messages = yield* Effect.promise(() => finished(client, sessionID))
        expect(text(messages)).not.toContain("SHOULD NOT BE REQUESTED")
      }),
    90_000,
  )

  cliIt.live(
    "dismissing a question still ends the turn",
    ({ llm, opencode, home }) =>
      Effect.gen(function* () {
        const options = [{ label: "Yes", description: "Go on" }, { label: "No", description: "Stop" }]
        yield* llm.tool("question", { questions: [{ question: "Which one?", header: "Pick", options }] })
        yield* llm.text("SHOULD NOT BE REQUESTED")
        const config = { ...testProviderConfig(llm.url), permission: { question: "allow" } }
        const env = { OPENCODE_CONFIG_CONTENT: JSON.stringify(config), OPENCODE_ENABLE_QUESTION_TOOL: "1" }
        const server = yield* opencode.serve({ env })
        const client = createOpencodeClient({ baseUrl: server.url, directory: home, throwOnError: true })
        const messages = yield* Effect.promise(async () => {
          const sessionID = await start(client)
          const requestID = await until(async () => (await client.question.list()).data!.at(0)?.id)
          await client.question.reject({ requestID })
          return finished(client, sessionID)
        })
        expect(text(messages)).not.toContain("SHOULD NOT BE REQUESTED")
      }),
    90_000,
  )
})
