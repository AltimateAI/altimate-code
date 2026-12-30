---
title: Failed runs
description: Get an explanation or a fix for a failed dbt command with one press.
---

# Failed runs

Get an explanation or a fix for a failed dbt command with one press, instead of pasting errors back to Claude.

## Watch it

<video controls muted playsinline preload="none" width="100%" poster="../../assets/videos/claude-mods/failed-runs.jpg" aria-label="A dbt build fails on a test, and Explain has Claude say why without changing a file.">
  <source src="../../assets/videos/claude-mods/failed-runs.mp4" type="video/mp4">
</video>

A `dbt build` fails on a test, and **Explain** has Claude say why without changing a file.

## Before you start

Use a configured dbt project and the intended development warehouse target. See [installation and setup](setup.md).

## Use the datamod

When a `dbt run`, `test`, `build`, `seed`, `snapshot` or `retry` that Claude ran fails, the plugin collects the failed nodes from `run_results.json` together with the errors dbt printed. A line above the prompt lists them with three actions:

- **Explain** asks Claude to explain each failure without changing files.
- **Fix with Altimate Code** hands the failures to the Altimate Code agent through `/altimate-code:altimate`.
- **Dismiss** clears the line.

The line stays after you press Explain or Fix, so you can still press the other. It clears when a matching `run`, `test`, `seed`, `snapshot` or `build` passes: the same kind of command (or a build), the same selection, the same flags, the same folder and the same environment variables set in the command. A passing `dbt retry` does not clear it. A passing `dbt build` or `test` of a model clears that model's failed tests. The line hides after a later turn in which Claude edits other models.

## Example workflow

Ask Claude to run `dbt build`. When an `accepted_values` test fails, press **Explain** to understand why, then **Fix with Altimate Code** if you want the agent to repair it. Run the build again; the line clears when it passes.

## Limits

The datamod reads only the dbt commands Claude runs in its session. A failure is detected even when the shell command as a whole reports success, as long as `run_results.json` records it.

## Troubleshooting

If no failed nodes appear, check that dbt wrote `run_results.json` to the project's target path. A target path set by `DBT_TARGET_PATH` or `--target-path` is not followed.

See [data and query execution](mods.md#data-and-query-execution) for warehouse costs and local data handling, or return to [Claude Datamods](mods.md).
