---
title: Lineage
description: Follow model dependencies and column impact alongside Claude Code.
---

# Lineage

Follow model dependencies and column impact alongside Claude Code.

## Watch it

<video controls muted playsinline preload="none" width="100%" poster="../../assets/videos/claude-mods/lineage.jpg" aria-label="Claude reads a model and the lineage pane opens by itself, then /lineage stg_payments.amount shows which models and dashboards read the column.">
  <source src="../../assets/videos/claude-mods/lineage.mp4" type="video/mp4">
</video>

Claude reads a model and the lineage pane opens by itself, then `/lineage stg_payments.amount` shows which models and dashboards read the column.

## Before you start

Use a configured dbt project and the intended development warehouse target. See [installation and setup](setup.md).

## Use the datamod

```text
/lineage <model>
```

Open a model's upstream and downstream dependencies beside the chat. The pane also follows models Claude reads or edits. Select a model to follow its connections, or pick a column to inspect downstream reach. Large projects can be viewed as folders, ends only, or a list.

The pane opens on its own when Claude reads or edits a model, in a terminal at least 144 columns wide. In a narrower terminal, a line above the prompt says so with an **Open lineage** button; opening it by hand works at any width.

| Key | Action |
| --- | --- |
| `v` | Cycle views: graph, ends only, folders and list |
| `c` | Pick a column and show the models and dashboards that read it |
| `f` | Recenter on the model |
| `r` | Refresh |
| `a` | Ask Claude to explain the lineage |
| `u` / `d` | Move one step upstream or downstream; press again for the next neighbour |
| `b` | Go back to where the walk began |
| `[` / `]` | Fold or unfold a side |

Open a column directly with `/lineage <model>.<column>`. When a connected MCP server offers Altimate's `table_lineage` (Snowflake) or `databricks_table_lineage`, the pane also shows what the warehouse's query history records for the model's table, when you ask for the model.

Model relationships come from the dbt manifest. Without a manifest, the plugin can show a graph based on `ref()` and `source()` calls; richer column and exposure information needs dbt artifacts. Run `dbt compile` for compiled SQL used in column tracing. Untraceable models and filter-only or join-only column uses are distinguished from traced value flow, so an incomplete trace is not proof of no downstream impact.

## Example workflow

Start with a model you plan to change. Open its lineage with `/lineage stg_payments.amount`, follow an upstream model, then inspect downstream column reach before asking Claude to edit the SQL.

## Troubleshooting

If column details are missing, compile the project and confirm its manifest contains compiled SQL. A fallback model graph alone cannot establish complete column impact.

See [data and query execution](mods.md#data-and-query-execution) for warehouse costs and local history handling, or return to [Claude Datamods](mods.md).
