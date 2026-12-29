---
title: Raw SQL to a dbt model
description: Turn a raw SQL query into a dbt model with ref() and source() calls from the manifest.
---

# Raw SQL to a dbt model

Turn a raw SQL query into a dbt model whose tables are `ref()` and `source()` calls.

## Watch it

<video controls muted playsinline preload="none" width="100%" poster="../../assets/videos/claude-mods/raw-sql-to-model.jpg" aria-label="Running /to-model turns scratch.sql into a dbt model with ref() calls, and the pane shows its columns after dbt compile.">
  <source src="../../assets/videos/claude-mods/raw-sql-to-model.mp4" type="video/mp4">
</video>

`/to-model` turns `scratch.sql` into a dbt model with `ref()` calls, and the pane shows its columns after `dbt compile`.

## Before you start

Use a configured dbt project and the intended development warehouse target. This datamod calls Altimate Code's dbt tools, so it needs altimate-code 0.12.12 or later. See [installation and setup](setup.md). The project needs a `target/manifest.json`.

## Use the datamod

```text
/to-model <model_name> [path/to/query.sql]
```

With no path, the datamod uses the text you selected. The model name must be a dbt identifier: letters, digits and underscores.

The pane shows each table in the query and its match in the manifest:

- **✓ exact**: the same table, including one written in other capitals, with fewer name parts, or as a declared source
- **? check**: several tables match equally, or the table is the model being written
- **✗ none**: no match; add the table as a source

Tables that need a decision (**? check** or **✗ none**) are listed one row each; the tables that map as they stand are one "mapped" line. Claude is then asked to write the model with exactly those replacements, and to ask you before adding sources for unmatched tables. After a `dbt compile` that names the model, the pane shows **Created** with its columns and inputs, or **Failed** with dbt's first error line.

## Example workflow

Save an ad hoc query over `main.raw_orders` and `main.raw_payments` as `scratch.sql`, then run `/to-model order_totals scratch.sql`. Check the matches, answer Claude's question about any unmatched table, and review the new `order_totals.sql`.

## Troubleshooting

If every table shows no match, run `dbt compile` to refresh the manifest and check that the query uses the same database and schema names as the project.

See [data and query execution](mods.md#data-and-query-execution) for warehouse costs and local data handling, or return to [Claude Datamods](mods.md).
