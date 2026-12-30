---
title: Automatic compile and validation
description: Inspect dbt compilation errors and column differences after model edits.
---

# Automatic compile and validation

Inspect dbt compilation errors and column differences after model edits.

## Watch it

<video controls muted playsinline preload="none" width="100%" poster="../../assets/videos/claude-mods/automatic-compile-and-validation.jpg" aria-label="Claude renames a column, the dbt check pane shows the mismatch with schema.yml, and Check again passes once the documentation is updated.">
  <source src="../../assets/videos/claude-mods/automatic-compile-and-validation.mp4" type="video/mp4">
</video>

Claude renames a column, the dbt check pane shows the mismatch with `schema.yml`, and **Check again** passes once the documentation is updated.

## Before you start

Use a configured dbt project and the intended development warehouse target. See [installation and setup](setup.md).

## Use the datamod

After Claude edits a model's `.sql` file, by Edit, Write or a shell command such as `sed -i`, the plugin compiles and executes a one-row preview with `dbt show --limit 1`. It compares the returned columns with the model's documented columns in `schema.yml` and feeds the result back to Claude.

- A line above the prompt shows the latest check, with **Details** and **Dismiss**.
- A hard-coded table is flagged with the `ref()` to use, for example `hardcoded main.stg_orders: use {{ ref('stg_orders') }}`.
- A problem opens the **dbt check** pane with column differences or dbt's error.
- Use **Details** to reopen the pane and **Check again** after a fix.
- If the query returns no rows, or the model documents no columns, the check says columns were not compared.

A shell command is checked for up to three models. Commands run by a subagent are not checked, and neither is a command that also runs `dbt run`, `build`, `compile` or `show`; that run reports on the model instead.

This is a real warehouse query, not just a syntax check. A one-row limit does not guarantee a small scan. These checks supplement your project's dbt tests; they do not establish full data correctness.

To disable automatic compile/validation and the other dbt helpers controlled by this option, set the plugin's `dbt_mods` option to `false` in `/config`.

This option is not a global switch for every plugin feature. In particular, BigQuery scan checks have their own `maxScanBytes` setting.

## Example workflow

Ask Claude to change one model. Wait for the check result above the prompt, open Details if it reports a problem, and inspect the error or column comparison. Correct the model or its schema documentation, then use Check again.

## Troubleshooting

If dbt cannot run, use /dbt-doctor and check the project environment, adapter, and warehouse connection. If columns were not compared, inspect whether the query returned a row and whether schema.yml documents the model columns.

See [data and query execution](mods.md#data-and-query-execution) for warehouse costs and local history handling, or return to [Claude Datamods](mods.md).
