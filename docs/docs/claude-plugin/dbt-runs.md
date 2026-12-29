---
title: dbt runs
description: Review every dbt command Claude ran and its results in one list.
---

# dbt runs

Review every dbt command Claude ran and its results in one list, even after the next command overwrites `run_results.json`.

## Watch it

<video controls muted playsinline preload="none" width="100%" poster="../../assets/videos/claude-mods/dbt-runs.jpg" aria-label="Running /runs lists the dbt commands Claude ran. One run is opened for its node results, then sent back to the prompt to re-run.">
  <source src="../../assets/videos/claude-mods/dbt-runs.mp4" type="video/mp4">
</video>

`/runs` lists the dbt commands Claude ran. One run is opened for its node results, then sent back to the prompt to re-run.

## Before you start

Use a configured dbt project and the intended development warehouse target. This datamod calls Altimate Code's dbt tools, so it needs altimate-code 0.12.12 or later. See [installation and setup](setup.md).

## Use the datamod

After Claude runs a `build`, `run`, `test`, `seed`, `snapshot`, `compile`, `retry` or `clone`, the run is recorded with its command, timings, counts and up to 50 node results, failures first. Claude also gets one line per run, for example `build: 41 ok, 2 errors: stg_orders, fct_sales`.

```text
/runs
```

`/runs` lists the runs newest first, with each run's command, when it ran and its result, for example `2 of 43 failed` or `43 of 43 passed`. Open a run for per-node results and errors. **Re-run** and **Re-run failed** put the command in your prompt box for you to send. **copy** (`c`) copies the command, and **Explain** asks Claude to explain the failures without changing files, with profile values removed from the messages.

Up to 50 runs per project are kept across sessions in Claude Code's plugin store on this machine. History is also limited by size, so fewer runs can be kept when runs have many nodes.

## Example workflow

After a long build with failures, run `/runs`, open the build, read the errors for each failed node, and press **Re-run failed** to retry only those nodes once Claude has fixed them.

## Limits

When dbt commands overlap or the target folder cannot be identified, the run is not recorded. Commands you run outside Claude's session are not recorded.

## Troubleshooting

If a run is missing, check that the command wrote `run_results.json` and that altimate-code is 0.12.12 or later.

See [data and query execution](mods.md#data-and-query-execution) for warehouse costs and local data handling, or return to [Claude Datamods](mods.md).
