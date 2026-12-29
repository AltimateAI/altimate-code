---
title: Project health
description: See only the DataPilot issues Claude introduced on the models it changed.
---

# Project health

See only the DataPilot issues Claude introduced, on the models it changed.

## Watch it

<video controls muted playsinline preload="none" width="100%" poster="../../assets/videos/claude-mods/project-health.jpg" aria-label="Claude adds a model with a hard-coded table, and /health lists the new issues.">
  <source src="../../assets/videos/claude-mods/project-health.mp4" type="video/mp4">
</video>

Claude adds a model with a hard-coded table, and `/health` lists the new issues.

## Before you start

Use a configured dbt project and the intended development warehouse target. This datamod calls Altimate Code's dbt tools, so it needs altimate-code 0.12.12 or later. See [installation and setup](setup.md). The `altimate-datapilot-cli` package must be installed in the project's Python environment.

## Use the datamod

The check runs without a command:

1. At session start, a baseline records the issues the project already has.
2. After a turn in which Claude changed model `.sql` or `.yml` files, the check runs again.
3. Issues the baseline did not have, on the models those files contain, are new. A line above the prompt names them, for example `1 new health issue · stg_orders: hard coded references · /health`.

```text
/health
```

`/health` lists the new issues with their severity and suggested fix.

### Block pushes on new issues

Set `healthBlocksPush` to on in `/config` to refuse `git push` while new issues remain, while the check cannot run, or before the check of your latest changes has finished. It is off by default; when off, issues are only shown.

Set `healthConfigPath` to a DataPilot config file, relative to the dbt project, to use your own checks instead of the defaults.

## Example workflow

Ask Claude to add a model. If it hard-codes a table reference, the issue appears after the turn. Run `/health`, then ask Claude to apply the suggested fix before you push.

## Limits

- Claude is not told about new issues on its own. It learns about them only when a push is refused.
- One check runs at a time and can take minutes, because the dbt adapter starts before DataPilot reads the manifest. The check writes its artifacts under `target/.altimate-plugin/`, not over the project's manifest.
- If the first check of a session finishes after you changed a model, that model's existing issues count as new.
- The check runs at every interactive session start in a dbt project (or any session with `healthBlocksPush` on) and after turns that change models. It starts the project's dbt adapter with write permission, without asking. It has no off switch; `healthBlocksPush` only controls the push gate.
- With the Fusion and dbt Cloud integrations, the check uses the project's own target folder.

## Troubleshooting

If `/health` reports that `altimate-datapilot-cli` is missing, install it in the project's Python environment and start a new session. If it reports an outdated package or a DataPilot error, upgrade the package or read the message it shows.

See [data and query execution](mods.md#data-and-query-execution) for warehouse costs and local data handling, or return to [Claude Datamods](mods.md).
