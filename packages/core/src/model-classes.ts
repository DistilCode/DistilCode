export * as ModelClasses from "./model-classes"

import path from "path"
import fs from "fs/promises"
import { Global } from "./global"

export type ID = "class1" | "class2" | "class3"

export type Info = Partial<Record<ID, string>> & {
  variants?: Partial<Record<ID, string>>
}

export const ids = ["class1", "class2", "class3"] as const

export const file = path.join(Global.Path.state, "model-classes.json")

export const meta: Record<ID, { title: string; description: string }> = {
  class1: { title: "Class 1", description: "Most capable model, used as the main agent." },
  class2: { title: "Class 2", description: "A model with balance between performance and cost. Used for localisation and delegation." },
  class3: { title: "Class 3", description: "Cheapest model. Used for delegating menial tasks." },
}

// The Claude Code agent runs through the Claude Agent SDK, which only takes these aliases; AutoJev picks among them
// instead of the user's classes.
export const claudeCode = {
  providerID: "claude-code",
  agent: "claude",
  models: { class1: "opus", class2: "sonnet", class3: "haiku" } satisfies Record<ID, string>,
} as const

export async function read(): Promise<Info> {
  try {
    const value = JSON.parse(await fs.readFile(file, "utf8"))
    if (!value || typeof value !== "object") return {}
    const result: Info = {}
    for (const id of ids) {
      const model = (value as Record<string, unknown>)[id]
      if (typeof model === "string" && model.trim()) result[id] = model.trim()
    }
    const variants = (value as Record<string, unknown>).variants
    if (variants && typeof variants === "object") {
      result.variants = {}
      for (const id of ids) {
        const variant = (variants as Record<string, unknown>)[id]
        if (typeof variant === "string" && variant.trim()) result.variants[id] = variant.trim()
      }
      if (Object.keys(result.variants).length === 0) delete result.variants
    }
    return result
  } catch {
    return {}
  }
}

export async function write(info: Info): Promise<void> {
  const next: Info = {}
  for (const id of ids) {
    const model = info[id]?.trim()
    if (model) next[id] = model
  }
  for (const id of ids) {
    const variant = info.variants?.[id]?.trim()
    if (!variant) continue
    next.variants ??= {}
    next.variants[id] = variant
  }
  await fs.mkdir(Global.Path.state, { recursive: true })
  await fs.writeFile(file, JSON.stringify(next, null, 2) + "\n", "utf8")
}
