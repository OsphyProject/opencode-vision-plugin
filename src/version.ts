/**
 * The plugin's own version. `ctx.app.version` is the host OpenCode version, so it
 * cannot be used for the `plugin:` line in the doctor report. Keep this in sync
 * with package.json; tests assert the two match.
 */
export const PLUGIN_VERSION = "0.1.0"
