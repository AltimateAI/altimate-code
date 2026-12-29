import path from "path"
import z from "zod"
import { loadRawManifest } from "../native/dbt/helpers"
import { Instance } from "../../project/instance"
import { Tool } from "../../tool/tool"
import { Dispatcher } from "../native"
import type { DbtManifestResult } from "../native/types"

export const DbtManifestTool = Tool.define("dbt_manifest", {
  description:
    "Parse a dbt manifest.json file to extract models, sources, tests, and dependencies. Useful for understanding project structure and lineage.",
  parameters: z.object({
    path: z.string().describe("Path to the dbt manifest.json file (e.g. target/manifest.json, or under the `target-path` set in dbt_project.yml)"),
  }),
  async execute(args, ctx) {
    try {
      // Relative to the session's project, which a server can run apart from its own directory.
      const file = path.isAbsolute(args.path) ? args.path : path.resolve(Instance.directory, args.path)
      let result = await Dispatcher.call("dbt.manifest", { path: file })

      // The parser reports a missing or unreadable file as an empty project, and counts what it can
      // from a file that is not a manifest; check the file itself either way.
      const empty = !result.model_count && !result.source_count
      const state = manifestState(file)
      // dbt may have finished writing the manifest between the two reads: parse what is there now.
      if (empty && state === "has-nodes") result = await Dispatcher.call("dbt.manifest", { path: file })
      if (state === "unreadable") {
        return {
          title: "Manifest: ERROR",
          metadata: {
            model_count: 0,
            source_count: 0,
            test_count: 0,
            snapshot_count: 0,
            seed_count: 0,
            error: "manifest unreadable",
          },
          output: `The file at ${file} could not be read as a dbt manifest. This does not mean the project has no models. Check the path, or have dbt write the manifest again.`,
        }
      }
      if (state === "missing") {
        return {
          title: "Manifest: not found",
          metadata: {
            model_count: 0,
            source_count: 0,
            test_count: 0,
            snapshot_count: 0,
            seed_count: 0,
            error: "manifest not found",
          },
          output: `No manifest at ${file}. This does not mean the project has no models. dbt writes it to \`target/\`, or to \`target-path\` in dbt_project.yml or the DBT_TARGET_PATH variable, when it runs or compiles, both relative to the folder that holds dbt_project.yml. Look there and pass the absolute path, or list the model files with glob.`,
        }
      }

      return {
        title: `Manifest: ${result.model_count ?? 0} models, ${result.source_count ?? 0} sources`,
        metadata: {
          model_count: result.model_count,
          source_count: result.source_count,
          test_count: result.test_count,
          snapshot_count: result.snapshot_count,
          seed_count: result.seed_count,
          ...((result as any).error && { error: (result as any).error }),
        },
        output: formatManifest(result),
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      return {
        title: "Manifest: ERROR",
        metadata: { model_count: 0, source_count: 0, test_count: 0, snapshot_count: 0, seed_count: 0, error: msg },
        output: `Failed to parse manifest: ${msg}\n\nEnsure the manifest.json exists and the dispatcher is running.`,
      }
    }
  },
})

/**
 * Why the parser saw an empty project. A dbt manifest is an object with a `nodes` object; anything else
 * (an array, an unrelated JSON file) is not one. The parser's own error is not passed on: it can quote
 * the file, which may not be a manifest at all.
 */
function manifestState(file: string) {
  try {
    const raw = loadRawManifest(file)
    if (!raw) return "missing"
    const nodes = raw.nodes
    if (typeof nodes !== "object" || nodes === null || Array.isArray(nodes)) return "unreadable"
    const named = Object.keys(nodes).length > 0 || Object.keys(raw.sources ?? {}).length > 0
    return named ? "has-nodes" : "read"
  } catch {
    return "unreadable"
  }
}

function formatManifest(result: DbtManifestResult): string {
  const lines: string[] = []

  lines.push("=== Project Summary ===")
  lines.push(`Models: ${result.model_count ?? 0}`)
  lines.push(`Sources: ${result.source_count ?? 0}`)
  lines.push(`Tests: ${result.test_count ?? 0}`)
  lines.push(`Snapshots: ${result.snapshot_count ?? 0}`)
  lines.push(`Seeds: ${result.seed_count ?? 0}`)

  const models = result.models ?? []
  const sources = result.sources ?? []

  if (models.length > 0) {
    lines.push("")
    lines.push("=== Models ===")
    lines.push("Name | Schema | Materialized | Dependencies | Columns")
    lines.push("-----|--------|-------------|-------------|--------")
    for (const model of models) {
      const depsArr = model.depends_on ?? []
      const colsArr = model.columns ?? []
      const deps = depsArr.length > 0 ? depsArr.map((d) => d.split(".").pop()).join(", ") : "-"
      const cols = colsArr.length > 0 ? colsArr.map((c) => c.name).join(", ") : "-"
      lines.push(`${model.name ?? "-"} | ${model.schema_name ?? "-"} | ${model.materialized ?? "-"} | ${deps} | ${cols}`)
    }
  }

  if (sources.length > 0) {
    lines.push("")
    lines.push("=== Sources ===")
    lines.push("Source | Table | Schema | Columns")
    lines.push("-------|-------|--------|--------")
    for (const source of sources) {
      const sourceCols = source.columns ?? []
      const cols = sourceCols.length > 0 ? sourceCols.map((c) => c.name).join(", ") : "-"
      lines.push(`${source.source_name ?? "-"} | ${source.name ?? "-"} | ${source.schema_name ?? "-"} | ${cols}`)
    }
  }

  return lines.join("\n")
}
