# Orion Code

Local-first, goal-driven coding agent for the terminal (CLI/TUI).

> v0.4.6 is a candidate for faster TUI command navigation and clearer session commands.
> Web Workbench and desktop product surfaces are retired. Configuration is `orion.yaml`;
> old-version data compatibility and migration are not part of this release.
> A version number or local installation is not proof of release qualification or npm publication.

[中文说明](README.zh-CN.md) · [CLI guide](docs/cli-guide.md) ·
[YAML example](docs/orion.example.yaml) · [Changelog](CHANGELOG.md)

## Capabilities

- Explore and change local repositories through a shared Agent Runtime and ToolGateway.
- Use the default TUI for input, streaming activity, approvals and review.
- Drive Orion from an [ACP v1 client](docs/cli-guide.md#acp-接入) with `orion acp`.
- Save sessions, plans and Goals; recover data created by this version after restart.
- Load Model, Skills and MCP capabilities on demand; inspect configuration with `orion doctor`.
- Distinguish execution stopping from evidence-backed completion.

This is a coding agent, not a general-purpose IDE or plugin marketplace. Supporting a provider
does not prove that a particular model or coding task passed quality evaluation.

## Install

Supported Node.js: **22.x (22.12+), 24.x or 26.x**.
The exact package qualification floors are 22.12.0 / 24.0.0 / 26.0.0.

Install a local candidate from the exact tested tarball, substituting its actual path:

```bash
npm install -g /absolute/path/orion-agents-orion-code-0.4.6.tgz
orion --version
orion doctor
```

Only after npm publication has been separately verified, use the pinned registry install:

```bash
npm install -g @orion-agents/orion-code@0.4.6
```

From a checkout of the candidate branch:

```bash
npm ci
npm run build
npm run start
```

## Configuration

Create `~/.orion-code/orion.yaml` using [the YAML example](docs/orion.example.yaml).
`ORION_CODE_CONFIG_DIR` selects an independent configuration/data root. New profiles do not import
older installations. Do not delete a working repository to reset an Orion profile.

```yaml
schemaVersion: 1
providers:
  - id: example
    baseUrl: https://api.example.com/v1
    apiKey: $ORION_CODE_API_KEY
    protocol: openai-completions
models:
  - id: example-model
    provider: example
    model: example-model
defaultModel: example-model
```

Replace the endpoint and model with your provider's actual values. Credentials support `$ENV_VAR`
references; never commit real keys. Invalid YAML, duplicate keys, unknown or retired fields are
errors, not silent defaults. Writes are atomic and revision-checked; YAML comments are not retained.
Writable state files cannot themselves be symlinks; a symlink to the profile directory is supported.

## Use Orion

Start in the repository you want Orion to work on:

```bash
orion                              # default interactive TUI
orion --ui terminal                # technical terminal diagnostics
orion diff                         # read-only workspace diff summary
orion commit                       # read-only commit plan, not git commit
orion -p "explain this repo"        # non-interactive task
orion -p --output-format json "inspect the failing test"
```

Experimental non-interactive print mode is available through `orion -p`. Tasks needing interactive
approval or live steering should use TUI. This version has no Web server or browser workbench.

Inside TUI, `/help` is the authoritative inventory. Common commands: `/model`,
`/context`, `/compact`, `/resume`, `/diff`, `/review`, `/skills` and `/mcp`.
Use `/plan <task>` for a durable plan and `/goal <objective>` for explicitly requested persistent work.
Built-in tools are enabled by default. Commands still run within tool checks, workspace boundaries,
and any configured sandbox.

Esc interrupts active work; Ctrl+C follows the exit-confirmation path. Test terminal-specific IME
and shortcuts in your actual terminal. `/resume` opens sessions created by this version after
restart; it must not silently replay completed side effects.

## Develop and qualify

```bash
npm run lint
npm run format:check
npm run build
npm run test:coverage -- --runInBand
npm run test:harness-confluence
npm run release:check -- --expected-version 0.4.6
```

Qualification binds one exact tarball's SHA-256 and source identity to installed CLI, TUI, terminal,
print, Goal, subagent, SQLite, Skill, MCP and compact/resume probes on all three Node floors.
Source tests are not installed-package evidence. Missing probes, wrong hashes, failed gates or
dirty release source remain NO-GO; actual terminal/IME checks are recorded separately.
See [the CLI guide](docs/cli-guide.md) for verification boundaries.

## Security

Keep `.env`, Orion profiles, databases and credentials out of Git. Review high-impact operations
and their targets. Shell sandbox support depends on the selected backend and platform. Report
sensitive vulnerabilities privately.

## License

MIT — see [LICENSE](LICENSE).
