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

On top of that deterministic core, an **LLM reviewer** adds the contextual
judgment a static analyzer cannot — intent vs. the PR description, misleading
names, business-logic risk, and test coverage for the change — as **advisory**
comments that never block. The verdict is signed into a replayable envelope keyed
to your dbt manifest, so it is tamper-evident and reproducible.

## Architecture — three layers

The reviewer is three cooperating layers, ordered by trust. Each blocking
decision comes from the most authoritative layer that can decide it; the layers
below it fill gaps and add context without ever overriding a proof.

```text
┌──────────────────────────────────────────────────────────────────────┐
│ 3. LLM reviewer (advisory)                                             │
│    Reasons over the diff + compiled SQL + the PR description, GROUNDED  │
│    in layers 1–2. Catches intent mismatch, misleading names, business- │
│    logic risk, missing tests, cross-model inconsistency. Clamped to     │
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
| `--base <ref>` | Base git ref. Defaults to the pull request's target branch in CI (GitHub `pull_request.base.ref` or `GITHUB_BASE_REF`, GitLab `CI_MERGE_REQUEST_TARGET_BRANCH_NAME`), else the remote default branch. Always reduced to the merge-base with the head, so commits the base gained after the PR branched are never reviewed. In CI, a shallow checkout is handled: the target branch is fetched and the history deepened until the merge-base is found. If that fails (no `origin`, no access), the review stops with an error rather than diffing against another branch. |
| `--head <ref>` | Head git ref. Omit to review the working tree. |
| `--manifest <path>` | Path to the compiled `manifest.json`. When omitted, the reviewer walks up from the current directory to find the nearest `dbt_project.yml` and uses its adjacent `target/manifest.json`; the discovered path is logged to stderr. |
| `--mode comment\|gate` | `comment` never blocks; `gate` exits non-zero on `REQUEST_CHANGES`. |
| `--severity <level>` | Minimum severity to surface: `critical`, `warning`, `suggestion`. |
| `--post` | Post the verdict to the GitHub PR (uses `GITHUB_TOKEN` + the Actions event). |
| `--no-ai` | Disable the advisory LLM reviewer lane (no model calls / cost) — deterministic-only. |
| `--explain-tier` | Emit the classifier's tier-reason list on the verdict envelope so you can see why a diff was rated `trivial`, `lite`, or `full`. Reasons already surface in the PR comment for `full`-tier runs — this flag adds them to `trivial`/`lite` for debugging. |
| `--force-tier <tier>` | **[EXPERIMENTAL / bench debug]** Bypass the classifier and force `trivial` / `lite` / `full`. The verdict envelope carries `tierForced: true` and the classifier's original decision for audit. |
| `--json` / `--output <file>` | Emit the verdict envelope as JSON. |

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
      is currently *undecidable* — the reviewer reports a warning ("could not
      prove equivalent") rather than an `APPROVE`-on-proof. It never reports a
      false equivalence; it just can't prove some BigQuery refactors yet.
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
      # `dbt_prepare` is newer than the release pinned above: pin the first release
      # tag (or a commit SHA) that has it rather than a moving branch.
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
  directory of `manifest_path`. When `head` is set to a commit other than the
  checkout, preparation is skipped.
- **`full`:** also runs `dbt docs generate` for `catalog.json` (complete column
  types). That needs warehouse credentials in the profile.
- A head or base compile that fails is a warning: the review still runs, and the
  affected models are listed as not verified.

To build them yourself, compile the **merge-base**, not the base branch's tip:

```yaml
      - name: Compile the base into target-base/
        run: |
          git worktree add ../base "$(git merge-base origin/${{ github.base_ref }} HEAD)"
          (cd ../base && dbt deps && dbt compile --target-path "$GITHUB_WORKSPACE/target-base")
```

With `project_dir`, compile from that folder and write next to its own
`target/`: `(cd ../base/<project_dir> && dbt deps && dbt compile --target-path "$GITHUB_WORKSPACE/<project_dir>/target-base")`.

**Monorepos:** set `project_dir` to the folder holding `dbt_project.yml`. Only
changes inside it are reviewed, `manifest_path` is resolved relative to it, and
changes elsewhere are counted in the comment.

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
dropped on the next run. `--post` targets **GitHub** PRs (it reads `GITHUB_TOKEN` /
`GITHUB_REPOSITORY` and posts via the GitHub API). On other platforms (e.g. GitLab),
run with `--json`/`--output` and post the verdict using that platform's own API —
native GitLab posting is not yet built in.

The summary comment is updated in place only if the token's own account posted it.
For a personal access token, the account is the `/user` login. For Actions' own
`GITHUB_TOKEN`, it is `github-actions[bot]`. A GitHub App installation token cannot
read `/user`, so set `ALTIMATE_REVIEW_BOT_LOGIN` to the app's bot login (for example
`my-app[bot]`). Without it, outside Actions, each run posts a new summary comment
rather than risk editing another bot's comment. Inside Actions, an App token without
the variable is treated as `github-actions[bot]`: it never finds the summary it
posted earlier and adds a new one on every run, and if the PR already has a
`github-actions[bot]` summary it updates that one and no longer recognises its own
inline comments, so they are posted again. Set `ALTIMATE_REVIEW_BOT_LOGIN` whenever
the review posts with an App token.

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
                              # the engine is unknown. A project whose macros have variants for
                              # several adapters (`postgres__x`, `snowflake__x`) still gets advice
                              # on constructs one of those adapters lacks. Set true to see all of it.
reviewers: []                 # empty = risk-tier defaults; or pin lanes
ai: true                      # the advisory AI lane; false turns it off. Or an object, all keys
                              # optional and on by default; an unknown key fails the load
                              # (see "AI reviewer lane" below):
# ai:
#   enabled: true
#   coverage: true            # per-kind file quotas and hunk excerpts instead of a 20-file cap
#   contextCard: true         # dbt manifest context with each changed model
#   focused: true             # related files reviewed together in a few calls on larger PRs
#   otherFiles: true          # other/analysis files inside the project (.sql/.yml/.yaml)
#   pythonFiles: true         # changed Python files, inside or outside the project
#   verify: true              # the dbt-grounded verifier over the AI comments
#   conventions: true         # repo review instructions from the base branch (see below)
#   rulesOff: true            # stop posting 36 noisy rule types once the AI lane answers
#                             # (critical findings of those types are still posted)
#   rulesOn: []               # rule ids taken back out of that list
#   verifyRules: true         # verify the posted rule findings with the verifier (needs
#                             # `verify`); refuted ones are not posted, except critical ones
#   rulePolicy: true          # post-verification rule policy; or {noisyRules: [...]}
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
  "What the PR comment shows"). The advisory AI lane never blocks.
- **Upgrading a `gate` setup.** Before this policy, any critical finding in a
  `blockOn` category could block, including pattern rules such as the regex
  PII check. Now pattern-rule findings comment but don't block. To keep a
  pattern rule blocking, add its id to `rubric.blockingRules`. A blocking
  review is dismissed only by a later run that completed: when an engine call
  or a file failed, a check (such as PII) could not analyse a model, or a
  changed model had no compiled head SQL, the earlier block stays. A rerun also
  clears a block only if it could check at least what the blocking run could:
  a manifest, compiled base SQL (`target-base/`), and a manifest no older than
  the changed files. If the run that found a lineage break had a manifest and
  the rerun's `dbt compile` failed, the block stays; if neither run had one
  (or neither compiled the base, the Action's default), a clean rerun clears it.
  An `--all-projects` run has an input only if every project's run had it.

### Consumers outside dbt

A column removed or renamed can break readers the dbt DAG doesn't show. With a
manifest, the review reports:

- **Exposures and contracts.** Removing a column from a model that has
  `exposures` (dashboards, apps, ML) or an enforced contract names those
  consumers and suggests a deprecation period or a new model version.
  Downstream dbt models that select the column are reported separately, with
  the models named.
- **Contract vs `SELECT` (opt-in).** A new column missing from an enforced
  contract fails `dbt build`, so this is off by default. Turn it on with
  `checkContractColumns: true` when CI runs only `dbt parse` or `dbt compile`.
  A column the PR declares in a changed yml counts as declared even when the
  manifest predates the PR. It comments; it never blocks.
- **Explicit column lists (opt-in).** Some projects copy a model's columns
  into code outside dbt: an export or reverse-ETL script, a feature list, an
  API schema. Name those files and the list's pattern, and when a PR adds or
  removes a model's columns, each matching list must follow.

```yaml
consumerColumnLists:
  - files: "exports/**/*.py"                        # repo-relative glob
    pattern: "COLUMNS\\s*=\\s*\\[([^\\]]*)\\]"        # first capture group = the list
    model: fct_orders                               # omit: files that mention the model
```

### What the PR comment shows

- **One summary comment**, updated in place on every push, capped at about
  5,000 characters. Critical findings come first; anything that does not fit is
  counted, and the full list is always in the job log and the verdict envelope
  (`altimate review --json --output <file>`). Local CLI output is never truncated.
- **Repeated findings are grouped:** the same rule several times in one file
  (one finding per column of a grain test, say) is one finding listing each
  instance; critical findings stay separate. The same rule and message
  (ignoring model and column names) at the same severity on two or more models
  is one summary bullet listing the models, with each model's own names when
  they differ. Local CLI output lists every finding with its location.
- **Inline comments only on lines of the PR's diff.** Findings computed on
  compiled SQL, or on unchanged lines, stay in the summary.
- **No re-posting on reruns:** each inline comment carries the finding's
  fingerprint, so a push does not repeat findings already on the PR, and a
  non-blocking rerun with nothing new and the same headline as the bot's last
  review only updates the summary.
- **PII:** flagged only for PII columns the change newly exposes, not for
  columns the base already surfaced. That comparison needs the base version's
  SQL; when it can't be compiled, PII columns are reported as non-blocking
  warnings that may predate the PR. One case still blocks without a compiled
  base: the diff adds a highly sensitive column (an SSN, a passport or card
  number, a date of birth) to a `marts/` or `reporting/` model, the base file's
  own SQL cannot expose it (it does not name the column, select `*`, or call a
  macro), and the column reaches the model's output unmasked, directly or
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
  review fails, a check could not analyse a model, or a changed model has no
  compiled head SQL (its engine and PII checks were skipped), the comment names
  it and an otherwise clean verdict becomes COMMENT, never APPROVE (envelope
  `engineErrors` and `scope.unverified`); a real blocking finding still
  blocks. A project reviewed without `dbt compile` (parse-only) therefore never
  gets APPROVE for a changed Jinja model. A failure on one file marks that file
  unverified and the rest of the PR is still reviewed, and so does a changed
  model whose head or base version could not be read. SQL the engine cannot
  parse in your dialect is not an engine failure: the affected checks abstain
  on that model, and the model is listed as not fully verified (PII, structural
  diff, dbt config diff, column lineage). A Python model is not listed for
  these: the SQL checks cannot parse Python, so their abstention says nothing
  about it.
- **The gate clears itself:** when a completed rerun on the PR's current head
  no longer blocks, and could check at least what the blocking run could
  (manifest, compiled base, fresh manifest; see above), the earlier blocking
  altimate review for the same dbt
  project is dismissed after the new review is posted (needs
  `pull-requests: write`). "Current head" means the reviewed commit is the PR
  head, or the merge commit a `pull_request` checkout builds from it
  (`refs/pull/N/merge`). When either the reviewed commit or the PR head cannot
  be determined, the block stays. The run must also cover the whole PR: its
  base comes from the PR's target branch (the Action's default), or an explicit
  `base` whose merge-base is the target's current tip; a narrowed `base` (a
  later PR commit) keeps the block. A blocking verdict softened to COMMENT by
  `mode: comment` does not clear a block. Only reviews authored by a bot (or by
  the token's own user) are dismissed. A blocking review posted before reviews
  carried a project marker is never dismissed automatically, whichever project
  runs (an `--all-projects` run included): dismiss it by hand once.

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
connection fails (it cannot connect, the query fails, or it times out), that is
an engine error: the comment shows `data.diff failed (connection error)` (or
`query` / `timeout` / `unknown`), never the driver's message, which can quote
row values, and the run is neither approved nor allowed to clear an earlier
block until the diff runs. Data-diff never blocks on its own; it surfaces a
`warning` so a human confirms the data impact is intended.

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
   from `target/compiled/<project>/…` (HEAD) and `target-base/compiled/…` (BASE),
   produced by `dbt compile`. To enable full equivalence verdicts, compile both
   the base and head refs in CI (the base into `target-base/`, the Recce
   convention). A model without compiled SQL is never sent to the engine as raw
   Jinja: it is listed as **not verified** (with the reason) in the comment and in
   the envelope's `scope.unverified`, and the `dbt-patterns` lane still runs.

## What it checks — deterministic rule catalog

Every blocking signal is an AST/engine fact in the Rust core, not a regex on text.
The deterministic rules group into four families:

- **SQL anti-pattern lint (AST).** Parsed-SQL rules that a string literal or alias
  can't fool — e.g. outer-join filter in `WHERE` (silently turns a `LEFT JOIN` into
  an inner), NULL-propagating concat, `GREATEST`/`LEAST` over nullables,
  `DISTINCT` + window non-determinism, cast-division integer truncation, clock
  functions in a filter (non-idempotent), cast in a join key, `FULL OUTER`/
  cartesian (`JOIN` without a condition), `NOT IN (… NULL)`, sum-of-a-ratio,
  non-portable dialect functions, integer-multiplication overflow, PK-aware
  join fan-out, timezone-in-hash-key.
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
  changed in the PR:
    - a test that compares a model with itself (`dbt_utils.equality` or
      `equal_rowcount` against its own `ref`, or a `relationships` test pointing
      at its own column) passes by construction;
    - new tests that inherit `severity: warn` or an `error_if` threshold from
      `dbt_project.yml` report failures without failing the build;
    - a `dbt_project.yml` change that loosens those thresholds for a whole folder.
- **Incremental and snapshot semantics.** Config is read from the manifest
  (project, yml and inline, as dbt merges them) with the head's inline
  `{{ config() }}` on top. Formatting-only edits never count as a change.
    - an existing incremental model gains a column, or its `is_incremental()`
      filter changes, and the PR doesn't say how existing rows are handled
      (`--full-refresh`, a backfill, or forward-only) — a suggestion;
    - `partition_by` changes on an incremental model (needs a full refresh);
    - `on_schema_change='fail'` and the change adds or removes columns, so the
      first incremental run after merge fails;
    - a snapshot's `check_cols` or `strategy` changes (`.sql` or dbt 1.9+ yml
      snapshots), which can version every row on the next run;
    - `row_number()` dedup ordered only by a load timestamp (`loaded_at`,
      `ingestion_timestamp`) — a suggestion; loader sync columns such as
      `_fivetran_synced` are not flagged.
- **Opt-in: per-slice incremental runs.** For projects that run one slice per
  invocation (a tenant or region chosen by a var), list those vars:
  `incrementalSliceVars: [tenant]`. A `delete+insert` or `merge` model filtered
  by one of them must include the filtered column in `unique_key`, or one
  slice's run deletes or overwrites another's rows.
- **Adapter-dependent advice** fires only where the adapter table establishes
  the behavior. On Trino, `on_table_exists='replace'` with an enforced contract
  runs `create or replace` then `insert`, and `drop` removes the table during
  the build, so readers outside dbt can see an empty or missing table (a
  suggestion). `unique_key` and strategy changes are covered by the engine's
  `DBT011`/`DBT012`.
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
   advisory contextual comments (intent, naming, business logic, test coverage).
   It sees every changed dbt file, not only models: macros, singular data tests,
   snapshots, schema/source yml, seeds (diff only) and project config, plus other
   changed project files (analyses, CI and config yml, scripts) and changed Python
   files anywhere in the repository, each labeled with its role, under per-kind
   quotas (models 12, macros 8, tests 4, yml 6, other 8, Python 6; with `coverage`
   off, one 20-file cap applies instead). Related files
   are reviewed together, with manifest context where a manifest has facts for the
   file, and a dbt-grounded verifier then checks every AI comment against the code:
   refuted ones are dropped; unverifiable cross-file and speculative ones go to the
   summary, as do ones the verifier did not reach before its budget or timeout;
   unverifiable local comments with a valid evidence line stay inline (the rest are
   dropped). Findings are clamped to ≤ warning
   and never block. Skipped (clean degrade) if no model is available. Every part is
   on by default, so with a model configured the default review makes more model
   calls than the finder alone (the verifier, and more files per PR): more tokens and
   wall time per review. Each part can be turned off under `ai:` in
   `.altimate/review.yml` (for example `ai: { verify: false }`) or with its env
   variable set to `0` (`ALTIMATE_REVIEW_AI_COVERAGE`, `_CONTEXT_CARD`, `_FOCUSED`,
   `_OTHER_FILES`, `_PYTHON_FILES`, `_VERIFY`); `1` turns one on. `true`/`false`,
   `on`/`off` and `yes`/`no` are accepted too; an empty value counts as unset, and
   any other value is ignored (with a warning, printed once per value and only when
   the AI lane is enabled). `ai: false` turns the whole lane off.
   `ALTIMATE_REVIEW_AI_SYSTEM_PROMPT_FILE=<file>` replaces the finder's system
   prompt. The path must be absolute and outside the repository checkout (for
   example under `$RUNNER_TEMP`); a file inside the reviewed repository or the
   current directory's git work tree (or any work tree around them), a symlink to
   one, or a path whose resolution passes through a symlink inside one (also from
   an outside alias) is refused, since a PR could change it, and so is any file
   when neither resolves to a work tree. The error names the work tree it found;
   note that a home directory that is itself a git repository (dotfiles kept in
   git) is such a work tree, so files anywhere under it are refused.
   The repo's own review instructions go with each call, read from the base branch
   so a PR cannot change them: `.altimate/review.md`, `REVIEW.md`, `AGENTS.md`,
   `CLAUDE.md` and `.claude/CLAUDE.md` (at the root and in each directory above a
   file the review covers, so a dbt project's own `.altimate/review.md` next to its
   `.altimate/review.yml` applies to it), `.cursor/rules/*.mdc` (rules with `globs`
   or `alwaysApply`; manual rules with neither are skipped), `.cursorrules`,
   `.github/copilot-instructions.md`, `.coderabbit.yaml` `path_instructions` and
   `tone_instructions`, and the dbt/SQL/test sections of `CONTRIBUTING.md`, most
   specific first, up to 3,000 characters per call (`ai.conventions: false` or
   `ALTIMATE_REVIEW_CONVENTIONS=0` turns this off). A file that is a symlink at the
   base commit is skipped, and so is any instruction file that holds a private key
   or a service-account key: it is never sent to the model. In the other files,
   provider tokens (GitHub `ghp_…`, Slack `xox…`, OpenAI `sk-…`), AWS key ids, passwords in URLs and
   secret-named settings whose value looks like a credential are redacted; ordinary
   text such as `env_var('DBT_PASSWORD')` examples is left as written. The verifier reads a
   convention file's base-branch text, not the PR's edit of it.
   When the AI lane runs and answers, the rule findings are filtered too. 36 rule
   types that were almost never real defects on public dbt PRs are not posted on
   files the AI lane reviewed (`ai.rulesOff: false` or
   `ALTIMATE_REVIEW_RULES_OFF=0`/`off`/`false`/`no` keeps them, `ai.rulesOn: [ids]` keeps
   single types, `ALTIMATE_REVIEW_RULES_OFF=<path>.json` replaces the list with a
   JSON list of rule ids; the path must be absolute and outside the reviewed
   repository and the current directory's work tree, and is refused when neither
   resolves to a work tree, and a missing, unreadable or malformed list file stops the review
   before any lane runs; rule ids match in either spelling, `dbt_patterns:self_join`
   or `dbt-patterns:self-join`). With the verifier on (`ai.verify`), the rule
   findings that would be posted are verified too (critical ones are never
   dropped, so they are not sent; rule types off are sent too on files the AI lane
   does not send, and on a sent file whose finder call failed, since they are posted
   there), up to 40 per reviewed dbt project (`--all-projects` verifies each project
   on its own), warnings and the noisy
   types first (`ALTIMATE_REVIEW_AI_VERIFY_RULES_MAX_FINDINGS`); findings over the
   ceiling are posted unverified. The rule run is a second verifier run with its own
   token budget; on the default budget most of its batches answer without tools
   (forced at the budget), and those verdicts count. Refuted ones are not posted.
   `ai.verifyRules: false` or `ALTIMATE_REVIEW_AI_VERIFY_RULES=off` turns this step off
   (no rule finding is verified or dropped as refuted), and so does `ai.verify: false`.
   Then a rule finding is not posted when the verifier answered that it could not
   check it and it is a warning, or when its type is one of 7 noisy types and the
   verifier did not confirm it (`ai.rulePolicy: false` or
   `ALTIMATE_REVIEW_RULE_POLICY=0`). A rule finding that got no verdict (its batch
   failed, or it was over the ceiling) is posted, and so is one whose batch timed
   out (its verdict counts as no verdict). Critical rule
   findings are never dropped by any of these steps, nor is a repeat-merged comment
   that includes an AI finding. When the AI lane is skipped or fails (no model, dry
   run, provider error, timeout), the rule verifier does not run, none of the steps
   applies and every rule finding is posted as before; when only the rule verifier
   did not run, the rule types off still apply and every other rule finding is
   posted unchanged. The envelope counts what each step withheld, per instance as the
   verdict counts them (`rulesOff`, `rulesRefuted`, `rulePolicy`), and the PR comment
   gives the total per step.
4. **Rubric → verdict.** Findings map to a verdict by a versioned rubric (data,
   not prompt): any blocking-category `critical` → `REQUEST_CHANGES`; ≥3 warnings
   → risk pattern → `REQUEST_CHANGES`; only suggestions → `COMMENT`; nothing →
   `APPROVE`. Only layer-1 findings reach `critical`, so only the engine can
   block (the rule verifier and the rule-post policy never drop a critical rule
   finding). The rule-noise steps change what is posted, never the verdict: an
   engine warning that is refuted, turned off or dropped by the policy is not
   posted but still counts toward the ≥3 warnings (the summary counts it too), so
   neither the verifier nor text it reads, such as the PR description, can unblock
   a gate. When withheld findings change a project's verdict, the summary lists them (file
   and line, title, and why each was not posted; the first 10, the rest are in the
   envelope) and the envelope records them under
   `withheld`: the engine warnings that count toward a `REQUEST_CHANGES`, or every
   withheld finding when they alone keep the verdict from `APPROVE`. With
   `--all-projects`, the merged summary shows the lists of the projects whose verdict
   equals the merged one; a project below it has its list left out, and the findings
   on that list are not counted. In `comment` mode, `REQUEST_CHANGES` is posted as comments rather than
   blocking.
5. **Signed envelope.** The verdict is HMAC-signed (`ALTIMATE_REVIEW_SIGNING_KEY`)
   and includes the manifest hash, so it is replayable and tamper-evident.

## The safety invariant

Query equivalence is undecidable in general. An **undecidable** equivalence
result is always a `warning` with `confidence: unknown` — **never** a block. The
reviewer never claims a refactor is unsafe when it could not prove it; it asks you
to verify with a data-diff instead. A false "this is safe" is worse than a noisy
warning, so the rubric clamps unknown/low-confidence findings out of `critical`.

## Agent & skill

- Agent: `reviewer` (read-only) — `altimate --agent reviewer`.
- Skill: `/dbt-pr-review` — runs the verdict engine and presents the findings.
- Tool: `dbt_pr_review` — callable from any agent.
