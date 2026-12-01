export interface ModelLike {
  providerID: string
  id: string
  modelID?: string
  name?: string
  type?: string
  enabled?: boolean
  capabilities?: { input?: readonly string[] }
  cost?: ReadonlyArray<{ input?: number; output?: number }>
}

export type SelectionMode = "inherit" | "auto" | false

export interface ModelResolutionBase {
  candidates: ModelLike[]
  notes: string[]
}

export type ModelResolution =
  | (ModelResolutionBase & {
      status: "resolved"
      providerID: string
      id: string
      source: "pin" | "env" | "stored" | "inherit" | "auto"
      verified: boolean
    })
  | (ModelResolutionBase & { status: "choice-required"; reason: string })
  | (ModelResolutionBase & { status: "unavailable"; reason: string })

export function modelKey(model: Pick<ModelLike, "providerID" | "id">): string {
  return `${model.providerID}/${model.id}`
}

export function parseModelRef(value: string): { providerID: string; id: string } | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  const slash = trimmed.indexOf("/")
  if (slash <= 0 || slash === trimmed.length - 1) return null
  return { providerID: trimmed.slice(0, slash), id: trimmed.slice(slash + 1) }
}

export function isVisionCandidate(model: ModelLike): boolean {
  if (model.enabled === false) return false
  const type = model.type ?? "chat"
  if (type !== "chat") return false
  return model.capabilities?.input?.includes("image") === true
}

export function cheapestCost(model: ModelLike): number | null {
  let best: number | null = null
  for (const tier of model.cost ?? []) {
    const input = typeof tier.input === "number" ? tier.input : undefined
    const output = typeof tier.output === "number" ? tier.output : undefined
    if (input === undefined && output === undefined) continue
    const total = (input ?? 0) + (output ?? 0)
    if (best === null || total < best) best = total
  }
  return best
}

export function rankVisionModels(models: readonly ModelLike[], verifiedKeys: readonly string[] = []): ModelLike[] {
  const verified = new Set(verifiedKeys)
  return models
    .filter(isVisionCandidate)
    .slice()
    .sort((a, b) => {
      const aVerified = verified.has(modelKey(a)) ? 1 : 0
      const bVerified = verified.has(modelKey(b)) ? 1 : 0
      if (aVerified !== bVerified) return bVerified - aVerified

      const aCost = cheapestCost(a)
      const bCost = cheapestCost(b)
      if (aCost === null && bCost !== null) return 1
      if (aCost !== null && bCost === null) return -1
      if (aCost !== null && bCost !== null && aCost !== bCost) return aCost - bCost

      return modelKey(a).localeCompare(modelKey(b))
    })
}

function findByKey(models: readonly ModelLike[], key: string): ModelLike | undefined {
  return models.find((model) => modelKey(model) === key)
}

export function resolveVisionModel(input: {
  models: readonly ModelLike[]
  pinned?: string
  env?: string
  stored?: string
  defaultRef?: { providerID: string; modelID: string } | null
  mode: SelectionMode
  verifiedKeys?: readonly string[]
}): ModelResolution {
  const notes: string[] = []
  const candidates = rankVisionModels(input.models, input.verifiedKeys)
  const verified = new Set(input.verifiedKeys ?? [])

  if (candidates.length === 0) {
    return {
      status: "unavailable",
      reason: "No enabled chat model declares image input. Configure a vision-capable model first.",
      candidates,
      notes,
    }
  }

  const explicit = input.pinned ?? input.env
  if (explicit) {
    const parsed = parseModelRef(explicit)
    if (!parsed) {
      return {
        status: "unavailable",
        reason: `Invalid model reference "${explicit}". Expected provider/model.`,
        candidates,
        notes,
      }
    }
    const key = `${parsed.providerID}/${parsed.id}`
    const match = findByKey(input.models, key)
    if (!match) {
      return {
        status: "unavailable",
        reason: `Pinned model ${key} is not available in this OpenCode instance.`,
        candidates,
        notes,
      }
    }
    if (!isVisionCandidate(match)) {
      return {
        status: "unavailable",
        reason: `Pinned model ${key} is available but does not declare image input.`,
        candidates,
        notes,
      }
    }
    return {
      status: "resolved",
      providerID: match.providerID,
      id: match.id,
      source: input.pinned ? "pin" : "env",
      verified: verified.has(key),
      candidates,
      notes,
    }
  }

  if (input.stored) {
    const match = findByKey(candidates, input.stored)
    if (match) {
      return {
        status: "resolved",
        providerID: match.providerID,
        id: match.id,
        source: "stored",
        verified: verified.has(input.stored),
        candidates,
        notes,
      }
    }
    notes.push(`Stored choice ${input.stored} is no longer an image-capable model; it was ignored.`)
  }

  if (input.mode !== false && input.defaultRef) {
    const defaultKey = `${input.defaultRef.providerID}/${input.defaultRef.modelID}`
    const match = findByKey(candidates, defaultKey)
    if (match) {
      return {
        status: "resolved",
        providerID: match.providerID,
        id: match.id,
        source: "inherit",
        verified: verified.has(defaultKey),
        candidates,
        notes,
      }
    }
    notes.push(`Default model ${defaultKey} cannot read images.`)
  }

  if (input.mode === "auto") {
    const first = candidates[0]
    if (first) {
      const key = modelKey(first)
      return {
        status: "resolved",
        providerID: first.providerID,
        id: first.id,
        source: "auto",
        verified: verified.has(key),
        candidates,
        notes,
      }
    }
  }

  return {
    status: "choice-required",
    reason:
      input.mode === false
        ? "Automatic selection is disabled. Pin a model with options.model or /vision-model."
        : "The current default model cannot read images. Choose one of the candidates explicitly.",
    candidates,
    notes,
  }
}
