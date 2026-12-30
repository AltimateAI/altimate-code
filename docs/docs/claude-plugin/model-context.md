---
title: Model context
description: Give Claude a model's real metadata from the dbt manifest when it reads the model.
---

# Model context

Give Claude a model's real metadata when it reads the model, so it does not guess from the SQL.

## Watch it

<video controls muted playsinline preload="none" width="100%" poster="../../assets/videos/claude-mods/model-context.jpg" aria-label="Claude reads orders.sql and answers questions about its tests and downstream dashboard without opening another file.">
  <source src="../../assets/videos/claude-mods/model-context.mp4" type="video/mp4">
</video>

Claude reads `orders.sql` and answers questions about its tests and downstream dashboard without opening another file.

## Before you start

Use a configured dbt project and the intended development warehouse target. See [installation and setup](setup.md). The project needs a `target/manifest.json`; run `dbt parse` or `dbt compile` if it is missing.

## Use the datamod

There is nothing to run. When Claude reads a model's `.sql` file, the plugin adds the following from the manifest, once per turn:

- materialization and relation
- columns with types, descriptions and tests
- model tests
- parent and child models, and depth upstream and downstream

A toast confirms it, for example `orders · 9 columns in schema.yml`. Set `info_toasts` to off in `/config` to hide this toast.

This datamod reads the manifest only. It runs no dbt command and no warehouse query.

## Example workflow

Ask Claude to read `models/orders.sql` and propose a change. Its answer uses the documented columns, their tests and the downstream models, so it can warn you before changing a tested column.

## Troubleshooting

If a model file is newer than the manifest, Claude is told that the context may be stale and that the project needs `dbt parse`. Run it to refresh the manifest.

See [data and query execution](mods.md#data-and-query-execution) for warehouse costs and local data handling, or return to [Claude Datamods](mods.md).
