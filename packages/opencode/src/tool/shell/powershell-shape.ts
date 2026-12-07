/**
 * Token Killer for PowerShell listing, search and process commands.
 *
 * rtk cannot help here: `rtk ls` / `rtk ps` exec Unix binaries that stock
 * Windows lacks, and cmdlets like Select-String have no rtk equivalent.
 * PowerShell's default formatting is also expensive on its own: piped output
 * is padded to the console width (120 columns) and long values are wrapped
 * mid-line or cut with "...".
 *
 * `wrap` runs the command unchanged but captures its objects. When every
 * object is a file, a Select-String match, a process or a plain string, the
 * script prints the raw fields between markers, plus the length the default
 * formatting would have produced. `compact` turns those fields into the same
 * compact shapes the grep and glob tools use and reports the exact savings.
 * Any other output falls back to PowerShell's normal formatting.
 */

import { estimateTokensFromChars, formatGlobOutput, truncateLine } from "../output"

const MARK = "\u001edistilcode-ps"

const HEADS = new Set([
  "ls", "dir", "gci", "get-childitem", "sls", "select-string", "ps", "gps", "get-process",
])

/** Paths-only output (`gci -Name`, `-ExpandProperty FullName`) is only compacted for listing commands. */
const LISTING_HEADS = new Set(["ls", "dir", "gci", "get-childitem"])

/** Cmdlets that format or persist output themselves. */
const FORMATTERS = /\b(?:Format-\w+|Out-\w+|ConvertTo-\w+|Export-\w+|Tee-Object|Set-Content|Add-Content|Write-Host)\b/i

/**
 * Fields the compact shapes drop (timestamps, attributes, memory breakdowns).
 * Only checked outside Select-String stages, whose arguments are search text.
 */
const DROPPED_FIELDS =
  /\b(?:LastWriteTime\w*|CreationTime\w*|LastAccessTime\w*|Attributes|Mode|Handles?|NPM|PM|VM|SI|StartTime|Threads|Modules|PrivateMemorySize\w*|PagedMemorySize\w*|NonpagedSystemMemorySize\w*)\b/i

const SEARCH_HEADS = new Set(["sls", "select-string"])

function stageHead(stage: string) {
  return stage.trim().split(/\s+/)[0]?.toLowerCase() ?? ""
}

/**
 * Wrap a single PowerShell pipeline so its output can be compacted, or
 * return undefined to run the command untouched.
 */
export function wrap(command: string): string | undefined {
  const trimmed = command.trim()
  // One pipeline only: statement separators, chaining, continuations and stop-parsing change semantics.
  if (!trimmed || /[;\n\r`]|&&|\|\||--%|\$__dc/.test(trimmed)) return undefined
  if (FORMATTERS.test(trimmed)) return undefined
  const stages = trimmed.split("|")
  const stageHeads = stages.map(stageHead)
  if (!stageHeads.some((head) => HEADS.has(head))) return undefined
  if (stages.some((stage) => !SEARCH_HEADS.has(stageHead(stage)) && DROPPED_FIELDS.test(stage))) return undefined
  const paths = LISTING_HEADS.has(stageHeads[0] ?? "") ? "$true" : "$false"
  return [
    "$__dcErr = $Error.Count",
    "$global:LASTEXITCODE = 0",
    `$__dcOut = @(${trimmed})`,
    "$__dcFailed = $Error.Count -gt $__dcErr -or $LASTEXITCODE -ne 0",
    "$__dcKind = ''",
    "if ($__dcOut.Count -gt 0) {",
    "  if (-not ($__dcOut | Where-Object { $_ -isnot [System.IO.FileSystemInfo] })) { $__dcKind = 'ls' }",
    // MatchInfo's type is not loaded until Select-String runs, so compare by name.
    "  elseif (-not ($__dcOut | Where-Object { $_.GetType().FullName -ne 'Microsoft.PowerShell.Commands.MatchInfo' -or $_.Path -eq 'InputStream' })) { $__dcKind = 'sls' }",
    "  elseif (-not ($__dcOut | Where-Object { $_ -isnot [System.Diagnostics.Process] })) { $__dcKind = 'ps' }",
    `  elseif (${paths} -and -not ($__dcOut | Where-Object { $_ -isnot [string] })) { $__dcKind = 'paths' }`,
    "}",
    "if (-not $__dcKind) { $__dcOut } else {",
    `  "${MARK} $__dcKind $(($__dcOut | Out-String).Length)"`,
    "  switch ($__dcKind) {",
    "    'ls' { foreach ($i in $__dcOut) { if ($i.PSIsContainer) { \"d`t`t$($i.FullName)\" } else { \"f`t$($i.Length)`t$($i.FullName)\" } } }",
    "    'sls' { foreach ($m in $__dcOut) {",
    "      $n = $m.LineNumber",
    "      if ($m.Context) { $k = $n - $m.Context.PreContext.Count; foreach ($l in $m.Context.PreContext) { \"c`t$k`t$($m.Path)`t$l\"; $k++ } }",
    "      \"m`t$n`t$($m.Path)`t$($m.Line)\"",
    "      if ($m.Context) { $k = $n + 1; foreach ($l in $m.Context.PostContext) { \"c`t$k`t$($m.Path)`t$l\"; $k++ } }",
    "    } }",
    "    'ps' { foreach ($p in $__dcOut) { \"$($p.Id)`t$([math]::Round([double]$p.CPU, 2))`t$($p.WorkingSet64)`t$($p.ProcessName)\" } }",
    "    'paths' { $__dcOut }",
    "  }",
    `  "${MARK} end"`,
    "}",
    "if ($__dcFailed) { exit 1 }",
  ].join("\n")
}

/**
 * Replace the marked block in a wrapped command's output with its compact
 * form. Text outside the block (errors, warnings) is kept as-is. Undefined
 * when the output carries no complete block.
 */
export function compact(output: string, cwd: string): { text: string; tokensSaved: number } | undefined {
  const lines = output.split(/\r?\n/)
  const start = lines.findIndex((line) => line.startsWith(`${MARK} `) && line !== `${MARK} end`)
  const end = lines.findIndex((line, index) => index > start && line === `${MARK} end`)
  if (start === -1 || end === -1) return undefined
  const [, kind, chars] = lines[start]!.split(" ")
  const body = lines.slice(start + 1, end)
  const formatted =
    kind === "ls" ? formatListing(body, cwd)
    : kind === "sls" ? formatMatches(body, cwd)
    : kind === "ps" ? formatProcesses(body)
    : kind === "paths" ? formatGlobOutput(body.filter(Boolean), false)
    : undefined
  if (formatted === undefined) return undefined
  const before = lines.slice(0, start).join("\n").trim()
  const after = lines.slice(end + 1).join("\n").trim()
  const text = [before, formatted, after].filter(Boolean).join("\n\n")
  return { text, tokensSaved: estimateTokensFromChars(Number(chars) - formatted.length) }
}

function splitFields(line: string, count: number) {
  const fields = line.split("\t")
  // The last field (file name, matched line) may itself contain tabs.
  return [...fields.slice(0, count - 1), fields.slice(count - 1).join("\t")]
}

function normalize(value: string) {
  return value.replaceAll("\\", "/")
}

/** Paths under the working directory become relative, as PowerShell's own output shows them. */
function fromCwd(cwd: string, file: string) {
  const root = normalize(cwd).replace(/\/+$/, "")
  const path = normalize(file)
  // Windows paths are case-insensitive and drive letters vary in case.
  const fold = (value: string) => (process.platform === "win32" ? value.toLowerCase() : value)
  if (fold(path) === fold(root)) return "."
  return fold(path).startsWith(fold(root) + "/") ? path.slice(root.length + 1) : path
}

function parent(file: string) {
  const index = file.lastIndexOf("/")
  return index === -1 ? "" : file.slice(0, index)
}

/** Longest shared directory of the given directories ("/"-separated). */
function commonDir(dirs: string[]) {
  return dirs.reduce((base, dir) => {
    while (base && dir !== base && !dir.startsWith(base + "/")) base = parent(base)
    return base
  })
}

function relative(base: string, file: string) {
  if (!base) return file
  if (file === base) return "."
  return file.startsWith(base + "/") ? file.slice(base.length + 1) : file
}

function size(bytes: number) {
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)}M`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)}K`
  return `${bytes}B`
}

/** rtk-ls style: `dir/` and `name  1.2K`, grouped under each directory relative to a base. */
function formatListing(body: string[], cwd: string) {
  const entries = body
    .filter(Boolean)
    .map((line) => splitFields(line, 3))
    .map(([type, bytes, full]) => ({ dir: type === "d", bytes: Number(bytes), path: fromCwd(cwd, full ?? "") }))
  if (entries.length === 0) return ""
  const groups = Map.groupBy(entries, (entry) => parent(entry.path))
  const base = commonDir([...groups.keys()])
  const output = base ? [`base=${base}`] : []
  for (const [dir, items] of groups) {
    const root = dir === base
    if (!root) output.push(`${relative(base, dir)}/`)
    const indent = root ? "" : "  "
    for (const item of items) {
      const name = item.path.slice(dir.length + (dir ? 1 : 0))
      output.push(item.dir ? `${indent}${name}/` : `${indent}${name}  ${size(item.bytes)}`)
    }
  }
  return output.join("\n")
}

/** Grep-tool style: matches grouped per file, `line  text`; context lines as `line- text`. */
function formatMatches(body: string[], cwd: string) {
  const rows = body
    .filter(Boolean)
    .map((line) => splitFields(line, 4))
    .map(([type, line, file, text]) => ({ match: type === "m", line, path: fromCwd(cwd, file ?? ""), text: text ?? "" }))
  const total = rows.filter((row) => row.match).length
  const groups = Map.groupBy(rows, (row) => row.path)
  const base = commonDir([...groups.keys()].map(parent))
  const output = [`Found ${total} matches`]
  if (base) output.push(`base=${base}`)
  for (const [file, items] of groups) {
    output.push("", relative(base, file))
    for (const item of items) output.push(`${item.line}${item.match ? " " : "-"} ${truncateLine(item.text)}`)
  }
  return output.join("\n")
}

/** One line per process name: count, ids, total CPU seconds and working set. */
function formatProcesses(body: string[]) {
  const rows = body
    .filter(Boolean)
    .map((line) => splitFields(line, 4))
    .map(([id, cpu, memory, name]) => ({ id, cpu: Number(cpu) || 0, memory: Number(memory) || 0, name: name ?? "" }))
  const groups = Map.groupBy(rows, (row) => row.name)
  return [...groups]
    .map(([name, items]) => {
      const cpu = items.reduce((sum, item) => sum + item.cpu, 0)
      const memory = items.reduce((sum, item) => sum + item.memory, 0)
      const ids = items.map((item) => item.id).join(",")
      const label = items.length > 1 ? `${name} x${items.length}  ids=${ids}` : `${name}  id=${ids}`
      return `${label}  cpu=${Number(cpu.toFixed(2))}s  mem=${size(memory)}`
    })
    .join("\n")
}

export * as PowerShellShape from "./powershell-shape"
