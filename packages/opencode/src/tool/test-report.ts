export function isCommand(command: string): boolean {
  return /\b(pytest|vitest|jest)\b|\b(bun|npm|pnpm|yarn|cargo|go|dotnet)(?:\.exe)?["']?\s+(?:run\s+)?test\b|\bnode(?:\.exe)?["']?\s+--test\b/.test(
    command,
  )
}

/** Conservative terminal-report extraction. Unknown stays unknown; exit 0 never implies tests passed. */
export function parse(command: string, output: string) {
  if (!isCommand(command)) return undefined
  const text = output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
  const lines = text.split(/\r?\n/)
  const summaries = lines.filter(
    (line) =>
      /^\s*(?:=+\s*)?\d+ (?:passed|failed|skipped|error|errors|deselected|xfailed|xpassed)\b.*\bin\s+[\d.]+s/.test(
        line,
      ) ||
      /^\s*Tests:\s/.test(line) ||
      /^\s*Tests\s+\d+/.test(line) ||
      /^\s*\d+ (?:pass|fail|skip)\s*$/.test(line) ||
      /^# (?:tests|pass|fail|skipped) \d+\s*$/.test(line) ||
      // rtk-filtered runners: "Pytest: 1 passed, 1 failed", "Go test: …", "cargo test: …", vitest/jest "PASS (3) FAIL (1)".
      /^\s*[\w ]+:\s+\d+ (?:passed|failed)\b/.test(line) ||
      /^\s*PASS \(\d+\) FAIL \(\d+\)/.test(line),
  )
  if (!summaries.length) return { source: "unrecognized", outcome: "unknown", containsFailure: undefined }
  const counts: Record<string, number> = {}
  for (const line of summaries) {
    for (const match of line.matchAll(/\b(\d+)\s+(passed|failed|skipped|errors?|pass|fail|skip)\b/g)) {
      const key =
        ({ pass: "passed", fail: "failed", skip: "skipped", error: "errors" } as Record<string, string>)[match[2]!] ??
        match[2]!
      counts[key] = Number(match[1])
    }
    for (const match of line.matchAll(/\b(PASS|FAIL|skipped) \((\d+)\)/g))
      counts[({ PASS: "passed", FAIL: "failed", skipped: "skipped" } as Record<string, string>)[match[1]!]!] = Number(
        match[2],
      )
    const node = /^# (tests|pass|fail|skipped) (\d+)\s*$/.exec(line)
    if (node)
      counts[
        ({ tests: "collected", pass: "passed", fail: "failed", skipped: "skipped" } as Record<string, string>)[
          node[1]!
        ]!
      ] = Number(node[2])
  }
  const failed = (counts.failed ?? 0) + (counts.errors ?? 0)
  const containsFailure = summaries.some((line) => /\b[1-9]\d*\s+(?:failed|fail|errors?)\b|^# fail [1-9]|\bFAIL \([1-9]/.test(line))
  return {
    source: "terminal_report",
    ...counts,
    outcome: containsFailure || failed > 0 ? "failed" : (counts.passed ?? 0) > 0 ? "reported_pass" : "unknown",
    report: summaries.join("\n"),
    // Multiple suites / shell chaining can hide a failure. Preserve every reported failure count.
    containsFailure,
  }
}

export * as TestReport from "./test-report"
