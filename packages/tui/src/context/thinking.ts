// OpenAI's Responses API surfaces reasoning summaries that start with a bolded
// title block: "**Inspecting PR workflow**\n\n<body>". Treat that first block,
// or a complete title still awaiting its body while streaming, as disclosure
// metadata so the TUI can style its header independently from the markdown body.
export function reasoningSummary(text: string) {
  const content = text.trim()
  const match = content.match(/^\*\*([^*\n]+)\*\*(?:\r?\n\r?\n|$)/)
  if (!match) return { title: null, body: content }
  return { title: match[1].trim(), body: content.slice(match[0].length).trimEnd() }
}

// While reasoning streams we surface only its trailing words so the transcript
// stays calm instead of reflowing the whole chain of thought.
export function reasoningTail(text: string, limit = 6) {
  const words = text.replace(/\s+/g, " ").trim().split(" ").filter(Boolean)
  return words.slice(-limit).join(" ")
}
