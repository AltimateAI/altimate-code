import { describe, expect, test } from "bun:test"
import { CASES, PACKAGES, POWERSHELL, commandProblems, parseProblems } from "./fixtures/open-escaping"

// URLs we open can come from a server, config or the user. On Windows (and in WSL), `open`
// hands them to PowerShell; before open 11.0.2 the target sat in a double-quoted string,
// where PowerShell evaluates `$(…)`, `$name` and backticks. These pin the single-quoted form
// for the copy of `open` each package resolves.
describe("open on Windows keeps the URL a literal PowerShell string", () => {
  test.each(PACKAGES)(`packages/%s: each of ${CASES.length} targets is single-quoted`, (pkg) => {
    expect(commandProblems(pkg)).toEqual([])
  })

  // Runs where `pwsh` is installed (GitHub's Ubuntu runners have it); the Windows CI job
  // runs the same check against Windows PowerShell.
  test.skipIf(!POWERSHELL).each(PACKAGES)("packages/%s: PowerShell parses each target as that URL", (pkg) => {
    expect(parseProblems(pkg, POWERSHELL!)).toEqual([])
  })
})
