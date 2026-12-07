# Phase summaries and transcript recall

The executing model calls `begin_phase`, does the work, then calls `end_phase`
with `summary: { outcome, findings, importantFiles, decisions, ruledOut, open }` and
`next_steps`. There is no phase summarizer model call, synthetic boundary
insertion, or fabricated assistant narration. Ordinary session compaction
remains a separate mechanism.

Straightforward requests expected to take one or two tool calls, such as running
a command and reporting its output, use no todo or phases. For multi-step work,
each todo point maps to one phase unless execution goes off plan.
`end_phase` and `todowrite` may run in the same turn, including concurrently;
other unfinished phase work still blocks closure. Await both results before
opening the next phase.

`findings` records concrete observations and evidence. Summary `importantFiles`
entries contain `{path, startLine, lineCount, reason}`. Paths follow the read
tool's `filePath` convention: absolute or relative to the session's current
directory. They are pointers the next agent can read; the provider projection
does not inline the referenced file content. Older stored summaries
without `findings` or `importantFiles` can still be restored.

The model writes command results needed by later work or the final answer into
its phase summary, including the exact output when the user requested it. The
next phase should rely on that handoff or recall the original transcript rather
than rerunning a completed command. Injected summaries include the phase ID
needed for `recall_phase`.

## Storage

Phase boundaries and summaries live in tool-result metadata in the existing
session database. `PhaseRegistry` rebuilds them from durable session history
after restart, so reopening a session preserves phase recall. No extra model
reads or summarizes the transcript.

## Transcript recall

`recall_phase(phase="phase_1")` retrieves the original work from a closed
phase. Optional `query` returns surrounding lines; `offset` and `limit` page
large results. Recall is limited to the current session.

## Context replacement

Only sufficiently large, completed assistant spans are replaced, and only when
the submitted summary is smaller. The provider projection removes both phase
tool calls/results and the enclosed assistant work, then inserts the exact
submitted summary as one assistant text summary. User messages, tools outside
the boundaries, and unresolved tool calls remain. The durable session history
is unchanged and remains available for transcript recall.

## Summaries as user messages (experimental)

`OPENCODE_PHASE_CARD_ROLE=user` sends each summary card as a user message instead
of assistant text. Both collapses run as usual, and counters, anchors and Jev still
read the assistant form; `cardsAsUserMessages` runs last, just before provider
conversion:

- The card moves to a user message right after the assistant step that held it. The
  step keeps its other parts (todo updates, a parallel `begin_phase`) and is never
  split, so signed reasoning stays with its tool calls. A step left with only
  reasoning is dropped.
- The card is labelled as harness-written and ends with a continue line ("do not call
  summarize_phase again" for dumb summaries; none for a complete card, which already
  says to answer now). Cards merge with neighbouring user messages, so the provider
  sees one user turn.
- A dumb summary that answered a nudge (deferred or cumulative) drops the nudge and
  folds the user messages of the turns it closed into the card, quoted exactly by the
  harness. With their replies collapsed they would otherwise read as unanswered
  requests. Messages with compaction, subtask or agent parts stay in place.

`bun script/compare-swebench.ts --profile user-cards` runs the single-arm experiment.

`OPENCODE_DISABLE_PHASES=1` disables phase tools. Existing TODO and delegation
scheduling remain unchanged.
