import { describe, expect, it } from "vitest"
import {
  cheapestCost,
  isVisionCandidate,
  modelKey,
  parseModelRef,
  rankVisionModels,
  resolveVisionModel,
  type ModelLike,
} from "../src/model-policy"

const base: ModelLike = {
  providerID: "acme",
  id: "text-only",
  type: "chat",
  enabled: true,
  capabilities: { input: ["text"] },
  cost: [{ input: 1, output: 1 }],
}

const vision: ModelLike = {
  providerID: "acme",
  id: "vision-cheap",
  type: "chat",
  enabled: true,
  capabilities: { input: ["text", "image"] },
  cost: [{ input: 1, output: 2 }],
}

const visionExpensive: ModelLike = {
  providerID: "acme",
  id: "vision-pro",
  type: "chat",
  enabled: true,
  capabilities: { input: ["text", "image"] },
  cost: [{ input: 10, output: 20 }],
}

describe("model capability gates", () => {
  it("accepts chat models that declare image input", () => {
    expect(isVisionCandidate(vision)).toBe(true)
  })

  it("rejects text-only, disabled, and non-chat models", () => {
    expect(isVisionCandidate(base)).toBe(false)
    expect(isVisionCandidate({ ...vision, enabled: false })).toBe(false)
    expect(isVisionCandidate({ ...vision, type: "embedding" })).toBe(false)
    expect(isVisionCandidate({ ...vision, type: "image" })).toBe(false)
  })

  it("treats a missing type as chat", () => {
    expect(isVisionCandidate({ ...vision, type: undefined })).toBe(true)
  })
})

describe("ranking", () => {
  it("orders verified first, then known cost", () => {
    const ranked = rankVisionModels([visionExpensive, vision], [])
    expect(ranked.map(modelKey)).toEqual(["acme/vision-cheap", "acme/vision-pro"])

    const verified = rankVisionModels([visionExpensive, vision], ["acme/vision-pro"])
    expect(verified.map(modelKey)).toEqual(["acme/vision-pro", "acme/vision-cheap"])
  })

  it("puts unknown cost last", () => {
    const ranked = rankVisionModels([{ ...visionExpensive, cost: [] }, vision], [])
    expect(ranked.map(modelKey)).toEqual(["acme/vision-cheap", "acme/vision-pro"])
  })

  it("computes the cheapest tier", () => {
    expect(cheapestCost({ ...vision, cost: [{ input: 4, output: 4 }, { input: 1, output: 1 }] })).toBe(2)
    expect(cheapestCost({ ...vision, cost: [] })).toBeNull()
  })
})

describe("model reference parsing", () => {
  it("requires provider/model", () => {
    expect(parseModelRef("9router/vision")).toEqual({ providerID: "9router", id: "vision" })
    expect(parseModelRef("/vision")).toBeNull()
    expect(parseModelRef("vision")).toBeNull()
    expect(parseModelRef("vision/")).toBeNull()
  })
})

describe("resolveVisionModel", () => {
  const models = [base, vision, visionExpensive]

  it("reports unavailable when nothing can see", () => {
    const result = resolveVisionModel({ models: [base], mode: "inherit" })
    expect(result.status).toBe("unavailable")
    expect(result.candidates).toHaveLength(0)
  })

  it("honours an explicit pin", () => {
    const result = resolveVisionModel({ models, pinned: "acme/vision-pro", mode: "inherit" })
    expect(result.status).toBe("resolved")
    if (result.status === "resolved") {
      expect(result.source).toBe("pin")
      expect(result.id).toBe("vision-pro")
    }
  })

  it("never silently replaces a pinned model that cannot see", () => {
    const result = resolveVisionModel({ models, pinned: "acme/text-only", mode: "auto" })
    expect(result.status).toBe("unavailable")
  })

  it("never silently replaces a missing pinned model", () => {
    const result = resolveVisionModel({ models, pinned: "other/model", mode: "auto" })
    expect(result.status).toBe("unavailable")
  })

  it("inherits the default model when it can see", () => {
    const result = resolveVisionModel({
      models,
      mode: "inherit",
      defaultRef: { providerID: "acme", modelID: "vision-pro" },
    })
    expect(result.status).toBe("resolved")
    if (result.status === "resolved") expect(result.source).toBe("inherit")
  })

  it("asks for a choice when the default cannot see", () => {
    const result = resolveVisionModel({
      models,
      mode: "inherit",
      defaultRef: { providerID: "acme", modelID: "text-only" },
    })
    expect(result.status).toBe("choice-required")
    expect(result.candidates).toHaveLength(2)
  })

  it("only auto-selects when the mode allows it", () => {
    const disabled = resolveVisionModel({ models, mode: false })
    expect(disabled.status).toBe("choice-required")

    const automatic = resolveVisionModel({ models, mode: "auto" })
    expect(automatic.status).toBe("resolved")
    if (automatic.status === "resolved") {
      expect(automatic.source).toBe("auto")
      expect(automatic.id).toBe("vision-cheap")
    }
  })

  it("keeps a stored choice and explains when it disappears", () => {
    const stored = resolveVisionModel({ models, mode: "auto", stored: "acme/vision-pro" })
    expect(stored.status).toBe("resolved")
    if (stored.status === "resolved") expect(stored.source).toBe("stored")

    const missing = resolveVisionModel({ models, mode: "auto", stored: "gone/model" })
    expect(missing.status).toBe("resolved")
    if (missing.status === "resolved") {
      expect(missing.source).toBe("auto")
      expect(missing.notes.some((note) => note.includes("gone/model"))).toBe(true)
    }
  })

  it("marks verification from the verified list", () => {
    const result = resolveVisionModel({
      models,
      mode: "inherit",
      defaultRef: { providerID: "acme", modelID: "vision-pro" },
      verifiedKeys: ["acme/vision-pro"],
    })
    expect(result.status).toBe("resolved")
    if (result.status === "resolved") expect(result.verified).toBe(true)
  })
})
