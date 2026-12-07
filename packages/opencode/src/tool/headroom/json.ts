// SmartCrusher: statistical JSON compressor, ported from headroom-core transforms/smart_crusher.
// Arrays of objects go lossless-first (column table); otherwise rows are sampled keeping first/last
// anchors, error/outlier/anomaly rows and query matches, with a `_ccr_dropped` sentinel standing in
// for the rest. Object keys are never dropped. Output is compact JSON.
// ponytail: headroom's TimeSeries / ClusterSample planners and change-point detection on object
// fields are folded into SmartSample here; port planning.rs fully if those shapes matter.
import { bm25Batch, computeOptimalK, ERROR_KEYWORDS } from "./shared"

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
type Obj = { [key: string]: Json }

const CONFIG = {
  minItems: 5,
  maxItems: 15,
  variance: 2,
  firstFraction: 0.3,
  lastFraction: 0.15,
  relevance: 0.3,
  losslessMinSavings: 0.15,
  maxDepth: 50,
}

const isObj = (v: Json): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v)
const dropped = (n: number, what: string) => `<<${n} ${what} offloaded; viewraw returns the original>>`

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length
const sampleVariance = (xs: number[]) => {
  if (xs.length < 2) return 0
  const m = mean(xs)
  return xs.reduce((a, x) => a + (x - m) ** 2, 0) / (xs.length - 1)
}

interface Field {
  name: string
  type: "numeric" | "string" | "other"
  unique: number
  mean?: number
  std?: number
}

function fieldStats(items: Obj[]): Field[] {
  const names = [...new Set(items.flatMap((i) => Object.keys(i)))]
  return names.map((name) => {
    const values = items.map((i) => i[name]).filter((v) => v !== undefined && v !== null)
    const unique = new Set(values.map((v) => JSON.stringify(v))).size / Math.max(values.length, 1)
    if (values.length && values.every((v) => typeof v === "number")) {
      const nums = values as number[]
      return { name, type: "numeric", unique, mean: mean(nums), std: Math.sqrt(sampleVariance(nums)) }
    }
    return { name, type: values.length && values.every((v) => typeof v === "string") ? "string" : "other", unique }
  })
}

const anomalies = (items: Obj[], fields: Field[]) => {
  const out = new Set<number>()
  for (const f of fields) {
    if (f.type !== "numeric" || !f.std) continue
    items.forEach((item, i) => {
      const v = item[f.name]
      if (typeof v === "number" && Math.abs(v - f.mean!) > CONFIG.variance * f.std!) out.add(i)
    })
  }
  return out
}

const errorItems = (strings: string[]) =>
  new Set(strings.flatMap((s, i) => (ERROR_KEYWORDS.some((k) => s.toLowerCase().includes(k)) ? [i] : [])))

// headroom detect_structural_outliers: rows with a field present in <20% of rows, or a rare value
// in a status-like field (top <=5 values cover >=80% of rows).
function structuralOutliers(items: Obj[]) {
  const out = new Set<number>()
  if (items.length < 5) return out
  const counts = new Map<string, number>()
  for (const item of items) for (const k of Object.keys(item)) counts.set(k, (counts.get(k) ?? 0) + 1)
  const n = items.length
  const rare = new Set([...counts].filter(([, c]) => c < n * 0.2).map(([k]) => k))
  items.forEach((item, i) => Object.keys(item).some((k) => rare.has(k)) && out.add(i))
  for (const [field] of [...counts].filter(([, c]) => c >= n * 0.8).sort()) {
    const keyOf = (v: Json) => (v === null ? "__none__" : typeof v === "string" ? v : JSON.stringify(v))
    const values = items.filter((i) => field in i).map((i) => keyOf(i[field]))
    const freq = new Map<string, number>()
    for (const v of values) freq.set(v, (freq.get(v) ?? 0) + 1)
    if (new Set(values.filter((v) => v !== "__none__")).size < 2 || freq.size > 50) continue
    const sorted = [...freq].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    const top = new Set<string>()
    let covered = 0
    for (const [v, c] of sorted) {
      top.add(v)
      covered += c
      if (covered >= Math.ceil(values.length * 0.8)) break
    }
    if (top.size > 5) continue
    items.forEach((item, i) => field in item && !top.has(keyOf(item[field])) && out.add(i))
  }
  return out
}

function queryAnchors(query: string) {
  const anchors = new Set<string>()
  for (const m of query.matchAll(/"([^"]{2,})"|'([^']{2,})'|`([^`]{2,})`/g)) anchors.add((m[1] ?? m[2] ?? m[3]).toLowerCase())
  for (const m of query.matchAll(/[\w.@/-]*\d[\w.@/-]*|[\w-]+[_.@/][\w.@/-]+/g)) if (m[0].length >= 3) anchors.add(m[0].toLowerCase())
  return [...anchors]
}

function querySignals(strings: string[], query: string, keep: Set<number>) {
  if (!query) return
  const anchors = queryAnchors(query)
  strings.forEach((s, i) => anchors.some((a) => s.toLowerCase().includes(a)) && keep.add(i))
  bm25Batch(strings, query).forEach((score, i) => score >= CONFIG.relevance && keep.add(i))
}

function kSplit(k: number) {
  const first = Math.min(Math.max(1, Math.round(k * CONFIG.firstFraction)), k)
  return { first, last: Math.min(Math.max(1, Math.round(k * CONFIG.lastFraction)), k - first) }
}

// headroom _prioritize_indices: dedupe by content, stride-fill to budget, and when over budget keep
// critical rows (errors, outliers, anomalies) first, then first-3/last-2, then the rest in order.
function prioritize(keep: Set<number>, strings: string[], max: number, critical: Set<number>) {
  const n = strings.length
  const seen = new Map<string, number>()
  for (const i of [...keep].sort((a, b) => a - b)) if (!seen.has(strings[i])) seen.set(strings[i], i)
  const current = new Set(seen.values())
  if (current.size < max) {
    const candidates = [...Array(n).keys()].filter((i) => !current.has(i))
    const step = Math.max(1, Math.floor(candidates.length / (max - current.size + 1)))
    const hashes = new Set([...current].map((i) => strings[i]))
    outer: for (let offset = 0; offset < step; offset++) {
      for (let c = offset; c < candidates.length; c += step) {
        if (current.size >= max) break outer
        const i = candidates[c]
        if (hashes.has(strings[i])) continue
        hashes.add(strings[i])
        current.add(i)
      }
    }
  }
  if (current.size <= max) return current
  const out = new Set([...critical].filter((i) => i < n))
  for (const i of [0, 1, 2, n - 2, n - 1]) if (i >= 0 && i < n && out.size < max) out.add(i)
  for (const i of [...current].sort((a, b) => a - b)) if (out.size < max) out.add(i)
  return out
}

// Lossless-first: flat rows render as a column table when that saves >=15%.
function table(items: Json[], strings: string[]) {
  if (!items.every((i) => isObj(i) && Object.values(i).every((v) => v === null || typeof v !== "object"))) return undefined
  const rows = items as Obj[]
  const columns = [...new Set(rows.flatMap((r) => Object.keys(r)))]
  // Consecutive identical rows collapse to one line with an `x N` suffix (still lossless).
  const lines = rows
    .map((r) => columns.map((c) => (c in r ? JSON.stringify(r[c]) : "")).join(","))
    .reduce<[string, number][]>((runs, line) => {
      const last = runs[runs.length - 1]
      if (last?.[0] === line) last[1]++
      else runs.push([line, 1])
      return runs
    }, [])
    .map(([line, count]) => (count > 1 ? `${line} x ${count}` : line))
  const rendered = `[table ${rows.length} rows; columns: ${columns.map((c) => JSON.stringify(c)).join(",")}; missing cells are empty; "x N" marks a row repeated N times]\n${lines.join("\n")}`
  const input = strings.reduce((s, x) => s + x.length + 1, 1)
  return 1 - rendered.length / input >= CONFIG.losslessMinSavings ? rendered : undefined
}

function crushDicts(items: Obj[], query: string, info: string[]): Json | undefined {
  const strings = items.map((i) => JSON.stringify(i))
  const k = computeOptimalK(strings, 1, 3, CONFIG.maxItems)
  if (items.length <= k) return undefined
  const rendered = table(items, strings)
  if (rendered) {
    info.push(`table(${items.length})`)
    return rendered
  }

  const fields = fieldStats(items)
  const outliers = structuralOutliers(items)
  const errors = errorItems(strings)
  const anomalous = anomalies(items, fields)
  const idField = fields.find(
    (f) => f.unique >= 0.95 && f.type !== "other" && /(^|_|-)id$|Id$|uuid|guid|^key$/i.test(f.name),
  )
  const scoreField = fields.find((f) => f.type === "numeric" && /score|rank|relevance|confidence|similarity/i.test(f.name))
  const avg = (xs: number[]) => (xs.length ? mean(xs) : 0)
  const stringUnique = avg(fields.filter((f) => f.type === "string" && f !== idField).map((f) => f.unique))
  const numberUnique = avg(fields.filter((f) => f.type === "numeric" && f !== idField).map((f) => f.unique))
  const maxUnique = Math.max(stringUnique, idField?.unique ?? 0)
  const signal = Boolean(scoreField) || outliers.size > 0 || errors.size > 0 || anomalous.size > 0

  // headroom analyze_crushability: repetitive or low-uniqueness rows are safe to sample; distinct
  // entities are only sampled when there is a signal (errors, outliers, anomalies, a score) to anchor on.
  const crushable = (Math.max(stringUnique, numberUnique) < 0.1 && idField) || maxUnique < 0.3 || signal
  if (!crushable) return undefined

  const critical = new Set([...errors, ...outliers, ...anomalous])
  let keep: Set<number>
  if (scoreField) {
    keep = new Set(
      items
        .map((item, i) => [i, (item[scoreField.name] as number) ?? 0] as const)
        .sort((a, b) => b[1] - a[1])
        .slice(0, Math.max(k - 3, 1))
        .map(([i]) => i),
    )
    for (const i of [...errors, ...outliers]) keep.add(i)
    querySignals(strings, query, keep)
  } else {
    const { first, last } = kSplit(k)
    keep = new Set([...critical])
    for (let i = 0; i < first; i++) keep.add(i)
    for (let i = items.length - last; i < items.length; i++) keep.add(i)
    querySignals(strings, query, keep)
    keep = prioritize(keep, strings, k, critical)
  }

  const indices = [...keep].sort((a, b) => a - b)
  info.push(`${scoreField ? "top_n" : "smart_sample"}(${items.length}->${indices.length})`)
  const out: Json[] = indices.map((i) => process(items[i], query, info, 1))
  if (indices.length < items.length) out.push({ _ccr_dropped: dropped(items.length - indices.length, "rows") })
  return out
}

// headroom crush_string_array / crush_number_array: keep errors, outliers, boundaries, stride-fill.
function crushScalars(items: (string | number)[], info: string[]): Json[] | undefined {
  const n = items.length
  if (n <= 8) return undefined
  const strings = items.map((v) => String(v))
  const k = computeOptimalK(strings, 1, 3, CONFIG.maxItems)
  if (n <= k) return undefined
  const { first, last } = kSplit(k)
  const keep = new Set<number>()
  const values = items.map((v) => (typeof v === "number" ? v : v.length))
  const m = mean(values)
  const std = Math.sqrt(sampleVariance(values))
  values.forEach((v, i) => std > 0 && Math.abs(v - m) > CONFIG.variance * std && keep.add(i))
  if (typeof items[0] === "string") errorItems(strings).forEach((i) => keep.add(i))
  else if (n > 10) {
    for (let i = 5; i < n - 5; i++) {
      const left = mean(values.slice(i - 5, i))
      const right = mean(values.slice(i, i + 5))
      if (std > 0 && Math.abs(right - left) > CONFIG.variance * std) keep.add(i)
    }
  }
  const cap = k + keep.size
  for (let i = 0; i < first; i++) keep.add(i)
  for (let i = n - last; i < n; i++) keep.add(i)
  const seen = new Set([...keep].map((i) => strings[i]))
  const remaining = k - keep.size
  const stride = Math.max(1, Math.floor((n - 1) / (remaining + 1)))
  for (let i = 0; remaining > 0 && i < n && keep.size < cap; i += stride) {
    if (keep.has(i) || seen.has(strings[i])) continue
    keep.add(i)
    seen.add(strings[i])
  }
  const indices = [...keep].sort((a, b) => a - b)
  if (indices.length >= n) return undefined
  info.push(`${typeof items[0]}s(${n}->${indices.length})`)
  // An object, not a bare string, so the sentinel can't be mistaken for one of the values.
  return [...indices.map((i) => items[i]), { _ccr_dropped: dropped(n - indices.length, "items") }]
}

function processString(s: string, query: string, info: string[], depth: number): Json {
  const trimmed = s.trim()
  if ((trimmed.startsWith("{") || trimmed.startsWith("[")) && trimmed.length > 2) {
    try {
      const parsed = JSON.parse(trimmed) as Json
      const before = info.length
      const result = process(parsed, query, info, depth + 1)
      if (info.length > before) return typeof result === "string" ? result : JSON.stringify(result)
    } catch {}
  }
  // Opaque blobs (base64 / data URIs) carry nothing an agent can read inline. Real base64 is padded to a
  // multiple of 4 and mixes cases and digits; long hex digests, ids and tokens don't fit that shape.
  const body = s.replace(/^data:[\w/+.-]+;base64,/, "")
  if (
    s.length >= 256 &&
    (body !== s || (body.length % 4 === 0 && /[A-Z]/.test(body) && /[a-z]/.test(body) && /\d/.test(body))) &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(body)
  ) {
    info.push("blob")
    return `<<base64 blob, ${s.length} chars, offloaded; viewraw returns the original>>`
  }
  return s
}

function process(value: Json, query: string, info: string[], depth: number): Json {
  if (depth >= CONFIG.maxDepth) return value
  if (typeof value === "string") return processString(value, query, info, depth)
  if (isObj(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, process(v, query, info, depth + 1)]))
  if (!Array.isArray(value)) return value
  if (value.length >= CONFIG.minItems) {
    if (value.every(isObj)) {
      const crushed = crushDicts(value as Obj[], query, info)
      if (crushed !== undefined) return crushed
    } else if (value.every((v) => typeof v === "string") || value.every((v) => typeof v === "number")) {
      const crushed = crushScalars(value as (string | number)[], info)
      if (crushed) return crushed
    }
  }
  return value.map((v) => process(v, query, info, depth + 1))
}

export function crushJson(content: string, query = "") {
  let parsed: Json
  try {
    parsed = JSON.parse(content)
  } catch {
    return undefined
  }
  const info: string[] = []
  const result = process(parsed, query, info, 0)
  const text = typeof result === "string" ? result : JSON.stringify(result)
  if (info.length === 0 && text.length >= content.trim().length) return undefined
  return { text, strategy: info.length ? info.join(",") : "minify" }
}
