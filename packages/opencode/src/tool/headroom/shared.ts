// Shared scoring helpers ported from headroom-core (relevance/bm25.rs, transforms/adaptive_sizer.rs).
import { createHash } from "crypto"
import { deflateSync } from "zlib"

export const md5 = (text: string) => createHash("md5").update(text).digest("hex")

export const ERROR_KEYWORDS = [
  "error",
  "exception",
  "failed",
  "failure",
  "critical",
  "fatal",
  "crash",
  "panic",
  "abort",
  "timeout",
  "denied",
  "rejected",
]

const BM25_TOKEN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\b\d{4,}\b|[a-z0-9_]+/g

export function bm25Tokens(text: string) {
  return text.toLowerCase().match(BM25_TOKEN) ?? []
}

/** headroom BM25Scorer.score_batch: k1=1.5, b=0.75, idf=ln2, normalized by 10, +0.3 for a matched token of 8+ chars. */
export function bm25Batch(items: string[], context: string): number[] {
  const query = bm25Tokens(context)
  if (query.length === 0) return items.map(() => 0)
  const qf = new Map<string, number>()
  for (const t of query) qf.set(t, (qf.get(t) ?? 0) + 1)
  const docs = items.map(bm25Tokens)
  const avg = docs.reduce((sum, d) => sum + d.length, 0) / Math.max(items.length, 1)
  return docs.map((doc) => {
    if (doc.length === 0) return 0
    const tf = new Map<string, number>()
    for (const t of doc) tf.set(t, (tf.get(t) ?? 0) + 1)
    const avgdl = avg > 0 ? avg : doc.length
    let raw = 0
    let long = false
    for (const [term, count] of qf) {
      const f = tf.get(term)
      if (!f) continue
      if (term.length >= 8) long = true
      raw += ((Math.LN2 * f * 2.5) / (f + 1.5 * (0.25 + (0.75 * doc.length) / avgdl))) * count
    }
    const score = Math.min(raw / 10, 1)
    return long ? Math.min(score + 0.3, 1) : score
  })
}

// ponytail: headroom's simhash hashes each 4-gram with MD5; FNV-1a (two seeds -> 64 bits) gives the same
// clustering behaviour without paying a createHash() per gram, and items are capped at 512 chars.
function fnv(text: string, seed: number) {
  let h = seed
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619)
  return h >>> 0
}

function simhash(text: string): [number, number] {
  const lower = text.slice(0, 512).toLowerCase()
  const votes = new Int32Array(64)
  const grams = Math.max(1, lower.length - 3)
  for (let i = 0; i < grams; i++) {
    const gram = lower.slice(i, i + 4)
    const lo = fnv(gram, 2166136261)
    const hi = fnv(gram, 0x811c9dc5 ^ 0x5bd1e995)
    for (let j = 0; j < 32; j++) {
      votes[j] += (lo >>> j) & 1 ? 1 : -1
      votes[j + 32] += (hi >>> j) & 1 ? 1 : -1
    }
  }
  let lo = 0
  let hi = 0
  for (let j = 0; j < 32; j++) {
    if (votes[j] > 0) lo |= 1 << j
    if (votes[j + 32] > 0) hi |= 1 << j
  }
  return [lo >>> 0, hi >>> 0]
}

function popcount(x: number) {
  x -= (x >>> 1) & 0x55555555
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333)
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24
}

function countUniqueSimhash(items: string[], threshold: number) {
  const clusters: [number, number][] = []
  for (const item of items) {
    const fp = simhash(item)
    if (!clusters.some((c) => popcount(c[0] ^ fp[0]) + popcount(c[1] ^ fp[1]) <= threshold)) clusters.push(fp)
  }
  return clusters.length
}

function bigramCurve(items: string[]) {
  const seen = new Set<string>()
  return items.map((item) => {
    const words = item.toLowerCase().split(/\s+/).filter(Boolean)
    if (words.length >= 2) for (let j = 0; j < words.length - 1; j++) seen.add(words[j] + "\u0001" + words[j + 1])
    else seen.add((words[0] ?? "") + "\u0001")
    return seen.size
  })
}

function findKnee(curve: number[]) {
  const n = curve.length
  if (n < 3) return undefined
  const yMin = curve[0]
  const yMax = curve[n - 1]
  if (yMax === yMin) return 1
  let best = -1
  let knee = 0
  for (let i = 0; i < n; i++) {
    const diff = (curve[i] - yMin) / (yMax - yMin) - i / (n - 1)
    if (diff > best) {
      best = diff
      knee = i
    }
  }
  return best < 0.05 ? undefined : knee + 1
}

function validateWithZlib(items: string[], k: number, maxK: number) {
  if (k >= items.length || k >= maxK) return k
  const full = items.join("\n")
  if (full.length < 200) return k
  const subset = items.slice(0, k).join("\n")
  const ratio = (s: string) => (s.length ? deflateSync(s, { level: 1 }).length / s.length : 1)
  return Math.abs(ratio(full) - ratio(subset)) > 0.15 ? Math.min(Math.floor(k * 1.2), maxK) : k
}

const SIMHASH_SAMPLE = 1_000

/** headroom compute_optimal_k: how many items to keep, from the knee of the unique-bigram saturation curve. */
export function computeOptimalK(items: string[], bias: number, minK: number, maxK?: number) {
  const n = items.length
  const max = maxK ?? n
  if (n <= 8) return n
  // Greedy simhash clustering is O(n * clusters); estimate diversity from an evenly strided sample so
  // a 50k-line log costs milliseconds, not a minute.
  const step = Math.max(1, Math.ceil(n / SIMHASH_SAMPLE))
  const sample = step === 1 ? items : items.filter((_, i) => i % step === 0)
  const unique = countUniqueSimhash(sample, 3)
  if (unique <= 3) return Math.min(Math.max(minK, unique), max)
  const diversity = unique / sample.length
  const floor = Math.max(minK, Math.floor(n * (0.3 + 0.7 * diversity)))
  let knee = findKnee(bigramCurve(items))
  if (knee === undefined) knee = floor
  else if (diversity > 0.7) knee = Math.max(knee, floor)
  const k = Math.min(Math.max(minK, Math.floor(knee * bias)), max)
  return Math.max(minK, Math.min(validateWithZlib(items, k, max), max))
}
