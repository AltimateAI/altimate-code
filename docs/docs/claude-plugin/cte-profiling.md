---
title: CTE profiling
description: Measure CTE query timings to investigate slow dbt models.
---

# CTE profiling

Measure CTE query timings to investigate slow dbt models.

## Watch it

<video controls muted playsinline preload="none" width="100%" poster="../../assets/videos/claude-mods/cte-profiling.jpg" aria-label="Running /profile-ctes customers times each CTE, and the ranking is handed to Claude.">
  <source src="../../assets/videos/claude-mods/cte-profiling.mp4" type="video/mp4">
</video>

`/profile-ctes customers` times each CTE, and the ranking is handed to Claude.

## Before you start

Use a configured dbt project and the intended development warehouse target. This datamod calls Altimate Code's dbt tools, so it needs altimate-code 0.12.12 or later. See [installation and setup](setup.md).

## Use the datamod

```text
/profile-ctes <model>
```

The CTE profile pane fills with timing results as queries finish, ordered slowest first. Without a model argument, it uses the model last read or edited.

Profiling runs one `COUNT(*)` query per CTE, including the CTEs it depends on. Use the timings to identify where to investigate; they are measurements of those profiling queries, not guaranteed timings for the final model. It runs only when requested. **Stop** prevents the remaining CTE queries in the current profiling run from starting but cannot cancel a query already executing.

**Ask Claude to speed this up** (terminal) or **Ask Claude about the slowest** (desktop app) asks Claude which CTE to optimize first. Claude also receives the ranking with its next tool result. Each CTE is ranked by its share of the largest added time: slow, medium or quick in the terminal, and Hot, Warm or Cool in the desktop app.

## Example workflow

Choose a model with several CTEs and run the profiling command. Inspect the slowest results first, then ask Claude to examine the SQL and upstream dependencies before making an optimization. Profile again after the change to compare the same model under similar warehouse conditions.

## Limits

- The list stops at a CTE whose name is built by Jinja, and is marked incomplete.
- A CTE inside a Jinja block is refused.
- `is_incremental()` inside a macro is not detected, so the count covers the full history.

## Troubleshooting

If profiling fails, inspect the reported query error and confirm the model compiles and the warehouse is accessible. Treat cache state and warehouse load as possible timing influences; a profiling measurement is not a production runtime guarantee.

See [data and query execution](mods.md#data-and-query-execution) for warehouse costs and local history handling, or return to [Claude Datamods](mods.md).
