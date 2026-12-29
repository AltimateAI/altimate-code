/**
 * A summary is written by the chat's own last request with the summary prompt appended, so the provider reads the
 * chat from its prompt cache. Anything that request cannot do falls back to the separate, tool-less summary request.
 */
import { expect, spyOn } from "bun:test"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Session } from "@/session/session"
import { Session as LegacySession } from "../../src/session"
import { InstanceRef } from "@/effect/instance-ref"
import { Instance } from "../../src/project/instance"
import { MessageV2 } from "../../src/session/message-v2"
import { NudgeArbiter } from "../../src/session/nudge"
import { GlobalBus } from "../../src/bus/global"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionSummary } from "../../src/session/summary"
import { Database } from "@opencode-ai/core/database/database"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { awaitWithTimeout, testEffect } from "../lib/effect"
import { TestLLMServer, httpError, raw, reply, type Item } from "../lib/llm-server"
import { provideTmpdirServerLegacy } from "./legacy-instance"
import { LSP } from "@/lsp/lsp"
import { MCP } from "../../src/mcp"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { RuntimeFlags } from "@/effect/runtime-flags"

const mcp = Layer.succeed(
  MCP.Service,
  MCP.Service.of({
    status: () => Effect.succeed({}),
    clients: () => Effect.succeed({}),
    tools: () => Effect.succeed({}),
    prompts: () => Effect.succeed({}),
    resources: () => Effect.succeed({}),
    add: () => Effect.succeed({ status: { status: "disabled" as const } }),
    connect: () => Effect.void,
    disconnect: () => Effect.void,
    remove: () => Effect.void,
    getPrompt: () => Effect.succeed(undefined),
    readResource: () => Effect.succeed(undefined),
    startAuth: () => Effect.die("unexpected MCP auth"),
    authenticate: () => Effect.die("unexpected MCP auth"),
    finishAuth: () => Effect.die("unexpected MCP auth"),
    removeAuth: () => Effect.void,
    supportsOAuth: () => Effect.succeed(false),
    hasStoredTokens: () => Effect.succeed(false),
    getAuthStatus: () => Effect.succeed("not_authenticated" as const),
    entry: () => Effect.succeed(undefined),
    listMeta: () => Effect.succeed(undefined),
    snapshot: () => Effect.succeed({ tools: {}, meta: undefined }),
  }),
)

const lsp = Layer.succeed(
  LSP.Service,
  LSP.Service.of({
    init: () => Effect.void,
    status: () => Effect.succeed([]),
    hasClients: () => Effect.succeed(false),
    touchFile: () => Effect.void,
    diagnostics: () => Effect.succeed({}),
    hover: () => Effect.succeed(undefined),
    definition: () => Effect.succeed([]),
    references: () => Effect.succeed([]),
    implementation: () => Effect.succeed([]),
    documentSymbol: () => Effect.succeed([]),
    workspaceSymbol: () => Effect.succeed([]),
    prepareCallHierarchy: () => Effect.succeed([]),
    incomingCalls: () => Effect.succeed([]),
    outgoingCalls: () => Effect.succeed([]),
  }),
)

const root = LayerNode.group([
  SessionPrompt.node,
  Session.node,
  SessionProjector.node,
  SessionSummary.node,
  Database.node,
  CrossSpawnSpawner.node,
  LayerNode.make(TestLLMServer.layer, []),
])
const it = testEffect(
  LayerNode.buildLayer(root, {
    replacements: [
      LayerNode.replace(MCP.node, mcp),
      LayerNode.replace(LSP.node, lsp),
      LayerNode.replace(RuntimeFlags.node, RuntimeFlags.layer({ experimentalEventSystem: true })),
    ],
  }),
)

const providerCfg = (url: string) => ({
  provider: {
    "altimate-backend": {
      name: "Altimate (test)",
      id: "altimate-backend",
      env: [],
      npm: "@ai-sdk/openai-compatible",
      models: {
        "test-model": {
          id: "test-model",
          name: "Test Model",
          attachment: false,
          reasoning: false,
          temperature: false,
          tool_call: true,
          release_date: "2025-01-01",
          limit: { context: 100000, output: 10000 },
          cost: { input: 0, output: 0 },
          options: {},
        },
      },
      options: { apiKey: "test-key", baseURL: url },
    },
  },
  model: "altimate-backend/test-model",
})


type Body = { messages: { role: string; content?: unknown; tool_calls?: unknown }[]; tools?: unknown[]; tool_choice?: unknown }

const SUMMARY = "## Goal\nCarry on with the files."
// Past the overflow threshold of the 100k window, and read almost entirely from the cache.
const step = (cached: number) =>
  reply().tool("glob", { pattern: "*.sql" }).usage({ input: 82_000, output: 50, cached }).item()

const run = (replies: Item[], check: (bodies: Body[], summary: any) => void) =>
  provideTmpdirServerLegacy(
    Effect.fnUntraced(function* ({ llm }) {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({
        title: "summarized chat",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      const errors: unknown[] = []
      const onEvent = (event: { payload: any }) => {
        if (event.payload?.type === LegacySession.Event.Error.type) errors.push(event.payload.properties)
      }
      GlobalBus.on("event", onEvent)
      yield* Effect.addFinalizer(() => Effect.sync(() => GlobalBus.off("event", onEvent)))
      yield* llm.push(...replies)
      yield* prompt.prompt({ sessionID: session.id, parts: [{ type: "text", text: "Tidy the SQL files." }] })
      // A session error fails a headless run even when the separate request then writes the summary.
      expect(errors).toEqual([])
      const messages = yield* sessions.messages({ sessionID: session.id })
      const summaries = messages.filter((m) => m.info.role === "assistant" && m.info.summary === true)
      expect(summaries).toHaveLength(1)
      expect(summaries[0]!.info).not.toHaveProperty("error")
      expect(summaries[0]!.parts.filter((part) => part.type === "text").map((part) => part.text)).toEqual([SUMMARY])
      expect(summaries[0]!.parts.filter((part) => part.type === "tool")).toEqual([])
      check((yield* llm.hits).map((hit) => hit.body as Body), summaries[0])
    }),
    { git: true, config: providerCfg },
  )

const cutOff = raw({
  chunks: [
    { choices: [{ index: 0, delta: { role: "assistant", content: "## Goal\nCarry on wi" } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "length" }] },
  ],
})
const partial = [{ choices: [{ index: 0, delta: { role: "assistant", content: "## Goal\nCarry on wi" } }] }]
const unfinished = raw({ chunks: partial })
const dropped = raw({ chunks: partial, reset: true })
const repeated = () => {
  const out = reply()
  for (let i = 0; i < 3; i++) out.tool("glob", { pattern: "never-run-*.md" })
  return out.item()
}
const summary = () => reply().text(SUMMARY).stop().usage({ input: 84_000, output: 200, cached: 82_000 }).item()
const final = () => reply().text("All done.").stop().item()

// The cache breakpoint belongs on the newest messages, so it moves with every request.
const text = (messages: Body["messages"]) =>
  JSON.stringify(messages, (key, value) => (key === "cache_control" ? undefined : value))

const expectReused = (body: Body, chat: Body) => {
  // The same text, not just an equivalent object: a reordered key also misses the cache.
  expect(text(body.messages.slice(0, chat.messages.length))).toBe(text(chat.messages))
  expect(JSON.stringify(body.tools)).toBe(JSON.stringify(chat.tools))
  expect(body.tool_choice).toEqual(chat.tool_choice)
  expect(chat.tools!.length).toBeGreaterThan(0)
  const added = body.messages.slice(chat.messages.length)
  // Sent once, so writing it to the cache would only cost more.
  expect(JSON.stringify(added)).not.toContain("cache_control")
  expect(JSON.stringify(body.messages.slice(0, chat.messages.length))).toContain("cache_control")
  expect(added.map((message) => message.role)).toEqual(["assistant", "tool", "user"])
  expect(JSON.stringify(added.at(-1))).toContain("Do not continue the task or call tools.")
}
const expectSeparate = (body: Body) => {
  expect(body.tools ?? []).toEqual([])
  expect(JSON.stringify(body.messages)).toContain("Provide a detailed prompt for continuing our conversation")
}

it.live(
  "the summary request is the chat's last request with the reply and the summary prompt appended",
  () =>
    run([step(80_000), summary(), final()], (bodies) => {
      expect(bodies).toHaveLength(3)
      expectReused(bodies[1]!, bodies[0]!)
    }),
  { timeout: 30_000 },
)

it.live(
  "a tool call instead of a summary is not run, and a separate request writes the summary",
  () =>
    run(
      [step(80_000), reply().text("Let me check.").tool("glob", { pattern: "never-run-*.md" }).item(), summary(), final()],
      (bodies) => {
        expect(bodies).toHaveLength(4)
        expectReused(bodies[1]!, bodies[0]!)
        expectSeparate(bodies[2]!)
        expect(JSON.stringify(bodies[3])).not.toContain("never-run-")
      },
    ),
  { timeout: 30_000 },
)

for (const [name, unusable] of [
  ["an empty reply", () => reply().stop().item()],
  ["a summary cut off at the output limit", () => cutOff],
  ["a summary without a finish reason", () => unfinished],
  ["a summary whose connection was reset", () => dropped],
  ["a reply blocked by the content filter", () => reply().text("## Goal").contentFilter().item()],
  ["a rejected request", () => httpError(400, { error: { message: "unsupported request" } })],
  ["an overloaded provider", () => httpError(503, { error: { message: "overloaded" } })],
  ["the same tool call three times", repeated],
] as const)
  it.live(
    `${name} falls back to a separate request`,
    () =>
      run([step(80_000), unusable(), summary(), final()], (bodies) => {
        expect(bodies).toHaveLength(4)
        expectReused(bodies[1]!, bodies[0]!)
        expectSeparate(bodies[2]!)
      }),
    { timeout: 30_000 },
  )

it.live(
  "a directive added while sending the chat's request is part of the reused request",
  () => {
    const runMode = process.env.ALTIMATE_RUN_MODE
    process.env.ALTIMATE_RUN_MODE = "1"
    const take = spyOn(NudgeArbiter, "take").mockImplementationOnce(() => ({
      source: "starvation_breaker",
      kind: "starvation",
      text: "Write the files now.",
    }))
    return run([step(80_000), summary(), final()], (bodies) => {
      expect(JSON.stringify(bodies[0])).toContain("Write the files now.")
      expectReused(bodies[1]!, bodies[0]!)
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          take.mockRestore()
          if (runMode === undefined) delete process.env.ALTIMATE_RUN_MODE
          else process.env.ALTIMATE_RUN_MODE = runMode
        }),
      ),
    )
  },
  { timeout: 30_000 },
)

it.live(
  "a rejected summary is reopened in storage before its parts are removed",
  () => {
    const removePart = LegacySession.removePart
    const finishes: unknown[] = []
    const spy = spyOn(LegacySession, "removePart").mockImplementation((async (input: any) => {
      const { info } = MessageV2.get({ sessionID: input.sessionID, messageID: input.messageID })
      finishes.push(info.role === "assistant" && info.finish)
      return removePart(input)
    }) as any)
    return run([step(80_000), cutOff, summary(), final()], () => {
      expect(finishes.length).toBeGreaterThan(0)
      expect(finishes.every((finish) => finish === undefined)).toBe(true)
    }).pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())))
  },
  { timeout: 30_000 },
)

it.live(
  "cancelling the summary neither keeps the partial text nor sends another request",
  () =>
    provideTmpdirServerLegacy(
      Effect.fnUntraced(function* ({ llm }) {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const session = yield* sessions.create({
          title: "cancelled summary",
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        })
        yield* llm.push(step(80_000), reply().text("## Goal\nCarry on wi").hang().item(), summary())
        const errors: unknown[] = []
        const partialText = yield* Deferred.make<void>()
        const onEvent = (event: { payload: any }) => {
          const { type, properties } = event.payload ?? {}
          if (type === LegacySession.Event.Error.type) errors.push(properties)
          if (type === MessageV2.Event.PartDelta.type && properties.delta.includes("Carry on wi"))
            Deferred.doneUnsafe(partialText, Effect.void)
        }
        GlobalBus.on("event", onEvent)
        yield* Effect.addFinalizer(() => Effect.sync(() => GlobalBus.off("event", onEvent)))
        const instance = (yield* InstanceRef)!
        const running = yield* prompt
          .prompt({ sessionID: session.id, parts: [{ type: "text", text: "Tidy the SQL files." }] })
          .pipe(Effect.forkChild)
        yield* awaitWithTimeout(Deferred.await(partialText), "the partial summary never arrived", "20 seconds")
        // The wait resumes outside the instance that owns the running prompt.
        yield* Effect.promise(() => Instance.restore(instance, () => SessionPrompt.cancel(session.id)))
        yield* Fiber.await(running)

        expect(yield* llm.hits).toHaveLength(2)
        const messages = yield* sessions.messages({ sessionID: session.id })
        const cancelled = messages.find((m) => m.info.role === "assistant" && m.info.summary === true)!
        expect(cancelled.info).toMatchObject({ error: { name: "MessageAbortedError" } })
        expect(cancelled.info).not.toHaveProperty("finish", "stop")
        expect(cancelled.parts.filter((part) => part.type === "text")).toEqual([])
        expect(errors).toHaveLength(1)
      }),
      { git: true, config: providerCfg },
    ),
  { timeout: 30_000 },
)

it.live(
  "a chat the provider did not read from its cache is summarized with the smaller separate request",
  () =>
    run([step(40_000), summary(), final()], (bodies) => {
      expect(bodies).toHaveLength(3)
      expectSeparate(bodies[1]!)
    }),
  { timeout: 30_000 },
)
