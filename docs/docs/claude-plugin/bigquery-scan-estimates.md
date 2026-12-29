---
title: BigQuery scan estimates
description: Inspect BigQuery dry-run estimates before supported dbt commands execute.
---

# BigQuery scan estimates

Inspect BigQuery dry-run estimates before supported dbt commands execute.

## Watch it

<video controls muted playsinline preload="none" width="100%" poster="../../assets/videos/claude-mods/bigquery-scan-estimates.jpg" aria-label="Running /scan-cost shows an estimate over the limit, Claude's dbt run is held, and /allow-scan lets it through once.">
  <source src="../../assets/videos/claude-mods/bigquery-scan-estimates.mp4" type="video/mp4">
</video>

`/scan-cost` shows an estimate over the limit, Claude's `dbt run` is held, and `/allow-scan` lets it through once. The recording uses a sample estimate instead of a live BigQuery dry run.

## Before you start

Use a dbt project configured for BigQuery. The estimate starts the project's dbt adapter. This datamod calls Altimate Code's dbt tools, so it needs altimate-code 0.12.12 or later. See [installation and setup](setup.md).

## Use the datamod

```text
/scan-cost <model>
```

Scan estimates use BigQuery dry runs. **Snowflake and Databricks cost estimates are not supported.**

The check runs before Claude's `dbt run`, `build` or `show` of a single named model or inline query. For supported BigQuery commands, the scan check can hold a query above the configured `maxScanBytes` threshold (10 GiB by default). Inspect the estimate before using `/allow-scan` to allow that same unchanged command once. Setting the threshold to `0` disables holding commands. Only a command that names its query is estimated: `dbt show --inline <sql>` or a single plain model name such as `-s orders`. These commands run without an estimate and are never held, with a line under the command saying so:

- any other selection, such as tags, `+` graph operators or several models
- a command that sets its own target, defer state, `--vars`, project or `--full-refresh`
- every command while [`/target` or `/defer`](defer-and-target.md) adds `--target` or `--defer --state`, because those flags are added before the check runs

A query with no estimate, from a dry run that failed or gave only a lower bound, also runs, with a line saying why. This is not a universal spending limit.

`/scan-cost` with no model repeats the last estimate.

## Example workflow

Run /scan-cost for a specific model and inspect the estimate. If a supported command is held above the threshold, reduce the query scan or choose /allow-scan only when you intend to permit that exact command once.

## Troubleshooting

A failed or incomplete dry run may produce no usable estimate. Check the explanation and the target query instead of interpreting a missing estimate as zero cost. Snowflake and Databricks are not estimated.

See [data and query execution](mods.md#data-and-query-execution) for warehouse costs and local history handling, or return to [Claude Datamods](mods.md).
