---
type: object
cluster: providers
universe: live
status: verified (2026-12-24)
entity: src/providers.ts
---

# Provider

How crew runs one member: a registry entry that knows the binary and how to turn a prompt + member settings into an `Invocation` (cmd, args, stdin, shell). crew calls no model API — it drives CLIs already installed and signed in, so it spends your subscriptions, not resold tokens.

## Why this shape

Each agent CLI has its own print-mode, permission, model and effort flags, so the mapping is data in one list: one entry per CLI, with its label, install hint, login and logout commands. `custom` runs any shell line with `{prompt}` substituted, which is also how tests exercise the whole loop without a real agent (`test/run.test.ts:10`). Agents crew does not ship are the user's own providers, kept in `~/.crew/providers.json` so they work in every repository.

## Shape

- Claude Code calls load the user's own MCP servers and settings like every other CLI; `"mcp": false` adds `--strict-mcp-config` and `"userSettings": false` `--setting-sources project,local` — `src/providers.ts:108`.

- `PROVIDERS` (`src/providers.ts:83`): `claude`, `agy`, `codex`, `ollama`, `mistral` (Vibe, run in a real crew), then the ones taken from each CLI's docs and not yet run in a real crew: `openrouter` (Claude Code pointed at OpenRouter with `OPENROUTER_API_KEY` from the environment — `src/providers.ts:192`), `opencode`, `hermes`, `openclaw`, `gemini`, `qwen`, `kimi`, `copilot`, `grok`, `crush`, `goose`, `amp`, `droid`; `custom` last.
- An `Invocation` may carry `env` the CLI needs (Goose's approval mode, OpenRouter's base URL); the member's own `env` wins over it (`src/invoke.ts:67`).
- `parseOutput` turns each CLI's JSON into reply text, session id and usage; a CLI without JSON is read as plain text (`src/providers.ts:511`).
- User providers: `userProvidersPath` (`CREW_HOME` overrides it, for tests — `src/providers.ts:627`), `allProviders` = built-ins then the user's (`src/providers.ts:663`), `saveUserProvider` validates the id and the run line (`src/providers.ts:668`).
- Sign-in status is each CLI's own status command, one probe per id (`PROBES`, `src/auth.ts:88`); a CLI with no documented probe shows as installed, status unknown. Sign-ins that ask with menus or hidden input open a terminal window (`openInTerminal`, `src/auth.ts:175`).
- `permission`: `edits` (default) writes files but runs no commands; `full` may also run them. CLIs that document no edits-only switch say so in a `shortcut:` comment.
- `read` is the third one, never in crew.json: `src/invoke.ts:50` gives it to every member while the run plans, a `full` one too. A CLI marked `readOnly` (`src/providers.ts:77`) then refuses to change files itself, except through what the user's own settings always allow; about the others the loop tells the human once per chat (`src/run.ts:289`). Headless, the plan modes of Gemini and Antigravity approve their own plan, so `read` uses a policy file (`src/gemini-plan.toml`) and deny rules instead, which also stop the tools of MCP servers the user trusts.
- `which` walks `PATH` (`src/providers.ts:582`); `installed` powers `crew doctor` (`src/providers.ts:606`).

Citations: `src/providers.ts:83`, `src/providers.ts:663`, `src/auth.ts:88`

## Connected to

- **owned-by:** a [member](../board/member.md) config names one by `id`.
- **joins:** `src/invoke.ts` builds the child from it; `crew init` drafts a team from the installed ones (`src/cli.ts:95`); the window's crew picker adds a seat for any installed one (`addMember`, `src/config.ts:149`).
- **looks-like-but-is-not:** OpenRouter is not a CLI: its entry is Claude Code with a different endpoint.

## If you change this

- **Hits:** `crew doctor`, `crew init` and `crew login` (they walk the registry), the window's Providers page and crew picker, `src/invoke.ts`, README's provider table.
- **Does not hit:** the db schema, the protocol grammar, the round loop's stopping rules.

## Surfaces

| Surface | Role |
|---|---|
| person | installs the CLIs, sets `provider`/`model` in crew.json |
| `src/invoke.ts` | consumes the built Invocation |
| `crew doctor` / `init` | probes the registry |

## See

- Source: `src/providers.ts`, `src/auth.ts`, `src/invoke.ts`
