// Unified-diff compressor, ported from headroom-core transforms/diff_compressor.rs.
// Keeps every +/- line, trims context to 2 lines around changes, caps hunks per file and files per diff.

const CONFIG = { maxContextLines: 2, maxHunksPerFile: 10, maxFiles: 20, minLines: 50 }

interface Hunk {
  header: string
  lines: string[]
  additions: number
  deletions: number
  score: number
}

interface DiffFile {
  header: string
  oldFile: string
  newFile: string
  hunks: Hunk[]
  binary?: string
  mode?: string
  renames: string[]
}

const HUNK_HEADER =
  /^(?:@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@|@@@ -\d+(?:,\d+)? -\d+(?:,\d+)? \+\d+(?:,\d+)? @@@|@@@@ -\d+(?:,\d+)? -\d+(?:,\d+)? -\d+(?:,\d+)? \+\d+(?:,\d+)? @@@@)/
const FILE_HEADER = /^(diff --git a\/.+ b\/.+|diff --combined .+|diff --cc .+)$/
const PRIORITY = [
  /\b(error|exception|fail(?:ed|ure)?|fatal|critical|crash|panic)\b/i,
  /\b(important|note|todo|fixme|hack|xxx|bug|fix)\b/i,
  /\b(security|auth|password|secret|token)\b/i,
]

function parse(lines: string[]) {
  const pre: string[] = []
  const files: DiffFile[] = []
  let file: DiffFile | undefined
  let hunk: Hunk | undefined
  for (const line of lines) {
    if (FILE_HEADER.test(line)) {
      file = { header: line, oldFile: "", newFile: "", hunks: [], renames: [] }
      files.push(file)
      hunk = undefined
      continue
    }
    if (!file) {
      pre.push(line)
      continue
    }
    if (line.startsWith("new file mode") || line.startsWith("deleted file mode")) file.mode = line
    else if (/^(rename |similarity |copy |dissimilarity )/.test(line)) file.renames.push(line)
    else if (/^Binary files .+ differ$/.test(line)) file.binary = line
    if (/^--- (a\/.+|\/dev\/null)$/.test(line)) {
      file.oldFile = line
      continue
    }
    if (/^\+\+\+ (b\/.+|\/dev\/null)$/.test(line)) {
      file.newFile = line
      continue
    }
    if (HUNK_HEADER.test(line)) {
      hunk = { header: line, lines: [], additions: 0, deletions: 0, score: 0 }
      file.hunks.push(hunk)
      continue
    }
    if (!hunk) continue
    if (line.startsWith("+") && !line.startsWith("+++")) hunk.additions++
    else if (line.startsWith("-") && !line.startsWith("---")) hunk.deletions++
    hunk.lines.push(line)
  }
  return { pre, files }
}

function scoreHunks(files: DiffFile[], context: string) {
  const words = context.toLowerCase().split(/\s+/).filter((w) => w.length > 2)
  for (const hunk of files.flatMap((f) => f.hunks)) {
    const body = hunk.lines.join("\n").toLowerCase()
    let score = Math.min((hunk.additions + hunk.deletions) * 0.03, 0.3)
    score += words.filter((w) => body.includes(w)).length * 0.2
    if (PRIORITY.some((p) => p.test(body))) score += 0.3
    hunk.score = Math.min(score, 1)
  }
}

const startLine = (header: string) => Number(/\+(\d+)/.exec(header)?.[1] ?? 0)

// First + last + top-scored middle hunks, back in file order.
function selectHunks(hunks: Hunk[]) {
  if (hunks.length <= CONFIG.maxHunksPerFile) return hunks
  const middle = hunks
    .slice(1, -1)
    .sort((a, b) => b.score - a.score)
    .slice(0, CONFIG.maxHunksPerFile - 2)
  return [hunks[0], ...middle, hunks[hunks.length - 1]].sort((a, b) => startLine(a.header) - startLine(b.header))
}

function reduceContext(hunk: Hunk): Hunk {
  const changes = hunk.lines.flatMap((l, i) => (l.startsWith("+") || l.startsWith("-") ? [i] : []))
  if (changes.length === 0) return { ...hunk, lines: hunk.lines.slice(0, CONFIG.maxContextLines) }
  const keep = new Set<number>()
  for (const pos of changes)
    for (let i = Math.max(0, pos - CONFIG.maxContextLines); i <= Math.min(hunk.lines.length - 1, pos + CONFIG.maxContextLines); i++)
      keep.add(i)
  // `\ No newline at end of file` is a structural marker, not context.
  hunk.lines.forEach((l, i) => l.startsWith("\\") && keep.add(i))
  return { ...hunk, lines: [...keep].sort((a, b) => a - b).map((i) => hunk.lines[i]) }
}

export function compressDiff(content: string, context = "") {
  const lines = content.split("\n")
  if (lines.length < CONFIG.minLines) return undefined
  const { pre, files } = parse(lines)
  if (files.length === 0) return undefined
  scoreHunks(files, context)

  const changes = (f: DiffFile) => f.hunks.reduce((s, h) => s + h.additions + h.deletions, 0)
  const top = new Set([...files].sort((a, b) => changes(b) - changes(a)).slice(0, CONFIG.maxFiles))
  const kept = files.filter((f) => top.has(f))
  const droppedFiles = files.length - kept.length

  const out = [...pre]
  let additions = 0
  let deletions = 0
  let hunksOmitted = 0
  for (const file of kept) {
    additions += file.hunks.reduce((s, h) => s + h.additions, 0)
    deletions += file.hunks.reduce((s, h) => s + h.deletions, 0)
    out.push(file.header, ...file.renames)
    if (file.mode) out.push(file.mode)
    if (file.binary) {
      out.push(file.binary)
      continue
    }
    if (file.oldFile) out.push(file.oldFile)
    if (file.newFile) out.push(file.newFile)
    const selected = selectHunks(file.hunks)
    hunksOmitted += file.hunks.length - selected.length
    for (const hunk of selected.map(reduceContext)) out.push(hunk.header, ...hunk.lines)
  }
  const parts = [`${kept.length} files changed`, `+${additions} -${deletions} lines`]
  if (hunksOmitted > 0) parts.push(`${hunksOmitted} hunks omitted`)
  if (droppedFiles > 0) parts.push(`${droppedFiles} files omitted`)
  out.push(`[${parts.join(", ")}]`)
  return { text: out.join("\n"), files: kept.length, hunksOmitted }
}
