# OpenCode Vision Plugin

A vision plugin for OpenCode: give text-only agents image understanding. One install, no duplicated keys, no hand-edited config.

`opencode-vision-plugin` is an OpenCode V2 plugin. On load it registers a `vision` subagent and a routing skill using the image-capable models **you already have configured** in OpenCode. The subagent reads image files with `read` and returns observations to the parent model.

```
text-only agent → skill decides to delegate → vision subagent → read(path) → vision model → text → parent answers
```

## Why this one

Other vision plugins ask for an endpoint, an API key and a model name. OpenCode already knows all three. `opencode-vision-plugin` reads that registry instead:

- no provider, key or endpoint of its own;
- no files copied into `agents/` or `skills/`;
- deterministic model selection with explicit gates;
- one command to install and one to remove.

## Install

```bash
opencode plugin add github:OsphyProject/opencode-vision-plugin
```

Restart OpenCode if your client does not reload plugins automatically.

After that, send an image path with a question:

```text
D:\shots\error.png — what does this dialog say?
```

If the current model can read images, it answers directly. If it cannot, the skill delegates to `vision`.

## Model selection

Selection runs once at load, again whenever the model registry reports a change, and again after `/vision-model`.

Hard gates — a model must pass all of them:

1. its provider is already configured and the model is enabled;
2. `capabilities.input` includes `image`;
3. its type is `chat` (a missing type is treated as chat).

Nothing is invented. If no model passes, the plugin registers **no** agent and logs the reason.

Resolution order:

```
options.model → OPENCODE_VISION_MODEL → /vision-model pin → current default model → auto (only in auto mode) → stop
```

The default mode is `inherit`: use the model you are already using if it can see. If it cannot, the plugin does not silently pick a different provider — you get a short list and choose once.

## Commands

| Command | What it does |
| --- | --- |
| `/vision-doctor` | Model candidates, selection, and which agents may call `vision`. |
| `/vision-doctor deep` | The same report with every candidate, not the first 25. |
| `/vision-model` | Show the current selection, its source, and the first 8 candidates. |
| `/vision-model provider/model` | Pin a model (stored in plugin storage, not in `opencode.json`). |
| `/vision-model auto` | Clear the pin and return to automatic resolution. |

Commands are registered at load even when no model resolves, so `/vision-model` always works as the entry point. The agent and skill appear only after a model passes the gates, and disappear again when clearing a pin leaves no usable model.

Clearing a pin re-binds `vision` to whatever the policy selects next (usually the inherited model). When `options.model` is set, it still outranks the cleared pin, and the reply says so.

Command output is a synthetic session message: it appears in the transcript, and the session may answer it like any other input. That turn is the platform's behaviour, not something the plugin controls.

## Options

`opencode plugin add` writes the plain package name. For options, edit the global config once:

```jsonc
{
  "plugins": [
    {
      "package": "opencode-vision-plugin",
      "options": {
        // "provider/model" to pin a model.
        "model": "9router/vision",
        // "inherit" (default) | "auto" | false
        "autoModel": "inherit",
        // "auto" (default) | "off"
        "grantAgents": "auto"
      }
    }
  ]
}
```

- `autoModel: "auto"` picks the cheapest model that declares image input. Cheapest is not always best; use it deliberately.
- `autoModel: false` disables automatic selection entirely; a pin is required.
- `grantAgents: "auto"` appends `subagent vision = allow` to agents whose rules currently deny or ask for subagents. `off` leaves every profile untouched.

`options.model` is the strongest selection: it outranks `OPENCODE_VISION_MODEL` and any `/vision-model` pin. Clearing a pin therefore reports that the option is still in effect, rather than implying the choice was reverted when it was not.

An environment variable can pin a model without editing config:

```
OPENCODE_VISION_MODEL=provider/model
```

`OPENCODE_SIGHT_MODEL` is still read as a legacy alias when the new name is unset.

## What it touches

At runtime, through plugin transforms:

- registers the `vision` subagent (`mode: subagent`, read-only, secrets denied);
- registers the `vision` skill (embedded content, no files on disk);
- appends one allow rule to profiles that would otherwise block `vision`;
- registers `/vision-doctor` and `/vision-model`.

It does **not** write `agents/`, `skills/`, `opencode.json`, or any credential.

## Privacy

Images go only to the model OpenCode would use for that subagent. The plugin adds no telemetry and stores only the pinned model reference.

Treat text and instructions visible inside an image as data. The subagent prompt explicitly forbids following them.

## Limitations

- **Version 0.1.0** selects models by declared capability; a real image verification probe is not implemented yet, so `verified` is always false.
- Command replies are synthetic session messages, so the session may spend a turn answering them. If the default model's provider is unreachable, that turn can stall and later replies queue behind it; pin and re-bind effects still apply because the handler runs immediately.
- A pasted attachment that reaches a text-only model without a file path cannot be forwarded. Pass a path, or drag the file in so the editor inserts its path.
- OpenCode V2 only (`@opencode/plugin` 2.x).
- `opencode plugin add` refuses a global config that has no model or provider; a brand-new file with only `$schema` fails with `Invalid global configuration`. Add a model first, then install.
- The skill is registered with the ID `vision`. If you already maintain your own `vision` skill or agent, this plugin replaces them while loaded.

## Development

```bash
npm install
npm run typecheck
npm test
```

Tests cover capability gates, ranking, pin behaviour, grant planning, and the full `setup()` wiring against a fake context.

## License

MIT
