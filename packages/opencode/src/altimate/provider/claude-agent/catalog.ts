export * as ClaudeAgentCatalog from "./catalog"

import type { AccountInfo } from "@anthropic-ai/claude-agent-sdk"
import { createHash } from "node:crypto"
import { Option, Schema } from "effect"
import type { Provider } from "@/provider/provider"
import { ModelID, ProviderID } from "@/provider/schema"
import type { ClaudeProbe } from "./claude/probe"
import { ClaudeAgentID } from "./id"
import { ClaudeAgentStorage } from "./storage"
import { Flock } from "@/util/flock"

// A save takes milliseconds, and a first turn waits for it, so give up soon. A lock left by a crashed run counts as
// abandoned before the wait ends.
const LOCK = { staleMs: 1_000, timeoutMs: 2_000, baseDelayMs: 20, maxDelayMs: 100 }

// Ported from upstream `claude-agent/provider.ts`: the model list kept between starts, so the CLI
// can list Claude models without running `claude`.
const CatalogModel = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  efforts: Schema.Array(Schema.String),
  contextWindow: Schema.optionalKey(Schema.Number),
  resolvedModel: Schema.optionalKey(Schema.String),
})
type CatalogModel = typeof CatalogModel.Type
const Catalog = Schema.Struct({
  priceSource: Schema.optionalKey(Schema.String),
  models: Schema.Array(CatalogModel),
})
export type Catalog = typeof Catalog.Type
// One saved list per connection: a project whose config points Claude Code at a gateway or an API key sees
// different models and prices than one using the machine's own Claude Code login. No settings keeps the
// original key, so lists saved before this split still load.
function key(connection: Readonly<Record<string, string>>) {
  const entries = Object.entries(connection).sort(([a], [b]) => a.localeCompare(b))
  if (entries.length === 0) return "models"
  return `models-${createHash("sha256").update(JSON.stringify(entries)).digest("hex").slice(0, 16)}`
}

// Before the first `claude` start reports its models. Claude Code resolves these aliases to its
// current models, so they stay valid as Anthropic ships new ones.
const FALLBACK: readonly CatalogModel[] = [
  { id: "opus", name: "Opus", efforts: [] },
  { id: "sonnet", name: "Sonnet", efforts: [] },
  { id: "haiku", name: "Haiku", efforts: [] },
]

const DEFAULT_CONTEXT = 200_000
const DEFAULT_OUTPUT = 32_000

// Mantle is Bedrock serving Anthropic's API, and Bedrock's list drops most `anthropic.…` IDs,
// so it uses Anthropic's prices.
const PRICE_SOURCES: Partial<Record<NonNullable<AccountInfo["apiProvider"]>, string>> = {
  firstParty: "anthropic",
  anthropicAws: "anthropic",
  anthropicGoogleCloud: "anthropic",
  mantle: "anthropic",
  bedrock: "amazon-bedrock",
  vertex: "google-vertex",
  foundry: "azure",
}

export async function load(connection: Readonly<Record<string, string>> = {}): Promise<Catalog> {
  const saved = Schema.decodeUnknownOption(Catalog)(await ClaudeAgentStorage.read(key(connection)))
  return Option.getOrElse(saved, (): Catalog => ({ models: [] }))
}

// Saves what a probe or a chat's startup reported. Returns whether the list changed, so the
// caller knows the provider list needs a reload to show it.
export function update(
  probe: ClaudeProbe.Result,
  baseURL: string | undefined,
  connection: Readonly<Record<string, string>> = {},
): Promise<boolean> {
  return exclusive(connection, () => save(probe, baseURL, connection))
}

// Saves the window a running chat's process reported for its model.
export function saveContext(
  model: Pick<CatalogModel, "id" | "resolvedModel">,
  contextWindow: number,
  connection: Readonly<Record<string, string>> = {},
) {
  return exclusive(connection, async () => {
    const current = await load(connection)
    // Not matched: a model the user configured by its own ID, which Claude Code does not list, or an alias that
    // has moved to another model since this process started.
    const entry = current.models.find((item) => item.id === model.id && item.resolvedModel === model.resolvedModel)
    if (!entry || entry.contextWindow === contextWindow) return
    await ClaudeAgentStorage.write(key(connection), {
      ...current,
      models: current.models.map((item) => (item === entry ? { ...item, contextWindow } : item)),
    })
  })
}

// One at a time, across processes too: a chat and its title request start together, headless runs overlap, and
// each read-modify-writes the same file.
function exclusive<T>(connection: Readonly<Record<string, string>>, run: () => Promise<T>) {
  return Flock.withLock(`claude-agent-catalog:${key(connection)}`, run, LOCK)
}

async function save(
  probe: ClaudeProbe.Result,
  baseURL: string | undefined,
  connection: Readonly<Record<string, string>>,
) {
  const current = await load(connection)
  const source = priceSource(probe.account, baseURL)
  const next: Catalog = {
    ...(source ? { priceSource: source } : {}),
    models: fromClaude(probe.models, current.models),
  }
  if (JSON.stringify(next) === JSON.stringify(current)) return false
  await ClaudeAgentStorage.write(key(connection), next)
  return true
}

export function provider(
  catalog: Catalog,
  database: Readonly<Record<string, { readonly models: Readonly<Record<string, Provider.Model>> }>>,
): Provider.Info {
  const prices = catalog.priceSource ? database[catalog.priceSource]?.models : undefined
  const models = catalog.models.length > 0 ? catalog.models : FALLBACK
  return {
    id: ProviderID.make(ClaudeAgentID.ID),
    name: "Claude Agent",
    source: "custom",
    env: [],
    options: {},
    models: Object.fromEntries(models.map((model) => [model.id, toModel(model, prices)])),
  }
}

// A chat's startup report has no context windows, so it keeps the saved ones until the alias moves to
// another model.
function fromClaude(models: readonly ClaudeProbe.Model[], saved: readonly CatalogModel[]): CatalogModel[] {
  const known = new Map(saved.map((model) => [model.id, model]))
  const result: CatalogModel[] = []
  for (const model of models) {
    // "default" follows Claude Code's own default, which can change under a running session.
    if (model.value === "default") continue
    const before = known.get(model.value)
    const contextWindow =
      model.contextWindow ?? (before?.resolvedModel === model.resolvedModel ? before?.contextWindow : undefined)
    result.push({
      id: model.value,
      name: model.displayName,
      efforts: model.supportedEffortLevels ?? [],
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(model.resolvedModel ? { resolvedModel: model.resolvedModel } : {}),
    })
  }
  return result
}

// A subscription covers usage, and a custom base URL or an enterprise gateway can bill anything,
// so they show no cost.
function priceSource(account: AccountInfo, baseURL: string | undefined) {
  if (baseURL) return
  if (account.apiProvider === undefined) return
  if (account.apiProvider === "firstParty" && account.apiKeySource === undefined) return
  return PRICE_SOURCES[account.apiProvider]
}

function toModel(model: CatalogModel, prices: Readonly<Record<string, Provider.Model>> | undefined): Provider.Model {
  // The 1M context version's price tiers are on the base model.
  const id = (model.resolvedModel ?? model.id).replace(/\[1m\]$/, "")
  // Mantle names models `anthropic.claude-…`, and Vertex lists current models as `claude-…@default`.
  const priced = prices?.[id] ?? prices?.[id.replace(/^anthropic\./, "")] ?? prices?.[`${id}@default`]
  return {
    id: ModelID.make(model.id),
    providerID: ProviderID.make(ClaudeAgentID.ID),
    api: { id: model.id, url: "", npm: ClaudeAgentID.PACKAGE },
    name: model.name,
    family: model.id.includes("haiku") ? "claude-haiku" : undefined,
    capabilities: {
      // Claude Code sets sampling itself; temperature, top-p and top-k are not passed through.
      temperature: false,
      reasoning: true,
      attachment: true,
      toolcall: true,
      input: { text: true, audio: false, image: true, video: false, pdf: true },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
      interleaved: false,
    },
    cost: priced?.cost ?? { input: 0, output: 0, cache: { read: 0, write: 0 } },
    // The SDK reports context windows before a prompt, but not output limits.
    limit: { context: model.contextWindow ?? DEFAULT_CONTEXT, output: priced?.limit.output ?? DEFAULT_OUTPUT },
    status: "active",
    options: {},
    headers: {},
    release_date: "",
    variants: Object.fromEntries(model.efforts.map((effort) => [effort, { effort }])),
  }
}
