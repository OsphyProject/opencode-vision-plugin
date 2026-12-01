import { Plugin } from "@opencode/plugin"
import {
  isVisionCandidate,
  modelKey,
  parseModelRef,
  resolveVisionModel,
  type ModelLike,
  type ModelResolution,
  type SelectionMode,
} from "./model-policy"
import {
  needsVisionGrant,
  VISION_ALLOW_RULE,
  type AgentLike,
  type GrantMode,
  type PermissionRule,
} from "./agent-grants"
import { VISION_SYSTEM_PROMPT } from "./prompts"
import { SKILL_CONTENT, SKILL_DESCRIPTION } from "./skill-content"
import { buildDoctorReport } from "./doctor"
import { PLUGIN_VERSION } from "./version"

const AGENT_ID = "vision"
const SKILL_ID = "vision"
const STORED_MODEL = "vision.model"
const VERIFIED_MODELS = "vision.verified"
/** How many candidates the short `/vision-model` summary prints before eliding. */
const SHOWN_CANDIDATES = 8

/**
 * Events that mean the model registry may have changed. Configured providers are
 * registered after setup(), so these are what trigger a second resolution attempt.
 */
const REGISTRY_EVENTS = [
  "provider.updated",
  "model.updated",
  "integration.updated",
  "credential.updated",
  "config.updated",
  "models-dev.refreshed",
] as const

interface SightOptions {
  model?: string
  autoModel?: SelectionMode
  grantAgents?: GrantMode
}

interface StoredChoice {
  key: string
  providerID: string
  id: string
  at: string
}

interface MutableAgent {
  name: string
  description?: string
  mode?: string
  system?: string
  color?: string
  model?: { providerID: string; id: string }
  permissions?: PermissionRule[]
}

function asArray<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[]
  const data = (value as { data?: unknown } | null)?.data
  return Array.isArray(data) ? (data as T[]) : []
}

function readOptions(raw: unknown): SightOptions {
  const source = (raw ?? {}) as Record<string, unknown>
  const model = typeof source.model === "string" && source.model.trim() ? source.model.trim() : undefined
  const autoModel =
    source.autoModel === false || source.autoModel === "inherit" || source.autoModel === "auto"
      ? (source.autoModel as SelectionMode)
      : undefined
  const grantAgents = source.grantAgents === "off" ? "off" : source.grantAgents === "auto" ? "auto" : undefined
  return { model, autoModel, grantAgents }
}

interface CommandInput {
  sessionID: string
  prompt?: { text?: string }
}

/**
 * Commands receive `{ sessionID, prompt }`, not a positional argument list. This
 * adapter keeps the handlers readable as `(sessionID, argument)` and normalizes
 * the prompt text so a handler always sees just the text after the command name.
 */
function defineCommand(
  name: string,
  description: string,
  run: (sessionID: string, argument: string) => Promise<void>,
): {
  name: string
  description: string
  execute: (input: CommandInput) => Promise<void>
} {
  return {
    name,
    description,
    execute: async (input) => {
      const text = input.prompt?.text ?? ""
      const argument = (text.match(/^\s*\/[a-z-]+\b\s*([\s\S]*)$/i)?.[1] ?? text).trim()
      await run(input.sessionID, argument)
    },
  }
}

const AGENT_PERMISSIONS: PermissionRule[] = [
  { action: "*", resource: "*", effect: "deny" },
  { action: "external_directory", resource: "*", effect: "allow" },
  { action: "read", resource: "*", effect: "allow" },
  { action: "read", resource: "*.env", effect: "deny" },
  { action: "read", resource: "*.env.*", effect: "deny" },
  { action: "read", resource: "*auth.json", effect: "deny" },
  { action: "read", resource: "**/local-secrets/**", effect: "deny" },
]

export default Plugin.define({
  id: "opencode-vision-plugin",
  async setup(ctx) {
    const options = readOptions(ctx.options)
    const mode: SelectionMode = options.autoModel ?? "inherit"
    const grantMode: GrantMode = options.grantAgents ?? "auto"

    let stored = (await ctx.storage.get(STORED_MODEL)) as StoredChoice | undefined
    const verifiedMap = ((await ctx.storage.get(VERIFIED_MODELS)) ?? {}) as Record<string, boolean>
    const verifiedKeys = Object.entries(verifiedMap)
      .filter(([, ok]) => ok)
      .map(([key]) => key)

    async function loadModels(): Promise<ModelLike[]> {
      return asArray<ModelLike>(await ctx.model.list())
    }

    async function resolve(models: ModelLike[]): Promise<ModelResolution> {
      // The API wraps its payload in { location, data }. Some versions returned the
      // model directly, so accept both shapes instead of assuming one.
      const rawDefault = (await ctx.model.default()) as unknown as
        | {
            data?: { providerID?: string; id?: string; modelID?: string } | null
            providerID?: string
            id?: string
            modelID?: string
          }
        | undefined
      const defaultModel = rawDefault?.data ?? rawDefault
      const defaultRef =
        defaultModel?.providerID && (defaultModel.id ?? defaultModel.modelID)
          ? {
              providerID: defaultModel.providerID,
              modelID: (defaultModel.id ?? defaultModel.modelID) as string,
            }
          : null

      return resolveVisionModel({
        models,
        pinned: options.model,
        env: process.env.OPENCODE_VISION_MODEL ?? process.env.OPENCODE_SIGHT_MODEL,
        stored: stored?.key,
        defaultRef,
        mode,
        verifiedKeys,
      })
    }

    let agentRegistration: Awaited<ReturnType<typeof ctx.agent.transform>> | undefined
    let skillRegistration: Awaited<ReturnType<typeof ctx.skill.transform>> | undefined

    async function registerAgent(resolution: Extract<ModelResolution, { status: "resolved" }>): Promise<void> {
      // Replace, not stack: repeated resolution attempts must not leave older
      // transforms that still point at a model the user has since changed.
      await agentRegistration?.dispose()
      agentRegistration = await ctx.agent.transform((editor) => {
        editor.update(AGENT_ID, (agent) => {
          const target = agent as unknown as MutableAgent
          target.name = "Vision"
          target.description = SKILL_DESCRIPTION
          target.mode = "subagent"
          target.system = VISION_SYSTEM_PROMPT
          target.color = "#0EA5E9"
          target.model = { providerID: resolution.providerID, id: resolution.id }
          target.permissions = AGENT_PERMISSIONS
        })
      })
    }

    /**
     * Drop the agent and skill when no model is selected, so clearing a pin never
     * leaves a `vision` subagent bound to a model the user no longer chose.
     */
    async function unregisterVision(): Promise<void> {
      await agentRegistration?.dispose()
      agentRegistration = undefined
      await skillRegistration?.dispose()
      skillRegistration = undefined
    }

    async function registerSkill(): Promise<void> {
      if (skillRegistration) return
      const path = `${ctx.location.directory.replace(/\\/g, "/")}/.opencode/skills/${SKILL_ID}/SKILL.md`
      skillRegistration = await ctx.skill.transform((editor) => {
        const existing = editor.get(SKILL_ID)
        if (existing) {
          editor.update(SKILL_ID, (skill) => {
            const target = skill as unknown as {
              description?: string
              content?: string
              autoinvoke?: boolean
              path?: string
            }
            target.description = SKILL_DESCRIPTION
            target.content = SKILL_CONTENT
            target.autoinvoke = true
            target.path = path
          })
          return
        }
        editor.add({
          id: SKILL_ID,
          name: "Vision",
          description: SKILL_DESCRIPTION,
          autoinvoke: true,
          path,
          content: SKILL_CONTENT,
        } as never)
      })
    }

    async function grantAccessToAgents(): Promise<void> {
      if (grantMode === "off") return
      await ctx.agent.transform((editor) => {
        const agents = editor.list() as unknown as AgentLike[]
        for (const agent of agents) {
          if (!needsVisionGrant(agent, grantMode)) continue
          editor.update(agent.id, (target) => {
            const mutable = target as unknown as { permissions?: PermissionRule[] }
            mutable.permissions = [...(mutable.permissions ?? []), VISION_ALLOW_RULE]
          })
        }
      })
    }

    async function listAgents(): Promise<AgentLike[]> {
      return asArray<AgentLike>(await ctx.agent.list())
    }

    /**
     * Command output is a synthetic message: the platform admits it to the
     * transcript as user input, so the user sees it and the session may answer it
     * like any other message. That is the only user-visible channel commands have.
     */
    async function notify(sessionID: string, text: string): Promise<void> {
      await ctx.session.synthetic({ sessionID, text } as never)
    }

    async function report(deep = false): Promise<{ text: string; resolution: ModelResolution; models: ModelLike[] }> {
      const models = await loadModels()
      const resolution = await resolve(models)
      const agents = await listAgents()
      const grants = agents.map((agent) => ({ id: agent.id, grant: needsVisionGrant(agent, grantMode) }))
      const text = buildDoctorReport({
        version: PLUGIN_VERSION,
        appVersion: ctx.app.version,
        mode,
        resolution,
        totalModels: models.length,
        capableModels: models.filter(isVisionCandidate).length,
        grants,
        pinned: options.model,
        stored: stored?.key,
        maxCandidates: deep ? resolution.candidates.length : undefined,
      })
      return { text, resolution, models }
    }

    await ctx.command.transform((editor) => {
      editor.add(
        defineCommand(
          "vision-doctor",
          "Show the vision model, candidates, and whether agents can call it",
          async (sessionID, argument) => {
            const { text } = await report(argument === "deep")
            await notify(sessionID, text)
          },
        ),
      )

      editor.add(
        defineCommand("vision-model", "List candidates, pin a model, or clear the pin", async (sessionID, argument) => {
          const models = await loadModels()

          if (!argument) {
            const resolution = await resolve(models)
            const active =
              resolution.status === "resolved"
                ? `\`${resolution.providerID}/${resolution.id}\` (${resolution.source})`
                : `_${resolution.status.replace("-", " ")}: ${"reason" in resolution ? resolution.reason : ""}_`
            const verified = Object.entries(verifiedMap)
              .filter(([, ok]) => ok)
              .map(([key]) => key)
            const keys = resolution.candidates.map((model) => modelKey(model))
            const shown = keys.slice(0, SHOWN_CANDIDATES).map((key) =>
              verified.includes(key) ? `\`${key}\` \u2713` : `\`${key}\``,
            )
            const rest = keys.length - shown.length
            const candidates =
              keys.length === 0 ? "none" : `${shown.join(", ")}${rest > 0 ? ` \u2026and ${rest} more` : ""}`
            const lines = [
              "## Vision",
              "",
              `**Selected:** ${active}`,
              `**Candidates (${keys.length}):** ${candidates}`,
              "",
              "Usage:",
              "- `/vision-model` shows this summary.",
              "- `/vision-model provider/model` pins a specific image-capable model.",
              "- `/vision-model auto` clears the pin and resumes automatic selection.",
              "- `/vision-doctor` prints the full report with per-agent access.",
              "- `/vision-doctor deep` lists every candidate.",
            ]
            await notify(sessionID, lines.join("\n"))
            return
          }

          if (argument === "auto" || argument === "clear") {
            await ctx.storage.remove(STORED_MODEL)
            stored = undefined
            const resolution = await resolve(models)
            // Re-bind to whatever the policy now selects, or remove the agent when
            // nothing is selected. Leaving the old model bound would silently keep
            // the cleared pin alive in the running server.
            if (resolution.status === "resolved") {
              await registerAgent(resolution)
              await registerSkill()
            } else await unregisterVision()
            const details =
              resolution.status === "resolved"
                ? `Using \`${resolution.providerID}/${resolution.id}\` (${resolution.source}).`
                : resolution.status === "unavailable"
                  ? resolution.reason
                  : "The default model cannot read images. Choose one with /vision-model."
            const note = options.model
              ? `\n\nThe server config still sets \`options.model\` to \`${options.model}\`, which outranks this setting. Remove it from \`opencode.json\` to use automatic selection.`
              : ""
            await notify(
              sessionID,
              `${options.model ? "Stored pin cleared" : "Pin cleared"}. ${details}${note}`,
            )
            return
          }

          const parsed = parseModelRef(argument)
          if (!parsed) {
            await notify(sessionID, "Expected `provider/model`, for example `9router/vision`.")
            return
          }

          const key = `${parsed.providerID}/${parsed.id}`
          const match = models.find((model) => modelKey(model) === key)
          if (!match || !isVisionCandidate(match)) {
            await notify(
              sessionID,
              `\`${key}\` is not an available image-capable chat model. Run /vision-doctor for candidates.`,
            )
            return
          }

          await ctx.storage.set(STORED_MODEL, {
            key,
            providerID: match.providerID,
            id: match.id,
            at: new Date().toISOString(),
          })
          stored = { key, providerID: match.providerID, id: match.id, at: new Date().toISOString() }
          await registerAgent({
            status: "resolved",
            providerID: match.providerID,
            id: match.id,
            source: "pin",
            verified: verifiedMap[key] === true,
            candidates: [],
            notes: [],
          })
          await registerSkill()
          // options.model outranks the stored choice in resolveVisionModel(), so a
          // command pin only survives a restart when no different config pin exists.
          const override =
            options.model && options.model !== key
              ? `\n\nThe server config still sets \`options.model\` to \`${options.model}\`, which outranks this pin after a restart.`
              : ""
          await notify(sessionID, `Vision pinned to \`${key}\`.${override}`)
        }),
      )
    })

    // The model registry is built lazily, so setup() can run before configured
    // providers are visible. reload() helps but does not guarantee it, so the
    // plugin also retries whenever the registry reports a change.
    try {
      await ctx.model.reload()
    } catch (error) {
      console.warn(`[opencode-vision-plugin] could not reload the model registry: ${String(error)}`)
    }

    async function activate(candidates: ModelLike[]): Promise<boolean> {
      const resolution = await resolve(candidates)
      if (resolution.status !== "resolved") return false
      await registerAgent(resolution)
      await registerSkill()
      await grantAccessToAgents()
      const verified = resolution.verified ? "verified" : "unverified"
      console.log(
        `[opencode-vision-plugin] vision uses ${resolution.providerID}/${resolution.id} (${resolution.source}, ${verified})`,
      )
      return true
    }

    const initialModels = await loadModels()
    if (await activate(initialModels)) return

    if (grantMode === "auto") await grantAccessToAgents()
    const initial = await resolve(initialModels)
    const reason =
      initial.status === "unavailable" ? initial.reason : initial.status === "choice-required" ? initial.reason : ""
    console.warn(`[opencode-vision-plugin] vision is not active yet: ${reason}`)

    void (async () => {
      try {
        for await (const _event of ctx.event.subscribe({ types: REGISTRY_EVENTS })) {
          if (await activate(await loadModels())) break
        }
      } catch (error) {
        console.warn(`[opencode-vision-plugin] stopped waiting for the model registry: ${String(error)}`)
      }
    })()
  },
})

