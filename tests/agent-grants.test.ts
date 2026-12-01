import { describe, expect, it } from "vitest"
import {
  decidingVisionRule,
  needsVisionGrant,
  planVisionGrants,
  type AgentLike,
} from "../src/agent-grants"

const agent = (permissions: AgentLike["permissions"], id = "roblox-dev"): AgentLike => ({
  id,
  mode: "primary",
  permissions,
})

describe("deciding rule", () => {
  it("uses the last matching rule", () => {
    const rules = [
      { action: "subagent", resource: "*", effect: "deny" },
      { action: "subagent", resource: "general", effect: "allow" },
    ]
    expect(decidingVisionRule(agent(rules))?.effect).toBe("deny")
  })

  it("skips unrelated actions and resources", () => {
    const rules = [
      { action: "edit", resource: "*", effect: "deny" },
      { action: "subagent", resource: "explore", effect: "deny" },
    ]
    expect(decidingVisionRule(agent(rules))).toBeUndefined()
  })
})

describe("grant decisions", () => {
  it("leaves agents without rules alone (base policy allows)", () => {
    expect(needsVisionGrant(agent([]))).toBe(false)
    expect(needsVisionGrant({ id: "software-engineer", mode: "primary" })).toBe(false)
  })

  it("adds a grant after a deny-all rule", () => {
    expect(needsVisionGrant(agent([
      { action: "subagent", resource: "*", effect: "deny" },
      { action: "subagent", resource: "general", effect: "allow" },
    ]))).toBe(true)
  })

  it("does not duplicate an existing allow", () => {
    expect(needsVisionGrant(agent([
      { action: "subagent", resource: "*", effect: "deny" },
      { action: "subagent", resource: "vision", effect: "allow" },
    ]))).toBe(false)
  })

  it("turns ask into an explicit allow", () => {
    expect(needsVisionGrant(agent([
      { action: "subagent", resource: "*", effect: "ask" },
    ]))).toBe(true)
  })

  it("respects grantAgents off and skips the vision agent itself", () => {
    const rules = [{ action: "subagent", resource: "*", effect: "deny" }]
    expect(needsVisionGrant(agent(rules), "off")).toBe(false)
    expect(needsVisionGrant({ id: "vision", mode: "subagent", permissions: rules })).toBe(false)
  })

  it("plans grants for every agent", () => {
    const plans = planVisionGrants([
      { id: "build", mode: "primary" },
      agent([{ action: "subagent", resource: "*", effect: "deny" }]),
    ])
    expect(plans).toEqual([
      { id: "build", grant: false },
      { id: "roblox-dev", grant: true },
    ])
  })
})
