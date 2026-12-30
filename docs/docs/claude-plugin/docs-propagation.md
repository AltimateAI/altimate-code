---
title: Docs coverage and propagation
description: See undocumented columns and copy a column description to the downstream columns that carry the same value.
---

# Docs coverage and propagation

Write a column description once and copy it to the downstream columns that carry the same value, and see which columns are undocumented.

## Watch it

<video controls muted playsinline preload="none" width="100%" poster="../../assets/videos/claude-mods/docs-propagation.jpg" aria-label="Claude describes stg_orders.status, then /propagate copies the description to orders.status.">
  <source src="../../assets/videos/claude-mods/docs-propagation.mp4" type="video/mp4">
</video>

Claude describes `stg_orders.status`, then `/propagate` copies the description to `orders.status`.

## Before you start

Use a configured dbt project and the intended development warehouse target. This datamod calls Altimate Code's dbt tools, so it needs altimate-code 0.12.12 or later. See [installation and setup](setup.md). Propagation uses the compiled SQL already on disk and never starts `dbt compile`; run `dbt compile` first if the project has none.

## Use the datamod

- **Coverage.** After Claude edits a model's SQL and the model has undocumented columns, Claude is told the coverage, for example `X of Y columns documented`, and which output columns have no description. Coverage is as of the last `dbt compile`: until the edit's [compile and validation](automatic-compile-and-validation.md) check has run, it says it is from before the edit and does not count added, renamed or dropped columns. With `select *`, unaliased expressions or `UNION`, it counts only the columns in the manifest.
- **Propagation.** After Claude writes a column description in a model's YAML, the edit's result and a line above the prompt say how many downstream columns can take the same description, with **Propagate** and **Dismiss**.

```text
/propagate
```

`/propagate` opens a pane with a tick box for each candidate column. Tick the columns you want and press **Apply to N columns**; Claude then writes the YAML edits. `/propagate <model>.<column>` offers copies for any column you name. Columns the lineage cannot confirm are offered unticked as "Not sure". Doc blocks are shown as their text.

## Example workflow

Ask Claude to describe `stg_orders.status` in `schema.yml`. When the line offers downstream columns, run `/propagate`, keep the ticks on `orders.status` and any renamed copies, and press **Apply**.

## Limits

- Only columns that pass the value through unchanged or renamed are offered. Calculated columns are not.
- Up to three descriptions per edit are traced, and the pane keeps up to ten pending.
- The coverage line has no separate off switch.

## Troubleshooting

If nothing is offered, run `dbt compile` so the manifest has compiled SQL for column tracing, and check that the downstream column carries the value rather than a calculation from it.

See [data and query execution](mods.md#data-and-query-execution) for warehouse costs and local data handling, or return to [Claude Datamods](mods.md).
