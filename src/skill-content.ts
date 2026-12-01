export const SKILL_DESCRIPTION =
  "Use for visual material in any domain, including an attachment or image path sent by itself. Inspect the referred material. Use native vision when pixels are available; call the vision subagent when the main model cannot see them or needs a second look."

export const SKILL_CONTENT = `# Using the visual companion

Use this when the user provides a visual attachment, refers to visual material from the conversation, or when the work produces visual evidence that needs checking. Photos, diagrams, documents, charts, screenshots, renders, and video frames are all in scope. If the message is only an image or a path, give a short orientation about that source. The user does not need to name \`vision\`.

## Choose the route

1. **If the request is only a technical fact**, use the appropriate measuring tool, for example for dimensions or alpha. Use OCR when it helps; verify doubtful text from pixels when readability or accuracy matters. Probe, OCR, crop, and measured comparison are used as needed.
2. **If the main model receives pixels**, observe directly. For a source given only as a path, open it with the visual read tool if the session supports it or its ability is unclear. A model name or a success message from a read tool does not prove that pixels arrived. Use \`vision\` when the user asks for it, or when a second check, many sources, or a complicated region analysis adds real value.
3. **If visual judgement is needed but the main model only receives text**, call the \`vision\` subagent when it is available. Pass the absolute file path that the child session can open, the user's question, the role of each source when there are several, and the relevant context and criteria. A new session does not inherit the parent attachment. If only an attachment marker arrives with no accessible path, ask for a file path OpenCode can open; re-uploading the same way may still drop the pixels. If the subagent is blocked, state the limit and continue with what can be done.

## While working

- Inspect the sources referenced or produced for this task. A single path does not mean the user wants the folder scanned or other files compared. For formats that cannot be read directly, pass a preview, page, or frame that the available and permitted tools can prepare. State what was covered; a sample does not represent the whole automatically.
- A short orientation usually needs one visual read; add metadata, OCR, or measurement only when the question needs it.
- Use the observation to decide the next step. If a change needs visual judgement, check the newest output when it can be captured inside the task scope. For follow-ups, reuse the \`vision\` session with its \`sessionID\` when available and include new sources or the latest version. History keeps context; do not assume old pixels are still available.
- Keep the origin of influential facts clear: what was observed from the image, what was measured, and what is still inference. If a number must be precise or the evidence is weak, measure it or prepare a native-resolution crop of the relevant area, then ask for a follow-up check. Never fill gaps from a filename or metadata.

This skill is guidance for the main agent. Invocation still depends on the available material, the model's decision, and the \`subagent\` permission of the calling profile.`
