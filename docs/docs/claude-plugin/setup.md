---
title: Install the Claude Plugin
description: Install Altimate's Claude Code plugin and prepare a dbt project for Claude Datamods.
---

# Install and setup

## Prerequisites

- Claude Code installed and signed in. Interactive panes require a Claude Code build that supports hooks modules.
- Node.js 20 or later and Altimate Code 0.12.12 or later. Use the latest release for current tools and fixes.
- For dbt datamods, a trusted dbt project with its adapter, Python environment, and warehouse connection configured.

## Install Altimate Code

```bash
npm install -g @altimateai/altimate-code
altimate-code --version
```

The plugin expects `altimate-code` on your `PATH`. Run the version command in the terminal where you will start Claude Code.

For tasks delegated to the Altimate Code agent, launch `altimate-code` and use `/connect` to configure its model provider. Direct data-tool calls do not need a second model provider. Configure the warehouse connections your task needs under [Warehouses](../configure/warehouses.md).

## Install the plugin

Run these commands in your terminal:

```bash
claude plugin marketplace add AltimateAI/altimate-claude-plugin
claude plugin install altimate-code@altimate-claude-plugin
claude plugin list
```

Use Altimate's marketplace for the current plugin. A copy installed from Anthropic's directory may be an older reviewed release without the latest datamods. If you have both copies, use `claude plugin list` to find the older copy's exact ID and uninstall that copy with `claude plugin uninstall <plugin-id>`.

Start a new Claude Code session in your project after installation.

## Try it in a dbt project

1. Open the folder containing `dbt_project.yml` in Claude Code.
2. Make sure the project's dbt can connect using your intended development target. The helpers use dbt from the project's `.venv` or `venv`, falling back to `dbt` on `PATH`.
3. Run `dbt compile` to prepare compiled lineage metadata. This can access your warehouse.
4. In Claude Code, run `/lineage <model>` with a model from your project.
5. Run `/dbt-show <model>` to preview query results. This executes a warehouse query.

You can also ask a data question in ordinary language, or use `/altimate-code:altimate <task>` to explicitly hand work to Altimate Code.

Continue with [Claude Datamods](mods.md) for the individual panes, automatic checks, and controls.

## Update

```bash
claude plugin marketplace update altimate-claude-plugin
claude plugin update altimate-code@altimate-claude-plugin
npm install -g @altimateai/altimate-code@latest
```

Restart Claude Code after updating.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| `altimate-code` is not found | Install the CLI and verify `altimate-code --version` succeeds in the same terminal. |
| Plugin commands are missing | Check `claude plugin list`, enable the Altimate marketplace copy, then start a new session. |
| Tools work but panes are missing | Check that your Claude Code build supports hooks modules and update both the plugin and Altimate Code. |
| dbt could not be run | Check the project's dbt environment and adapter. Use `/dbt-doctor` to inspect setup and connection problems. |
| Lineage lacks columns | Run `dbt compile` and check the project's manifest. See [lineage limitations](lineage.md). |
| Agent delegation reports no provider | Open `altimate-code` and configure a provider with `/connect`. |

See the [plugin README](https://github.com/AltimateAI/altimate-claude-plugin/blob/main/plugins/altimate-code/README.md) for current compatibility and configuration details.
