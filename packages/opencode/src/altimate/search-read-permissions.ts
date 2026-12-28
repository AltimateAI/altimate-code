// altimate_change start — canonical and lexical read rules for search candidates
import path from "path"
import { braceExpand } from "minimatch"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Glob } from "@opencode-ai/core/util/glob"
import { Wildcard } from "@opencode-ai/core/util/wildcard"
import { Permission } from "@/permission"
import type { PermissionV1 } from "@opencode-ai/core/v1/permission"
import type { Tool } from "@/tool/tool"

/** Keep absolute read restrictions authoritative when the prompt evaluates the batch. */
export function searchReadApproval(
  patterns: string[],
  permissions: PermissionV1.Ruleset = [],
): Parameters<Tool.Context["ask"]>[0] {
  return {
    permission: "read",
    patterns,
    always: patterns,
    metadata: {},
    ...(patterns.some((pattern) => path.isAbsolute(pattern)) && {
      // Relative patterns still use the full ruleset. Absolute patterns reapply
      // their own rules after relative fallbacks, retaining absolute rule order.
      ruleset: [
        ...permissions,
        ...permissions.filter((rule) => path.isAbsolute(rule.pattern) && Wildcard.match("read", rule.permission)),
      ],
    }),
  }
}

// The files the default `*.env` and `*.env.*` read rules ask about; `.env.example` is allowed there.
const ENV_FILE = /\.env(?!\.example$)(\.[^]*)?$/i
const ENV_NAMES = [".env", "prod.env", ".env.local"]
// A file pattern that matches any of these is a broad search, not one for `.env` files.
const OTHER_NAMES = [".zzz", "zzz.zzz", "seven.csv"]

function globNamesEnv(glob: string | undefined) {
  // A negated pattern leaves files out, so it is not a search for them.
  if (!glob || glob.startsWith("!")) return false
  // Expansion multiplies with every group, so a pattern that could grow large is judged on its text.
  if (glob.length > 200 || glob.split("{").length > 4 || glob.includes("..")) return /env/i.test(glob)
  // Each alternative counts by itself: `*.{sql,env.production}` names `.env.production`.
  return braceExpand(glob).some((alternative) => {
    const name = alternative.slice(alternative.lastIndexOf("/") + 1).toLowerCase()
    // The end, a dot or a wildcard: `.env-cache` and `.envrc` are other names.
    if (/\.env($|[.*?[])/.test(name)) return true
    return ENV_NAMES.some((file) => Glob.match(name, file)) && !OTHER_NAMES.some((file) => Glob.match(name, file))
  })
}

/** Whether a search is for `.env` files, by its path or its file pattern, rather than merely passing over them. */
export function namesEnvFiles(target: string | undefined, glob?: string) {
  return (target !== undefined && /\.env(\.[^/\\]*)?[/\\]?$/i.test(target)) || globNamesEnv(glob)
}

/**
 * Whether a search that does not name `.env` files should leave this one out instead of asking to
 * read it. The question would interrupt a search for something else, and it asks for secrets.
 */
export function skipsEnvFile(patterns: string[]) {
  return patterns.length > 0 && patterns.every((pattern) => ENV_FILE.test(pattern))
}

export function skippedEnvNote(count: number) {
  return `(Left out ${count} .env file${count === 1 ? "" : "s"}: searches skip them unless they name one. Do that only if the task is about it.)`
}

/** Select readable candidates before the result cap or any output is applied. */
export function readableSearchResults(files: string[], worktree: string, permissions: PermissionV1.Ruleset = []) {
  const allowed = new Set<string>()
  const patterns = new Set<string>()
  // Tool execution supplies the agent's effective defaults when context rules are
  // absent/empty. If no agent rules can be resolved, fail closed without prompting.
  if (permissions.length === 0) return { allowed, patterns: [] }
  const absolutePermissions = permissions.filter(
    (rule) => path.isAbsolute(rule.pattern) && Wildcard.match("read", rule.permission),
  )
  for (const file of new Set(files)) {
    // Match read's worktree-relative evaluation. An explicit absolute rule can
    // tighten it, but an absolute allow can never override a relative deny/ask.
    const relative = path.relative(worktree, file)
    const absoluteRule = Permission.evaluate("read", file, absolutePermissions)
    const relativeRule = Permission.evaluate("read", relative, permissions)
    const absolute = path.isAbsolute(absoluteRule.pattern) ? absoluteRule.action : "allow"
    // Preserve alias-specific rules while applying absolute rules to symlink targets.
    let canonicalFile = file
    try {
      if (absolutePermissions.length > 0) canonicalFile = FSUtil.resolve(file)
    } catch {
      // Fail closed for this candidate without discarding other search results.
      continue
    }
    const canonicalRule = Permission.evaluate("read", canonicalFile, absolutePermissions)
    const canonical = path.isAbsolute(canonicalRule.pattern) ? canonicalRule.action : "allow"
    if (relativeRule.action === "deny" || absolute === "deny" || canonical === "deny") continue
    allowed.add(file)
    if (relativeRule.action === "ask") patterns.add(relative)
    if (absolute === "ask") patterns.add(file)
    if (canonical === "ask") patterns.add(canonicalFile)
  }
  return { allowed, patterns: [...patterns] }
}
// altimate_change end
