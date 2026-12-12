import { describe, expect, beforeAll, beforeEach, afterAll } from "bun:test"
import { Effect, Layer, Ref } from "effect"
import { HttpClient, HttpClientResponse } from "effect/unstable/http"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Global } from "@opencode-ai/core/global"
import { ModelsDev } from "@opencode-ai/core/models-dev"
import { EventV2 } from "@opencode-ai/core/event"
import { it } from "./lib/effect"
import { chmod, readFile, rm, stat, writeFile, utimes, mkdir } from "fs/promises"
import path from "path"

// test/preload.ts pins OPENCODE_MODELS_PATH to a fixture so other tests can
// resolve providers without network. These tests need to drive the on-disk
// cache themselves and silence the eager refresh fork. Save/restore around
// the suite — never leak the mutation to subsequent test files in the same
// bun process.
const ORIGINAL_MODELS_PATH = Flag.OPENCODE_MODELS_PATH
const ORIGINAL_DISABLE_FETCH = Flag.OPENCODE_DISABLE_MODELS_FETCH
beforeAll(() => {
  Flag.OPENCODE_MODELS_PATH = undefined
  Flag.OPENCODE_DISABLE_MODELS_FETCH = true
})
afterAll(() => {
  Flag.OPENCODE_MODELS_PATH = ORIGINAL_MODELS_PATH
  Flag.OPENCODE_DISABLE_MODELS_FETCH = ORIGINAL_DISABLE_FETCH
})

const cacheFile = path.join(Global.Path.cache, "models.json")

const fixture: Record<string, ModelsDev.Provider> = {
  acme: {
    id: "acme",
    name: "Acme",
    env: ["ACME_API_KEY"],
    models: {
      "acme-1": {
        id: "acme-1",
        name: "Acme One",
        release_date: "2026-01-01",
        attachment: false,
        reasoning: false,
        temperature: true,
        tool_call: true,
        limit: { context: 128000, output: 8192 },
      },
    },
  },
}

const fixture2: Record<string, ModelsDev.Provider> = {
  beta: {
    id: "beta",
    name: "Beta",
    env: ["BETA_API_KEY"],
    models: {
      "beta-1": {
        id: "beta-1",
        name: "Beta One",
        release_date: "2026-02-01",
        attachment: false,
        reasoning: true,
        temperature: false,
        tool_call: false,
        limit: { context: 64000, output: 4096 },
      },
    },
  },
}

interface MockState {
  body: string
  status: number
  calls: Array<{ url: string; userAgent: string | null }>
}

const makeMockClient = (state: Ref.Ref<MockState>) =>
  HttpClient.make((request) =>
    Effect.gen(function* () {
      yield* Ref.update(state, (s) => ({
        ...s,
        calls: [...s.calls, { url: request.url, userAgent: request.headers["user-agent"] ?? null }],
      }))
      const s = yield* Ref.get(state)
      return HttpClientResponse.fromWeb(request, new Response(s.body, { status: s.status }))
    }),
  )

const buildLayer = (state: Ref.Ref<MockState>) =>
  // Layer.fresh is required: ModelsDev.layer is a module-level Layer constant,
  // and Effect.provide uses a process-global MemoMap by default — without fresh,
  // every test would reuse the cachedInvalidateWithTTL state from the first run.
  Layer.fresh(ModelsDev.layer).pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient, makeMockClient(state))),
    Layer.provide(FSUtil.defaultLayer),
    Layer.provide(EventV2.defaultLayer),
  )

const writeCacheText = (text: string, mtimeMs?: number) =>
  Effect.promise(async () => {
    await mkdir(Global.Path.cache, { recursive: true })
    await writeFile(cacheFile, text)
    if (mtimeMs !== undefined) {
      const t = mtimeMs / 1000
      await utimes(cacheFile, t, t)
    }
  })

const writeCache = (data: object, mtimeMs?: number) => writeCacheText(JSON.stringify(data), mtimeMs)

const provided = <A, E>(state: Ref.Ref<MockState>, eff: Effect.Effect<A, E, ModelsDev.Service>) =>
  eff.pipe(Effect.provide(buildLayer(state)))

beforeEach(async () => {
  await rm(cacheFile, { force: true })
})

afterAll(async () => {
  await rm(cacheFile, { force: true })
})

const initialState: MockState = {
  body: JSON.stringify(fixture),
  status: 200,
  calls: [],
}

describe("ModelsDev Service", () => {
  it.live("hosted core catalog never fetches on cold load or forced refresh", () =>
    Effect.gen(function* () {
      const previous = process.env.ALTIMATE_CODE_HOSTED
      process.env.ALTIMATE_CODE_HOSTED = "1"
      Flag.OPENCODE_DISABLE_MODELS_FETCH = false
      yield* Effect.addFinalizer(() => Effect.sync(() => {
        if (previous === undefined) delete process.env.ALTIMATE_CODE_HOSTED
        else process.env.ALTIMATE_CODE_HOSTED = previous
        Flag.OPENCODE_DISABLE_MODELS_FETCH = true
      }))
      const state = yield* Ref.make(initialState)
      yield* provided(state, Effect.gen(function* () {
        const service = yield* ModelsDev.Service
        expect(yield* service.get()).toEqual({})
        yield* service.refresh(true)
        expect((yield* Ref.get(state)).calls).toEqual([])
      }))
    }),
  )

  it.live("get() returns providers from disk when cache file exists", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture)
      const state = yield* Ref.make(initialState)
      const result = yield* provided(
        state,
        ModelsDev.Service.use((s) => s.get()),
      )
      expect(result).toEqual(fixture)
      const final = yield* Ref.get(state)
      expect(final.calls).toEqual([])
    }),
  )

  it.live("get() returns empty catalog when disk empty, fetch disabled, and no bundled snapshot is injected", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(initialState)
      const result = yield* provided(
        state,
        ModelsDev.Service.use((s) => s.get()),
      )
      expect(result).toEqual({})
      const final = yield* Ref.get(state)
      expect(final.calls).toEqual([])
    }),
  )

  // Fetching is on only inside `eff`. `provided` builds the layer before that, with fetching off, so the
  // layer's eager background refresh never starts and every request a test sees is the one under test.
  const withFetch = <A, E, R>(eff: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        Flag.OPENCODE_DISABLE_MODELS_FETCH = false
      }),
      () => eff,
      // Back to this suite's value (beforeAll); afterAll restores the original.
      () =>
        Effect.sync(() => {
          Flag.OPENCODE_DISABLE_MODELS_FETCH = true
        }),
    )
  const getWithFetch = (state: Ref.Ref<MockState>) =>
    provided(state, withFetch(ModelsDev.Service.use((s) => s.get())))
  const cacheText = Effect.promise(() => readFile(cacheFile, "utf8").catch(() => "absent"))
  const withHostSnapshot = <A, E, R>(load: Parameters<typeof ModelsDev.provideSnapshot>[0], eff: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => ModelsDev.provideSnapshot(load)),
      () => eff,
      () => Effect.sync(() => ModelsDev.provideSnapshot(undefined)),
    )

  it.live("get() recovers from a corrupted cache file by fetching a fresh catalog", () =>
    Effect.gen(function* () {
      yield* writeCacheText("{")
      const state = yield* Ref.make({ ...initialState, body: JSON.stringify(fixture2) })
      expect(yield* getWithFetch(state)).toEqual(fixture2)
      expect(yield* cacheText).toBe(JSON.stringify(fixture2))
      expect((yield* Ref.get(state)).calls.length).toBe(1)
    }),
  )

  it.live("get() serves an empty catalogue when the first fetch fails", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make({ ...initialState, status: 503, body: "unavailable" })
      expect(yield* getWithFetch(state)).toEqual({})
      expect((yield* Ref.get(state)).calls.length).toBeGreaterThanOrEqual(1)
      expect(yield* cacheText).toBe("absent")
    }),
  )

  it.live("get() serves an empty catalogue when models.dev answers with a body that is not JSON", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make({ ...initialState, body: "<html>sign in to this network</html>" })
      expect(yield* getWithFetch(state)).toEqual({})
      expect(yield* cacheText).toBe("absent")
    }),
  )

  it.live("JSON that isn't a catalogue is neither served nor cached", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make({ ...initialState, body: JSON.stringify({ error: "blocked by proxy" }) })
      expect(yield* getWithFetch(state)).toEqual({})
      expect(yield* cacheText).toBe("absent")
    }),
  )

  it.live("a cache file that is JSON but not a catalogue is dropped, not served", () =>
    Effect.gen(function* () {
      yield* writeCache({ error: "blocked by proxy" })
      const state = yield* Ref.make(initialState)
      const result = yield* provided(
        state,
        ModelsDev.Service.use((s) => s.get()),
      )
      expect(result).toEqual({}) // fetching is off here, and there is no snapshot
      expect(yield* cacheText).toBe("absent")
    }),
  )

  it.live("a refresh that answers with something other than a catalogue leaves the cache as it was", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture)
      const state = yield* Ref.make({ ...initialState, body: JSON.stringify({ error: "blocked by proxy" }) })
      const result = yield* provided(
        state,
        Effect.gen(function* () {
          const svc = yield* ModelsDev.Service
          yield* svc.refresh(true)
          return yield* svc.get()
        }),
      )
      expect(result).toEqual(fixture)
      expect(yield* cacheText).toBe(JSON.stringify(fixture))
    }),
  )

  it.live("provider entries not shaped like one are left out", () =>
    Effect.gen(function* () {
      yield* writeCache({ ...fixture, broken: { id: "broken", name: "Broken" }, note: "not a provider" })
      const state = yield* Ref.make(initialState)
      const result = yield* provided(
        state,
        ModelsDev.Service.use((s) => s.get()),
      )
      expect(result).toEqual(fixture)
    }),
  )

  // A read-only folder blocks the write only where its mode is enforced: not on Windows, and not for root.
  const modeBlocksWrites = process.platform !== "win32" && process.getuid?.() !== 0
  ;(modeBlocksWrites ? it.live : it.live.skip)("a fetched catalogue is served even when the cache can't be written", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(initialState)
      const result = yield* Effect.acquireUseRelease(
        Effect.promise(async () => {
          await mkdir(Global.Path.cache, { recursive: true })
          const { mode } = await stat(Global.Path.cache)
          await chmod(Global.Path.cache, 0o555)
          return mode
        }),
        () => getWithFetch(state),
        (mode) => Effect.promise(() => chmod(Global.Path.cache, mode)),
      )
      expect(result).toEqual(fixture)
      expect(yield* cacheText).toBe("absent")
    }),
  )

  ;(modeBlocksWrites ? it.live : it.live.skip)("a refresh fills the empty catalogue even when the cache can't be written", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make({ ...initialState, status: 503, body: "unavailable" })
      const result = yield* Effect.acquireUseRelease(
        Effect.promise(async () => {
          await mkdir(Global.Path.cache, { recursive: true })
          const { mode } = await stat(Global.Path.cache)
          await chmod(Global.Path.cache, 0o555)
          return mode
        }),
        () =>
          provided(
            state,
            withFetch(
              Effect.gen(function* () {
                const svc = yield* ModelsDev.Service
                const before = yield* svc.get()
                yield* Ref.update(state, (s) => ({ ...s, status: 200, body: JSON.stringify(fixture) }))
                yield* svc.refresh(true)
                return { before, after: yield* svc.get() }
              }),
            ),
          ),
        (mode) => Effect.promise(() => chmod(Global.Path.cache, mode)),
      )
      expect(result.before).toEqual({})
      expect(result.after).toEqual(fixture)
      expect(yield* cacheText).toBe("absent")
    }),
  )

  it.live("a refresh that succeeds replaces the empty catalogue served after a failed fetch", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make({ ...initialState, status: 503, body: "unavailable" })
      const result = yield* provided(
        state,
        withFetch(
          Effect.gen(function* () {
            const svc = yield* ModelsDev.Service
            const before = yield* svc.get()
            yield* Ref.update(state, (s) => ({ ...s, status: 200, body: JSON.stringify(fixture) }))
            yield* svc.refresh(true)
            const after = yield* svc.get()
            return { before, after }
          }),
        ),
      )
      expect(result.before).toEqual({})
      expect(result.after).toEqual(fixture)
    }),
  )

  it.live("with no cache, get() serves the host's catalogue (provideSnapshot) without a fetch", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make({ ...initialState, status: 503, body: "unavailable" })
      expect(yield* withHostSnapshot(async () => fixture2, getWithFetch(state))).toEqual(fixture2)
      expect((yield* Ref.get(state)).calls).toEqual([])
    }),
  )

  it.live("a host catalogue that fails to load, or whose loader throws, counts as none: get() fetches", () =>
    Effect.gen(function* () {
      for (const load of [
        () => Promise.reject(new Error("no snapshot module")),
        () => {
          throw new Error("no snapshot module")
        },
      ]) {
        yield* Effect.promise(() => rm(cacheFile, { force: true }))
        const state = yield* Ref.make(initialState)
        expect(yield* withHostSnapshot(load, getWithFetch(state))).toEqual(fixture)
        expect((yield* Ref.get(state)).calls.length).toBe(1)
      }
    }),
  )

  it.live("get() is single-flight under concurrent calls", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture)
      const state = yield* Ref.make(initialState)
      const results = yield* provided(
        state,
        Effect.gen(function* () {
          const svc = yield* ModelsDev.Service
          return yield* Effect.all([svc.get(), svc.get(), svc.get(), svc.get(), svc.get()], {
            concurrency: "unbounded",
          })
        }),
      )
      for (const result of results) expect(result).toEqual(fixture)
    }),
  )

  it.live("get() caches across calls (later disk writes are ignored until invalidate)", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture)
      const state = yield* Ref.make(initialState)
      const first = yield* provided(
        state,
        Effect.gen(function* () {
          const svc = yield* ModelsDev.Service
          const a = yield* svc.get()
          // mutate disk between calls — cache should mask the change
          yield* writeCache(fixture2)
          const b = yield* svc.get()
          return { a, b }
        }),
      )
      expect(first.a).toEqual(fixture)
      expect(first.b).toEqual(fixture)
    }),
  )

  it.live("refresh(true) fetches via HttpClient and updates the cache", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture)
      const state = yield* Ref.make({ ...initialState, body: JSON.stringify(fixture2) })
      const result = yield* provided(
        state,
        Effect.gen(function* () {
          const svc = yield* ModelsDev.Service
          const before = yield* svc.get()
          yield* svc.refresh(true)
          const after = yield* svc.get()
          return { before, after }
        }),
      )
      expect(result.before).toEqual(fixture)
      expect(result.after).toEqual(fixture2)
      const final = yield* Ref.get(state)
      expect(final.calls.length).toBe(1)
      expect(final.calls[0].url).toContain("/api.json")
      expect(final.calls[0].userAgent).toContain("/cli")
    }),
  )

  it.live("refresh(false) skips fetch when on-disk file is fresh", () =>
    Effect.gen(function* () {
      // Fresh: mtime within the 5-minute TTL.
      yield* writeCache(fixture, Date.now() - 1000)
      const state = yield* Ref.make({ ...initialState, body: JSON.stringify(fixture2) })
      yield* provided(
        state,
        ModelsDev.Service.use((s) => s.refresh(false)),
      )
      const final = yield* Ref.get(state)
      expect(final.calls).toEqual([])
    }),
  )

  it.live("refresh(false) fetches when on-disk file is stale", () =>
    Effect.gen(function* () {
      // Stale: mtime 10 minutes ago, beyond the 5-minute TTL.
      yield* writeCache(fixture, Date.now() - 10 * 60 * 1000)
      const state = yield* Ref.make({ ...initialState, body: JSON.stringify(fixture2) })
      const after = yield* provided(
        state,
        Effect.gen(function* () {
          const svc = yield* ModelsDev.Service
          yield* svc.refresh(false)
          return yield* svc.get()
        }),
      )
      const final = yield* Ref.get(state)
      expect(final.calls.length).toBe(1)
      expect(after).toEqual(fixture2)
    }),
  )

  it.live("refresh swallows HTTP errors and leaves cache intact", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture)
      const state = yield* Ref.make({ ...initialState, status: 500, body: "boom" })
      const result = yield* provided(
        state,
        Effect.gen(function* () {
          const svc = yield* ModelsDev.Service
          yield* svc.refresh(true)
          return yield* svc.get()
        }),
      )
      expect(result).toEqual(fixture)
      // retryTransient retries 5xx, so calls may be > 1.
      const final = yield* Ref.get(state)
      expect(final.calls.length).toBeGreaterThanOrEqual(1)
    }),
  )
})
