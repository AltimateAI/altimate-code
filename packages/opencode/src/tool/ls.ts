import z from "zod"
import { Tool } from "./tool"
import * as path from "path"
import DESCRIPTION from "./ls.txt"
import { Instance } from "../project/instance"
import { Ripgrep } from "../file/ripgrep"
import { assertExternalDirectoryLegacy } from "./external-directory"
// altimate_change start — apply read rules before exposing listing paths
import {
  namesEnvFiles,
  readableSearchResults,
  searchReadApproval,
  skippedEnvNote,
  skipsEnvFile,
} from "@/altimate/search-read-permissions"
// altimate_change end

export const IGNORE_PATTERNS = [
  "node_modules/",
  "__pycache__/",
  ".git/",
  "dist/",
  "build/",
  "target/",
  "vendor/",
  "bin/",
  "obj/",
  ".idea/",
  ".vscode/",
  ".zig-cache/",
  "zig-out",
  ".coverage",
  "coverage/",
  "vendor/",
  "tmp/",
  "temp/",
  ".cache/",
  "cache/",
  "logs/",
  ".venv/",
  "venv/",
  "env/",
]

const LIMIT = 100

export const ListTool = Tool.define("list", {
  description: DESCRIPTION,
  parameters: z.object({
    path: z.string().describe("The absolute path to the directory to list (must be absolute, not relative)").optional(),
    ignore: z.array(z.string()).describe("List of glob patterns to ignore").optional(),
  }),
  async execute(params, ctx) {
    const searchPath = path.resolve(Instance.directory, params.path || ".")
    await assertExternalDirectoryLegacy(ctx, searchPath, { kind: "directory" })

    await ctx.ask({
      permission: "list",
      patterns: [searchPath],
      always: ["*"],
      metadata: {
        path: searchPath,
      },
    })

    const ignoreGlobs = IGNORE_PATTERNS.map((p) => `!${p}*`).concat(params.ignore?.map((p) => `!${p}`) || [])
    const files = []
    // altimate_change start — denied paths do not consume the result cap
    const readPatterns = new Set<string>()
    let truncated = false
    let skipped = 0
    // altimate_change end
    for await (const file of Ripgrep.files({ cwd: searchPath, glob: ignoreGlobs, signal: ctx.abort })) {
      // altimate_change start — share grep/glob read filtering and scoped approvals
      const full = path.resolve(searchPath, file)
      const readable = readableSearchResults([full], Instance.worktree, ctx.permissions)
      if (!readable.allowed.has(full)) continue
      if (!namesEnvFiles(params.path) && skipsEnvFile(readable.patterns)) {
        skipped++
        continue
      }
      if (files.length >= LIMIT) {
        truncated = true
        break
      }
      for (const pattern of readable.patterns) readPatterns.add(pattern)
      // altimate_change end
      files.push(file)
    }
    // altimate_change start — ask only for paths requiring read approval
    if (readPatterns.size > 0) {
      const patterns = [...readPatterns]
      await ctx.ask(searchReadApproval(patterns, ctx.permissions))
    }
    // altimate_change end

    // Build directory structure
    const dirs = new Set<string>()
    const filesByDir = new Map<string, string[]>()

    for (const file of files) {
      const dir = path.dirname(file)
      const parts = dir === "." ? [] : dir.split("/")

      // Add all parent directories
      for (let i = 0; i <= parts.length; i++) {
        const dirPath = i === 0 ? "." : parts.slice(0, i).join("/")
        dirs.add(dirPath)
      }

      // Add file to its directory
      if (!filesByDir.has(dir)) filesByDir.set(dir, [])
      filesByDir.get(dir)!.push(path.basename(file))
    }

    function renderDir(dirPath: string, depth: number): string {
      const indent = "  ".repeat(depth)
      let output = ""

      if (depth > 0) {
        output += `${indent}${path.basename(dirPath)}/\n`
      }

      const childIndent = "  ".repeat(depth + 1)
      const children = Array.from(dirs)
        .filter((d) => path.dirname(d) === dirPath && d !== dirPath)
        .sort()

      // Render subdirectories first
      for (const child of children) {
        output += renderDir(child, depth + 1)
      }

      // Render files
      const files = filesByDir.get(dirPath) || []
      for (const file of files.sort()) {
        output += `${childIndent}${file}\n`
      }

      return output
    }

    // altimate_change start — say when `.env` files were left out
    const output = `${searchPath}/\n` + renderDir(".", 0) + (skipped ? `\n${skippedEnvNote(skipped)}\n` : "")
    // altimate_change end

    return {
      title: path.relative(Instance.worktree, searchPath),
      metadata: {
        count: files.length,
        // altimate_change start — only permitted lookahead indicates truncation
        truncated,
        // altimate_change end
      },
      output,
    }
  },
})
