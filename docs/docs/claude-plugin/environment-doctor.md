---
title: Environment doctor
description: Find a broken dbt setup at session start instead of in the middle of a task.
---

# Environment doctor

Find a broken dbt setup at session start, not in the middle of a task.

## Watch it

<video controls muted playsinline preload="none" width="100%" poster="../../assets/videos/claude-mods/environment-doctor.jpg" aria-label="The doctor reports missing packages at session start, Run dbt deps installs them, and /dbt-doctor tests the connection.">
  <source src="../../assets/videos/claude-mods/environment-doctor.mp4" type="video/mp4">
</video>

The doctor reports missing packages at session start, **Run dbt deps** installs them, and `/dbt-doctor` tests the connection.

## Before you start

Open Claude Code in a dbt project folder you trust. At session start the plugin runs the project's own dbt and Python to check them. See [installation and setup](setup.md).

## Use the datamod

At the start of an interactive session, the plugin checks the following. It does not run under `claude -p` or the SDK.

- dbt-core and the Python that runs it
- whether the profile's adapter is installed
- whether the packages in `packages.yml` or `dependencies.yml` are installed
- whether the manifest is older than the project's files, lists a file that is gone, or misses a new one

Problems show above the prompt with **Run dbt deps** or **Run dbt parse**, and Claude is told about them with your first prompt.

```text
/dbt-doctor
```

`/dbt-doctor` runs the same checks in a pane and also tests the warehouse connection straight away (`dbt debug`). **Check environment again** repeats all of them, including the connection test. Session start never tests the connection.

## Example workflow

Clone a project and start Claude Code. If `Packages: packages.yml is not installed` appears, press **Run dbt deps** before your first task. After editing models, run `/dbt-doctor` again; a stale manifest shows **Run dbt parse**.

## Troubleshooting

If the adapter check fails, install the adapter in the Python environment the project's dbt uses (`.venv` or `venv` in the project folder, otherwise `dbt` on `PATH`). If the connection test fails, check `profiles.yml` and your warehouse credentials.

See [data and query execution](mods.md#data-and-query-execution) for warehouse costs and local data handling, or return to [Claude Datamods](mods.md).
