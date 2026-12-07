import path from "path"

export const SAVINGS_CHARS_PER_TOKEN = 4

const MAX_LINE_CHARS = 2_000

export interface TokenSavings {
  charsBefore: number
  charsAfter: number
  tokensSaved: number
}

export function estimateTokensFromChars(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) return 0
  return Math.ceil(chars / SAVINGS_CHARS_PER_TOKEN)
}

export function truncateLine(text: string): string {
  const stripped = text.replace(/\r?\n$/, "")
  if (stripped.length <= MAX_LINE_CHARS) return stripped
  return stripped.slice(0, MAX_LINE_CHARS).replace(/[\uD800-\uDBFF]$/, "") + "..."
}

export function normalizeDisplayPath(value: string): string {
  return value.replaceAll("\\", "/")
}

export function commonBaseDir(paths: string[]): string {
  if (paths.length === 0) return ""
  let base = path.dirname(paths[0])
  for (const filePath of paths.slice(1)) {
    const dir = path.dirname(filePath)
    while (base && dir !== base && !dir.startsWith(base + path.sep)) {
      const parent = path.dirname(base)
      if (parent === base) break
      base = parent
    }
  }
  return base
}

export interface GrepMatch {
  path: string
  line: number
  text: string
}

export function formatGrepOutput(matches: GrepMatch[], truncated: boolean): string {
  if (matches.length === 0) return "No files found"

  const total = matches.length
  const hasMore = truncated
  const base = commonBaseDir(matches.map((match) => match.path))
  const output = [`Found ${total} matches${hasMore ? " (more matches available)" : ""}`]
  if (base) output.push(`base=${base}`)

  let current = ""
  for (const match of matches) {
    if (current !== match.path) {
      if (current !== "") output.push("")
      current = match.path
      const relative = base ? path.relative(base, match.path) : match.path
      output.push(normalizeDisplayPath(relative) || match.path)
    }
    output.push(`${match.line}  ${match.text}`)
  }

  if (truncated) {
    output.push("")
    output.push("(Results truncated. Consider using a more specific path or pattern.)")
  }

  return output.join("\n")
}

/**
 * Unoptimized baseline: plain grep's per-line `path:line:text` format for the
 * same matches. Savings are the general character delta between this baseline
 * and the transformed output, so any future output-shrinking optimization is
 * automatically counted.
 */
export function formatPlainGrepOutput(matches: GrepMatch[], truncated: boolean): string {
  if (matches.length === 0) return "No files found"
  const output = matches.map((match) => `${normalizeDisplayPath(match.path)}:${match.line}:${match.text}`)
  if (truncated) {
    output.push("(Results truncated. Consider using a more specific path or pattern.)")
  }
  return output.join("\n")
}

export function computeGrepSavings(matches: GrepMatch[], truncated: boolean, transformed: string): TokenSavings | undefined {
  const charsBefore = formatPlainGrepOutput(matches, truncated).length
  const charsAfter = transformed.length
  const tokensSaved = estimateTokensFromChars(charsBefore - charsAfter)
  if (tokensSaved <= 0) return undefined
  return { charsBefore, charsAfter, tokensSaved }
}

function commonPrefix(names: string[]): string {
  let prefix = names[0] ?? ""
  for (const name of names.slice(1)) {
    while (prefix && !name.startsWith(prefix)) {
      prefix = prefix.slice(0, -1)
    }
  }
  return prefix
}

function commonSuffix(names: string[]): string {
  let suffix = names[0] ?? ""
  for (const name of names.slice(1)) {
    while (suffix && !name.endsWith(suffix)) {
      suffix = suffix.slice(1)
    }
  }
  return suffix
}

/**
 * Collapse same-directory file names into a brace group, e.g.
 * `["auth.test.ts", "bin-wrapper.test.ts", "connect.test.ts"]` ->
 * `{auth,bin-wrapper,connect}.test.ts`. Prefixes are only factored at a
 * word boundary (`.` or `-`); suffixes only from an extension boundary.
 */
export function collapseNames(names: string[]): string | undefined {
  if (names.length < 2 || names.some((name) => /[{},]/.test(name))) return undefined
  let prefix = commonPrefix(names)
  if (prefix !== "" && !/[.-]$/.test(prefix)) prefix = ""
  let suffix = commonSuffix(names)
  const dot = suffix.indexOf(".")
  suffix = dot === -1 ? "" : suffix.slice(dot)
  const stems = names.map((name) => name.slice(prefix.length, name.length - suffix.length))
  if (stems.some((stem) => stem === "")) return undefined
  return `${prefix}{${stems.join(",")}}${suffix}`
}

export function formatGlobOutput(files: string[], truncated: boolean): string {
  if (files.length === 0) return "No files found"

  const output: string[] = []
  const base = commonBaseDir(files)
  if (base) output.push(`base=${base}`)

  const byDir = new Map<string, string[]>()
  for (const file of files) {
    const relative = normalizeDisplayPath(base ? path.relative(base, file) : file)
    const slash = relative.lastIndexOf("/")
    const dir = slash === -1 ? "" : relative.slice(0, slash)
    const name = slash === -1 ? relative : relative.slice(slash + 1)
    const names = byDir.get(dir)
    if (names) {
      names.push(name)
    } else {
      byDir.set(dir, [name])
    }
  }

  for (const dir of [...byDir.keys()].sort()) {
    const names = (byDir.get(dir) ?? []).sort()
    const dirPrefix = dir ? `${dir}/` : ""
    const plain = names.map((name) => `${dirPrefix}${name}`)
    const collapsed = collapseNames(names)
    if (collapsed && `${dirPrefix}${collapsed}`.length < plain.join("\n").length) {
      output.push(`${dirPrefix}${collapsed}`)
    } else {
      output.push(...plain)
    }
  }

  if (truncated) {
    output.push("")
    output.push("(Results are truncated: showing first 100 results. Consider using a more specific path or pattern.)")
  }

  return output.join("\n")
}

/**
 * Unoptimized baseline: one absolute path per line, the historical glob
 * output format for the same files.
 */
export function formatPlainGlobOutput(files: string[], truncated: boolean): string {
  if (files.length === 0) return "No files found"
  const output = files.map((file) => normalizeDisplayPath(file))
  if (truncated) {
    output.push("")
    output.push("(Results are truncated: showing first 100 results. Consider using a more specific path or pattern.)")
  }
  return output.join("\n")
}

export function computeGlobSavings(files: string[], truncated: boolean, transformed: string): TokenSavings | undefined {
  const charsBefore = formatPlainGlobOutput(files, truncated).length
  const charsAfter = transformed.length
  const tokensSaved = estimateTokensFromChars(charsBefore - charsAfter)
  if (tokensSaved <= 0) return undefined
  return { charsBefore, charsAfter, tokensSaved }
}
