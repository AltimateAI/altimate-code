import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { chmodSync, existsSync, readFileSync, writeFileSync, mkdirSync, utimesSync, symlinkSync, unlinkSync } from "node:fs"
import { execFileSync } from "node:child_process"
import path from "node:path"
import { createDispatcherRunner } from "../../src/altimate/review/runner"
import { Dispatcher } from "../../src/altimate/native"
import { buildEnvelope, errorReason, maskErrorText, signEnvelope } from "../../src/altimate/review/verdict"
import { renderSummary } from "../../src/altimate/review/format"
import { reviewPullRequest } from "../../src/altimate/review/run"
import { resolveHeadRef, resolveReviewBase } from "../../src/altimate/review/git"
import { compiledHeadDirs, disabledModelPaths, makeCompiledResolver } from "../../src/altimate/review/compiled"
import { tmpdir } from "../fixture/fixture"

/**
 * What a public engine error reason may say (it never quotes credentials),
 * which commit `--head` reviews: the one it named when the run started, fetched
 * when the checkout lacks it, and where the head's compiled SQL is read from.
 */

let spy: ReturnType<typeof spyOn> | undefined
afterEach(() => {
  spy?.mockRestore()
  spy = undefined
})

describe("engine error reasons carry no credentials", () => {
  test("a failed data.diff quoting a connection string reaches neither the envelope nor the comment", async () => {
    await using tmp = await tmpdir()
    const manifestPath = path.join(tmp.path, "manifest.json")
    writeFileSync(manifestPath, JSON.stringify({ metadata: { adapter_type: "duckdb" }, nodes: {}, sources: {} }))
    const msg =
      "SQL execution failed: dsn=postgresql://fake-user:fake-pass@db.example:5432/x password=fake-pass Authorization: Bearer fake-token"
    spy = spyOn(Dispatcher, "call").mockImplementation((async (method: string) =>
      method === "data.diff" ? { success: false, error: msg } : { success: true, data: {} }) as any)
    const runner = createDispatcherRunner({ manifestPath })
    await runner.dataDiff!("select 1 as id", "select 2 as id", ["id"])
    const env = signEnvelope(
      buildEnvelope({ findings: [], tier: "full", mode: "gate", engineErrors: runner.failures!() }),
    )
    const serialized = JSON.stringify(env)
    const summary = renderSummary(env)
    for (const secret of ["fake-pass", "fake-token", "fake-user"]) {
      expect(serialized).not.toContain(secret)
      expect(summary).not.toContain(secret)
    }
    // The reason is fixed: the method and an error class, never the driver's text.
    expect(env.engineErrors?.[0]).toEqual({
      method: "dataDiff",
      reason: "The engine call dataDiff failed (connection error). See the job log for details.",
      count: 1,
      category: "engine_error",
    })
  })

  test("an engine failure quoting a connection string is fixed text end to end, masked in the job log", async () => {
    await using tmp = await tmpdir()
    const manifestPath = path.join(tmp.path, "manifest.json")
    writeFileSync(manifestPath, JSON.stringify({ metadata: { adapter_type: "duckdb" }, nodes: {}, sources: {} }))
    const secrets = ["a1", "b2", "c3"].map((s) => ["PLACE", "HOLDER", s].join(""))
    const msg = `connect failed: DSN=example;PWD=${secrets[0]};TOKEN=${secrets[1]};Server=example via https://example.test?password=${secrets[0]}&token=${secrets[2]}`
    spy = spyOn(Dispatcher, "call").mockImplementation((async () => ({ success: false, error: msg })) as any)
    const runner = createDispatcherRunner({ manifestPath })
    const logged: string[] = []
    const stderr = spyOn(process.stderr, "write").mockImplementation(((chunk: any) => {
      logged.push(String(chunk))
      return true
    }) as any)
    try {
      await runner.check("select 1 as id", "duckdb")
    } finally {
      stderr.mockRestore()
    }
    const env = signEnvelope(buildEnvelope({ findings: [], tier: "full", mode: "gate", engineErrors: runner.failures!() }))
    const serialized = JSON.stringify(env)
    const summary = renderSummary(env)
    for (const secret of secrets) {
      expect(serialized).not.toContain(secret)
      expect(summary).not.toContain(secret)
    }
    expect(env.engineErrors?.[0]?.reason).toBe("The engine call check failed. See the job log for details.")
    expect(env.idealVerdict).toBe("COMMENT")
    // The job log has the message, masked.
    const line = logged.find((l) => l.startsWith("altimate review: engine_error check=check:"))!
    expect(line).toContain("DSN=example;PWD=[REDACTED]")
    for (const secret of secrets) expect(line).not.toContain(secret)
  })

  test("errorReason masks URL userinfo of any scheme before truncating", () => {
    const r = errorReason(new Error("connect snowflake://fake-user:fake-pass@acct/db failed"))
    expect(r).not.toContain("fake-pass")
    expect(r).toContain("snowflake://[REDACTED]@acct/db")
    // A cut that lands inside the secret must not leave a recognisable prefix of it.
    const long = "word ".repeat(30) + "password=not-a-real-secret-" + "y".repeat(100)
    const cut = errorReason(long, 175)
    expect(cut.length).toBeLessThanOrEqual(175)
    expect(cut).not.toContain("not-a-real")
    expect(cut).toContain("password=[REDACTED]")
  })

  test("errorReason masks a URL password that holds `@` or `/`, and an ODBC value with an escaped `}`", () => {
    // Placeholder values: a driver prints the password as given, not percent-encoded.
    for (const password of ["fake@pass", "fake/pass", "fa@ke/pa@ss"]) {
      const r = errorReason(new Error(`connect postgresql://fake-user:${password}@host/db failed`))
      expect({ password, r }).toEqual({ password, r: "connect postgresql://[REDACTED]@host/db failed" })
    }
    // In an ODBC braced value `}}` is a literal `}`: the value ends at the single one.
    expect(errorReason("odbc: PWD={fake}}tail};Server=db")).toBe("odbc: PWD=[REDACTED];Server=db")
    expect(errorReason("odbc: PWD={fake};Server=db")).toBe("odbc: PWD=[REDACTED];Server=db")
  })
  test("errorReason trims a value's trailing punctuation in linear time, with the same result", () => {
    // A long run of punctuation that is not at the end made an end-anchored regex retry from each of its characters.
    const started = performance.now()
    expect(errorReason(new Error("Bearer " + "!".repeat(64_000) + "x"), 200)).toBe("Bearer [REDACTED]")
    expect(errorReason(new Error("password=" + "!".repeat(64_000) + "x"), 200)).toBe("password=[REDACTED]")
    expect(performance.now() - started).toBeLessThan(2_000)
    // Built at run time so secret scanners don't read a synthetic token as a real one.
    const value = ["abcDEF123", "ghiJKL456", "mnoPQR789"].join("")
    for (const c of ["Bearer token.", "Bearer realm=", 'WWW-Authenticate: Bearer realm="api"', "PWD=/home/runner."])
      expect(errorReason(c)).toBe(c)
    expect(errorReason(`Bearer token is ${value}.)`)).toBe("Bearer token is [REDACTED].)")
    expect(errorReason(`password=${value}.`)).toBe("password=[REDACTED]")
  })

  test("maskErrorText masks as errorReason does but keeps the lines, the spacing and the length", () => {
    const text = "load failed\n  password=fake-secret-value  \n\tconnect postgresql://fake-user:fake-pass@db/x"
    expect(maskErrorText(text)).toBe("load failed\n  password=[REDACTED]  \n\tconnect postgresql://[REDACTED]@db/x")
    expect(errorReason(text)).toBe("load failed password=[REDACTED] connect postgresql://[REDACTED]@db/x")
    const long = "word ".repeat(100) + "password=fake-secret-value"
    expect(maskErrorText(long)).toBe("word ".repeat(100) + "password=[REDACTED]")
  })

  test("only the shell's own PWD/OLDPWD keep a directory value", () => {
    for (const c of [
      "Driver={x};Server=h;UID=svc;PWD=/Placeholder9;Database=d",
      "MYSQL_PWD=~placeholderpw",
      "private_key_file_pwd=/placeholder",
    ])
      expect(errorReason(c)).not.toContain("laceholder")
    expect(errorReason("Driver={x};Server=h;UID=svc;PWD=/Placeholder9;Database=d")).toBe(
      "Driver={x};Server=h;UID=svc;PWD=[REDACTED]",
    )
    for (const c of ["PWD=/home/runner/work", "cwd: PWD=/home/runner OLDPWD=/tmp"]) expect(errorReason(c)).toBe(c)
  })
})

describe("--head is pinned to the commit it names", () => {
  async function repo() {
    const tmp = await tmpdir({ git: true })
    const dir = tmp.path
    const g = (...a: string[]) => execFileSync("git", a, { cwd: dir }).toString().trim()
    const base = g("rev-parse", "--abbrev-ref", "HEAD")
    writeFileSync(path.join(dir, "dbt_project.yml"), "name: demo\nversion: '1'\nprofile: demo\n")
    mkdirSync(path.join(dir, "models"))
    writeFileSync(path.join(dir, "models/m.sql"), "select 1 as id\n")
    g("add", "-A")
    g("commit", "-qm", "base")
    g("checkout", "-q", "-b", "pr")
    writeFileSync(path.join(dir, "models/m.sql"), "select 2 as id\n")
    g("add", "-A")
    g("commit", "-qm", "pr")
    return { tmp, dir, base }
  }

  test("--head as a branch that moves mid-run: the reviewed files stay at the commit it named", async () => {
    const r = await repo()
    await using _ = r.tmp
    const g = (...a: string[]) => execFileSync("git", a, { cwd: r.dir }).toString().trim()
    // A later commit on another branch, which `pr` is moved to once the run is under way.
    g("checkout", "-q", "-b", "later")
    writeFileSync(path.join(r.dir, "models/added_later.sql"), "select 4 as id\n")
    g("add", "-A")
    g("commit", "-qm", "later")
    const later = g("rev-parse", "HEAD")
    g("checkout", "-q", "pr")
    const checked: string[] = []
    spy = spyOn(Dispatcher, "call").mockImplementation((async (method: string, params: any) => {
      if (method === "altimate_core.check") checked.push(String(params?.sql))
      return { success: true, data: {} }
    }) as any)
    const saved = { ref: process.env.GITHUB_BASE_REF, event: process.env.GITHUB_EVENT_PATH }
    process.env.GITHUB_BASE_REF = r.base
    delete process.env.GITHUB_EVENT_PATH
    // The base line is printed after the head is resolved and before files are collected.
    const write = process.stderr.write.bind(process.stderr)
    const stderr = spyOn(process.stderr, "write").mockImplementation(((chunk: any, ...rest: any[]) => {
      if (String(chunk).includes("review base:")) g("update-ref", "refs/heads/pr", later)
      return write(chunk, ...rest)
    }) as any)
    try {
      const env = await reviewPullRequest({ cwd: r.dir, head: "pr", noAi: true })
      expect(g("rev-parse", "pr")).toBe(later)
      expect(env.scope?.baseRef).toBe(r.base)
      expect(checked.some((sql) => sql.includes("select 2 as id"))).toBe(true)
      expect(checked.some((sql) => sql.includes("select 4 as id"))).toBe(false)
    } finally {
      stderr.mockRestore()
      if (saved.ref === undefined) delete process.env.GITHUB_BASE_REF
      else process.env.GITHUB_BASE_REF = saved.ref
      if (saved.event !== undefined) process.env.GITHUB_EVENT_PATH = saved.event
    }
  }, 60000)

})

describe("--head is never read as a git option", () => {
  test("`origin/--upload-pack=…` is rejected before any fetch, and the command never runs", async () => {
    await using tmp = await tmpdir({ git: true })
    const marker = path.join(tmp.path, "ran")
    execFileSync("git", ["remote", "add", "origin", path.join(tmp.path, "no-such-remote")], { cwd: tmp.path })
    for (const ref of [`origin/--upload-pack=touch ${marker}`, "origin/-x"])
      await expect(resolveHeadRef(ref, tmp.path)).rejects.toThrow('a git ref cannot start with "-"')
    expect(existsSync(marker)).toBe(false)
  })

  test("a revision expression resolves locally, and one beyond the history is reported as missing", async () => {
    await using tmp = await tmpdir({ git: true })
    const g = (...a: string[]) => execFileSync("git", a, { cwd: tmp.path }).toString().trim()
    g("commit", "-q", "--allow-empty", "-m", "second")
    expect(await resolveHeadRef("HEAD~1", tmp.path)).toBe(g("rev-parse", "HEAD~1"))
    await expect(resolveHeadRef("HEAD~20", tmp.path)).rejects.toThrow(
      "--head HEAD~20 is not available locally. Pass a commit the checkout has, or fetch more history.",
    )
  })

  test("a refspec with a destination or a `+` never reaches `git fetch`, and no ref moves", async () => {
    await using tmp = await tmpdir()
    const g = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd }).toString().trim()
    const up = path.join(tmp.path, "up")
    const work = path.join(tmp.path, "work")
    mkdirSync(up)
    g(up, "init", "-q", "-b", "main")
    g(up, "config", "user.email", "t@example.invalid")
    g(up, "config", "user.name", "t")
    g(up, "commit", "-q", "--allow-empty", "-m", "base")
    execFileSync("git", ["clone", "-q", up, work])
    g(work, "config", "user.email", "t@example.invalid")
    g(work, "config", "user.name", "t")
    g(work, "branch", "release")
    g(work, "checkout", "-q", "release")
    g(work, "commit", "-q", "--allow-empty", "-m", "local only")
    g(work, "checkout", "-q", "main")
    // A branch only the remote has, so a fetch would be attempted.
    g(up, "checkout", "-q", "-b", "feature")
    g(up, "commit", "-q", "--allow-empty", "-m", "feature")
    const refs = () => g(work, "for-each-ref", "--format=%(refname) %(objectname)")
    const before = refs()
    for (const ref of [
      "refs/heads/feature:refs/remotes/origin/main",
      "+refs/heads/feature:refs/heads/release",
      "+feature",
      "origin/feature:refs/heads/x",
    ])
      await expect(resolveHeadRef(ref, work)).rejects.toThrow('a git ref cannot start with "+" or contain ":"')
    await expect(resolveReviewBase({ cwd: work, base: "main:refs/heads/x" })).rejects.toThrow('contain ":"')
    // The agent tool reaches the same path through `reviewPullRequest`.
    await expect(reviewPullRequest({ cwd: work, head: "refs/heads/feature:refs/heads/release", noAi: true })).rejects.toThrow(
      'contain ":"',
    )
    // A CI target branch built into a refspec is checked the same way: nothing is fetched into a named ref.
    await expect(resolveReviewBase({ cwd: work, env: { GITHUB_BASE_REF: "feature:refs/heads/release" } })).rejects.toThrow()
    expect(refs()).toBe(before)
    // A well-formed ref the checkout lacks is still fetched, into FETCH_HEAD only.
    const fetched = await resolveHeadRef("origin/feature", work)
    expect(fetched).toBe(g(up, "rev-parse", "feature"))
    expect(g(work, "rev-parse", "release")).toBe(before.split("\n").find((l) => l.startsWith("refs/heads/release "))!.split(" ")[1])
  }, 30000)
})

// The fake `git` is a POSIX shell script.
describe.skipIf(process.platform === "win32")("git fetch argv", () => {
  test("no fetch passes `--end-of-options` (git before 2.24 rejects it)", async () => {
    await using tmp = await tmpdir({ git: true })
    const bin = path.join(tmp.path, "bin")
    const log = path.join(tmp.path, "git-argv.log")
    mkdirSync(bin)
    const realGit = execFileSync("sh", ["-c", "command -v git"]).toString().trim()
    writeFileSync(path.join(bin, "git"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${realGit}' "$@"\n`)
    chmodSync(path.join(bin, "git"), 0o755)
    execFileSync("git", ["remote", "add", "origin", path.join(tmp.path, "no-such-remote")], { cwd: tmp.path })
    const savedPath = process.env.PATH
    process.env.PATH = `${bin}:${savedPath}`
    try {
      // A head the checkout lacks, and a target branch it lacks: both fetch.
      await expect(resolveHeadRef("origin/feature", tmp.path)).rejects.toThrow("not available locally")
      await expect(resolveReviewBase({ cwd: tmp.path, env: { GITHUB_BASE_REF: "release" } })).rejects.toThrow(
        "not available locally",
      )
    } finally {
      process.env.PATH = savedPath
    }
    const fetches = readFileSync(log, "utf8")
      .split("\n")
      .filter((l) => l.startsWith("fetch "))
    expect(fetches.length).toBeGreaterThanOrEqual(2)
    for (const argv of fetches) expect(argv).not.toContain("--end-of-options")
  }, 30000)
})

describe("--head that the checkout lacks", () => {
  // A depth-1 checkout of GitHub's test merge (or of the PR head) has neither the
  // PR head commit behind the merge nor `origin/<branch>`.
  async function shallowSetup() {
    const tmp = await tmpdir()
    const g = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd }).toString().trim()
    const work = path.join(tmp.path, "work")
    mkdirSync(path.join(work, "models"), { recursive: true })
    g(work, "init", "-q", "-b", "main")
    g(work, "config", "user.email", "t@example.invalid")
    g(work, "config", "user.name", "t")
    g(work, "config", "commit.gpgsign", "false")
    writeFileSync(path.join(work, "dbt_project.yml"), "name: demo\nversion: '1'\nprofile: demo\n")
    writeFileSync(path.join(work, "models/m.sql"), "select 1 as id\n")
    g(work, "add", "-A")
    g(work, "commit", "-qm", "base")
    for (let i = 0; i < 3; i++) {
      writeFileSync(path.join(work, `models/o${i}.sql`), `select ${i} as id\n`)
      g(work, "add", "-A")
      g(work, "commit", "-qm", `main ${i}`)
    }
    g(work, "checkout", "-q", "-b", "feature", "HEAD~2")
    writeFileSync(path.join(work, "models/m.sql"), "select 2 as id\n")
    g(work, "add", "-A")
    g(work, "commit", "-qm", "pr")
    const prHead = g(work, "rev-parse", "HEAD")
    g(work, "checkout", "-q", "--detach", "main")
    g(work, "merge", "-q", "--no-ff", "-m", "test merge", prHead)
    g(work, "update-ref", "refs/pull/1/merge", g(work, "rev-parse", "HEAD"))
    g(work, "update-ref", "refs/pull/1/head", prHead)
    const clone = async (ref: string) => {
      const dir = path.join(tmp.path, `clone-${ref.replace(/\W/g, "-")}`)
      mkdirSync(dir)
      g(dir, "init", "-q")
      g(dir, "remote", "add", "origin", `file://${work}`)
      g(dir, "fetch", "-q", "--depth=1", "origin", `+${ref}:refs/remotes/pull/x`)
      g(dir, "checkout", "-q", "--detach", "refs/remotes/pull/x")
      return dir
    }
    return { tmp, prHead, clone }
  }

  test("is fetched: the PR head behind a test merge by SHA, and `origin/<branch>` by name", async () => {
    const s = await shallowSetup()
    await using _ = s.tmp
    const checked: string[] = []
    spy = spyOn(Dispatcher, "call").mockImplementation((async (method: string, params: any) => {
      if (method === "altimate_core.check") checked.push(String(params?.sql))
      return { success: true, data: {} }
    }) as any)
    // The PR head changed `models/m.sql` to this; neither checkout has that commit's parent history.
    const reviewedHead = () => checked.splice(0).some((sql) => sql.includes("select 2 as id"))
    const saved = { ref: process.env.GITHUB_BASE_REF, event: process.env.GITHUB_EVENT_PATH }
    process.env.GITHUB_BASE_REF = "main"
    delete process.env.GITHUB_EVENT_PATH
    try {
      const merge = await s.clone("refs/pull/1/merge")
      await reviewPullRequest({ cwd: merge, head: s.prHead, noAi: true })
      expect(reviewedHead()).toBe(true)
      const headCheckout = await s.clone("refs/pull/1/head")
      await reviewPullRequest({ cwd: headCheckout, head: "origin/feature", noAi: true })
      expect(reviewedHead()).toBe(true)
      // A ref the remote does not have either is named as the problem, not the target branch.
      await expect(reviewPullRequest({ cwd: headCheckout, head: "origin/no-such-branch", noAi: true })).rejects.toThrow(
        /--head origin\/no-such-branch is not available locally \(git fetch failed with exit code \d+; see the job log for details\)/,
      )
    } finally {
      if (saved.ref === undefined) delete process.env.GITHUB_BASE_REF
      else process.env.GITHUB_BASE_REF = saved.ref
      if (saved.event !== undefined) process.env.GITHUB_EVENT_PATH = saved.event
    }
  }, 60000)
})

describe("the head's compiled SQL is read where dbt wrote it", () => {
  const PROJECT = "name: demo\nversion: '1'\nprofile: demo\n"
  const model = (name: string, extra: Record<string, unknown> = {}) => ({
    resource_type: "model",
    name,
    original_file_path: `models/${name}.sql`,
    depends_on: { nodes: [] },
    columns: {},
    ...extra,
  })
  const manifest = (nodes: Record<string, unknown>, disabled?: Record<string, unknown>) =>
    JSON.stringify({ metadata: { adapter_type: "snowflake" }, nodes, sources: {}, ...(disabled ? { disabled } : {}) })

  let lastEnv: Awaited<ReturnType<typeof reviewPullRequest>> | undefined
  /** A PR changing Jinja model `models/m.sql`; `build` files are written after the head commit. */
  async function review(opts: {
    project?: string
    head?: string
    build: Record<string, string>
    manifestPath?: string
    /** Touch the model after the build, so the manifest predates it. */
    editedAfterBuild?: boolean
    /** The model's base content. */
    base?: string
    /** The PR moves the model to this path (with `git mv`) instead of editing it. */
    renameTo?: string
    /** Where the model lives (default `models/m.sql`). */
    file?: string
    /** Delete the model from the working tree after the head commit. */
    removedFromWorkTree?: boolean
    /** Check out the base before the build, so `--head` is not the checked-out commit. */
    checkOutBase?: boolean
    /** Set `core.autocrlf=true` before anything is committed. */
    autocrlf?: boolean
    /** Files of the PR commit besides the model (written with it). */
    headFiles?: Record<string, string>
    /** Uncommitted edits written to the working tree after the build. */
    dirty?: Record<string, string>
  }) {
    await using tmp = await tmpdir({ git: true })
    const dir = tmp.path
    const g = (...a: string[]) => execFileSync("git", a, { cwd: dir }).toString().trim()
    const base = g("rev-parse", "--abbrev-ref", "HEAD")
    const put = (rel: string, body: string) => {
      mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
      writeFileSync(path.join(dir, rel), body)
    }
    if (opts.autocrlf) g("config", "core.autocrlf", "true")
    put("dbt_project.yml", opts.project ?? PROJECT)
    put(".gitignore", "target/\ntarget-base/\nci_target/\n")
    const file = opts.file ?? "models/m.sql"
    put(file, opts.base ?? "select id from {{ ref('a') }}\n")
    g("add", "-A")
    g("commit", "-qm", "base")
    g("checkout", "-q", "-b", "pr")
    const modelPath = opts.renameTo ?? file
    if (opts.renameTo) {
      mkdirSync(path.dirname(path.join(dir, opts.renameTo)), { recursive: true })
      g("mv", file, opts.renameTo)
    } else put(file, opts.head ?? "select id\nfrom {{ ref('a') }}\n")
    for (const [rel, body] of Object.entries(opts.headFiles ?? {})) put(rel, body)
    g("add", "-A")
    g("commit", "-qm", "pr")
    if (opts.checkOutBase) g("checkout", "-q", base)
    for (const [rel, body] of Object.entries(opts.build)) put(rel, body)
    for (const [rel, body] of Object.entries(opts.dirty ?? {})) put(rel, body)
    if (opts.removedFromWorkTree) unlinkSync(path.join(dir, modelPath))
    if (opts.editedAfterBuild) {
      const later = new Date(Date.now() + 60_000)
      utimesSync(path.join(dir, modelPath), later, later)
    }
    spy?.mockRestore()
    spy = spyOn(Dispatcher, "call").mockImplementation((async () => ({ success: true, data: {} })) as any)
    const env = await reviewPullRequest({
      cwd: dir,
      base,
      head: "pr",
      noAi: true,
      mode: "gate",
      manifestPath: opts.manifestPath ? path.join(dir, opts.manifestPath) : undefined,
    })
    lastEnv = env
    return (env.scope?.unverified ?? []).filter((u) => u.kind === "not_compiled" && u.side === "head")
  }

  test("a project compiled into a custom target path, found from the manifest or from dbt_project.yml", async () => {
    const build = {
      "ci_target/manifest.json": manifest({ "model.demo.m": model("m") }),
      "ci_target/compiled/demo/models/m.sql": 'select id\nfrom "db"."main"."a"\n',
    }
    expect(await review({ project: PROJECT + "target-path: ci_target\n", build, manifestPath: "ci_target/manifest.json" })).toEqual([])
    // A manifest given from elsewhere: its directory is the target.
    expect(await review({ build, manifestPath: "ci_target/manifest.json" })).toEqual([])
    // No compiled SQL anywhere is still a gap.
    expect(
      await review({ build: { "ci_target/manifest.json": build["ci_target/manifest.json"] }, manifestPath: "ci_target/manifest.json" }),
    ).toHaveLength(1)
  }, 60000)

  test("with `--head` elsewhere, a model whose working-tree file differs from the head's has stale compiled SQL", async () => {
    const build = {
      "target/manifest.json": manifest({ "model.demo.m": model("m") }),
      "target/compiled/demo/models/m.sql": 'select id\nfrom "db"."main"."a"\n',
    }
    // The working tree holds the base version: its compiled SQL is not the head's.
    expect(await review({ build, checkOutBase: true })).toHaveLength(1)
    // The same file in the working tree as at the head: the compiled SQL is used.
    expect(await review({ build: { ...build, "models/m.sql": "select id\nfrom {{ ref('a') }}\n" }, checkOutBase: true })).toEqual([])
    expect(await review({ build })).toEqual([])
    // With `core.autocrlf`, a CRLF working-tree file is the same content as the LF blob.
    expect(
      await review({
        build: { ...build, "models/m.sql": "select id\r\nfrom {{ ref('a') }}\r\n" },
        checkOutBase: true,
        autocrlf: true,
      }),
    ).toEqual([])
  }, 60000)

  test("with `--head` checked out, an uncommitted edit makes the model's compiled SQL stale", async () => {
    const build = {
      "target/manifest.json": manifest({ "model.demo.m": model("m") }),
      "target/compiled/demo/models/m.sql": 'select id\nfrom "db"."main"."a"\n',
    }
    expect(await review({ build })).toEqual([])
    expect(await review({ build, dirty: { "models/m.sql": "select id, 2 as x\nfrom {{ ref('a') }}\n" } })).toHaveLength(1)
  }, 60000)

  test("with `--head` elsewhere, a fresh manifest of the checkout never exempts a model the head enables", async () => {
    const disabledBase = "{{ config(enabled=false) }}\nselect id from {{ ref('a') }}\n"
    const build = { "target/manifest.json": manifest({}, { "model.demo.m": [model("m")] }) }
    // The checkout (the base) has the model disabled and the manifest says so; the head enables it.
    expect(await review({ base: disabledBase, head: "select id from {{ ref('a') }}\n", checkOutBase: true, build })).toHaveLength(1)
  }, 60000)

  test("with `--head` elsewhere, the project layout is the head's dbt_project.yml", async () => {
    // The head moves models to `transforms/`; the checkout (the base) still says `models/`.
    const unverified = await review({
      file: "transforms/m.sql",
      headFiles: { "dbt_project.yml": PROJECT + "model-paths: [transforms]\n" },
      checkOutBase: true,
      build: { "target/manifest.json": manifest({ "model.demo.m": { ...model("m"), original_file_path: "transforms/m.sql" } }) },
    })
    expect(unverified.map((u) => u.path)).toEqual(["transforms/m.sql"])
  }, 60000)

  test("a model the manifest marks disabled is not an uncompiled head", async () => {
    const head = "{{ config(enabled=false) }}\nselect id from {{ ref('a') }}\n"
    // dbt >= 1.0 lists disabled nodes only under `disabled`.
    expect(await review({ head, build: { "target/manifest.json": manifest({}, { "model.demo.m": [model("m")] }) } })).toEqual([])
    // Listed, not dropped silently, and it does not hold back approval.
    expect(lastEnv!.scope?.disabledModels).toEqual(["models/m.sql"])
    expect(renderSummary(lastEnv!)).toContain("1 model(s) disabled in this manifest: dbt does not build them, so no compiled SQL is expected")
    expect(lastEnv!.idealVerdict).not.toBe("REQUEST_CHANGES")
    // Its checks still ran: only the base's compile gap (no target-base here) is listed.
    expect((lastEnv!.scope?.unverified ?? []).filter((u) => !(u.kind === "not_compiled" && u.side === "base"))).toEqual([])
    expect(
      await review({
        head,
        build: { "target/manifest.json": manifest({ "model.demo.m": model("m", { config: { enabled: false } }) }) },
      }),
    ).toEqual([])
    // A manifest older than the model may predate the PR enabling it: not exempt.
    expect(
      await review({ head, editedAfterBuild: true, build: { "target/manifest.json": manifest({}, { "model.demo.m": [model("m")] }) } }),
    ).toHaveLength(1)
    // A disabled model moved with `git mv`: a manifest written after the move
    // knows its new path; one written before it does not.
    const moved = "models/archive/m.sql"
    const movedManifest = manifest({}, { "model.demo.m": [{ ...model("m"), original_file_path: moved }] })
    const disabledBase = "{{ config(enabled=false) }}\nselect id from {{ ref('a') }}\n"
    expect(await review({ base: disabledBase, renameTo: moved, build: { "target/manifest.json": movedManifest } })).toEqual([])
    expect(
      await review({ base: disabledBase, renameTo: moved, editedAfterBuild: true, build: { "target/manifest.json": movedManifest } }),
    ).toHaveLength(1)
    // Custom `model-paths`: the PR enables a model that an older manifest
    // still lists disabled, and nothing compiled it, so the gap is kept.
    const transforms = "transforms/m.sql"
    const transformsManifest = manifest({}, { "model.demo.m": [{ ...model("m"), original_file_path: transforms }] })
    const custom = { project: PROJECT + "model-paths: [transforms]\n", file: transforms, base: disabledBase }
    expect(
      await review({
        ...custom,
        head: "select id from {{ ref('a') }}\n",
        editedAfterBuild: true,
        build: { "target/manifest.json": transformsManifest },
      }),
    ).toHaveLength(1)
    // With a manifest written after the change, it is exempt.
    expect(await review({ ...custom, head: disabledBase + "-- note\n", build: { "target/manifest.json": transformsManifest } })).toEqual([])
    // A changed model missing from the working tree cannot be judged fresh: never exempt.
    expect(
      await review({
        head,
        removedFromWorkTree: true,
        build: { "target/manifest.json": manifest({}, { "model.demo.m": [model("m")] }) },
      }),
    ).toHaveLength(1)
    // An enabled model without compiled SQL is still reported.
    expect(await review({ build: { "target/manifest.json": manifest({ "model.demo.m": model("m") }) } })).toHaveLength(1)
  }, 60000)

  test("candidate directories: the manifest's, then DBT_TARGET_PATH or target-path, then target", async () => {
    await using tmp = await tmpdir()
    writeFileSync(path.join(tmp.path, "dbt_project.yml"), PROJECT + "target-path: built\n")
    const saved = process.env.DBT_TARGET_PATH
    delete process.env.DBT_TARGET_PATH
    try {
      const rel = (dirs: string[]) => dirs.map((d) => path.relative(tmp.path, d))
      expect(rel(await compiledHeadDirs(tmp.path, path.join(tmp.path, "ci/manifest.json")))).toEqual([
        "ci/compiled",
        "built/compiled",
        "target/compiled",
      ])
      expect(rel(await compiledHeadDirs(tmp.path))).toEqual(["built/compiled", "target/compiled"])
      process.env.DBT_TARGET_PATH = "env_target"
      expect(rel(await compiledHeadDirs(tmp.path, "target/manifest.json"))).toEqual(["target/compiled", "env_target/compiled"])
    } finally {
      if (saved === undefined) delete process.env.DBT_TARGET_PATH
      else process.env.DBT_TARGET_PATH = saved
    }
    // The first directory holding the file wins; the base side keeps `target-base`.
    for (const [rel, body] of [
      ["built/compiled/demo/models/m.sql", "built"],
      ["target/compiled/demo/models/m.sql", "default"],
      ["target-base/compiled/demo/models/m.sql", "base"],
    ]) {
      mkdirSync(path.dirname(path.join(tmp.path, rel)), { recursive: true })
      writeFileSync(path.join(tmp.path, rel), body)
    }
    const resolve = makeCompiledResolver({
      cwd: tmp.path,
      projectName: "demo",
      headDirs: [path.join(tmp.path, "ci/compiled"), "built/compiled", "target/compiled"],
    })
    expect(await resolve("models/m.sql", "new")).toBe("built")
    expect(await resolve("models/m.sql", "old")).toBe("base")
    // A head read from outside the project's target path is announced once.
    const notes: string[] = []
    const stderr = spyOn(process.stderr, "write").mockImplementation(((chunk: any) => {
      notes.push(String(chunk))
      return true
    }) as any)
    try {
      const elsewhere = makeCompiledResolver({ cwd: tmp.path, projectName: "demo", headDirs: ["target/compiled"], projectDir: "built/compiled" })
      await elsewhere("models/m.sql", "new")
      await elsewhere("models/m.sql", "new")
      const own = makeCompiledResolver({ cwd: tmp.path, projectName: "demo", headDirs: ["built/compiled"], projectDir: "built/compiled" })
      await own("models/m.sql", "new")
      // The same folder reached through a symlinked checkout is not announced.
      const link = path.join(tmp.path, "..", `${path.basename(tmp.path)}-link`)
      symlinkSync(tmp.path, link)
      try {
        const viaLink = makeCompiledResolver({
          cwd: link,
          projectName: "demo",
          headDirs: [path.join(link, "built/compiled")],
          projectDir: path.join(tmp.path, "built/compiled"),
        })
        expect(await viaLink("models/m.sql", "new")).toBe("built")
      } finally {
        unlinkSync(link)
      }
    } finally {
      stderr.mockRestore()
    }
    expect(notes.filter((n) => n.includes("reading compiled head SQL from"))).toHaveLength(1)
  })

  test("disabled model paths: disabled-only nodes and enabled:false, unless another node with that path is enabled", async () => {
    await using tmp = await tmpdir()
    const p = path.join(tmp.path, "manifest.json")
    writeFileSync(
      p,
      manifest(
        {
          "model.demo.off": model("off", { config: { enabled: false } }),
          "model.demo.v2": model("v", { config: { enabled: true } }),
        },
        { "model.demo.gone": [model("gone")], "model.demo.v1": [model("v")], "seed.demo.s": [{ resource_type: "seed", original_file_path: "seeds/s.csv" }] },
      ),
    )
    expect([...disabledModelPaths(p)].sort()).toEqual(["models/gone.sql", "models/off.sql"])
    expect(disabledModelPaths(path.join(tmp.path, "missing.json")).size).toBe(0)
  })
})
