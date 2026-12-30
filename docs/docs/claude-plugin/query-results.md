---
title: Query results
description: Preview dbt query rows and manage local query history and bookmarks.
---

# Query results

Preview dbt query rows and manage local query history and bookmarks.

## Watch it

<video controls muted playsinline preload="none" width="100%" poster="../../assets/videos/claude-mods/query-results.jpg" aria-label="Running /dbt-show opens the rows of a model, then of a SQL query, and the query is bookmarked.">
  <source src="../../assets/videos/claude-mods/query-results.mp4" type="video/mp4">
</video>

`/dbt-show` opens the rows of a model, then of a SQL query, and the query is bookmarked.

## Before you start

Use a configured dbt project and the intended development warehouse target. See [installation and setup](setup.md).

## Use the datamod

```text
/dbt-show <model>
```

You can also preview SQL:

```text
/dbt-show select 1 as example_value
```

The results pane shows up to 50 rows for `/dbt-show`. It also captures supported `dbt show` commands Claude runs.

- **Re-run** executes the query again when the original command can be safely reconstructed.
- **Bookmark** keeps a query and its saved rows.
- The pane lists the last 20 queries and your bookmarks across sessions.
- **Clear history** removes unbookmarked history; bookmarks and their rows remain.
- `k` / `j` move the selected row, and `t` opens that row as a record.

Saved previews are bounded: up to 50 rows per query and cells truncated at 200 characters. Rows are capped at about 32 KiB per query, but inline SQL is never cut, so one entry can be larger. For complete results, query the warehouse directly or ask Claude to run the query without a limit.

## Example workflow

Run a model preview, inspect its columns and values, and bookmark the query if you want to return to it. After editing the model, use Re-run when available to inspect fresh output. A saved preview is a past result until you run it again.

## Troubleshooting

If Re-run is unavailable, run a new /dbt-show command with an explicit model or SQL query. Commands that depend on shell variables or complex shell setup may not be reconstructible. Empty results and truncated cells are not evidence that the full dataset is empty or has the displayed length.

See [data and query execution](mods.md#data-and-query-execution) for warehouse costs and local history handling, or return to [Claude Datamods](mods.md).
