// TextCrusher: extractive prose compressor, ported from headroom-core transforms/text_crusher/crusher.rs.
// Kept segments are verbatim input sentences in original order; nothing is rewritten.
// ponytail: headroom segments CJK text with ICU; here CJK runs fall through the ASCII splitter
// (one segment per line). Add Intl.Segmenter if CJK-heavy outputs show up.
import { bm25Batch } from "./shared"

const CONFIG = {
  targetRatio: 0.5,
  wRecency: 1,
  wRelevance: 2,
  wSalience: 1.5,
  minSegmentChars: 12,
  nearDupThreshold: 0.85,
  minSegmentsForCrush: 6,
}

const KEYWORDS = new Set(["error", "exception", "failed", "failure", "fail", "warning", "traceback", "assert", "todo", "fixme"])

function splitSegments(text: string) {
  const segments: string[] = []
  for (const line of text.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    // Split after . ! ? followed by whitespace.
    for (const part of trimmed.split(/(?<=[.!?])\s+/)) if (part.trim()) segments.push(part.trim())
  }
  return segments
}

const tokens = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []

function shingles(words: string[], k = 3) {
  const set = new Set<string>()
  if (words.length < k) {
    for (let size = 1; size <= words.length; size++)
      for (let i = 0; i + size <= words.length; i++) set.add(words.slice(i, i + size).join("\u0001"))
    return set
  }
  for (let i = 0; i + k <= words.length; i++) set.add(words.slice(i, i + k).join("\u0001"))
  return set
}

function isSalient(word: string) {
  if (/\d/.test(word)) return true
  if (KEYWORDS.has(word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase())) return true
  const alpha = word.match(/\p{L}/gu) ?? []
  if (alpha.length >= 2 && alpha.every((c) => c === c.toUpperCase() && c !== c.toLowerCase())) return true
  return /^[\p{L}_][^.]*\.[\p{L}_]/u.test(word)
}

export function crushText(content: string, context = "", targetRatio = CONFIG.targetRatio) {
  const segments = splitSegments(content)
  const n = segments.length
  if (n < CONFIG.minSegmentsForCrush) return undefined
  const ratio = Math.min(Math.max(targetRatio, 0.05), 1)
  const targetChars = Math.max(1, Math.floor(segments.reduce((s, x) => s + x.length, 0) * ratio))
  const segTokens = segments.map(tokens)
  const relevance = bm25Batch(segments, context)

  const scores = segments.map((segment, i) => {
    const words = segment.split(/\s+/).filter(Boolean)
    const salience = words.filter(isSalient).length / (words.length + 1)
    const score = CONFIG.wRecency * ((i + 1) / n) + CONFIG.wRelevance * relevance[i] + CONFIG.wSalience * salience
    return segment.length < CONFIG.minSegmentChars ? score * 0.25 : score
  })
  const order = segments.map((_, i) => i).sort((a, b) => scores[b] - scores[a] || a - b)

  const kept = new Array<boolean>(n).fill(false)
  const seen = new Set<string>()
  let keptChars = 0
  let keptCount = 0
  for (const i of order) {
    if (keptChars >= targetChars) break
    const sh = shingles(segTokens[i])
    if (sh.size > 0) {
      let covered = 0
      for (const s of sh) if (seen.has(s)) covered++
      if (covered / sh.size >= CONFIG.nearDupThreshold) continue
    }
    kept[i] = true
    keptCount++
    for (const s of sh) seen.add(s)
    keptChars += segments[i].length
  }
  if (keptCount === 0) return undefined
  return {
    text: segments.filter((_, i) => kept[i]).join("\n"),
    kept: keptCount,
    total: n,
  }
}
