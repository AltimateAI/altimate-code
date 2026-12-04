import { afterAll, describe, test, expect } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execFileSync } from "node:child_process"
import { isManifestAffecting, projectAdapters, projectResourceNames } from "../../src/altimate/review/run"
import { DEFAULT_DBT_DIRS } from "../../src/altimate/review/diff-filter"
import { grepMatchesAt } from "../../src/altimate/review/git"

// Every temp repo this file creates, removed once the file's tests are done.
const made: string[] = []
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true })
})

/** A temp git repo holding `files`, committed unless `commit` is false. */
function tempRepo(prefix: string, files: Record<string, string>, commit = true): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  made.push(dir)
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true })
    writeFileSync(join(dir, rel), body)
  }
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "ignore" })
  git("init", "-q")
  if (commit) {
    git("add", "-A")
    git("-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-qm", "init")
  }
  return dir
}

/** Writes `files` into an existing directory. */
function write(dir: string, files: Record<string, string>) {
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true })
    writeFileSync(join(dir, rel), body)
  }
}

/**
 * Guards on `warnIfStale`'s changed-file filter. The stale warning gates on a
 * changed file having an mtime newer than the manifest; iterating every path
 * in the diff (including README.md, package.json, .github/*) triggered
 * false-positive warnings on unrelated repo activity. The filter admits only
 * dbt-relevant paths.
 */
describe("isManifestAffecting", () => {
  // ADMITTED — these should trigger a stale-manifest warning when newer than
  // the compiled manifest.
  test.each([
    "models/marts/customers.sql",
    "models/staging/stg_orders.sql",
    "models/schema.yml",
    "models/marts/_models.yml",
    "models/customers.md", // dbt docs block under models/
    "analyses/gross_margin.md", // dbt docs block under analyses/
    "seeds/lookup.csv",
    "snapshots/orders_snapshot.sql",
    "snapshots/orders_snapshot.yml",
    "macros/generate_schema_name.sql",
    "tests/singular/no_orphan_orders.sql",
    "analyses/gross_margin.sql",
    "dbt_project.yml",
    "packages.yml",
    "profiles.yml",
    "dependencies.yml",
  ])("admits: %s", (rel) => {
    expect(isManifestAffecting(rel)).toBe(true)
  })

  // REJECTED — these should NOT trigger a stale-manifest warning because
  // touching them doesn't invalidate the compiled dbt manifest.
  test.each([
    "README.md",
    "CHANGELOG.md",
    "package.json",
    ".github/workflows/ci.yml",
    ".gitignore",
    "docs/README.md",
    "Dockerfile",
    "scripts/deploy.sh",
    "target/manifest.json", // the manifest itself
    "target/compiled/foo.sql", // compiled artifacts
    "tests/e2e/setup.ts",
    // dbt docs blocks are canonically parsed only from `models/` and
    // `analyses/`. README.md files elsewhere under dbt directories are
    // package documentation, not manifest input.
    "macros/README.md",
    "tests/README.md",
    "seeds/README.md",
    "snapshots/README.md",
  ])("rejects: %s", (rel) => {
    expect(isManifestAffecting(rel)).toBe(false)
  })
})

describe("projectAdapters", () => {
  test("reads adapter variants from the project's own macros, mapping presto to trino", async () => {
    const dir = tempRepo("adapters-", {
      "dbt/macros/first.sql": "{% macro postgres__first(x) %}{% endmacro %}\n{%- macro  snowflake__first(x) -%}{% endmacro %}",
      "dbt/macros/other.sql": "{% macro presto__other() %}{% endmacro %}{% macro default__other() %}{% endmacro %}",
      "elsewhere/macros/x.sql": "{% macro bigquery__x() %}{% endmacro %}",
    })
    expect(await projectAdapters(dir, "HEAD", "dbt")).toEqual(["postgres", "snowflake", "trino"])
    expect(await projectAdapters(dir, "HEAD", undefined)).toEqual([])
  })

  test("a project without adapter-specific macros has none", async () => {
    const dir = tempRepo("adapters-", { "macros/m.sql": "{% macro cents(x) %}{{ x }} / 100{% endmacro %}" })
    expect(await projectAdapters(dir, "HEAD", "")).toEqual([])
  })
})

describe("grepMatchesAt", () => {
  test("paths are repo-root relative from a subdirectory", async () => {
    const dir = tempRepo("grep-", { "a/b/s.yml": "snapshots:\n  - name: snap\n" })
    expect(await grepMatchesAt(join(dir, "a"), "HEAD", "^snapshots:", "a/*.yml")).toEqual(["HEAD:a/b/s.yml:snapshots:"])
    expect(await grepMatchesAt(dir, "HEAD", "^models:", "*.yml")).toEqual([])
  })
})

describe("projectResourceNames", () => {
  const sorted = (names: Set<string> | undefined) => (names ? [...names].sort() : names)

  test("includes snapshots defined only in YAML", async () => {
    const dir = tempRepo("names-", {
      "p/models/stg_a.sql": "select 1",
      "p/snapshots/kippadb.yml": "snapshots:\n  - name: snapshot_rollup\n    relation: source('s', 't')\n",
      "p/models/props.yml": "models:\n  - name: stg_a\n",
    })
    expect(sorted(await projectResourceNames(dir, "HEAD", "p", join(dir, "p")))).toEqual(["snapshot_rollup", "stg_a"])
  })

  test("a snapshot is named by its block, not only its file", async () => {
    const dir = tempRepo("names-snap-", {
      "p/models/stg_a.sql": "select 1",
      "p/snapshots/snap_orders.sql": "{% snapshot orders_snapshot %}\nselect 1\n{% endsnapshot %}\n{%- snapshot  second_snap -%}select 2{% endsnapshot %}",
    })
    expect(sorted(await projectResourceNames(dir, "HEAD", "p", join(dir, "p")))).toEqual(["orders_snapshot", "second_snap", "snap_orders", "stg_a"])
  })

  test("resource directories outside the project root are refable too", async () => {
    const dir = tempRepo("names-outside-", {
      "proj/models/a.sql": "select 1",
      "shared/models/shared_m.sql": "select 2",
      "shared/snapshots/s.sql": "{% snapshot shared_snap %}\nselect 1\n{% endsnapshot %}",
      "unrelated/models/other.sql": "select 3",
    })
    const layout = { root: "proj", dirs: { ...DEFAULT_DBT_DIRS, model: ["models", "../shared/models"], snapshot: ["../shared/snapshots"] } }
    expect(sorted(await projectResourceNames(dir, "HEAD", "proj", join(dir, "proj"), layout))).toEqual(["a", "s", "shared_m", "shared_snap"])
    expect(sorted(await projectResourceNames(dir, "HEAD", "proj", join(dir, "proj")))).toEqual(["a"])
  })

  test("an unparseable YAML snapshot file makes the names unknown, not missing", async () => {
    const dir = tempRepo("names-badyml-", {
      "p/models/stg_a.sql": "select 1",
      "p/snapshots/s.yml": "snapshots:\n  - name: snap\n    relation: [unclosed\n",
    })
    expect(await projectResourceNames(dir, "HEAD", "p", join(dir, "p"))).toBeUndefined()
  })

  test("a `local:` package symlinked into dbt_packages is followed; a dangling link makes the names unknown", async () => {
    const dir = tempRepo("names-local-", { "p/models/fct.sql": "select 1", "p/packages.yml": "packages:\n  - local: ../shared\n" })
    write(dir, { "shared/models/dim_shared.sql": "select 1", "shared/snapshots/s.sql": "{% snapshot shared_snap %}select 1{% endsnapshot %}" })
    mkdirSync(join(dir, "p/dbt_packages"), { recursive: true })
    symlinkSync(join(dir, "shared"), join(dir, "p/dbt_packages/shared"))
    expect(sorted(await projectResourceNames(dir, "HEAD", "p", join(dir, "p")))).toEqual(["dim_shared", "fct", "s", "shared_snap"])
    symlinkSync(join(dir, "nowhere"), join(dir, "p/dbt_packages/broken"))
    expect(await projectResourceNames(dir, "HEAD", "p", join(dir, "p"))).toBeUndefined()
  })

  test("working-tree mode includes models that are added but not committed", async () => {
    const dir = tempRepo("names-wt-", { "p/models/stg_a.sql": "select 1" })
    write(dir, { "p/models/stg_new.sql": "select 2" })
    expect(sorted(await projectResourceNames(dir, undefined, "p", join(dir, "p")))).toEqual(["stg_a", "stg_new"])
    expect(sorted(await projectResourceNames(dir, "HEAD", "p", join(dir, "p")))).toEqual(["stg_a"])
  })

  test("working-tree mode reads uncommitted YAML snapshots and adapter macros from disk", async () => {
    const dir = tempRepo("names-wt-yml-", { "p/models/stg_a.sql": "select 1" })
    write(dir, {
      "p/snapshots/s.yml": "snapshots:\n  - name: snap_new\n    relation: source('s', 't')\n",
      "p/macros/m.sql": "{% macro snowflake__cents(x) %}{{ x }}{% endmacro %}",
    })
    expect([...(await projectResourceNames(dir, undefined, "p", join(dir, "p")))!]).toContain("snap_new")
    expect(await projectAdapters(dir, undefined, "p")).toEqual(["snowflake"])
    expect(await projectAdapters(dir, "HEAD", "p")).toEqual([])
  })
})
