---
title: "dbt PR Review — Altimate Code"
description: "Live dbt pull request reviews with zero-secret DuckDB, blocking findings backed by Altimate's deterministic SQL engine."
---
# dbt PR Review

[**See live review PRs**](https://github.com/AltimateAI/dbt-pr-review-demo/pulls)
·
[**Install the GitHub App**](https://github.com/apps/altimate-code-agent/installations/new)

The public demo is a zero-secret DuckDB project with open PRs for broken joins,
removed tests, PII exposure, `SELECT *`, unsafe incremental models, and a safe
refactor. The GitHub App handles interactive repository tasks; the automatic
review on every pull request is installed with the Action below.

AI code review specialized for dbt/SQL. `dbt-pr-review` produces a single,
**signed** verdict on a pull request — `APPROVE`, `COMMENT`, or `REQUEST_CHANGES`
— where every **blocking** finding is backed by a deterministic engine call, not
a model's opinion:

- **column-lineage / DAG blast radius** — which downstream models a change breaks
- **query equivalence** — whether a "refactor" provably returns the same rows
- **PII classification** — columns that newly expose sensitive data
- **A–F grade + anti-patterns** — readability, correctness, warehouse-cost issues

!!! warning "The bot posts a COMMENT review — never a formal GitHub *Approve*"
    `APPROVE` is the **semantic** verdict shown in the comment body ("✅ Approved
    — no findings"). On GitHub the bot always posts a **COMMENT** review event,
    **never** a formal *Approve*: a review bot must not be able to satisfy branch
    protection / required reviews and let a PR merge without human sign-off.
    `REQUEST_CHANGES` posts a blocking review in `gate` mode (softened to a
    comment in `comment` mode).

    **To block merges, gate on the verdict _check_ (`--mode gate`), not on
    requiring this bot as a reviewer.** If your branch protection previously
    *required the altimate bot's review approval*, remove that requirement — the
    bot no longer issues one, so those merges would otherwise stay blocked.

On top of that deterministic core, an **LLM reviewer** looks for the defects a
static analyzer cannot prove: wrong join, grain, filter or aggregation logic,
dbt config and YAML mistakes, tests that are wrong or weakened, and defects in
macros and Python files. It reports them as **advisory** comments that never
block. It does not comment on a mismatch with the PR description, or on a
missing test, unless it can name the defect. The verdict is signed into a replayable envelope keyed
to your dbt manifest, so it is tamper-evident and reproducible.

## Architecture — three layers

The reviewer is three cooperating layers, ordered by trust. Each blocking
decision comes from the most authoritative layer that can decide it; the layers
below it fill gaps and add context without ever overriding a proof.

```text
┌──────────────────────────────────────────────────────────────────────┐
│ 3. LLM reviewer (advisory)                                             │
│    Reasons over the diff + compiled SQL + the PR description, GROUNDED  │
│    in layers 1–2. Finds concrete defects in the changed dbt files it    │
│    is sent: SQL logic, dbt config and YAML, tests, macros. Clamped to   │
│    ≤ warning — enriches the review, never blocks.                       │
├──────────────────────────────────────────────────────────────────────┤
│ 2. Deterministic catalog (fallback)                                    │
│    A thin self-verifying catalog for the few signals that need the raw  │
│    diff/Jinja and aren't yet AST (schema.yml test removal, single-line  │
│    added-only heuristics). Most dbt-specific rules — config/Jinja        │
│    (DBT0xx), base-vs-head structural (SC0xx), and SQL anti-patterns —    │
│    have MOVED into layer 1 as core AST/minijinja rules. Runs offline,    │
│    no warehouse; defers to layer 1 for anything the engine proves.      │
├──────────────────────────────────────────────────────────────────────┤
│ 1. Deterministic engine (authoritative — the only layer that BLOCKS)   │
│    The Rust core (`altimate-core`) over PARSED SQL ASTs: query          │
│    equivalence, column lineage / DAG blast radius, PII classification,  │
│    A–F grade, and AST anti-pattern lint (e.g. division-by-column        │
│    without a zero-guard, non-portable dialect functions). Robust by     │
│    construction — a string literal or alias can't fool an AST.          │
└──────────────────────────────────────────────────────────────────────┘
```

**How the layers compose**

- **Blocking is layer-1 only.** A `REQUEST_CHANGES` verdict is always backed by a
  proven engine fact (broken lineage, proven non-equivalence, new PII, an enforced
  contract break). Layers 2–3 can inform and comment, but cannot block on their
  own — so the verdict stays trustworthy and replayable.
- **The engine supersedes the catalog.** When the native engine analyzes a file,
  the catalog's regex twins for checks the engine covers (cartesian/comma join,
  `SELECT *`, `NOT IN` on nullables, window-without-partition, division-by-column,
  dialect-function portability, …) are dropped in favor of the AST verdict. The
  catalog only surfaces what the engine didn't — and is the sole layer when the
  engine is unavailable (no manifest / offline), where it is hardened to be
  literal- and structure-safe.
- **The LLM is grounded, not freewheeling.** The reviewer is handed layers 1–2 as
  context and told not to repeat them; it adds only contextual judgment, treats
  the diff as untrusted input (prompt-injection hardened), and is force-clamped
  out of `critical`. If no model is configured, the lane is skipped and the review
  degrades cleanly to deterministic-only.

---

## Quick start (local)

Run the reviewer on your working-tree changes against the branch you will merge into (the remote default branch unless `--base` says otherwise):

```bash
altimate review                 # human-readable summary
altimate review --json          # the full signed verdict envelope
altimate review --mode gate     # exit non-zero on REQUEST_CHANGES (for CI gating)
```

Options:

| Flag | Description |
|------|-------------|
| `--base <ref>` | Base git ref. Defaults to the pull request's target branch in CI (GitHub `pull_request.base.ref` or `GITHUB_BASE_REF`, GitLab `CI_MERGE_REQUEST_TARGET_BRANCH_NAME`), else the remote default branch. Always reduced to the merge-base with the head, so commits the base gained after the PR branched are never reviewed. In CI, a shallow checkout is handled when the base comes from the PR's target branch: that branch is fetched and the history deepened until the merge-base is found. If that fails (no `origin`, no access, a fetch that times out), the review stops with an error rather than diffing against another branch. An explicit `--base` is never fetched: in a shallow checkout it needs full history (`fetch-depth: 0`). |
| `--head <ref>` | Head git ref. Omit to review the working tree. A ref the checkout lacks (a shallow CI clone: the PR head behind GitHub's test merge, or `origin/<branch>`) is fetched from `origin`; when that fails, the review stops with an error naming `--head`. |
| `--manifest <path>` | Path to the compiled `manifest.json`. When omitted, the reviewer walks up from the current directory to find the nearest `dbt_project.yml` and uses its adjacent `target/manifest.json`; the discovered path is logged to stderr. |
| `--mode comment\|gate` | `comment` never fails the job on the verdict; `gate` exits non-zero on `REQUEST_CHANGES`. Either mode exits `3` on an internal exception. See [exit codes](#exit-codes). |
| `--severity <level>` | Minimum severity to surface: `critical`, `warning`, `suggestion`. |
| `--post` | Post the verdict to the GitHub PR (uses `GITHUB_TOKEN` + the Actions event). |
| `--no-ai` | Disable the advisory LLM reviewer lane (no model calls / cost) — deterministic-only. |
| `--explain-tier` | Emit the classifier's tier-reason list on the verdict envelope so you can see why a diff was rated `trivial`, `lite`, or `full`. Reasons already surface in the PR comment for `full`-tier runs — this flag adds them to `trivial`/`lite` for debugging. |
| `--force-tier <tier>` | **[EXPERIMENTAL / bench debug]** Bypass the classifier and force `trivial` / `lite` / `full`. The verdict envelope carries `tierForced: true` and the classifier's original decision for audit. |
| `--json` / `--output <file>` | Emit the verdict envelope as JSON. |
| `--all-projects` | Off by default. Review every dbt project the PR touches in a repository with several, and post one merged verdict and one comment. See [several dbt projects in one repository](#all-projects). |

<a id="exit-codes"></a>Exit codes:

| Code | When |
|------|------|
| `0` | The review completed without an internal exception, and in `gate` mode the verdict is not `REQUEST_CHANGES`. An engine fault, a model without compiled SQL, or a side of a changed file that could not be read makes the verdict COMMENT and still exits `0`, in both modes. |
| `2` | `gate` mode, the verdict is `REQUEST_CHANGES`, and there was no internal exception. |
| `3` | The review hit an internal exception (a check or a file's review threw), in any mode. It takes precedence over `2`. The verdict and comment are still produced and name the failure; the envelope carries `internalFailure: true`, and the verdict is never APPROVE. It means a bug in the review, not a finding: report it with the job log. |
| `1` | The review could not run at all: bad arguments, no git repository, an unreadable base, or a base `.altimate/review.yml` that fails validation (a value of the wrong type, an unknown key under `ai:` or `posting:`, a `rules:` key that is not a rule id, a `tool:*` glob or `*`). Also when writing `--output` or posting the summary to GitHub fails after a completed review; this exit `1` replaces the `2` a `gate` block would have given, but not a `3`: precedence is `3`, then `1`, then `2`. |

> **Full vs lint-only.** With a compiled `manifest.json` present, the reviewer
> proves lineage and equivalence exactly. Without it (or without a warehouse) it
> runs **lint-only** and conservatively *warns* on changes it cannot prove safe —
> clearly labeled, never mistaken for a full verdict. Run `dbt compile` first for
> the full verdict.

!!! question "Stuck in lint-only mode? It is **not** an API-key problem."
    The deterministic engine (lineage, equivalence, PII, grade) runs fully
    offline via the bundled native binary — **no altimate API key or account is
    required** for any part of the verdict. A key is only ever needed for the
    *optional* advisory LLM lane (see [below](#model--credentials-for-the-advisory-lane)),
    and that lane can never block a verdict.

    Lint-only means the **manifest didn't resolve**, not that auth failed. Check:

    - **Path.** The default is `target/manifest.json` *relative to the project
      root you run from*. If your manifest lives elsewhere, pass it explicitly:
      `dbt_pr_review({ manifest_path: "target/manifest.json" })` (or `--manifest`
      on the CLI), or set `manifestPath:` in `.altimate/review.yml`.
    - **Freshness.** A stale manifest that predates the changed models can't
      resolve them. Run `dbt compile` (or `dbt build`) to regenerate it before reviewing.
    - **Working directory.** Run the review from the dbt project root so the
      relative manifest path resolves.

!!! note "Current limitations"
    - **BigQuery equivalence** on some compiled SQL (3-part backtick relations)
      is currently *undecidable* — the model is listed as not fully verified
      ("equivalence could not be proven"), which does not hold back approval. It
      never reports a false equivalence; it just can't prove some BigQuery
      refactors yet.
    - With no manifest, the SQL dialect defaults to `snowflake`. For a
      non-Snowflake project, pass a compiled `manifest.json` (its `adapter_type`
      is auto-detected) or set `dialect:` in `.altimate/review.yml`.

!!! tip "Reviewer vs validators"
    `dbt-pr-review` reviews a **PR diff** and emits a verdict. The
    [completion-gate validators](../data-engineering/validators.md) are a
    different surface — they gate the **agent's own build loop** so it can't
    declare "done" on failing dbt tests or schema drift.

## GitHub Action

Add the review to any repo with a workflow that compiles the project, then runs
the review action:

!!! danger "Run on `pull_request`, not `pull_request_target`"
    The bot derives the target PR from the Actions event payload. Trigger it on
    `pull_request` so fork PRs run with a **read-only** token. Do **not** use
    `pull_request_target` with a checkout of the PR head — that hands a write-
    scoped token to untrusted PR code (and to the PR's dbt Jinja/macros at
    compile time).

```yaml
name: dbt PR Review
on:
  pull_request:
    paths: ['models/**', 'macros/**', 'snapshots/**', '**/*.sql', '**/*.yml']
permissions:
  contents: read
  pull-requests: write     # post the summary + inline review
  checks: write            # the verdict check (gate mode)
jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      # Produce target/manifest.json for the full verdict (adapter-specific).
      - run: pip install dbt-core dbt-bigquery && dbt deps && dbt compile
      - uses: AltimateAI/altimate-code/github/review@v0.8.5
        with:
          mode: comment                       # `gate` to block merges
          manifest_path: target/manifest.json
          severity_threshold: suggestion
          # Advisory LLM lane (OPTIONAL — see below). Hosted altimate model:
          altimate_api_key: ${{ secrets.ALTIMATE_API_KEY }}
          altimate_instance: ${{ secrets.ALTIMATE_INSTANCE }}
          # …or bring your own:  model: anthropic/claude-sonnet-4-6
          #                      model_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
```

### What the review needs (and what each input unlocks)

| Input | How to produce it | Unlocks |
|---|---|---|
| The PR's target branch and the merge-base | Fetched automatically from `origin` when the checkout is shallow; `fetch-depth: 0` avoids the extra fetches | Correct base: the diff starts at the merge-base with the PR's target branch. When it can't be fetched, the review stops with an error, never a silent fallback to `main`. |
| `target/manifest.json` | `dbt compile` (or `dbt parse` for lint + lineage only) | Blast radius, lineage breakage, tiering. Without it the run is lint-only. |
| `target/compiled/…` | `dbt compile` | Engine checks on the head (lint, grade, PII, grain). |
| `target-base/compiled/…` | Compile the base ref into `target-base/` (below) | Equivalence proofs and column-breakage for modified models. |
| `target/catalog.json` | `dbt docs generate` | Complete warehouse columns for column-lineage breakage. |

The action can build these for you with `dbt_prepare` (off by default):

```yaml
      - uses: AltimateAI/altimate-code/github/review@main
        with:
          dbt_prepare: compile        # none | compile | full
          dbt_command: dbt            # or "uv run dbt", "poetry run dbt"
          dbt_profiles_dir: .         # relative to project_dir
```

- **`compile`:** runs `dbt compile` on the head, then compiles the PR's merge-base
  into `target-base/` in a temporary worktree. This enables equivalence and
  column-breakage proofs. dbt needs a profile it can load, and many adapters
  connect to the warehouse while compiling. The head is compiled into the
  directory of `manifest_path`, and the review reads compiled SQL from there.
  When `head` is set to a commit other than the checkout, or `base` or `head`
  starts with `-` or `+` or contains `:`, preparation is skipped.
- **`full`:** also runs `dbt docs generate` for `catalog.json` (complete column
  types). That needs warehouse credentials in the profile.
- A head or base build that fails (`dbt deps` or the compile) is a warning that
  names the failing step: the review still runs, and the affected models are
  listed as not verified. A failed `dbt deps` stops that side's compile, and a
  failed head build also skips the base build.
- The preparation runs PR-head code (macros, package installs, adapter plugins,
  a wrapper `dbt_command`) before any model credential is set up, so that code
  never has the key in its environment, in `$GITHUB_ENV` or on disk. The key
  reaches only the review step: through its `env:` and, for `altimate_api_key`,
  a config file that is removed when the step ends however it ends
  (cancellation and a failed write included); a config of your own at that path
  is put back.
- What holds: the key is not present while `dbt_prepare` runs, and the
  preparation cannot change the job's `$GITHUB_ENV` / `$GITHUB_PATH` while that
  step runs (PR code gets throwaway files; the real ones are put back as they
  were when the step ends, and it is the action's last step before the review
  step; a process it leaves running could still append afterwards). Before it
  writes the key, the review step drops `NODE_OPTIONS`, `BUN_OPTIONS`,
  `NODE_PATH`, `BASH_ENV`, `ENV`, `LD_PRELOAD`, `LD_LIBRARY_PATH`,
  `DYLD_INSERT_LIBRARIES`, `NODE_TLS_REJECT_UNAUTHORIZED`, `OPENCODE_CONFIG`
  and a job-level `OPENCODE_CONFIG_CONTENT` for the processes it starts (the
  step's own shell has already started by then). Proxy variables and the
  runner's CA bundle (`NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`) are kept. It
  reads no config file from the PR checkout (`opencode.json`,
  `.altimate-code/`, `.opencode/`).
- This is not isolation. Code run by `dbt_prepare` executes on the same runner
  as the review step: it can leave processes running, or change files the
  review step then uses (binaries on `PATH`, git config, the checkout). **With
  untrusted PR code (fork PRs, or a repository where not every contributor may
  see the model key, the token or the `signing_key`, all of which the review
  step holds), run the preparation in a separate job without them**
  and pass the artifacts on (upload them, and run the review in a job that
  downloads them with `dbt_prepare: none`), or keep `dbt_prepare: none`. The
  same holds for a `dbt deps` / `dbt compile` step of your own before the
  review in one job; set `persist-credentials: false` on `actions/checkout`
  there so PR code cannot read the job's token from the git config. On a cache
  miss, the cache step saves `~/.altimate/bin` when the job ends; GitHub keeps a
  pull request's cache to that pull request.

To build them yourself, compile the **merge-base**, not the base branch's tip:

```yaml
      - name: Compile the base into target-base/
        env:
          BASE_REF: ${{ github.base_ref }}
        run: |
          git worktree add ../base "$(git merge-base "origin/$BASE_REF" HEAD)"
          (cd ../base && dbt deps && dbt compile --target-path "$GITHUB_WORKSPACE/target-base")
```

With `project_dir`, compile from that folder and write next to its own
`target/`: `(cd ../base/<project_dir> && dbt deps && dbt compile --target-path "$GITHUB_WORKSPACE/<project_dir>/target-base")`.

**Monorepos:** set `project_dir` to the folder holding `dbt_project.yml`. Only
changes inside it are reviewed, `manifest_path` is resolved relative to it, and
changes elsewhere are counted in the comment.

<a id="all-projects"></a>**Several dbt projects in one repository (`--all-projects`).** Off by
default: without the flag the review covers the one project at `--cwd`
(`project_dir`), exactly as before. With it:

- **Projects come from the base commit.** Every `dbt_project.yml` (or `.yaml`)
  in the commit the PR branched from marks a project; directories named
  `dbt_packages`, `target`, `node_modules`, `.venv`, `venv` and `site-packages`
  are skipped. Each changed file goes to the deepest project that contains it
  at the base, or, when no project directory contains it, to every project
  whose base `model-paths`/`macro-paths`/... list it (a shared `../shared/macros`).
  A PR therefore cannot move its own files out of review: a `dbt_project.yml`
  it adds inside an existing project is listed as not fully verified and the
  files stay with the base project; one it removes or moves away, or whose
  resource paths it changes, is listed too and, when that project has other
  changed files, keeps the run from approving. A project that exists only in
  the PR and holds files no base project contains is reviewed as its own
  project and marked "new in this PR". A file moved from one project to another
  is reviewed on both sides: as a deletion in the old project (its downstream
  models there) and as an addition in the new one. Files outside every project
  are listed as not reviewed.
- **Each project is reviewed on its own**, from its own directory: its own
  manifest (`target/manifest.json` there), its own layout, and the nearest
  `.altimate/review.yml` at or above it up to the repository root, read from the
  base branch as in a single-project review (a sibling's policy never applies).
  `--mode`/`--severity` can only tighten each project's policy. An explicit
  `--manifest` goes only to the project that contains it, or, when it lies
  outside every project, to the project the command runs in (`--cwd`); every
  other project discovers its own.
- **One comment, the strictest posting.** When the projects' `posting:`
  settings differ, the merged comment uses the strictest of each: the smallest
  `inlineBudget`, the highest `inlineSeverityFloor`, and `silentWhenClean` only
  when every project sets it (a project without `posting:` counts as the
  defaults).
- **Verdicts combine worst-first.** The most severe project verdict wins, and
  each project's warning threshold and mode apply to that project alone (three
  warnings spread over three projects do not block). A project whose review did
  not complete (an engine error, a failed file, a model without compiled head
  SQL) or threw keeps the merged run from approving; a project that threw also
  sets `internalFailure`, so the CLI exits `3` as on a single project. The
  headline counts each project's own findings, and a lint-only banner names the
  projects that ran without a manifest.
- **One time budget.** Projects are reviewed one after another within 30
  minutes overall (`ALTIMATE_REVIEW_ALL_PROJECTS_BUDGET_MS` changes it). The
  budget bounds the advisory AI work: each project's AI lane gets at most the
  time left, and once too little is left to start a lane (a quarter of the lane
  deadline, at most one minute) the remaining projects are reviewed **with the
  AI lane off**; their deterministic review always runs, and the comment's AI
  line names them. AI time never skips a project. A project is listed as not
  reviewed (and the run does not approve) only when the reviews run with the
  AI lane off have by themselves used the whole budget.
- **A project the PR removes or moves away** is listed as removed (not
  reviewed), never counted among the reviewed projects; its changed files are
  listed by their old paths. With `--head`, the head commit decides whether a
  project was removed, not the checked-out tree. A project the head has but the
  checkout lacks (the PR adds or moves it, and another commit is checked out)
  is listed as not reviewed (`scope.projects[].status: not_checked_out`) and
  keeps the run from approving.
- **With `--head`, the PR's own files are read at that commit**: the project's
  `dbt_project.yml` (where it is and its layout) and what the PR changes in
  `.altimate/review.yml`. The manifest and compiled SQL describe the checkout,
  so a changed file whose checkout content is not the head's (another commit
  checked out, or an uncommitted edit) gets no compiled head SQL, is never
  exempted as disabled by the manifest, and marks the manifest stale.
- **The comment** names the projects reviewed (as code spans), those not
  reviewed and those whose review failed; the envelope lists each project with
  its verdict, mode, manifest and policy hash in `scope.projects`, and the
  `review_run` telemetry carries the project count.
- **The GitHub Action builds a manifest for one `project_dir` only** and has no
  input for this flag. To use it, run `altimate review --all-projects` in your
  own workflow step; projects you do not compile there run lint-only (and a
  model without compiled head SQL keeps the run from approving), so compile each
  project you want reviewed in full (`dbt compile` in each project directory).

**What the comment tells you it could not check:** findings the engine could not
decide, models without compiled SQL, files outside the project, and whether the
advisory AI lane ran, was skipped, timed out or failed (with the reason). The
same facts are in the envelope (`scope`, `ai`) and the `review_run` telemetry.

### Model & credentials for the advisory lane

The deterministic engine (lineage, equivalence, PII, grade, lint — the only layer
that can **block**) runs entirely from the compiled artifacts and needs **no model
or credentials**. The optional layer-3 **LLM reviewer** does — supply it one of two
ways, or neither (it self-disables, leaving a deterministic-only review):

| Route | Action inputs | Result |
|-------|---------------|--------|
| **Hosted altimate model** | `altimate_api_key` + `altimate_instance` (+ optional `altimate_url`) | uses the altimate-hosted default model |
| **Bring-your-own** | `model` (e.g. `anthropic/claude-sonnet-4-6`) + `model_api_key` | uses your provider/model |

Always pass keys as repo **secrets**. Warehouse credentials are consumed by the
`dbt compile` step (via your `profiles.yml`), **not** by the review step. A
complete, copy-paste workflow lives at
[`github/review/examples/dbt-pr-review.yml`](https://github.com/AltimateAI/altimate-code/blob/main/github/review/examples/dbt-pr-review.yml).

Re-pushing commits updates the same summary comment in place; fixed findings are
dropped on the next run. Each dbt project keeps its own summary: when several
workflows on one PR each review a different project (`--cwd` pointing at each),
none overwrites another's. A project is the nearest directory at or above `--cwd`,
inside the repository, that holds a `dbt_project.yml` or `dbt_project.yaml`; when there
is none, it is the project that owns the `--manifest` file (the directory holding its
`target/`, if that directory has a project file), so `--cwd .` with
`--manifest dbt/target/manifest.json` keys on `dbt`. A summary
for a project below the repository root carries the marker
`<!-- altimate-code-review project=<path> -->`, where `<path>` is the project's
directory relative to the repository root, with `/` between directories and every
other character outside `A-Z a-z 0-9 . _` percent-encoded (`dbt/my-project` appears
as `dbt/my%2Dproject`). The repository-root project and an `--all-projects` run share
one summary marked `<!-- altimate-code-review project=/ -->`; a run that finds no
project file uses it too.

Upgrading from a version that wrote the bare `<!-- altimate-code-review -->` marker
for every project: this version's dbt PR review never writes the bare marker on
GitHub, so a summary that starts with it was posted by an older release.

- A repository-root or `--all-projects` run updates its own `project=/` summary. If it
  has none, it takes over one bare-marker summary from its own account, even if an
  earlier release wrote it for a subproject, and rewrites it with the `project=/`
  marker.
- A subproject run never edits or deletes a bare-marker or `project=/` summary. Until
  the project has a summary of its own, a run with something to post creates one; if a
  bare-marker summary from this tool's account is on the PR, that first summary carries
  the note "A summary above from a previous version of this tool may be outdated for this
  project; it can be deleted once each project has posted its own summary." A clean run,
  which posts nothing under `silentWhenClean`, still creates its first summary, with the
  note and no review, when such a bare-marker summary is on the PR. Once the project has
  its own summary, every run updates it in place, the note is dropped, and a clean run
  posts nothing else.
- Delete an older bare-marker summary by hand once each project has posted its own.
- A run of an older release on the same PR does not recognise the new markers: it posts
  (or updates) its own bare-marker summary.

`--post` targets **GitHub** PRs (it reads `GITHUB_TOKEN` /
`GITHUB_REPOSITORY` and posts via the GitHub API). On other platforms (e.g. GitLab),
run with `--json`/`--output` and post the verdict using that platform's own API —
native GitLab posting is not yet built in.

The summary comment is updated in place only if the token's own account posted it.
For a personal access token, the account is the `/user` login. For Actions' own
`GITHUB_TOKEN`, it is `github-actions[bot]`. A GitHub App installation token cannot
read `/user`, so set `ALTIMATE_REVIEW_BOT_LOGIN` to the app's bot login (for example
`my-app[bot]`). Without it, outside Actions, each run posts a new summary comment
rather than risk editing another bot's comment. Inside Actions, an App token without
the variable is first treated as `github-actions[bot]`, then as the author of the
summary the run writes: it never finds the summary it posted earlier, so it adds a
new one on every run (a clean run too, rather than leave an older summary standing;
for a subproject that includes another account's bare-marker summary, and the new
summary then carries the older-summary note), but it recognises its own inline
comments and does not post them again. If the PR already has a
`github-actions[bot]` summary keyed to the same project, it updates that one. A
request for changes carrying this tool's marker from another account keeps a clean
run from being silent, and the summary says it may still be in place. Set
`ALTIMATE_REVIEW_BOT_LOGIN` whenever the review posts with an App token.

### AI lane defaults, cost and opt-ins

With a model configured, the advisory lane runs with these parts. The lane is
advisory: it never blocks, never changes the exit code, and an AI failure never
holds back approval. An AI finding that is shown does make the verdict COMMENT
instead of APPROVE (as any shown finding does); it never makes it REQUEST_CHANGES.

| Part | Switch (`ai:` key / env variable) | Before this release | Now |
|------|-----------------------------------|---------------------|-----|
| Coverage: per-kind quotas, hunk excerpts | `coverage` / `ALTIMATE_REVIEW_AI_COVERAGE` | off (20-file cap) | **on** |
| Focused batches of related files | `focused` / `ALTIMATE_REVIEW_AI_FOCUSED` | off (one call) | **on** |
| Manifest context cards | `contextCard` / `ALTIMATE_REVIEW_AI_CONTEXT_CARD` | off | **on** (needs a manifest) |
| dbt-grounded verifier | `verify` / `ALTIMATE_REVIEW_AI_VERIFY` | off | **on** |
| Other project files (analyses, other `.sql`/`.yml`/`.yaml` in the project) | `otherFiles` / `ALTIMATE_REVIEW_AI_OTHER_FILES` | off | off (opt-in) |
| Changed `.py` files, inside or outside the project | `pythonFiles` / `ALTIMATE_REVIEW_AI_PYTHON_FILES` | off | off (opt-in) |
| Team conventions from the repository's review-instruction files ([below](#team-conventions)) | `conventions` / `ALTIMATE_REVIEW_AI_CONVENTIONS` | off | **on** |
| Not-posted rule list on files the AI lane reviewed ([below](#fewer-low-value-rule-comments)) | `rulesOff` / `ALTIMATE_REVIEW_RULES_OFF` | off | **on** |
| Rule verifier over the rule findings ([below](#fewer-low-value-rule-comments)); needs `verify` | `verifyRules` / `ALTIMATE_REVIEW_AI_VERIFY_RULES` | off | **on** |

Turn a part off (or an opt-in on) in the base branch's `.altimate/review.yml`, for
example `ai: { verify: false, pythonFiles: true }`, or with its env variable in
the CI workflow, which wins over the config. A value is on for `1`, `true`, `on`
or `yes` and off for `0`, `false`, `off` or `no` (any case); an empty env value
counts as unset. **Any other value means off**, with one warning line in the job
log that names the variable or key but not its value, for example
`ALTIMATE_REVIEW_AI_VERIFY has an unrecognised value, so it is off`. A value of
another type under `ai:` (a number) fails the config load. The other boolean env
variables (`ALTIMATE_REVIEW_AI_DRYRUN`, `ALTIMATE_REVIEW_AI_TEST_GAP`,
`ALTIMATE_REVIEW_AI_GRAPH`, `ALTIMATE_REVIEW_AI_VERIFY_DROP_NITS`,
`ALTIMATE_REVIEW_AI_VERIFY_KEEP_LOCAL`) read the same values, with one exception:
an unrecognised `ALTIMATE_REVIEW_AI_DRYRUN` value fails safe and means **on** (a
dry run, no model call). `ai: false` (or
`ai: { enabled: false }`, or `--no-ai`) turns the whole lane off.

**Cost per PR** with the defaults, measured with a stub model that returns one
finding per file (the core keeps at most 8 per call; models-only PRs):

| Changed files sent | Finder calls | AI findings | Verifier batches | Verifier calls (answer at once / most) | Characters sent to the finder |
|--------------------|--------------|-------------|------------------|----------------------------------------|-------------------------------|
| 1 | 1 | 1 | 1 | 1 / 4 | 1.6k |
| 7 | 2 | 7 | 1 | 1 / 4 | 11k |
| 20 | 4 | 20 | 3 | 3 / 12 | 32k |
| 50 | 4 (30 files sent, quotas) | 26 | 4 | 4 / 16 | 47k |

Before this release the same PRs made one finder call and no verifier call. A
verifier batch holds up to 8 findings and makes at most 4 model calls (3 tool
rounds and a forced answer) within a 12,000-token budget. **Worst-case wall
clock:** each finder call waits up to 60 s plus 1 s per 2,000 characters (at most
5 minutes), two calls at a time; the verifier has one timer of the same shape;
and the whole lane, finder and verifier, stops at
`ALTIMATE_REVIEW_AI_LANE_TIMEOUT_MS` (default 15 minutes), also when a provider
ignores the abort. Past it the files the AI did not review are named in the
comment's AI line (and marked `failed` in `ai.input`), and the review continues;
the gate result is the same as without the AI lane.
`--all-projects` runs each project's lane in turn within one overall budget;
when it can no longer cover a lane, the remaining projects run with the AI lane
off and their deterministic review still runs.

**Opt-in Python and other files.** With `pythonFiles` or `otherFiles` on, those
files are sent masked more strictly than dbt files (every value after a key
named like `key`, `secret`, `token`, `password`, `pwd` or `credential`, and every
credential-shaped word of 20 or more characters, are replaced), and new side
only: the added and context lines of the diff and the head content, never the
removed lines, so a PR that removes a leaked secret does not send it. CI and
deployment files (`.github/`, `.gitlab/`, `.circleci/`, `.buildkite/`,
`.gitlab-ci.yml`, `bitbucket-pipelines.yml`, `azure-pipelines.yml`,
`docker-compose*`, `compose.yml`), env files (`.env*`) and credential-named files
are never sent, and nor is a file holding a private key. The verifier's tools
never read these files; their findings carry only the masked hunk the finder saw.
Only `.py` files go under `pythonFiles`, and only `.sql`, `.yml` and `.yaml` files
inside the dbt project under `otherFiles`; shell scripts, notebooks and CSV files
outside `seeds/` are never sent. Outside-project `.py` files the lane reviewed
are not listed as "not reviewed", but still count in `scope.outOfScopeFiles`
(files outside the project no deterministic check covers) and are listed in
`scope.aiReviewedOutside`; telemetry reports them as `ai_reviewed_outside_files`
next to an unchanged `out_of_scope_files`. A file in a call that failed, or a
refusal, prose or cut-off answer, stays in "Not reviewed".

`ALTIMATE_REVIEW_AI_SYSTEM_PROMPT_FILE=<file>` (operators only) replaces the
finder's system prompt. The path must be absolute and outside the repository
checkout (for example under `$RUNNER_TEMP`); a file inside the reviewed
repository or the current directory's git work tree (or any work tree around
them), a symlink to one, or a path whose resolution passes through a symlink
inside one (also from an outside alias) is refused, since a PR could change it,
and so is any file when neither resolves to a work tree. A refused, missing or
empty file fails the lane: the comment and the envelope say *the system-prompt
file named by ALTIMATE_REVIEW_AI_SYSTEM_PROMPT_FILE could not be used*, and the
reason (with the work tree found) goes to the job log only. Note that a home
directory that is itself a git repository (dotfiles kept in git) is such a work
tree, so files anywhere under it are refused.

### AI verifier (on by default)

The AI verifier is a second model pass over the advisory lane's own findings. It
tries to refute each one with dbt evidence: compiled SQL, the manifest DAG,
column lineage and a project search. A fixed triage table then keeps a finding,
moves it to the summary, or discards it. It never adds findings, never raises a
severity and never sees or changes the engine's findings, so **it never changes
the verdict**. It is on by default; `ai: { verify: false }` or
`ALTIMATE_REVIEW_AI_VERIFY=0` turns it off.

From altimate-code 0.12.14 (altimate-core 0.10.0), the finder's prompt asks for every defect,
small ones included, because the verifier filters them. When the verifier is off
(`ai: { verify: false }` or `ALTIMATE_REVIEW_AI_VERIFY=0`), that request would post
unfiltered comments, so the finder is instead asked for the defects it is
confident about. A prompt you supply with
`ALTIMATE_REVIEW_AI_SYSTEM_PROMPT_FILE` is not changed by this swap: if it says a
verifier checks each comment and you turn the verifier off, remove that sentence
yourself.

If the AI comments are more than your team wants, keep the verifier on, raise
`inlineSeverityFloor` (see [Posting policy](#posting-policy-rules-and-posting))
so lower severities stay in the summary, or turn the lane off with
`ai: { enabled: false }` or `--no-ai`. None of these lets an AI finding block a
PR, but with the lane off a run whose only findings were AI ones can approve
instead of commenting.

What its tools can read:

- the dbt files the AI lane was given, plus their manifest parents and direct
  children inside the project's dbt directories. No other changed file,
  nothing outside the dbt project, and never seed data: no tool reads a seed or
  any `.csv` file (changed or a parent), and a seed finding's batch carries the
  finder's seed excerpt (the CSV header and row counts, no data row) instead of its diff;
- the head side (never the old side) of test files the PR changes inside the dbt
  project and named like tests (`tests/`, `test/`, `integration_tests/`,
  `test_*.py`, `*_test.*`, `*.spec.*`), so a test-coverage finding can be checked:
  `.sql`, `.yml` and `.yaml` files only, and a `.py` test only when `pythonFiles`
  is on (masked as strictly as other opt-in files); never data files or scripts.
  A batch with such a finding lists their paths;
- the old side only of dbt models, macros, tests, snapshots and yml files;
- for project search, tracked `.sql`, `.yml`, `.yaml` and `.md` files under the
  dbt model, macro, snapshot, test and seed directories (not analyses; `.py` only
  under model directories). A glob is matched by the tool and never reaches
  another directory;
- never an opt-in Python or other file, and never any other changed file such as
  a CI workflow, a shell script, a notebook or a CSV outside `seeds/`, also when
  the dbt project sits in a subdirectory;
- the base-commit text of the team convention files the finder was given, by
  exact path (see [Team conventions](#team-conventions)), never the PR's version;
- never a file the AI lane withholds (see *Never sent* below): a credential name
  on the new or the old path, a symlink or a file under one (working tree or
  head commit), or a file holding a private key; nor its compiled SQL, its
  model's config, columns or downstream models. A project search leaves out a
  whole file that holds a private key, not just the matching line.

Every tool result is masked before it is sent: URL userinfo and credential-shaped
values (`password: …`, `token=…`) are replaced. The diff hunks in its prompt are
masked for supporting files (macros, yml, tests), as the finder masks them;
model SQL is sent as the finder sends it. The evidence text the model writes is
masked and cut to one line of at most 240 characters; it is kept in the envelope
(`evidence.result.verification`) and never added to a posted finding: the comment
carries only the verifier's fixed note with its counts.

A finding the verifier did not review, because it failed, skipped the finding, timed
out or ran out of budget, moves to the summary and is never posted inline
(fail-open). With `ALTIMATE_REVIEW_AI_VERIFY_FAIL=closed` it is discarded instead. An answer with no parseable verdicts is an error,
never a clean result. The whole AI lane (finder and verifier) has one deadline,
`ALTIMATE_REVIEW_AI_LANE_TIMEOUT_MS` (default 15 minutes). Past it the files the
AI did not review are named in the comment's AI line and the review continues. The PR comment carries
one line on what the verifier did, for example *Advisory AI verifier timed out: 0
AI finding(s) discarded, 2 moved to the summary; none of these were reviewed.* (with
`ALTIMATE_REVIEW_AI_VERIFY_FAIL=closed`: *2 AI finding(s) discarded, 0 moved to the summary;
none of these were reviewed.*). The findings without a verdict are a part of those two
counts, not a third group. When only some verifier batches failed, the line says
*checked part of the AI findings* instead of *checked the AI findings*.
A replay (`ALTIMATE_REVIEW_AI_REPLAY`) that cannot resolve a verifier model says
*was skipped (no usable model)*. Whether an AI finding was checked is decided per
finding: every finding the verifier returns carries its verification record, one
without a verdict included. When the AI lane produced findings and none of them was
checked (the verifier is off), the line is *Advisory AI findings were not checked by the
verifier (it is off).* With `--all-projects`, where `verify` can be off in one project
only, the findings that never reached a verifier are counted after the verifier's line
when there is one: *2 AI finding(s) were not checked by the verifier (it is off for their
project).* The line is fixed text; error details go to the job log only.

### Fewer low-value rule comments

Two parts of the AI lane cut rule comments that were rarely worth reading. **Neither
changes the verdict, the summary's severity counts or the exit code:** a hidden
finding still counts exactly as it would if it were posted.

**The not-posted list.** 19 rule types whose findings were almost never real
defects when judged on replayed public dbt PRs, with the AI lane reviewing the
same PRs, are not posted on a file the AI lane reviewed whole (sent in a call
that answered, not cut to fit its input; a file sent cut is named in the
comment). On any other file, or when the lane is off, skipped or failed, they are
posted as before. The list holds no engine rule and no rule the `summary` tier
keeps because it produced a real catch; **engine PII findings are always
shown**. The one PII rule on it is the catalog's `select-pii-columns` name match,
which fired on nearly every input with no true positive. A listed finding is hidden like a rule set to `off` (see
[Posting policy](#posting-policy-rules-and-posting)) and listed in the signed
envelope; unlike `off`, every hidden finding, a suggestion too, still counts in
the verdict and the severity counts. The list applied to a run
is in the envelope under `ai.notPosted.rules` (`altimate review --json`); the
shipped list is `NOISY_RULES_OFF` in `src/altimate/review/rules-off.ts`.

- `ai: { rulesOff: false }` in the base branch's `.altimate/review.yml`, or
  `ALTIMATE_REVIEW_RULES_OFF=0`, turns the list off; the switch takes the same
  values as the other switches (any other value means off).
- `ai: { rulesOn: [rule-catalog:full-outer-join] }` posts single rule types again.
  Both settings are read from the base branch, so a PR cannot change them for
  itself.
- `ALTIMATE_REVIEW_RULES_OFF_FILE=<absolute path>` (operators only) replaces the
  list with a JSON list of rule ids. The file must be outside every repository
  checkout, like `ALTIMATE_REVIEW_AI_SYSTEM_PROMPT_FILE`. A file that cannot be
  used (inside a checkout, missing, not a JSON list of strings) hides nothing:
  every rule finding is posted, the comment says *the not-posted rule list file
  could not be used; every rule finding is posted*, and the reason goes to the job
  log only.

**The rule verifier.** After the AI lane answered, the pattern-rule (`catalog`)
findings the review would post go to the AI verifier, which tries to refute each
one. A finding is hidden **only** when the verifier refutes it with evidence that
cites a tool whose call in the same batch returned a result about that finding:
`read_file`, `compiled_sql`, `equivalence` or `grain` on its file (the full
repository path, or the path relative to the dbt project), `model_columns`,
`model_config`, `downstream` or `column_reach` on its model by exact name, or a
`grep_project` hit in its file. A bare file name, or a search whose hits are in
other files, does not count; nor does the PR description.
Confirmed, unverifiable, no verdict, a refutation without evidence, a batch that
made no tool call, a failed, garbage or timed-out answer: the finding is posted as
before. Engine findings, critical findings and AI findings are never sent and
never hidden. `ai: { verifyRules: false }` (or
`ALTIMATE_REVIEW_AI_VERIFY_RULES=0`, or `verify: false`) turns it off.

- **What is posted from the model:** AI finding titles and bodies, and the
  verifier's list of dropped findings, are masked like supporting files before
  they are posted or signed; a suggested replacement that masking would change
  is dropped. A context card that cannot be built is a note in the comment.
- **What it sends** to the AI provider: the PR title, each finding's title and
  body (masked like supporting files), file,
  line, category and severity, and the diff hunk around it (model SQL as the
  finder sends it). Findings on a file whose name can hold credentials, or whose
  diff or content holds a private key, are never sent. It has the same file
  tools and allowlist as the AI verifier (see above), and its tool results are
  masked the same way.
- **Ceiling and budget:** at most 40 rule findings per review
  (`ALTIMATE_REVIEW_AI_VERIFY_RULES_MAX_FINDINGS`), warnings first, in batches of
  8 within the verifier's 12,000-token budget split over the batches. A batch the
  budget leaves without a tool round is not sent at all (its answer could not
  hide anything), so with the default budget the verifier acts on PRs with at
  most 8 rule findings, and on a small last batch. Findings not sent are posted
  unverified.
- **Cost**, measured with a stub model: 1 rule finding: 1 call (at most 4: three
  tool rounds and an answer); 10: 1 call (the batch of 2; the batch of 8 is not
  sent; at most 4); 50: no call (40 sent to the ceiling, five batches, none with
  a tool round).
- **Deadline:** it is a second provider call after the finder and runs until the
  AI lane's deadline (`ALTIMATE_REVIEW_AI_LANE_TIMEOUT_MS`) plus the lane's
  60-second guard, also when a provider ignores the abort; past it the findings
  are posted as if it were off.
- **Fail-open:** if it fails or times out, every rule finding is posted and the
  comment says *The rule verifier failed* (or *timed out*) *; rule findings are
  shown unverified.* When it was not run (the AI review did not answer), it says
  *The rule verifier did not run; rule findings are shown unverified.* When it ran, one line says how many findings it was given and
  sent, and how many it hid, posted and left without a verdict. Error details go
  to the job log only. Its record is in the envelope under `ai.ruleVerifier`; the
  evidence text it wrote is masked, cut to 240 characters and inert.

**What the comment shows.** Every hidden finding (rule, file, line, reason:
`rule_off`, `not_posted` or `refuted`) is listed in the signed envelope's
`withheld` field. In the comment, hidden findings that count toward the verdict
are named by rule and `file:line` in a banner (up to 50 locations, the rest
counted), also when a critical finding is shown next to them, so fixing that one
is not the first time the author hears of the rest. The others are counted per
rule in one line per reason.

### AI input coverage, context cards and dry run

These switches change what the advisory lane sends; coverage and context cards
are on by default (see [AI lane defaults](#ai-lane-defaults-cost-and-opt-ins)).
The lane is advisory either way: it never blocks (a shown AI finding makes an
approval a COMMENT, see above).

| Variable | Default | Effect |
|----------|---------|--------|
| `ALTIMATE_REVIEW_AI_COVERAGE` | on | Per-kind file quotas instead of the 20-file cap; long diffs sent as whole hunks and long files as windows around the changed lines, instead of a cut head |
| `ALTIMATE_REVIEW_AI_QUOTA_MODEL` | `12` | Coverage: models, Python models and snapshots sent |
| `ALTIMATE_REVIEW_AI_QUOTA_MACRO` | `8` | Coverage: macros sent |
| `ALTIMATE_REVIEW_AI_QUOTA_TEST` | `4` | Coverage: singular data tests sent |
| `ALTIMATE_REVIEW_AI_QUOTA_YML` | `6` | Coverage: schema/source yml, project config and seeds sent |
| `ALTIMATE_REVIEW_AI_COVERAGE_DIFF_CHARS` | `16000` | Coverage: characters of one file's diff section |
| `ALTIMATE_REVIEW_AI_QUOTA_OTHER` | `8` | Coverage with `otherFiles` on: other and analysis files sent |
| `ALTIMATE_REVIEW_AI_QUOTA_PYTHON` | `6` | Coverage with `pythonFiles` on: Python files sent |
| `ALTIMATE_REVIEW_AI_CONTEXT_CARD` | on | Adds a short block of dbt manifest facts to each file sent (needs a manifest) |
| `ALTIMATE_REVIEW_AI_DRYRUN=1` | off | Plans the input and records it in the envelope (`ai.input`) without calling a model; an unrecognised value also means a dry run |

Under coverage, quota a kind leaves unused goes to the other kinds, up to the sum
of the quotas (30 files by default), and a quota of `0` turns that kind off. Within a kind, the files
with the most changed lines go first; lines that change only whitespace do not
count. Calls hold up to 120,000 characters each (`ALTIMATE_REVIEW_AI_BATCH_CHARS`
overrides it). Files left out are listed in `ai.unsent` and in one line of the
comment. A file the deterministic checks also skip (a seed, for example) stays in
"Not reviewed".

A context card is built only for the files that are sent. For a model, snapshot
or seed it lists the materialization, `unique_key`, incremental strategy,
`partition_by` and `cluster_by` (only `field`, `data_type`, `granularity` and
numeric range bounds), contract enforcement, parents, children, exposures, up to
25 declared columns with their types and test names, and sibling models. For a
macro it lists callers and adapter variants (name and file path). For a yml file
or singular test it lists the cards of the models it declares or tests. A model
gets a card only when its own file (the manifest's `original_file_path`) passes
the same screen as a sent file: not withheld, not excluded by `exclude` globs,
no credential name in any directory, not a symlink, no key material, and its
text read successfully; such a model is not named in another card's parents,
children, siblings or callers either, and neither is a name the manifest cannot
resolve to a file (a source resolves to the yml that declares it). A macro
variant is listed only when the file the manifest gives for it passes the
screen; a variant without a file is left out. A card whose text holds key
material is not sent. A call
carries at most 6,000 characters of cards, or 400 per file in the call if that
is more. A card left out for that budget is marked `cardOmitted` in `ai.input`,
and the comment counts such cards. A card that cannot be built is left out; the
error goes to the job log, and it is never an engine error of the review. Without
a model nothing is sent and the envelope carries no input record, so a run with no
model configured is the same with cards on or off.

With coverage, cards or dry run on, the envelope records one entry per file sent
(`ai.input`): its kind, characters, hunks sent and total, whether anything was
cut, whether it had a card, and how many seed rows were left out.

### Focused AI batches and the test-gap instruction

| Variable | Default | Effect |
|----------|---------|--------|
| `ALTIMATE_REVIEW_AI_FOCUSED` | on | Reviews related files together in several smaller calls instead of one call |
| `ALTIMATE_REVIEW_AI_FOCUS_MIN_FILES` | `7` | Focused: split only when at least this many files are sent |
| `ALTIMATE_REVIEW_AI_FOCUS_BATCH_FILES` | `5` | Focused: files per call |
| `ALTIMATE_REVIEW_AI_FOCUS_MAX_BATCHES` | `4` | Focused: most calls |
| `ALTIMATE_REVIEW_AI_TEST_GAP=1` | off | Asks the model to check each changed macro, materialization or generic test for a test in the PR that runs its new behaviour, and appends the PR's other changed paths to each call |

The test-gap instruction follows the core prompt's missing-test rule; it does not
override it. When no test in the PR runs a changed definition's new behaviour, the
model reports a `test_coverage` comment only if it can name a specific defect in
the PR that such a test would have caught, and the comment names that defect and
the case to test. An untested change with no named defect gets no comment. The
instruction carries this condition itself, so it also holds when
`ALTIMATE_REVIEW_AI_SYSTEM_PROMPT_FILE` replaces the core prompt and the
instruction is appended to that file's prompt.

Focused mode groups the files that are sent (the 20-file cap, or the quotas under
coverage) by what links them: a macro with its adapter variants and the files
that dispatch to it, a model with the tests and yml that `ref()` or declare it,
and otherwise files in one directory. Groups larger than `ALTIMATE_REVIEW_AI_FOCUS_BATCH_FILES`
are split, and the groups are packed into calls of at most that many files. With
more groups than `ALTIMATE_REVIEW_AI_FOCUS_MAX_BATCHES` calls allow, they are
balanced by size into that many calls. Each file is in exactly one call. Only the
per-call size limit (`ALTIMATE_REVIEW_AI_BATCH_CHARS`, set under coverage) can make
more calls than the maximum, and never more calls than files. A file larger than
the per-file limit is cut, not split. Two calls run at a time, and every call, the
verifier included, stops at the lane deadline (`ALTIMATE_REVIEW_AI_LANE_TIMEOUT_MS`);
no call starts after it. Each call carries the PR title and description (capped as
below), the grounding for its own files, and the paths and kinds of up to 40 other
files in the PR, which it is told not to comment on. Finding ids include the line
and do not depend on how the files were split.

A call fails when the request fails, times out, or the answer is not usable. An
answer is usable only when it is exactly an empty JSON array (`[]`, also inside a
code fence or after a `<think>` block) or at least one of its findings names a
file of that call; prose (even with a `[1]` in it), a refusal, a cut-off answer,
another JSON shape, paths that do not match the call's files (such as paths
relative to the dbt project in a monorepo) or findings that were all dropped are
failures, and the not-posted rule list does not apply to those files. The core
parser keeps at most 8 findings per call; when an answer held more, the envelope
sets `ai.capped` and the comment says the rest were dropped. A usable answer may
also hold findings on files outside its call: those are dropped, counted in
`ai.foreignDropped` and noted in the comment; the answer stays usable. When the
whole lane stops at its outer deadline (a provider that ignores the inner one),
`ai.unreviewed` lists every file the lane was given. When some calls fail and others answer,
the lane is still `ok`; the envelope sets `ai.failedCalls` and lists the failed
calls' files in `ai.unreviewed` (and `failed: true` on their `ai.input` entries),
and those files stay in "Not reviewed" unless a deterministic check covered them.
The comment says, for example: *Advisory AI review partly failed: 1 of 4 calls
failed: the model request failed. See the job log for details. The advisory AI did
not review 5 file(s): `models/a.sql`, … +1 more.* When every call fails, the lane
is `error` (or `timeout`), `ai.unreviewed` lists every file it was given, and the
comment names them the same way. Error text goes to the job log only.

The paths these switches add to a prompt (other files in a focused call, the
test-gap list of up to 40 changed paths) are file names only: exclude globs and
credential-named files are left out, and each path is one line with control
characters removed.

**What is sent to the AI provider:**

| Content | Defaults (coverage, focused, cards, verifier on) | Coverage off | Masked |
|---------|---------------------------------------------------|--------------|--------|
| PR title (200 chars) and description (1,500 chars) | yes | yes | no |
| The engine's findings (grounding) | yes | yes | no |
| Model SQL (diff and compiled or raw SQL) | quota, hunks and windows | 20 files, 6,000 chars per section | no |
| Macros, tests, snapshots, yml, `packages.yml`, `dbt_project.yml` | quota | within the 20-file cap | yes |
| Seeds | CSV header and row counts; no data row, added or removed | same | yes |
| Manifest metadata (cards) | names, types, test names, config fields | same | yes |
| The verifier's prompt and tool results | the AI findings, their diff hunks, and what its tools read (dbt files only, see above) | same | yes, except model SQL |
| The rule verifier's prompt and tool results | pattern-rule finding titles and bodies, their diff hunks, the PR title, and what its tools read (same allowlist) | same | yes, except model SQL hunks |
| Analyses and other project `.sql`/`.yml`/`.yaml` | **no** (opt-in `otherFiles`: new side only; never a team convention file such as `.coderabbit.yaml` or a `.cursor/rules` file, which is read from the base only) | no | yes, stricter |
| `.py` files, in or outside the project | **no** (opt-in `pythonFiles`: new side only) | no | yes, stricter |
| CI, compose and env files, shell scripts, notebooks, CSV outside `seeds/` | never | never | — |
| Unchanged parent files (`ALTIMATE_REVIEW_AI_GRAPH=1`) | up to 8,000 chars each; a seed as its header and row count only | same | yes, except model SQL |
| Paths of other changed files (focused, test gap) | up to 40 per call | same | names only |
| Team conventions (base-commit text of the review-instruction files) | up to 3,000 chars per call | same | yes |

Masking is best-effort. It replaces exactly these shapes: URL userinfo
(`https://user:pass@…`, `https://token@…`); a value after one of the key words
`password`, `passwd`, `secret`, `token`, `api_key`/`api-key`/`apikey`,
`auth_token`, `access_token`, `authorization` followed by `:` or `=` (also quoted
JSON keys); `_auth`, `_authToken` and `_password` assignments; the word after
`Bearer`, `Basic` or `token`, and the rest of an `Authorization:` line; tokens with
the prefixes `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`, `glpat-`,
`npm_`, `sk-` and `xoxb-`/`xoxa-`/`xoxp-`/`xoxr-`/`xoxs-`; hex strings of 32 or
more characters and base64-like strings of 40 or more; a value after a key whose
name contains `secret`, `credential(s)`, `access_key`, `access_key_id`,
`private_key`, `api_key`/`apikey` or `password`/`passwd`, also inside a longer
name (`aws_secret_access_key: …`, `client_secret = …`), never a dbt key such as
`unique_key`; and AWS key ids (`AKIA…`, `ASIA…`). It does not recognise other
shapes: a Stripe key (`sk_live_…`), a key word followed by a space instead of
`:`/`=` (`key X`, `secret X`), a word such as `key:` that is not in the list, or
any shorter opaque string literal. Opt-in
files (`otherFiles`, `pythonFiles`) are masked more strictly: also the value after
any word ending in `key`, `secret`, `token`, `password`, `pwd` or `credential`
followed by `:` or `=`, and any word of 20 or more characters that has a digit
and either both letter cases or a `+`, `/` or `=`.

**Never sent:** one decision covers every lane, related file, verifier tool and
replay. Withheld: a credential-named file, by its new or its old (renamed-from)
path (any yml name holding `profiles`, `.env*`, `*.pem`, `*.key`, `id_rsa*`,
`.netrc`, `.pgpass`, and a file or directory named `secret(s)` or
`credential(s)`, alone or joined to other words by `.`, `_` or `-`); a file
that is a symlink or sits under a symlinked directory, in a working-tree review
(its content could be another file's, such as a `profiles.yml` a CI step
writes) and in a review of a commit (`--head`: a symlink recorded in the
commit, whose compiled SQL dbt built by following it); and any file, model SQL
included, whose diff or content holds a private or service-account key. The screen fails
closed: a file whose symlink check fails or answers anything but "no", or whose
head read fails or returns nothing, is withheld too (`not_screened`), diff
included. Only a side that is absent on purpose (a deleted file's head, a seed's
rows) is not read. A withheld file's compiled SQL is
not sent either. Each withheld changed file (and, with
`ALTIMATE_REVIEW_AI_GRAPH=1`, each withheld parent) is listed in the comment
with its reason (*a symlink*, *a credential file name*, *key material in the
file*, *could not be screened (read or link check failed)*) and in the
envelope (`ai.notSent`, `ai.notSentReasons`); the
deterministic checks still read them. Also never sent: the other rows of a
changed seed, git metadata (commit messages, authors) and error text. A model's
compiled SQL is sent as dbt wrote it: a value `env_var()` resolved at compile
time is in it, unmasked like the rest of model SQL. An unchanged seed that a changed model reads is
sent as its CSV header and row count only when `ALTIMATE_REVIEW_AI_GRAPH=1` is
set; its rows are never sent.

**By model name.** A verifier tool that takes a model name (`model_columns`,
`model_config`, `downstream`, `column_reach`) resolves it to every file the
manifest gives that name (`original_file_path`, versioned models included:
`orders` and `orders_v2` are the same model) and answers only when each file
passes the same screen as a path tool: inside the verifier's allowlist, not
withheld, not excluded, no credential name in any directory, not a symlink, no
key material, and text that was read (an absent or failed read refuses). A name
the manifest lookup cannot resolve to files (no lookup, a failed one, or no
file) is refused. A source's columns need its yml to pass too. Path tools
screen the text of every side they read the same way, and project search
leaves out a file whose link check or read fails. The rule verifier sends only
findings on a file the lane's screen passed. `model_config`
returns only how the model builds (`materialized`, `unique_key`,
`incremental_strategy`, `on_schema_change`, `partition_by`, `cluster_by`, `sort`,
`dist`, the snapshot `strategy`, `check_cols`, `updated_at`, `full_refresh`,
`enabled`, `contract.enforced`): never hooks, `meta`, `grants` or vars.
`downstream` and `column_reach` name only the models that pass the screen and
count the others. No tool result that holds key material is sent. The
`exclude` globs apply to every tool, project search, related file and card, as
they do to the changed files.

### Team conventions

The finder is given the repository's own review instructions as *team
conventions*. They are read from the files other coding assistants and review
tools use, by those tools' file names, which is why those names appear here. The
switch is `conventions` under `ai:` in `.altimate/review.yml` or
`ALTIMATE_REVIEW_AI_CONVENTIONS`, on by default; it follows the same parsing rule
as every `ALTIMATE_REVIEW_AI_*` switch (`0`/`false`/`off`/`no` turns it off, and
an unrecognised value means off). The lane is advisory either way: conventions
never change the verdict, and no deterministic rule reads them.

**Which files, and from where.** Every file is read from the merge-base commit
(the base of the review), never from the PR: a PR that adds or edits one of these
files is reviewed under the base version, and a file the PR adds is not read.
Only these paths are probed, by exact name; nothing else in the repository is
listed or read:

- at the repository root and in every directory above a file the review covers:
  `.altimate/review.md` (else `.altimate/REVIEW.md`), `REVIEW.md`, `AGENTS.md`,
  `CLAUDE.md`, `.claude/CLAUDE.md`, and the `.cursor/rules/` folder (its `.mdc`
  files, also in subfolders; a rule applies when it has `globs` or
  `alwaysApply: true`, and its globs are relative to the folder holding
  `.cursor/`). So a dbt project in a subdirectory can keep its own
  `.altimate/review.md` next to its `.altimate/review.yml`, and a nested
  `CLAUDE.md` applies to the files under it only;
- at the root only: `.coderabbit.yaml` (else `.coderabbit.yml`;
  `reviews.path_instructions`, one convention per entry scoped by its glob, and
  `tone_instructions`), `.cursorrules`, `.github/copilot-instructions.md`, and
  the first of `CONTRIBUTING.md`, `.github/CONTRIBUTING.md` and
  `docs/CONTRIBUTING.md`, cut to its sections whose heading names dbt, models,
  SQL, tests, yml, naming, macros or incremental models.

A file that is a symlink at the base commit is skipped, and so is a file that
holds a private key or a service-account key: it is never sent. `--all-projects`
resolves the conventions for each project from that project's own files.

**What is sent.** The conventions that apply to a call's files go with that
call, most specific first (a nested file or a narrow glob before a root file):
up to 3,000 characters per call. Each file is cut to 4,000 characters (each
`path_instructions` entry too), the `CONTRIBUTING.md` sections to 1,500, and all
conventions together to 40,000. A glob that expands past 64 brace alternatives,
or conventions past 1,024 globs in all, are not used, and choosing the conventions
for one call stops after one second. The text is masked before
it is sent, like every other supporting file (credentials in URLs and
credential-shaped values such as `password:` or `token:`). The masking is
best-effort: a token shape it does not know is sent as written, so keep
credentials out of these files. The verifier can read a convention file's
base-commit text (masked), by its exact path; this does not widen what else it
may read.

**What is recorded.** The envelope lists each convention file under
`ai.conventions` (path, source, scope, globs, characters, whether it was cut),
never its text. A file that was dropped is listed with `skipped` and a reason:
`symlink`, `key_material`, `invalid_yaml` (a `.coderabbit.yaml` that does not
parse), `unreadable`, `over_total_cap` or `glob_too_complex`; the job log has
one line for each dropped or cut file, naming the file and the reason.

**A failure never fails the review.** When the conventions cannot be loaded (a
git error, or more than 20 seconds), the job log says *the team conventions
could not be loaded; the AI review runs without them*, with the detail, and the
review runs without conventions: the verdict, the findings of the deterministic
checks and the exit code are those of a run with the switch off.

**Grouping.** When AI findings cite the same convention for the same issue, with
the same text once names in backticks are set aside, on two or more files, they
are posted as one comment on the most severe of them, which ends with *The same
applies to:* and each other finding's `file:line`. A folded finding whose own
text differs (another column name, for example) is also listed in full in the
summary, and a finding with a suggestion is never folded. Folded findings stay in
the envelope with `groupedInto` set to the comment's finding id; grouping never
changes the verdict or the counts behind it.

## Configuration — `.altimate/review.yml`

Per-repo configuration, the analogue of an `AGENTS.md`. Tune the rubric, choose
reviewer lanes, and pick comment-vs-gate without forking:

```yaml
mode: comment                 # comment | gate
severityThreshold: suggestion
manifestPath: target/manifest.json
dialect: snowflake
# portability: true           # cross-engine advice. Unset: off once the engine is known
                              # (configured or detected). An explicit value applies even when
                              # the engine is unknown. A project with an adapter-specific macro
                              # variant (`postgres__x`) still gets advice on constructs that
                              # adapter lacks. Set true to see all of it.
reviewers: []                 # empty = risk-tier defaults; or pin lanes (sql_quality, lineage_breakage,
                              # semantic_change, contract_violation, pii_exposure, materialization,
                              # warehouse_cost, test_coverage, dbt_patterns, ai_review); any other
                              # name selects no lane and is ignored with a warning (idempotency
                              # checks run in dbt_patterns)
ai: true                      # the advisory AI lane; false turns it off. Or an object, all keys
                              # optional; an unknown key fails the load
                              # (see "AI reviewer lane" below):
# ai:
#   enabled: true
#   coverage: true            # per-kind file quotas and hunk excerpts instead of a 20-file cap
#   contextCard: true         # dbt manifest context with each changed model
#   focused: true             # related files reviewed together in a few calls on larger PRs
#   verify: true              # the dbt-grounded verifier over the AI comments
#   otherFiles: false         # opt-in: other/analysis files inside the project (.sql/.yml/.yaml)
#   pythonFiles: false        # opt-in: changed Python files, inside or outside the project
#   conventions: true         # the repository's review-instruction files, from the base branch
#   rulesOff: true            # 19 low-value rule types not posted on files the AI lane reviewed
#   rulesOn: []               # rule ids taken back out of that list
#   verifyRules: true         # hide a pattern-rule finding only when the verifier refutes it with a tool result
dataDiff:                     # OFF by default — see "Data-diff in CI" below
  enabled: false
  warehouse: ""               # connection name; empty = default connection
exclude:
  - models/legacy/**
riskTierPathTokens:           # OFF by default — see "Risk-tier path tokens" below
  finops: [preset:finops]     # promote any FinOps-named path to `full` tier
  pii: [ssn, email, phone]    # or supply your own case-insensitive tokens
allowForceTier: true          # set false in gate CI: --force-tier is then rejected
checkContractColumns: false   # opt-in: new columns missing from an enforced contract (CI that doesn't run `dbt build`)
incrementalSliceVars: []      # opt-in: vars that pick one slice per incremental run (e.g. [tenant])
consumerColumnLists: []       # OFF by default — see "Consumers outside dbt" below
rules:                        # per-rule posting tier: inline | summary | off (see "Posting policy")
  rule-catalog:large-in-list: summary
  "dbt-patterns:*": summary   # a `tool:*` glob; an exact id wins over a glob
posting:
  inlineBudget: 10            # inline comments per PR, counting ones already posted
  inlineSeverityFloor: warning # suggestions stay in the summary
  silentWhenClean: true       # a clean run posts nothing
rubric:
  blockOn: [lineage_breakage, contract_violation, pii_exposure, semantic_change]
  warningPatternThreshold: 3
  blockingRules: []           # catalog rule ids allowed to block (default: engine only)
  thresholds:
    warehouseCostMinRows: 1000000
  exclusions:
    allowSelectStarInStaging: true
    skipNonProdModels: true
```

### Which policy applies, and what can block

- **The base branch's `.altimate/review.yml` applies.** The file is read from the
  commit the PR branched from, so a PR cannot relax the rules it is reviewed
  under (switch to `comment` mode, drop a `blockOn` category, exclude its own
  paths). If the PR edits the file, the comment lists the changed settings; they
  take effect after merge. The applied policy's hash is signed into the envelope
  (`policy`). The action's `mode` and `severity_threshold` inputs (`--mode`,
  `--severity`) can only tighten a base policy: they cannot turn `mode: gate`
  into `comment` or raise its severity threshold. Other workflow steps are still
  PR-editable, so protect `.github/` with CODEOWNERS or branch rules.
- **Only the deterministic engine blocks.** Findings carry an `origin`:
  `engine` (AST, lineage, manifest, equivalence, data-diff), `catalog` (pattern
  rules) or `ai`. Only `engine` findings count toward REQUEST_CHANGES. A pattern
  rule you trust can be allowed to block by naming its id in
  `rubric.blockingRules`. One pattern finding blocks without being named: a
  highly sensitive PII column proven new when the base or the head cannot be
  compiled, so the engine has nothing to compare (see the **PII** bullet under
  "What the PR comment shows"). The advisory AI lane never blocks. Engine
  findings include the manifest checks (`dbt.manifest:*`): a column removed from
  a model with exposures or an enforced contract
  (`dbt.manifest:removed-columns-declared-consumers`) is a warning that counts
  toward the three-warning block like any other engine warning.
- **Upgrading a `gate` setup.** Before this policy, any critical finding in a
  `blockOn` category could block, including pattern rules such as the regex
  PII check. Now pattern-rule findings comment but don't block, except the one
  highly sensitive PII finding described in the previous bullet. To keep
  another pattern rule blocking, add its id to `rubric.blockingRules`.
- **An earlier request for changes stays until a maintainer dismisses it.**
  The review re-runs on each push and posts its own verdict; it never
  dismisses or replaces a review, its own included. While this tool's own
  latest decisive review on the PR is "changes requested" (a review by the
  token's own account that carries this tool's headline), every run posts or
  updates its summary, even a clean one under `silentWhenClean`, and says that
  the earlier request is still in place and that a maintainer can dismiss it
  once the findings are resolved; a clean, complete run adds that it found
  nothing blocking. A run that itself requests changes does not repeat it. In
  a repository with several dbt projects the request may come from another
  project's review, and the sentence says so. When the reviews cannot be read,
  the summary says an earlier request may still be in place, and the CLI says
  the earlier reviews could not be read. This changes only the summary, never
  the verdict, the review event or the exit code.

### Posting policy (`rules:` and `posting:`)

Both are read from the base branch, like the rest of the policy.

- **Every finding has a rule id** (`tool:rule`, for example
  `rule-catalog:large-in-list` or `altimate-core.structural-diff:join-key-regression`),
  shown in the verdict envelope. `rules:` sets a rule's tier: `inline` (an
  inline comment on the diff line), `summary` (the summary comment only) or
  `off` (not posted). Keys may be exact ids or `tool:*` globs; an exact id wins,
  then the longest glob, then the shipped defaults (from per-rule judging of
  replayed dbt PRs), then `summary`. A glob cannot turn off the engine checks
  for equivalence, lineage, impact, PII, contracts and data-diff; an exact id can.
- **`off` never removes a blocking finding from the verdict; a non-blocking
  finding that is `off` does not count toward COMMENT.** A finding that counts
  toward the verdict still does when its rule is `off`, and the summary says how
  many such findings there are and which rules. Other `off` findings are
  counted per rule in one summary line, so a run whose only findings are such
  `off` findings approves. The envelope's `withheld` field (signed)
  has the per-rule counts and lists every hidden finding (file, line, reason).
- **Join-key regression** (a changed join key, from the structural diff) is the
  one structural check that can block. It is on the `summary` tier by default:
  one line in the summary, no inline comment, and it blocks in `gate` mode.
- **Inline comments:** at most `inlineBudget` (default 10) per PR. Comments this
  tool already posted on the PR count, so findings over the budget are not
  posted on later pushes either; they are listed in full in the summary.
  Findings below `inlineSeverityFloor` (default `warning`, so suggestions) stay
  in the summary. The summary lists inline findings as one-line pointers once
  the inline review has landed; until then, and if it fails, they are listed in
  full. A failed summary update is reported. An inline comment GitHub marks
  outdated (a later commit moved its line) is posted again on the current line
  while the budget allows; the outdated comment still counts toward it. An AI
  finding posted as a reply in an earlier AI comment's thread counts toward the
  budget like a new comment.
  The "Not reviewed" list comes after the findings and gets the room they leave
  in the comment; the most severe finding is always shown. The summary never
  passes 60,000 characters: past that it is cut at a line and says how much was
  left out (the envelope keeps every finding).
- **Clean runs post nothing** by default (`silentWhenClean: true`): an
  approval with no findings, no lint-only banner and no coverage note adds no
  comment and no review; the CI check records the run. A summary from an
  earlier push is still updated, so it does not keep showing findings that are
  gone. An AI lane skipped on purpose (not part of the tier, `--no-ai`, no model
  configured) does not count as a coverage note. A run is never silent while
  an earlier request for changes from this tool may still stand (see above).

### Rule ids, severity and default tier

Every rule the review ships, with its severity and its default tier. `inline`
posts on the diff line (at or above `inlineSeverityFloor`), `summary` keeps it to
the summary comment, `off` does not post it (a verdict-eligible finding still
counts; a non-blocking one that is `off` does not count toward COMMENT, see above). "Not-posted list: yes" means the rule is also hidden on files
the advisory AI lane reviewed ([Fewer low-value rule comments](#fewer-low-value-rule-comments)).
Only engine-origin rules (`altimate-core.*`, `dbt.manifest:*`, `impact-analysis:*`,
`schema.detect-pii:*`, `data.diff:*`) count toward REQUEST_CHANGES by default.
Engine lint rules not listed here take the engine's severity and the `summary`
tier. `altimate-core.lexical:op-pg-regex-match` (`~`) is `off` by default only on
Postgres and Redshift, where the operator is valid; elsewhere it is an error and
is shown. The default tiers are `DEFAULT_RULE_TIERS` in
`src/altimate/review/rule-tiers.ts`; `rules:` overrides any of them.

Notes on a few rules:

- `altimate-core.check:validate`: with `catalog.json`, its columns decide
  whether a column exists. Without it (a schema built from the manifest), yml may
  document only some of a relation's columns, so a missing column is judged
  against each upstream model's output columns, read from its compiled SQL in the
  manifest (else its raw SQL), and is reported only when every relation the
  model reads has such a list. When the query reads any relation whose columns
  cannot be read from its SQL (a source, seed or snapshot, a `select *` over a
  table or source, a star macro such as `dbt_utils.star`, a SELECT list the
  parser cannot name, raw SQL where a Jinja tag sits in any SELECT list or
  wraps a CTE or join), or a model with no documented columns, even a typo
  against another, readable model is not reported: the model is listed as not
  fully verified (*column references were not checked*), as it is when that
  check stops on a type error over a column read from SQL (such columns have no
  type) before it reaches the columns. Its other errors (a column missing from
  `GROUP BY`, an ambiguous column, `UNION` arity, an unimplemented feature) are
  handled as from the first check. Generate `catalog.json` to have these
  checked. Planner
  errors that describe the query
  (a column missing from `GROUP BY`, `UNION` branches with different column
  counts, a type mismatch) are warnings, as before, including a type error over
  a yml column documented without `data_type` (the review types such a column
  as text; add `data_type` to avoid the warning). A feature the engine does not
  implement is an engine failure: it holds back approval and is not a finding.
- `dbt-project-rules:doc-block-missing` and
  `dbt-project-rules:dispatch-kwarg-not-in-variant`: when the repository search
  they need fails or times out, the file is listed as not fully verified, never
  read as clean.
- `dbt.manifest:left-join-key-not-unique`: silent when the joined rows are
  grouped back to the other side's grain (a date spine `LEFT JOIN` facts, then
  `GROUP BY` the spine, every aggregate reading a joined column) and when the PR
  only reformats or moves an existing join (same joined model, same keys). An
  aggregate over no column (`count(*)`, `sum(1)`) or one the check does not know
  (`stddev`, `countif`, …) counts the multiplied rows, so the rule still fires.
- `dbt-patterns:cross-join`: reads each added line on its own, as before, with
  that line's `--` and `/* … */` comments ignored. It is silent only for
  `from <name> [[as] <alias>]` on its own line followed by
  `cross join [lateral] <fn>(<args>) [[as] <alias>[(<columns>)]]`, where
  `<fn>` expands a value of the current row; both on one line is the same
  shape.
  `<name>` is a plain or dotted name, or a `{{ ref(…) }}` / `{{ source(…) }}`
  call. The `from` line holds nothing else, the line before it does not end
  in `DISTINCT` or `,`, and only blank lines and plain `--` comment lines (no
  `*/`, `#}`, `{%`, `{{` or quote) may sit between it and `cross join`. `<fn>` is one of `UNNEST`,
  `FLATTEN`, `TABLE(FLATTEN(…))`, `EXPLODE`, `EXPLODE_OUTER`, `POSEXPLODE`,
  `POSEXPLODE_OUTER`, `INLINE`, `JSON_EACH`, `JSON_ARRAY_ELEMENTS`,
  `JSONB_ARRAY_ELEMENTS`, `GENERATE_SERIES` or `SEQUENCE`. The call may start
  on the line after `cross join` (only blank or plain `--` lines between) and
  run over up to 20 lines; parentheses
  inside quotes do not count. `<args>` must name a column of the row: a
  qualified column whose qualifier is the FROM's alias (or its name when it
  has no alias), or a bare name that is not a function name, a `=>` label, a
  type, a `:param` or `@var`, a keyword, a date part (including the part in
  `EXTRACT(<part> FROM …)`) or a constant such as `CURRENT_DATE`; `t . arr`
  with spaces reads as `t.arr`, and a double-quoted name (`"arr"`, `t."arr"`) in any argument keeps the finding.
  When the relation has no alias, the qualifier may be its full name or last part (`public.orders.arr` or
  `orders.arr` for `FROM public.orders`); with an alias, only the alias. A bare name cannot be checked against a schema, so a bare
  column of an outer query also counts. The call holds no `;`, subquery,
  Jinja, backslash, `$`, backtick, unterminated quote, `INTERVAL`, lambda or
  `FOR … IN`. The alias is on the line where the call closes. What follows
  is the end of input, `;`, `)`, or one of `WHERE`, `GROUP`, `ORDER`, `HAVING`,
  `QUALIFY`, `WINDOW`, `LIMIT` or `FETCH` (not followed by `,` or `(`). After
  such a keyword, the rest of the query is read up to `;` or the end of input
  (at most 200 lines). A set operator (`UNION`, `INTERSECT`, `EXCEPT`, `MINUS`) ends the
  exemption. A `)` that closes the enclosing query may be followed only by
  another `)`, `, <name> as (` (the next CTE) or `SELECT`. A block or Jinja
  comment mark (`/*`, `*/`, `{#`, `#}`) or a backslash on any of these lines,
  or a line over 20,000 characters, also keeps the finding. A later query block that reads the
  result, such as the outer `SELECT` of a CTE, is not checked. Everything
  else stays `critical`, including: a join to a table, `ref()`,
  CTE or subquery; a FROM with a comma, a join, a subquery or a select list on
  the `from` line; arguments with no column of the row
  (`UNNEST(ARRAY[1, 2, 3])`, `GENERATE_SERIES(1, 10)`,
  `SEQUENCE(CURRENT_DATE, CURRENT_DATE)`, `UNNEST({{ var('ids') }})`); a
  qualifier that is not the FROM's (`from orders o … unnest(c.arr)`); any
  other `TABLE(…)`; an alias on the next line, `WITH OFFSET`,
  `WITH ORDINALITY`, a join or a comma after the call; a derived table alias
  after the closing `)`; and a second `CROSS JOIN` on the next line. A
  `CROSS JOIN` to a table inside a string literal or a multi-line comment is
  still reported, as before.
- `dbt-project-rules:dispatch-kwarg-not-in-variant`: a search that fails or times
  out, even after some matches, and a variant file that cannot be read, list the
  macro as not fully verified.
- `dbt.manifest:removed-columns-declared-consumers` folds into the lineage
  finding for the same column only when that lineage finding is shown; with
  `altimate-core.column-lineage:removed-columns` set to `off` it is posted on its
  own.

<details>
<summary>All rule ids</summary>

| Rule id | Severity | Default tier | Not-posted list |
|---|---|---|---|
| `altimate-core.check:aggregation-before-join` | warning | summary |  |
| `altimate-core.check:non-deterministic-dedup` | suggestion | inline |  |
| `altimate-core.check:non-portable-function` | suggestion | summary |  |
| `altimate-core.check:non-portable-type` | the engine's | summary |  |
| `altimate-core.column-lineage:removed-columns` | critical | inline |  |
| `altimate-core.dbt-config:incremental-no-guard` | warning / suggestion | summary |  |
| `altimate-core.dbt-config:unique-key-change` | suggestion | summary |  |
| `altimate-core.grain:conflicts-declared-uniqueness` | warning | off |  |
| `altimate-core.lexical:op-pg-regex-match` | suggestion | summary; `off` on postgres, redshift |  |
| `altimate-core.lexical:reserved-word-alias` | suggestion | off |  |
| `altimate-core.source-filters:sibling-mismatch` | warning | off |  |
| `altimate-core.structural-diff:coalesce-removed` | the engine's | off |  |
| `altimate-core.structural-diff:group-by-change` | warning | off |  |
| `altimate-core.structural-diff:join-key-regression` | critical | summary |  |
| `altimate-core.structural-diff:join-type-change` | warning | summary |  |
| `altimate-core.structural-diff:removed-predicate` | warning | summary |  |
| `altimate-core.structural-diff:type-narrowing` | the engine's | off |  |
| `consumer-column-list:stale` | warning | summary |  |
| `contract-check:missing-columns` | warning | summary |  |
| `data.diff:row-delta` | warning | summary |  |
| `dbt-patterns:between-timestamp` | suggestion | summary |  |
| `dbt-patterns:boolean-precedence` | suggestion | off |  |
| `dbt-patterns:case-no-else` | suggestion | off |  |
| `dbt-patterns:clock-in-transform` | warning | summary |  |
| `dbt-patterns:comma-join` | warning | off |  |
| `dbt-patterns:constant-join` | warning | summary |  |
| `dbt-patterns:count-distinct-change` | warning | summary |  |
| `dbt-patterns:cross-join` | critical | summary |  |
| `dbt-patterns:dedup-load-timestamp-only` | suggestion | summary |  |
| `dbt-patterns:dedup-no-tiebreaker` | warning | inline |  |
| `dbt-patterns:division-no-guard` | suggestion | summary |  |
| `dbt-patterns:dml-in-model` | critical | summary |  |
| `dbt-patterns:equals-null` | warning | summary |  |
| `dbt-patterns:fanout-join` | suggestion | summary |  |
| `dbt-patterns:float-equality` | suggestion | summary |  |
| `dbt-patterns:full-refresh-true` | warning | summary |  |
| `dbt-patterns:grain-key-not-null-missing` | suggestion | summary |  |
| `dbt-patterns:hardcoded-date` | suggestion | summary |  |
| `dbt-patterns:having-no-group-by` | suggestion | summary |  |
| `dbt-patterns:leading-wildcard` | suggestion | summary | yes |
| `dbt-patterns:limit-in-model` | warning | summary |  |
| `dbt-patterns:macro-var-no-default` | warning | inline |  |
| `dbt-patterns:multi-count-distinct` | suggestion | summary | yes |
| `dbt-patterns:natural-join` | warning | summary |  |
| `dbt-patterns:not-in-nullable` | warning | summary |  |
| `dbt-patterns:offset-no-order` | suggestion | summary |  |
| `dbt-patterns:order-by-no-limit` | suggestion | summary |  |
| `dbt-patterns:partition-function` | suggestion | summary | yes |
| `dbt-patterns:pii-into-mart` | warning | summary |  |
| `dbt-patterns:random-nondeterminism` | warning | summary |  |
| `dbt-patterns:redundant-join-predicate` | suggestion | summary |  |
| `dbt-patterns:removed-tests` | warning / suggestion | summary |  |
| `dbt-patterns:self-join` | suggestion | summary |  |
| `dbt-patterns:subquery-pruning` | suggestion | summary |  |
| `dbt-patterns:timestamp-to-date` | suggestion | summary |  |
| `dbt-patterns:window-no-partition` | suggestion | off |  |
| `dbt-project-rules:dispatch-kwarg-not-in-variant` | warning | summary |  |
| `dbt-project-rules:doc-block-missing` | warning | summary |  |
| `dbt-project-rules:grants-duplicate` | suggestion | summary |  |
| `dbt-project-rules:incremental-filter-created-only` | suggestion | inline |  |
| `dbt-project-rules:incremental-filter-not-partition` | suggestion | summary |  |
| `dbt-project-rules:jinja-unbalanced` | warning | summary |  |
| `dbt-project-rules:jinja-utcnow` | suggestion | summary |  |
| `dbt-project-rules:macro-param-no-default` | warning | summary |  |
| `dbt-project-rules:macro-param-shifted` | warning | inline |  |
| `dbt-project-rules:merge-no-incremental-predicates` | suggestion | summary |  |
| `dbt-project-rules:microbatch-granularity-mismatch` | warning | inline |  |
| `dbt-project-rules:models-disabled` | suggestion | summary |  |
| `dbt-project-rules:package-git-branch` | warning | summary |  |
| `dbt-project-rules:package-lock-in-package` | suggestion | summary |  |
| `dbt-project-rules:partition-not-in-merge-key` | suggestion | summary |  |
| `dbt-project-rules:project-version-lowered` | warning | summary |  |
| `dbt-project-rules:quickstart-public-model-missing` | suggestion | summary |  |
| `dbt-project-rules:ref-target-missing` | warning | inline |  |
| `dbt-project-rules:temporary-code-marker` | warning | inline |  |
| `dbt-project-rules:test-on-null-column` | warning | summary |  |
| `dbt-project-rules:test-window-shrunk` | suggestion | summary |  |
| `dbt-project-rules:unique-key-not-incremental` | suggestion | summary |  |
| `dbt-project-rules:var-renamed-no-fallback` | warning | summary |  |
| `dbt-project-rules:yaml-parse-error` | warning | summary |  |
| `dbt-semantics:incremental-history-plan` | suggestion | summary |  |
| `dbt-semantics:incremental-partition-change` | warning | inline |  |
| `dbt-semantics:non-atomic-table-replace` | suggestion | summary |  |
| `dbt-semantics:on-schema-change-fail` | warning / suggestion | summary |  |
| `dbt-semantics:snapshot-logic-no-plan` | warning / suggestion | summary |  |
| `dbt-semantics:snapshot-tracking-change` | warning | summary |  |
| `dbt-semantics:unique-key-missing-slice-column` | warning / suggestion | summary |  |
| `dbt.manifest:left-join-key-not-unique` | suggestion | summary |  |
| `dbt.manifest:new-model-no-grain-test` | suggestion | summary |  |
| `dbt.manifest:removed-columns-declared-consumers` | warning | inline |  |
| `dbt.manifest:removed-final-layer-columns` | suggestion | inline |  |
| `dbt.manifest:unique-key-differs-from-test` | suggestion | summary |  |
| `rule-catalog:accepted-values-removed` | suggestion | summary |  |
| `rule-catalog:adapter-call` | suggestion | summary | yes |
| `rule-catalog:agg-without-group` | suggestion | summary |  |
| `rule-catalog:approx-in-financial` | suggestion | summary |  |
| `rule-catalog:avg-of-avg` | warning | summary |  |
| `rule-catalog:bool-and-or-mix-3` | suggestion | summary |  |
| `rule-catalog:boolean-as-int` | suggestion | off |  |
| `rule-catalog:boolean-eq-literal` | suggestion | off |  |
| `rule-catalog:bq-approx-good` | suggestion | summary |  |
| `rule-catalog:bq-array-no-offset` | suggestion | off |  |
| `rule-catalog:bq-cross-join-unnest` | suggestion | off |  |
| `rule-catalog:bq-datetime-vs-timestamp` | suggestion | summary | yes |
| `rule-catalog:bq-float64-money` | suggestion | summary |  |
| `rule-catalog:bq-generate-array-large` | suggestion | off |  |
| `rule-catalog:bq-legacy-sql` | warning | off |  |
| `rule-catalog:bq-no-partition-filter` | warning | summary |  |
| `rule-catalog:bq-select-star-replace` | suggestion | summary |  |
| `rule-catalog:bq-string-comparison-collation` | suggestion | summary |  |
| `rule-catalog:bq-wildcard-no-suffix` | warning | summary |  |
| `rule-catalog:cartesian-via-union-subquery` | suggestion | summary |  |
| `rule-catalog:case-duplicate-when` | suggestion | inline |  |
| `rule-catalog:case-when-no-end` | warning | summary |  |
| `rule-catalog:cast-as-text` | suggestion | summary |  |
| `rule-catalog:cast-chain` | suggestion | summary | yes |
| `rule-catalog:cast-float-to-int` | suggestion | off |  |
| `rule-catalog:clickhouse-mutation-async` | suggestion | summary |  |
| `rule-catalog:coalesce-all-null` | warning | summary |  |
| `rule-catalog:coalesce-mismatched-type` | suggestion | summary |  |
| `rule-catalog:coalesce-single-arg` | suggestion | summary |  |
| `rule-catalog:concat-number-string` | suggestion | summary |  |
| `rule-catalog:count-distinct-large` | suggestion | summary | yes |
| `rule-catalog:count-distinct-multiple-cols` | suggestion | off |  |
| `rule-catalog:count-distinct-star` | warning | summary |  |
| `rule-catalog:count-of-nullable-pct` | suggestion | summary |  |
| `rule-catalog:count-star-nullable` | suggestion | summary |  |
| `rule-catalog:count-star-with-left-join` | suggestion | summary |  |
| `rule-catalog:create-or-replace` | critical | summary |  |
| `rule-catalog:current-user` | suggestion | summary |  |
| `rule-catalog:date-plus-int` | suggestion | summary |  |
| `rule-catalog:dateadd-from-now` | warning | summary | yes |
| `rule-catalog:datediff-arg-order` | suggestion | summary | yes |
| `rule-catalog:datename-language-dependent` | suggestion | summary |  |
| `rule-catalog:dbt-utils-star` | suggestion | summary |  |
| `rule-catalog:dbx-cache-in-model` | suggestion | summary |  |
| `rule-catalog:dbx-collect-list-no-sort` | suggestion | summary |  |
| `rule-catalog:dbx-explode-fanout` | suggestion | summary |  |
| `rule-catalog:dbx-merge-no-condition` | warning | summary |  |
| `rule-catalog:dbx-no-partition-large` | suggestion | summary |  |
| `rule-catalog:dbx-string-to-date-fmt` | suggestion | summary |  |
| `rule-catalog:ddl-grant` | warning | summary |  |
| `rule-catalog:decimal-no-scale` | suggestion | summary |  |
| `rule-catalog:delete-insert-no-key` | warning | summary |  |
| `rule-catalog:distinct-and-group-by` | suggestion | summary |  |
| `rule-catalog:distinct-on` | suggestion | summary |  |
| `rule-catalog:distinct-star` | warning | summary |  |
| `rule-catalog:distinct-with-window` | warning | off |  |
| `rule-catalog:double-aggregation-alias` | suggestion | off |  |
| `rule-catalog:empty-string-eq` | suggestion | off |  |
| `rule-catalog:enforced-contract-removed` | warning | summary |  |
| `rule-catalog:env-var-in-model` | suggestion | summary |  |
| `rule-catalog:ephemeral-with-joins` | suggestion | summary |  |
| `rule-catalog:extract-on-partition` | suggestion | summary |  |
| `rule-catalog:fetch-first` | suggestion | summary |  |
| `rule-catalog:filter-after-agg` | suggestion | summary |  |
| `rule-catalog:full-outer-join` | suggestion | summary | yes |
| `rule-catalog:function-on-join-key` | suggestion | summary |  |
| `rule-catalog:generic-cte-name` | suggestion | summary |  |
| `rule-catalog:greatest-least-null` | suggestion | summary |  |
| `rule-catalog:group-by-alias` | suggestion | summary |  |
| `rule-catalog:group-by-all-ordinal` | suggestion | summary |  |
| `rule-catalog:group-by-count-mismatch` | suggestion | summary |  |
| `rule-catalog:group-by-positional` | suggestion | summary |  |
| `rule-catalog:hardcoded-credential` | critical | summary |  |
| `rule-catalog:hardcoded-env-name` | warning | summary |  |
| `rule-catalog:hardcoded-fx-multiplier` | suggestion | summary |  |
| `rule-catalog:hardcoded-row-id` | suggestion | summary |  |
| `rule-catalog:hardcoded-year-filter` | suggestion | summary |  |
| `rule-catalog:having-row-filter` | suggestion | summary |  |
| `rule-catalog:ignore-nulls-inside-call` | warning | inline |  |
| `rule-catalog:ilike-anywhere` | suggestion | summary |  |
| `rule-catalog:implicit-alias-no-as` | suggestion | summary |  |
| `rule-catalog:implicit-cast-compare` | suggestion | summary |  |
| `rule-catalog:implicit-cross-join-comma` | warning | summary |  |
| `rule-catalog:in-empty-list` | warning | summary |  |
| `rule-catalog:in-subquery-large` | suggestion | summary |  |
| `rule-catalog:in-with-null` | suggestion | summary |  |
| `rule-catalog:inequality-join` | suggestion | off |  |
| `rule-catalog:information-schema` | warning | summary |  |
| `rule-catalog:integer-division` | suggestion | summary |  |
| `rule-catalog:intersect-perf` | suggestion | off |  |
| `rule-catalog:interval-string-literal` | suggestion | summary |  |
| `rule-catalog:jinja-concat-missing-space` | suggestion | summary |  |
| `rule-catalog:join-case-folded-one-side` | suggestion | summary |  |
| `rule-catalog:join-no-on` | critical | off |  |
| `rule-catalog:join-on-cast` | suggestion | summary |  |
| `rule-catalog:join-or-condition` | warning | summary |  |
| `rule-catalog:join-self-column` | warning | summary |  |
| `rule-catalog:join-without-schema-prefix` | suggestion | off |  |
| `rule-catalog:json-extract-no-cast` | suggestion | summary |  |
| `rule-catalog:lag-lead-no-default` | suggestion | off |  |
| `rule-catalog:large-in-list` | suggestion | off |  |
| `rule-catalog:lateral-join` | suggestion | summary | yes |
| `rule-catalog:left-join-filtered-in-where` | warning | summary |  |
| `rule-catalog:like-no-wildcard` | suggestion | summary |  |
| `rule-catalog:limit-in-subquery-dev` | warning | summary |  |
| `rule-catalog:limit-no-order` | suggestion | summary |  |
| `rule-catalog:loaded-at-field-removed` | warning | summary |  |
| `rule-catalog:macro-group-by-ordinal` | suggestion | summary |  |
| `rule-catalog:magic-number` | suggestion | summary |  |
| `rule-catalog:masking-removed` | warning | summary |  |
| `rule-catalog:merge-no-key` | warning | summary |  |
| `rule-catalog:min-max-by-portability` | suggestion | summary |  |
| `rule-catalog:min-max-on-string-date` | suggestion | summary |  |
| `rule-catalog:mod-by-zero` | warning | summary |  |
| `rule-catalog:multiple-left-joins` | suggestion | summary |  |
| `rule-catalog:multiple-statements` | critical | summary |  |
| `rule-catalog:nested-aggregate` | warning | summary |  |
| `rule-catalog:nested-case` | suggestion | summary | yes |
| `rule-catalog:nested-coalesce` | suggestion | summary |  |
| `rule-catalog:nested-subqueries-deep` | suggestion | summary |  |
| `rule-catalog:not-equal-drops-null` | suggestion | summary |  |
| `rule-catalog:not-exists-suggested` | suggestion | off |  |
| `rule-catalog:now-in-filter` | warning | summary | yes |
| `rule-catalog:null-concat` | suggestion | summary |  |
| `rule-catalog:null-safe-join-removed` | warning | summary |  |
| `rule-catalog:nullif-self` | warning | summary |  |
| `rule-catalog:on-schema-change-ignore` | warning | summary |  |
| `rule-catalog:order-by-in-cte` | suggestion | summary |  |
| `rule-catalog:order-by-positional` | suggestion | summary |  |
| `rule-catalog:order-by-rand` | warning | summary |  |
| `rule-catalog:percentile-no-within` | suggestion | summary |  |
| `rule-catalog:pii-concat` | suggestion | summary |  |
| `rule-catalog:pivot-portability` | suggestion | summary |  |
| `rule-catalog:plaintext-pii-key` | suggestion | summary |  |
| `rule-catalog:power-caret` | suggestion | summary |  |
| `rule-catalog:pre-hook-dml` | warning | summary |  |
| `rule-catalog:qualify-unsupported` | warning | inline |  |
| `rule-catalog:qualify-without-window` | suggestion | summary |  |
| `rule-catalog:recursive-cte` | suggestion | summary |  |
| `rule-catalog:redundant-distinct-count` | suggestion | summary |  |
| `rule-catalog:redundant-subquery` | suggestion | summary |  |
| `rule-catalog:ref-to-source-table` | warning | summary | yes |
| `rule-catalog:regexp-heavy` | suggestion | summary | yes |
| `rule-catalog:relationship-test-removed-yml` | warning | summary |  |
| `rule-catalog:right-join` | suggestion | summary |  |
| `rule-catalog:rows-vs-range` | suggestion | summary |  |
| `rule-catalog:rs-getdate` | suggestion | summary |  |
| `rule-catalog:rs-leader-node-fn` | warning | summary |  |
| `rule-catalog:rs-listagg-limit` | suggestion | summary |  |
| `rule-catalog:rs-no-distkey-sortkey` | suggestion | summary |  |
| `rule-catalog:rs-super-no-cast` | suggestion | summary |  |
| `rule-catalog:rs-varchar-default` | suggestion | summary |  |
| `rule-catalog:run-query-parse` | warning | off |  |
| `rule-catalog:running-total-no-order` | warning | summary |  |
| `rule-catalog:sample-clause` | warning | summary |  |
| `rule-catalog:scalar-subquery-select` | suggestion | summary |  |
| `rule-catalog:select-into` | critical | summary |  |
| `rule-catalog:select-now-column` | suggestion | summary |  |
| `rule-catalog:select-pii-columns` | warning | summary | yes |
| `rule-catalog:select-star-in-cte-final` | suggestion | summary | yes |
| `rule-catalog:self-equality` | warning | summary |  |
| `rule-catalog:self-join-no-inequality` | suggestion | off |  |
| `rule-catalog:sf-copy-into` | critical | summary |  |
| `rule-catalog:sf-flatten-explosion` | suggestion | summary |  |
| `rule-catalog:sf-ilike-perf` | suggestion | summary |  |
| `rule-catalog:sf-result-scan` | warning | summary |  |
| `rule-catalog:sf-sample-clause` | warning | summary |  |
| `rule-catalog:sf-time-travel` | warning | summary |  |
| `rule-catalog:sf-transient-loss` | suggestion | summary |  |
| `rule-catalog:sf-variant-no-cast` | suggestion | summary |  |
| `rule-catalog:snapshot-check-no-cols` | warning | summary |  |
| `rule-catalog:snapshot-hard-deletes` | suggestion | summary |  |
| `rule-catalog:snapshot-select-star` | warning | summary |  |
| `rule-catalog:snapshot-timestamp-no-updated` | warning | summary |  |
| `rule-catalog:source-freshness-removed` | warning | summary |  |
| `rule-catalog:staging-as-table` | suggestion | summary | yes |
| `rule-catalog:string-agg-no-order` | suggestion | summary |  |
| `rule-catalog:string-concat-key-no-sep` | suggestion | summary |  |
| `rule-catalog:string-date-compare` | suggestion | summary |  |
| `rule-catalog:string-in-numeric-agg` | suggestion | summary |  |
| `rule-catalog:string-length-no-trim` | suggestion | summary |  |
| `rule-catalog:string-trim-missing` | suggestion | summary |  |
| `rule-catalog:string-truncate-left` | suggestion | off |  |
| `rule-catalog:subquery-in-select-count` | suggestion | summary |  |
| `rule-catalog:substr-zero-index` | suggestion | summary |  |
| `rule-catalog:sum-of-ratio` | suggestion | summary |  |
| `rule-catalog:table-no-cluster-large` | suggestion | summary |  |
| `rule-catalog:temp-table` | warning | summary |  |
| `rule-catalog:test-disabled` | warning | summary |  |
| `rule-catalog:test-severity-warn` | suggestion | summary |  |
| `rule-catalog:timestamp-plus-int` | suggestion | summary |  |
| `rule-catalog:timestamp-string-format` | suggestion | summary |  |
| `rule-catalog:timezone-naive-now` | suggestion | summary |  |
| `rule-catalog:top-n-no-order` | suggestion | summary |  |
| `rule-catalog:trailing-semicolon` | suggestion | summary |  |
| `rule-catalog:truncate-in-model` | critical | summary |  |
| `rule-catalog:uncorrelated-exists` | warning | summary |  |
| `rule-catalog:union-not-all` | suggestion | summary |  |
| `rule-catalog:union-select-star` | warning | summary |  |
| `rule-catalog:unqualified-column-multi-table` | suggestion | summary |  |
| `rule-catalog:update-from-in-model` | critical | summary |  |
| `rule-catalog:using-join` | suggestion | summary |  |
| `rule-catalog:values-inline-seed` | suggestion | summary |  |
| `rule-catalog:varchar-fixed-size` | suggestion | off |  |
| `rule-catalog:weak-pii-hash` | suggestion | summary |  |
| `rule-catalog:where-1-eq-1` | suggestion | summary |  |
| `rule-catalog:where-cast-column` | suggestion | summary | yes |
| `rule-catalog:where-leading-and` | warning | summary |  |
| `rule-catalog:where-not-null-or` | suggestion | summary |  |
| `rule-catalog:window-order-repeats-partition` | suggestion | summary |  |
| `rule-catalog:yml-column-removed` | warning | summary |  |
| `rule-catalog:yml-data-type-narrowed` | warning | summary |  |
| `rule-catalog:yml-description-removed` | suggestion | summary |  |
| `test-adequacy:test-compares-model-with-itself` | warning | summary |  |
| `test-adequacy:test-inherits-threshold` | suggestion | summary |  |
| `test-adequacy:test-inherits-warn` | suggestion | summary |  |
| `test-adequacy:test-thresholds-loosened` | warning | summary |  |
| `unit-test-fixtures:unit-test-empty-inputs` | suggestion | summary |  |
| `unit-test-fixtures:unit-test-no-input-rows` | suggestion | summary |  |

</details>

### Consumers outside dbt

A column removed or renamed can break readers the dbt DAG doesn't show. With a
manifest, the review reports:

- **Exposures and contracts.** Removing a column from a model that has
  `exposures` (dashboards, apps, ML) or an enforced contract names the exposures,
  notes the enforced contract as a compatibility boundary, and suggests a
  deprecation period or a new model version. Downstream dbt models that select
  the column are reported as a critical finding naming them; when both apply to
  the same column there is one report, the critical one (posted on the removed
  line), which names the exposures and the contract too.
- **Contract vs `SELECT` (opt-in).** A new column missing from an enforced
  contract fails `dbt build`, so this is off by default. Turn it on with
  `checkContractColumns: true` when CI runs only `dbt parse` or `dbt compile`.
  A column the PR declares in a changed yml counts as declared even when the
  manifest predates the PR (matched by the manifest node's name and version;
  another version's `defined_in` file name never counts). A changed schema file
  that cannot be read lists the model as not fully verified instead of reading
  the file as empty. It comments; it never blocks.
- **Explicit column lists (opt-in).** Some projects copy a model's columns
  into code outside dbt: an export or reverse-ETL script, a feature list, an
  API schema. Name those files and the list's pattern, and when a PR adds or
  removes a model's columns, each matching list must follow.

```yaml
consumerColumnLists:
  - files: "exports/**/*.py"                        # repo-relative glob, a file or a directory
    pattern: "COLUMNS\\s*=\\s*\\[([^\\]]*)\\]"        # first capture group (plain or named) = the list
    model: fct_orders                               # omit: the list's own line must name the model
```

Without `model`, a list mirrors the model its own lines name: a dict key or
call argument on the line the list opens on (`"fct_orders": [`,
`load("fct_orders", [...])`), or its identifier when that is exactly the
model's name, optionally with one suffix such as `_COLUMNS` or `_FIELDS`
(`FCT_ORDERS_COLUMNS = [...]`, not `STG_FCT_ORDERS_COLUMNS`).
A model named only on a neighbouring line or elsewhere in the file leaves the
list not fully verified (set `model` to decide it). A list is checked only
when both versions of the model have a complete select list: a `*` over CTEs
whose columns are known (`select * from final`, also with `exclude` /
`replace` / `rename`, plain joins, `where`, `group by`, `qualify`,
`order by`, `limit` and `union [all]`) counts; a `*` over a table or `ref()`,
an unnamed expression, or any other syntax on the way (`pivot`, `unpivot`,
`lateral`, table functions, `(values …)`, other set operators) does not. `files: .`
means every file. If the files cannot be listed or a list file cannot be
read (a tracked symlink whose target is missing counts as unreadable), the
comment names the lookup (`consumerColumnLists.listFiles` or
`consumerColumnLists.read`, with a fixed sentence: the file's path is in the job
log only) and the run cannot approve; the envelope's
`engineErrors` entry has `category: file_unreadable`, and the git or file
system message is only in the job log. A pattern that is not a valid regex, or
has no capture group, is listed by its entry number (`entry 2: the pattern is
not a valid regular expression`), never quoted; it and a list the base branch
had that the PR's head no longer yields are listed without holding back
approval. A matched file over 128 KB, or any file left when the 20-second scan
budget runs out, is not scanned; it is listed the same way, by entry number,
never read as having no list. A list of another model (another `model`, or another identifier) with
the same columns never stands in for a removed one. When the review gets its
files from a CI provider rather than git, there is no base to compare with, and
that is listed too. An entry whose `files` glob matches no file is listed as not fully
verified on every run until the entry is fixed or removed.

### What the PR comment shows

- **One summary comment** per dbt project, updated in place on every push, capped at about
  5,000 characters. Critical findings come first; anything that does not fit is
  counted, and the full list is always in the job log and the verdict envelope
  (`altimate review --json --output <file>`). Local CLI output is never truncated.
- **Repeated findings are grouped:** the same rule several times in one file
  (one finding per column of a grain test, say) is one finding listing each
  instance; critical findings stay separate, and an AI finding never merges with
  an engine or rule finding (even with the same title). The same rule and message (ignoring
  model and column names) at the same severity on two or more models is one
  bullet listing the models, with each model's own names when they differ.
  Local CLI output lists every finding with its location.
- **Inline comments only on lines of the PR's diff**, for inline-tier rules at
  or above the severity floor, within the per-PR budget (see "Posting policy").
  Findings computed on compiled SQL, or on lines outside the diff, stay in the
  summary. If GitHub rejects some inline comments (a file without a known
  patch), the review is posted with the rest and the summary lists every
  dropped finding in full.
- **Locations, not source lines:** a finding names the flagged line by its
  location (`file:line`) and says what is wrong in the tool's own words. The
  comment, the inline comments and the envelope never quote the line's text (a
  literal on it can be a credential); the envelope's `evidence.result` keeps the
  rule, line numbers, counts and column or table names only.
- **Model-written text is plain text:** an AI finding's title and body are shown
  as written, with no markdown or HTML of the model's: every markdown character
  is escaped, each line of the model's text is its own paragraph, and an `@name`
  cannot ping anyone. A bare URL is shown as written but never becomes a link
  (in the tool's own text too). The terminal output prints the text as written,
  without control characters.
- **Names and values in code spans:** names, paths and values from the PR are
  printed as code spans. A line break inside one (a lone carriage return
  included) is folded into a space, a control character shows as `�`, a
  value with nothing visible in it shows as `(empty)`, and a shortened body or
  note is never cut inside a code span.
- **Pre-existing findings:** a finding from a whole-file check (the rule
  catalog, regex patterns, the lexical scan) on a line the PR did not add is
  listed in a collapsed "Pre-existing" block. It does not count toward the
  verdict or the headline. Engine checks compare head with base and report only
  what is new, so their findings are never pre-existing.
- **Not reviewed:** a collapsed "Not reviewed" block lists every changed file
  the review did not look at, with the reason (outside the dbt project, moved
  without edits, not a dbt file, no check at this tier, no manifest, equivalence
  that could not be decided).
- **No re-posting on reruns:** each inline comment carries the finding's
  fingerprint, so a push does not repeat findings already on the PR, and a
  non-blocking rerun with nothing new and the same headline as the bot's last
  review only updates the summary. An AI finding within 3 lines of an earlier AI
  comment of the same category on the same file (reworded, moved, or a related
  problem) is posted as a reply in that comment's thread, not as a new thread.
  It is posted as a new inline comment instead when the earlier comment is
  outdated (a later commit moved its line, so GitHub no longer shows it on the
  diff), when the earlier comment's own finding is still reported in this run,
  when the earlier comment has no AI category marker (rule findings, and AI
  comments from releases before this behavior), when a maintainer resolved the
  earlier comment's thread, or when the thread state cannot be read or the reply
  fails. The summary points only at comments and replies that were posted, or,
  for a finding folded into one, at its own location.
- **PII:** flagged only for PII columns the change newly exposes, not for
  columns the base already surfaced. PII findings are always shown: no PII rule
  is on the not-posted list. A table read under another schema is the
  same table only when the model's own code reads it the same way on both sides,
  compiled into another environment: the same `ref` or `source` call or table
  name (the quote style and spacing inside a `ref` or `source` call aside; a
  quoted SQL name is compared as written). So qualifying a raw table name
  (`from customers` → `from analytics.customers`) is reported: the qualified
  name may be another table. A model whose compiled table name is not the name
  in its `ref` (an `alias`, a version such as `ref('customers', v=2)`, a custom
  alias macro, a source `identifier:`) counts as the same table when no
  relation in the model's code was added or replaced (removing a join to a
  table with another name is fine). When a relation was replaced, even an unrelated join, the compiled
  name cannot be tied to the unchanged call, so it counts as a different table
  and can block; this also holds for a table read through an ephemeral model
  (its compiled CTE reads a table the model's code never names). A changed
  schema, `source`, `var` or package (`ref('a', 'm')` → `ref('b', 'm')`) a
  relation is built from is a different table, and so is one built from a
  `{% set %}` variable (`{{ s }}.customers`) when a plain string value of that
  variable was replaced by another (`'masked'` → `"raw"`, in any of its
  assignments; the quote style and `{# … #}` comments do not count), and,
  under another schema, a quoted name whose case changed. When the code cannot
  decide (such a model only gained a relation; its SQL is a shape the review
  does not fully parse and no relation it lists was replaced, or it lists none,
  as when a macro emits the query; it reads two different relations with one
  table name, such as two `source()` calls for `customers`, or a second one was
  added or removed beside an unchanged one; a `ref` gained or lost a package
  argument; a `{% set %}` the relation names changed in another way, such as an
  expression, a block or an added assignment; or another `{% set %}` variable
  changed while a relation is built from Jinja), the column is reported as a
  non-blocking warning that may predate the PR. Renaming a CTE or a subquery
  alias, turning a CTE into a subquery, qualifying a column (`email`,
  `l.email`, `leads.email`), adding a join, or reading a CTE through `select *`
  instead of naming its columns, is not a change: a computed PII column
  (`lower(email) as email`) is compared by how it is computed from the source
  columns, not by how they are written or what its CTEs are called. Which
  column sits in which argument does count (`coalesce(m.email, r.email)`
  reversed, where `m` masks the column, is reported), also between two tables
  with one name in different schemas (`crm.customers` and `erp.customers`);
  when those two are `source()` calls compiled into another environment than
  the base, the review cannot tell them apart, and a model that reads both gets
  a non-blocking warning. An alias or qualifier inside `over (…)`,
  `filter (…)` or `within group (…)` is not a change either, while a column
  there switched to another table is. A read moved from one CTE or subquery to
  another is reported, and so is one that skips a CTE that filters, joins or
  groups, unless the new one is the old one plus a filter (fewer rows at most)
  or is only a new layer on top; editing the CTE it reads is not
  a change by itself, so a filter removed there is not detected. When a CTE's columns
  cannot be listed (`* replace (…)`, a struct field), any change to its body
  counts; when only the new version is in a shape the review does not follow
  (DuckDB `from … select`), the column is a non-blocking warning. A `ref` or
  `source` call with a variable argument, a macro call that stands for a
  relation, and an `{% if %}` that chooses the relation do not name their
  table: a change around them is a non-blocking warning, never a swap. A source whose schema changes only in YAML
  is flagged the same way when the same PR edits a `schema:`, `database:` or
  `identifier:` key in a source YAML (a YAML file that declares `sources:`; a
  deleted one counts; a schema set through a YAML anchor or a folded
  multi-line value is not recognised) and also changes a model that reads a source; the warning
  then covers every `source()` the reviewed models read, not only the edited
  source. A PR that edits only the YAML gets no PII finding, and a `+schema`
  set for sources in `dbt_project.yml`, a schema from `var()` or `env_var()`,
  and changes made outside the PR are not detected. A UNION branch that
  computes PII under a name the base already exposed (`lower(ssn) as email`) is
  reported. After a first branch that selects `*` from a CTE or subquery whose
  columns are all known, each later-branch column is matched to the output
  column it lands in (`select *, 'web' as channel from c` puts `channel` after
  all of `c`'s columns). After a `*` over a table, a `ref()`, a CTE that
  itself selects `*`, or a `using`/`natural` join (which outputs each merged
  column once), the columns are unknown, so any later-branch column (raw or
  computed) at or after that `*`'s position may go unreported: it is matched
  only by its position among the first branch's select items, which the `*`
  throws off (a column past the last of them is a non-blocking warning). Any column
  of a later branch that itself selects `*` (`… union all select * from s`)
  is not reliably detected yet either. That
  comparison needs the base version's SQL; when it can't be compiled, a PII
  column is reported as a non-blocking warning that may predate the PR, unless
  the base file's own SQL cannot have exposed that output column name: then it
  is reported as new, as with a compiled base, and can block. The base cannot
  have exposed the name when it does not name it anywhere outside comments
  (string literals count), its final query has its own select list naming each
  column (no `*`, though `count(*)` is fine as it reads no column; no dynamic column selector such as `COLUMNS(…)`, no source
  selected as a whole row such as `select c` or `to_json(c)`, no struct or array
  expansion such as `unnest(payload)`, no Unicode-escaped name such as
  `U&"e\006Dail"`; a final `table c` or `from c` selects
  every column), the review reads that base query fully (comments, string
  literals and quoted names aside; a CTE column list such as `with x(a, b) as`,
  a parenthesised UNION, an integer division `//`, a column named like an
  unaliased `ref`, or a quote, block comment or dollar tag left unclosed leave
  it undecided), and it holds no Jinja but `ref`, `source`, `config`, `this` and
  `if`/`for`/`set` tags (a macro call, a variable or an `{% include %}` could
  emit any column). The proof covers the output name and the source columns it reads:
  `email as contact` is new only when the base names neither `contact` nor
  `email`; over a base that already names `email` it is a non-blocking warning. The pattern check also blocks
  without a compiled base when the diff adds a highly sensitive column (an SSN,
  a passport or card number, a date of birth) to a `marts/` or `reporting/`
  model, the base file's own SQL cannot expose that column (by the same test),
  and the column reaches the model's output unmasked, directly or
  through CTEs and subqueries, from the added line or from anywhere else in the
  model. A column that is hashed, masked or dropped everywhere it is read
  (`sha2(ssn)`, `right(ssn, 4)`, `* exclude (ssn)`) stays a warning; one that
  only passes through a value-preserving expression (`coalesce(ssn, '')`,
  `max(ssn)`) still blocks. So does one the review cannot rule out: in SQL it
  cannot follow (Jinja that builds the select list, lateral or scalar
  subqueries, unusual syntax), or in a model whose output also takes a `*` or a
  Jinja column list over a table, whose columns the SQL does not show.
  A model the PII check could not analyse is listed as not fully verified.
- **Failures are never a clean pass:** if an engine check fails, a file's
  review fails, or a changed model has no compiled head SQL (its engine and
  PII checks were skipped), the comment names it and an otherwise clean
  verdict becomes COMMENT, never APPROVE (envelope `engineErrors` and
  `scope.unverified`); a real blocking finding still blocks. A file whose
  review hit an internal exception, or a check that threw, also makes the CLI
  exit `3` in every mode ([exit codes](#exit-codes)), so the CI job fails.
  The comment never shows an error message: engine, git, file system and model
  errors can quote connection strings, row values or tokens. It names the
  engine check that failed (with a count), or the file whose review failed
  with a fixed sentence for the kind of failure. The message itself is in the
  job log, masked, and cut after the first masked value (nothing after it is
  printed, and the line ends "(rest withheld after a masked value)"), on a line that starts with `altimate review:`, the kind,
  and the check or file (for example `altimate review: engine_error
  check=columnLineage: …`). The envelope records the kind as `category` on
  `engineErrors` entries (`engine_error`, `internal_error`, and
  `file_unreadable` for a consumer column list lookup) and on failed files
  in `scope.unverified` (`internal_error`, `file_unreadable`); a failed AI lane
  sets `ai.state` to `error` with a fixed reason and logs `ai_error`. A failed
  `git fetch` stops the review with a fixed message, and its log line carries
  `git_fetch_failed` or `git_fetch_timeout`. A GitHub API call that fails
  while posting (listing, posting the review, updating the summary, a rate
  limit) logs `post_failed` with the call and the HTTP status; the CLI prints
  the same fixed sentence, never GitHub's response. The one exception is data diff:
  its driver message can quote warehouse row values, so its log line carries
  only the class of failure (see "Data-diff in CI"). A project
  reviewed without `dbt compile` (parse-only) therefore never gets APPROVE for
  a changed Jinja model. A failure on one file marks that file unverified and
  the rest of the PR is still reviewed, and so does a changed model whose head
  or base version could not be read. SQL the engine cannot parse in your
  dialect is not an engine failure: any engine check that cannot parse it
  abstains on that model, and the model is listed as not fully verified
  (envelope `scope.unverified`, kind `abstained`). Such a model does not hold
  back approval by itself. When the PII check could not analyse the base, a
  PII column the head exposes cannot be told new or pre-existing: it is shown
  as a warning (never blocking), which makes the verdict COMMENT. Likewise,
  when the head of a model with downstream models parses but its output
  columns cannot be listed (a `select *` over a table), whether it removes a
  column they read cannot be decided: that is a warning (never blocking), so
  the verdict is COMMENT. A head the parser could not read is only listed and
  does not hold back approval. A parse failure on an unchanged downstream model that a changed
  model is compared with (column lineage) is charged to the changed file. A
  changed schema YAML file whose base or head version could not be read is
  listed too. A Python model is not listed for
  these: the SQL checks cannot parse Python, so their abstention says nothing
  about it. A changed model whose base has no compiled SQL (the usual CI setup
  without a `target-base/` compile) only weakens the base comparison: it does
  not hold back approval, is not counted in the headline's "(N not fully
  verified)", and is listed as "compared without compiled base SQL". A changed
  model that the manifest marks disabled (`enabled: false`, or listed only
  under `disabled`) is not built by dbt, so it has no compiled SQL by design:
  that is not counted as a gap and does not hold back approval. The checks
  that read its raw SQL (the catalog and dbt patterns) still run, since
  "disabled" comes from the PR's own manifest; the engine checks (PII,
  lineage, equivalence) run only when compiled SQL exists for it, which for a
  disabled model is usually not the case. The model is listed as "disabled in this manifest:
  dbt does not build them, so no compiled SQL is expected; the catalog and
  dbt-pattern checks still ran; the PII and engine checks need compiled SQL".
  The exemption applies only when the
  manifest is newer than the model file; with an older manifest the model
  counts as having no compiled head SQL. A model disabled only in some targets
  (`enabled: "{{ target.name != 'ci' }}"`) is judged by the manifest you pass.

### Risk-tier path tokens

Named categories under `riskTierPathTokens` promote any diff touching a matching
path to `full` review tier, so those areas never auto-approve on `trivial`
classification. Tokens are matched **case-insensitively at path, word, or digit
boundaries** — not as arbitrary substrings. For example, the token `cost` fires
on `models/marts/mrt_cost_daily.sql` (bounded by `_` and `_`) but **not** on
`models/broadcaster.sql` (the substring lives inside a longer word). The
`preset:finops` marker expands to the built-in FinOps keyword list (cost,
billing, spend, revenue, etc.). Before v0.9.3 the FinOps list was hardcoded and
always on; it is now opt-in via this config. When a category value is invalid
the CLI logs a stderr warning AND surfaces the error in the verdict envelope's
`tierReasons[]` (and in the PR comment), so a typo can't silently kill your
opt-in.

## Data-diff in CI

Static equivalence proves a refactor *can't* change results. **Data-diff** goes
further: it runs the base and head SQL **against your warehouse** and reports the
actual row/value deltas on the model's key — catching value bugs that static
analysis can't decide (e.g. a wrong join key that silently over-/under-counts).
It's the right tool when "old ≠ new" but you need to know *how much* and *which
rows* changed.

Data-diff is **opt-in** because it costs warehouse compute and needs credentials.
Enable it and point it at a connection:

```yaml
# .altimate/review.yml
dataDiff:
  enabled: true
  warehouse: prod_ci      # a configured connection name; empty = default connection
```

### Configuring credentials

The data-diff lane reads warehouse credentials from a **connection**, resolved in
this order (later overrides earlier):

1. `~/.altimate-code/connections.json` (global)
2. `./.altimate-code/connections.json` (repo-local)
3. **Environment variables** — `ALTIMATE_CODE_CONN_<NAME>` holding a JSON config.
   This is the CI path: store the JSON in a secret and inject it.
4. A dbt `profiles.yml` (the same profile dbt already uses to compile).

The `warehouse:` value in `review.yml` selects which connection by name (the
`<NAME>` suffix, lowercased). Leave it empty to use the default/first connection.

In GitHub Actions, supply the connection from a secret — both sides of the diff
run against the **same** warehouse (base-compiled vs head-compiled SQL):

```yaml
      - uses: AltimateAI/altimate-code/github/review@v0.8.5
        with:
          mode: comment
          manifest_path: target/manifest.json
        env:
          # JSON for a single connection named "prod_ci" (referenced in review.yml).
          ALTIMATE_CODE_CONN_PROD_CI: ${{ secrets.ALTIMATE_DBT_CONNECTION }}
```

`secrets.ALTIMATE_DBT_CONNECTION` is a JSON blob, e.g. for Snowflake:

```json
{"type":"snowflake","account":"ab12345.us-east-1","user":"CI_SVC",
 "password":"…","role":"TRANSFORMER","warehouse":"CI_WH",
 "database":"ANALYTICS","schema":"DBT_CI"}
```

When no connection or driver is configured, the data-diff lane **skips
silently** — the review still runs every other lane. When a configured
connection fails (it cannot connect, the query fails, or it times out), or the
`warehouse:` value names a connection that does not exist, that is
an engine error: the comment names the `dataDiff` check, and the envelope's
reason says the class of failure (`connection`, `query`, `timeout` or
`unknown`). The driver's message, which can quote row values, is not written
anywhere, not even the job log: the log line carries the class only. The run is not approved until a later run completes the data
diff without error. Data-diff never blocks on its own; it surfaces a `warning`
so a human confirms the data impact is intended.

> **Least privilege:** use a read-only CI role scoped to the schemas under review.
> The lane only issues `SELECT`s against the compiled base/head SQL.

## Topology-aware equivalence (merge refactors)

Model-level equivalence compares a model's base vs head 1:1. A **merge refactor**
breaks that assumption: when a PR *deletes* several models and *adds* one that
supersedes them (e.g. `int_x_{base,direct,modified}` → `int_x_daily`), the new
model has no base to compare against, so plain equivalence skips it.

The reviewer detects this shape (≥2 deleted models sharing a name stem with one
added model), composes the **base** compiled SQL of the replaced set as
`UNION ALL`, and asks the engine whether the new model reproduces it. Because the
composition is *inferred* (the replaced models may have been combined differently
downstream), this lane is **advisory only** — it never blocks. It surfaces "this
merge isn't proven equivalent — verify with a data-diff" and stays silent when the
merge is proven equivalent.

## How models are rendered (Jinja → analyzable SQL)

dbt models are Jinja templates, so the SQL engine needs *rendered* SQL. The
reviewer does **not** re-implement Jinja — it consumes dbt's own compiled output
(the same render-then-analyze split dbt-Fusion uses, and what Datafold/Recce do):

1. **Deterministic `dbt-patterns` lane** reads the **raw** model + diff — it needs
   the Jinja (`{{ config(materialized) }}`, `is_incremental()`, `{{ ref }}`) and
   the unified diff to detect structural anti-patterns. This lane needs no
   warehouse and catches the majority of real-world failures.
2. **Engine lanes** (equivalence, grade, lint, PII) consume **dbt-compiled SQL**
   from the head's compiled folder (next to the manifest, else the project's
   target path, else `target/compiled/<project>/…`) and `target-base/compiled/…` (BASE),
   produced by `dbt compile`. To enable full equivalence verdicts, compile both
   the base and head refs in CI (the base into `target-base/`, the Recce
   convention). A model without compiled SQL is never sent to the engine as raw
   Jinja: it is listed as **not verified** (with the reason) in the comment and in
   the envelope's `scope.unverified`, and the `dbt-patterns` lane still runs.

## What it checks — deterministic rule catalog

Every signal that can block by default comes from an engine lane: the Rust
core's AST, lineage, equivalence and PII analysis, or a manifest lookup in the
review itself (`dbt.manifest:*`, for example a removed column on a model with
declared consumers). Pattern rules (regex over the diff) block only when named in
`rubric.blockingRules`, except the one sensitive-PII case described above.
The deterministic rules group into four families:

- **SQL anti-pattern lint (AST).** Parsed-SQL rules that a string literal or alias
  can't fool — e.g. outer-join filter in `WHERE` (silently turns a `LEFT JOIN` into
  an inner), NULL-propagating concat, `GREATEST`/`LEAST` over nullables,
  `DISTINCT` + window non-determinism, cast-division integer truncation, clock
  functions in a filter (non-idempotent), cast in a join key, `FULL OUTER`/
  cartesian (`JOIN` without a condition), `NOT IN (… NULL)`, sum-of-a-ratio,
  non-portable dialect functions, integer-multiplication overflow, PK-aware
  join fan-out, timezone-in-hash-key. Fan-out takes a model's key from its
  contract primary key, else from its `unique` /
  `unique_combination_of_columns` tests when, ignoring keys with an expression
  entry (`date_trunc('day', started_at)`), they declare exactly one key
  (`unique(id)` next to `unique(coalesce(name, ''))` gives `id`). The key is
  used only when every entry is a column name, bare or quoted, that the schema
  sent to the engine lists: catalog.json's columns when there is one (so a key
  on a column only the catalog lists is kept), else the columns the yml
  documents. The match ignores case and the key takes the listed spelling (`ID`
  resolves to `id`). The incremental `unique_key` and `LEFT JOIN` key checks
  compare keys as written. A bare or quoted name is the column it names (`"id"`
  is `id`). An expression entry is compared as written: case and spacing are
  ignored outside string literals and quoted identifiers, and kept inside them
  (`'A'` is not `'a'`, `'a  b'` is not `'a b'`). An expression never equals a
  column (`a-b` is not `"a-b"`), so it matches only the same expression in
  `unique_key` and never covers a join on columns. A `unique_key` string splits
  only on top-level commas (`date_trunc('day', started_at)` is one entry). Both
  checks read model-level `unique` tests on a bare or quoted column as well as
  column-level ones; a model-level `unique` test on an expression is left out
  of both. A model-level `unique` test with a `where:` filter is not used by
  these checks or by the missing-grain-test check, since it holds only for the
  filtered rows. A column-level or combination test with `where:` is read as a
  key: it is the usual SCD2 current-row key, and a join on it normally applies
  the same filter (`and d.is_current`).
- **Engine-dependent rules read an adapter table.** Where behavior differs by
  engine, a rule checks the project's adapter (from the manifest or `dialect`)
  instead of assuming one. Example: `int / int` (and `count(…) / count(…)`)
  truncates on Postgres, Redshift, Trino/Athena and SQL Server, so it is a
  correctness finding there. On Snowflake, BigQuery, Databricks and DuckDB it is
  only portability advice, shown for packages (`portability: true`).
- **dbt unit tests.** A unit test whose `given` inputs are all `rows: []` is
  reported: it either never tests the model's logic, or expects rows the model has nothing to
  build from.
- **Data tests that can't do their job.** These are checked on tests added or
  changed in the PR. A test moved to another yml, migrated to `arguments:`, or
  given new `config` is not new. A yml or `dbt_project.yml` that does not parse
  is listed as not fully verified (the parser's message is not shown); a changed
  `dbt_project.yml` that cannot be read holds back approval like any unreadable
  file:
    - a test that compares a model with itself (`dbt_utils.equality` or
      `equal_rowcount` against its own `ref`, or a `relationships` test pointing
      at its own column) passes by construction. A comparison that filters or
      groups its two sides differently (`row_condition`, `group_by`, `where`),
      or one on a model with several versions, is not reported;
    - new tests that inherit `severity: warn` from `dbt_project.yml` report
      failures without failing the build, and new tests that inherit an
      `error_if` threshold fail it only above that threshold;
    - a `dbt_project.yml` change that loosens those thresholds for a whole folder.
- **Incremental and snapshot semantics.** Config is read from the manifest
  (project, yml and inline, as dbt merges them) with the head's inline
  `{{ config() }}` on top. Formatting-only edits never count as a change. A
  model whose output columns can't be listed (a `*` over a table, an unnamed
  expression), or a yml with snapshots that doesn't parse, is listed as not
  fully verified instead of checked; that does not prevent approval (the
  parser's message is not shown). A changed snapshot file that could not be
  read is listed as failed and does prevent approval. A plan
  named in the PR text answers the history-plan suggestion. It never removes
  the `on_schema_change='fail'` or snapshot query warnings: it lowers them to a
  suggestion that asks you to confirm the plan, and not at all for a rule
  listed in `blockingRules`.
    - an existing incremental model gains a column, or its `is_incremental()`
      filter changes, and the PR doesn't say how existing rows are handled
      (`--full-refresh`, a backfill, or forward-only) — a suggestion. Under
      the default `on_schema_change='ignore'` the new column is not added on
      incremental runs at all until a full refresh;
    - an inline `partition_by` changes on an incremental model (needs a full
      refresh). Only a value the base sets inline is compared; equivalent
      spellings (dict key order, `'d'` and `['d']`) are not a change;
    - `on_schema_change='fail'` and the change adds or removes columns, so the
      first incremental run after merge fails;
    - a snapshot's inline `check_cols` or `strategy` changes (a `.sql`
      snapshot's `{{ config() }}`, or a dbt 1.9+ yml snapshot's `config`),
      which can version every row on the next run. `check_cols` compares as a
      set;
    - a `check` snapshot's query changes and the PR doesn't say how history is
      handled: rows the new query computes differently are versioned on the
      next run. A `timestamp` snapshot, or one whose strategy can't be read,
      is not reported;
    - `row_number()` dedup ordered only by a load timestamp (`loaded_at`,
      `ingestion_timestamp`) — a suggestion; loader sync columns such as
      `_fivetran_synced` are not flagged.
- **Opt-in: per-slice incremental runs.** For projects that run one slice per
  invocation (a tenant or region chosen by a var), list those vars:
  `incrementalSliceVars: [tenant]`. A `delete+insert` or `merge` model filtered
  by one of them must include the filtered column in `unique_key`, or one
  slice's run deletes or overwrites another's rows. A model with a
  `unique_key` and no `incremental_strategy` runs the adapter's default, which
  merges on the key on Snowflake and BigQuery and deletes and re-inserts on it
  on Postgres and Redshift; other adapters are not checked for this case. When
  the key is computed (a hash or an expression) or is not a column the model
  passes through, it may already cover the slice, so the finding is a
  suggestion.
- **Adapter-dependent advice** fires only where the adapter table establishes
  the behavior. On Trino, `on_table_exists='replace'` with an enforced contract
  runs `create or replace` then `insert`, and `drop` removes the table during
  the build, so readers outside dbt can see an empty or missing table (a
  suggestion). `unique_key` and strategy changes are covered by the engine's
  `DBT011`/`DBT012`.
- **Incremental `unique_key` vs uniqueness tests.** With a manifest, an
  incremental model whose `unique_key` is not the column set of any of its
  `unique` / `unique_combination_of_columns` tests gets a suggestion (it never
  counts toward the verdict). It is checked only when the PR adds the model,
  changes its `unique_key` / materialization / strategy, or edits the yml that
  declares it; only for a strategy that matches on the key (`merge`,
  `delete+insert`, or the adapter's default when none is set); and not when the
  key is a single hash (`generate_surrogate_key`, `md5`, `hash`) of exactly a
  tested column set, or a tested key plus date/partition columns. A hash of more
  columns (an `updated_at`) or fewer is reported. With no strategy set, adapters
  without a known keyed default (Databricks, which shares its dialect with
  dbt-spark) are not checked. A hash whose inputs cannot be told (an
  expression in the key list, a Jinja variable) is not reported.
- **Macros, joins, docs and project files.** These rules are on the `summary`
  tier (one line in the summary, no inline comment). None of them counts toward
  the verdict by default, so none can request changes; like any finding, one of
  them keeps a run from showing APPROVE (COMMENT instead). Add a rule to
  `blockingRules` to make it block. Values they print (names, predicates,
  partition fields, paths) are shown as code.
    - `rule-catalog:macro-group-by-ordinal` (suggestion): an added
      `GROUP BY <n>` in a macro, where the SELECT list before position `n` is
      built by Jinja (a `{% for %}` loop, a `{% if %}` column, or an expression
      that renders a column list such as `{{ cols | join(', ') }}`). A fixed
      SELECT list is not reported. Positions are read across lines
      (`group by 1` then `, 2` is two positions); two or more positions on one
      line are `group-by-positional`;
    - `rule-catalog:jinja-concat-missing-space` (suggestion): SQL text joined
      with `~` to a macro call or variable with no space at the seam;
    - `dbt-patterns:redundant-join-predicate` (suggestion): a join predicate an
      earlier INNER join of the same chain already applies, that doesn't
      involve the joined relation. Reported only when the PR adds the line that
      holds the repeated predicate;
    - `dbt-project-rules:merge-no-incremental-predicates` (suggestion): a
      BigQuery incremental model that merges on `unique_key` into a partitioned
      table with no `incremental_predicates`. The strategy comes from the inline
      config, the manifest, or (without a manifest) the `+incremental_strategy`
      `dbt_project.yml` sets on the model's path; when it can't be told, nothing
      is reported;
    - `dbt-project-rules:macro-param-no-default` (warning): a parameter added
      to an existing macro or generic test without a default. Adapter variants
      (`<adapter>__name`, or a `<x>__name` the file dispatches), renamed
      parameters, and parameters inserted mid-signature (reported as
      `macro-param-shifted`) are not reported;
    - `dbt-project-rules:dispatch-kwarg-not-in-variant` (warning): an
      `adapter.dispatch` call now passes a keyword that an adapter variant in
      the repository (`default__` or `<adapter>__`) doesn't accept;
    - `dbt-project-rules:test-window-shrunk` (suggestion): a singular test's
      lookback window in its `WHERE`, `HAVING`, `QUALIFY` or `ON` got shorter
      (a window in a SELECT-list expression is not the tested row set);
    - `dbt-project-rules:yaml-parse-error` (warning): a dbt YAML file that
      parsed before the change no longer parses (often a key indented under the
      entry above it, which becomes a duplicate key). Only dbt project files are
      checked: `dbt_project.yml`, `packages.yml`, `dependencies.yml` and
      `selectors.yml` at the project root, and property files under the
      resource paths. Never `profiles.yml`, CI workflows or other YAML in the
      repository. The finding gives the parser's line and column and a fixed
      sentence; it never quotes the file. Several `<<:` merge keys are not a
      duplicate. A file over 256 KB, or with more than 5,000 keys in one
      mapping, is listed as not fully verified instead of checked;
    - `dbt-project-rules:quickstart-public-model-missing` (suggestion): a new
      model named like the models `.quickstart/quickstart.yml` lists in
      `public_models`, but not listed;
    - `dbt-project-rules:doc-block-missing` (warning): a new `doc('name')` in a
      yml that no docs block in the project defines, while the file's other
      `doc()` references resolve. When the project installs packages that are
      not in the repository, a name not found in the project is listed as not
      fully verified instead (it may come from a package);
    - `dbt-project-rules:package-lock-in-package` (suggestion): a
      `package-lock.yml` added to a dbt package (a repository with an
      `integration_tests/` project). A project without `profile:` is not taken
      for a package. The lock file is not quoted.

  A changed file outside dbt's roles (a CI workflow, `selectors.yml`) stays in
  the not-reviewed list; a YAML syntax check alone does not count as a review.
- **Limit:** a whole-file reformat (every line removed and re-added with other
  whitespace) can attribute existing catalog suggestions to the PR.
- **SQL that may not parse.** When the review's parser for the project's
  dialect reports a syntax or tokenization error in a changed model's compiled
  SQL (an unbalanced parenthesis, an unterminated string), the model gets a
  warning naming it, so the verdict is at least COMMENT. This is usually a real
  syntax error; confirm with `dbt compile` or a run. The parser's message is not
  shown.
- **dbt config / Jinja (`DBT0xx`).** A core **minijinja** parser reads
  `{{ config(...) }}` and the model body: incremental model without an
  `is_incremental()` guard, `merge`/`delete+insert` without a `unique_key`,
  microbatch lookahead without `lookback`, enforced contract without
  `on_table_exists`, `var()` without a default, **hardcoded relation** instead of
  `{{ ref() }}`/`{{ source() }}`, and materialization-change on diff.
- **Structural base-vs-head (`SC0xx`).** An AST comparison of the two model
  versions (no warehouse needed): `SELECT DISTINCT` added/removed, `UNION` ↔
  `UNION ALL`, `GROUP BY` grain shift, surrogate-key column-set change,
  `COALESCE`/`NVL` removed, a `WHERE` filter removed (output broadens), output
  type narrowed.
- **Engine proofs.** Query equivalence, column-lineage / DAG blast radius, PII
  classification, and the A–F grade — the only family that can `REQUEST_CHANGES`.

**Warehouse-dialect coverage.** Equivalence plans both sides through the engine, so a
dialect function the planner doesn't know would make the result *undecidable*. Rather
than enumerate every warehouse function, the engine **auto-stubs any unknown function**
found in the query — scanning the AST and registering a placeholder (classified
scalar vs aggregate by call context) so the plan succeeds across Snowflake / BigQuery /
Redshift / Databricks / Trino / DuckDB / Postgres / MySQL / Oracle / T-SQL / ClickHouse.
On top of that it normalizes dialect-only *syntax* DataFusion rejects: `QUALIFY`
(any dialect) → subquery form so window-filtered dedups decide; date-part keyword args
(`date_diff(d, d, DAY)`, `dateadd(DAY, …)`); raw `r'…'` strings; `SAFE.` prefix; dialect
cast type names; and array `UNNEST(split(…))`. A representative 39-construct battery
across 12 dialects all plan; anything still unrecognized stays *undecidable*, never wrong.

## How it works

1. **Risk-tiering (no LLM).** A deterministic pre-pass classifies the change on
   *data* signals — blast radius, PII/contract/source touch, materialization and
   incremental-logic changes — into `trivial` / `lite` / `full`. Expensive lanes
   only fire when the change warrants them. Any PII, source, contract, snapshot,
   or migration touch is always `full`.
2. **Engine-backed lanes (layer 1).** For each changed model the relevant lanes
   run against the Rust core over the parsed AST: lineage/impact, equivalence on
   before/after SQL, PII via the composite check, SQL grade, and AST
   anti-pattern lint (`altimate_core.check` → `lint.findings`). The catalog's
   regex twins (layer 2) for checks the engine covers are then dropped.
3. **AI reviewer lane (layer 3).** When a model is configured, the LLM reviewer
   runs **after** the deterministic lanes, grounded in their findings, and adds
   advisory comments on concrete defects in the changed files, graded by
   severity and confidence.
   It sees every changed dbt file, not only models: macros, singular data tests,
   snapshots, schema/source yml, seeds (the CSV header and row counts only, no
   data row) and project config such as `packages.yml` and `dbt_project.yml`, each
   labeled with its role, under per-kind quotas (models 12, macros 8, tests 4,
   yml 6; with `coverage` off, one 20-file cap applies instead). Related files are
   reviewed together, with manifest context where a manifest has facts for the
   file, and a dbt-grounded verifier then checks every AI comment against the
   code: refuted ones are dropped; unverifiable cross-file and speculative ones go
   to the summary, as do ones the verifier did not reach before its budget or
   timeout. Analyses, other project files and `.py` files are sent only when
   their opt-in switch is on (see
   [AI lane defaults](#ai-lane-defaults-cost-and-opt-ins)). The text of supporting
   files is masked before it is sent (credentials in URLs and credential-shaped
   values such as `password:` or `token:`); model SQL is sent as is. Connection
   profiles (`profiles.yml`) are never sent. The masking is best-effort (see
   [What is sent](#focused-ai-batches-and-the-test-gap-instruction) for the exact shapes it
   covers): an AWS key id, a Stripe key or another unlisted token in a yml value, a
   test comment or a macro default is not recognised, and an ordinary word after
   `Basic` or `Authorization:` can be masked. A package `git:` URL is printed as
   its host only. Findings are clamped to ≤ warning
   and never block; within a severity, the engine's findings are posted inline
   before AI ones, and AI comments take at most half the inline budget. An AI
   finding on a line outside the file's diff goes to the summary. Skipped (clean
   degrade) if no model is available. The repository's own review instructions
   (`CLAUDE.md`, `AGENTS.md`, `REVIEW.md` and similar files, read from the base
   commit) go with each call; see [Team conventions](#team-conventions).
4. **Rubric → verdict.** Findings map to a verdict by a versioned rubric (data,
   not prompt): any blocking-category `critical` → `REQUEST_CHANGES`; ≥3 warnings
   → risk pattern → `REQUEST_CHANGES`; only suggestions → `COMMENT`; nothing →
   `APPROVE`. Only layer-1 findings reach `critical`, so only the engine can
   block. In `comment` mode, `REQUEST_CHANGES` is posted as comments rather than
   blocking.
5. **Signed envelope.** The verdict is HMAC-signed (`ALTIMATE_REVIEW_SIGNING_KEY`)
   and includes the manifest hash, so it is replayable and tamper-evident.

## The safety invariant

Query equivalence is undecidable in general. An **undecidable** equivalence
result is not a finding: the model is listed as **not fully verified**
("equivalence could not be proven … verify with a data-diff"), which never
blocks and does not hold back approval by itself. The reviewer never claims a
refactor is unsafe when it could not prove it. A false "this is safe" is worse than a noisy suggestion, so
the rubric clamps unknown/low-confidence findings out of `critical`.

## Agent & skill

- Agent: `reviewer` (read-only) — `altimate --agent reviewer`.
- Skill: `/dbt-pr-review` — runs the verdict engine and presents the findings.
- Tool: `dbt_pr_review` — callable from any agent.
