// Regex content-type detection, ported from headroom-core transforms/content_detector.rs.

export type ContentType = "json" | "source_code" | "search" | "build" | "diff" | "html" | "tabular" | "text"

export interface Detection {
  type: ContentType
  confidence: number
  language?: string
}

const SEARCH_RESULT = /^[^\s:]+:\d+:/
const DIFF_HEADER =
  /^(diff --git|diff --combined |diff --cc |--- a\/|@@\s+-\d+,\d+\s+\+\d+,\d+\s+@@|@@@+\s+-\d+(?:,\d+)?\s+(?:-\d+(?:,\d+)?\s+)+\+\d+(?:,\d+)?\s+@@@+)/
const DIFF_CHANGE = /^[+-][^+-]/

const CODE_PATTERNS: [string, RegExp[]][] = [
  ["python", [/^\s*(def|class|import|from|async def)\s+\w+/, /^\s*@\w+/, /^\s*"""/, /^\s*if __name__\s*==/]],
  ["javascript", [/^\s*(function|const|let|var|class|import|export)\s+/, /^\s*(async\s+function|=>\s*\{)/, /^\s*module\.exports/]],
  ["typescript", [/^\s*(interface|type|enum|namespace)\s+\w+/, /^:\s*(string|number|boolean|any|void)\b/]],
  ["go", [/^\s*(func|type|package|import)\s+/, /^\s*func\s+\([^)]+\)\s+\w+/]],
  ["rust", [/^\s*(fn|struct|enum|impl|mod|use|pub)\s+/, /^\s*#\[/]],
  ["java", [/^\s*(public|private|protected)\s+(class|interface|enum)/, /^\s*@\w+/, /^\s*package\s+[\w.]+;/]],
]

const LOG_PATTERNS = [
  /\b(ERROR|FAIL|FAILED|FATAL|CRITICAL)\b/i,
  /\b(WARN|WARNING)\b/i,
  /\b(INFO|DEBUG|TRACE)\b/i,
  /^\s*\d{4}-\d{2}-\d{2}/,
  /^\s*\[\d{2}:\d{2}:\d{2}\]/,
  /^={3,}|^-{3,}/,
  /^\s*PASSED|^\s*FAILED|^\s*SKIPPED/,
  // Not in headroom's detector, though its log compressor knows both formats: runs of jest `PASS file` or
  // pytest -v `test_x PASSED [ 4%]` lines otherwise read as plain text.
  /^(PASS|FAIL) \S| (PASSED|FAILED|SKIPPED|XFAIL|XPASS|ERROR)( \[\s*\d+%\])?\s*$/,
  /^npm ERR!|^yarn error|^cargo error/,
  /Traceback \(most recent call last\)/,
  /^\s*at\s+[\w.$]+\(/,
  /^<!\[LOG\[/,
]

const nonEmpty = (lines: string[]) => lines.filter((l) => l.trim()).length

function detectJson(content: string): Detection | undefined {
  const trimmed = content.trim()
  if (!trimmed.startsWith("[") && !trimmed.startsWith("{")) return undefined
  try {
    JSON.parse(trimmed)
  } catch {
    return undefined
  }
  return { type: "json", confidence: 1 }
}

function detectDiff(content: string): Detection | undefined {
  let headers = 0
  let changes = 0
  for (const line of content.split("\n").slice(0, 500)) {
    if (DIFF_HEADER.test(line)) headers++
    if (DIFF_CHANGE.test(line)) changes++
  }
  if (headers === 0) return undefined
  return { type: "diff", confidence: Math.min(0.5 + headers * 0.2 + changes * 0.05, 1) }
}

function detectHtml(content: string): Detection | undefined {
  const sample = content.slice(0, 3000)
  const doctype = /^\s*<!doctype\s+html/i.test(sample)
  const html = /<html[\s>]/i.test(sample)
  const structural = (sample.match(/<(div|span|script|style|link|meta|nav|header|footer|aside|article|section|main)[\s>]/gi) ?? []).length
  if (!doctype && !html && structural < 3) return undefined
  const confidence = Math.min(
    (doctype ? 0.5 : 0) +
      (html ? 0.3 : 0) +
      (/<head[\s>]/i.test(sample) ? 0.1 : 0) +
      (/<body[\s>]/i.test(sample) ? 0.1 : 0) +
      Math.min(structural * 0.03, 0.3),
    1,
  )
  return confidence < 0.5 ? undefined : { type: "html", confidence }
}

const GIT_STATUS_STATES = new Set([
  "new file",
  "modified",
  "deleted",
  "renamed",
  "copied",
  "typechange",
  "both modified",
  "both added",
  "both deleted",
  "added by us",
  "deleted by us",
  "added by them",
  "deleted by them",
])

function detectGitStatus(content: string): Detection | undefined {
  const [first, ...lines] = content.split("\n")
  if (!/^(On branch |HEAD detached at |HEAD detached from )/.test(first)) return undefined
  const headings: Record<string, string> = {
    "Changes to be committed:": "staged",
    "Changes not staged for commit:": "unstaged",
    "Untracked files:": "untracked",
    "Unmerged paths:": "unmerged",
  }
  let section: string | undefined
  let heading = false
  let paths = false
  for (const line of lines) {
    if (headings[line]) {
      section = headings[line]
      heading = true
    }
    if (section === "untracked" && line.startsWith("\t") && line.trim()) paths = true
    else if (section) {
      const idx = line.trimStart().indexOf(": ")
      if (idx !== -1 && GIT_STATUS_STATES.has(line.trimStart().slice(0, idx))) paths = true
    }
  }
  return heading && paths ? { type: "tabular", confidence: 1 } : undefined
}

function detectSearch(content: string): Detection | undefined {
  const lines = content.split("\n").slice(0, 100)
  const matching = lines.filter((l) => {
    if (!l.trim() || !SEARCH_RESULT.test(l)) return false
    const prefix = l.split(":")[0]
    return !/[<>=]/.test(prefix)
  }).length
  const total = nonEmpty(lines)
  if (matching === 0 || total === 0 || matching / total < 0.3) return undefined
  return { type: "search", confidence: Math.min(0.4 + (matching / total) * 0.6, 1) }
}

function detectLog(content: string): Detection | undefined {
  const lines = content.split("\n").slice(0, 200)
  let matches = 0
  let errors = 0
  for (const line of lines) {
    const idx = LOG_PATTERNS.findIndex((p) => p.test(line))
    if (idx === -1) continue
    matches++
    if (idx < 2) errors++
  }
  const total = nonEmpty(lines)
  if (matches === 0 || total === 0 || matches / total < 0.1) return undefined
  return { type: "build", confidence: Math.min(0.3 + (matches / total) * 0.5 + errors * 0.05, 1) }
}

export function detectLanguage(content: string) {
  const lines = content.split("\n").slice(0, 100)
  // Insertion order + first-on-tie mirrors the Python dict/max semantics headroom keeps.
  const scores = new Map<string, number>()
  for (const line of lines) {
    for (const [name, patterns] of CODE_PATTERNS) {
      if (patterns.some((p) => p.test(line))) scores.set(name, (scores.get(name) ?? 0) + 1)
    }
  }
  let best: [string, number] | undefined
  for (const entry of scores) if (!best || entry[1] > best[1]) best = entry
  if (!best || best[1] < 3) return undefined
  const ratio = best[1] / Math.max(nonEmpty(lines), 1)
  return { language: best[0], confidence: Math.min(0.4 + ratio * 0.4 + best[1] * 0.02, 1) }
}

/** Dispatch order matches headroom's detect_content_type. */
export function detect(content: string): Detection {
  if (!content.trim()) return { type: "text", confidence: 0 }
  const json = detectJson(content)
  if (json) return json
  const diff = detectDiff(content)
  if (diff && diff.confidence >= 0.7) return diff
  const html = detectHtml(content)
  if (html && html.confidence >= 0.7) return html
  const status = detectGitStatus(content)
  if (status) return status
  const search = detectSearch(content)
  if (search && search.confidence >= 0.6) return search
  const log = detectLog(content)
  if (log && log.confidence >= 0.5) return log
  const code = detectLanguage(content)
  if (code && code.confidence >= 0.5) return { type: "source_code", ...code }
  return { type: "text", confidence: 0.5 }
}
