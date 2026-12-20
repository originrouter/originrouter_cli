# Native Claude and Codex remote control

This document is the canonical reference for starting the installed Claude
Code or Codex TUI through OriginRouter while keeping App remote control.

## Two launch modes

### OriginRouter-routed mode

The default wrapper behavior applies the configured OriginRouter model route
and still launches the native TUI:

```bash
originrouter claude
originrouter codex
```

### Native configuration mode

Use `--native-config` when Claude/Codex should use the machine's
existing environment, authentication, selected model, and user/project config
instead of OriginRouter's model route:

```bash
originrouter claude --native-config
originrouter codex --native-config
```

In native configuration mode OriginRouter does not:

- resolve or apply an OriginRouter Provider route;
- start the local or Remote Coding proxy;
- acquire or inject an OriginRouter Coding token;
- override the agent's Base URL, API key, auth token, or model;
- inject `originrouter-codex-model` or `OPENAI_MODEL` into Codex.

OriginRouter still owns the wrapper PTY, session reporting, App message input,
conversation/history mirroring, interrupt/stop, and supported approval control.
Claude receives an additional temporary Hook settings file for remote event and
approval capture; Claude's normal user, project, and local settings continue to
load.

`--provider` cannot be combined with `--native-config` because the
two options express conflicting provider ownership.

## Resume an existing session

### Claude Code

The installed Claude CLI declares the following option:

```text
-r, --resume [value]
```

Therefore both forms are supported through OriginRouter:

```bash
originrouter claude --resume da7a6062-aaef-4b1e-9bcf-c6a50a537e49
originrouter claude -r da7a6062-aaef-4b1e-9bcf-c6a50a537e49
```

With local Claude credentials and configuration:

```bash
originrouter claude \
  --native-config \
  --resume da7a6062-aaef-4b1e-9bcf-c6a50a537e49
```

`-resume` is not a Claude option. Use `-r` or `--resume`.

### Codex

Codex uses a `resume` subcommand rather than a `--resume` option:

```bash
originrouter codex resume <session-id-or-name>
originrouter codex resume --last
```

With local Codex credentials and configuration:

```bash
originrouter codex --native-config resume <session-id-or-name>
originrouter codex --native-config resume --last
```

Codex 0.170.0 records the model provider ID on the thread. OriginRouter's
routed configuration generates a provider ID per process, so reopening a
routed thread in a new process can report “Model provider unavailable”.
Joining the running terminal from the App keeps the same provider. A thread
created with a stable provider in native configuration can also be resumed
with that same configuration.

All native resume arguments are passed to the installed agent unchanged after
OriginRouter-specific flags are removed.

## Session identifier boundary

Claude's UUID, such as
`da7a6062-aaef-4b1e-9bcf-c6a50a537e49`, is the Claude conversation ID consumed
by `claude --resume`. It is not the OriginRouter wrapper `sessionId` used by
the App, relay, runtime heartbeat, and control commands. OriginRouter discovers
the resumed Claude UUID from Claude's SessionStart/transcript events and keeps
the two identifiers separate.

Codex likewise keeps its saved thread/session identifier separate from the
OriginRouter wrapper session ID.

## App control coverage

| Native command | Conversation/history | App message and interrupt | Structured approvals | Unattended execution | Mode and effort |
| --- | --- | --- | --- | --- | --- |
| `originrouter claude` | Yes | Yes | Yes, through Claude Hooks | Yes | Native controls, when observed |
| `originrouter codex` | Yes | Yes | Yes, through the native bridge | Yes, through the native bridge | Default/Plan and model-supported effort through the bridge |

Compatible Codex terminals share manual approvals and questions with the App,
and apply the selected OriginRouter permission policy. Explicit
`approval_policy="untrusted"` is rejected on startup with exit code 64.
Older versions and local-only flags such as `--no-daemon` and `--worktree`
run in pure PTY mode with approvals managed in Codex.
See [the capability matrix](agent-control-capability-matrix.md#native-codex-terminal-control)
for compatibility and fallback behavior.

Claude native configuration mode can be combined with the session-scoped
unattended policy:

```bash
originrouter claude \
  --native-config \
  --originrouter-autonomy guarded \
  --resume da7a6062-aaef-4b1e-9bcf-c6a50a537e49
```

See [agent-autonomy.md](./agent-autonomy.md) for the guarded/full decision
boundary.

## Conversation detail profiles

The display profile controls how structured Claude/Codex activity is folded in
the App. It does not change what the Agent executes, what the CLI captures, or
the unattended execution policy.

| Profile | App presentation |
| --- | --- |
| `concise` | Conversation, blocking requests, errors, and one collapsed work summary per turn |
| `standard` | Concise view plus recent key plans, commands, file changes, and subagent milestones |
| `detailed` | All display-safe structured Agent events |

Raw PTY screen frames, spinners, cursor rewrites, and animation fragments are
not Agent protocol events and are excluded at every profile.

Set or inspect the installation default:

```bash
originrouter agent detail
originrouter agent detail set concise
originrouter agent detail set standard
originrouter agent detail set detailed
```

Override only the session being launched:

```bash
originrouter claude --originrouter-detail standard
originrouter codex --originrouter-detail=detailed
originrouter claude-terminal --originrouter-detail concise
originrouter codex-terminal --originrouter-detail standard
```

The effective value is resolved once at launch:

```text
--originrouter-detail > installed CLI default > built-in concise
```

The session reports both the effective profile and its source to the App.
Changing the installation default does not rewrite active or historical
sessions.

### App and API control

Proxy Control changes the selected device's installation default. For the
current machine the App prefers the daemon's direct local endpoint:

```http
PUT /agent/local/settings/detail
{"profile":"standard"}
```

For another signed-in device it uses the authenticated application bridge:

```http
PUT /app/v1/devices/{device_id}/local-control/agent-detail
{"profile":"standard"}
```

The server forwards `local_control.agent_detail.set` to that device. A daemon
heartbeat reports `agent_detail_profile`, allowing Proxy Control to show the
current default after reconnect. These paths update the installation default
only; they do not mutate already-running sessions.
