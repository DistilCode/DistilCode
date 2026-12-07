// Models that summarize two closed phases per batch instead of one.
const sol = ["gpt-sol-6.1", "gpt-6.1-sol"]

export function selected(model: { id: string }) {
  // Both spellings identify Sol 6.1 regardless of which provider exposes it.
  return sol.includes(model.id)
}

export * as BatchTaskSummaries from "./batch-task-summaries"
