---
title: Claude Plugin
description: Use Altimate's data engineering tools and interactive dbt helpers inside Claude Code.
---

# Claude Plugin

The Altimate Code plugin brings data engineering tools and dbt helpers into Claude Code. Ask Claude to investigate a model, trace a column, or inspect your warehouse, and inspect lineage, validation feedback, and query results alongside the conversation.

Claude can call Altimate's tools directly through the plugin's MCP server or through the CLI when MCP tools are unavailable. These tool calls do not run a second language model. Longer tasks can also be delegated to the Altimate Code agent, using its configured model provider.

## Get started

Want to see it in action first? Watch the [Plugin demos](demos.md).

1. [Install the plugin and configure Altimate Code](setup.md).
2. Open Claude Code in your dbt project.
3. [Use Claude Datamods](mods.md) to inspect the work as you go.

## Explore your dbt project

| Capability | What it helps you do |
| --- | --- |
| [Lineage](lineage.md) | Follow upstream dependencies and downstream column reach beside the chat. |
| [Model context](model-context.md) | Give Claude a model's columns, tests and dependencies when it reads the model. |
| [Automatic compile and validation](automatic-compile-and-validation.md) | See dbt errors and column mismatches after model edits. |
| [Failed runs](failed-runs.md) | Explain or fix a failed dbt command with one press. |
| [Query results](query-results.md) | Preview rows, rerun queries, and keep bookmarks. |
| [dbt runs](dbt-runs.md) | Review every dbt command Claude ran and its results. |
| [SQL graph](sql-graph.md) | See a model's CTEs, joins and groupings as a graph. |
| [CTE profiling](cte-profiling.md) | Measure CTE query timings to investigate slow SQL. |
| [Defer and target](defer-and-target.md) | Run Claude's dbt commands against production state and the right target. |
| [BigQuery scan estimates](bigquery-scan-estimates.md) | Hold BigQuery commands that would scan more than you allow. |
| [Project health](project-health.md) | See the DataPilot issues Claude introduced. |
| [Docs coverage and propagation](docs-propagation.md) | Find undocumented columns and copy descriptions downstream. |
| [Raw SQL to a dbt model](raw-sql-to-model.md) | Turn a raw query into a model with `ref()` and `source()` calls. |
| [Environment doctor](environment-doctor.md) | Find a broken dbt setup at session start. |

See [Claude Datamods](mods.md) for how each datamod starts and the settings that control them.

For example, ask Claude:

```text
Trace the revenue column in fct_orders back to its sources and show
which downstream models depend on it before changing its calculation.
```

The plugin works with your local project and warehouse credentials. Tool output that Claude reads becomes part of the conversation and reaches its model provider. See [data handling](mods.md#data-and-query-execution) before using it with sensitive data.

For the existing agent-delegation and workspace workflows, see [Using Altimate with Claude Code](../data-engineering/guides/using-with-claude-code.md).
