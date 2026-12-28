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

// All that a look-only command needs. Other variables can make a shell run something first or
// instead, such as `BASH_ENV`, `ZDOTDIR`, `LD_PRELOAD` and exported shell functions.
const KEPT = new Set(
  [
    ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TZ", "TMPDIR"],
    ["SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "USERPROFILE", "USERNAME", "TEMP", "TMP"],
  ].flat(),
)

// Shells that run no startup file for a look-only command: `limitEnv` stops bash and zsh, the bash
// tool stops PowerShell, and `spawn` runs cmd with `/d`. Others, such as tcsh, may always run one.
const SHELLS = new Set(["bash", "zsh", "sh", "dash", "ksh", "cmd", "powershell", "pwsh"])

/** Limits `env` to what a look-only command needs. */
export function limitEnv(env: Record<string, string | undefined>) {
  for (const key of Object.keys(env)) {
    // Windows ignores the case of names.
    if (!KEPT.has(process.platform === "win32" ? key.toUpperCase() : key)) delete env[key]
  }
  // Otherwise zsh runs `~/.zshenv`, which can be a link into the project.
  env.ZDOTDIR = "/dev/null"
  // Other values can make cmd skip the system's own `where.exe`.
  if (process.platform === "win32") env.PATHEXT = ".COM;.EXE;.BAT;.CMD"
}

/**
 * Whether `command` does nothing but list project files or say where programs are.
 * `searchPath` must be the PATH it will run with, since that decides which program `ls` is. Run it
 * with `limitEnv`, so that nothing else in the environment changes what runs.
 */
export function isLookOnly(command: string, cwd: string, shell: string, searchPath: string): boolean {
  const [first, ...rest] = words(command) ?? []
  if (!SHELLS.has(shell) || !first || first.quoted || !Instance.containsPath(cwd)) return false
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
            // The `dir` of cmd takes `/b`, and may read `-r` as a path.
            (shell === "cmd" && name === "dir" ? CMD_LIST_FLAGS : LIST_FLAGS).test(arg) ||
            (!arg.startsWith("-") && insideProject(cwd, arg, shell)),
        )
      case "which":
      case "where":
        return args.length > 0 && args.every((arg) => PROGRAM.test(arg) || (name === "which" && arg === "-a"))
      default:
        return false
    }
  }
  if (!allowed()) return false
  // These shells never look for a `pwd` program.
  if (name === "pwd" && ["bash", "zsh", "sh", "dash", "ksh"].includes(shell)) return true
  return isSystemProgram(name, cwd, searchPath)
}

export * as LookOnly from "./look-only"
