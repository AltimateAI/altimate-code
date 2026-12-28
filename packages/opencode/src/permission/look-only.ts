// altimate_change - new file: which shell commands only look around the project, and so need no prompt
import { existsSync, readdirSync } from "fs"
import path from "path"
import { Instance } from "@/project/instance"

/**
 * Rule pattern that matches a command `isLookOnly` accepts. It sits in the default rules, so any
 * later `bash` rule in the user's config still wins. It never matches command text.
 */
export const PATTERN = "<look-only>"

// Everything not listed asks. A word is either quoted or bare, from characters that cmd, PowerShell
// and POSIX shells all read literally: no expansion, redirect, separator, escape or smart quote.
const WORDS = /"([\p{L}\p{M}\p{N} _.\\/:@+,()&'-]+)"|([\p{L}\p{M}\p{N}_./:+-]+)/gu
const LIST_FLAGS = /^-[1AFRSadhlprt]+$/
const CMD_LIST_FLAGS = /^\/[abdnqwx]$/i
const PROGRAM = /^[\p{L}\p{N}_][\p{L}\p{N}_.+-]*$/u

function words(command: string): string[] | undefined {
  // Only spaces: `trim()` also drops characters such as a no-break space, which shells keep as part
  // of the program's name.
  const text = command.replace(/^ +| +$/g, "")
  const found = [...text.matchAll(WORDS)]
  // The words, one or more spaces apart, must be the whole command.
  let end = 0
  for (const match of found) {
    const gap = text.slice(end, match.index)
    if (end === 0 ? gap !== "" : !/^ +$/.test(gap)) return
    end = match.index + match[0].length
  }
  if (end !== text.length) return
  return found.map((match) => match[1] ?? match[2])
}

function insideProject(cwd: string, arg: string, shell: string) {
  const windows = process.platform === "win32"
  const relative = windows ? arg.replace(/^[A-Za-z]:(?=[\\/])/, "") : arg
  // PowerShell reads `Env:` and `FileSystem::C:/` as places other than project files.
  if (relative.includes(":")) return false
  if (!windows && arg.includes("\\")) return false
  // Git Bash reads `/c/x` as a drive. Two separators can start a network path, which merely
  // resolving would contact.
  if (windows && (/^[\\/]/.test(arg) || /[\\/]{2}/.test(arg))) return false
  // A trailing `\` escapes the closing quote in POSIX shells.
  if (arg.endsWith("\\")) return false
  // cmd reads `models/s` as `models` with the option `/s`.
  if (shell === "cmd" && arg.includes("/")) return false
  // `link/..` is the folder above the link's target, but `path.resolve` drops both parts.
  if (arg.split(/[\\/]/).includes("..")) return false
  return Instance.containsPath(path.resolve(cwd, arg))
}

/** Whether `dir` is in the project, or is reached through a link in it that the project controls. */
function reachedThroughProject(dir: string): boolean {
  for (let current = dir; ; current = path.dirname(current)) {
    if (Instance.containsPath(current)) return true
    if (current === path.dirname(current)) return false
  }
}

/** Whether running `name` could start a program that the project itself ships. */
function shippedByProject(name: string, cwd: string, searchPath: string) {
  const dirs: string[] = []
  // Windows also searches the current directory.
  if (process.platform === "win32") dirs.push(cwd)
  for (const entry of searchPath.split(path.delimiter)) {
    const dir = path.resolve(cwd, entry)
    if (reachedThroughProject(dir)) dirs.push(dir)
  }
  return dirs.some((dir) => {
    try {
      // `existsSync` too, since the file system may treat more names as equal than `toLowerCase` does.
      if (existsSync(path.join(dir, name))) return true
      return readdirSync(dir).some((file) => file.toLowerCase().split(".")[0] === name)
    } catch (error) {
      // No such folder means no such program. If it cannot be read, assume there is one.
      return !["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")
    }
  })
}

/**
 * Whether `command` does nothing but list project files or say where programs are.
 * `searchPath` must be the PATH it will run with, since that decides which program `ls` is.
 */
export function isLookOnly(command: string, cwd: string, shell: string, searchPath: string): boolean {
  const [name, ...args] = words(command) ?? []
  if (!name || !Instance.containsPath(cwd)) return false
  const allowed = () => {
    switch (name) {
      case "pwd":
        return args.length === 0
      case "ls":
      case "dir":
        return args.every(
          (arg) =>
            LIST_FLAGS.test(arg) ||
            (shell === "cmd" && name === "dir" && CMD_LIST_FLAGS.test(arg)) ||
            (!arg.startsWith("-") && insideProject(cwd, arg, shell)),
        )
      case "which":
      case "where":
        return args.length > 0 && args.every((arg) => PROGRAM.test(arg) || (name === "which" && arg === "-a"))
      default:
        return false
    }
  }
  return allowed() && !shippedByProject(name, cwd, searchPath)
}

export * as LookOnly from "./look-only"
