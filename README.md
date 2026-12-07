<div align="center">

<table align="center">
  <tr>
    <td valign="middle"><img src=".github/assets/logo.png" alt="DistilCode logo" width="120"></td>
    <td valign="middle"><h3>Clean and concise context.<br>Cheap and focused work.</h3></td>
  </tr>
</table>

# DistilCode

**Keep the context clean and concise, get cheaper and more focused work.**

<table align="center">
  <tr>
    <td align="center" width="260"><h1>77%</h1><b>fewer tokens</b></td>
    <td align="center" width="260"><h1>66%</h1><b>lower cost</b></td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      vs. the stock opencode harness · same models, same AgencyBench V2 tasks<br>
      <a href="https://github.com/DistilCode/distilcode-study"><b>Read the study →</b></a>
    </td>
  </tr>
</table>

[Website](https://distilcode.dev) · [Study](https://github.com/DistilCode/distilcode-study) ·
[Install](https://github.com/DistilCode/DistilCode#install-from-source) · [Releases](https://github.com/DistilCode/DistilCode/releases) ·
[Privacy](https://github.com/DistilCode/DistilCode#network-access)

</div>

## Why DistilCode

A coding agent sends its whole context to the model on every turn. In a long session most of that context is noise:
file reads that are out of date, pages of shell output, transcripts of tasks that are already done. You pay for every
one of those tokens, and the model has to read past them to find what matters.

DistilCode is an open source AI coding agent for the terminal that keeps that noise out. It is a fork of
[OpenCode](https://github.com/anomalyco/opencode) (MIT) with its own context management, model routing and tooling on
top. The result is the same work for about a third of the cost, and long sessions that stay sharp instead of drifting.

- **Cheaper.** Fewer tokens per turn, cheap models for simple work, and a prompt cache that stays warm.
- **Focused.** The model sees the task at hand, not the debris of the last hour.
- **Yours.** Runs on your machine with your own provider keys (or your Claude Code login). No account needed, and
  your prompts and code go only to the model providers you configure.

## See it work

Click a preview to play the recording.

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="https://distilcode.dev/videos/compression.mp4">
        <picture>
          <source media="(prefers-color-scheme: dark)" srcset=".github/assets/compression-dark.webp">
          <img src=".github/assets/compression.webp" alt="SmartCompact: finished tasks shrink to a summary. demo video" width="100%">
        </picture>
      </a>
      <p><b>SmartCompact: finished tasks shrink to a summary.</b><br>When a todo is ticked off, its whole transcript is compressed into a few sentences, so the next task starts with a lean context.</p>
    </td>
    <td width="50%" valign="top">
      <a href="https://distilcode.dev/videos/autojev.mp4">
        <picture>
          <source media="(prefers-color-scheme: dark)" srcset=".github/assets/autojev-dark.webp">
          <img src=".github/assets/autojev.webp" alt="AutoJev: the right model for every new task. demo video" width="100%">
        </picture>
      </a>
      <p><b>AutoJev: the right model for every new task.</b><br>Jev reads your first prompt and picks a model class. Small tasks get a small model; hard ones get your most capable one.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="https://distilcode.dev/videos/cache-extender.mp4">
        <picture>
          <source media="(prefers-color-scheme: dark)" srcset=".github/assets/cache-extender-dark.webp">
          <img src=".github/assets/cache-extender.webp" alt="Extend cache: slow tools never let the cache go cold. demo video" width="100%">
        </picture>
      </a>
      <p><b>Extend cache: slow tools never let the cache go cold.</b><br>While the agent waits on a long tool, a tiny upkeep message keeps the prompt cache warm, so the next turn reads the context at 0.1× instead of rewriting it.</p>
    </td>
    <td width="50%" valign="top">
      <a href="https://distilcode.dev/videos/cold-cache.mp4">
        <picture>
          <source media="(prefers-color-scheme: dark)" srcset=".github/assets/cold-cache-dark.webp">
          <img src=".github/assets/cold-cache.webp" alt="Cold cache: a leaner prefix after expiry. demo video" width="100%">
        </picture>
      </a>
      <p><b>Cold cache: a leaner prefix after expiry.</b><br>Once the cache has expired, stale file reads, repeated commands, volatile output and old images collapse to one-line placeholders before the next request.</p>
    </td>
  </tr>
</table>

## Features

- **Model classes.** Pick a Class 1 (most capable), Class 2 (balanced) and Class 3 (cheapest) model. The main agent runs
  on Class 1; subagents and delegated work use the cheaper classes.
- **AutoJev** (`Alt+J`). Picks the model class for each new prompt so simple requests do not run on your most expensive
  model. See [Jev](https://github.com/DistilCode/DistilCode#jev-autojev-and-smartcompact).
- **Phases and smartCompact.** Long tasks are split into phases whose transcripts are replaced by the agent's own
  summaries, keeping context small. For non-frontier models, smartCompact lets Jev decide when the summary is written.
- **Token-saving tools.** `smart_bash`, a token killer for noisy shell output, compressed search/glob results and
  compression of third-party tool output.
- **Codebase memory.** Persistent repository, module and command notes for the main and explore agents.
- **Extend cache.** Keeps the provider's prompt cache warm while you think.
- **Ponytail and Caveman** behaviours for leaner code and terser answers.
- **Claude Code mode.** Run DistilCode on top of your Claude Code subscription.

## Install from source

Requirements: [Bun](https://bun.sh) 1.3.14 or newer.

```bash
git clone https://github.com/DistilCode/DistilCode.git
cd DistilCode
bun install
bun dev            # run the CLI from source
```

Build a standalone binary for your platform:

```bash
bun run --cwd packages/opencode build --single
```

The binary is written to `packages/opencode/dist/`. Commands are available as `distilcode` and `distil`.

## Jev: AutoJev and smartCompact

Jev answers two small multiple-choice questions for the agent:

- **AutoJev**: which model class (`class1`, `class2`, `class3`) should handle a new prompt.
- **smartCompact**: whether a non-frontier model should write its handoff summary now or after one or two more steps.

By default your **Class 3 model** answers them, so Jev costs a few cheap tokens per decision and needs no extra setup.
If you run your own decision service, point DistilCode at it instead:

- In the TUI: command palette → **Set Jev endpoint**, or
- Environment: `DISTILCODE_JEV_URL=https://…` and, optionally, `DISTILCODE_JEV_API_KEY=…` (sent as a Bearer token).

The setting is stored in `jev.json` in DistilCode's data directory with owner-only permissions. The environment
variables take precedence over the saved setting.

**Claude Code mode:** Claude Code models can only run through the Claude Agent SDK, so they cannot answer Jev
questions. In Claude Code mode, set a Jev endpoint or choose a Class 3 model from another provider to use AutoJev.

Each Jev decision is a single short request with its own minimal prompt, and decisions time out after 8 seconds
(smartCompact) or 15 seconds (AutoJev). A smartCompact timeout falls back to fixed summary thresholds.

### Endpoint contract

```http
POST <your url>
Content-Type: application/json
Authorization: Bearer <DISTILCODE_JEV_API_KEY>   (only when set)

{
  "task": "autojev" | "summarize_gate",
  "state": "<the prompt, or the agent's recent steps>",
  "instructions": "<what to decide>",
  "choices": { "<choice id>": "<when to pick it>", ... }
}
```

Respond with `200` and `{ "choice": "<one of the choice ids>" }`. Any other response, or a choice that was not offered,
is treated as "no decision": AutoJev asks you to pick a model, and smartCompact falls back to its fixed thresholds.

## Usage metrics (opt-in)

Metrics are **off by default**. If you want to help improve DistilCode's token savings, turn them on:

```bash
distilcode metrics on     # or: DISTILCODE_METRICS=1
distilcode metrics off
distilcode metrics        # show the current setting
```

When on, each session sends one report to `https://api.distilcode.dev/session-metrics` when it closes, containing only:
the provider and model id, input/output/cache token counts, the tokens DistilCode saved, and a random id generated for
that report (used to drop duplicates; it is not your local session id). Prompts, code, file paths and account details
are never sent. As with any web request, the server sees your IP address. `DISTILCODE_METRICS_URL` changes where
reports go.

## Network access

Besides the model providers you configure, DistilCode contacts:

| Host | When |
| --- | --- |
| `models.dev` | Model catalog and pricing (inherited from OpenCode) |
| `api.github.com` | Only when a client asks for the latest DistilCode release (not done automatically) |
| Your Jev endpoint | Only if you set one |
| `api.distilcode.dev` | Only if you turn on usage metrics |
| `app.distilcode.dev` | Only when you run `distilcode web` / `serve` and open the web UI in a browser: the UI is not bundled, so its pages are proxied from there |
| `opncd.ai` | Only if you share a session (inherited from OpenCode) |

Some commands inherited from OpenCode depend on hosted services that DistilCode does not run yet:
`distilcode github` (GitHub agent installation and token exchange) and the hidden `console` login. Treat them as
unsupported for now. Providers such as OpenRouter receive `https://distilcode.dev/` as an attribution `HTTP-Referer`.

## Configuration

DistilCode reads the same configuration files as OpenCode (`opencode.json` / `opencode.jsonc` in your project or global
config directory). Useful environment variables:

| Variable | Purpose |
| --- | --- |
| `DISTILCODE_JEV_URL`, `DISTILCODE_JEV_API_KEY` | Use your own Jev endpoint instead of the Class 3 model |
| `DISTILCODE_METRICS`, `DISTILCODE_METRICS_URL` | Opt in to usage metrics, and where they go |
| `DISTILCODE_NO_TOKEN_KILLER=1` | Turn off shell output compression |
| `DISTILCODE_CLAUDE_PATH` | Path to the `claude` executable for Claude Code mode |
| `OPENCODE_DISABLE_PHASES=1` | Turn off phases |

Models whose id contains a "smart" keyword (`opus`, `sonnet`, …) use phases; others use the summarize flow. To change
the list, write `{"keywords": ["opus", "sonnet"]}` to `smart-models.json` in DistilCode's state directory.

To update DistilCode, download the latest build from
[GitHub releases](https://github.com/DistilCode/DistilCode/releases) or pull and rebuild from source.

## Repository layout

| Package | Contents |
| --- | --- |
| `packages/opencode` | The `distilcode` CLI, agent loop, tools and local server |
| `packages/tui` | Terminal UI |
| `packages/core` | Shared runtime: config, providers, storage, model classes, Jev |
| `packages/llm` | Provider protocol adapters |
| `packages/server`, `packages/protocol`, `packages/schema` | Local HTTP API and its schemas |
| `packages/sdk/js`, `packages/plugin` | JavaScript SDK and plugin API |
| `packages/codemode`, `packages/effect-*`, `packages/script` | Supporting libraries and build helpers |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Bug reports and feature requests go to
[GitHub issues](https://github.com/DistilCode/DistilCode/issues).

## License

MIT. See [LICENSE](LICENSE). DistilCode includes code from OpenCode, also MIT licensed.
