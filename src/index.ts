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

const AGENT_ID = "vision"
const SKILL_ID = "vision"
const STORED_MODEL = "vision.model"
const VERIFIED_MODELS = "vision.verified"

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
  id: "opencode-sight",
  async setup(ctx) {
    const options = readOptions(ctx.options)
    const mode: SelectionMode = options.autoModel ?? "inherit"
    const grantMode: GrantMode = options.grantAgents ?? "auto"

    const stored = (await ctx.storage.get(STORED_MODEL)) as StoredChoice | undefined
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
        env: process.env.OPENCODE_SIGHT_MODEL,
        stored: stored?.key,
        defaultRef,
        mode,
        verifiedKeys,
      })
    }

    async function registerAgent(resolution: Extract<ModelResolution, { status: "resolved" }>): Promise<void> {
      await ctx.agent.transform((editor) => {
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

    async function registerSkill(): Promise<void> {
      const path = `${ctx.location.directory.replace(/\\/g, "/")}/.opencode/skills/${SKILL_ID}/SKILL.md`
      await ctx.skill.transform((editor) => {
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

    async function report(): Promise<{ text: string; resolution: ModelResolution; models: ModelLike[] }> {
      const models = await loadModels()
      const resolution = await resolve(models)
      const agents = await listAgents()
      const grants = agents.map((agent) => ({ id: agent.id, grant: needsVisionGrant(agent, grantMode) }))
      const text = buildDoctorReport({
        version: ctx.app.version,
        mode,
        resolution,
        totalModels: models.length,
        capableModels: models.filter(isVisionCandidate).length,
        grants,
        pinned: options.model,
        stored: stored?.key,
      })
      return { text, resolution, models }
    }

    await ctx.command.transform((editor) => {
      editor.add(
        defineCommand(
          "vision-doctor",
          "Show the vision model, candidates, and whether agents can call it",
          async (sessionID) => {
            const { text } = await report()
            await ctx.session.synthetic({ sessionID, text } as never)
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
            const candidates = resolution.candidates.map((model) => modelKey(model)).join(", ")
            const verified = Object.entries(verifiedMap)
              .filter(([, ok]) => ok)
              .map(([key]) => key)
            const lines = [
              "## Vision",
              "",
              `**Selected:** ${active}`,
              `**Candidates:** ${candidates || "none"}`,
              `**Verified:** ${verified.join(", ") || "none yet"}`,
              "",
              "Usage:",
              "- `/vision-model` shows this summary.",
              "- `/vision-model provider/model` pins a specific image-capable model.",
              "- `/vision-model auto` clears the pin and resumes automatic selection.",
              "- `/vision-doctor` prints the full report with per-agent access.",
            ]
            await ctx.session.synthetic({ sessionID, text: lines.join("\n") } as never)
            return
          }

          if (argument === "auto" || argument === "clear") {
            await ctx.storage.remove(STORED_MODEL)
            const resolution = await resolve(models)
            await ctx.session.synthetic({
              sessionID,
              text:
                resolution.status === "resolved"
                  ? `Pin cleared. Using \`${resolution.providerID}/${resolution.id}\` (${resolution.source}).`
                  : `Pin cleared. ${resolution.status === "unavailable" ? resolution.reason : "Choose a model with /vision-model."}`,
            } as never)
            return
          }

          const parsed = parseModelRef(argument)
          if (!parsed) {
            await ctx.session.synthetic({
              sessionID,
              text: "Expected `provider/model`, for example `9router/vision`.",
            } as never)
            return
          }

          const key = `${parsed.providerID}/${parsed.id}`
          const match = models.find((model) => modelKey(model) === key)
          if (!match || !isVisionCandidate(match)) {
            await ctx.session.synthetic({
              sessionID,
              text: `\`${key}\` is not an available image-capable chat model. Run /vision-doctor for candidates.`,
            } as never)
            return
          }

          await ctx.storage.set(STORED_MODEL, {
            key,
            providerID: match.providerID,
            id: match.id,
            at: new Date().toISOString(),
          })
          await registerAgent({
            status: "resolved",
            providerID: match.providerID,
            id: match.id,
            source: "pin",
            verified: verifiedMap[key] === true,
            candidates: [],
            notes: [],
          })
          await ctx.session.synthetic({
            sessionID,
            text: `Vision pinned to \`${key}\`.`,
          } as never)
        }),
      )
    })

    // The model registry is built lazily, so setup() can run before configured
    // providers are visible. reload() helps but does not guarantee it, so the
    // plugin also retries whenever the registry reports a change.
    try {
      await ctx.model.reload()
    } catch (error) {
      console.warn(`[opencode-sight] could not reload the model registry: ${String(error)}`)
    }

    async function activate(candidates: ModelLike[]): Promise<boolean> {
      const resolution = await resolve(candidates)
      if (resolution.status !== "resolved") return false
      await registerAgent(resolution)
      await registerSkill()
      await grantAccessToAgents()
      const verified = resolution.verified ? "verified" : "unverified"
      console.log(
        `[opencode-sight] vision uses ${resolution.providerID}/${resolution.id} (${resolution.source}, ${verified})`,
      )
      return true
    }

    const initialModels = await loadModels()
    if (await activate(initialModels)) return

    if (grantMode === "auto") await grantAccessToAgents()
    const initial = await resolve(initialModels)
    const reason =
      initial.status === "unavailable" ? initial.reason : initial.status === "choice-required" ? initial.reason : ""
    console.warn(`[opencode-sight] vision is not active yet: ${reason}`)

    void (async () => {
      try {
        for await (const _event of ctx.event.subscribe({ types: REGISTRY_EVENTS })) {
          if (await activate(await loadModels())) break
        }
      } catch (error) {
        console.warn(`[opencode-sight] stopped waiting for the model registry: ${String(error)}`)
      }
    })()
  },
})

