export interface PermissionRule {
  action: string
  resource: string
  effect: string
}

export interface AgentLike {
  id: string
  mode?: string
  permissions?: readonly PermissionRule[]
}

export type GrantMode = "auto" | "off"

const SUBAGENT = "subagent"
const TARGET = "vision"

/**
 * Returns the rule that decides whether an agent may call the vision subagent.
 * Rules are matched in order and the last match wins, so we scan from the end.
 */
export function decidingVisionRule(agent: AgentLike): PermissionRule | undefined {
  const rules = agent.permissions ?? []
  for (let index = rules.length - 1; index >= 0; index -= 1) {
    const rule = rules[index]
    if (!rule || rule.action !== SUBAGENT) continue
    if (rule.resource === "*" || rule.resource === TARGET) return rule
  }
  return undefined
}

/**
 * No matching rule means OpenCode's base policy applies, which allows subagents.
 * A deny or ask still needs an explicit allow placed last.
 */
export function needsVisionGrant(agent: AgentLike, mode: GrantMode = "auto"): boolean {
  if (mode === "off") return false
  if (agent.id === TARGET) return false
  if (agent.mode === "subagent") return false
  const rule = decidingVisionRule(agent)
  if (!rule) return false
  return rule.effect !== "allow"
}

export function planVisionGrants(
  agents: readonly AgentLike[],
  mode: GrantMode = "auto",
): Array<{ id: string; grant: boolean }> {
  return agents.map((agent) => ({ id: agent.id, grant: needsVisionGrant(agent, mode) }))
}

export const VISION_ALLOW_RULE: PermissionRule = {
  action: SUBAGENT,
  resource: TARGET,
  effect: "allow",
}
