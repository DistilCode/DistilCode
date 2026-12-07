# Security

## Threat model

DistilCode is an AI coding agent that runs locally. Its agents can run shell commands, edit files and access the web.

DistilCode does **not** sandbox the agent. The permission system keeps you aware of what the agent is doing and asks
before risky actions, but it is not a security boundary. If you need isolation, run DistilCode in a container or VM.

The local server binds to localhost by default and only serves the TUI and SDK clients on your machine.

## Reporting a vulnerability

Please report vulnerabilities privately through
[GitHub security advisories](https://github.com/DistilCode/DistilCode/security/advisories/new) rather than a public
issue. Include steps to reproduce and the affected version.
