// Code-aware compressor, ported from headroom-core transforms/code_compressor.rs.
// Keeps imports, types, signatures and top-level code verbatim; function bodies keep their first whole
// statements up to a per-symbol line budget (importance-weighted, hard cap 5) and end with
// `// [N lines omitted; calls: ...]`.
// ponytail: headroom finds functions with tree-sitter and re-parses the output to reject invalid syntax.
// We don't ship those grammars, so functions are found by per-language regex + brace/indent matching
// and the original order is kept. Swap in web-tree-sitter grammars if precision matters.
import { detectLanguage } from "./detect"

const MAX_BODY_LINES = 5
const TARGET_RATE = 0.2

interface Def {
  name: string
  start: number // first signature line
  bodyStart: number // first body line
  bodyEnd: number // exclusive
  closing?: number // line holding the closing brace (brace languages)
  indent: string
}

const CONTROL = new Set(["if", "for", "while", "switch", "catch", "return", "function", "new", "else", "do", "try", "with", "await", "throw", "typeof", "super", "this"])

const FUNC: Record<string, RegExp[]> = {
  javascript: [
    /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([\w$]+)/,
    /^\s*(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)|[\w$]+)\s*(?::[^=]+)?=>\s*\{/,
  ],
  go: [/^func\s+(?:\([^)]*\)\s*)?(\w+)/],
  rust: [/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:default\s+)?(?:async\s+)?(?:const\s+)?(?:unsafe\s+)?(?:extern\s+"[^"]*"\s+)?fn\s+(\w+)/],
  java: [
    /^\s*(?:(?:public|private|protected|static|final|abstract|synchronized|native|default)\s+)*(?:<[^>]+>\s+)?[\w<>[\],.? ]+\s+(\w+)\s*\(/,
    /^\s*(?:public|private|protected)\s+(\w+)\s*\(/,
  ],
}
FUNC.typescript = FUNC.javascript
const JS_METHOD = /^\s*(?:(?:public|private|protected|static|async|override|readonly|get|set|abstract)\s+)*\*?([\w$#]+)\s*(?:<[^>]*>)?\s*\(/

// Remove string literals and line comments so braces inside them are not counted.
function code(line: string, language: string) {
  const single = language === "rust" ? /'(?:\\.|[^'\\]){0,2}'/g : /'(?:\\.|[^'\\])*'/g
  return line
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/`(?:\\.|[^`\\])*`/g, "``")
    .replace(single, "''")
    .replace(/\/\*.*?\*\//g, "")
    .replace(/\/\/.*$/, "")
}

const braceDelta = (line: string, language: string) => {
  const c = code(line, language)
  return (c.match(/\{/g)?.length ?? 0) - (c.match(/\}/g)?.length ?? 0)
}

function braceBlock(lines: string[], start: number, language: string) {
  // Signature may span lines; give up if it ends in ';' (declaration only) before a '{'.
  let open = -1
  for (let j = start; j < Math.min(lines.length, start + 12); j++) {
    const c = code(lines[j], language)
    if (c.includes("{")) {
      open = j
      break
    }
    if (c.trimEnd().endsWith(";")) return undefined
  }
  if (open === -1) return undefined
  let depth = 0
  for (let k = open; k < lines.length; k++) {
    depth += braceDelta(lines[k], language)
    if (depth <= 0) return k === open ? undefined : { open, close: k }
  }
  return undefined
}

const indentOf = (line: string) => line.length - line.trimStart().length

function findDefs(lines: string[], language: string): Def[] {
  const defs: Def[] = []
  if (language === "python") {
    for (let i = 0; i < lines.length; i++) {
      const m = /^(\s*)(?:async\s+)?def\s+(\w+)/.exec(lines[i])
      if (!m) continue
      let sigEnd = i
      let parens = 0
      for (; sigEnd < lines.length; sigEnd++) {
        const c = code(lines[sigEnd].replace(/#.*$/, ""), language)
        parens += (c.match(/[([{]/g)?.length ?? 0) - (c.match(/[)\]}]/g)?.length ?? 0)
        if (parens <= 0 && c.trimEnd().endsWith(":")) break
      }
      let end = sigEnd + 1
      while (end < lines.length && (!lines[end].trim() || indentOf(lines[end]) > m[1].length)) end++
      while (end > sigEnd + 1 && !lines[end - 1].trim()) end--
      if (end <= sigEnd + 1) continue
      defs.push({ name: m[2], start: i, bodyStart: sigEnd + 1, bodyEnd: end, indent: m[1] })
      i = end - 1
    }
    return defs
  }

  const classRanges: [number, number][] = []
  if (language === "javascript" || language === "typescript") {
    lines.forEach((line, i) => {
      if (!/^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+[\w$]+/.test(line)) return
      const block = braceBlock(lines, i, language)
      if (block) classRanges.push([block.open, block.close])
    })
  }
  for (let i = 0; i < lines.length; i++) {
    let name = FUNC[language]?.map((re) => re.exec(lines[i])?.[1]).find(Boolean)
    if (!name && classRanges.some(([a, b]) => i > a && i < b)) name = JS_METHOD.exec(lines[i])?.[1]
    if (!name || CONTROL.has(name)) continue
    const block = braceBlock(lines, i, language)
    // Stand-in for headroom's syntax re-parse: a real function closes with a `}` line aligned with its
    // signature. Anything else means string/regex/comment braces fooled the counter, so leave it whole.
    if (!block || !/^\s*\}/.test(lines[block.close]) || indentOf(lines[block.close]) !== indentOf(lines[i])) continue
    defs.push({ name, start: i, bodyStart: block.open + 1, bodyEnd: block.close, closing: block.close, indent: "" })
    i = block.close
  }
  return defs
}

// Group body lines into whole top-level statements (by brace depth or indentation).
function statements(lines: string[], def: Def, language: string) {
  const out: [number, number][] = []
  const base = Math.min(...lines.slice(def.bodyStart, def.bodyEnd).filter((l) => l.trim()).map(indentOf))
  let depth = 0
  let current: [number, number] | undefined
  let quote: string | undefined // open triple-quoted string (python)
  for (let i = def.bodyStart; i < def.bodyEnd; i++) {
    const line = lines[i]
    const trimmed = line.trim()
    if (language === "python") {
      if (quote) {
        current![1] = i
        if (trimmed.includes(quote)) quote = undefined
        continue
      }
      if (!trimmed) continue
      const continues = current && (indentOf(line) > base || /^[)\]}]/.test(trimmed))
      if (continues) current![1] = i
      else if (!trimmed.startsWith("#")) out.push((current = [i, i]))
      else continue
      const triple = /"""|'''/.exec(trimmed)?.[0]
      if (triple && trimmed.split(triple).length % 2 === 0) quote = triple
      continue
    }
    if (!trimmed) continue
    const comment = /^(\/\/|\/\*|\*)/.test(trimmed)
    if (depth === 0) {
      if (comment) continue
      out.push((current = [i, i]))
    } else current![1] = i
    depth = Math.max(0, depth + braceDelta(line, language))
  }
  return out
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const roundHalfEven =(x: number) => (Math.abs(x % 1) === 0.5 ? 2 * Math.round(x / 2) : Math.round(x))

// headroom _analyze_symbol_importance + _allocate_body_budget.
function bodyLimits(text: string, lines: string[], defs: Def[], language: string, context: string) {
  const names = new Set(defs.map((d) => d.name))
  const contextLower = context.toLowerCase()
  const contextWords = new Set(contextLower.split(/[\s,;:.()[\]{}"']+/).filter(Boolean))
  const calls = new Map<Def, string[]>()
  const raw = defs.map((def) => {
    const body = lines.slice(def.bodyStart, def.bodyEnd).join("\n")
    const called = [...names].filter((n) => n !== def.name && new RegExp(`(?<![\\w$])${escape(n)}\\s*\\(`).test(body)).sort()
    calls.set(def, called)
    const occurrences = text.match(new RegExp(`(?<![\\w$])${escape(def.name)}(?![\\w$])`, "g"))?.length ?? 0
    const defCount = defs.filter((d) => d.name === def.name).length
    let score = Math.max(occurrences - defCount, 0)
    score += language === "go" ? Number(/^[A-Z]/.test(def.name)) : Number(!def.name.startsWith("_"))
    score += called.length * 0.5
    if (language === "python" && /^__.*__$/.test(def.name)) score += 2
    if (language === "go" && /^[A-Z]/.test(def.name)) score += 1
    const lower = def.name.toLowerCase()
    if (contextWords.has(lower) || (lower.length > 3 && contextLower.includes(lower))) score += 3
    return score
  })
  const min = Math.min(...raw)
  const range = Math.max(...raw) - min
  const scores = raw.map((r) => (range > 0 ? Math.round(((r - min) / range) * 1000) / 1000 : 0.5))
  const sizes = defs.map((d) => Math.max(d.bodyEnd - d.start - 1, 1))

  const total = text.trim().split("\n").length
  const budget = Math.max(total * TARGET_RATE - Math.max(total - sizes.reduce((a, b) => a + b, 0), 0), 0)
  const weights = scores.map((s, i) => Math.max(s, 0.05) * sizes[i])
  const totalWeight = weights.reduce((a, b) => a + b, 0)
  const limits = new Map<Def, number>()
  defs.forEach((def, i) => {
    const limit = totalWeight === 0 ? Math.floor(budget / defs.length) : roundHalfEven((budget * weights[i]) / totalWeight)
    limits.set(def, Math.min(limit, sizes[i], MAX_BODY_LINES))
  })
  return { limits, calls }
}

export function compressCode(text: string, context = "", language = detectLanguage(text)?.language) {
  if (!text.trim() || text.length / 4 < 100 || !language) return undefined
  const lines = text.split("\n")
  // Unbalanced braces overall (template strings, regex literals, multi-line comments) make every block
  // boundary suspect: pass the whole input through rather than risk eliding the wrong lines.
  if (language !== "python" && lines.reduce((depth, line) => depth + braceDelta(line, language), 0) !== 0) return undefined
  const defs = findDefs(lines, language)
  if (defs.length === 0) return undefined
  const { limits, calls } = bodyLimits(text, lines, defs, language, context)
  const prefix = language === "python" ? "#" : "//"

  const out: string[] = []
  let cursor = 0
  let compressed = 0
  for (const def of defs) {
    const limit = limits.get(def) ?? MAX_BODY_LINES
    const end = def.closing !== undefined ? def.closing + 1 : def.bodyEnd
    if (end - def.start <= limit + 2) continue
    const stmts = statements(lines, def, language)
    let keptLines = 0
    let keepUntil = def.bodyStart
    let docstring: string | undefined
    let first = 0
    if (language === "python" && stmts[0] && /^[rbuRBU]?("""|''')/.test(lines[stmts[0][0]].trim())) {
      const [s, e] = stmts[0]
      const quote = /("""|''')/.exec(lines[s])![1]
      docstring = s === e ? lines[s] : `${lines[s].trimEnd()}${lines[s].trim().endsWith(quote) && lines[s].trim().length > 3 ? "" : quote}`
      first = 1
    }
    for (const [s, e] of stmts.slice(first)) {
      const size = e - s + 1
      if (keptLines + size > limit && keptLines > 0) break
      keptLines += size
      keepUntil = e + 1
    }
    const omitted = stmts.slice(first).reduce((sum, [s, e]) => sum + e - s + 1, 0) - keptLines
    if (omitted <= 0) continue

    const indent = /^\s*/.exec(lines.slice(def.bodyStart, def.bodyEnd).find((l) => l.trim()) ?? "")![0] || "    "
    const called = calls.get(def) ?? []
    const callInfo = called.length
      ? `; calls: ${called.slice(0, 5).join(", ")}${called.length > 5 ? ` +${called.length - 5} more` : ""}`
      : ""
    out.push(...lines.slice(cursor, def.bodyStart))
    if (docstring) out.push(docstring)
    const bodyFrom = first ? stmts[1]?.[0] ?? def.bodyStart : def.bodyStart
    out.push(...lines.slice(bodyFrom, Math.max(keepUntil, bodyFrom)))
    out.push(`${indent}${prefix} [${omitted} lines omitted${callInfo}]`)
    if (language === "python") out.push(`${indent}pass`)
    cursor = def.closing ?? def.bodyEnd
    compressed++
  }
  if (compressed === 0) return undefined
  out.push(...lines.slice(cursor))
  const result = out.join("\n")
  if (result.length / text.length < 0.05) return undefined
  return { text: result, language, bodies: compressed }
}
