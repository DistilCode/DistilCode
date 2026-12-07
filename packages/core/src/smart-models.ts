import path from "path"
import { readFileSync } from "fs"
import { Global } from "./global"

export type Policy = { keywords: readonly string[] }

/** Used when the user has not written their own list to `file`. */
export const defaults = ["opus", "sol", "terra", "sonnet", "fable", "astra"]

/** Optional local override: {"keywords": ["opus", "sonnet", ...]} in the state directory. */
export const file = path.join(Global.Path.state, "smart-models.json")

function parse(value: unknown): string[] | undefined {
  if (
    !value ||
    typeof value !== "object" ||
    !("keywords" in value) ||
    !Array.isArray(value.keywords) ||
    !value.keywords.every((keyword): keyword is string => typeof keyword === "string" && keyword.trim().length > 0)
  )
    return undefined
  return [...new Set(value.keywords.map((keyword) => keyword.trim().toLowerCase()))]
}

let current: Policy | undefined

/** Read once, synchronously, so the mode (and so the tools and system prompt that form the cache prefix) stays fixed for the process. */
export function read(): Policy {
  if (!current) {
    let keywords: string[] | undefined
    try {
      keywords = parse(JSON.parse(readFileSync(file, "utf8")))
    } catch {}
    current = { keywords: keywords ?? defaults }
  }
  return current
}

/** A model whose id contains any smart-model keyword runs normal phases; every other model is "dumb". */
export function smart(modelID: string, keywords = read().keywords) {
  const id = modelID.toLowerCase()
  return keywords.some((keyword) => id.includes(keyword))
}

export * as SmartModels from "./smart-models"
