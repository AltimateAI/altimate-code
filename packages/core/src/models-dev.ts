import path from "path"
import { Context, Duration, Effect, Layer, Option, Schedule, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/unstable/http"
import { Global } from "./global"
import { Flag } from "./flag/flag"
// altimate_change start — hosted catalog reads must remain offline
import { Hosted } from "./flag/hosted"
// altimate_change end
import { Flock } from "./util/flock"
import { Hash } from "./util/hash"
import { FSUtil } from "./fs-util"
import { InstallationChannel, InstallationVersion } from "./installation/version"
import { EventV2 } from "./event"
import { LayerNode } from "./effect/layer-node"
import { httpClient } from "./effect/layer-node-platform"

export const CatalogModelStatus = Schema.Literals(["alpha", "beta", "deprecated"])
export type CatalogModelStatus = typeof CatalogModelStatus.Type

const USER_AGENT = `opencode/${InstallationChannel}/${InstallationVersion}/${Flag.OPENCODE_CLIENT}`

const CostTier = Schema.Struct({
  input: Schema.Finite,
  output: Schema.Finite,
  cache_read: Schema.optional(Schema.Finite),
  cache_write: Schema.optional(Schema.Finite),
  tier: Schema.Struct({
    type: Schema.Literal("context"),
    size: Schema.Finite,
  }),
})

const Cost = Schema.Struct({
  input: Schema.Finite,
  output: Schema.Finite,
  cache_read: Schema.optional(Schema.Finite),
  cache_write: Schema.optional(Schema.Finite),
  tiers: Schema.optional(Schema.Array(CostTier)),
  context_over_200k: Schema.optional(
    Schema.Struct({
      input: Schema.Finite,
      output: Schema.Finite,
      cache_read: Schema.optional(Schema.Finite),
      cache_write: Schema.optional(Schema.Finite),
    }),
  ),
})

export const Model = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  family: Schema.optional(Schema.String),
  release_date: Schema.String,
  attachment: Schema.Boolean,
  reasoning: Schema.Boolean,
  temperature: Schema.Boolean,
  tool_call: Schema.Boolean,
  interleaved: Schema.optional(
    Schema.Union([
      Schema.Literal(true),
      Schema.Struct({
        field: Schema.Literals(["reasoning", "reasoning_content", "reasoning_details"]),
      }),
    ]),
  ),
  cost: Schema.optional(Cost),
  limit: Schema.Struct({
    context: Schema.Finite,
    input: Schema.optional(Schema.Finite),
    output: Schema.Finite,
  }),
  modalities: Schema.optional(
    Schema.Struct({
      input: Schema.Array(Schema.Literals(["text", "audio", "image", "video", "pdf"])),
      output: Schema.Array(Schema.Literals(["text", "audio", "image", "video", "pdf"])),
    }),
  ),
  experimental: Schema.optional(
    Schema.Struct({
      modes: Schema.optional(
        Schema.Record(
          Schema.String,
          Schema.Struct({
            cost: Schema.optional(Cost),
            provider: Schema.optional(
              Schema.Struct({
                body: Schema.optional(Schema.Record(Schema.String, Schema.MutableJson)),
                headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
              }),
            ),
          }),
        ),
      ),
    }),
  ),
  status: Schema.optional(CatalogModelStatus),
  provider: Schema.optional(
    Schema.Struct({ npm: Schema.optional(Schema.String), api: Schema.optional(Schema.String) }),
  ),
})
export type Model = Schema.Schema.Type<typeof Model>

export const Provider = Schema.Struct({
  api: Schema.optional(Schema.String),
  name: Schema.String,
  env: Schema.Array(Schema.String),
  id: Schema.String,
  npm: Schema.optional(Schema.String),
  models: Schema.Record(Schema.String, Model),
})

export type Provider = Schema.Schema.Type<typeof Provider>

export const Event = {
  Refreshed: EventV2.define({
    type: "models-dev.refreshed",
    schema: {},
  }),
}

declare const OPENCODE_MODELS_DEV: Record<string, Provider> | undefined

// altimate_change start — a bundled catalogue the host process hands over at runtime
// A build that already ships the catalogue in its own module passes a loader for it here rather than defining
// OPENCODE_MODELS_DEV, which would embed a second copy of it in every bundle of the binary.
type SnapshotLoader = () => Promise<Record<string, Provider> | undefined>
let hostSnapshot: SnapshotLoader | undefined
export function provideSnapshot(load: SnapshotLoader | undefined) {
  hostSnapshot = load
}
// altimate_change end

// altimate_change start — only a catalogue is served or cached
// A proxy or captive portal can answer 200 with JSON that isn't one (`{"error": ...}`). Served, or read back
// from the cache on every start, it failed plugin boot, which reads `id`, `env` and `models` on each provider.
// The provider entries shaped that way, or undefined when there are none (the fork's loader keeps the same rule).
function catalogOf(value: unknown): Record<string, Provider> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const entries = Object.entries(value).filter(([, entry]) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false
    const { id, env, models } = entry as Record<string, unknown>
    return typeof id === "string" && Array.isArray(env) && !!models && typeof models === "object" && !Array.isArray(models)
  })
  return entries.length > 0 ? (Object.fromEntries(entries) as Record<string, Provider>) : undefined
}
// altimate_change end

export interface Interface {
  readonly get: () => Effect.Effect<Record<string, Provider>>
  readonly refresh: (force?: boolean) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ModelsDev") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const events = yield* EventV2.Service
    const http = HttpClient.filterStatusOk(
      (yield* HttpClient.HttpClient).pipe(
        HttpClient.retryTransient({
          retryOn: "errors-and-responses",
          times: 2,
          schedule: Schedule.exponential(200).pipe(Schedule.jittered),
        }),
      ),
    )

    const source = Flag.OPENCODE_MODELS_URL || "https://models.dev"
    const filepath = path.join(
      Global.Path.cache,
      source === "https://models.dev" ? "models.json" : `models-${Hash.fast(source)}.json`,
    )
    const ttl = Duration.minutes(5)
    const lockKey = `models-dev:${filepath}`

    const fresh = Effect.fnUntraced(function* () {
      const stat = yield* fs.stat(filepath).pipe(Effect.catch(() => Effect.succeed(undefined)))
      if (!stat) return false
      const mtime = Option.getOrElse(stat.mtime, () => new Date(0)).getTime()
      return Date.now() - mtime < Duration.toMillis(ttl)
    })

    const fetchApi = Effect.fn("ModelsDev.fetchApi")(function* () {
      return yield* HttpClientRequest.get(`${source}/api.json`).pipe(
        HttpClientRequest.setHeader("User-Agent", USER_AGENT),
        http.execute,
        Effect.flatMap((res) => res.text),
        Effect.timeout("10 seconds"),
      )
    })

    const loadFromDisk = fs.readJson(Flag.OPENCODE_MODELS_PATH ?? filepath).pipe(
      Effect.catch((error) => {
        if (
          Flag.OPENCODE_MODELS_PATH === undefined &&
          error._tag === "FileSystemError" &&
          error.method === "readJson"
        ) {
          return fs.remove(filepath, { force: true }).pipe(Effect.ignore, Effect.as(undefined))
        }
        return Effect.succeed(undefined)
      }),
      // altimate_change start — a cache that isn't a catalogue is dropped like a corrupt one
      Effect.flatMap((v) => {
        if (v === undefined) return Effect.succeed(undefined)
        const catalogue = catalogOf(v)
        if (catalogue || Flag.OPENCODE_MODELS_PATH !== undefined) return Effect.succeed(catalogue)
        return fs.remove(filepath, { force: true }).pipe(Effect.ignore, Effect.as(undefined))
      }),
      // altimate_change end
    )

    // altimate_change start — with no build-time snapshot, the host's (provideSnapshot)
    const loadSnapshot = Effect.promise(async () => {
      if (typeof OPENCODE_MODELS_DEV !== "undefined") return OPENCODE_MODELS_DEV
      if (!hostSnapshot) return undefined
      // A loader that throws, synchronously or not, counts as no snapshot.
      try {
        return await hostSnapshot()
      } catch {
        return undefined
      }
    })
    // altimate_change end

    // altimate_change start — fetch and check, then write, as separate steps
    // Only a catalogue (`catalogOf`) is written to the cache. A failed write is logged and the catalogue still
    // returned, so `populate` serves it and `refresh` still invalidates (the next load fetches it again).
    const fetchCatalogue = Effect.fn("ModelsDev.fetchCatalogue")(function* () {
      const text = yield* fetchApi()
      const catalogue = catalogOf(yield* Effect.try({ try: () => JSON.parse(text) as unknown, catch: (error) => error }))
      if (!catalogue) return yield* Effect.fail(new Error("models.dev answered with JSON that is not a catalogue"))
      return { text, catalogue }
    })

    const writeCache = Effect.fn("ModelsDev.writeCache")(function* (text: string) {
      const tempfile = `${filepath}.${process.pid}.${Date.now()}.tmp`
      yield* fs.writeWithDirs(tempfile, text).pipe(
        Effect.andThen(fs.rename(tempfile, filepath)),
        Effect.catch((error) =>
          Effect.gen(function* () {
            yield* fs.remove(tempfile, { force: true }).pipe(Effect.ignore)
            return yield* Effect.fail(error)
          }),
        ),
      )
    })

    const fetchAndWrite = Effect.fn("ModelsDev.fetchAndWrite")(function* () {
      const { text, catalogue } = yield* fetchCatalogue()
      yield* writeCache(text).pipe(
        Effect.catch((error) => Effect.logWarning("Failed to write the models cache; using the catalogue anyway", { error })),
      )
      return catalogue
    })
    // altimate_change end

    const populate = Effect.gen(function* () {
      const fromDisk = yield* loadFromDisk
      if (fromDisk) return fromDisk
      const snapshot = yield* loadSnapshot
      if (snapshot) return snapshot
      // altimate_change start — hosted mode permits disk and bundled metadata only
      if (Hosted.enabled() || Flag.OPENCODE_DISABLE_MODELS_FETCH) return {}
      // altimate_change end
      // Flock is cross-process: concurrent opencode CLIs can race on this cache file.
      // altimate_change start — a failed first load serves an empty catalogue instead of dying
      // Plugin boot waits on this load, and agent state and every prompt wait on plugin boot, so
      // dying here failed all of them on a machine with no cache that could not reach models.dev.
      // The empty catalogue lasts until a refresh succeeds: `refresh` invalidates it and publishes
      // `Refreshed`, and the models-dev plugin reloads.
      const loaded = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Flock.effect(lockKey)
          return yield* fetchAndWrite()
        }),
      ).pipe(
        Effect.catch((error) =>
          Effect.logError("Failed to load models.dev; serving an empty catalogue until a refresh succeeds", {
            error,
          }).pipe(Effect.as(undefined)),
        ),
      )
      return loaded ?? {}
      // altimate_change end
    }).pipe(Effect.withSpan("ModelsDev.populate"), Effect.orDie)

    const [cachedGet, invalidate] = yield* Effect.cachedInvalidateWithTTL(populate, Duration.infinity)

    const get = (): Effect.Effect<Record<string, Provider>> => cachedGet

    const refresh = Effect.fn("ModelsDev.refresh")(function* (force = false) {
      // altimate_change start — assessment mode contacts no catalog host, even when asked to refresh;
      // hosted mode also gates explicit refreshes
      if (Flag.ALTIMATE_ASSESSMENT_MODE || Hosted.enabled()) return
      // altimate_change end
      if (!force && (yield* fresh())) return
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Flock.effect(lockKey)
          // Re-check under the lock: another process may have refreshed between
          // our outer check and lock acquisition.
          if (!force && (yield* fresh())) return
          yield* fetchAndWrite()
          yield* invalidate
          yield* events.publish(Event.Refreshed, {})
        }),
      ).pipe(
        Effect.tapCause((cause) => Effect.logError("Failed to fetch models.dev", { cause: cause })),
        Effect.ignore,
      )
    })

    // altimate_change start — do not start the hosted refresh fiber
    if (!Hosted.enabled() && !Flag.OPENCODE_DISABLE_MODELS_FETCH && !process.argv.includes("--get-yargs-completions")) {
      // Schedule.spaced runs the effect once, then waits between completions.
      yield* Effect.forkScoped(refresh().pipe(Effect.repeat(Schedule.spaced("60 minutes")), Effect.ignore))
    }

    // altimate_change end

    return Service.of({ get, refresh })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(FSUtil.defaultLayer),
  Layer.provide(EventV2.defaultLayer),
)
export const node = LayerNode.make(layer, [FSUtil.node, EventV2.node, httpClient])

export * as ModelsDev from "./models-dev"
