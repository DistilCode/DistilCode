// Build/test log compressor, ported from headroom-core transforms/log_compressor.rs.
// Keeps errors/fails (first, last, top-scored), deduped warnings, stack traces (runtime frames collapsed),
// summary lines and context around all of them, then caps the total adaptively.
import { computeOptimalK } from "./shared"

const CONFIG = {
  maxErrors: 10,
  errorContextLines: 3,
  maxStackTraces: 3,
  stackTraceMaxLines: 20,
  maxWarnings: 5,
  maxTotalLines: 100,
  minLines: 50,
  traceHeadFrames: 3,
  traceAppFrames: 5,
}

type Level = "error" | "fail" | "warn" | "info" | "debug" | "trace" | "unknown"
type Flavor = "python" | "js" | "java" | "rust_error" | "rust_backtrace" | "go" | "dotnet"

interface Line {
  n: number
  text: string
  level: Level
  trace: boolean
  summary: boolean
  score: number
}

const LEVELS: [Level, RegExp][] = [
  ["error", /\b(ERROR|error|Error|FATAL|fatal|Fatal|CRITICAL|critical)\b/],
  ["fail", /\b(FAIL|FAILED|fail|failed|Fail|Failed)\b/],
  ["warn", /\b(WARN|WARNING|warn|warning|Warn|Warning)\b/],
  ["info", /\b(INFO|info|Info)\b/],
  ["debug", /\b(DEBUG|debug|Debug)\b/],
  ["trace", /\b(TRACE|trace|Trace)\b/],
]

// headroom picks the leftmost word-boundary match; ties at the same position go to the earlier level.
function classify(line: string): Level {
  let best: [Level, number] = ["unknown", Infinity]
  for (const [level, re] of LEVELS) {
    const m = re.exec(line)
    if (m && m.index < best[1]) best = [level, m.index]
  }
  return best[0]
}

const hasLineCol = (s: string) => /:\d+:\d/.test(s)
const isPythonFrame = (s: string) => s.startsWith('File "') && s.includes('", line ') && /\d$/.test(s)
const isJsFrame = (s: string) => s.startsWith("at ") && s.includes("(") && s.includes(")") && hasLineCol(s)
const isJavaFrame = (s: string) => /^at [\w.$/]+\(/.test(s)
const isDotnetFrame = (s: string) => s.startsWith("at ") && s.includes(") in ") && s.includes(":line ")
const isRustBacktraceFrame = (s: string) => /^\s*\d+:\s*0x[0-9a-fA-F]+/.test(s)
const isGoroutineHeader = (s: string) => /^goroutine \d+ \[/.test(s)
const isGoFileFrame = (s: string) => s.startsWith("\t") && s.includes(".go:") && s.includes(" +0x")
const isGoCallFrame = (s: string) =>
  s.startsWith("created by ") || (!/^[ \t]/.test(s) && s.endsWith(")") && /^[\w./*]*\.[\w./*]*\(/.test(s))
const isDotnetExceptionHead = (s: string) => /^[\w.`+]*\.[\w.`+]*Exception:/.test(s)
const isJavaMore = (s: string) => /^\.\.\. \d+ more\s*$/.test(s)

function flavorFor(line: string): Flavor | undefined {
  const t = line.trimStart()
  if (t.startsWith("Traceback (most recent call last)") || isPythonFrame(t)) return "python"
  if (t.startsWith("Unhandled exception.") || isDotnetFrame(t)) return "dotnet"
  if (isJsFrame(t)) return "js"
  if (isJavaFrame(t)) return "java"
  if (t.startsWith("--> ") && hasLineCol(t)) return "rust_error"
  if ((t.startsWith("thread '") && t.includes("panicked at")) || t.startsWith("stack backtrace:") || isRustBacktraceFrame(line))
    return "rust_backtrace"
  if (line.startsWith("panic: ") || line.startsWith("fatal error: ") || isGoroutineHeader(line)) return "go"
  return undefined
}

function terminates(flavor: Flavor, line: string, soFar: number) {
  const t = line.trimStart()
  switch (flavor) {
    case "python": {
      if (/^[ \t]/.test(line) || line === "") return false
      if (/^(Traceback|File |During handling|The above exception)/.test(t)) return false
      return !/^\p{Lu}/u.test(t)
    }
    case "js":
      return !t.startsWith("at ") && line !== ""
    case "java":
      return !t.startsWith("at ") && !/^(Caused by:|Suppressed:)/.test(t) && !isJavaMore(t) && line !== ""
    case "dotnet":
      return line !== "" && !(t.startsWith("at ") || t.startsWith("--->") || t.startsWith("--- End of") || isDotnetExceptionHead(t))
    case "rust_error":
      return !t.startsWith("--> ") && line !== ""
    case "rust_backtrace":
      if (line === "" || soFar === 1) return false
      return !/^\d/.test(t) && !/^[ \t]/.test(line) && !t.startsWith("stack backtrace:") && !t.startsWith("note: run with")
    case "go":
      if (line === "") return false
      return !(
        line.startsWith("\t") ||
        isGoroutineHeader(line) ||
        isGoCallFrame(line) ||
        line.startsWith("panic: ") ||
        line.startsWith("fatal error: ") ||
        line.startsWith("[signal ")
      )
  }
}

const isFrame = (line: string) => {
  const t = line.trimStart()
  return t.startsWith("at ") || (t.startsWith('File "') && t.includes('", line ')) || isRustBacktraceFrame(line) || isGoFileFrame(line) || isGoCallFrame(line)
}
const isChainHead = (line: string) =>
  /^(Caused by:|Suppressed:|\.\.\. |--->|--- End of|During handling|The above exception)/.test(line.trimStart())

const RUNTIME_PREFIXES = ["at java.", "at jdk.", "at sun.", "at javax.", "at scala.", "at System.", "at Microsoft.", "runtime.", "created by runtime."]
const RUNTIME_MARKERS = ["site-packages/", "/usr/lib/python", "lib/python3.", "node:internal/", "node_modules/", "(internal/", "core::", "std::", "alloc::", "rust_begin_unwind", "__rust_", "/rustc/", "/usr/local/go/src/", "/libexec/src/runtime/"]
const isRuntimeFrame = (line: string) =>
  RUNTIME_PREFIXES.some((p) => line.trimStart().startsWith(p)) || RUNTIME_MARKERS.some((m) => line.includes(m))

function collapseTrace(stack: Line[]) {
  const kept: Line[] = []
  const dropped = new Set<number>()
  let frames = 0
  let app = 0
  let runStart: number | undefined
  let runLen = 0
  let prevDropped = false
  const flush = () => {
    if (runStart === undefined) return
    kept.push({ n: runStart, text: `      [... ${runLen} frames collapsed]`, level: "unknown", trace: true, summary: false, score: 0.8 })
    runStart = undefined
    runLen = 0
  }
  for (const line of stack) {
    if (isFrame(line.text) && !isChainHead(line.text)) {
      frames++
      const runtime = isRuntimeFrame(line.text)
      if (frames <= CONFIG.traceHeadFrames || (!runtime && app < CONFIG.traceAppFrames)) {
        if (!runtime) app++
        flush()
        kept.push(line)
        prevDropped = false
      } else {
        runStart ??= line.n
        runLen++
        dropped.add(line.n)
        prevDropped = true
      }
    } else if (prevDropped && /^[ \t]/.test(line.text) && !isChainHead(line.text)) {
      runLen++
      dropped.add(line.n)
    } else {
      flush()
      kept.push(line)
      prevDropped = false
    }
  }
  flush()
  return { kept, dropped }
}

function isSummary(line: string) {
  if (line.startsWith("===") || line.startsWith("---")) return true
  if (/^\d+ (passed|failed|skipped|error|warning)/.test(line)) return true
  if (/^(Tests?|Suites?):?\s+\d/.test(line)) return true
  if (/^(TOTAL|Total|Summary)/.test(line)) return true
  return /^(Build|Compile|Test)/.test(line) && /succeeded|failed|complete/.test(line)
}

const LEVEL_SCORE: Record<Level, number> = { error: 1, fail: 1, warn: 0.5, info: 0.1, unknown: 0.1, debug: 0.05, trace: 0.02 }
const score = (l: Line) => Math.min(LEVEL_SCORE[l.level] + (l.trace ? 0.3 : 0) + (l.summary ? 0.4 : 0), 1)

function parse(lines: string[]): Line[] {
  let active: Flavor | undefined
  let traceLines = 0
  return lines.map((text, n) => {
    const line: Line = { n, text, level: classify(text), trace: false, summary: isSummary(text), score: 0 }
    if (active) {
      const capHit = traceLines >= CONFIG.stackTraceMaxLines
      if (capHit || terminates(active, text, traceLines)) {
        const prev = active
        active = flavorFor(text)
        if (active) {
          traceLines = 1
          line.trace = true
        } else if (capHit && !terminates(prev, text, 2)) {
          active = prev
          traceLines = 1
          line.trace = true
        } else traceLines = 0
      } else {
        line.trace = true
        traceLines++
      }
    } else {
      active = flavorFor(text)
      if (active) {
        traceLines = 1
        line.trace = true
      }
    }
    line.score = score(line)
    return line
  })
}

function firstLast(lines: Line[], max: number) {
  if (lines.length <= max) return lines
  const out = new Map<number, Line>([
    [lines[0].n, lines[0]],
    [lines[lines.length - 1].n, lines[lines.length - 1]],
  ])
  for (const l of [...lines].sort((a, b) => b.score - a.score || a.n - b.n)) {
    if (out.size >= max) break
    out.set(l.n, l)
  }
  return [...out.values()]
}

// Conservative dedupe: only the region after the first ':' or '=' is normalized.
function dedupeKey(text: string) {
  const idx = text.search(/[:=]/)
  const split = idx === -1 ? text.length : idx
  return (
    text.slice(0, split) +
    text
      .slice(split)
      .replace(/\d+/g, "N")
      .replace(/0x[0-9a-fA-F]+/g, "ADDR")
      .replace(/\/[\w/]+\//g, "/PATH/")
  )
}

export function compressLog(content: string, bias = 1) {
  const raw = content.split("\n")
  if (raw.length < CONFIG.minLines) return undefined
  const all = parse(raw)
  const adaptiveMax = computeOptimalK(raw, bias, 10, CONFIG.maxTotalLines)

  const errors = all.filter((l) => l.level === "error")
  const fails = all.filter((l) => l.level === "fail")
  const seenWarn = new Set<string>()
  const warnings = all.filter((l) => l.level === "warn" && !seenWarn.has(dedupeKey(l.text)) && seenWarn.add(dedupeKey(l.text)))
  const traces: Line[][] = []
  let current: Line[] = []
  for (const l of all) {
    if (l.trace) current.push(l)
    else if (current.length) {
      traces.push(current)
      current = []
    }
  }
  if (current.length) traces.push(current)

  const selected = new Map<number, Line>()
  const add = (l: Line) => selected.set(l.n, l)
  firstLast(errors, CONFIG.maxErrors).forEach(add)
  firstLast(fails, CONFIG.maxErrors).forEach(add)
  warnings.slice(0, CONFIG.maxWarnings).forEach(add)
  const collapsed = new Set<number>()
  for (const stack of traces.slice(0, CONFIG.maxStackTraces)) {
    if (stack.length > CONFIG.stackTraceMaxLines) {
      const c = collapseTrace(stack)
      c.dropped.forEach((n) => collapsed.add(n))
      c.kept.slice(0, CONFIG.stackTraceMaxLines).forEach(add)
    } else stack.slice(0, CONFIG.stackTraceMaxLines).forEach(add)
  }
  all.filter((l) => l.summary).forEach(add)

  for (const idx of [...selected.keys()]) {
    for (let i = Math.max(0, idx - CONFIG.errorContextLines); i <= Math.min(all.length - 1, idx + CONFIG.errorContextLines); i++) {
      if (!selected.has(i) && !collapsed.has(i)) add(all[i])
    }
  }

  let ordered = [...selected.values()].sort((a, b) => a.n - b.n)
  if (ordered.length > adaptiveMax) {
    // headroom pytest_cap_reserve: run totals and the first `E ` assertion line survive the cap.
    const reserved = pytestReserve(all)
    for (const n of reserved) if (!selected.has(n)) ordered.push(all[n])
    ordered = ordered
      .sort((a, b) => Number(reserved.has(b.n)) - Number(reserved.has(a.n)) || b.score - a.score || a.n - b.n)
      .slice(0, adaptiveMax)
      .sort((a, b) => a.n - b.n)
  }

  const output = ordered.map((l) => l.text)
  const omitted = all.length - ordered.length
  const counts = (["error", "fail", "warn", "info"] as const).map((lvl) => [lvl, all.filter((l) => l.level === lvl).length] as const)
  const parts = counts.filter(([, n]) => n > 0).map(([lvl, n]) => `${n} ${lvl.toUpperCase()}`)
  if (omitted > 0)
    output.push(`[${omitted} lines omitted${parts.length ? `: ${parts.join(", ")}` : ""}${describeOmitted(all, ordered)}]`)
  return { text: output.join("\n"), kept: ordered.length, total: all.length }
}

function pytestReserve(all: Line[]) {
  const reserved = new Set<number>()
  let inSummary = false
  let header: number | undefined
  for (const line of all) {
    const text = line.text.replace(/\r$/, "")
    if (!text.startsWith("===")) continue
    const opens = text.endsWith("===") && text.includes("short test summary info")
    if (opens) header ??= line.n
    else if (inSummary) reserved.add(line.n)
    inSummary = opens
  }
  if (reserved.size === 0) return reserved
  const firstAssert = all.find((l) => (header === undefined || l.n < header) && l.text.startsWith("E "))
  if (firstAssert) reserved.add(firstAssert.n)
  return reserved
}

// headroom summarize_omitted: name the exception types and source files only the dropped lines mention,
// so the model can tell whether the cut part matters before calling viewraw.
function describeOmitted(all: Line[], kept: Line[]) {
  const errorLabel = (text: string) => {
    const t = text.trim()
    const code = /^error\[([A-Za-z0-9]+)\]/.exec(t)?.[1]
    if (code) return code
    const head = /^(?:E\s+)?([A-Z][\w.]*(?:Error|Exception|Warning)):/.exec(t)?.[1]
    return head
  }
  const sourceFile = (text: string) =>
    /^File "([^"]+)"/.exec(text.trim())?.[1] ?? /--> ([^:\s]*\.[^:\s]*)/.exec(text)?.[1]
  const keptN = new Set(kept.map((l) => l.n))
  const seenTypes = new Set(kept.map((l) => errorLabel(l.text)).filter(Boolean))
  const seenFiles = new Set(kept.map((l) => sourceFile(l.text)).filter(Boolean))
  const types = new Set<string>()
  const files = new Set<string>()
  for (const line of all) {
    if (keptN.has(line.n)) continue
    const type = errorLabel(line.text)
    const file = sourceFile(line.text)
    if (type && !seenTypes.has(type)) types.add(type)
    if (file && !seenFiles.has(file)) files.add(file)
  }
  const parts: string[] = []
  if (files.size) parts.push(`${files.size} more file${files.size === 1 ? "" : "s"}`)
  if (types.size) {
    const names = [...types].sort()
    parts.push(`${names.length} more exception type${names.length === 1 ? "" : "s"} (${names.slice(0, 5).join(", ")}${names.length > 5 ? ", ..." : ""})`)
  }
  return parts.length ? `; dropped lines mention ${parts.join(", ")}` : ""
}
