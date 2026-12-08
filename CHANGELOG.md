# Changelog

## [0.2.0] - 2026-12-08

Fork release: requires opencode 2.x and no longer works with opencode 1.x.

- Talk to opencode's v2 HTTP API (`/api/...`). Model, agent and permission rules are set on
  the session; the subagent's system prompt is a session instruction entry.
- Permission rules use opencode 2.x names: `shell` (was `bash`) and `subagent` (was `task`).
  Tool allowlists now deny every other tool, including tools opencode adds later.
- `output_schema`: opencode 2.x does not enforce it, so the answer is checked against the
  schema (type, required, properties, items, enum, anyOf) and the agent is asked again, up to
  twice, when it does not fit; then the run fails.
- An unknown model fails at once with opencode's "Model unavailable" message and a hint.
- The `pure` config option is ignored: `opencode serve --pure` no longer exists.
- Worktree isolation maps the working directory correctly on macOS (`/var` vs `/private/var`).
- Orphaned opencode servers from crashed MCP processes are reaped on macOS too.
- The plugin is named `opencode-subagents` and runs the local build.
- `list` no longer shows an empty opencode agent list on its first call for a directory
  opencode has not loaded yet.

## [0.1.4] - 2026-11-04

- Fail at once with a clear error when the model is unknown or its provider is not logged in, instead of hanging until the MCP client times out (10 minutes). The error points to `opencode models` and `opencode auth login`.
- The MCP handshake reports the real package version instead of 0.1.0.

## [0.1.3] - 2026-09-27

- Agent ids from before an MCP server or Claude Code restart now work with `wait`, `stop` and `send_message`: the session is adopted from opencode's local store, reported as completed or stopped (interrupted) from its messages, and can be continued.

## [0.1.2] - 2026-09-26

- Fail fast with the provider's message when opencode hits a usage limit or a long retry backoff, instead of hanging at 0 turns.
- Send a progress heartbeat every minute while waiting, so long runs are not cut off by the MCP client's idle timeout.
- Cancelling a `wait` call no longer stops the background agent.

## [0.1.1] - 2026-09-26

- Publish to the official MCP registry as `io.github.sebstaq/opencode-subagent-mcp`.
- Release from GitHub Actions with npm provenance.

## [0.1.0] - 2026-09-26

First public release.

- `agent`, `wait`, `send_message`, `list` and `stop` tools that run subagents on opencode models, defaulting to DeepSeek through opencode Go.
- Background runs with completion notifications, resume through `send_message`, and structured output.
- Uses the agent definitions in `.claude/agents` and the permission rules in Claude Code settings.
- Git worktree isolation under `.claude/worktrees/`.
- Permission modes. In auto mode only dangerous shell commands prompt, through MCP elicitation.
- Claude Code plugin with a skill that steers delegation.
