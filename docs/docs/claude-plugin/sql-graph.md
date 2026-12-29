---
title: SQL graph
description: See a dbt model's CTEs, joins and groupings as a graph beside the chat.
---

# SQL graph

See a model's CTEs, joins and groupings as a graph instead of reading its SQL from top to bottom.

## Watch it

<video controls muted playsinline preload="none" width="100%" poster="../../assets/videos/claude-mods/sql-graph.jpg" aria-label="Running /sql-graph customers lists the CTEs and joins of the model, and pressing a row shows its SQL.">
  <source src="../../assets/videos/claude-mods/sql-graph.mp4" type="video/mp4">
</video>

`/sql-graph customers` lists the CTEs and joins of the model, and pressing a row shows its SQL.

## Before you start

Use a configured dbt project and the intended development warehouse target. See [installation and setup](setup.md).

## Use the datamod

```text
/sql-graph [model]
```

With no model name, the graph opens for the model Claude last read or edited. The pane lists the model's nodes in dependency order. Each row names the node, its kind and its inputs. Joins and groupings are named by their clause; filters and sorts are not shown as steps. Press a row to see that node's SQL. The model can be named as in dbt, in another letter case, or by its file path.

After Claude edits a model, the edit's result notes how many CTEs the model has and points to `/sql-graph`.

The graph is built on your machine from the model's compiled SQL. No Altimate Code tool or Altimate backend request is involved. When the compiled SQL is missing or older than the model, an ephemeral model it reads, a macro or `dbt_project.yml`, the plugin runs the project's own `dbt compile` once; like any compile, that can reach the warehouse. The manifest only tells what each table is: a model, a seed or a source. SQL longer than 20,000 characters for one node is cut, and the pane says so.

## Example workflow

Before asking Claude to restructure a long model, run `/sql-graph orders`. Follow which CTE feeds which, open the SQL of the CTE you want to change, and name it in your request to Claude.

## Limits

- The graph shows the model as it is now. It does not highlight what an edit changed.
- A manifest over 4 MiB is not read.
- A table function after `FROM` or `JOIN`, or a quoted name that differs from a CTE only in letter case, marks the graph as possibly incomplete.

## Troubleshooting

If several dbt projects below the session folder hold the model name, the pane says so; run `/sql-graph` with the model's file path. If compilation fails, fix the model first; [automatic compile and validation](automatic-compile-and-validation.md) shows dbt's error.

See [data and query execution](mods.md#data-and-query-execution) for warehouse costs and local data handling, or return to [Claude Datamods](mods.md).
