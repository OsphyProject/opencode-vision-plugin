# Architecture

## Load pipeline

```
opencode plugin add
        |
        v
  opencode loads the package
        |
        v
  plugin.setup(ctx)
        |-- read options
        |-- read plugin storage (pinned model)
        |-- ctx.model.list()  --> gate: chat + enabled + image input
        |-- ctx.model.default() --> inherit candidate
        |-- resolve model (pin > env > stored > inherit > auto > stop)
        |
        |-- resolved?  --> register vision subagent
        |                 register vision skill
        |                 append subagent allow rule where needed
        |
        +-- not resolved? --> register commands first, log the reason
                             then wait for registry events and retry
```

Registration uses transforms, not files. Nothing is written to `agents/` or `skills/`, and removing the plugin removes everything it registered.

## Command registration

Commands are registered **before** the model is resolved. `/vision-model` and `/vision-doctor` are the entry point when no model is active yet, so they must exist even in the `choice-required` state. Only the agent and the skill wait for a resolution.

A command handler receives the whole invocation, not a positional list:

```ts
execute: async (input) => {
  // input.sessionID: string
  // input.prompt.text: string   the argument only, e.g. "9router/vision"
}
```

`defineCommand` in `src/index.ts` adapts this shape and passes `(sessionID, argument)` to the handler. `prompt.text` already excludes the `/command-name` prefix on 2.4.x; the adapter still strips a leading token defensively.

All commands must be added inside **one** `ctx.command.transform()` callback. `editor.add` only registers the first command per transform call, so splitting `/vision-doctor` and `/vision-model` across two transforms silently drops the second command.

A server plugin has no "print to user" API. Output goes through `ctx.session.synthetic({ sessionID, text })`, which the platform admits as a session message; the session may then spend a model turn answering it. `resume: false` is not a substitute: that item waits in the inbox for the next wake and never renders as a transcript message, which makes command output appear to disappear.

## Use pipeline

```
user: path + question
        |
        v
parent model
        |-- receives pixels? --> answer directly
        |
        +-- text only --> skill routes to subagent `vision`
                              |
                              v
                        read(path) --> vision model
                              |
                              v
                        observation text
                              |
                              v
                        parent answers the user
```

The child session does not inherit the parent attachment. A path is the reliable input.

## Selection gates

| Gate | Why |
| --- | --- |
| Provider already configured | The plugin must not invent credentials or endpoints. |
| `capabilities.input` contains `image` | Declared capability is the only portable signal OpenCode exposes. |
| Type is `chat` | Embedding, image-generation and audio models are not usable as a subagent. |
| Enabled | Disabled models are not offered by the registry. |

A pin that fails a gate is an error, not a silent substitution. The same applies to a stored choice that disappears.

## Grant policy

Rules are evaluated in order and the last match wins. The plugin appends:

```yaml
- action: subagent
  resource: "vision"
  effect: allow
```

only when an agent's last matching `subagent` rule is `deny` or `ask`. Agents with no matching rule already inherit the base allow policy and are left untouched.

## Registration lifecycle

Agent and skill transforms are held in `agentRegistration` and `skillRegistration`. Re-resolving disposes the previous transform before adding a new one, so a changed pin cannot leave an older transform replaying the old model.

`/vision-model auto` follows the same rule:

- if the cleared pin resolves to another model, the agent is re-bound and the skill is ensured;
- if nothing resolves (`choice-required`), both transforms are disposed, so no `vision` subagent survives pointing at a model the user just cleared.

Pinning while the plugin started in `choice-required` registers the skill too; the pin branch must not assume the skill already exists.

## Lazy model registry

`ctx.model.list()` is authoritative, but the registry is populated **after** `setup()` in a real session. Two consequences:

- A resolution performed at startup can legitimately see no configured provider and land in `choice-required`.
- The plugin subscribes to `provider.updated`, `model.updated`, `integration.updated`, `credential.updated`, `config.updated`, and `models-dev.refreshed`, and re-runs activation on each. The first event batch that includes created providers is `integration.updated` in practice, so it is part of the list.
- `ctx.model.reload()` is safe to call but does not populate providers by itself. It is a fallback, not a substitute for the event wait.

Registration applies mid-session: the agent, skill, and permission edits become visible in the same session that triggered the event.

## Testing recipe

An isolated config root avoids touching the real `opencode.json` (and its secrets):

1. Set `XDG_CONFIG_HOME` to a scratch directory before launching the CLI. OpenCode honours it on Windows.
2. Put a minimal `opencode.json` there that declares one provider, a text-only model, an image-capable model, and the plugin path.
3. Keep the project `opencode.jsonc` free of provider definitions. A project config **replaces** provider definitions from the global config rather than merging them, so a partial project file hides your test models.
4. Run `opencode serve` and exercise the HTTP API; `GET /api/plugin` confirms the plugin is `active`, and `GET /api/command` lists its commands.
5. Plugin diagnostics go to the server's **stderr**, not stdout. With `--print-logs`, that is the file you redirect stderr into.
6. Saving a source file hot-reloads it, but command registrations can go stale after several edits. Restart the server before concluding a command is broken.

A command reply is only observable as a session message once the session can complete a turn. With a reachable model the synthetic message materializes within a second or two; with a dead provider it can stay queued while the turn retries. Check the selected model with `GET /api/model/default` before blaming the command.

## Roadmap

- Real capability probe (`/vision-doctor --verify`) using a small fixture, cached per model and config version.
- Command replies that do not spend a model turn. A server plugin only has synthetic session messages today; a small TUI part could render status output directly.
- Optional `analyze_image`-style tool for images that never become a path.
- MCP entry point for clients other than OpenCode.
