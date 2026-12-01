import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import plugin from "../src/index"
import { PLUGIN_VERSION } from "../src/version"
import type { ModelLike } from "../src/model-policy"

const packageVersion = (
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }
).version

interface FakeAgent {
  id: string
  name?: string
  mode?: string
  model?: { providerID: string; id: string }
  permissions?: Array<{ action: string; resource: string; effect: string }>
  system?: string
  description?: string
  color?: string
}

interface FakeSkill {
  id: string
  name?: string
  description?: string
  content?: string
  path?: string
  autoinvoke?: boolean
}

interface FakeCommand {
  name: string
  execute: (input: { sessionID: string; prompt: { text?: string } }) => Promise<void>
}

function makeEvents() {
  const queue: Array<{ type: string }> = []
  let wake: (() => void) | null = null

  return {
    emit(type: string) {
      queue.push({ type })
      wake?.()
    },
    async *subscribe() {
      for (;;) {
        if (queue.length === 0) await new Promise<void>((resolve) => (wake = resolve))
        const next = queue.shift()
        if (next) yield next
      }
    },
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for condition")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function makeContext(input: {
  models: ModelLike[]
  agents: FakeAgent[]
  defaultModel?: { providerID: string; modelID: string }
  options?: Record<string, unknown>
}) {
  const cloneAgent = (agent: FakeAgent): FakeAgent => ({
    ...agent,
    permissions: agent.permissions ? agent.permissions.map((rule) => ({ ...rule })) : undefined,
  })
  const baseAgents = input.agents.map(cloneAgent)
  const agents: FakeAgent[] = []
  const skills: FakeSkill[] = []
  const commands: FakeCommand[] = []
  const agentTransforms = new Set<(editor: unknown) => void>()
  const skillTransforms = new Set<(editor: unknown) => void>()
  const commandTransforms = new Set<(editor: unknown) => void>()

  // The real registry replays every active transform onto a fresh value whenever
  // one is added or disposed. Mirroring that here is what lets tests observe a
  // disposed registration actually removing the agent or skill it created.
  function rebuildAgents() {
    agents.splice(0, agents.length, ...baseAgents.map(cloneAgent))
    const editor = {
      list: () => agents,
      get: (id: string) => agents.find((agent) => agent.id === id),
      default: () => {},
      update: (id: string, update: (agent: FakeAgent) => void) => {
        let agent = agents.find((entry) => entry.id === id)
        if (!agent) {
          agent = { id, name: id, mode: "primary", permissions: [] }
          agents.push(agent)
        }
        update(agent)
      },
      remove: (id: string) => {
        const index = agents.findIndex((entry) => entry.id === id)
        if (index >= 0) agents.splice(index, 1)
      },
    }
    for (const callback of agentTransforms) callback(editor)
  }

  function rebuildSkills() {
    skills.splice(0, skills.length)
    const editor = {
      list: () => skills,
      get: (id: string) => skills.find((skill) => skill.id === id),
      add: (skill: FakeSkill) => void skills.push(skill),
      update: (id: string, update: (skill: FakeSkill) => void) => {
        const skill = skills.find((entry) => entry.id === id)
        if (skill) update(skill)
      },
      remove: (id: string) => {
        const index = skills.findIndex((entry) => entry.id === id)
        if (index >= 0) skills.splice(index, 1)
      },
    }
    for (const callback of skillTransforms) callback(editor)
  }

  function rebuildCommands() {
    commands.splice(0, commands.length)
    const editor = { add: (command: FakeCommand) => void commands.push(command) }
    for (const callback of commandTransforms) callback(editor)
  }
  const storage = new Map<string, unknown>()
  const synthetic: string[] = []
  const events = makeEvents()

  const ctx = {
    app: { version: "2.4.3" },
    location: { directory: "C:/project" },
    options: input.options ?? {},
    event: { subscribe: events.subscribe },
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: unknown) => void storage.set(key, value),
      remove: async (key: string) => void storage.delete(key),
      scan: async () => ({ entries: [] }),
    },
    model: {
      list: async () => ({ location: { directory: "C:/project" }, data: input.models }),
      reload: async () => {},
      default: async () => ({
        location: { directory: "C:/project" },
        data: input.defaultModel
          ? {
              providerID: input.defaultModel.providerID,
              id: input.defaultModel.modelID,
              modelID: input.defaultModel.modelID,
            }
          : null,
      }),
    },
    agent: {
      list: async () => agents,
      transform: async (callback: (editor: unknown) => void) => {
        agentTransforms.add(callback)
        rebuildAgents()
        return {
          dispose: async () => {
            agentTransforms.delete(callback)
            rebuildAgents()
          },
        }
      },
    },
    skill: {
      transform: async (callback: (editor: unknown) => void) => {
        skillTransforms.add(callback)
        rebuildSkills()
        return {
          dispose: async () => {
            skillTransforms.delete(callback)
            rebuildSkills()
          },
        }
      },
    },
    command: {
      transform: async (callback: (editor: unknown) => void) => {
        commandTransforms.add(callback)
        rebuildCommands()
        return {
          dispose: async () => {
            commandTransforms.delete(callback)
            rebuildCommands()
          },
        }
      },
    },
    session: {
      synthetic: async (value: { sessionID: string; text: string }) => void synthetic.push(value.text),
    },
  }

  return { ctx, agents, skills, commands, storage, synthetic, events }
}

const visionModel: ModelLike = {
  providerID: "acme",
  id: "vision",
  name: "Vision",
  type: "chat",
  enabled: true,
  capabilities: { input: ["text", "image"] },
  cost: [{ input: 1, output: 1 }],
}

const textModel: ModelLike = {
  providerID: "acme",
  id: "text",
  name: "Text",
  type: "chat",
  enabled: true,
  capabilities: { input: ["text"] },
  cost: [{ input: 1, output: 1 }],
}

const visionAlt: ModelLike = {
  ...visionModel,
  id: "vision-alt",
  name: "Vision Alt",
}

describe("plugin setup", () => {
  it("registers the vision agent from the default model and grants access", async () => {
    const harness = makeContext({
      models: [textModel, visionModel],
      agents: [
        { id: "build", mode: "primary" },
        {
          id: "roblox-dev",
          mode: "primary",
          permissions: [
            { action: "subagent", resource: "*", effect: "deny" },
            { action: "subagent", resource: "general", effect: "allow" },
          ],
        },
      ],
      defaultModel: { providerID: "acme", modelID: "vision" },
    })

    await plugin.setup(harness.ctx as never)

    const agent = harness.agents.find((entry) => entry.id === "vision")
    expect(agent?.mode).toBe("subagent")
    expect(agent?.model).toEqual({ providerID: "acme", id: "vision" })
    expect(agent?.permissions?.[1]).toEqual({
      action: "external_directory",
      resource: "*",
      effect: "allow",
    })

    expect(harness.skills.map((skill) => skill.id)).toEqual(["vision"])
    expect(harness.commands.map((command) => command.name)).toContain("vision-doctor")

    const rob = harness.agents.find((entry) => entry.id === "roblox-dev")
    expect(rob?.permissions?.at(-1)).toEqual({ action: "subagent", resource: "vision", effect: "allow" })
  })

  it("does not register a blind agent when no model can see", async () => {
    const harness = makeContext({
      models: [textModel],
      agents: [{ id: "build", mode: "primary" }],
      defaultModel: { providerID: "acme", modelID: "text" },
    })

    await plugin.setup(harness.ctx as never)

    expect(harness.agents.some((entry) => entry.id === "vision")).toBe(false)
    expect(harness.skills).toHaveLength(0)
    expect(harness.commands.map((command) => command.name)).toContain("vision-doctor")
  })

  it("activates once the model registry reports a change", async () => {
    const models: ModelLike[] = [textModel]
    const harness = makeContext({
      models,
      agents: [{ id: "build", mode: "primary" }],
      defaultModel: { providerID: "acme", modelID: "text" },
      options: { model: "acme/vision" },
    })

    await plugin.setup(harness.ctx as never)
    expect(harness.agents.some((entry) => entry.id === "vision")).toBe(false)

    models.push(visionModel)
    harness.events.emit("integration.updated")

    await waitFor(() => harness.agents.some((entry) => entry.id === "vision"))
    expect(harness.agents.find((entry) => entry.id === "vision")?.model).toEqual({
      providerID: "acme",
      id: "vision",
    })
    expect(harness.skills.map((skill) => skill.id)).toEqual(["vision"])
  })

  it("skips grants when disabled", async () => {
    const harness = makeContext({
      models: [visionModel],
      agents: [
        {
          id: "roblox-dev",
          mode: "primary",
          permissions: [{ action: "subagent", resource: "*", effect: "deny" }],
        },
      ],
      defaultModel: { providerID: "acme", modelID: "vision" },
      options: { grantAgents: "off" },
    })

    await plugin.setup(harness.ctx as never)

    const rob = harness.agents.find((entry) => entry.id === "roblox-dev")
    expect(rob?.permissions).toEqual([{ action: "subagent", resource: "*", effect: "deny" }])
  })

  it("pins a model through the vision-model command", async () => {
    const harness = makeContext({
      models: [textModel, visionModel],
      agents: [{ id: "build", mode: "primary" }],
      defaultModel: { providerID: "acme", modelID: "text" },
    })

    await plugin.setup(harness.ctx as never)
    const command = harness.commands.find((entry) => entry.name === "vision-model")
    expect(command).toBeDefined()

    await command?.execute({ sessionID: "ses_test", prompt: { text: "/vision-model acme/vision" } })

    const agent = harness.agents.find((entry) => entry.id === "vision")
    expect(agent?.model).toEqual({ providerID: "acme", id: "vision" })
    expect(harness.synthetic.at(-1)).toContain("acme/vision")
  })

  it("lists candidates when no argument is given", async () => {
    const harness = makeContext({
      models: [textModel, visionModel],
      agents: [{ id: "build", mode: "primary" }],
      defaultModel: { providerID: "acme", modelID: "text" },
    })

    harness.storage.set("vision.model", {
      key: "acme/vision",
      providerID: "acme",
      id: "vision",
      at: new Date().toISOString(),
    })

    await plugin.setup(harness.ctx as never)
    const command = harness.commands.find((entry) => entry.name === "vision-model")

    await command?.execute({ sessionID: "ses_test", prompt: { text: "/vision-model" } })

    const text = harness.synthetic.at(-1) ?? ""
    expect(text).toContain("## Vision")
    expect(text).toContain("acme/vision")
    expect(text).not.toContain("Expected `provider/model`")
  })

  it("clears a stored pin and explains when the option keeps overriding it", async () => {
    const harness = makeContext({
      models: [textModel, visionModel],
      agents: [{ id: "build", mode: "primary" }],
      defaultModel: { providerID: "acme", modelID: "text" },
      options: { model: "acme/vision" },
    })

    harness.storage.set("vision.model", {
      key: "acme/vision",
      providerID: "acme",
      id: "vision",
      at: new Date().toISOString(),
    })

    await plugin.setup(harness.ctx as never)
    const command = harness.commands.find((entry) => entry.name === "vision-model")

    await command?.execute({ sessionID: "ses_test", prompt: { text: "/vision-model auto" } })

    const text = harness.synthetic.at(-1) ?? ""
    expect(text).toContain("Stored pin cleared")
    expect(text).toContain("options.model")
    expect(harness.storage.has("vision.model")).toBe(false)
  })

  it("clears the pin without the override note when no option is set", async () => {
    const harness = makeContext({
      models: [textModel, visionModel],
      agents: [{ id: "build", mode: "primary" }],
      defaultModel: { providerID: "acme", modelID: "text" },
    })

    harness.storage.set("vision.model", {
      key: "acme/vision",
      providerID: "acme",
      id: "vision",
      at: new Date().toISOString(),
    })

    await plugin.setup(harness.ctx as never)
    const command = harness.commands.find((entry) => entry.name === "vision-model")

    await command?.execute({ sessionID: "ses_test", prompt: { text: "/vision-model auto" } })

    const text = harness.synthetic.at(-1) ?? ""
    expect(text).toContain("Pin cleared")
    expect(text).not.toContain("Stored pin cleared")
    expect(text).not.toContain("options.model")
    expect(harness.storage.has("vision.model")).toBe(false)
  })

  it("re-binds the agent to the inherited model when a pin is cleared", async () => {
    const harness = makeContext({
      models: [textModel, visionModel, visionAlt],
      agents: [{ id: "build", mode: "primary" }],
      defaultModel: { providerID: "acme", modelID: "vision" },
    })

    await plugin.setup(harness.ctx as never)
    const command = harness.commands.find((entry) => entry.name === "vision-model")

    await command?.execute({ sessionID: "ses_test", prompt: { text: "acme/vision-alt" } })
    expect(harness.agents.find((entry) => entry.id === "vision")?.model).toEqual({
      providerID: "acme",
      id: "vision-alt",
    })

    await command?.execute({ sessionID: "ses_test", prompt: { text: "auto" } })

    expect(harness.storage.has("vision.model")).toBe(false)
    expect(harness.agents.find((entry) => entry.id === "vision")?.model).toEqual({
      providerID: "acme",
      id: "vision",
    })
  })

  it("removes the agent and skill when clearing a pin leaves no usable model", async () => {
    const harness = makeContext({
      models: [textModel, visionModel],
      agents: [{ id: "build", mode: "primary" }],
      defaultModel: { providerID: "acme", modelID: "text" },
    })

    await plugin.setup(harness.ctx as never)
    const command = harness.commands.find((entry) => entry.name === "vision-model")

    await command?.execute({ sessionID: "ses_test", prompt: { text: "acme/vision" } })
    expect(harness.agents.some((entry) => entry.id === "vision")).toBe(true)
    expect(harness.skills.map((skill) => skill.id)).toEqual(["vision"])

    await command?.execute({ sessionID: "ses_test", prompt: { text: "auto" } })

    expect(harness.storage.has("vision.model")).toBe(false)
    expect(harness.agents.some((entry) => entry.id === "vision")).toBe(false)
    expect(harness.skills).toHaveLength(0)
    expect(harness.synthetic.at(-1)).toContain("Choose one with /vision-model")
  })

  it("accepts the argument with or without the command prefix", async () => {
    const harness = makeContext({
      models: [textModel, visionModel],
      agents: [{ id: "build", mode: "primary" }],
      defaultModel: { providerID: "acme", modelID: "text" },
    })

    await plugin.setup(harness.ctx as never)
    const command = harness.commands.find((entry) => entry.name === "vision-model")

    await command?.execute({ sessionID: "ses_test", prompt: { text: "acme/vision" } })

    expect(harness.agents.find((entry) => entry.id === "vision")?.model).toEqual({
      providerID: "acme",
      id: "vision",
    })
  })

  it("asks for provider/model only when the argument is malformed", async () => {
    const harness = makeContext({
      models: [textModel, visionModel],
      agents: [{ id: "build", mode: "primary" }],
      defaultModel: { providerID: "acme", modelID: "text" },
    })

    await plugin.setup(harness.ctx as never)
    const command = harness.commands.find((entry) => entry.name === "vision-model")

    await command?.execute({ sessionID: "ses_test", prompt: { text: "/vision-model notamodel" } })

    expect(harness.synthetic.at(-1)).toBe("Expected `provider/model`, for example `9router/vision`.")
  })

  it("refuses to pin a model that cannot see", async () => {
    const harness = makeContext({
      models: [textModel, visionModel],
      agents: [{ id: "build", mode: "primary" }],
      defaultModel: { providerID: "acme", modelID: "text" },
    })

    await plugin.setup(harness.ctx as never)
    const command = harness.commands.find((entry) => entry.name === "vision-model")

    await command?.execute({ sessionID: "ses_test", prompt: { text: "/vision-model acme/text" } })

    expect(harness.agents.some((entry) => entry.id === "vision")).toBe(false)
    expect(harness.synthetic.at(-1)).toContain("not an available image-capable")
  })

  it("reports the plugin version and keeps the host version separate", async () => {
    const harness = makeContext({
      models: [textModel, visionModel],
      agents: [{ id: "build", mode: "primary" }],
      defaultModel: { providerID: "acme", modelID: "vision" },
    })

    await plugin.setup(harness.ctx as never)
    const doctor = harness.commands.find((entry) => entry.name === "vision-doctor")
    await doctor?.execute({ sessionID: "ses_test", prompt: { text: "/vision-doctor" } })

    const text = harness.synthetic.at(-1) ?? ""
    expect(text).toContain(`plugin: opencode-vision-plugin ${PLUGIN_VERSION}`)
    expect(text).toContain("opencode: 2.4.3")
    expect(text).not.toContain("opencode-vision-plugin 2.4.3")
    expect(PLUGIN_VERSION).toBe(packageVersion)
  })

  it("warns that a config pin outranks a command pin after a restart", async () => {
    const harness = makeContext({
      models: [textModel, visionModel, visionAlt],
      agents: [{ id: "build", mode: "primary" }],
      defaultModel: { providerID: "acme", modelID: "text" },
      options: { model: "acme/vision" },
    })

    await plugin.setup(harness.ctx as never)
    const command = harness.commands.find((entry) => entry.name === "vision-model")
    await command?.execute({ sessionID: "ses_test", prompt: { text: "/vision-model acme/vision-alt" } })

    const text = harness.synthetic.at(-1) ?? ""
    expect(text).toContain("Vision pinned to `acme/vision-alt`")
    expect(text).toContain("options.model")
    expect(text).toContain("after a restart")
  })
})
