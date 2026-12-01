import type { ModelResolution, SelectionMode } from "./model-policy"
import { cheapestCost, modelKey } from "./model-policy"

export interface DoctorInput {
  version: string
  /** Host OpenCode version, shown separately from the plugin's own version. */
  appVersion?: string
  mode: SelectionMode
  resolution: ModelResolution
  totalModels: number
  capableModels: number
  grants: Array<{ id: string; grant: boolean }>
  pinned?: string
  stored?: string
  maxCandidates?: number
}

function formatCost(model: {
  cost?: ReadonlyArray<{ input?: number; output?: number }>
}): string {
  const cost = cheapestCost(model as Parameters<typeof cheapestCost>[0])
  return cost === null ? "cost unknown" : `cost ${cost}/M`
}

export function buildDoctorReport(input: DoctorInput): string {
  const lines: string[] = []
  lines.push("# opencode-vision-plugin doctor")
  lines.push("")
  lines.push(`- plugin: opencode-vision-plugin ${input.version}`)
  if (input.appVersion) lines.push(`- opencode: ${input.appVersion}`)
  lines.push(`- selection mode: ${input.mode === false ? "off" : input.mode}`)
  lines.push(`- models: ${input.capableModels} of ${input.totalModels} declare image input`)
  if (input.pinned) lines.push(`- pinned: ${input.pinned}`)
  if (input.stored) lines.push(`- stored: ${input.stored}`)
  lines.push("")

  if (input.resolution.status === "resolved") {
    const verified = input.resolution.verified ? "verified" : "unverified"
    lines.push(
      `**Selected:** \`${input.resolution.providerID}/${input.resolution.id}\` (${input.resolution.source}, ${verified})`,
    )
  } else if (input.resolution.status === "choice-required") {
    lines.push(`**Needs a choice:** ${input.resolution.reason}`)
  } else {
    lines.push(`**Unavailable:** ${input.resolution.reason}`)
  }
  lines.push("")

  if (input.resolution.candidates.length > 0) {
    const max = input.maxCandidates ?? 25
    const shown = input.resolution.candidates.slice(0, max)
    lines.push("## Candidates")
    lines.push("")
    lines.push("| model | name | notes |")
    lines.push("| --- | --- | --- |")
    for (const model of shown) {
      lines.push(`| \`${modelKey(model)}\` | ${model.name ?? "-"} | ${formatCost(model)} |`)
    }
    const rest = input.resolution.candidates.length - shown.length
    if (rest > 0) {
      lines.push(`| \`…and ${rest} more\` | | run \`/vision-doctor deep\` for the full list |`)
    }
    lines.push("")
  }

  if (input.resolution.notes.length > 0) {
    lines.push("## Notes")
    lines.push("")
    for (const note of input.resolution.notes) lines.push(`- ${note}`)
    lines.push("")
  }

  const pending = input.grants.filter((entry) => entry.grant)
  lines.push("## Agent access")
  lines.push("")
  if (pending.length === 0) {
    lines.push("All primary agents can call `vision`.")
  } else {
    lines.push(`Otherwise allowed, but currently blocked: ${pending.map((entry) => `\`${entry.id}\``).join(", ")}`)
    lines.push("Set `grantAgents: \"auto\"` or add a `subagent vision` allow rule to each profile.")
  }
  lines.push("")
  lines.push(
    `Run \`/vision-model\` to list or pin a model. Version ${input.version} selects by declared capability; a real image check is not implemented yet.`,
  )
  return lines.join("\n")
}
