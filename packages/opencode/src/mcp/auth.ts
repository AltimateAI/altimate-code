import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import path from "path"
import { serviceUse } from "@opencode-ai/core/effect/service-use"
import { Global } from "@opencode-ai/core/global"
import { Effect, Layer, Context, Option, Schema } from "effect"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { EffectFlock } from "@opencode-ai/core/util/effect-flock"

export const Tokens = Schema.Struct({
  accessToken: Schema.mutableKey(Schema.String),
  refreshToken: Schema.mutableKey(Schema.optional(Schema.String)),
  expiresAt: Schema.mutableKey(Schema.optional(Schema.Number)),
  scope: Schema.mutableKey(Schema.optional(Schema.String)),
})
export type Tokens = Schema.Schema.Type<typeof Tokens>

export const ClientInfo = Schema.Struct({
  clientId: Schema.mutableKey(Schema.String),
  clientSecret: Schema.mutableKey(Schema.optional(Schema.String)),
  clientIdIssuedAt: Schema.mutableKey(Schema.optional(Schema.Number)),
  clientSecretExpiresAt: Schema.mutableKey(Schema.optional(Schema.Number)),
})
export type ClientInfo = Schema.Schema.Type<typeof ClientInfo>

export const Entry = Schema.Struct({
  tokens: Schema.mutableKey(Schema.optional(Tokens)),
  clientInfo: Schema.mutableKey(Schema.optional(ClientInfo)),
  codeVerifier: Schema.mutableKey(Schema.optional(Schema.String)),
  oauthState: Schema.mutableKey(Schema.optional(Schema.String)),
  serverUrl: Schema.mutableKey(Schema.optional(Schema.String)),
})
export type Entry = Schema.Schema.Type<typeof Entry>

const decodeAuthData = Schema.decodeUnknownOption(Schema.Record(Schema.String, Entry))
type AuthData = Record<string, Entry>

const filepath = path.join(Global.Path.data, "mcp-auth.json")
const lockKey = `mcp-auth:${filepath}`

export interface Interface {
  readonly all: () => Effect.Effect<Record<string, Entry>>
  readonly get: (mcpName: string) => Effect.Effect<Entry | undefined>
  readonly getForUrl: (mcpName: string, serverUrl: string) => Effect.Effect<Entry | undefined>
  readonly set: (mcpName: string, entry: Entry, serverUrl?: string) => Effect.Effect<void>
  // altimate_change start — with `current`, removes only while it still holds, checked inside the lock
  readonly remove: (mcpName: string, current?: () => boolean) => Effect.Effect<void>
  // altimate_change end
  readonly updateTokens: (mcpName: string, tokens: Tokens, serverUrl?: string) => Effect.Effect<void>
  readonly updateClientInfo: (mcpName: string, clientInfo: ClientInfo, serverUrl?: string) => Effect.Effect<void>
  readonly updateCodeVerifier: (mcpName: string, codeVerifier: string) => Effect.Effect<void>
  readonly clearCodeVerifier: (mcpName: string) => Effect.Effect<void>
  // altimate_change start — with `current`, stores the state only while it still holds, checked inside the lock
  readonly updateOAuthState: (mcpName: string, oauthState: string, current?: () => boolean) => Effect.Effect<void>
  // altimate_change end
  readonly getOAuthState: (mcpName: string) => Effect.Effect<string | undefined>
  // altimate_change start — with `expected`, clears only while the stored state is still that one
  readonly clearOAuthState: (mcpName: string, expected?: string) => Effect.Effect<void>
  // altimate_change end
  readonly isTokenExpired: (mcpName: string) => Effect.Effect<boolean | null>
  // altimate_change start — token refresh across processes, see McpOAuthProvider.tokens
  /**
   * Runs `body` holding a cross-process lock for this server's token refresh. The lock is not the
   * auth file's, so `body` may read and write the file. `body` should not reject.
   */
  readonly withRefreshLock: <A>(mcpName: string, body: () => Promise<A>) => Effect.Effect<A>
  /** Clears the stored tokens; with `current`, only while it holds for them, checked inside the lock. */
  readonly clearTokens: (mcpName: string, current?: (tokens: Tokens) => boolean) => Effect.Effect<void>
  readonly clearClientInfo: (mcpName: string) => Effect.Effect<void>
  // altimate_change end
}

export class Service extends Context.Service<Service, Interface>()("@opencode/McpAuth") {}

export const use = serviceUse(Service)

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const flock = yield* EffectFlock.Service

    const read = Effect.fn("McpAuth.read")(function* () {
      return yield* fs.readJson(filepath).pipe(
        Effect.map((data): AuthData => Option.getOrElse(decodeAuthData(data), () => ({}) as AuthData) as AuthData),
        Effect.catch(() => Effect.succeed({} as AuthData)),
      )
    })

    const all = Effect.fn("McpAuth.all")(function* () {
      return yield* read().pipe(flock.withLock(lockKey), Effect.orDie)
    })

    const mutate = Effect.fn("McpAuth.mutate")(function* (update: (data: AuthData) => AuthData | undefined) {
      yield* Effect.gen(function* () {
        const next = update(yield* read())
        if (!next) return
        yield* fs.writeJson(filepath, next, 0o600).pipe(Effect.orDie)
      }).pipe(flock.withLock(lockKey), Effect.orDie)
    })

    const get = Effect.fn("McpAuth.get")(function* (mcpName: string) {
      const data = yield* all()
      return data[mcpName]
    })

    const getForUrl = Effect.fn("McpAuth.getForUrl")(function* (mcpName: string, serverUrl: string) {
      const entry = yield* get(mcpName)
      if (!entry) return undefined
      if (!entry.serverUrl) return undefined
      if (entry.serverUrl !== serverUrl) return undefined
      return entry
    })

    const set = Effect.fn("McpAuth.set")(function* (mcpName: string, entry: Entry, serverUrl?: string) {
      yield* mutate((data) => ({
        ...data,
        [mcpName]: serverUrl ? { ...entry, serverUrl } : entry,
      }))
    })

    // altimate_change start — see Interface.remove
    const remove = Effect.fn("McpAuth.remove")(function* (mcpName: string, current?: () => boolean) {
      yield* mutate((data) => {
        if (current && !current()) return undefined
        // altimate_change end
        const next = { ...data }
        delete next[mcpName]
        return next
      })
    })

    const updateField = <K extends keyof Entry>(field: K, spanName: string) =>
      Effect.fn(`McpAuth.${spanName}`)(function* (mcpName: string, value: NonNullable<Entry[K]>, serverUrl?: string) {
        yield* mutate((data) => {
          const entry = data[mcpName] ?? {}
          entry[field] = value
          if (serverUrl) entry.serverUrl = serverUrl
          return { ...data, [mcpName]: entry }
        })
      })

    const clearField = (field: keyof Entry, spanName: string) =>
      Effect.fn(`McpAuth.${spanName}`)(function* (mcpName: string) {
        yield* mutate((data) => {
          const entry = data[mcpName]
          if (!entry) return undefined
          delete entry[field]
          return { ...data, [mcpName]: entry }
        })
      })

    const updateTokens = updateField("tokens", "updateTokens")
    const updateClientInfo = updateField("clientInfo", "updateClientInfo")
    const updateCodeVerifier = updateField("codeVerifier", "updateCodeVerifier")
    // altimate_change start — see Interface.updateOAuthState
    const updateOAuthState = Effect.fn("McpAuth.updateOAuthState")(function* (
      mcpName: string,
      oauthState: string,
      current?: () => boolean,
    ) {
      yield* mutate((data) => {
        if (current && !current()) return undefined
        const entry = data[mcpName] ?? {}
        entry.oauthState = oauthState
        return { ...data, [mcpName]: entry }
      })
    })
    // altimate_change end
    const clearCodeVerifier = clearField("codeVerifier", "clearCodeVerifier")
    // altimate_change start — compare-and-clear inside the lock: a newer flow for the same server
    // may have stored its own state while this caller waited for the lock
    const clearOAuthState = Effect.fn("McpAuth.clearOAuthState")(function* (mcpName: string, expected?: string) {
      yield* mutate((data) => {
        const entry = data[mcpName]
        if (!entry) return undefined
        if (expected !== undefined && entry.oauthState !== expected) return undefined
        delete entry.oauthState
        return { ...data, [mcpName]: entry }
      })
    })
    // altimate_change end

    const getOAuthState = Effect.fn("McpAuth.getOAuthState")(function* (mcpName: string) {
      const entry = yield* get(mcpName)
      return entry?.oauthState
    })

    const isTokenExpired = Effect.fn("McpAuth.isTokenExpired")(function* (mcpName: string) {
      const entry = yield* get(mcpName)
      if (!entry?.tokens) return null
      if (!entry.tokens.expiresAt) return false
      return entry.tokens.expiresAt < Date.now() / 1000
    })

    // altimate_change start — see Interface.withRefreshLock, clearTokens and clearClientInfo
    const withRefreshLock = <A>(mcpName: string, body: () => Promise<A>) =>
      Effect.promise(body).pipe(flock.withLock(`mcp-refresh:${filepath}:${mcpName}`), Effect.orDie)

    const clearTokens = Effect.fn("McpAuth.clearTokens")(function* (
      mcpName: string,
      current?: (tokens: Tokens) => boolean,
    ) {
      yield* mutate((data) => {
        const entry = data[mcpName]
        if (!entry?.tokens) return undefined
        if (current && !current(entry.tokens)) return undefined
        delete entry.tokens
        return { ...data, [mcpName]: entry }
      })
    })

    const clearClientInfo = clearField("clientInfo", "clearClientInfo")
    // altimate_change end

    return Service.of({
      all,
      get,
      getForUrl,
      set,
      remove,
      updateTokens,
      updateClientInfo,
      updateCodeVerifier,
      clearCodeVerifier,
      updateOAuthState,
      getOAuthState,
      clearOAuthState,
      isTokenExpired,
      // altimate_change start — see Interface.withRefreshLock
      withRefreshLock,
      clearTokens,
      clearClientInfo,
      // altimate_change end
    })
  }),
)

// altimate_change start — Layer.suspend defers facade refs past circular module-init
export const defaultLayer = Layer.suspend(() => layer.pipe(Layer.provide(EffectFlock.defaultLayer), Layer.provide(FSUtil.defaultLayer)))
// altimate_change end

// altimate_change start — thunk LayerNode deps defers facade refs past circular module-init
export const node = LayerNode.make(layer, () => [FSUtil.node, EffectFlock.node])
// altimate_change end

export * as McpAuth from "./auth"
