---
title: Defer and target
description: Run Claude's dbt commands against production state and the right target without typing the flags.
---

# Defer and target

Run Claude's dbt commands against production state and the right target, without anyone typing the flags.

## Watch it

<video controls muted playsinline preload="none" width="100%" poster="../../assets/videos/claude-mods/defer-and-target.jpg" aria-label="With /target dev and /defer on set, Claude's plain dbt build runs with the target and defer flags added.">
  <source src="../../assets/videos/claude-mods/defer-and-target.mp4" type="video/mp4">
</video>

`/target dev` and `/defer on` are set, and Claude's plain `dbt build` runs with the target and defer flags added.

## Before you start

Use a configured dbt project. `/target` works with any altimate-code version. Defer needs altimate-code 0.12.12 or later and the dbt Power User defer setting for the project. See [installation and setup](setup.md).

### Configure defer

Defer reads dbt Power User's `dbt.deferConfigPerProject` setting from `.vscode/settings.json`, keyed by the dbt project's path. Set it with dbt Power User in VS Code, or add it yourself:

```json
{
  "dbt.deferConfigPerProject": {
    "<path/to/dbt/project>": {
      "deferToProduction": true,
      "favorState": true,
      "manifestPathType": "local",
      "manifestPathForDeferral": "<folder containing the production manifest.json>"
    }
  }
}
```

`manifestPathForDeferral` must be a local folder that holds a production `manifest.json`. A remote manifest is not supported; download it to a local folder first. Without this setting, `/defer on` is refused with `no state directory is configured for this project (dbt.deferConfigPerProject)`.

## Use the datamod

```text
/defer on | off | status | reset
/target <name> | reset
```

- **Defer.** The plugin reads your dbt Power User defer setting. When defer is on, it adds `--defer --state <dir>` (and `--favor-state` when `favorState` is true) to the `build`, `run`, `test`, `compile`, `show` and `snapshot` commands Claude runs, unless the command already sets them. `/defer on` and `/defer off` override the setting for this session; `/defer reset` returns to it; `/defer status` shows the current state.
- **Target.** `/target <name>` adds `--target <name>` to Claude's dbt commands that do not name a target, for the rest of the session. `/target reset` stops adding it.

The status line shows the current state, for example `target: dev · defer to prod`; the defer name comes from the state folder's name. `/dbt-show`, its **Re-run** and the validation query after an edit carry the same flags, and the query results pane says so. Claude's command result says what the command ran as, and a line above the prompt shows the added flags until your next prompt.

## Example workflow

Run `/target dev` and `/defer on`, then ask Claude to build `orders`. Claude's `dbt build -s orders` runs with `--target dev --defer --state <dir>`, so upstream models are read from production instead of rebuilt in development. With `favorState` false, dbt uses a development relation when one exists.

## Limits

A command containing a word the plugin cannot parse, such as `$FLAGS`, `~/x` or a glob, is left as written. Commands you run yourself outside Claude are not changed.

While a target is set or defer is on, [BigQuery scan estimates](bigquery-scan-estimates.md) skip Claude's dbt commands: they run without an estimate and are never held.

## Troubleshooting

If `/defer on` is refused or `/defer status` reports defer as off, check the `dbt.deferConfigPerProject` entry for the project and that `manifest.json` exists in `manifestPathForDeferral`. If no flags are added, update altimate-code to 0.12.12 or later.

See [data and query execution](mods.md#data-and-query-execution) for warehouse costs and local data handling, or return to [Claude Datamods](mods.md).
