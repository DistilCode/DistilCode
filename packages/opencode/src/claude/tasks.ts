// Claude Code's task list (TaskCreate / TaskUpdate) mirrored into Distil's todo shape, so the TUI renders it like todowrite.
import type { SessionV1 } from "@opencode-ai/core/v1/session"

export type Task = { id: string; subject: string; status: string }

export const TOOLS = ["TaskCreate", "TaskUpdate"]

export function todos(tasks: readonly Task[]) {
  return tasks.map((task) => ({ content: task.subject, status: task.status, priority: "medium" }))
}

/** Applies one finished task tool call; undefined when it changed nothing Distil can show. */
export function apply(tasks: readonly Task[], name: string, input: Record<string, unknown>, result: unknown, output: string) {
  if (isRecord(result) && result.success === false) return undefined
  if (name === "TaskCreate") {
    // The structured result carries the new ID only when it is the sole tool result of its message; otherwise read the text.
    const created = isRecord(result) && isRecord(result.task) ? result.task.id : undefined
    const id = typeof created === "string" ? created : output.match(/#(\d+)/)?.[1]
    if (!id) return undefined
    return [...tasks.filter((task) => task.id !== id), { id, subject: text(input.subject) ?? "", status: "pending" }]
  }
  const id = text(input.taskId)
  if (!id || !tasks.some((task) => task.id === id)) return undefined
  if (input.status === "deleted") return tasks.filter((task) => task.id !== id)
  return tasks.map((task) =>
    task.id === id ? { id, subject: text(input.subject) ?? task.subject, status: text(input.status) ?? task.status } : task,
  )
}

/** The task list as of the latest completed task tool call in the session, so later turns can keep updating it. */
export function restore(parts: readonly SessionV1.Part[]): Task[] {
  const lists = parts.flatMap((part) =>
    part.type === "tool" && part.state.status === "completed" && Array.isArray(part.state.metadata.claudeTasks)
      ? [part.state.metadata.claudeTasks as Task[]]
      : [],
  )
  return lists.at(-1) ?? []
}

const text = (value: unknown) => (typeof value === "string" ? value : undefined)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

export * as ClaudeTasks from "./tasks"
