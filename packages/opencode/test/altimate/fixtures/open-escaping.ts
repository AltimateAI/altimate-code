/**
 * Checks that the `open` package a workspace package resolves hands its target
 * to PowerShell as a single-quoted literal on Windows, where `$(…)`, `$name`
 * and backticks are not evaluated and only a quote can end the string.
 *
 * Used by test/altimate/open-escaping.test.ts, and run directly by the Windows
 * CI job (`bun packages/opencode/test/altimate/fixtures/open-escaping.ts`),
 * where the platform and the PowerShell parser are the real ones. PowerShell
 * only parses the commands here; nothing is executed.
 */

import path from "node:path"

const PROBE = path.join(import.meta.dir, "open-win32-probe.ts")
const PACKAGES_DIR = path.resolve(import.meta.dir, "../../../..")

/** Packages that depend on `open` directly. */
export const PACKAGES = ["opencode", "tui"]

/** Each target and the PowerShell literal it must become (quotes doubled, nothing else changed). */
export const CASES = [
  {
    name: "plain URL",
    url: "https://example.com/callback?state=abc",
    literal: "'https://example.com/callback?state=abc'",
  },
  { name: "subexpression", url: "https://example.com/a$(b)c", literal: "'https://example.com/a$(b)c'" },
  { name: "variable", url: "https://example.com/a$b", literal: "'https://example.com/a$b'" },
  { name: "backtick", url: "https://example.com/a`b", literal: "'https://example.com/a`b'" },
  { name: "double quote", url: 'https://example.com/a"b', literal: "'https://example.com/a\"b'" },
  { name: "single quote", url: "https://example.com/a'b", literal: "'https://example.com/a''b'" },
  {
    name: "typographic quotes",
    url: "https://example.com/a‘b’c‚d‛e",
    literal: "'https://example.com/a‘‘b’’c‚‚d‛‛e'",
  },
]

/** A PowerShell to parse with: on Windows the one `open` launches (Windows PowerShell), elsewhere `pwsh` if installed. */
export const POWERSHELL = process.platform === "win32" ? Bun.which("powershell") : Bun.which("pwsh")

interface Launch {
  command: string
  script: string
}

function launches(pkg: string): Launch[] {
  const entry = Bun.resolveSync("open", path.join(PACKAGES_DIR, pkg))
  const targets = Buffer.from(JSON.stringify(CASES.map((c) => c.url))).toString("base64")
  const run = Bun.spawnSync([process.execPath, PROBE, entry], {
    env: { ...process.env, OPEN_PROBE_TARGETS: targets },
    stdout: "pipe",
    stderr: "pipe",
  })
  if (run.exitCode !== 0) throw new Error(`open probe failed for packages/${pkg}: ${run.stderr.toString()}`)
  return (JSON.parse(run.stdout.toString()) as Array<{ command: string; args: string[] }>).map(({ command, args }) => ({
    command,
    script: Buffer.from(args[args.indexOf("-EncodedCommand") + 1] ?? "", "base64").toString("utf16le"),
  }))
}

/** Problems with the commands `open` would run for each case; empty when all are literals. */
export function commandProblems(pkg: string): string[] {
  const launched = launches(pkg)
  if (launched.length !== CASES.length) return [`expected ${CASES.length} launches, got ${launched.length}`]
  return CASES.flatMap((c, i) => {
    const { command, script } = launched[i]
    const problems: string[] = []
    if (!command.toLowerCase().endsWith("\\windowspowershell\\v1.0\\powershell.exe"))
      problems.push(`${c.name}: launches ${command}`)
    if (!script.endsWith(`Start ${c.literal}`)) problems.push(`${c.name}: runs ${JSON.stringify(script)}`)
    return problems
  })
}

// For each command: what PowerShell's parser makes of the last statement's last argument, and
// whether anything in the command would expand. Input and values travel as base64 UTF-8 so the
// console code page can't alter them.
const PARSE = `
$scripts = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:OPEN_ESCAPING_SCRIPTS)) | ConvertFrom-Json
$out = foreach ($s in $scripts) {
  $tokens = $null; $errors = $null
  $ast = [System.Management.Automation.Language.Parser]::ParseInput($s, [ref]$tokens, [ref]$errors)
  $start = $ast.EndBlock.Statements[-1].PipelineElements[0]
  $target = $start.CommandElements[-1]
  $expanding = $ast.FindAll({ param($n)
    $n -is [System.Management.Automation.Language.ExpandableStringExpressionAst] -or
    $n -is [System.Management.Automation.Language.SubExpressionAst] }, $true).Count
  [pscustomobject]@{
    errors = $errors.Count
    command = $start.GetCommandName()
    elements = $start.CommandElements.Count
    kind = $target.GetType().Name
    quote = [string]$target.StringConstantType
    value = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$target.Value))
    expanding = $expanding
  }
}
ConvertTo-Json -InputObject @($out) -Compress
`

interface Parsed {
  errors: number
  command: string | null
  elements: number
  kind: string
  quote: string
  value: string
  expanding: number
}

/** Problems PowerShell's own parser finds: each target must parse as one single-quoted string equal to the URL. */
export function parseProblems(pkg: string, shell: string): string[] {
  const scripts = launches(pkg).map((l) => l.script)
  const run = Bun.spawnSync(
    [shell, "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(PARSE, "utf16le").toString("base64")],
    {
      env: { ...process.env, OPEN_ESCAPING_SCRIPTS: Buffer.from(JSON.stringify(scripts)).toString("base64") },
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  if (run.exitCode !== 0) throw new Error(`PowerShell parse failed: ${run.stderr.toString()}`)
  const parsed = JSON.parse(run.stdout.toString()) as Parsed[]
  return CASES.flatMap((c, i) => {
    const p = { ...parsed[i], value: Buffer.from(parsed[i]?.value ?? "", "base64").toString() }
    const literal =
      p.errors === 0 &&
      p.command === "Start" &&
      p.elements === 2 &&
      p.kind === "StringConstantExpressionAst" &&
      p.quote === "SingleQuoted" &&
      p.value === c.url &&
      p.expanding === 0
    return literal ? [] : [`${c.name}: PowerShell parsed ${JSON.stringify(p)}`]
  })
}

if (import.meta.main) {
  if (!POWERSHELL) throw new Error("no PowerShell found to parse with")
  const problems = PACKAGES.flatMap((pkg) =>
    [...commandProblems(pkg), ...parseProblems(pkg, POWERSHELL)].map((p) => `packages/${pkg}: ${p}`),
  )
  for (const p of problems) console.error(p)
  console.log(
    problems.length ? `${problems.length} problem(s)` : `ok: ${PACKAGES.length * CASES.length} targets stay literal`,
  )
  process.exit(problems.length ? 1 : 0)
}
