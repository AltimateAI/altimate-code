---
title: Permissions — Altimate Code
description: "Set allow, ask, or deny permissions for Altimate Code tool actions globally or per-project."
---

# Permissions

Permissions control which tools agents can use and what actions they can perform.

## Permission Levels

| Level | Behavior |
|-------|----------|
| `"allow"` | Tool runs without confirmation |
| `"ask"` | User is prompted before each use |
| `"deny"` | Tool is blocked entirely |

## Global Permissions

Set in `altimate-code.json`:

```json
{
  "permission": {
    "read": "allow",
    "glob": "allow",
    "grep": "allow",
    "list": "allow",
    "edit": "ask",
    "write": "ask",
    "bash": "ask",
    "webfetch": "ask",
    "websearch": "ask"
  }
}
```

## Pattern-Based Permissions

For tools that accept arguments (like `bash`), use pattern matching:

```json
{
  "permission": {
    "bash": {
      "*": "ask",
      "dbt *": "allow",
      "git status": "allow",
      "git diff *": "allow",
      "rm *": "deny",
      "DROP *": "deny"
    }
  }
}
```

Patterns are matched in order, and the **last matching rule wins**. Use `*` as a wildcard. Place your catch-all `"*"` rule first and more specific rules after it.

For example, with `"*": "ask"` first and `"rm *": "deny"` after it, all `rm` commands are denied while everything else prompts. If you put `"*": "ask"` last, it would override the deny rule.

## Per-Agent Permissions

Override permissions for specific agents:

```json
{
  "agent": {
    "builder": {
      "permission": {
        "write": "deny",
        "edit": "deny",
        "bash": {
          "*": "deny",
          "SELECT *": "allow",
          "dbt docs *": "allow"
        }
      }
    }
  }
}
```

The `analyst` agent's shell and built-in write tools (file edits, SQL writes, memory saves and the other built-in tools that change state) stay denied even if its permission config allows them. Training entries remain available through `training_save` and `training_remove`, and analyst can create session scratch tables. MCP and custom tools follow your config, so a global `"*": "allow"` turns them on for analyst too, including ones that write. Config can still restrict analyst further.

Rules are evaluated in order and the last matching rule wins, so put a `"*"` rule before the more specific patterns it should not override.

## All Permissioned Tools

| Tool | Supports Patterns | Description |
|------|-------------------|-------------|
| `read` | Yes | Read files |
| `edit` | Yes | Edit files |
| `write` | Yes | Write files |
| `glob` | Yes | Find files |
| `grep` | Yes | Search files |
| `list` | Yes | List directories |
| `bash` | Yes | Shell commands |
| `sql_execute_write` | Yes | SQL write operations (INSERT, UPDATE, DELETE, etc.) and SQL that cannot be parsed |
| `finops_databricks_savings` | Yes | Databricks savings check; asks by default, since it can start a stopped warehouse. Patterns match the connection it runs on, the default one when the call names none |
| `finops_snowflake_savings` | Yes | Snowflake savings check; asks by default, since it can resume a suspended warehouse. Patterns match the connection it runs on, the default one when the call names none |
| `task` | Yes | Spawn subagents |
| `lsp` | Yes | LSP operations |
| `skill` | Yes | Execute skills |
| `external_directory` | Yes | Access outside project |
| `webfetch` | No | Fetch web pages |
| `websearch` | No | Web search |
| `codesearch` | No | Code search |
| `question` | No | Ask user questions |
| `todowrite` | No | Write tasks |
| `todoread` | No | Read tasks |
| `doom_loop` | No | Loop detection |

## Environment Variable

Set permissions via environment variable:

```bash
export ALTIMATE_CLI_PERMISSION='{"bash":"deny","write":"deny"}'
altimate
```

## Yolo Mode

Auto-approve all permission prompts without asking. Useful for CI/CD pipelines, benchmarks, scripted workflows, and trusted environments.

**CLI flag (works with any subcommand):**

```bash
altimate-code --yolo run "build all dbt models"
altimate-code --yolo                              # launches TUI in yolo mode
```

**Environment variable:**

```bash
export ALTIMATE_CLI_YOLO=true
altimate-code run "analyze my queries"
```

The fallback `OPENCODE_YOLO` env var is also supported. When both are set, `ALTIMATE_CLI_YOLO` takes precedence. Setting it to `false` disables yolo even if `OPENCODE_YOLO=true`.

**Safety:** Explicit `deny` rules in your config are still enforced. Deny rules throw an error *before* any permission prompt is created, so yolo mode never sees them. If you've denied `rm *` or `DROP *`, those remain blocked even with `--yolo`.

When yolo mode is active in the TUI, a `△ YOLO` indicator appears in the footer status bar.

## Recommended Configurations

### Data Engineering (Default, Balanced)

A good starting point for most data engineering workflows. Allows safe read operations, prompts for writes and commands:

```json
{
  "permission": {
    "read": "allow",
    "glob": "allow",
    "grep": "allow",
    "list": "allow",
    "edit": "ask",
    "write": "ask",
    "bash": {
      "*": "ask",
      "dbt *": "allow",
      "git status": "allow",
      "git diff *": "allow",
      "git log *": "allow",
      "ls *": "allow",
      "cat *": "allow",
      "rm *": "deny",
      "DROP *": "deny",
      "DELETE *": "deny",
      "TRUNCATE *": "deny"
    },
    "external_directory": "ask"
  }
}
```

### Strict (Production-Adjacent Work)

When working near production systems. Blocks destructive operations entirely and requires confirmation for everything else:

```json
{
  "permission": {
    "read": "allow",
    "glob": "allow",
    "grep": "allow",
    "list": "allow",
    "edit": "ask",
    "write": "ask",
    "bash": {
      "*": "ask",
      "dbt *": "ask",
      "git status": "allow",
      "rm *": "deny",
      "DROP *": "deny",
      "DELETE *": "deny",
      "TRUNCATE *": "deny",
      "ALTER *": "deny",
      "git push *": "deny",
      "git reset *": "deny"
    },
    "external_directory": "deny"
  }
}
```

With `external_directory: "deny"`, the bash tool refuses a command whose literal text names a path outside the project. It checks arguments and option values (`--out=/x`, `-o/x`, `key=/x`), programs run by path, redirection targets and the words after them, heredoc arguments, assignment and array values, `for`/`[[ ]]`/`case` words, `cd`/`pushd`/`popd` and `env -C` directories, and literal `sh -c`, `eval`, `env -S` and `find -exec` strings. Each path is resolved in the directory its command runs in, through symlinks, with `..` applied after the symlink the way the kernel does (`lnk/../x`). Directories you allow under `external_directory` keep working. A `"*": "deny"` also removes the default allow for skill directories, reference directories and the CLI temp directory, so bundled skill scripts and reference files stored there are refused unless you allow those directories again. The tool-output directory stays allowed.

Some forms are refused because the guard cannot follow them: a loop or function body that changes directory, more than 32 possible working directories, a directory-stack rotation (`pushd +1`), `~-`, another user's `~name`, and `sh -c`/`eval` nested more than three levels deep.

Deliberate exceptions: character devices (`/dev/null`, `/dev/fd/N`), programs in system binary directories run by full path (`/usr/bin/env`), the pattern or program operand of `grep`/`sed`/`awk`/`rg` (`grep /etc/ f`), separator values (`cut -d/`, `IFS=/`, `tr` operands), and text below a top-level entry that does not exist (`echo /api/v1`) unless a parent-creating program (`mkdir`, `install`, `cp`, `rsync`, …) is given it.

This is a guard rail, not a sandbox. It sees only literal command text. Paths built at run time (`$HOME/x`, `$(pwd)/..`, globs, `cd "$dir"`), files a program opens on its own (`python -c "open('/etc/hosts')"`, an awk program that reads a file, a script that writes to `/tmp`), heredoc bodies and directories from `CDPATH` are not checked. Use a container or VM when you need isolation.

### Per-Agent Lockdown

Give each agent only the permissions it needs:

```json
{
  "agent": {
    "analyst": {
      "permission": {
        "webfetch": "deny",
        "websearch": "deny"
      }
    },
    "builder": {
      "permission": {
        "sql_execute_write": "ask",
        "bash": {
          "*": "ask",
          "dbt *": "allow",
          "rm -rf *": "deny"
        }
      }
    }
  }
}
```

## How Permissions Work

When the agent wants to use a tool, the permission system evaluates your rules in order:

1. **Config rules** from `altimate-code.json`
2. **Agent-level rules** for per-agent overrides
3. **Session approvals** for patterns you've approved with "Allow always" during the current session

If a rule matches, it applies. If no rule matches, the default is `"ask"`, which means you'll be prompted.

When prompted, you have three choices:

| Choice | Effect |
|--------|--------|
| **Allow once** | Approves this single action |
| **Allow always** | Approves this pattern for the rest of the session |
| **Reject** | Blocks the action (optionally with feedback for the agent). The agent carries on without it and answers with what it has |

To stop the agent instead, press **Esc** or **Ctrl+C** at the prompt in the TUI, or **Stop** in the VS Code extension. When a subagent is asking, **Esc** opens the feedback box instead: reject the action, then interrupt the session as usual. Do the same in interactive `altimate run`.

To end the turn when you reject an action, set `"continue_loop_on_deny": false` under `"experimental"` in your config.

"Allow always" approvals persist for your current session only. They reset when you restart Altimate Code.

### Commands that run without a prompt

By default, the `builder`, `plan` and `general` agents and your own agents run a single `ls`, `dir`, `pwd`, `which` or `where` command without asking, as long as it only looks at your project or says where a program is installed. The `reviewer` agent still asks. Examples are `ls -la`, `ls models/staging` and `which dbt`. In PowerShell, `where` is a different command that filters output, so it finds no program there.

These commands still prompt when they are chained (`ls && cat file`), redirected (`ls > files.txt`), use wildcards or variables, or look outside your project. They also prompt if your shell would run a different program with that name instead of the one that comes with your system, for example one in `.altimate-code/tools` or in a virtual environment on your `PATH`. They run with only basic environment variables, such as `PATH` and `HOME`.

To be asked about these commands too, set `"bash": "ask"` in your config.

### `.env` files

For the `builder`, `plan` and `general` agents and your own agents, reading a `.env` file asks first, except `.env.example`. A search that is not about `.env` files skips them instead of asking, and tells the agent that it did. A search that names one, such as a search in `.env.local`, still asks.

The `analyst`, `data-explorer`, `reviewer` and `explore` agents read `.env` files without asking, and their searches include them. To keep every agent's file tools away from them, deny it:

```json
{
  "permission": {
    "read": {
      "*.env": "deny",
      "*.env.*": "deny"
    }
  }
}
```

This also covers `.env.example`. It does not cover shell commands, which follow the `bash` rules.

## Tips

- **Start with `"ask"` and relax as you build confidence.** You can always approve patterns with "Allow always" during a session.
- **Use `"deny"` for truly dangerous commands** like `rm *`, `DROP *`, `git push --force *`, and `git reset --hard *`. These are blocked even if other rules would allow them.
- **Use per-agent permissions** to enforce least-privilege. An analyst doesn't need write access. A builder doesn't need `DROP`.
- **Review the prompt before approving.** The TUI shows you exactly what will run, including diffs for file edits and the full command for bash operations.
