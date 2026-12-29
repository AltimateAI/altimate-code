---
title: Claude Datamods
description: Guides to the interactive dbt helpers the Altimate plugin adds to Claude Code.
---

# Claude Datamods

Claude Datamods (data mods for data engineering) bring dbt Power User features into Claude Code: panes beside the chat, lines above the prompt, and context that Claude receives while it reads, edits and runs your dbt project. Install the [Claude Plugin](setup.md) and open your dbt project before following a guide.

Most datamods act on their own when Claude reads, edits or runs dbt. The lineage pane follows Claude by itself, and the dbt check pane opens by itself when an edit's check finds a problem. The other panes open with a slash command.

Each guide opens with a short video of the datamod in a real Claude Code session. Waiting time in the videos is shortened.

## All Datamods

### While Claude reads and edits models

| Datamod | How it starts | What it does |
| --- | --- | --- |
| [Lineage](lineage.md) | Automatic, or `/lineage` | Shows where a model's columns come from and what reads them. |
| [Model context](model-context.md) | Automatic on read | Gives Claude the model's columns, tests, parents and children from the manifest. |
| [Automatic compile and validation](automatic-compile-and-validation.md) | Automatic on edit | Runs the edited model and compares its columns with `schema.yml`. |
| [Docs coverage and propagation](docs-propagation.md) | Automatic; `/propagate` | Reports undocumented columns and copies descriptions downstream. |
| [Project health](project-health.md) | Automatic; `/health` | Lists new DataPilot issues on the models Claude changed. |

### While Claude runs dbt

| Datamod | How it starts | What it does |
| --- | --- | --- |
| [Failed runs](failed-runs.md) | Automatic on failure | Offers Explain or Fix with Altimate Code for failed nodes. |
| [dbt runs](dbt-runs.md) | `/runs` | Keeps up to 50 runs per project with per-node results. |
| [Query results](query-results.md) | `/dbt-show`, or Claude's `dbt show` | Shows query rows as a table, with history and bookmarks. |
| [Defer and target](defer-and-target.md) | `/defer`, `/target` | Adds `--defer --state` and `--target` to Claude's dbt commands. |
| [BigQuery scan estimates](bigquery-scan-estimates.md) | Automatic before dbt runs; `/scan-cost` | Holds BigQuery commands that would scan more than your limit. |

### On request

| Datamod | How it starts | What it does |
| --- | --- | --- |
| [SQL graph](sql-graph.md) | `/sql-graph` | Shows a model's CTEs, joins and groupings as a graph. |
| [CTE profiling](cte-profiling.md) | `/profile-ctes` | Times each CTE and lists the slowest first. |
| [Raw SQL to a dbt model](raw-sql-to-model.md) | `/to-model` | Maps a raw query's tables to `ref()` and `source()` calls. |
| [Environment doctor](environment-doctor.md) | Session start; `/dbt-doctor` | Checks dbt, the adapter, packages and manifest freshness. |

## Requirements

Install the plugin from Altimate's marketplace. Anthropic's plugin directory may serve an older version without these datamods. See [installation and setup](setup.md).

CTE profiling, defer, BigQuery scan estimates, project health, docs coverage and propagation, dbt runs and raw SQL to a dbt model call Altimate Code's dbt tools and need altimate-code 0.12.12 or later. A datamod that cannot run says so where its result would appear. SQL graph runs on your machine and does not need Altimate Code's tools.

Datamods that need a linked Altimate workspace, such as team comments and `/integrations`, are hidden unless you turn on `workspaceMods`. With it on, `/integrations` manages the workspace connection offers, and `/integrations restore` brings back offers you dismissed. See the plugin's [integrations reference](https://github.com/AltimateAI/altimate-claude-plugin/blob/main/plugins/altimate-code/README.md#one-click-integrations).

## Settings

Change these in the plugin's options in `/config`. All are optional.

| Setting | Default | What it controls |
| --- | --- | --- |
| `dbt_mods` | on | When off, turns off automatic compile and validation, failed runs, query results, model context and the environment doctor. |
| `maxScanBytes` | 10 GiB | BigQuery scan limit for holding commands; `0` never holds. |
| `healthBlocksPush` | off | Refuses `git push` while new health issues remain. |
| `healthConfigPath` | empty | DataPilot config file, relative to the dbt project. |
| `commentsPollSeconds` | 900 | Needs `workspaceMods`. How often team comments are fetched, in seconds. |
| `commentsInContext` | on | Needs `workspaceMods`. Whether teammates' open comments on a model are sent to Claude. |
| `workspaceMods` | off | Shows the datamods that need a linked Altimate workspace: team comments and `/integrations`. |
| `integrationsBand` | on | Needs `workspaceMods`. Offers GitHub, Jira or Linear connections found on this machine. |
| `info_toasts` | on | Shows informational toasts; failures always show. |

## Data and query execution

The helpers run locally using your project's dbt and warehouse credentials. Automatic validation, previews, CTE profiling and the SQL graph's compile execute warehouse queries. Project health, the BigQuery scan estimate and `/profile-ctes` (when you run it) start the project's dbt adapter with write permission, without asking; project health runs at every interactive session start in a dbt project and has no off switch. These can incur charges. Use the intended development target and appropriate warehouse permissions.

With `workspaceMods` on and `commentsInContext` on, teammates' comment text on shared dbt docs is added to Claude's context.

The plugin counts its own use anonymously through Altimate Code's usage telemetry: session starts and which datamods are used, with no project, model, column or file names, SQL or session text. Set `ALTIMATE_TELEMETRY_DISABLED=true` to turn it off.

Tool results and model context that Claude reads become part of the conversation and reach its model provider. Saved query-pane rows and recorded dbt runs are stored locally in Claude Code's plugin store. Turning off `dbt_mods` does not delete saved history or bookmarks. Secret redaction in dbt messages is best effort; query results are not redacted.

See the plugin's [privacy documentation](https://github.com/AltimateAI/altimate-claude-plugin/blob/main/PRIVACY.md) and [full feature reference](https://github.com/AltimateAI/altimate-claude-plugin/blob/main/plugins/altimate-code/README.md) for details.
