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

function words(command: string) {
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
  return found.map((match) => ({ text: match[1] ?? match[2], quoted: match[1] !== undefined }))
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

// Folders that hold the system's own `ls`, `which` and `where`, and that only an administrator can
// change.
function systemFolders() {
  if (process.platform !== "win32")
    return [
      "/bin",
      "/usr/bin",
      // Some Linux systems link these to `/usr/bin`, and they can come first on the PATH.
      "/sbin",
      "/usr/sbin",
      "/run/current-system/sw/bin",
    ]
  const git = path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Git")
  return [
    path.join(process.env.SystemRoot ?? "C:\\Windows", "System32"),
    path.join(git, "usr", "bin"),
    path.join(git, "bin"),
    path.join(git, "cmd"),
  ]
}

function has(dir: string, name: string) {
  if (process.platform !== "win32") return existsSync(path.join(dir, name))
  // Windows adds extensions such as `.exe`, `.bat` and `.ps1`.
  try {
    return readdirSync(dir).some((file) => file.toLowerCase().split(".")[0] === name)
  } catch (error) {
    return !["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")
  }
}

/**
 * Whether the first `name` that a shell finds is the system's. If there is none, the shell has it
 * built in or fails. The folder must be spelled exactly as listed, so where any other folder leads,
 * and who put it on the path, does not matter.
 */
function isSystemProgram(name: string, cwd: string, searchPath: string) {
  const windows = process.platform === "win32"
  const same = (a: string, b: string) => (windows ? a.toLowerCase() === b.toLowerCase() : a === b)
  // Windows also searches the current directory.
  const entries = windows ? [cwd] : []
  for (const entry of [...entries, ...searchPath.split(path.delimiter)]) {
    const system = systemFolders().find((dir) => same(dir, entry.replace(windows ? /[\\/]$/ : /\/$/, "")))
    if (system) {
      if (has(system, name)) return true
      continue
    }
    // Shells may read these in their own way, so what they lead to is unknown.
    if (/^~|"|(^|[\\/])\.\.([\\/]|$)/.test(entry)) return false
    if (has(path.resolve(cwd, entry), name)) return false
  }
  return true
}

// Shells run a startup file from these before any command: bash, zsh and fish, in this order.
const STARTUP = ["BASH_ENV", "ZDOTDIR", "XDG_CONFIG_HOME"]

/** Whether the shell may first run a startup file that the project can write. */
function startsFromProject(cwd: string, env: Environment) {
  return STARTUP.some((key) => {
    const value = env[key]
    if (!value) return false
    // The shell expands these, so where they lead is unknown.
    if (/[$`~]|(^|[\\/])\.\.([\\/]|$)/.test(value)) return true
    // Look at each parent too, because a project folder can link to another place.
    for (let current = path.resolve(cwd, value); ; current = path.dirname(current)) {
      if (Instance.containsPath(current)) return true
      if (current === path.dirname(current)) return false
    }
  })
}

type Environment = Record<string, string | undefined>

/**
 * Whether `command` does nothing but list project files or say where programs are.
 * `env` must be the environment it will run with, since that decides which program `ls` is and
 * what the shell runs first.
 */
export function isLookOnly(command: string, cwd: string, shell: string, env: Environment): boolean {
  const [first, ...rest] = words(command) ?? []
  if (!first || first.quoted || !Instance.containsPath(cwd)) return false
  // PowerShell reads a quoted `"-r"` as a path, and other shells as an option.
  if (rest.some((arg) => arg.quoted && arg.text.startsWith("-"))) return false
  const name = first.text
  const args = rest.map((arg) => arg.text)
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
  if (!allowed() || startsFromProject(cwd, env)) return false
  // These shells never look for a `pwd` program.
  if (name === "pwd" && ["bash", "zsh", "sh", "dash", "ksh"].includes(shell)) return true
  return isSystemProgram(name, cwd, env.PATH ?? "")
}

export * as LookOnly from "./look-only"
