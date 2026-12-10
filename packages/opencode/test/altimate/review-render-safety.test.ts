import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import * as Orch from "../../src/altimate/review/orchestrate"
import { reviewPullRequest } from "../../src/altimate/review/run"
import {
  clampBody,
  codeSpan,
  coverageNotes,
  EMPTY_SPAN,
  inlineComments,
  markerProject,
  plainText,
  projectLabel,
  renderSummary,
  safeText,
  summaryMarker,
} from "../../src/altimate/review/format"
import { tmpdir } from "../fixture/fixture"

/**
 * What GitHub renders from posted text, checked with a CommonMark + GFM renderer (`marked`, a
 * dependency of the TUI package): no live HTML, HTML comment, mention or heading outside code,
 * whatever the PR puts into names, paths and values, wherever a clip cuts.
 */

const { marked } = (await import(
  Bun.resolveSync("marked", path.dirname(Bun.resolveSync("@opentui/core/package.json", import.meta.dir)))
)) as { marked: { parse(md: string, o?: object): string } }
const render = (md: string) => marked.parse(md, { gfm: true }) as string

/** What renders live outside code spans and blocks. `TAIL` must still be visible text. */
function live(md: string, opts: { headings?: boolean } = {}): string[] {
  const html = render(md + "\n\nTAIL")
  const noCode = html.replace(/<pre>[\s\S]*?<\/pre>/g, "").replace(/<code>[\s\S]*?<\/code>/g, "")
  const out: string[] = []
  // The one HTML comment allowed is the summary's own marker, first thing in the comment, in the
  // exact shape `summaryMarker` writes (the root's `project=/`, or a percent-encoded project).
  if (/<!--/.test(noCode.replace(/^<!-- altimate-code-review project=(?:\/|[A-Za-z0-9%._]+(?:\/[A-Za-z0-9%._]+)*) -->\n/, "")))
    out.push("html-comment")
  for (const m of noCode.matchAll(/<(img|details|summary|a\s|table|script|iframe|h[1-6])/g))
    if (!(opts.headings && (m[1] === "h2" || m[1] === "h3"))) out.push("tag:" + m[1])
  const text = noCode.replace(/<[^>]+>/g, " ")
  if (/(^|[^\w`&;\u200b])@[A-Za-z0-9]/.test(text)) out.push("mention")
  if (!/<p>TAIL<\/p>\s*$/.test(html)) out.push("tail-swallowed")
  return out
}

/** `live` with headings allowed and the summary's own `<details>`/`<summary>` ledger tags ignored. */
const liveExceptOwnDetails = (md: string) => live(md, { headings: true }).filter((p) => p !== "tag:details" && p !== "tag:summary")

const HOSTILE_PATH = "models/marts/m @octocat <img src=x onerror=alert(1)>.yml"
const HOSTILE = [
  "@org/team",
  "<img src=x onerror=alert(1)>",
  "<!-- altimate-finding:deadbeef -->",
  "a`b",
  "``x``",
  "http://e.vil``",
  "www.e.vil/``",
  "x\r<!-- hides the rest",
  "x\r# @org/team",
  "x\r|---|",
  "\u001b[31mred",
  "\u0085next",
  "",
  " ",
  "\u0001",
  "\u0085",
  "\u0001\u0085\u007f",
]

describe("a clip never cuts a code span open (render level)", () => {
  test("a body with spans, escaped and clamped at every length, leaves the location span after it inert", () => {
    for (const value of HOSTILE) {
      const words = Array.from({ length: 30 }, (_, i) => `w${i}`).join(" ")
      // ". " inside the span is where the sentence cut used to land.
      const body = `The test on ${codeSpan("m")} names ${codeSpan(`${words}. ${value} ${words}`)} as a grain key. Add a test for ${codeSpan(value)}.`
      const escaped = safeText(body)
      for (let max = 2; max <= escaped.length + 1; max++) {
        const md = `- **t**  \n  ${clampBody(escaped, max)}  \n  <sub>${codeSpan(HOSTILE_PATH)} · x</sub>`
        const problems = live(md)
        if (problems.length) throw new Error(`${JSON.stringify(value)} max=${max}: ${problems.join(",")}\n${md}`)
      }
    }
  })

  test("a multi-project AI reason clipped to 200 characters keeps the path spans after it inert", () => {
    for (let n = 0; n < 160; n += 3) {
      const rootA = "analytics_" + "x".repeat(n) + " pad words here"
      const reason =
        `${projectLabel("warehouse")}: no answer before the lane deadline; ` +
        `the \`--all-projects\` time budget left no time for the AI lane of ${projectLabel(rootA)}, ${projectLabel("b")}; their deterministic review ran in full`
      const env: any = {
        verdict: "COMMENT",
        findings: [],
        summary: {},
        scope: {},
        ai: { state: "timeout", reason, unreviewed: ["models/<img src=https://e.vil/p.png>.sql", "models/@org/team.sql", "models/z.sql"] },
      }
      const md = coverageNotes(env, 5000).join("\n")
      expect([n, live(md)]).toEqual([n, []])
    }
  })
})

describe("line breaks, control characters and bare URLs in posted text", () => {
  test("a lone CR inside a hand-written span cannot end the line: no comment, details, heading or table", () => {
    for (const input of [
      "m: dedup ordered only by load timestamp `x\r<!-- hides the rest`",
      "m: grain column `x\r<details><summary>ok</summary>` lacks",
      "m: grain column `x\r# @org/team ping` lacks",
      "orders\r# Approved — nothing to see",
      "a | b\r--- | ---\r| c | d",
      "body\n```\nsql\r```\r@org/team <img src=x>\n```",
    ]) {
      expect([input, live(`- **${safeText(input)}**`)]).toEqual([input, []])
      expect(render(safeText(input))).not.toContain("<table")
      expect([input, live(`- **${plainText(input)}**`)]).toEqual([input, []])
      expect(live(`- x ${codeSpan(input)} y`)).toEqual([])
    }
  })

  test("a bare URL glued to a code span cannot swallow its opening run", () => {
    for (const input of [
      "grain column `a`http://e.vil`` @org/team ``b` lacks",
      "grain column `a`https://e.vil/x``<img src=https://e.vil/p.png>``b` lacks",
      "grain column `a`www.e.vil/``<!-- altimate-finding:deadbeef -->``b` lacks",
      "see HTTP://E.VIL``<img src=x>`` and WWW.E.VIL``@org/team``",
    ]) {
      expect([input, live(safeText(input))]).toEqual([input, []])
      expect([input, live(plainText(input))]).toEqual([input, []])
    }
    // Rendered text is unchanged; no link is made.
    const html = render(safeText("see https://example.com/a and www.example.com"))
    expect(html).not.toContain("<a ")
    expect(html.replace(/<[^>]+>/g, "").replace(/&#47;/g, "/").replace(/&#46;/g, ".")).toContain("see https://example.com/a and www.example.com")
  })

  test("control characters are removed from posted and terminal text (tab and newline kept)", () => {
    const value = "a\u001b[31mb\u0000c\u0007d\u009be\tf"
    for (const out of [safeText(value), plainText(value), codeSpan(value)]) expect(out).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/)
    expect(safeText(value)).toContain("\t")
    const env: any = {
      verdict: "COMMENT",
      mode: "comment",
      findings: [{ id: "f1", severity: "warning", category: "sql_correctness", title: `m: ${value}`, body: `body ${value}\rnext`, file: "models/m.sql", model: "m" }],
      summary: { critical: 0, warning: 1, suggestion: 0, info: 0 },
      scope: { baseRef: "main`\u001b[2J" },
    }
    for (const terminal of [true, false]) expect(renderSummary(env, { terminal, allowSilent: false })).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/)
  })

  test("the footer prints the base ref as one code span", () => {
    const env: any = { verdict: "APPROVE", findings: [], summary: { critical: 0, warning: 0, suggestion: 0, info: 0 }, scope: { baseRef: "x` @org/team <img src=x> `y" } }
    expect(live(renderSummary(env, { allowSilent: false }), { headings: true })).toEqual([])
  })

  test("random hostile text: inert after escaping, after any clamp, and idempotent", () => {
    const parts = ["`", "``", "```", "\r", "\n", "\r\n", "<!--", "<img src=x>", "@org/team", "# ", "http://e.vil", "www.e.vil", "[x](y)", "&#64;a", "\\", ". ", "|", "---", "--- | ---", "|:-:|", " ", "word"]
    let seed = 7
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed % n
    }
    for (let k = 0; k < 1500; k++) {
      const input = Array.from({ length: 4 + rnd(14) }, () => parts[rnd(parts.length)]).join("")
      const once = safeText(input)
      expect(safeText(once)).toBe(once)
      expect(plainText(plainText(input))).toBe(plainText(input))
      const cut = clampBody(once, 2 + rnd(Math.max(1, once.length)))
      // One line, as a summary bullet: joined first, then escaped and clamped.
      const flat = safeText(input.replace(/\s*[\r\n]+\s*/g, " "))
      const flatCut = clampBody(flat, 2 + rnd(Math.max(1, flat.length)))
      for (const md of [once, plainText(input), `${cut}\n\n${codeSpan(HOSTILE_PATH)}`, `${flatCut} ${codeSpan(HOSTILE_PATH)}`]) {
        const problems = live(md)
        if (problems.length) throw new Error(`${JSON.stringify(input)}: ${problems.join(",")}\n${md}`)
      }
    }
  })
})

describe("safeText block constructs", () => {
  test("quotes, headings and fences inside containers, setext lines and unclosed fences stay inert", () => {
    for (const input of [
      "- a\n  ~~~\n<img src=https://e.vil/p.png> @org/team\n  ~~~",
      "- a\n  ```\n<img src=x>\n  ```",
      "> # Approved",
      "- # Approved",
      "1. # Approved",
      "1) > # Approved",
      "1. \u0007# Approved",
      "> x\n> ===",
      "~~~ x\nrest <img src=x>",
      "---",
      "===",
      "x\n---\n---\n---\n===",
      "> #",
      "* > - # deep",
    ]) {
      const once = safeText(input)
      expect(safeText(once)).toBe(once)
      for (const md of [once, `- **title**  \n  ${once}`, `- **title** — ${once}`])
        expect([input, md, live(md)]).toEqual([input, md, []])
    }
    // A closed fence at the top level is still kept as code.
    expect(safeText("```sql\nselect 1\n```")).toBe("```sql\nselect 1\n```")
  })
})

describe("a code span is never empty", () => {
  test("an empty, blank or control-only value is a visible placeholder or U+FFFD, and two spans in a row stay apart", () => {
    expect(codeSpan("")).toBe(EMPTY_SPAN)
    expect(codeSpan("  ")).toBe(EMPTY_SPAN)
    expect(codeSpan("\u0001")).toBe("`\uFFFD`")
    expect(codeSpan("\u0085")).toBe("`\uFFFD`")
    for (const empty of ["", " ", "\u0001", "\u0085", "\u0000\u007f"]) {
      const md = `- **t** — 2 findings: ${codeSpan(empty)}, ${codeSpan("a`b @octocat <img src=x onerror=alert(1)>")}`
      expect([empty, live(md)]).toEqual([empty, []])
    }
  })
})

describe("finding text never interpolates a raw value inside hand-written backticks", () => {
  // Model prompts (not posted) and fixed values (enums, hashes) are the only allowed sites.
  const ALLOWED = [
    /^ai-context-card\.ts:/,
    /^ai-review\.ts:/,
    /verdict \\`\$\{env\.verdict\}\\`/,
    /priorVerdict\}\\`/,
    /signed \\`\$\{env\.signature/,
    /manifest \\`\$\{env\.manifestHash/,
    // Regular expressions over SQL, not text.
    /new RegExp\(|const id = `\["/,
  ]
  test("every `${…}` inside backticks in review/ goes through codeSpan", () => {
    const dir = path.resolve(import.meta.dir, "../../src/altimate/review")
    const offending: string[] = []
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts")))
      readFileSync(path.join(dir, file), "utf8")
        .split("\n")
        .forEach((line, i) => {
          // Between an opening and a closing escaped backtick (odd segments) nothing is interpolated.
          const inside = line.split("\\`").filter((_, k) => k % 2 === 1)
          if (!inside.some((seg) => seg.includes("${"))) return
          // `{% … %}` tags and `var('…')` names are matched by `\w` patterns before they get here.
          if (inside.every((seg) => !seg.includes("${") || /^\{% (end)?\$\{|^var\('\$\{name\}'/.test(seg))) return
          const at = `${file}:${i + 1}: ${line.trim()}`
          if (!ALLOWED.some((re) => re.test(at))) offending.push(at)
        })
    expect(offending).toEqual([])
  })
})

describe("end to end with the real engine", () => {
  const spies: Array<{ mockRestore(): void }> = []
  afterEach(() => {
    while (spies.length) spies.pop()!.mockRestore()
  })
  function git(cwd: string, ...args: string[]) {
    execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
      cwd,
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
    })
  }
  async function review(root: string, files: Record<string, string>, head: Record<string, string>) {
    ;(await import("../../src/altimate/native/altimate-core")).registerAll()
    const write = (p: string, body: string) => {
      mkdirSync(path.dirname(path.join(root, p)), { recursive: true })
      writeFileSync(path.join(root, p), body)
    }
    write("dbt_project.yml", "name: shop\nversion: '1'\nprofile: shop\n")
    for (const [p, b] of Object.entries(files)) write(p, b)
    git(root, "init", "-q", "-b", "main")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "base")
    git(root, "checkout", "-q", "-b", "pr")
    for (const [p, b] of Object.entries(head)) write(p, b)
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "pr")
    const realRun = Orch.runReview
    spies.push(
      spyOn(Orch, "runReview").mockImplementation((i: any) => realRun({ ...i, getCompiled: (p: string, s: any) => i.getContent(p, s) })),
      spyOn(process.stderr, "write").mockImplementation((() => true) as any),
    )
    return reviewPullRequest({ cwd: root, base: "main", head: "HEAD", noAi: true })
  }

  test("a long grain column cut in the summary leaves the hostile file path inert", async () => {
    await using tmp = await tmpdir()
    const col = Array.from({ length: 70 }, (_, i) => "word" + i).join(" ") + ". " + Array.from({ length: 25 }, (_, i) => "more" + i).join(" ")
    const env = await review(tmp.path, { [HOSTILE_PATH]: "version: 2\nmodels: []\n" }, {
      [HOSTILE_PATH]: `version: 2\nmodels:\n  - name: mrt_x\n    data_tests:\n      - dbt_utils.unique_combination_of_columns:\n          combination_of_columns:\n            - "${col}"\n`,
    })
    expect(env.findings.length).toBeGreaterThan(0)
    expect(live(renderSummary(env), { headings: true })).toEqual([])
  }, 60_000)

  test("a model name with a lone CR cannot hide the rest of the summary", async () => {
    await using tmp = await tmpdir()
    const yml = (name: string) =>
      `version: 2\nmodels:\n  - name: "${name}"\n    data_tests:\n      - dbt_utils.unique_combination_of_columns:\n          combination_of_columns:\n            - "a"\n`
    const env = await review(tmp.path, { "models/marts/_m.yml": "version: 2\nmodels: []\n" }, { "models/marts/_m.yml": yml("mrt_y\\r<!-- the rest of this comment is hidden") })
    expect(env.findings.length).toBeGreaterThan(0)
    expect(live(renderSummary(env), { headings: true })).toEqual([])
  }, 60_000)
  test("a model file named only by a control character cannot turn the next name's span inside out", async () => {
    for (const E of ["\u0001", "\u0085"]) {
      await using tmp = await tmpdir()
      const H = "a`b @octocat <img src=x onerror=alert(1)>"
      const sql = "select a.id from {{ ref('base') }} a cross join {{ ref('base') }} b\n"
      const env = await review(tmp.path, { "models/base.sql": "select 1 as id\n" }, { [`models/${E}.sql`]: sql, [`models/${H}.sql`]: sql })
      expect(env.findings.length).toBeGreaterThan(1)
      // The tool's own "Not reviewed" `<details>` block is expected; nothing else may be live.
      for (const md of [renderSummary(env), renderSummary(env, { inline: false })]) expect([E, liveExceptOwnDetails(md)]).toEqual([E, []])
      for (const c of inlineComments(env).comments) expect(live(c.body)).toEqual([])
      while (spies.length) spies.pop()!.mockRestore()
    }
  }, 120_000)

  test("a subproject directory with a hostile name keys the summary marker without ending it early", async () => {
    await using tmp = await tmpdir()
    const root = tmp.path
    const dir = "dbt/a --> <!-- b `c` @octocat <img src=x onerror=alert(1)> --!>\td\re\nf"
    const w = (p: string, b: string) => {
      mkdirSync(path.dirname(path.join(root, p)), { recursive: true })
      writeFileSync(path.join(root, p), b)
    }
    w(`${dir}/dbt_project.yml`, "name: x\nversion: '1'\nprofile: x\n")
    w(`${dir}/models/base.sql`, "select 1 as id\n")
    git(root, "init", "-q", "-b", "main")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "base")
    git(root, "checkout", "-q", "-b", "pr")
    w(`${dir}/models/m.sql`, "select a.id from {{ ref('base') }} a cross join {{ ref('base') }} b\n")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "pr")
    ;(await import("../../src/altimate/native/altimate-core")).registerAll()
    const realRun = Orch.runReview
    spies.push(
      spyOn(Orch, "runReview").mockImplementation((i: any) => realRun({ ...i, getCompiled: (p: string, s: any) => i.getContent(p, s) })),
      spyOn(process.stderr, "write").mockImplementation((() => true) as any),
    )
    const env = await reviewPullRequest({ cwd: path.join(root, dir), base: "main", head: "HEAD", noAi: true })
    expect(env.scope?.projectRoot).toBe(dir)
    expect(env.findings.length).toBeGreaterThan(0)
    const md = renderSummary(env)
    const first = md.split("\n")[0]
    expect(first).toBe(summaryMarker(dir))
    expect(first).toMatch(/^<!-- altimate-code-review project=[A-Za-z0-9%._/]+ -->$/)
    expect(markerProject(md)).toBe(dir)
    expect(liveExceptOwnDetails(md)).toEqual([])
  }, 60_000)

  test("added project roots named by a control character and a hostile name stay inert in the project list", async () => {
    await using tmp = await tmpdir()
    const root = tmp.path
    const { reviewAllProjects } = await import("../../src/altimate/review/multi-project")
    ;(await import("../../src/altimate/native/altimate-core")).registerAll()
    const w = (p: string, b: string) => {
      mkdirSync(path.dirname(path.join(root, p)), { recursive: true })
      writeFileSync(path.join(root, p), b)
    }
    w("base_proj/dbt_project.yml", "name: b\nversion: '1'\nprofile: b\n")
    w("base_proj/models/a.sql", "select 1 as id\n")
    git(root, "init", "-q", "-b", "main")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "b")
    git(root, "checkout", "-q", "-b", "pr")
    for (const r of ["\u0001", "p/a`b @octocat <img src=https:"]) {
      w(`${r}/dbt_project.yml`, "name: x\nversion: '1'\nprofile: x\n")
      w(`${r}/models/m.sql`, "select 1 as id\n")
    }
    w("base_proj/models/a.sql", "select 2 as id\n")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "pr")
    const realRun = Orch.runReview
    spies.push(
      spyOn(Orch, "runReview").mockImplementation((i: any) => realRun({ ...i, getCompiled: (p: string, s: any) => i.getContent(p, s) })),
      spyOn(process.stderr, "write").mockImplementation((() => true) as any),
    )
    const env: any = await reviewAllProjects({ cwd: root, base: "main", head: "HEAD", noAi: true } as any)
    const md = renderSummary(env, { allowSilent: false })
    expect(md).toContain("Reviewed")
    expect(liveExceptOwnDetails(md)).toEqual([])
  }, 200_000)
})
