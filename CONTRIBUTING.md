# Contributing to DistilCode

Thanks for helping. Bug fixes, provider fixes, token-efficiency improvements and documentation are the easiest changes
to get merged. For a larger feature, open an issue first so we can agree on the approach.

## Development

```bash
bun install
bun dev                 # run the CLI from source
bun typecheck           # typecheck every package
```

- Follow the style guide in [AGENTS.md](AGENTS.md).
- Keep pull requests focused on one change and describe how you tested it.
- Do not commit secrets, API keys or personal data. DistilCode must keep working with no DistilCode account and must
  not send data anywhere the user has not opted into.

## Reporting bugs

Open an issue at https://github.com/DistilCode/DistilCode/issues with your OS, the DistilCode version
(`distilcode --version`), the provider and model, and steps to reproduce.
