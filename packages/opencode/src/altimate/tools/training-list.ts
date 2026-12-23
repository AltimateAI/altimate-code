// altimate_change - Training list tool for AI Teammate learned knowledge
import z from "zod"
import { formatBudgetUsage, budgetContext } from "../training/prompt"
import { Tool } from "../../tool/tool"
import { Log } from "@/altimate/util/log"
import { TrainingStore, TrainingPrompt, TrainingInsights } from "../training"
import { TrainingKind } from "../training/types"

const log = Log.create({ service: "tool.training_list" })

// Tool output past 50 KB loses its middle. Entries left out of the prompt share this much full text in a
// listing; the rest are shortened and can be read one at a time by id.
const FULL_TEXT_BYTES = 20 * 1024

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

      const budget = await TrainingPrompt.budgetUsage(undefined, budgetContext(ctx))

      if (args.id !== undefined) {
        // Both scopes can hold the same id; show each.
        const matches = entries.filter((e) => e.id === args.id)
        return {
          title: matches.length ? `Training: ${args.id}` : "Training: not found",
          metadata: { count: matches.length, budgetPercent: budget.percent },
          output: matches.length
            ? matches.map((e) => `### ${e.id} (${e.scope})\n${e.content}`).join("\n\n")
            : `No training entry with id "${args.id}" matches these filters. Ids look like training/<kind>/<name>; call training_list without id to see the entries.`,
        }
      }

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
      let fullTextLeft = FULL_TEXT_BYTES
      const sections: string[] = []
      for (const kind of ["rule", "pattern", "standard", "glossary", "context", "playbook"] as const) {
        const items = grouped.get(kind)
        if (!items || items.length === 0) continue
        sections.push(`### ${kind.charAt(0).toUpperCase() + kind.slice(1)}s`)
        for (const e of items) {
          const applied = e.meta.applied > 0 ? ` (applied ${e.meta.applied}x)` : ""
          const source = e.meta.source ? ` — from: ${e.meta.source}` : ""
          const scope = e.scope === "global" ? " [global]" : ""
          const notLoaded = budget.disabled === true || omitted.has(`${e.scope}:${e.id}`)
          const size = Buffer.byteLength(e.content)
          const full = notLoaded && size <= fullTextLeft
          if (full) fullTextLeft -= size
          const firstLine = e.content.split("\n")[0]
          const shortened = !full && (firstLine.length > 120 || e.content.includes("\n"))
          const preview = full ? indent(e.content) : firstLine.slice(0, 120) + (shortened ? "..." : "")
          const readMore = notLoaded && shortened ? `\n  Full text: training_list with id "${e.id}"` : ""
          sections.push(
            `- **${e.name}**${scope}${applied}${source}${notLoaded ? " [not loaded]" : ""}\n  ${preview}${readMore}`,
          )
        }
        sections.push("")
      }

      // Self-improvement insights
      const insights = await TrainingInsights.analyze()
      const insightText = TrainingInsights.format(insights)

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
