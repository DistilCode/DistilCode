import type { SnapshotFileDiff } from "@opencode-ai/sdk/v2"

export function isDefaultTitle(title: string) {
  return /^(New session - |Child session - )\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(title)
}

export function diffTotals(diffs: readonly SnapshotFileDiff[] | undefined) {
  return {
    additions: (diffs ?? []).reduce((sum, item) => sum + item.additions, 0),
    deletions: (diffs ?? []).reduce((sum, item) => sum + item.deletions, 0),
  }
}
