// altimate_change - new file: dbt manifest context card for the AI lane
//
// On by default in `reviewPullRequest` (the `contextCard` switch; opt out with
// `ai: { contextCard: false }` or `ALTIMATE_REVIEW_AI_CONTEXT_CARD=0`; needs a manifest): each file
// sent to the AI reviewer carries a short block of manifest facts the diff does
// not show — materialization and keys, parents and children, declared columns
// and their tests, sibling models; for a macro, its callers and adapter variants.
import { type AiReviewFile, screenedText } from "./ai-review"
import { reportFailure } from "./failure"
import { clipUnits } from "./format"

/** Manifest facts about one model, snapshot or seed. */
export interface ModelCard {
  /** The node's name in the manifest (a seed's name has no `.csv`). */
  name?: string
  /** The node's `original_file_path` (project-relative): the file the card describes, screened
   *  before the card is sent. Never rendered. */
  path?: string
  resourceType: string
  materialized?: string
  uniqueKey?: string
  incrementalStrategy?: string
  partitionBy?: string
  clusterBy?: string
  contractEnforced: boolean
  /** Direct parents: model/seed/snapshot names and `source.table` names. */
  parents: string[]
  /** Direct downstream models. */
  children: string[]
  exposures: string[]
  /** Columns declared in yml (at most 25), with the tests attached to each. */
  columns: Array<{ name: string; dataType?: string; tests: string[] }>
  /** Other models in the same directory sharing at least one direct parent (at most 8). */
  siblings: string[]
}

/** Manifest facts about one macro. */
export interface MacroCard {
  /** The macro the card describes (resolved by file path in the project, else by name). */
  name: string
  /** Models whose `depends_on.macros` include it (at most 10, models changed in the PR first). */
  callers: string[]
  /** The dispatcher `<base>` and other `<adapter>__<base>` macros, each with the project-relative
   *  file that defines it (screened before the variant is listed; one without a path is not). */
  variants: Array<{ name: string; path?: string }>
}

export type ContextCard = { name: string; model: ModelCard } | { name: string; macro: MacroCard }

/** Characters of context card per file. */
export const CARD_MAX_CHARS = 600
/** Characters of context card per model call: at least 6,000, and 400 per file in the
 *  call, so a full coverage batch (30 files) keeps the cards of its macros and yml. */
export const CARD_BATCH_MAX_CHARS = 6_000
export const CARD_BATCH_CHARS_PER_FILE = 400

/** List caps tried in order until the card fits. */
const LIST_CAPS = [25, 10, 6, 3, 1, 0]

function list(items: string[], cap: number): string {
  const shown = items.slice(0, cap).join(", ")
  const more = items.length - Math.min(cap, items.length)
  return more > 0 ? `${shown}${shown ? " " : ""}+${more} more` : shown
}

function renderOne(card: ContextCard, cap: number): string[] {
  if ("macro" in card) {
    const m = card.macro
    const lines = [`macro \`${m.name}\``]
    if (m.callers.length) lines.push(`callers: ${list(m.callers, cap)}`)
    if (m.variants.length) lines.push(`variants: ${list(m.variants.map((v) => (v.path ? `${v.name} (${v.path})` : v.name)), cap)}`)
    return lines
  }
  const m = card.model
  const attrs = [
    m.materialized && `materialized: ${m.materialized}`,
    m.incrementalStrategy && `strategy: ${m.incrementalStrategy}`,
    m.uniqueKey && `unique_key: ${m.uniqueKey}`,
    m.partitionBy && `partition_by: ${m.partitionBy}`,
    m.clusterBy && `cluster_by: ${m.clusterBy}`,
    m.contractEnforced && "contract: enforced",
  ].filter(Boolean)
  const lines = [`${m.resourceType} \`${card.name}\`${attrs.length ? `: ${attrs.join("; ")}` : ""}`]
  if (m.parents.length) lines.push(`parents: ${list(m.parents, cap)}`)
  if (m.children.length) lines.push(`children: ${list(m.children, cap)}`)
  if (m.exposures.length) lines.push(`exposures: ${list(m.exposures, cap)}`)
  if (m.columns.length) {
    const cols = m.columns.map((c) => `${c.name}${c.dataType ? ` ${c.dataType}` : ""}${c.tests.length ? ` [${c.tests.join(", ")}]` : ""}`)
    lines.push(`columns: ${list(cols, cap)}`)
  }
  if (m.siblings.length) lines.push(`siblings: ${list(m.siblings, cap)}`)
  return lines
}

/** The card text for one file (one or more cards), at most `maxChars`; lists shrink to `+N more` first. */
export function renderContextCard(card: ContextCard | ContextCard[], maxChars = CARD_MAX_CHARS): string {
  const cards = Array.isArray(card) ? card : [card]
  if (!cards.length) return ""
  let text = ""
  for (const cap of LIST_CAPS) {
    text = cards.flatMap((c) => renderOne(c, cap)).join("\n")
    if (text.length <= maxChars) return text
  }
  return clipUnits(text, maxChars - 1) + "…"
}

const MODEL_KINDS = new Set(["model_sql", "python_model", "snapshot", "seed"])
const DECLARING_KINDS = new Set(["schema_yml", "source_yml", "test"])

interface CardSource {
  modelCard?(name: string, opts?: { path?: string }): Promise<ModelCard | undefined>
  patchedModels?(path: string): Promise<string[]>
  macroCard?(name: string, opts?: { path?: string; changedModels?: string[] }): Promise<MacroCard | undefined>
  graphParents?(paths: string[]): Promise<Array<{ kind: string; name: string }>>
  modelFiles?(name: string): Promise<string[] | undefined>
}

/** The screen a card passes before it is sent: the project root (repo-relative) and the check on
 *  the repo-relative file the card describes (the orchestrator's `AiScreen.pathOk`). Required:
 *  there is no unscreened card. */
export interface CardScreen {
  root?: string
  ok(path: string): Promise<boolean>
}

/**
 * Attach a rendered card to each file the manifest knows: models, snapshots and
 * seeds get their own card, macros theirs, a yml or singular test the cards of the
 * models it declares (`patch_path`) or tests (at most 3). Files without facts get none.
 * Pass only the files the lane sends. A model card is sent only when the file it describes
 * passes `screen` (a model whose file is withheld, excluded, credential-named, a symlink, holds
 * key material or could not be read gets no card); a name or variant is listed only when every
 * file it resolves to passes, and one that resolves to no file is left out; no card text holding
 * key material is sent. Never throws: a card that cannot be built is left out and its error goes to the job
 * log only. Returns how many files' cards could not be built.
 */
export async function attachContextCards(files: AiReviewFile[], runner: CardSource, screen: CardScreen): Promise<number> {
  if (typeof screen?.ok !== "function") throw new Error("attachContextCards needs a screen")
  const prefix = screen.root ? screen.root.replace(/^\.?\/+/, "").replace(/\/+$/, "") + "/" : ""
  /** The screen's answer, `false` for anything but `true` or a check that throws. */
  const passes = (p: string) => Promise.resolve().then(() => screen.ok(p)).then((v) => v === true, () => false)
  /** The model card's own file passes the screen (the lane file itself when the node names none). */
  const cardOk = async (model: ModelCard, own?: string) => {
    const p = typeof model.path === "string" && model.path ? repoPath(model.path) : own
    return !!p && (await passes(p))
  }
  /** A repo-relative path for a manifest (project-relative) one. */
  const repoPath = (p: string) => prefix + p.replace(/\\/g, "/").replace(/^\.?\/+/, "")
  // Names a card lists (parents, children, siblings, callers) only when every file the manifest
  // gives for them passes the screen (a source's is its yml). A name the lookup cannot resolve
  // (no lookup, a failed one, or no file) is left out.
  const nameOkCache = new Map<string, Promise<boolean>>()
  const nameOk = (name: string) => {
    let hit = nameOkCache.get(name)
    if (!hit) {
      hit = (async () => {
        if (typeof runner.modelFiles !== "function") return false
        const found: unknown = await runner.modelFiles(name).catch(() => undefined)
        if (!Array.isArray(found) || !found.length) return false
        for (const p of found) if (typeof p !== "string" || !p || !(await passes(repoPath(p)))) return false
        return true
      })()
      nameOkCache.set(name, hit)
    }
    return hit
  }
  const shown = async (names: string[]) => {
    const ok = await Promise.all(names.map(nameOk))
    return names.filter((_, i) => ok[i])
  }
  const screenModel = async (m: ModelCard): Promise<ModelCard> => ({
    ...m,
    parents: await shown(m.parents),
    children: await shown(m.children),
    siblings: await shown(m.siblings),
  })
  // A variant is listed only when the file the runner gives for it passes the screen.
  const variantOk = async (v: { name: string; path?: string }) =>
    typeof v?.path === "string" && !!v.path && (await passes(repoPath(v.path)))
  const screenMacro = async (m: MacroCard): Promise<MacroCard> => {
    const variants = await Promise.all(m.variants.map(variantOk))
    return { ...m, callers: await shown(m.callers), variants: m.variants.filter((_, i) => variants[i]) }
  }
  const changedModels = files.filter((f) => MODEL_KINDS.has(f.kind ?? "model_sql")).map((f) => f.model)
  const cardsFor = async (f: AiReviewFile): Promise<ContextCard[]> => {
    const kind = f.kind ?? "model_sql"
    if (MODEL_KINDS.has(kind)) {
      const model = await runner.modelCard?.(f.model, { path: f.path })
      return model && (await cardOk(model, f.path)) ? [{ name: model.name ?? f.model, model: await screenModel(model) }] : []
    }
    if (kind === "macro") {
      const macro = await runner.macroCard?.(f.model, { path: f.path, changedModels })
      return macro ? [{ name: macro.name, macro: await screenMacro(macro) }] : []
    }
    if (!DECLARING_KINDS.has(kind)) return []
    const [declared, parents] = await Promise.all([
      runner.patchedModels?.(f.path) ?? Promise.resolve([]),
      runner.graphParents?.([f.path]) ?? Promise.resolve([]),
    ])
    const tested = (parents ?? []).filter((p) => p.kind === "model").map((p) => p.name)
    const names = [...new Set([...(declared ?? []), ...tested])].slice(0, 3)
    const cards = await Promise.all(
      names.map(async (name) => {
        const model = await runner.modelCard?.(name)
        return { name, model: model && (await cardOk(model)) ? await screenModel(model) : undefined }
      }),
    )
    return cards.flatMap((c) => (c.model ? [{ name: c.model.name ?? c.name, model: c.model }] : []))
  }
  let failed = 0
  await Promise.all(
    files.map(async (f) => {
      const cards = await cardsFor(f).catch((err) => {
        reportFailure("ai_error", { check: "context_card", path: f.path }, err)
        failed++
        return []
      })
      const text = renderContextCard(cards)
      if (text && screenedText(text)) f.card = text
    }),
  )
  return failed
}
