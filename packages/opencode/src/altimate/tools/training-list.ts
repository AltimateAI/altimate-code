// altimate_change - Training list tool for AI Teammate learned knowledge
import z from "zod"
import { formatBudgetUsage, budgetContext } from "../training/prompt"
import { Tool } from "../../tool/tool"
import { Log } from "@/altimate/util/log"
import { TrainingStore, TrainingPrompt, TrainingInsights } from "../training"
import { TrainingKind } from "../training/types"

const log = Log.create({ service: "tool.training_list" })

// Tool output past 50 KB or 2,000 lines loses its middle, so a whole listing stays below both.
// Whatever does not fit in full is shortened and can be read one at a time by id.
const LISTING_BYTES = 46 * 1024
const LISTING_LINES = 1800
/** Room for the kind headings and the "more not listed" line. */
const HEADINGS = { bytes: 512, lines: 24 }
const INSIGHTS = { bytes: 6 * 1024, lines: 200 }

const sizeOf = (text: string) => ({ bytes: Buffer.byteLength(text), lines: text.split("\n").length })

const indent = (text: string) => text.replaceAll("\n", "\n  ")

export const TrainingListTool = Tool.define("training_list", {
  description: [
    "List all learned training entries (patterns, rules, glossary, standards).",
    "Shows what your teammate has been taught and how often each entry has been applied.",
    "Reports shared training + memory usage and marks local training entries left out of the prompt.",
    "Pass id (for example training/rule/no-float) to read one entry in full.",
    "Use this to review training, check what's been learned, or find entries to update/remove.",
    "",
    "Filter by kind (pattern/rule/glossary/standard/context/playbook) or scope (global/project/all).",
  ].join("\n"),
  parameters: z.object({
    id: z
      .string()
      .optional()
      .describe("Read one entry in full by its id, training/<kind>/<name>, as named when an entry is left out of the prompt"),
    kind: TrainingKind.optional().describe("Filter by kind: pattern, rule, glossary, standard, context, or playbook"),
    scope: z
      .enum(["global", "project", "all"])
      .optional()
      .default("all")
      .describe("Filter by scope"),
  }),
  async execute(args, ctx) {
    try {
      const entries = await TrainingStore.list({
        kind: args.kind,
        scope: args.scope === "all" ? undefined : args.scope,
      })

      if (args.id !== undefined) {
        // Both scopes can hold the same id; show each.
        const matches = entries.filter((e) => e.id === args.id)
        return {
          title: matches.length ? `Training: ${args.id}` : "Training: not found",
          metadata: { count: matches.length },
          output: matches.length
            ? matches.map((e) => `### ${e.id} (${e.scope})\n${e.content}`).join("\n\n")
            : `No training entry with id "${args.id}" matches these filters. Ids look like training/<kind>/<name>; call training_list without id to see the entries.`,
        }
      }

      const budget = await TrainingPrompt.budgetUsage(undefined, budgetContext(ctx))

      if (entries.length === 0) {
        const hint = args.kind ? ` of kind "${args.kind}"` : ""
        return {
          title: "Training: empty",
          metadata: { count: 0, budgetPercent: budget.percent },
          output: `No training entries found${hint}. Use /teach to learn from example files, /train to learn from documents, or correct me and I'll offer to save the rule.\n\n${formatBudgetUsage(budget)}`,
        }
      }

      const counts = await TrainingStore.count({
        kind: args.kind,
        scope: args.scope === "all" ? undefined : args.scope,
      })
      const summary = [
        `## Training Status`,
        "",
        `| Kind | Count |`,
        `|------|-------|`,
        `| Patterns | ${counts.pattern} |`,
        `| Rules | ${counts.rule} |`,
        `| Glossary | ${counts.glossary} |`,
        `| Standards | ${counts.standard} |`,
        `| Context | ${counts.context} |`,
        `| Playbooks | ${counts.playbook} |`,
        `| **Total** | **${entries.length}** |`,
        "",
        formatBudgetUsage(budget),
        "",
      ].join("\n")

      // Sort by applied count descending for visibility of most-used entries
      const sorted = [...entries].sort((a, b) => b.meta.applied - a.meta.applied)

      // Find top applied entries for highlight
      const topApplied = sorted.filter((e) => e.meta.applied > 0).slice(0, 3)
      let highlights = ""
      if (topApplied.length > 0) {
        highlights =
          "**Most applied**: " +
          topApplied.map((e) => `\`${e.name}\` (${e.meta.applied}x)`).join(", ") +
          "\n\n"
      }

      // Group by kind for display
      const grouped = new Map<string, typeof entries>()
      for (const e of entries) {
        const list = grouped.get(e.kind) ?? []
        list.push(e)
        grouped.set(e.kind, list)
      }

      const omitted = new Set(
        budget.omitted?.filter((block) => !("remote" in block)).map((block) => `${block.scope}:${block.id}`),
      )
      // Self-improvement insights, fewer of them when there are very many
      let insights = await TrainingInsights.analyze()
      const fitsInsights = (size: { bytes: number; lines: number }) =>
        size.bytes <= INSIGHTS.bytes && size.lines <= INSIGHTS.lines
      while (!fitsInsights(sizeOf(TrainingInsights.format(insights)))) insights = insights.slice(0, -1)
      const insightText = TrainingInsights.format(insights)

      const fixed = sizeOf(summary + highlights + insightText)
      const room = {
        bytes: LISTING_BYTES - HEADINGS.bytes - fixed.bytes,
        lines: LISTING_LINES - HEADINGS.lines - fixed.lines,
      }
      /** Takes the space `text` needs beyond the `shown` text it replaces, if there is any left. */
      const take = (text: string, shown?: string) => {
        const before = shown === undefined ? { bytes: 0, lines: 0 } : sizeOf(shown + "\n")
        const after = sizeOf(text + "\n")
        const bytes = after.bytes - before.bytes
        const lines = after.lines - before.lines
        if (bytes > room.bytes || lines > room.lines) return false
        room.bytes -= bytes
        room.lines -= lines
        return true
      }
      let unlisted = 0
      const listed = (["rule", "pattern", "standard", "glossary", "context", "playbook"] as const).flatMap((kind) => {
        const items = (grouped.get(kind) ?? []).flatMap((e) => {
          const applied = e.meta.applied > 0 ? ` (applied ${e.meta.applied}x)` : ""
          const source = e.meta.source ? ` — from: ${e.meta.source}` : ""
          const scope = e.scope === "global" ? " [global]" : ""
          const notLoaded = budget.disabled === true || omitted.has(`${e.scope}:${e.id}`)
          const heading = `- **${e.name}**${scope}${applied}${source}${notLoaded ? " [not loaded]" : ""}\n  `
          const firstLine = e.content.split("\n")[0]
          const shortened = firstLine.length > 120 || e.content.includes("\n")
          const short =
            heading +
            firstLine.slice(0, 120) +
            (shortened ? "..." : "") +
            (notLoaded && shortened ? `\n  Full text: training_list with id "${e.id}"` : "")
          if (!take(short)) {
            unlisted++
            return []
          }
          return [{ short, full: notLoaded && shortened ? heading + indent(e.content) : undefined }]
        })
        return items.length ? [{ title: `### ${kind.charAt(0).toUpperCase() + kind.slice(1)}s`, items }] : []
      })
      // Every entry is listed before any gets its full text, so long entries cannot push others out.
      const sections = listed.flatMap(({ title, items }) => [
        title,
        ...items.map(({ short, full }) => (full !== undefined && take(full, short) ? full : short)),
        "",
      ])
      if (unlisted > 0)
        sections.push(`${unlisted} more not listed here. Filter by kind or scope, or read one by its id.`, "")

      return {
        title: `Training: ${entries.length} entries`,
        metadata: { count: entries.length, budgetPercent: budget.percent },
        output: summary + highlights + sections.join("\n") + insightText,
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      log.error("failed to list training", { error: msg })
      return {
        title: "Training List: ERROR",
        metadata: { count: 0, budgetPercent: 0 },
        output: `Failed to list training: ${msg}`,
      }
    }
  },
})
