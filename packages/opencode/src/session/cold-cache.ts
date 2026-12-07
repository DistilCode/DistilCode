import path from "path"
import type { SessionV1 } from "@opencode-ai/core/v1/session"

/** Provider prompt caches (Anthropic's default) expire after five idle minutes; the heater refreshes just inside it. */
export const CACHE_TTL = 5 * 60_000

export type Reason = "reread" | "edited" | "duplicate" | "volatile" | "image"

const DEDUPE_TOOLS = new Set(["bash", "glob", "grep"])
// Output that is stale the moment it is read: process lists, clocks, repo status, environment dumps.
const VOLATILE =
  /^\s*(ps|top|date|uptime|env|printenv|free|df|git\s+status|docker\s+ps|Get-Process|Get-Date|Get-Location)\b/i
const READ_LIMIT = 2000

/**
 * Once the prompt cache has gone cold the next request re-writes the whole prefix anyway, so stale or redundant tool
 * results can be collapsed without losing a cache hit. Returns the completed tool parts to collapse, oldest first.
 * Todo lists, task results and edits are never collapsed; already-collapsed parts are skipped.
 */
export function collapsible(messages: SessionV1.WithParts[], directory: string) {
  const tools = messages
    .flatMap((message) => message.parts)
    .filter(
      (part): part is SessionV1.ToolPart & { state: SessionV1.ToolStateCompleted } =>
        part.type === "tool" && part.state.status === "completed" && !part.state.time.compacted,
    )
  return tools.flatMap((part, index) => {
    if (part.metadata?.collapsed !== undefined) return []
    const later = tools.slice(index + 1)
    const reason = textReason(part, later, directory) ?? (hasImage(part) && later.some(hasImage) ? "image" : undefined)
    return reason ? [{ part, reason }] : []
  })
}

export function placeholder(reason: Reason, part: SessionV1.ToolPart, id?: string) {
  const raw = id ? ` The original output is saved: call viewraw with id "${id}" to see it.` : ""
  if (reason === "reread")
    return `[Result collapsed: this file was read again later and that read covers this range. Read it again if you need this part explicitly.${raw}]`
  if (reason === "edited")
    return `[Result collapsed: the file was modified after this read, so this content is stale. Read the file again for its current contents.${raw}]`
  if (reason === "duplicate") return `[Result collapsed: the same command ran again later; see the latest result.${raw}]`
  if (reason === "volatile")
    return `[Result collapsed: this command's output changes over time and is now stale. Run it again if you need it.${raw}]`
  const file = typeof part.state.input.filePath === "string" ? ` Read ${part.state.input.filePath} again to view it.` : ""
  return `[Image removed from context; only the latest image is kept.${file}]`
}

function textReason(
  part: SessionV1.ToolPart & { state: SessionV1.ToolStateCompleted },
  later: Array<SessionV1.ToolPart & { state: SessionV1.ToolStateCompleted }>,
  directory: string,
): Reason | undefined {
  const input = part.state.input
  if (part.tool === "read" && typeof input.filePath === "string") {
    const file = path.resolve(directory, input.filePath)
    if (later.some((next) => edited(next, directory).includes(file))) return "edited"
    const [start, end] = range(input)
    const covered = later.some((next) => {
      if (next.tool !== "read" || typeof next.state.input.filePath !== "string") return false
      if (path.resolve(directory, next.state.input.filePath) !== file) return false
      const [from, to] = range(next.state.input)
      return from <= start && to >= end
    })
    return covered ? "reread" : undefined
  }
  if (part.tool === "bash" && typeof input.command === "string" && VOLATILE.test(input.command)) return "volatile"
  if (DEDUPE_TOOLS.has(part.tool) && later.some((next) => next.tool === part.tool && key(next) === key(part)))
    return "duplicate"
  return undefined
}

function range(input: Record<string, unknown>) {
  const start = typeof input.offset === "number" && input.offset > 0 ? input.offset : 1
  return [start, start + (typeof input.limit === "number" ? input.limit : READ_LIMIT)]
}

// The description is the model's own label for a command; the same command under a new label is still a duplicate.
function key(part: SessionV1.ToolPart) {
  return JSON.stringify({ ...part.state.input, description: undefined })
}

function edited(part: SessionV1.ToolPart, directory: string) {
  const input = part.state.input
  if ((part.tool === "edit" || part.tool === "write") && typeof input.filePath === "string")
    return [path.resolve(directory, input.filePath)]
  if (part.tool === "apply_patch" && typeof input.patchText === "string")
    return [...input.patchText.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((match) =>
      path.resolve(directory, match[1].trim()),
    )
  return []
}

function hasImage(part: SessionV1.ToolPart & { state: SessionV1.ToolStateCompleted }) {
  return !!part.state.attachments?.some((attachment) => attachment.mime.startsWith("image/"))
}

export * as ColdCache from "./cold-cache"
