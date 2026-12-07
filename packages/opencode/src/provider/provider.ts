// altimate_change start — offline mode
import { Offline } from "@/config/offline"
// altimate_change end
import z from "zod"
import { Schema } from "effect"
// altimate_change start — Effect Context.Service facade deps (added to existing namespace)
import { Context, Effect, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { serviceUse } from "@opencode-ai/core/effect/service-use"
// altimate_change end
import os from "os"
import fuzzysort from "fuzzysort"
import { Config } from "../config/config"
import { mapValues, mergeDeep, omit, pickBy, sortBy } from "remeda"
import { NoSuchModelError, type Provider as SDK } from "ai"
import { Log } from "../util/log"
import { BunProc } from "../bun"
import { Hash } from "../util/hash"
import { Plugin } from "../plugin"
import { NamedError } from "@opencode-ai/core/util/error"
import { ModelsDev } from "./models"
import { ModelsCatalog } from "./models-catalog"
import { Auth } from "../auth"
import { Env } from "../env"
// altimate_change start — bridge Effect InstanceRef into legacy Instance ALS for Provider.Service methods
import { InstanceRef } from "../effect/instance-ref"
// altimate_change end
import { Instance } from "../project/instance"
import { Flag } from "../flag/flag"
import { iife } from "@/util/iife"
import { Global } from "../global"
import path from "path"
import { Filesystem } from "../util/filesystem"
// altimate_change start — keyless public Zen predicate (flat module)
import { isPublicZen } from "./public-zen"
// altimate_change end
import { AltimateApi } from "../altimate/api/client"
// altimate_change start — managed Altimate Base provider and credential boundary
import { FreeTier } from "../altimate/free/client"
// altimate_change end
// altimate_change start — Claude Agent provider (Claude Code login through the Claude Agent SDK)
import { ClaudeAgent } from "../altimate/provider/claude-agent"
import { ClaudeAgentCatalog } from "../altimate/provider/claude-agent/catalog"
// altimate_change end

// Direct imports for bundled providers
import { createAmazonBedrock, type AmazonBedrockProviderSettings } from "@ai-sdk/amazon-bedrock"
// altimate_change start — Bedrock Mantle is a bundled subpath, not an installable package name
import { createBedrockMantle } from "@ai-sdk/amazon-bedrock/mantle"
// altimate_change end
import { createAnthropic } from "@ai-sdk/anthropic"
import { createAzure } from "@ai-sdk/azure"
import { createGoogleGenerativeAI } from "@ai-sdk/google"
import { createVertex } from "@ai-sdk/google-vertex"
import { createVertexAnthropic } from "@ai-sdk/google-vertex/anthropic"
import { createOpenAI } from "@ai-sdk/openai"
import { createOpenAICompatible } from "@ai-sdk/openai-compatible"
import { createOpenRouter, type LanguageModelV3 as LanguageModelV2 } from "@openrouter/ai-sdk-provider"
import { createOpenaiCompatible as createGitHubCopilotOpenAICompatible } from "@opencode-ai/core/github-copilot/copilot-provider"
import { createXai } from "@ai-sdk/xai"
import { createMistral } from "@ai-sdk/mistral"
import { createGroq } from "@ai-sdk/groq"
import { createDeepInfra } from "@ai-sdk/deepinfra"
import { createCerebras } from "@ai-sdk/cerebras"
import { createCohere } from "@ai-sdk/cohere"
import { createGateway } from "@ai-sdk/gateway"
import { createTogetherAI } from "@ai-sdk/togetherai"
import { createPerplexity } from "@ai-sdk/perplexity"
import { createVercel } from "@ai-sdk/vercel"
import { createGitLab, VERSION as GITLAB_PROVIDER_VERSION } from "gitlab-ai-provider"
import { fromNodeProviderChain } from "@aws-sdk/credential-providers"
import { GoogleAuth } from "google-auth-library"
import { ProviderTransform } from "./transform"
// altimate_change start — make provider/model headers obey HTTP's case-insensitive precedence
import { mergeRequestHeaders } from "./output-token-budget"
// altimate_change end
// altimate_change start — provider fetch timeout errors use typed ProviderError classes
import { ProviderError } from "./error"
// altimate_change end
import { Installation } from "../installation"
import { ModelID, ProviderID } from "./schema"
// altimate_change start — snowflake cortex account validation
import { VALID_ACCOUNT_RE } from "../altimate/plugin/snowflake"
// altimate_change end
// altimate_change start — databricks host validation
import { isValidDatabricksHost } from "../altimate/plugin/databricks"
// altimate_change end

// altimate_change start — raise SSE chunk-timeout watchdog 2min→5min (#844) for slow warehouse/LLM streams
const DEFAULT_CHUNK_TIMEOUT = 300_000
// altimate_change end
// altimate_change start — OpenAI-compatible HTTP header timeout support
const OPENAI_HEADER_TIMEOUT_DEFAULT = 10_000
const HEADER_TIMEOUT = Symbol.for("opencode.provider.header-timeout")
// altimate_change end
// altimate_change start — Altimate Base needs a far more generous header timeout than OpenAI.
// Its gateway can queue for a capacity slot, cold-start the backend, or reason before flushing
// response headers — any of which exceeds OpenAI's near-instant reply. OpenAI's 10s default
// therefore false-positives on healthy Altimate Base requests ("Provider response headers timed
// out after 10000ms"). Default to the same 5min the SSE chunk watchdog uses; the value is
// tunable in the field without a release via ALTIMATE_BASE_HEADER_TIMEOUT_MS (see
// Provider.freeTierHeaderTimeout).
const FREE_TIER_HEADER_TIMEOUT_DEFAULT = 300_000
// Reject sub-second overrides: a header timeout below ~1s aborts virtually every request, so a
// typo like ALTIMATE_BASE_HEADER_TIMEOUT_MS=1.5 — or =10 read as seconds — would be a footgun
// worse than the bug this fixes. Anything below the floor falls back to the default.
const FREE_TIER_HEADER_TIMEOUT_MIN = 1_000
// altimate_change end

export namespace Provider {
  const log = Log.create({ service: "provider" })

  // altimate_change start — resolve the Altimate Base header timeout, honoring the field override.
  // Pure parser (no env/IO, so it is directly unit-testable). Accepts a positive integer
  // >= FREE_TIER_HEADER_TIMEOUT_MIN milliseconds and floors it. `undefined`/blank means "unset"
  // and returns the 5-minute default; a present-but-invalid value (non-numeric or sub-floor)
  // returns `null` so the caller can warn. There is intentionally no "disable" value: with the
  // header abort off, a dead-but-connected gateway (headers never arrive, so the SSE chunk
  // watchdog never starts) would hang the CLI forever — a user who wants a very long ceiling sets
  // a large number instead.
  export function resolveFreeTierHeaderTimeout(raw: string | undefined): number | null {
    const trimmed = raw?.trim()
    if (!trimmed) return FREE_TIER_HEADER_TIMEOUT_DEFAULT
    const parsed = Number(trimmed)
    if (Number.isFinite(parsed) && parsed >= FREE_TIER_HEADER_TIMEOUT_MIN) return Math.floor(parsed)
    return null
  }

  export function freeTierHeaderTimeout(): number {
    const raw = Env.get("ALTIMATE_BASE_HEADER_TIMEOUT_MS")
    const resolved = resolveFreeTierHeaderTimeout(raw)
    if (resolved !== null) return resolved
    log.warn("ignoring invalid ALTIMATE_BASE_HEADER_TIMEOUT_MS; using default", {
      value: raw?.trim(),
      defaultMs: FREE_TIER_HEADER_TIMEOUT_DEFAULT,
      minimumMs: FREE_TIER_HEADER_TIMEOUT_MIN,
    })
    return FREE_TIER_HEADER_TIMEOUT_DEFAULT
  }
  // altimate_change end

  function shouldUseCopilotResponsesApi(modelID: string): boolean {
    const match = /^gpt-(\d+)/.exec(modelID)
    if (!match) return false
    return Number(match[1]) >= 5 && !modelID.startsWith("gpt-5-mini")
  }

  // altimate_change start — one provider-agnostic idle watchdog, including Bedrock event streams
  function modelOutputDetector(contentType: string) {
    const decoder = new TextDecoder()
    let prefix = ""
    let prefixBytes = 0
    let truncated = false
    let firstChar = true
    let carriageReturn = false
    let data = false
    let ping = false
    let otherData = false
    let eventOutput: boolean | undefined
    let pending: Uint8Array = new Uint8Array()
    let headersLength: number | undefined
    let remaining = 0
    let frameOutput = false
    return (chunk: Uint8Array) => {
      let output = false
      if (contentType.includes("text/event-stream")) {
        // SSE fields apply to the whole block, even when event follows data.
        // Ignore leading value whitespace and retain at most 64 bytes per line.
        // Beyond that prefix, only remember whether non-whitespace arrived.
        for (const char of decoder.decode(chunk, { stream: true })) {
          if (firstChar) {
            firstChar = false
            if (char === "\uFEFF") continue
          }
          if (carriageReturn && char === "\n") {
            carriageReturn = false
            continue
          }
          carriageReturn = char === "\r"
          if (char === "\n" || char === "\r") {
            if (!prefix) {
              if (data && (eventOutput ?? (!ping || otherData))) output = true
              data = ping = otherData = false
              eventOutput = undefined
            } else if (prefix === "data" || prefix.startsWith("data:")) {
              const value = prefix.slice(5).trim()
              data = true
              // Multiple nonempty data lines cannot be exactly one ping object.
              otherData ||= truncated || (value !== "" && (value !== '{"type":"ping"}' || ping))
              ping ||= value === '{"type":"ping"}'
            } else if (prefix === "event" || prefix.startsWith("event:")) {
              eventOutput = truncated || !/^(ping|keepalive|heartbeat)$/i.test(prefix.slice(6).trim())
            }
            prefix = ""
            prefixBytes = 0
            truncated = false
          } else if ((prefix === "data:" || prefix === "event:") && !char.trim()) {
            continue
          } else if (prefixBytes < 64) {
            const code = char.codePointAt(0)!
            prefixBytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4
            if (prefixBytes <= 64) prefix += char
            else truncated ||= !!char.trim()
          } else {
            truncated ||= !!char.trim()
          }
        }
        return output
      }

      let offset = 0
      while (offset < chunk.length) {
        if (headersLength === undefined && remaining > 0) {
          // Skip payload and CRC bytes without retaining or decoding them.
          const count = Math.min(remaining, chunk.length - offset)
          remaining -= count
          offset += count
          if (frameOutput) output = true
          continue
        }
        const length = headersLength ?? 12
        const count = Math.min(length - pending.length, chunk.length - offset)
        const bytes = new Uint8Array(pending.length + count)
        bytes.set(pending)
        bytes.set(chunk.subarray(offset, offset + count), pending.length)
        pending = bytes
        offset += count
        if (pending.length < length) break
        if (headersLength === undefined) {
          const prelude = new DataView(pending.buffer, pending.byteOffset, pending.byteLength)
          const total = prelude.getUint32(0)
          const headers = prelude.getUint32(4)
          if (total < 16 || headers > total - 16) {
            // Framing is unknown: let the SDK handle it and conservatively count output.
            pending = new Uint8Array()
            return true
          }
          headersLength = headers
          remaining = total - 12 - headers
        } else {
          frameOutput = eventStreamFrameHasOutput(pending)
          if (frameOutput) output = true
          headersLength = undefined
        }
        pending = new Uint8Array()
      }
      return output
    }
  }

  function eventStreamFrameHasOutput(headers: Uint8Array) {
    const view = new DataView(headers.buffer, headers.byteOffset, headers.byteLength)
    const decoder = new TextDecoder("utf-8", { fatal: true })
    let offset = 0
    let eventType: string | undefined
    try {
      while (offset < headers.length) {
        const nameLength = view.getUint8(offset++)
        if (!nameLength || offset + nameLength >= headers.length) return true
        const name = decoder.decode(headers.subarray(offset, offset + nameLength))
        offset += nameLength
        const type = view.getUint8(offset++)
        let length: number
        if (type === 6 || type === 7) {
          length = view.getUint16(offset)
          offset += 2
        } else {
          const fixed = [0, 0, 1, 2, 4, 8, undefined, undefined, 8, 16][type]
          if (fixed === undefined) return true
          length = fixed
        }
        if (offset + length > headers.length) return true
        if (name === ":event-type") {
          if (type !== 7 || eventType !== undefined) return true
          eventType = decoder.decode(headers.subarray(offset, offset + length))
        }
        offset += length
      }
    } catch {
      return true
    }
    return !/^(heartbeat|ping|keepalive|metadata)$/i.test(eventType ?? "")
  }

  function wrapModelStream(res: Response, ms: number, ctl: AbortController, signal: AbortSignal | null) {
    if (typeof ms !== "number" || ms <= 0 || !res.body) return res
    const contentType = (res.headers.get("content-type") ?? "").toLowerCase()
    if (!contentType.includes("text/event-stream") && !contentType.includes("application/vnd.amazon.eventstream"))
      return res

    const reader = res.body.getReader()
    const hasModelOutput = modelOutputDetector(contentType)
    let deadline: number | undefined
    let cancelled = false
    // Once bytes reach the SDK, they may emit text, reasoning, or execute a tool.
    // Be conservative even for protocol-only chunks: replay is no longer safe.
    let emitted = false
    let cancelPending: (() => void) | undefined
    const cancelReader = (reason: unknown) => reader.cancel(reason).catch(() => {})
    const body = new ReadableStream<Uint8Array>({
      async pull(ctrl) {
        const remaining = deadline === undefined ? ms : deadline - performance.now()
        deadline ??= performance.now() + ms
        const part = await new Promise<Awaited<ReturnType<typeof reader.read>>>((resolve, reject) => {
          const cleanup = () => {
            clearTimeout(id)
            signal?.removeEventListener("abort", abort)
            cancelPending = undefined
          }
          const fail = (error: unknown) => {
            cleanup()
            reject(error)
          }
          const abort = () => {
            fail(signal?.reason)
            void cancelReader(signal?.reason)
          }
          const expire = () => {
            const error = new ProviderError.StreamIdleTimeoutError(ms, emitted)
            // Preserve the timeout cause and replay safety before aborting the underlying fetch.
            fail(error)
            ctl.abort(error)
            void cancelReader(error)
          }
          const id = setTimeout(expire, Math.max(0, remaining))
          cancelPending = () => {
            cleanup()
            resolve({ done: true, value: undefined })
          }
          signal?.addEventListener("abort", abort, { once: true })
          if (signal?.aborted) {
            abort()
            return
          }
          // Already-buffered protocol traffic must not starve a zero-delay timer.
          if (remaining <= 0) {
            expire()
            return
          }
          reader.read().then((part) => {
            cleanup()
            resolve(part)
          }, fail)
        })

        if (cancelled) return
        if (part.done) {
          ctrl.close()
          return
        }
        if (part.value.byteLength > 0) emitted = true
        if (hasModelOutput(part.value)) deadline = performance.now() + ms
        ctrl.enqueue(part.value)
      },
      async cancel(reason) {
        cancelled = true
        cancelPending?.()
        ctl.abort(reason)
        await cancelReader(reason)
      },
    })

    return new Response(body, {
      headers: new Headers(res.headers),
      status: res.status,
      statusText: res.statusText,
    })
  }
  // altimate_change end

  // altimate_change start — abort fetches when response headers do not arrive in time
  function timeoutController(ms: number) {
    const ctl = new AbortController()
    const id = setTimeout(() => ctl.abort(new ProviderError.HeaderTimeoutError(ms)), ms)
    return {
      signal: ctl.signal,
      clear: () => clearTimeout(id),
    }
  }
  // altimate_change end

  const BUNDLED_PROVIDERS: Record<string, (options: any) => any> = {
    "@ai-sdk/amazon-bedrock": createAmazonBedrock,
    // altimate_change start — Bedrock Mantle bundled provider subpath
    "@ai-sdk/amazon-bedrock/mantle": createBedrockMantle,
    // altimate_change end
    "@ai-sdk/anthropic": createAnthropic,
    "@ai-sdk/azure": createAzure,
    "@ai-sdk/google": createGoogleGenerativeAI,
    "@ai-sdk/google-vertex": createVertex,
    "@ai-sdk/google-vertex/anthropic": createVertexAnthropic,
    "@ai-sdk/openai": createOpenAI,
    "@ai-sdk/openai-compatible": createOpenAICompatible,
    "@openrouter/ai-sdk-provider": createOpenRouter,
    "@ai-sdk/xai": createXai,
    "@ai-sdk/mistral": createMistral,
    "@ai-sdk/groq": createGroq,
    "@ai-sdk/deepinfra": createDeepInfra,
    "@ai-sdk/cerebras": createCerebras,
    "@ai-sdk/cohere": createCohere,
    "@ai-sdk/gateway": createGateway,
    "@ai-sdk/togetherai": createTogetherAI,
    "@ai-sdk/perplexity": createPerplexity,
    "@ai-sdk/vercel": createVercel,
    "@gitlab/gitlab-ai-provider": createGitLab,
    // @ts-ignore (TODO: kill this code so we dont have to maintain it)
    "@ai-sdk/github-copilot": createGitHubCopilotOpenAICompatible,
    // altimate_change start — Claude Agent models run through the user's local `claude`
    [ClaudeAgent.PACKAGE]: ClaudeAgent.createSDK,
    // altimate_change end
  }

  // altimate_change start — loaders may need the resolved model to choose SDK APIs
  type CustomModelLoader = (sdk: any, modelID: string, options?: Record<string, any>, model?: Model) => Promise<any>
  // altimate_change end
  type CustomVarsLoader = (options: Record<string, any>) => Record<string, string>
  type CustomLoader = (provider: Info) => Promise<{
    autoload: boolean
    getModel?: CustomModelLoader
    vars?: CustomVarsLoader
    options?: Record<string, any>
  }>

  function useLanguageModel(sdk: any) {
    return sdk.responses === undefined && sdk.chat === undefined
  }

  // altimate_change start — select Responses for Mantle OpenAI models, chat for OSS safeguard
  function selectBedrockMantleLanguageModel(sdk: any, modelID: string) {
    if (modelID === "openai.gpt-oss-safeguard-20b" || modelID === "openai.gpt-oss-safeguard-120b") {
      return sdk.chat?.(modelID) ?? sdk.languageModel(modelID)
    }
    return sdk.responses?.(modelID) ?? sdk.languageModel(modelID)
  }
  // altimate_change end

  // altimate_change start — DigitalOcean fallback provider catalog when the auth plugin is not registered
  const DIGITALOCEAN_INFERENCE_BASE = "https://inference.do-ai.run/v1"
  type DigitalOceanRouterEntry = {
    name: string
    uuid?: string
    description?: string
  }

  function digitalOceanBaseModel(): Model {
    return {
      id: ModelID.make("llama-3.3-70b-instruct"),
      providerID: ProviderID.make("digitalocean"),
      api: {
        id: "llama-3.3-70b-instruct",
        url: DIGITALOCEAN_INFERENCE_BASE,
        npm: "@ai-sdk/openai-compatible",
      },
      name: "Llama 3.3 70B Instruct",
      family: "llama",
      capabilities: {
        temperature: true,
        reasoning: false,
        attachment: false,
        toolcall: true,
        input: { text: true, audio: false, image: false, video: false, pdf: false },
        output: { text: true, audio: false, image: false, video: false, pdf: false },
        interleaved: false,
      },
      cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
      limit: { context: 128_000, output: 8_192 },
      status: "active",
      options: {},
      headers: {},
      release_date: "",
      variants: {},
    }
  }

  function digitalOceanRouterModel(router: DigitalOceanRouterEntry): Model {
    const id = `router:${router.name}`
    return {
      id: ModelID.make(id),
      providerID: ProviderID.make("digitalocean"),
      api: { id, url: DIGITALOCEAN_INFERENCE_BASE, npm: "@ai-sdk/openai-compatible" },
      name: router.name,
      family: "digitalocean-inference-routers",
      capabilities: {
        temperature: true,
        reasoning: false,
        attachment: false,
        toolcall: true,
        input: { text: true, audio: false, image: false, video: false, pdf: false },
        output: { text: true, audio: false, image: false, video: false, pdf: false },
        interleaved: false,
      },
      cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
      limit: { context: 128_000, output: 8_192 },
      status: "active",
      options: {},
      headers: {},
      release_date: "",
      variants: {},
    }
  }

  function digitalOceanProviderInfo(): Info {
    return {
      id: ProviderID.make("digitalocean"),
      name: "DigitalOcean",
      source: "custom",
      env: ["DIGITALOCEAN_ACCESS_TOKEN"],
      options: { baseURL: DIGITALOCEAN_INFERENCE_BASE },
      models: {
        "llama-3.3-70b-instruct": digitalOceanBaseModel(),
      },
    }
  }

  function parseDigitalOceanRouters(metadata: Record<string, string> | undefined): DigitalOceanRouterEntry[] {
    const raw = metadata?.routers
    if (!raw) return []
    try {
      const parsed = JSON.parse(raw)
      if (!Array.isArray(parsed)) return []
      return parsed.flatMap((router) =>
        router && typeof router.name === "string"
          ? [{ name: router.name, uuid: router.uuid, description: router.description }]
          : [],
      )
    } catch {
      return []
    }
  }
  // altimate_change end

  const CUSTOM_LOADERS: Record<string, CustomLoader> = {
    async anthropic() {
      return {
        autoload: false,
        options: {
          headers: {
            // altimate_change start — no Claude Code beta flag: an API key is not Claude Code (upstream 1ac1a0287c)
            "anthropic-beta": "interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14",
            // altimate_change end
          },
        },
      }
    },
    async opencode(input) {
      const hasKey = await (async () => {
        const env = Env.all()
        if (input.env.some((item) => env[item])) return true
        if (await Auth.get(input.id)) return true
        const config = await Config.get()
        if (config.provider?.["opencode"]?.options?.apiKey) return true
        return false
      })()

      if (!hasKey) {
        for (const [key, value] of Object.entries(input.models)) {
          if (value.cost.input === 0) continue
          delete input.models[key]
        }
      }

      return {
        autoload: Object.keys(input.models).length > 0,
        options: hasKey ? {} : { apiKey: "public" },
      }
    },
    // altimate_change start — Altimate backend provider: ~/.altimate/altimate.json first, auth store (TUI-configured) as fallback
    "altimate-backend": async () => {
      // Path 1: ~/.altimate/altimate.json (primary — manual file or env-var substitution, never overwritten)
      const isConfigured = await AltimateApi.isConfigured()
      if (isConfigured) {
        try {
          const creds = await AltimateApi.getCredentials()
          return {
            autoload: true,
            options: {
              baseURL: `${creds.altimateUrl.replace(/\/+$/, "")}/agents/v1`,
              apiKey: creds.altimateApiKey,
              headers: {
                "x-tenant": creds.altimateInstanceName,
              },
            },
          }
        } catch {
          // An unusable file (blank fields, bad JSON, an unset ${env:…}) is not a sign-in. The
          // auth-store entry is kept: the generic Auth.all() merge skips this provider, so the
          // entry can no longer list it without a URL, and deleting it would lose a saved key.
          return { autoload: false }
        }
      }
      // Path 2: auth store (populated by TUI entry, file not yet written)
      const auth = await Auth.get(ProviderID.make("altimate-backend"))
      if (auth?.type === "api") {
        const parsed = AltimateApi.parseAltimateKey(auth.key)
        if (parsed) {
          return {
            autoload: true,
            options: {
              baseURL: `${parsed.altimateUrl.replace(/\/+$/, "")}/agents/v1`,
              apiKey: parsed.altimateApiKey,
              headers: {
                "x-tenant": parsed.altimateInstanceName,
              },
            },
          }
        }
        // Invalid key format — remove stale auth entry
        await Auth.remove(ProviderID.make("altimate-backend")).catch(() => {})
      }
      return { autoload: false }
    },
    "altimate-free": async () => {
      const creds = await FreeTier.credentialsForLoad().catch((error) => {
        log.error("failed to read Altimate Base credentials", { error })
        return undefined
      })
      if (!creds) return { autoload: false }
      return {
        autoload: true,
        options: {
          baseURL: `${creds.baseURL}/v1`,
          // The real managed credential stays in the dedicated store and is injected only by
          // authorizedFetch. Provider options are serialized by public provider APIs.
          apiKey: FreeTier.MANAGED_API_KEY_PLACEHOLDER,
          fetch: FreeTier.authorizedFetch,
          // Without a header timeout a hung gateway (connected, never replies) never aborts
          // client-side — the SSE chunk watchdog only starts once headers arrive. OpenAI's 10s
          // is far too tight for Altimate Base's queue/cold-start/reasoning latency to first
          // byte, so use the free tier's generous, env-tunable value instead.
          headerTimeout: freeTierHeaderTimeout(),
        },
      }
    },
    // altimate_change end
    openai: async () => {
      return {
        autoload: false,
        async getModel(sdk: any, modelID: string, _options?: Record<string, any>) {
          // altimate_change — provider IDs can use a compatible SDK with no Responses API
          if (Offline.enabled() && typeof sdk.responses !== "function") return sdk.languageModel(modelID)
          return sdk.responses(modelID)
        },
        // altimate_change start — OpenAI API auth gets the v1.17.9 header-timeout default
        options: { headerTimeout: OPENAI_HEADER_TIMEOUT_DEFAULT },
        // altimate_change end
      }
    },
    "github-copilot": async () => {
      return {
        autoload: false,
        async getModel(sdk: any, modelID: string, _options?: Record<string, any>) {
          if (useLanguageModel(sdk)) return sdk.languageModel(modelID)
          return shouldUseCopilotResponsesApi(modelID) ? sdk.responses(modelID) : sdk.chat(modelID)
        },
        options: {},
      }
    },
    "github-copilot-enterprise": async () => {
      return {
        autoload: false,
        async getModel(sdk: any, modelID: string, _options?: Record<string, any>) {
          if (useLanguageModel(sdk)) return sdk.languageModel(modelID)
          return shouldUseCopilotResponsesApi(modelID) ? sdk.responses(modelID) : sdk.chat(modelID)
        },
        options: {},
      }
    },
    azure: async (provider) => {
      const resource = iife(() => {
        const name = provider.options?.resourceName
        if (typeof name === "string" && name.trim() !== "") return name
        return Env.get("AZURE_RESOURCE_NAME")
      })

      return {
        autoload: false,
        async getModel(sdk: any, modelID: string, options?: Record<string, any>) {
          if (useLanguageModel(sdk)) return sdk.languageModel(modelID)
          if (options?.["useCompletionUrls"]) {
            return sdk.chat(modelID)
          } else {
            return sdk.responses(modelID)
          }
        },
        options: {},
        vars(_options) {
          return {
            ...(resource && { AZURE_RESOURCE_NAME: resource }),
          }
        },
      }
    },
    "azure-cognitive-services": async () => {
      const resourceName = Env.get("AZURE_COGNITIVE_SERVICES_RESOURCE_NAME")
      return {
        autoload: false,
        async getModel(sdk: any, modelID: string, options?: Record<string, any>) {
          if (useLanguageModel(sdk)) return sdk.languageModel(modelID)
          if (options?.["useCompletionUrls"]) {
            return sdk.chat(modelID)
          } else {
            return sdk.responses(modelID)
          }
        },
        options: {
          baseURL: resourceName ? `https://${resourceName}.cognitiveservices.azure.com/openai` : undefined,
        },
      }
    },
    "amazon-bedrock": async () => {
      const config = await Config.get()
      const providerConfig = config.provider?.["amazon-bedrock"]
      // altimate_change start — config apiKey is a valid Bedrock/Mantle credential
      const configApiKey = providerConfig?.options?.apiKey
      // altimate_change end

      const auth = await Auth.get("amazon-bedrock")

      // Region precedence: 1) config file, 2) env var, 3) default
      const configRegion = providerConfig?.options?.region
      const envRegion = Env.get("AWS_REGION")
      const defaultRegion = configRegion ?? envRegion ?? "us-east-1"

      // Profile: config file takes precedence over env var
      const configProfile = providerConfig?.options?.profile
      const envProfile = Env.get("AWS_PROFILE")
      const profile = configProfile ?? envProfile

      const awsAccessKeyId = Env.get("AWS_ACCESS_KEY_ID")

      // TODO: Using process.env directly because Env.set only updates a process.env shallow copy,
      // until the scope of the Env API is clarified (test only or runtime?)
      const awsBearerToken = iife(() => {
        const envToken = process.env.AWS_BEARER_TOKEN_BEDROCK
        if (envToken) return envToken
        if (auth?.type === "api") {
          process.env.AWS_BEARER_TOKEN_BEDROCK = auth.key
          return auth.key
        }
        return undefined
      })

      const awsWebIdentityTokenFile = Env.get("AWS_WEB_IDENTITY_TOKEN_FILE")

      const containerCreds = Boolean(
        process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI || process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI,
      )

      if (!profile && !awsAccessKeyId && !awsBearerToken && !awsWebIdentityTokenFile && !containerCreds && !configApiKey)
        return { autoload: false }

      const providerOptions: AmazonBedrockProviderSettings = {
        region: defaultRegion,
      }

      // Only use credential chain if no bearer token exists
      // Bearer token takes precedence over credential chain (profiles, access keys, IAM roles, web identity tokens)
      if (!awsBearerToken && !configApiKey) {
        // Build credential provider options (only pass profile if specified)
        const credentialProviderOptions = profile ? { profile } : {}

        providerOptions.credentialProvider = fromNodeProviderChain(credentialProviderOptions)
      }

      // Add custom endpoint if specified (endpoint takes precedence over baseURL)
      const endpoint = providerConfig?.options?.endpoint ?? providerConfig?.options?.baseURL
      if (endpoint) {
        providerOptions.baseURL = endpoint
      }

      return {
        autoload: true,
        options: providerOptions,
        vars(options) {
          return {
            AWS_REGION: String(options.region ?? defaultRegion),
          }
        },
        async getModel(sdk: any, modelID: string, options?: Record<string, any>, model?: Model) {
          if (model?.api.npm === "@ai-sdk/amazon-bedrock/mantle") return selectBedrockMantleLanguageModel(sdk, modelID)

          // Skip region prefixing if model already has a cross-region inference profile prefix
          // Models from models.dev may already include prefixes like us., eu., global., etc.
          const crossRegionPrefixes = ["global.", "us.", "eu.", "jp.", "apac.", "au."]
          if (crossRegionPrefixes.some((prefix) => modelID.startsWith(prefix))) {
            return sdk.languageModel(modelID)
          }

          // Region resolution precedence (highest to lowest):
          // 1. options.region from opencode.json provider config
          // 2. defaultRegion from AWS_REGION environment variable
          // 3. Default "us-east-1" (baked into defaultRegion)
          const region = options?.region ?? defaultRegion

          let regionPrefix = region.split("-")[0]

          switch (regionPrefix) {
            case "us": {
              const modelRequiresPrefix = [
                "nova-micro",
                "nova-lite",
                "nova-pro",
                "nova-premier",
                "nova-2",
                "claude",
                "deepseek",
              ].some((m) => modelID.includes(m))
              const isGovCloud = region.startsWith("us-gov")
              if (modelRequiresPrefix && !isGovCloud) {
                modelID = `${regionPrefix}.${modelID}`
              }
              break
            }
            case "eu": {
              const regionRequiresPrefix = [
                "eu-west-1",
                "eu-west-2",
                "eu-west-3",
                "eu-north-1",
                "eu-central-1",
                "eu-south-1",
                "eu-south-2",
              ].some((r) => region.includes(r))
              const modelRequiresPrefix = ["claude", "nova-lite", "nova-micro", "llama3", "pixtral"].some((m) =>
                modelID.includes(m),
              )
              if (regionRequiresPrefix && modelRequiresPrefix) {
                modelID = `${regionPrefix}.${modelID}`
              }
              break
            }
            case "ap": {
              const isAustraliaRegion = ["ap-southeast-2", "ap-southeast-4"].includes(region)
              const isTokyoRegion = region === "ap-northeast-1"
              if (
                isAustraliaRegion &&
                ["anthropic.claude-sonnet-4-5", "anthropic.claude-haiku"].some((m) => modelID.includes(m))
              ) {
                regionPrefix = "au"
                modelID = `${regionPrefix}.${modelID}`
              } else if (isTokyoRegion) {
                // Tokyo region uses jp. prefix for cross-region inference
                const modelRequiresPrefix = ["claude", "nova-lite", "nova-micro", "nova-pro"].some((m) =>
                  modelID.includes(m),
                )
                if (modelRequiresPrefix) {
                  regionPrefix = "jp"
                  modelID = `${regionPrefix}.${modelID}`
                }
              } else {
                // Other APAC regions use apac. prefix
                const modelRequiresPrefix = ["claude", "nova-lite", "nova-micro", "nova-pro"].some((m) =>
                  modelID.includes(m),
                )
                if (modelRequiresPrefix) {
                  regionPrefix = "apac"
                  modelID = `${regionPrefix}.${modelID}`
                }
              }
              break
            }
          }

          return sdk.languageModel(modelID)
        },
      }
    },
    openrouter: async () => {
      return {
        autoload: false,
        options: {
          headers: {
            "HTTP-Referer": "https://altimate.ai/",
            "X-Title": "opencode",
          },
        },
      }
    },
    vercel: async () => {
      return {
        autoload: false,
        options: {
          headers: {
            "http-referer": "https://altimate.ai/",
            "x-title": "opencode",
          },
        },
      }
    },
    "google-vertex": async (provider) => {
      const project =
        provider.options?.project ??
        Env.get("GOOGLE_CLOUD_PROJECT") ??
        Env.get("GCP_PROJECT") ??
        Env.get("GCLOUD_PROJECT")

      const location = String(
        provider.options?.location ??
          Env.get("GOOGLE_VERTEX_LOCATION") ??
          Env.get("GOOGLE_CLOUD_LOCATION") ??
          Env.get("VERTEX_LOCATION") ??
          "us-central1",
      )

      const autoload = Boolean(project)
      if (!autoload) return { autoload: false }
      return {
        autoload: true,
        vars(_options: Record<string, any>) {
          const endpoint = location === "global" ? "aiplatform.googleapis.com" : `${location}-aiplatform.googleapis.com`
          return {
            ...(project && { GOOGLE_VERTEX_PROJECT: project }),
            GOOGLE_VERTEX_LOCATION: location,
            GOOGLE_VERTEX_ENDPOINT: endpoint,
          }
        },
        options: {
          project,
          location,
          fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
            const auth = new GoogleAuth()
            const client = await auth.getApplicationDefault()
            const token = await client.credential.getAccessToken()

            const headers = new Headers(init?.headers)
            headers.set("Authorization", `Bearer ${token.token}`)

            return fetch(input, { ...init, headers })
          },
        },
        async getModel(sdk: any, modelID: string) {
          const id = String(modelID).trim()
          return sdk.languageModel(id)
        },
      }
    },
    "google-vertex-anthropic": async () => {
      const project = Env.get("GOOGLE_CLOUD_PROJECT") ?? Env.get("GCP_PROJECT") ?? Env.get("GCLOUD_PROJECT")
      const location = Env.get("GOOGLE_CLOUD_LOCATION") ?? Env.get("VERTEX_LOCATION") ?? "global"
      const autoload = Boolean(project)
      if (!autoload) return { autoload: false }
      return {
        autoload: true,
        options: {
          project,
          location,
        },
        async getModel(sdk: any, modelID) {
          const id = String(modelID).trim()
          return sdk.languageModel(id)
        },
      }
    },
    "sap-ai-core": async () => {
      const auth = await Auth.get("sap-ai-core")
      // TODO: Using process.env directly because Env.set only updates a shallow copy (not process.env),
      // until the scope of the Env API is clarified (test only or runtime?)
      const envServiceKey = iife(() => {
        const envAICoreServiceKey = process.env.AICORE_SERVICE_KEY
        if (envAICoreServiceKey) return envAICoreServiceKey
        if (auth?.type === "api") {
          process.env.AICORE_SERVICE_KEY = auth.key
          return auth.key
        }
        return undefined
      })
      const deploymentId = process.env.AICORE_DEPLOYMENT_ID
      const resourceGroup = process.env.AICORE_RESOURCE_GROUP

      return {
        autoload: !!envServiceKey,
        options: envServiceKey ? { deploymentId, resourceGroup } : {},
        async getModel(sdk: any, modelID: string) {
          return sdk(modelID)
        },
      }
    },
    zenmux: async () => {
      return {
        autoload: false,
        options: {
          headers: {
            "HTTP-Referer": "https://altimate.ai/",
            "X-Title": "opencode",
          },
        },
      }
    },
    gitlab: async (input) => {
      const instanceUrl = Env.get("GITLAB_INSTANCE_URL") || "https://gitlab.com"

      const auth = await Auth.get(input.id)
      const apiKey = await (async () => {
        if (auth?.type === "oauth") return auth.access
        if (auth?.type === "api") return auth.key
        return Env.get("GITLAB_TOKEN")
      })()

      const config = await Config.get()
      const providerConfig = config.provider?.["gitlab"]

      const aiGatewayHeaders = {
        // altimate_change start — upstream_fix: UA brand
        "User-Agent": `altimate-code/${Installation.VERSION} gitlab-ai-provider/${GITLAB_PROVIDER_VERSION} (${os.platform()} ${os.release()}; ${os.arch()})`,
        // altimate_change end
        "anthropic-beta": "context-1m-2025-08-07",
        ...(providerConfig?.options?.aiGatewayHeaders || {}),
      }

      return {
        autoload: !!apiKey,
        options: {
          instanceUrl,
          apiKey,
          aiGatewayHeaders,
          featureFlags: {
            duo_agent_platform_agentic_chat: true,
            duo_agent_platform: true,
            ...(providerConfig?.options?.featureFlags || {}),
          },
        },
        async getModel(sdk: ReturnType<typeof createGitLab>, modelID: string) {
          return sdk.agenticChat(modelID, {
            aiGatewayHeaders,
            featureFlags: {
              duo_agent_platform_agentic_chat: true,
              duo_agent_platform: true,
              ...(providerConfig?.options?.featureFlags || {}),
            },
          })
        },
      }
    },
    "cloudflare-workers-ai": async (input) => {
      const accountId = Env.get("CLOUDFLARE_ACCOUNT_ID")
      if (!accountId) return { autoload: false }

      const apiKey = await iife(async () => {
        const envToken = Env.get("CLOUDFLARE_API_KEY")
        if (envToken) return envToken
        const auth = await Auth.get(input.id)
        if (auth?.type === "api") return auth.key
        return undefined
      })

      return {
        autoload: !!apiKey,
        options: {
          apiKey,
        },
        async getModel(sdk: any, modelID: string) {
          return sdk.languageModel(modelID)
        },
        vars(_options) {
          return {
            CLOUDFLARE_ACCOUNT_ID: accountId,
          }
        },
      }
    },
    "cloudflare-ai-gateway": async (input) => {
      const accountId = Env.get("CLOUDFLARE_ACCOUNT_ID")
      const gateway = Env.get("CLOUDFLARE_GATEWAY_ID")

      if (!accountId || !gateway) return { autoload: false }

      // Get API token from env or auth - required for authenticated gateways
      const apiToken = await (async () => {
        const envToken = Env.get("CLOUDFLARE_API_TOKEN") || Env.get("CF_AIG_TOKEN")
        if (envToken) return envToken
        const auth = await Auth.get(input.id)
        if (auth?.type === "api") return auth.key
        return undefined
      })()

      if (!apiToken) {
        // altimate_change start — branding: altimate auth
        throw new Error(
          "CLOUDFLARE_API_TOKEN (or CF_AIG_TOKEN) is required for Cloudflare AI Gateway. " +
            "Set it via environment variable or run `altimate auth cloudflare-ai-gateway`.",
        )
        // altimate_change end
      }

      // Use official ai-gateway-provider package (v2.x for AI SDK v5 compatibility)
      const { createAiGateway } = await import("ai-gateway-provider")
      const { createUnified } = await import("ai-gateway-provider/providers/unified")

      const metadata = iife(() => {
        if (input.options?.metadata) return input.options.metadata
        try {
          return JSON.parse(input.options?.headers?.["cf-aig-metadata"])
        } catch {
          return undefined
        }
      })
      const opts = {
        metadata,
        cacheTtl: input.options?.cacheTtl,
        cacheKey: input.options?.cacheKey,
        skipCache: input.options?.skipCache,
        collectLog: input.options?.collectLog,
      }

      const aigateway = createAiGateway({
        accountId,
        gateway,
        apiKey: apiToken,
        ...(Object.values(opts).some((v) => v !== undefined) ? { options: opts } : {}),
      })
      // altimate_change start — upstream_fix: pass Cloudflare API token through to unified provider calls
      const unified = createUnified({ apiKey: apiToken })
      // altimate_change end

      return {
        autoload: true,
        async getModel(_sdk: any, modelID: string, _options?: Record<string, any>) {
          // Model IDs use Unified API format: provider/model (e.g., "anthropic/claude-sonnet-4-5")
          return aigateway(unified(modelID))
        },
        options: {},
      }
    },
    cerebras: async () => {
      return {
        autoload: false,
        options: {
          headers: {
            "X-Cerebras-3rd-Party-Integration": "opencode",
          },
        },
      }
    },
    kilo: async () => {
      return {
        autoload: false,
        options: {
          headers: {
            "HTTP-Referer": "https://altimate.ai/",
            "X-Title": "opencode",
          },
        },
      }
    },
    // altimate_change start — snowflake cortex provider loader
    "snowflake-cortex": async () => {
      const auth = await Auth.get("snowflake-cortex")
      if (auth?.type !== "oauth") return { autoload: false }
      const account = auth.accountId ?? Env.get("SNOWFLAKE_ACCOUNT")
      if (!account || !VALID_ACCOUNT_RE.test(account)) return { autoload: false }
      return {
        autoload: true,
        options: {
          baseURL: `https://${account}.snowflakecomputing.com/api/v2/cortex/v1`,
        },
      }
    },
    // altimate_change end
    // altimate_change start — databricks provider loader
    databricks: async () => {
      const auth = await Auth.get("databricks")
      if (auth?.type !== "oauth") {
        // Fall back to env-based config
        const host = Env.get("DATABRICKS_HOST")
        const token = Env.get("DATABRICKS_TOKEN")
        if (!host || !token) return { autoload: false }
        // altimate_change start — validate DATABRICKS_HOST env to prevent SSRF/CRLF injection
        if (!isValidDatabricksHost(host)) return { autoload: false }
        // altimate_change end
        return {
          autoload: true,
          options: {
            baseURL: `https://${host}/serving-endpoints`,
            apiKey: token,
          },
        }
      }
      const host = auth.accountId ?? Env.get("DATABRICKS_HOST")
      // altimate_change start — validate host (auth file or env fallback) to prevent SSRF
      if (!host || !isValidDatabricksHost(host)) return { autoload: false }
      // altimate_change end
      return {
        autoload: true,
        options: {
          baseURL: `https://${host}/serving-endpoints`,
        },
      }
    },
    // altimate_change end
    // altimate_change start — DigitalOcean env/auth loader with cached inference routers
    digitalocean: async (input) => {
      const env = Env.all()
      const auth = await Auth.get(input.id)
      const routers = auth?.type === "api" ? parseDigitalOceanRouters(auth.metadata) : []
      for (const router of routers) {
        const model = digitalOceanRouterModel(router)
        if (!input.models[model.id]) input.models[model.id] = model
      }

      const apiKey = env["DIGITALOCEAN_ACCESS_TOKEN"] ?? (auth?.type === "api" ? auth.key : undefined)
      return {
        autoload: Boolean(apiKey || routers.length),
        options: {
          baseURL: DIGITALOCEAN_INFERENCE_BASE,
          ...(apiKey ? { apiKey } : {}),
        },
      }
    },
    // altimate_change end
  }

  export const Model = z
    .object({
      id: ModelID.zod,
      providerID: ProviderID.zod,
      api: z.object({
        id: z.string(),
        url: z.string(),
        npm: z.string(),
      }),
      name: z.string(),
      family: z.string().optional(),
      capabilities: z.object({
        temperature: z.boolean(),
        reasoning: z.boolean(),
        attachment: z.boolean(),
        toolcall: z.boolean(),
        input: z.object({
          text: z.boolean(),
          audio: z.boolean(),
          image: z.boolean(),
          video: z.boolean(),
          pdf: z.boolean(),
        }),
        output: z.object({
          text: z.boolean(),
          audio: z.boolean(),
          image: z.boolean(),
          video: z.boolean(),
          pdf: z.boolean(),
        }),
        interleaved: z.union([
          z.boolean(),
          z.object({
            field: z.enum(["reasoning", "reasoning_content", "reasoning_details"]),
          }),
        ]),
      }),
      cost: z.object({
        input: z.number(),
        output: z.number(),
        cache: z.object({
          read: z.number(),
          write: z.number(),
        }),
        experimentalOver200K: z
          .object({
            input: z.number(),
            output: z.number(),
            cache: z.object({
              read: z.number(),
              write: z.number(),
            }),
          })
          .optional(),
      }),
      limit: z.object({
        context: z.number(),
        input: z.number().optional(),
        output: z.number(),
      }),
      status: z.enum(["alpha", "beta", "deprecated", "active"]),
      options: z.record(z.string(), z.any()),
      headers: z.record(z.string(), z.string()),
      release_date: z.string(),
      variants: z.record(z.string(), z.record(z.string(), z.any())).optional(),
    })
    .meta({
      ref: "Model",
    })
  export type Model = z.infer<typeof Model>

  export const Info = z
    .object({
      id: ProviderID.zod,
      name: z.string(),
      source: z.enum(["env", "config", "custom", "api"]),
      // altimate_change start — the login saved for this provider, if any. `source` can't tell it: a
      // config entry or an env key overrides it, and a subscription loads as "custom". The TUI's
      // /logout reads this to name and remove the right login.
      auth: z.enum(["api", "oauth", "wellknown"]).optional(),
      // altimate_change end
      env: z.string().array(),
      key: z.string().optional(),
      options: z.record(z.string(), z.any()),
      models: z.record(z.string(), Model),
    })
    .meta({
      ref: "Provider",
    })
  export type Info = z.infer<typeof Info>

  function fromModelsDevModel(provider: ModelsDev.Provider, model: ModelsDev.Model): Model {
    const m: Model = {
      id: ModelID.make(model.id),
      providerID: ProviderID.make(provider.id),
      name: model.name,
      family: model.family,
      api: {
        id: model.id,
        url: model.provider?.api ?? provider.api!,
        npm: model.provider?.npm ?? provider.npm ?? "@ai-sdk/openai-compatible",
      },
      status: model.status ?? "active",
      headers: model.headers ?? {},
      options: model.options ?? {},
      cost: {
        input: model.cost?.input ?? 0,
        output: model.cost?.output ?? 0,
        cache: {
          read: model.cost?.cache_read ?? 0,
          write: model.cost?.cache_write ?? 0,
        },
        experimentalOver200K: model.cost?.context_over_200k
          ? {
              cache: {
                read: model.cost.context_over_200k.cache_read ?? 0,
                write: model.cost.context_over_200k.cache_write ?? 0,
              },
              input: model.cost.context_over_200k.input,
              output: model.cost.context_over_200k.output,
            }
          : undefined,
      },
      limit: {
        context: model.limit.context,
        input: model.limit.input,
        output: model.limit.output,
      },
      capabilities: {
        temperature: model.temperature,
        reasoning: model.reasoning,
        attachment: model.attachment,
        toolcall: model.tool_call,
        input: {
          text: model.modalities?.input?.includes("text") ?? false,
          audio: model.modalities?.input?.includes("audio") ?? false,
          image: model.modalities?.input?.includes("image") ?? false,
          video: model.modalities?.input?.includes("video") ?? false,
          pdf: model.modalities?.input?.includes("pdf") ?? false,
        },
        output: {
          text: model.modalities?.output?.includes("text") ?? false,
          audio: model.modalities?.output?.includes("audio") ?? false,
          image: model.modalities?.output?.includes("image") ?? false,
          video: model.modalities?.output?.includes("video") ?? false,
          pdf: model.modalities?.output?.includes("pdf") ?? false,
        },
        interleaved: model.interleaved ?? false,
      },
      release_date: model.release_date,
      variants: {},
    }

    m.variants = mapValues(ProviderTransform.variants(m), (v) => v)

    return m
  }

  export function fromModelsDevProvider(provider: ModelsDev.Provider): Info {
    return {
      id: ProviderID.make(provider.id),
      source: "custom",
      name: provider.name,
      env: provider.env ?? [],
      options: {},
      models: mapValues(provider.models, (model) => fromModelsDevModel(provider, model)),
    }
  }

  const state = Instance.state(async () => {
    using _ = log.time("state")
    const config = await Config.get()
    const modelsDev = await ModelsDev.get()
    // altimate_change start — upstream_fix: `ModelsCatalog.isCatalog` only
    // requires ONE entry in the map to be well-formed before the whole
    // catalog is cached and trusted (see models-catalog.ts). A single
    // malformed entry alongside otherwise-valid ones (e.g. a misbehaving
    // proxy mixing garbage with real data) would reach `fromModelsDevProvider`
    // unvalidated and crash `Provider.state()` for every provider, not just
    // the bad one. Re-screen each entry here with the same predicate so a
    // malformed one is dropped instead of taking down the whole map.
    const validModelsDev = Object.fromEntries(
      Object.entries(modelsDev).filter(([providerID, entry]) => {
        if (ModelsCatalog.isCatalogEntry(entry)) return true
        log.error("models.dev entry is malformed; skipping", { providerID })
        return false
      }),
    ) as typeof modelsDev
    const database = mapValues(validModelsDev, fromModelsDevProvider)
    // altimate_change end

    const disabled = new Set(config.disabled_providers ?? [])
    const enabled = config.enabled_providers ? new Set(config.enabled_providers) : null

    function isProviderAllowed(providerID: ProviderID): boolean {
      // altimate_change start — require a locally configured model endpoint in offline mode
      if (Offline.enabled()) {
        if (
          !Offline.endpoint(config, providerID) ||
          providerID === FreeTier.PROVIDER_ID ||
          providerID === ClaudeAgent.ID
        ) return false
      }
      // altimate_change end
      if (enabled && !enabled.has(providerID)) return false
      if (disabled.has(providerID)) return false
      return true
    }

    const providers: { [providerID: string]: Info } = {}
    const languages = new Map<string, LanguageModelV2>()
    const modelLoaders: {
      [providerID: string]: CustomModelLoader
    } = {}
    const varsLoaders: {
      [providerID: string]: CustomVarsLoader
    } = {}
    const sdk = new Map<string, SDK>()

    log.info("init")

    // altimate_change start — keep project config from steering the managed provider
    // This managed provider's SDK module, model, headers, and endpoint come only from the client
    // and registration response. A project config must never steer its stored credential.
    const configProviders = Object.entries(config.provider ?? {}).filter(([id]) => id !== FreeTier.PROVIDER_ID)
    const configProviderMap = Object.fromEntries(configProviders)
    // altimate_change end

    // Add GitHub Copilot Enterprise provider that inherits from GitHub Copilot
    if (database["github-copilot"]) {
      const githubCopilot = database["github-copilot"]
      database["github-copilot-enterprise"] = {
        ...githubCopilot,
        id: ProviderID.githubCopilotEnterprise,
        name: "GitHub Copilot Enterprise",
        models: mapValues(githubCopilot.models, (model) => ({
          ...model,
          providerID: ProviderID.githubCopilotEnterprise,
        })),
      }
    }

    // altimate_change start — keep DigitalOcean provider tests independent of plugin registry wiring
    if (!database["digitalocean"]) {
      database["digitalocean"] = digitalOceanProviderInfo()
    }
    // altimate_change end

    // altimate_change start — snowflake cortex provider models
    function makeSnowflakeModel(
      id: string,
      name: string,
      limits: { context: number; output: number },
      caps?: { reasoning?: boolean; attachment?: boolean; toolcall?: boolean },
    ): Model {
      const m: Model = {
        id: ModelID.make(id),
        providerID: ProviderID.snowflakeCortex,
        api: {
          id,
          url: "",
          npm: "@ai-sdk/openai-compatible",
        },
        name,
        capabilities: {
          temperature: true,
          reasoning: caps?.reasoning ?? false,
          attachment: caps?.attachment ?? false,
          toolcall: caps?.toolcall ?? true,
          input: { text: true, audio: false, image: false, video: false, pdf: false },
          output: { text: true, audio: false, image: false, video: false, pdf: false },
          interleaved: false,
        },
        cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
        limit: { context: limits.context, output: limits.output },
        status: "active" as const,
        options: {},
        headers: {},
        release_date: "2024-01-01",
        variants: {},
      }
      m.variants = mapValues(ProviderTransform.variants(m), (v) => v)
      return m
    }

    // Snowflake Cortex models are hardcoded rather than auto-discovered.
    // Cortex's models endpoint (`GET /api/v2/cortex/v1/models`) has
    // non-standard semantics — it requires a JSON body on GET, which breaks
    // standard OpenAI-compatible clients. Until that gets a probe-able shim,
    // the source of truth for "what's selectable" is this map. New models
    // surfaced on Snowflake's regional availability docs should be added here
    // (or registered via `altimate-code.json` per the
    // `docs/docs/configure/providers.md` escape-hatch section).
    database["snowflake-cortex"] = {
      id: ProviderID.snowflakeCortex,
      source: "custom",
      name: "Snowflake Cortex",
      env: [],
      options: {},
      models: {
        // Catalog verified live against a Cortex account on 2026-07-20 (each ID
        // probed via /chat/completions). Removed IDs returned "unknown model"
        // (delisted: claude-3-7-sonnet, claude-3-5-sonnet, openai-gpt-5-chat,
        // openai-gpt-oss-120b, llama4-scout, snowflake-llama-3.1-405b,
        // mixtral-8x7b, gemini-3.1-pro) or an explicit "deprecated on
        // July 8, 2026" error (deepseek-r1, mistral-large, llama3.1-405b,
        // snowflake-llama-3.3-70b).
        // Claude models — tool calling supported
        "claude-sonnet-5": makeSnowflakeModel("claude-sonnet-5", "Claude Sonnet 5", {
          context: 1000000,
          output: 64000,
        }),
        "claude-opus-4-8": makeSnowflakeModel("claude-opus-4-8", "Claude Opus 4.8", { context: 1000000, output: 128000 }),
        "claude-opus-4-7": makeSnowflakeModel("claude-opus-4-7", "Claude Opus 4.7", { context: 1000000, output: 128000 }),
        "claude-sonnet-4-6": makeSnowflakeModel("claude-sonnet-4-6", "Claude Sonnet 4.6", {
          context: 200000,
          output: 64000,
        }),
        "claude-opus-4-6": makeSnowflakeModel("claude-opus-4-6", "Claude Opus 4.6", { context: 200000, output: 32000 }),
        "claude-sonnet-4-5": makeSnowflakeModel("claude-sonnet-4-5", "Claude Sonnet 4.5", {
          context: 200000,
          output: 64000,
        }),
        "claude-opus-4-5": makeSnowflakeModel("claude-opus-4-5", "Claude Opus 4.5", { context: 200000, output: 32000 }),
        "claude-haiku-4-5": makeSnowflakeModel("claude-haiku-4-5", "Claude Haiku 4.5", {
          context: 200000,
          output: 16000,
        }),
        "claude-4-sonnet": makeSnowflakeModel("claude-4-sonnet", "Claude 4 Sonnet", { context: 200000, output: 64000 }),
        // claude-4-opus: documented but gated (403 "account not allowed" on tested accounts)
        // claude-fable-5: ID recognized (maps to claude-fable-5-global) but
        // "unavailable" on tested accounts — likely gated; add once it opens up.
        // OpenAI models — tool calling supported
        "openai-gpt-4.1": makeSnowflakeModel("openai-gpt-4.1", "OpenAI GPT-4.1", { context: 1047576, output: 32768 }),
        // openai-gpt-5.4 (plain): responds live but not yet in Snowflake's
        // restrictions table; gpt-5 family defaults as best-effort.
        "openai-gpt-5.4": makeSnowflakeModel("openai-gpt-5.4", "OpenAI GPT-5.4", {
          context: 272000,
          output: 8192,
        }),
        "openai-gpt-5.4-mini": makeSnowflakeModel("openai-gpt-5.4-mini", "OpenAI GPT-5.4 Mini", {
          context: 400000,
          output: 128000,
        }),
        "openai-gpt-5.4-nano": makeSnowflakeModel("openai-gpt-5.4-nano", "OpenAI GPT-5.4 Nano", {
          context: 400000,
          output: 128000,
        }),
        // openai-gpt-5.2 / 5.1: not in Snowflake's per-model restrictions table;
        // gpt-5 family defaults as best-effort until docs publish exact limits.
        "openai-gpt-5.2": makeSnowflakeModel("openai-gpt-5.2", "OpenAI GPT-5.2", {
          context: 272000,
          output: 8192,
        }),
        "openai-gpt-5.1": makeSnowflakeModel("openai-gpt-5.1", "OpenAI GPT-5.1", {
          context: 272000,
          output: 8192,
        }),
        "openai-gpt-5": makeSnowflakeModel("openai-gpt-5", "OpenAI GPT-5", { context: 1047576, output: 32768 }),
        "openai-gpt-5-mini": makeSnowflakeModel("openai-gpt-5-mini", "OpenAI GPT-5 Mini", {
          context: 1047576,
          output: 32768,
        }),
        "openai-gpt-5-nano": makeSnowflakeModel("openai-gpt-5-nano", "OpenAI GPT-5 Nano", {
          context: 1047576,
          output: 32768,
        }),
        // Meta Llama — no tool calling
        "llama4-maverick": makeSnowflakeModel(
          "llama4-maverick",
          "Llama 4 Maverick",
          { context: 1048576, output: 4096 },
          { toolcall: false },
        ),
        // llama3.3-70b: region-gated ("enable cross region inference" error on
        // out-of-region accounts) but still a live catalog entry — keep.
        "llama3.3-70b": makeSnowflakeModel(
          "llama3.3-70b",
          "Llama 3.3 70B",
          { context: 128000, output: 8192 },
          { toolcall: false },
        ),
        "llama3.1-70b": makeSnowflakeModel(
          "llama3.1-70b",
          "Llama 3.1 70B",
          { context: 128000, output: 4096 },
          { toolcall: false },
        ),
        "llama3.1-8b": makeSnowflakeModel(
          "llama3.1-8b",
          "Llama 3.1 8B",
          { context: 128000, output: 4096 },
          { toolcall: false },
        ),
        // Mistral — no tool calling
        "mistral-large2": makeSnowflakeModel(
          "mistral-large2",
          "Mistral Large 2",
          { context: 131000, output: 4096 },
          { toolcall: false },
        ),
        "mistral-7b": makeSnowflakeModel(
          "mistral-7b",
          "Mistral 7B",
          { context: 32000, output: 4096 },
          { toolcall: false },
        ),
      },
    }
    // altimate_change end

    // altimate_change start — databricks provider models
    function makeDatabricksModel(
      id: string,
      name: string,
      limits: { context: number; output: number },
      caps?: { reasoning?: boolean; attachment?: boolean; toolcall?: boolean; image?: boolean },
    ): Model {
      const m: Model = {
        id: ModelID.make(id),
        providerID: ProviderID.databricks,
        api: {
          id,
          url: "",
          npm: "@ai-sdk/openai-compatible",
        },
        name,
        capabilities: {
          temperature: true,
          reasoning: caps?.reasoning ?? false,
          attachment: caps?.attachment ?? false,
          toolcall: caps?.toolcall ?? true,
          input: { text: true, audio: false, image: caps?.image ?? false, video: false, pdf: false },
          output: { text: true, audio: false, image: false, video: false, pdf: false },
          interleaved: false,
        },
        cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
        limit: { context: limits.context, output: limits.output },
        status: "active" as const,
        options: {},
        headers: {},
        release_date: "2024-01-01",
        variants: {},
      }
      m.variants = mapValues(ProviderTransform.variants(m), (v) => v)
      return m
    }

    database["databricks"] = {
      id: ProviderID.databricks,
      source: "custom",
      name: "Databricks",
      env: ["DATABRICKS_TOKEN"],
      options: {},
      models: {
        // Meta Llama models — tool calling supported
        "databricks-meta-llama-3-1-405b-instruct": makeDatabricksModel(
          "databricks-meta-llama-3-1-405b-instruct",
          "Meta Llama 3.1 405B Instruct",
          { context: 128000, output: 4096 },
        ),
        "databricks-meta-llama-3-1-70b-instruct": makeDatabricksModel(
          "databricks-meta-llama-3-1-70b-instruct",
          "Meta Llama 3.1 70B Instruct",
          { context: 128000, output: 4096 },
        ),
        "databricks-meta-llama-3-1-8b-instruct": makeDatabricksModel(
          "databricks-meta-llama-3-1-8b-instruct",
          "Meta Llama 3.1 8B Instruct",
          { context: 128000, output: 4096 },
        ),
        // Claude models via Databricks AI Gateway
        "databricks-claude-sonnet-4-6": makeDatabricksModel("databricks-claude-sonnet-4-6", "Claude Sonnet 4.6", {
          context: 200000,
          output: 64000,
        }),
        "databricks-claude-opus-4-6": makeDatabricksModel("databricks-claude-opus-4-6", "Claude Opus 4.6", {
          context: 200000,
          output: 32000,
        }),
        // GPT models via Databricks AI Gateway
        "databricks-gpt-5-4": makeDatabricksModel("databricks-gpt-5-4", "GPT-5-4", { context: 128000, output: 16384 }),
        "databricks-gpt-5-mini": makeDatabricksModel("databricks-gpt-5-mini", "GPT-5 Mini", {
          context: 128000,
          output: 16384,
        }),
        // Gemini models via Databricks AI Gateway
        "databricks-gemini-3-1-pro": makeDatabricksModel("databricks-gemini-3-1-pro", "Gemini 3.1 Pro", {
          context: 1000000,
          output: 8192,
        }),
        // DBRX — Databricks native model
        "databricks-dbrx-instruct": makeDatabricksModel("databricks-dbrx-instruct", "DBRX Instruct", {
          context: 32768,
          output: 4096,
        }),
        // Mixtral via Databricks
        "databricks-mixtral-8x7b-instruct": makeDatabricksModel(
          "databricks-mixtral-8x7b-instruct",
          "Mixtral 8x7B Instruct",
          { context: 32768, output: 4096 },
          { toolcall: false },
        ),
      },
    }
    // altimate_change end

    // altimate_change start — register altimate-backend as an OpenAI-compatible provider
    if (!database["altimate-backend"]) {
      const backendModels: Record<string, Model> = {
        // ID "altimate-default" is kept for backward compatibility — existing
        // users have it persisted in their model.json favorites/recents and in
        // opencode.json `model:` entries. Display name ("Altimate LLM Gateway")
        // is what the TUI actually shows, so branding stays correct.
        "altimate-default": {
          id: ModelID.make("altimate-default"),
          providerID: ProviderID.make("altimate-backend"),
          name: "Altimate LLM Gateway",
          family: "openai",
          api: { id: "altimate-default", url: "", npm: "@ai-sdk/openai-compatible" },
          status: "active",
          headers: {},
          options: {},
          cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
          limit: { context: 200000, output: 128000 },
          capabilities: {
            temperature: true,
            reasoning: false,
            attachment: false,
            toolcall: true,
            input: { text: true, audio: false, image: true, video: false, pdf: false },
            output: { text: true, audio: false, image: false, video: false, pdf: false },
            interleaved: false,
          },
          release_date: "2025-01-01",
          variants: {},
        },
      }
      database["altimate-backend"] = {
        id: ProviderID.make("altimate-backend"),
        // altimate_change start — rebranded display name: "Altimate" → "Altimate AI"
        name: "Altimate AI",
        // altimate_change end
        source: "custom",
        env: [],
        options: {},
        models: backendModels,
      }
    }
    // altimate_change end

    // altimate_change start — register the hosted model under the stable Altimate Base alias
    // The hosted model behind the gateway's stable public model alias. Pinning this record keeps a
    // models.dev collision from replacing the SDK module or endpoint that receives the free key.
    const baseModels: Record<string, Model> = {
      [FreeTier.MODEL_ID]: {
        id: ModelID.make(FreeTier.MODEL_ID),
        providerID: ProviderID.make(FreeTier.PROVIDER_ID),
        name: "Altimate Base",
        // altimate_change — providerID is "altimate-free" (not "altimate-backend"), so this never
        // reaches the family-based vendor switch in session/system.ts; prompt selection falls
        // through to the api.id check there, and familyVendor() maps this value to no vendor either
        // way. Purely descriptive metadata, so it does not need to name the underlying model.
        family: "altimate",
        api: { id: FreeTier.MODEL_ID, url: "", npm: "@ai-sdk/openai-compatible" },
        status: "active",
        headers: {},
        options: {},
        cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
        // This is the offline/fallback value only — the gateway is the source of truth for what it
        // actually serves and advertises. Keep it equal to the gateway's advertised
        // {context: 131072, output: 65536} so the two never disagree; the served model natively
        // supports a larger context window, so 131072 needs no scaling tricks on the gateway side.
        // Output is a clean half of the context window (not the max the model could theoretically
        // emit) because this is a reasoning+coding model — reasoning tokens count toward output —
        // and 65536 still guarantees >=65536 input room while staying a real free-tier cost
        // guardrail under the model's native ceiling.
        limit: { context: 131_072, output: 65_536 },
        capabilities: {
          temperature: true,
          reasoning: true,
          attachment: false,
          toolcall: true,
          input: { text: true, audio: false, image: false, video: false, pdf: false },
          output: { text: true, audio: false, image: false, video: false, pdf: false },
          interleaved: false,
        },
        release_date: "2026-08-29",
        variants: {},
      },
    }
    database[FreeTier.PROVIDER_ID] = {
      id: ProviderID.make(FreeTier.PROVIDER_ID),
      name: "Altimate",
      source: "custom",
      env: [],
      options: {},
      models: baseModels,
    }
    // altimate_change end

    // altimate_change start — Claude Agent: models Claude Code last reported, priced from the login's provider
    database[ClaudeAgent.ID] = ClaudeAgentCatalog.provider(
      await ClaudeAgentCatalog.load(ClaudeAgent.connectionEnv(configProviderMap[ClaudeAgent.ID]?.options ?? {})),
      database,
    )
    // altimate_change end

    function mergeProvider(providerID: ProviderID, provider: Partial<Info>) {
      const existing = providers[providerID]
      if (existing) {
        // @ts-expect-error
        providers[providerID] = mergeDeep(existing, provider)
        return
      }
      const match = database[providerID]
      if (!match) return
      // @ts-expect-error
      providers[providerID] = mergeDeep(match, provider)
    }

    // extend database from config
    for (const [providerID, provider] of configProviders) {
      const existing = database[providerID]
      const parsed: Info = {
        id: ProviderID.make(providerID),
        name: provider.name ?? existing?.name ?? providerID,
        env: provider.env ?? existing?.env ?? [],
        options: mergeDeep(existing?.options ?? {}, provider.options ?? {}),
        source: "config",
        models: existing?.models ?? {},
      }

      for (const [modelID, model] of Object.entries(provider.models ?? {})) {
        const existingModel = parsed.models[model.id ?? modelID]
        const name = iife(() => {
          if (model.name) return model.name
          if (model.id && model.id !== modelID) return modelID
          return existingModel?.name ?? modelID
        })
        const parsedModel: Model = {
          id: ModelID.make(modelID),
          api: {
            id: model.id ?? existingModel?.api.id ?? modelID,
            npm:
              model.provider?.npm ??
              provider.npm ??
              existingModel?.api.npm ??
              modelsDev[providerID]?.npm ??
              "@ai-sdk/openai-compatible",
            url: model.provider?.api ?? provider?.api ?? existingModel?.api.url ?? modelsDev[providerID]?.api,
          },
          status: model.status ?? existingModel?.status ?? "active",
          name,
          providerID: ProviderID.make(providerID),
          capabilities: {
            temperature: model.temperature ?? existingModel?.capabilities.temperature ?? false,
            reasoning: model.reasoning ?? existingModel?.capabilities.reasoning ?? false,
            attachment: model.attachment ?? existingModel?.capabilities.attachment ?? false,
            toolcall: model.tool_call ?? existingModel?.capabilities.toolcall ?? true,
            input: {
              text: model.modalities?.input?.includes("text") ?? existingModel?.capabilities.input.text ?? true,
              audio: model.modalities?.input?.includes("audio") ?? existingModel?.capabilities.input.audio ?? false,
              image: model.modalities?.input?.includes("image") ?? existingModel?.capabilities.input.image ?? false,
              video: model.modalities?.input?.includes("video") ?? existingModel?.capabilities.input.video ?? false,
              pdf: model.modalities?.input?.includes("pdf") ?? existingModel?.capabilities.input.pdf ?? false,
            },
            output: {
              text: model.modalities?.output?.includes("text") ?? existingModel?.capabilities.output.text ?? true,
              audio: model.modalities?.output?.includes("audio") ?? existingModel?.capabilities.output.audio ?? false,
              image: model.modalities?.output?.includes("image") ?? existingModel?.capabilities.output.image ?? false,
              video: model.modalities?.output?.includes("video") ?? existingModel?.capabilities.output.video ?? false,
              pdf: model.modalities?.output?.includes("pdf") ?? existingModel?.capabilities.output.pdf ?? false,
            },
            interleaved: model.interleaved ?? false,
          },
          cost: {
            input: model?.cost?.input ?? existingModel?.cost?.input ?? 0,
            output: model?.cost?.output ?? existingModel?.cost?.output ?? 0,
            cache: {
              read: model?.cost?.cache_read ?? existingModel?.cost?.cache.read ?? 0,
              write: model?.cost?.cache_write ?? existingModel?.cost?.cache.write ?? 0,
            },
          },
          options: mergeDeep(existingModel?.options ?? {}, model.options ?? {}),
          limit: {
            context: model.limit?.context ?? existingModel?.limit?.context ?? 0,
            output: model.limit?.output ?? existingModel?.limit?.output ?? 0,
          },
          headers: mergeDeep(existingModel?.headers ?? {}, model.headers ?? {}),
          family: model.family ?? existingModel?.family ?? "",
          release_date: model.release_date ?? existingModel?.release_date ?? "",
          variants: {},
        }
        const merged = mergeDeep(ProviderTransform.variants(parsedModel), model.variants ?? {})
        parsedModel.variants = mapValues(
          pickBy(merged, (v) => !v.disabled),
          (v) => omit(v, ["disabled"]),
        )
        parsed.models[modelID] = parsedModel
      }
      database[providerID] = parsed
    }

    // load env
    const env = Env.all()
    // altimate_change start — skip github-models/github-copilot auto-enable from machine-scoped GITHUB_TOKEN
    // In GitHub Codespaces and GitHub Actions, GITHUB_TOKEN is a machine-scoped
    // token for repo operations, not for model inference. Auto-enabling these
    // providers leads to immediate rate limiting ("Too Many Requests") and long
    // retry loops. We detect these environments and skip auto-enable unless the
    // user has explicitly set a different token.
    //
    // Environment detection (official GitHub docs):
    //   Codespaces: CODESPACES=true, CODESPACE_NAME set
    //   Actions:    GITHUB_ACTIONS=true, CI=true
    //
    // Machine-scoped tokens to ignore: GITHUB_TOKEN and GH_TOKEN (gh CLI alias)
    const isMachineEnv = env["CODESPACES"] === "true" || env["GITHUB_ACTIONS"] === "true"
    const machineTokenNames = new Set(["GITHUB_TOKEN", "GH_TOKEN"])
    const skipGithubProviders = new Set(["github-models", "github-copilot", "github-copilot-enterprise"])
    // altimate_change end
    for (const [id, provider] of Object.entries(database)) {
      const providerID = ProviderID.make(id)
      if (disabled.has(providerID)) continue
      const apiKey = provider.env.map((item) => env[item]).find(Boolean)
      if (!apiKey) continue
      // altimate_change start — skip GitHub providers when only machine-scoped tokens exist
      if (isMachineEnv && skipGithubProviders.has(id)) {
        // Check if ALL env vars for this provider are machine-scoped tokens
        const matchedEnvVars = provider.env.filter((item) => env[item])
        const allMachineScoped = matchedEnvVars.every((item) => machineTokenNames.has(item))
        if (allMachineScoped) {
          log.info("skipping provider in machine environment (token is not for model inference)", {
            providerID,
            environment: env["CODESPACES"] ? "codespace" : "github-actions",
          })
          continue
        }
      }
      // altimate_change end
      mergeProvider(providerID, {
        source: "env",
        key: provider.env.length === 1 ? apiKey : undefined,
      })
    }

    // load apikeys
    for (const [id, provider] of Object.entries(await Auth.all())) {
      // altimate_change start — the managed provider is hydrated only from its dedicated credential store
      if (id === FreeTier.PROVIDER_ID) continue
      // The gateway's entry is a `url::instance::key` string that only its custom loader can parse.
      // Merged raw it listed the provider with no URL ("undefined/chat/completions") whenever the
      // loader declined it, because a provider that already exists keeps its place in the list.
      if (id === "altimate-backend") continue
      // altimate_change end
      const providerID = ProviderID.make(id)
      if (disabled.has(providerID)) continue
      if (provider.type === "api") {
        mergeProvider(providerID, {
          source: "api",
          key: provider.key,
        })
      }
    }

    for (const plugin of await Plugin.list()) {
      if (!plugin.auth) continue
      const providerID = ProviderID.make(plugin.auth.provider)
      if (disabled.has(providerID)) continue

      // For github-copilot plugin, check if auth exists for either github-copilot or github-copilot-enterprise
      let hasAuth = false
      const auth = await Auth.get(providerID)
      if (auth) hasAuth = true

      // Special handling for github-copilot: also check for enterprise auth
      if (providerID === ProviderID.githubCopilot && !hasAuth) {
        const enterpriseAuth = await Auth.get("github-copilot-enterprise")
        if (enterpriseAuth) hasAuth = true
      }

      if (!hasAuth) continue
      if (!plugin.auth.loader) continue

      // Load for the main provider if auth exists
      if (auth) {
        const options = await plugin.auth.loader(() => Auth.get(providerID) as any, database[plugin.auth.provider])
        const opts = options ?? {}
        const patch: Partial<Info> = providers[providerID] ? { options: opts } : { source: "custom", options: opts }
        mergeProvider(providerID, patch)
      }

      // If this is github-copilot plugin, also register for github-copilot-enterprise if auth exists
      if (providerID === ProviderID.githubCopilot) {
        const enterpriseProviderID = ProviderID.githubCopilotEnterprise
        if (!disabled.has(enterpriseProviderID)) {
          const enterpriseAuth = await Auth.get(enterpriseProviderID)
          if (enterpriseAuth) {
            const enterpriseOptions = await plugin.auth.loader(
              () => Auth.get(enterpriseProviderID) as any,
              database[enterpriseProviderID],
            )
            const opts = enterpriseOptions ?? {}
            const patch: Partial<Info> = providers[enterpriseProviderID]
              ? { options: opts }
              : { source: "custom", options: opts }
            mergeProvider(enterpriseProviderID, patch)
          }
        }
      }
    }

    for (const [id, fn] of Object.entries(CUSTOM_LOADERS)) {
      const providerID = ProviderID.make(id)
      // altimate_change start — apply the same provider allowlist to managed custom loaders
      if (!isProviderAllowed(providerID)) continue
      // altimate_change end
      const data = database[providerID]
      // altimate_change start — skip provider discovery and OAuth-backed loaders in offline mode
      const permittedOfflineLoader = Offline.enabled() && (id === "openai" || id === "anthropic") &&
        Boolean(Offline.endpoint(config, providerID))
      if (Offline.enabled() && !permittedOfflineLoader) continue
      // altimate_change end
      if (!data) {
        log.error("Provider does not exist in model list " + providerID)
        continue
      }
      const result = await fn(data)
      // altimate_change start — offline keeps the endpoint-bound loader
      if (result && (result.autoload || providers[providerID] || permittedOfflineLoader)) {
      // altimate_change end
        if (result.getModel) modelLoaders[providerID] = result.getModel
        if (result.vars) varsLoaders[providerID] = result.vars
        const opts = result.options ?? {}
        const patch: Partial<Info> = providers[providerID] ? { options: opts } : { source: "custom", options: opts }
        mergeProvider(providerID, patch)
      }
    }

    // load config
    for (const [id, provider] of configProviders) {
      const providerID = ProviderID.make(id)
      const partial: Partial<Info> = { source: "config" }
      if (provider.env) partial.env = provider.env
      if (provider.name) partial.name = provider.name
      if (provider.options) partial.options = provider.options
      mergeProvider(providerID, partial)
    }

    // altimate_change start — record the saved login type; see `auth` on Info. Its own read keeps the
    // upstream API-key loop above unchanged. OPENCODE_AUTH_CONTENT is parsed without validation, so
    // only a known type is reported.
    const savedLogins = await Auth.all()
    for (const [id, provider] of Object.entries(providers)) {
      const type = savedLogins[id]?.type
      if (type === "api" || type === "oauth" || type === "wellknown") provider.auth = type
    }
    // altimate_change end

    for (const [id, provider] of Object.entries(providers)) {
      const providerID = ProviderID.make(id)
      if (!isProviderAllowed(providerID)) {
        delete providers[providerID]
        continue
      }

      // altimate_change start — use the sanitized config map that excludes Altimate Base
      const configProvider = configProviderMap[providerID]
      // altimate_change end

      for (const [modelID, model] of Object.entries(provider.models)) {
        model.api.id = model.api.id ?? model.id ?? modelID
        if (
          modelID === "gpt-5-chat-latest" ||
          (providerID === ProviderID.openrouter && modelID === "openai/gpt-5-chat")
        )
          delete provider.models[modelID]
        if (model.status === "alpha" && !Flag.OPENCODE_ENABLE_EXPERIMENTAL_MODELS) delete provider.models[modelID]
        if (model.status === "deprecated") delete provider.models[modelID]
        if (
          (configProvider?.blacklist && configProvider.blacklist.includes(modelID)) ||
          (configProvider?.whitelist && !configProvider.whitelist.includes(modelID))
        )
          delete provider.models[modelID]

        model.variants = mapValues(ProviderTransform.variants(model), (v) => v)

        // Filter out disabled variants from config
        const configVariants = configProvider?.models?.[modelID]?.variants
        if (configVariants && model.variants) {
          const merged = mergeDeep(model.variants, configVariants)
          model.variants = mapValues(
            pickBy(merged, (v) => !v.disabled),
            (v) => omit(v, ["disabled"]),
          )
        }
      }

      if (Object.keys(provider.models).length === 0) {
        delete providers[providerID]
        continue
      }

      log.info("found", { providerID })
    }

    return {
      models: languages,
      providers,
      // altimate_change start — expose full provider database (including unauthenticated custom providers)
      database,
      // altimate_change end
      sdk,
      modelLoaders,
      varsLoaders,
    }
  })

  export async function list() {
    return state().then((state) => state.providers)
  }

  // altimate_change start — expose full provider database (including unauthenticated custom providers)
  export async function all() {
    return state().then((state) => state.database)
  }
  // altimate_change end

  async function getSDK(model: Model) {
    try {
      using _ = log.time("getSDK", {
        providerID: model.providerID,
      })
      const s = await state()
      const provider = s.providers[model.providerID]
      const options = { ...provider.options }

      if (model.providerID === "google-vertex" && !model.api.npm.includes("@ai-sdk/openai-compatible")) {
        delete options.fetch
      }

      if (model.api.npm.includes("@ai-sdk/openai-compatible") && options["includeUsage"] !== false) {
        options["includeUsage"] = true
      }

      // altimate_change start — use the explicit local endpoint without any catalog fallback
      const offlineMode = Offline.enabled()
      const localBaseURL = offlineMode ? Offline.endpoint(await Config.get(), model.providerID) : undefined
      if (offlineMode && !localBaseURL)
        throw new Error("Offline mode requires a locally configured model endpoint.")
      // altimate_change end

      const baseURL = iife(() => {
        // altimate_change start — keep the model request on its explicitly configured offline endpoint
        let url = localBaseURL ??
          (typeof options["baseURL"] === "string" && options["baseURL"] !== "" ? options["baseURL"] : model.api.url)
        // altimate_change end
        if (!url) return

        // some models/providers have variable urls, ex: "https://${AZURE_RESOURCE_NAME}.services.ai.azure.com/anthropic/v1"
        // We track this in models.dev, and then when we are resolving the baseURL
        // we need to string replace that literal: "${AZURE_RESOURCE_NAME}"
        const loader = s.varsLoaders[model.providerID]
        if (loader) {
          const vars = loader(options)
          for (const [key, value] of Object.entries(vars)) {
            const field = "${" + key + "}"
            url = url.replaceAll(field, value)
          }
        }

        url = url.replace(/\$\{([^}]+)\}/g, (item, key) => {
          const val = Env.get(String(key))
          return val ?? item
        })
        return url
      })

      if (baseURL !== undefined) options["baseURL"] = baseURL
      if (options["apiKey"] === undefined && provider.key) options["apiKey"] = provider.key
      // altimate_change start — canonical names ensure later per-request headers replace provider defaults
      if (options["headers"] !== undefined || model.headers) {
        options["headers"] = mergeRequestHeaders(options["headers"], model.headers)
      }
      // altimate_change end

      // altimate_change start — constrain offline model transport to its configured origin
      if (offlineMode && !Offline.supportsSDK(model.api.npm))
        throw new Error("Offline mode requires a bundled HTTP model provider such as @ai-sdk/openai-compatible.")
      const key = Hash.fast(JSON.stringify({ providerID: model.providerID, npm: model.api.npm, options, offlineMode }))
      // altimate_change end
      const existing = s.sdk.get(key)
      if (existing) return existing

      // altimate_change start — constrain offline model transport to its configured origin
      const customFetch = offlineMode ? Offline.modelFetch(baseURL) : options["fetch"]
      // altimate_change end
      // altimate_change start — environment override controls the single stream watchdog (0 disables)
      // Precedence: valid ALTIMATE_STREAM_IDLE_TIMEOUT_MS (0 disables), provider chunkTimeout, then 300000ms.
      const idleOverride = Env.get("ALTIMATE_STREAM_IDLE_TIMEOUT_MS")?.trim()
      const parsedIdle = idleOverride ? Number(idleOverride) : NaN
      const chunkTimeout = Number.isFinite(parsedIdle) && parsedIdle >= 0 && parsedIdle <= 2_147_483_647
        ? parsedIdle === 0 ? 0 : Math.max(1, Math.floor(parsedIdle))
        : options["chunkTimeout"] || DEFAULT_CHUNK_TIMEOUT
      // altimate_change end
      // altimate_change start — first-byte deadlines are opt-in unless the provider supplies a default
      const headerTimeout = options["headerTimeout"]
      // altimate_change end
      delete options["chunkTimeout"]
      delete options["headerTimeout"]

      options["fetch"] = async (input: any, init?: BunFetchRequestInit) => {
        // Preserve custom fetch if it exists, wrap it with timeout logic
        const fetchFn = customFetch ?? fetch
        const opts = init ?? {}
        const chunkAbortCtl = typeof chunkTimeout === "number" && chunkTimeout > 0 ? new AbortController() : undefined
        // altimate_change start — header timeout aborts only until response headers arrive
        const headerTimeoutMs =
          headerTimeout === false || customFetch?.[HEADER_TIMEOUT] === false ? undefined : headerTimeout
        const headerTimeoutCtl =
          typeof headerTimeoutMs === "number" && headerTimeoutMs > 0 ? timeoutController(headerTimeoutMs) : undefined
        // altimate_change end
        const signals: AbortSignal[] = []

        if (opts.signal) signals.push(opts.signal)
        if (chunkAbortCtl) signals.push(chunkAbortCtl.signal)
        if (headerTimeoutCtl) signals.push(headerTimeoutCtl.signal)
        if (options["timeout"] !== undefined && options["timeout"] !== null && options["timeout"] !== false)
          signals.push(AbortSignal.timeout(options["timeout"]))

        const combined = signals.length === 0 ? null : signals.length === 1 ? signals[0] : AbortSignal.any(signals)
        if (combined) opts.signal = combined

        // Strip openai itemId metadata following what codex does
        // Codex uses #[serde(skip_serializing)] on id fields for all item types:
        // Message, Reasoning, FunctionCall, LocalShellCall, CustomToolCall, WebSearchCall
        // IDs are only re-attached for Azure with store=true
        if (
          (model.api.npm === "@ai-sdk/openai" ||
            model.api.npm === "@ai-sdk/azure" ||
            model.api.npm === "@ai-sdk/amazon-bedrock/mantle") &&
          opts.body &&
          opts.method === "POST"
        ) {
          const body = JSON.parse(opts.body as string)
          const isAzure = model.providerID.includes("azure")
          const keepIds = isAzure && body.store === true
          if (!keepIds && Array.isArray(body.input)) {
            for (const item of body.input) {
              if ("id" in item) {
                delete item.id
              }
            }
            opts.body = JSON.stringify(body)
          }
        }

        // altimate_change start — hooks may ignore cancellation while refreshing authentication
        const res = await new Promise<Response>((resolve, reject) => {
          const abort = () => reject(combined?.reason)
          if (combined?.aborted) {
            abort()
            return
          }
          combined?.addEventListener("abort", abort, { once: true })
          void Promise.resolve()
            .then(() =>
              fetchFn(input, {
                ...opts,
                // @ts-ignore see here: https://github.com/oven-sh/bun/issues/16682
                timeout: false,
              }),
            )
            .then((response) => {
              if (combined?.aborted) void response.body?.cancel(combined.reason).catch(() => {})
              resolve(response)
            }, reject)
            .finally(() => combined?.removeEventListener("abort", abort))
        }).finally(() => headerTimeoutCtl?.clear())
        // altimate_change end

        if (!chunkAbortCtl) return res
        // altimate_change start — streaming provider response bodies share the same idle watchdog
        return wrapModelStream(res, chunkTimeout, chunkAbortCtl, combined)
        // altimate_change end
      }

      const bundledFn = BUNDLED_PROVIDERS[model.api.npm]
      if (bundledFn) {
        log.info("using bundled provider", { providerID: model.providerID, pkg: model.api.npm })
        const loaded = bundledFn({
          name: model.providerID,
          ...options,
        })
        s.sdk.set(key, loaded)
        return loaded as SDK
      }

      let installedPath: string
      if (!model.api.npm.startsWith("file://")) {
        installedPath = await BunProc.install(model.api.npm, "latest")
      } else {
        log.info("loading local provider", { pkg: model.api.npm })
        installedPath = model.api.npm
      }

      const mod = await import(installedPath)

      const fn = mod[Object.keys(mod).find((key) => key.startsWith("create"))!]
      const loaded = fn({
        name: model.providerID,
        ...options,
      })
      s.sdk.set(key, loaded)
      return loaded as SDK
    } catch (e) {
      throw new InitError({ providerID: model.providerID }, { cause: e })
    }
  }

  export async function getProvider(providerID: ProviderID) {
    return state().then((s) => s.providers[providerID])
  }

  export async function getModel(providerID: ProviderID, modelID: ModelID) {
    const s = await state()
    const provider = s.providers[providerID]
    if (!provider) {
      const availableProviders = Object.keys(s.providers)
      const matches = fuzzysort.go(providerID, availableProviders, { limit: 3, threshold: -10000 })
      const suggestions = matches.map((m) => m.target)
      // altimate_change — mark a missing provider, so the error can say how to connect it
      throw new ModelNotFoundError({ providerID, modelID, suggestions, providerMissing: true })
    }

    const info = provider.models[modelID]
    if (!info) {
      const availableModels = Object.keys(provider.models)
      const matches = fuzzysort.go(modelID, availableModels, { limit: 3, threshold: -10000 })
      const suggestions = matches.map((m) => m.target)
      throw new ModelNotFoundError({ providerID, modelID, suggestions })
    }
    return info
  }

  export async function getLanguage(model: Model): Promise<LanguageModelV2> {
    const s = await state()
    const key = `${model.providerID}/${model.id}`
    if (s.models.has(key)) return s.models.get(key)!

    const provider = s.providers[model.providerID]
    const sdk = await getSDK(model)

    try {
      const language = s.modelLoaders[model.providerID]
        ? await s.modelLoaders[model.providerID](sdk, model.api.id, { ...provider.options, ...model.options }, model)
        : sdk.languageModel(model.api.id)
      // altimate_change start — replay safety follows decoded model output, never SSE heartbeat bytes
      const wrapped: LanguageModelV2 = {
        get specificationVersion() {
          return language.specificationVersion
        },
        get provider() {
          return language.provider
        },
        get modelId() {
          return language.modelId
        },
        get supportedUrls() {
          return language.supportedUrls
        },
        doGenerate: (options) => language.doGenerate(options),
        doStream: async (options) => {
          const result = await language.doStream(options)
          const reader = result.stream.getReader()
          let emitted = false
          const failure = (error: unknown) =>
            error instanceof ProviderError.StreamIdleTimeoutError
              ? new ProviderError.StreamIdleTimeoutError(error.ms, emitted)
              : error
          return {
            ...result,
            stream: new ReadableStream({
              async pull(controller) {
                try {
                  const part = await reader.read()
                  if (part.done) {
                    controller.close()
                    return
                  }
                  const value = part.value
                  if (
                    ((value.type === "text-delta" || value.type === "reasoning-delta") && value.delta.length > 0) ||
                    value.type === "tool-call" ||
                    value.type === "tool-input-start"
                  )
                    emitted = true
                  controller.enqueue(value.type === "error" ? { ...value, error: failure(value.error) } : value)
                } catch (error) {
                  controller.error(failure(error))
                }
              },
              cancel(reason) {
                return reader.cancel(reason)
              },
            }),
          }
        },
      }
      s.models.set(key, wrapped)
      return wrapped
      // altimate_change end
    } catch (e) {
      if (e instanceof NoSuchModelError)
        throw new ModelNotFoundError(
          {
            modelID: model.id,
            providerID: model.providerID,
          },
          { cause: e },
        )
      throw e
    }
  }

  export async function closest(providerID: ProviderID, query: string[]) {
    const s = await state()
    const provider = s.providers[providerID]
    if (!provider) return undefined
    for (const item of query) {
      for (const modelID of Object.keys(provider.models)) {
        if (modelID.includes(item))
          return {
            providerID,
            modelID,
          }
      }
    }
  }

  export async function getSmallModel(providerID: ProviderID) {
    const cfg = await Config.get()

    // altimate_change start — offline: only a small model on the configured endpoint; otherwise the caller's model
    if (Offline.enabled()) {
      if (!cfg.small_model) return undefined
      const parsed = parseModel(cfg.small_model)
      return Offline.endpoint(cfg, parsed.providerID) ? getModel(parsed.providerID, parsed.modelID) : undefined
    }
    // altimate_change end

    if (cfg.small_model) {
      const parsed = parseModel(cfg.small_model)
      return getModel(parsed.providerID, parsed.modelID)
    }

    const provider = await state().then((state) => state.providers[providerID])
    if (provider) {
      let priority = [
        "claude-haiku-4-5",
        "claude-haiku-4.5",
        "3-5-haiku",
        "3.5-haiku",
        "gemini-3-flash",
        "gemini-2.5-flash",
        "gpt-5-nano",
      ]
      if (providerID.startsWith("opencode")) {
        priority = ["gpt-5-nano"]
      }
      if (providerID.startsWith("github-copilot")) {
        // prioritize free models for github copilot
        priority = ["gpt-5-mini", "claude-haiku-4.5", ...priority]
      }
      // altimate_change start — Claude Agent lists Claude Code's model aliases
      if (providerID === ClaudeAgent.ID) priority = ["haiku"]
      // altimate_change end
      for (const item of priority) {
        if (providerID === ProviderID.amazonBedrock) {
          const crossRegionPrefixes = ["global.", "us.", "eu."]
          const candidates = Object.keys(provider.models).filter((m) => m.includes(item))

          // Model selection priority:
          // 1. global. prefix (works everywhere)
          // 2. User's region prefix (us., eu.)
          // 3. Unprefixed model
          const globalMatch = candidates.find((m) => m.startsWith("global."))
          if (globalMatch) return getModel(providerID, ModelID.make(globalMatch))

          const region = provider.options?.region
          if (region) {
            const regionPrefix = region.split("-")[0]
            if (regionPrefix === "us" || regionPrefix === "eu") {
              const regionalMatch = candidates.find((m) => m.startsWith(`${regionPrefix}.`))
              if (regionalMatch) return getModel(providerID, ModelID.make(regionalMatch))
            }
          }

          const unprefixed = candidates.find((m) => !crossRegionPrefixes.some((p) => m.startsWith(p)))
          if (unprefixed) return getModel(providerID, ModelID.make(unprefixed))
        } else {
          for (const model of Object.keys(provider.models)) {
            if (model.includes(item)) return getModel(providerID, ModelID.make(model))
          }
        }
      }
    }

    return undefined
  }

  // altimate_change start — Altimate Base replaces Big Pickle in implicit model sorting
  const priority = ["gpt-5", "claude-sonnet-4", "altimate-base", "gemini-3-pro"]
  // altimate_change end
  export function sort<T extends { id: string }>(models: T[]) {
    return sortBy(
      models,
      [(model) => priority.findIndex((filter) => model.id.includes(filter)), "desc"],
      [(model) => (model.id.includes("latest") ? 0 : 1), "asc"],
      [(model) => model.id, "desc"],
    )
  }


  // altimate_change start — normalize persisted model references and default-switch consent
  function isModelReference(model: unknown): model is { providerID: ProviderID; modelID: ModelID } {
    if (!model || typeof model !== "object") return false
    const value = model as Record<string, unknown>
    return typeof value.providerID === "string" && typeof value.modelID === "string"
  }

  // Share the TUI's persisted default-switch consent with headless and ACP selection.
  // Missing, unreadable, or malformed state preserves the existing default behavior.
  export async function readDefaultModelState() {
    return Filesystem.readJson<{
      recent?: { providerID: ProviderID; modelID: ModelID }[]
      declinedManagedBaseDefault?: boolean
    }>(path.join(Global.Path.state, "model.json"))
      .then((state) => ({
        recent: Array.isArray(state?.recent) ? state.recent.filter(isModelReference) : [],
        declinedManagedBaseDefault: state?.declinedManagedBaseDefault === true,
      }))
      .catch(() => ({ recent: [], declinedManagedBaseDefault: false }))
  }
  // altimate_change end

  export async function defaultModel() {
    const cfg = await Config.get()
    if (cfg.model) return parseModel(cfg.model)

    const providers = await list()
    // altimate_change start — preserve explicit/recent precedence without bypassing managed consent
    const configuredProviderEntries = Object.keys(cfg.provider ?? {})
    const hasProviderAllowlist = configuredProviderEntries.length > 0
    // A provider block is an allowlist for implicit choices. The managed
    // provider remains consent-gated, so naming it cannot activate it; an
    // explicit top-level `model` above remains authoritative.
    const providerAllowed = (id: string) =>
      !hasProviderAllowlist || (id !== FreeTier.PROVIDER_ID && configuredProviderEntries.includes(id))
    const baseProviderID = ProviderID.make(FreeTier.PROVIDER_ID)
    const baseModelID = ModelID.make(FreeTier.MODEL_ID)
    const baseProvider = providers[baseProviderID]
    // Base is excluded only by an actual enabled_providers/disabled_providers
    // verdict, which `providers` (built in state() via isProviderAllowed) already reflects. The
    // mere presence of OTHER custom `config.provider` entries (`hasProviderAllowlist`) used to hide
    // Base here too — that's the bug OpenCode Zen's keyless rejection turned into 360 failed
    // machines in 5 days (2026-09-17). `readDefaultModelState()` still parses
    // `declinedManagedBaseDefault` from disk (the TUI still writes it, and other code still reads
    // it), but it no longer vetoes this default: with public Zen broken outright, a registered Base
    // can no longer be the thing a user "declined" in favor of a keyless model that will just fail.
    const registeredBaseAvailable = Boolean(baseProvider?.models[baseModelID])
    const { recent } = await readDefaultModelState()
    for (const entry of recent) {
      // A recent entry is the user's own last pick, so it is never rewritten here — not even a
      // legacy Big Pickle one. The TUI owns the migration because it owns the disclosure, and
      // `migrateLegacyDefault()` rewrites model.json on accept, so headless follows on the next
      // launch. Migrating here instead would move a declining user to the request-logging tier
      // with no prompt and no way to refuse.
      if (!Object.hasOwn(providers, entry.providerID)) continue
      const provider = providers[entry.providerID]
      if (!Object.hasOwn(provider.models, entry.modelID)) continue
      // A stale recent pick of the now-broken keyless public Zen tier is replaced by registered
      // Base rather than replayed — it is guaranteed to fail otherwise. A credentialed/paid
      // selection (real key on the `opencode` provider, or any other provider) is never overridden.
      if (registeredBaseAvailable && isPublicZen(provider)) continue
      return { providerID: entry.providerID, modelID: entry.modelID }
    }
    // altimate_change end

    // altimate_change start — default to altimate-backend when configured and no model chosen yet
    const altimateProviderID = ProviderID.make("altimate-backend")
    const altimateProvider = providers[altimateProviderID]
    if (
      altimateProvider &&
      altimateProvider.models[ModelID.make("altimate-default")] &&
      providerAllowed(String(altimateProviderID))
    ) {
      // altimate_change start — log when altimate-backend auto-selected
      log.info("defaulting to altimate-backend/altimate-default (no model configured)")
      // altimate_change end
      return {
        providerID: altimateProviderID,
        modelID: ModelID.make("altimate-default"),
      }
    }
    // altimate_change end

    // altimate_change start — select registered Altimate Base and never select Big Pickle implicitly
    // Altimate Base owns the free fallback role that used to belong to Big Pickle. Anything the
    // user has actually connected outranks the request-logging tier. The keyless public Zen tier
    // ranks below registered Base unconditionally now — OpenCode Zen rejects keyless traffic
    // outright (2026-09-17), so there is no longer a "declined the switch, stay on public Zen"
    // choice to honor; that veto used to live here via `declinedManagedBaseDefault`. A keyed Zen
    // account still wins, so adding a paid key never silently routes prompts to the free gateway.
    // A project provider block cannot force the managed model; an explicit `model` setting above
    // remains authoritative.
    // Base is excluded from the ordinary scan so it can only be reached by the last-resort branch
    // below; otherwise it would win here whenever no provider block narrows the candidate list.
    const candidates = Object.values(providers).filter(
      (provider) => provider.id !== FreeTier.PROVIDER_ID && providerAllowed(provider.id),
    )
    if (candidates.length === 0 && !registeredBaseAvailable) throw new Error("no providers found")
    for (const provider of candidates) {
      if (registeredBaseAvailable && isPublicZen(provider)) continue
      const model = sort(Object.values(provider.models)).find(
        (candidate) => !(provider.id === "opencode" && candidate.id === "big-pickle"),
      )
      if (model) return { providerID: provider.id, modelID: model.id }
    }

    if (registeredBaseAvailable) {
      log.info("defaulting to altimate-free/altimate-base (no other connected model)")
      return { providerID: baseProviderID, modelID: baseModelID }
    }
    throw new Error("no models found")
    // altimate_change end
  }

  export function parseModel(model: string) {
    const [providerID, ...rest] = model.split("/")
    return {
      providerID: ProviderID.make(providerID),
      modelID: ModelID.make(rest.join("/")),
    }
  }

  export const ModelNotFoundError = NamedError.create("ProviderModelNotFoundError", {
    providerID: ProviderID,
    modelID: ModelID,
    suggestions: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
    // altimate_change — true when the provider itself is not available, not only the model
    providerMissing: Schema.optional(Schema.Boolean),
  })

  export const InitError = NamedError.create("ProviderInitError", {
    providerID: ProviderID,
  })

  // altimate_change start — upstream httpapi additions consumed by the experimental
  // provider handler/group and the debug agent CLI. NoModelsError mirrors the plain
  // "no models found" throw in defaultModel(); toPublicInfo/defaultModelIDs/ListResult
  // back the provider.list HttpApi endpoint (behavior matches the legacy Hono route:
  // `all` is the Info list verbatim, `default` is the top-sorted model id per provider).
  export const NoModelsError = NamedError.create("ProviderNoModelsError", {
    providerID: ProviderID,
  })

  /** Public projection of a provider Info for the list endpoint (identity today). */
  export function toPublicInfo(info: Info): Info {
    return info
  }

  /** Map of providerID -> default (top-sorted) model id, skipping providers with no models. */
  export function defaultModelIDs(providers: Record<string, Info>): Record<string, string> {
    const out: Record<string, string> = {}
    for (const [key, provider] of Object.entries(providers)) {
      const [model] = sort(Object.values(provider.models))
      if (model) out[key] = model.id
    }
    return out
  }

  /**
   * Effect Schema for the provider.list response. The `all` element reuses the fork's
   * rich zod `Info` validator via Schema.declare (same recipe as tool-zod-compat) so the
   * effect HttpApi layer gets correct types without hand-mirroring the model schema.
   */
  const InfoSchema = Schema.declare<Info>((u): u is Info => Info.safeParse(u).success)
  export const ListResult = Schema.Struct({
    all: Schema.Array(InfoSchema),
    default: Schema.Record(Schema.String, Schema.String),
    connected: Schema.Array(Schema.String),
  }).annotate({ identifier: "ProviderListResult" })
  export type ListResult = Schema.Schema.Type<typeof ListResult>
  // altimate_change end

  // altimate_change start — Effect Context.Service facade over the existing namespace
  // functions. New upstream consumers compose Provider into the Effect runtime via
  // `yield* Provider.Service` / `Provider.defaultLayer` / `Provider.node`. This is a
  // thin facade: every method delegates to the existing Promise-returning namespace
  // function above (which self-manages Instance state), so behavior is unchanged. The
  // imperative wrappers (list/getModel/getLanguage/defaultModel/...) remain exported
  // for the fork's synchronous callers.
  export interface Interface {
    // altimate_change start — expose the full provider database to the public-info handler
    readonly all: () => Effect.Effect<Record<ProviderID, Info>>
    // altimate_change end
    readonly list: () => Effect.Effect<Record<ProviderID, Info>>
    readonly getProvider: (providerID: ProviderID) => Effect.Effect<Info>
    readonly getModel: (providerID: ProviderID, modelID: ModelID) => Effect.Effect<Model>
    readonly getLanguage: (model: Model) => Effect.Effect<LanguageModelV2>
    readonly closest: (
      providerID: ProviderID,
      query: string[],
    ) => Effect.Effect<{ providerID: ProviderID; modelID: string } | undefined>
    readonly getSmallModel: (providerID: ProviderID) => Effect.Effect<Model | undefined>
    readonly defaultModel: () => Effect.Effect<{ providerID: ProviderID; modelID: ModelID }>
  }

  export class Service extends Context.Service<Service, Interface>()("@opencode/Provider") {}

  // Failure type surfaced by the resolved service (consumers narrow with `instanceof`).
  // `defaultModel`/`getModel`/`getLanguage` reject with `ModelNotFoundError` or a plain
  // `Error` ("no providers found" / "no models found"); callers cast the squashed cause
  // to this union before narrowing.
  export type DefaultModelError = InstanceType<typeof ModelNotFoundError> | Error

  // altimate_change start — Provider.Service delegates to legacy Promise functions that read Instance.directory
  const withLegacyInstance = <A>(fn: () => Promise<A>) =>
    Effect.gen(function* () {
      const ctx = yield* InstanceRef
      return yield* Effect.promise(() => (ctx ? Instance.restore(ctx, fn) : fn()))
    })

  export const layer = Layer.succeed(
    Service,
    Service.of({
      // altimate_change start — Effect wrapper for the full provider database
      all: () => withLegacyInstance(() => all()),
      // altimate_change end
      list: () => withLegacyInstance(() => list()),
      getProvider: (providerID) => withLegacyInstance(() => getProvider(providerID)),
      getModel: (providerID, modelID) => withLegacyInstance(() => getModel(providerID, modelID)),
      getLanguage: (model) => withLegacyInstance(() => getLanguage(model)),
      closest: (providerID, query) => withLegacyInstance(() => closest(providerID, query)),
      getSmallModel: (providerID) => withLegacyInstance(() => getSmallModel(providerID)),
      defaultModel: () => withLegacyInstance(() => defaultModel()),
    }),
  )
  // altimate_change end

  export const defaultLayer = layer

  export const node = LayerNode.make(layer, [])

  // Effect accessor over the Service (mirrors Env.use): `Provider.use.list()`
  // returns an Effect requiring `Provider.Service` in R. Used by tests/consumers
  // that compose Provider into an Effect runtime via `Provider.defaultLayer`.
  export const use = serviceUse(Service)
  // altimate_change end
}
