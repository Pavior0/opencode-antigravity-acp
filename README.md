# opencode-antigravity-acp

[![npm](https://img.shields.io/npm/v/opencode-antigravity-acp.svg)](https://www.npmjs.com/package/opencode-antigravity-acp)
[![CI](https://github.com/system1970/opencode-antigravity-acp/actions/workflows/ci.yml/badge.svg)](https://github.com/system1970/opencode-antigravity-acp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

Use your **Antigravity subscription models** inside **OpenCode Desktop & CLI** through Google's official local `agy acp` stdio protocol — seamless cross-model & same-process model switching via plain-text-only handoff, Code Mode by default, with Pure ACP opt-out.

![Antigravity ACP running Gemini 4 Hydrogen in OpenCode Desktop](./assets/screenshot.jpg)

---

## Terms of Service & Compliance — Read First

This plugin drives **only** the official local `agy acp --stdio --process-per-session` Agent Client Protocol server installed by Google. It never extracts OAuth tokens, never spoofs IDE/API headers, and never replays private HTTP endpoints.

- Antigravity Terms: https://antigravity.google/terms
- Why third-party clients are restricted: https://antigravity.google/docs/faq#why-cant-i-use-third-party-software-such-as-claude-code-openclaw-or-opencode-with-my-antigravity-login
- ACP authentication docs: https://antigravity.google/docs/ide/extensions/acp#authentication
- Community ToS clarification: https://discuss.ai.google.dev/t/tos-clarification-is-opencode-antigravity-acp-official-agy-acp-in-opencode-permitted-under-the-antigravity-terms-of-service/202970/2

### Auth boundary: `oauth-personal` vs `GEMINI_API_KEY` vs `agent-platform`

- **Consumer default (`oauth-personal`):** thin personal Google sign-in via your local `agy` CLI. After `initialize`, the plugin calls official `authenticate` with `{ methodId: "oauth-personal" }`. Use this for normal personal Antigravity usage.
- **`GEMINI_API_KEY` (`gemini-api-key`):** if `GEMINI_API_KEY` is set (or `ANTIGRAVITY_ACP_AUTH_METHOD=gemini-api-key`), the plugin authenticates with `{ methodId: "gemini-api-key" }` using the Developer API key path documented for ACP. Benign already-authenticated responses are ignored so cached/env auth keeps working.
- **`agent-platform`:** set `ANTIGRAVITY_ACP_AUTH_METHOD=agent-platform` (with `GOOGLE_CLOUD_PROJECT` / `GOOGLE_CLOUD_LOCATION` + Application Default Credentials) for Gemini Enterprise Agent Platform usage.
- You can force a method explicitly with `ANTIGRAVITY_ACP_AUTH_METHOD=oauth-personal|oauth-business|gemini-api-key|agent-platform`.

You are responsible for complying with the Antigravity Terms of Service, quota limits, and any Google policy changes. Every request runs against your real Antigravity account and shares your quota.

---

## Why ACP instead of OAuth / API-proxy plugins?

Plugins like OAuth token extractors or local reverse proxies pull credentials out of local storage and replay private Cloud Code / Antigravity HTTP endpoints with spoofed headers. Combined with automated retry loops on `429` responses, that pattern routinely triggers abuse bans.

This plugin follows the same official-harness architecture used by tools like **T3 Code** and **Zed ACP**:

| Aspect | OAuth / Proxy Plugins | `opencode-antigravity-acp` (Code Mode default, Pure ACP opt-out) |
| :--- | :--- | :--- |
| **Auth & headers** | Extracts OAuth tokens; spoofs IDE/API headers | None — spawns your local signed-in `agy acp` binary directly + official `authenticate` |
| **Protocol** | Unofficial private HTTP API emulation | Official stdio JSON-RPC Agent Client Protocol (`agy acp --stdio --process-per-session`) |
| **Prompt injection** | Raw outer-harness system prompts / tool schemas leak upstream | Clears `input.system` and omits tool schemas. Code Mode can add session-scoped guidance. Both modes support an optional [first-prompt preamble](#optional-preamble). |
| **History replay** | Replays foreign model turns verbatim (incl. tool calls) | Cross-provider switches send a plain-text-only handoff (`[Historical user/assistant]`, 16k cap) + latest prompt |
| **429 / Quota error handling** | Often retries repeatedly in tight loops | Fail-fast circuit breaker halts on attempt #1 and persists a cooldown of at least 60s |

---

## Features

- **Session titles:** OpenCode selects the title model and owns renames. Set `agents.title.model` or `small_model` in OpenCode to choose the model. If OpenCode routes a title request to Antigravity, it uses a fresh, tool-free auxiliary session and can consume agy quota.
- **Session history:** The bridge resumes matching conversations and can fork the current tip with a separate MCP connection. Older Pure ACP sessions without fork support must match the directory and profile.
- **Code Mode recovery:** Before dispatching relay tools, the bridge saves a digest of the visible history and pending calls. After reload, it resumes the native session only when the history, execution environment and full result batch match. It sends the latest batch and any new user messages. If the session is missing or incompatible, it rebuilds from visible messages and matching relay results within a 160,000-byte text budget, shortening older outputs first. Previous tool calls are context only. Cross-provider handoffs remain text-only.
- **Steering:** When OpenCode delivers new instructions with tool results, the bridge sends them to the same running agy session and waits for the additional response. OpenCode controls delivery at step boundaries. agy may output its initial answer before the steered answer.
- **Code Mode (default):** Uses the bundled `opencode-acp` agent with native tools disabled and routes OpenCode tools through a session-scoped HTTP MCP server. OpenCode handles tool execution and permissions. Pure ACP uses the default agy agent with no bridged MCP servers and displays [native tool cards](#native-tool-names).
- **Tool images:** In Code Mode, agy can save MCP images to files that the restricted agent cannot open. The bridge returns text over MCP and sends inline images as ACP attachments. One batch of tool results can add one `session/prompt` and consume additional quota. Images share that prompt with any new user input. agy may respond before the images arrive. The bridge never opens attachment URLs or paths.
- **Context usage:** The bridge reads the latest ACP `usage_update.used` and `size`. It uses per-step token counts when they match occupancy. Otherwise the OpenCode V3 adapter receives occupancy in its input field. The final provider metadata keeps cumulative `billedUsage` separate from `context`.
- **Robust process & session lifecycle:** process-group teardown, stdio guards, a 170-second MCP soft timeout and `AbortSignal` cancellation, plus session-scoped cleanup when OpenCode sessions are deleted. Each initialize, authenticate, new, fork and resume request has a 60-second timeout. Idle child sessions release their process immediately and idle main sessions after five minutes when there is no background work. The stored conversation remains available for resume.
- **Explicit ACP `authenticate()` + oauth env scrub:** after `initialize`, the bridge calls official `authenticate` (`oauth-personal` by default, `gemini-api-key` when `GEMINI_API_KEY` is set, or `ANTIGRAVITY_ACP_AUTH_METHOD` override), ignoring benign already-authenticated errors. When spawning `agy acp` for `oauth-personal`, ambient `GEMINI_API_KEY` / `GOOGLE_API_KEY` / `GOOGLE_APPLICATION_CREDENTIALS` are scrubbed so stray keys never collide with the personal login (kept for `gemini-api-key` / `agent-platform`).
- **Dynamic Live Model & Reasoning Effort Discovery:** Queries `agy acp` (`session/new` `configOptions` + `models.availableModels`), caches the catalog in OpenCode plugin storage (6h TTL, shared across workspaces with the same authentication settings), and exposes all models with their individual reasoning efforts (`low`, `medium`, `high`, `xhigh` where supported) without family-collapsing in OpenCode Desktop (`/agy-reload` busts stale language-model caches on reload).
- **Zero Impact on Normal OpenCode Usage:** `McpRelayServer` (only used for Code Mode) and `agy acp` processes start lazily only when an `antigravity-acp/*` model is invoked. Normal OpenCode providers keep full Code Mode and prompt/response paths untouched.
- **Native OpenCode Desktop Controls & Slash Commands:** Compact `ACP` composer popover for switching Approval Modes (`Auto`, `Accept edits`, `Ask`, `Plan`), ACP modes (`+ Code Mode` vs `Pure ACP`), or refreshing models (`/agy-reload`). `/agy-reset` stays available as a background slash command. Selecting an Antigravity model pre-warms `agy acp` in the background, so the status pill moves `Standby` → `Starting...` → `Connected` before you even send the first message.

---

## Safety Guardrails & Honest Risks

### Built-in Guardrails

1. **Zero token extraction / zero spoofing:** Never reads Antigravity auth databases or modifies official `agy` headers or binaries.
2. **Prompt boundaries:** Code Mode forwards the session directory and visible OpenCode instructions from global and project files (including `AGENTS.md`), the current working directory, the environment, project references and the selected OpenCode agent, including Plan. Mixed updates use known OpenCode headings to separate sources. Tool guidance is limited to the current Code Mode catalog, agents, skills and MCP instructions. The bridge filters internal controls and skips unknown sources. It sends workspace instructions with the foreground prompt if agy lacks system append. Pure ACP keeps its own instructions and tools. Both modes support an optional [preamble](#optional-preamble).
3. **No tool/reasoning replay:** Cross-model switches carry over ONLY plain-text `[Historical user]` / `[Historical assistant]` turns (16k cap). Reasoning, tool calls/results, schemas, todos, and approvals are dropped — Antigravity always owns a clean native session after a switch.
4. **Fail-fast circuit breaker:** The bridge cancels the turn on an upstream warning or quota failure. It reports structured ACP failures as non-retryable provider errors and keeps text warnings as local stops. Quota and rate limits block the affected model pool for at least 60 seconds, or longer when agy supplies a later reset time or retry delay. Authentication and permission failures block all pools. Workspaces and profiles sharing plugin storage recheck persisted cooldowns before sending prompts. While any pool is cooling down, `/agy-reload` reports that discovery is blocked and keeps the cached catalog. The bridge does not automatically switch models or replay the request.
5. **Clean plugin disable / reload:** Disposing mid-turn terminates the AI SDK stream cleanly without emitting retryable error chunks so OpenCode doesn't enter retry loops. Unload waits for in-flight model discovery and pending cooldown and catalog writes. A slow discovery or storage operation can delay reload.

### Honest Risks to Know

- **Not zero-risk:** Every request runs against your real Antigravity account and shares your Antigravity usage quota. Upstream terms of service, rate limits, or `agy acp` flags can change at Google's discretion.
- **Local CLI requirement:** Requires `agy` installed and authenticated on your machine.
- **GUI surface stability:** The Desktop popover uses OpenCode v2's `gui-experimental` API (`@opencode/plugin/gui`), which is marked experimental by OpenCode and may evolve in future OpenCode releases.

---

## Prerequisites

1. **OpenCode** `>= 2.3.2`
2. **Antigravity CLI (`agy`)** installed and signed in (`agy --version` should work)
   - If OpenCode Desktop launches from a GUI menu without `~/.local/bin` or `/opt/homebrew/bin` in `PATH`, the plugin automatically probes common install paths and also supports setting `AGY_BIN=/path/to/agy`.

---

## Installation

### Bundled agy agents

Code Mode warmup and auxiliary requests can install or update the bundled `opencode-antigravity-acp` plugin in your user-wide agy configuration. It contains two Markdown agents. Summaries, titles and auxiliary generation use `opencode-acp-side` with tools disabled. A summary can fork a matching history; a title always starts fresh. Auxiliary generation supports text replies only and uses visible Code Mode workspace and agent instructions without tool guidance. The main Pure ACP session uses neither agent.

On agy 1.6.4, a [live Code Mode check](docs/acp-spike-findings.md#2026-12-28--code-mode-follow-up) with Gemini Helium Low verified the project directory, global and project instructions, one OpenCode file read and two session resumes. Tests for local agent overrides used a simulated ACP process.

Restricted workers normally start in the OpenCode session directory. The bridge checks [agy's workspace customization locations](https://antigravity.google/docs/customization-discovery) for local agents, plugins, discovery manifests, hooks, MCP configuration and repository overrides. When these can affect the restricted agent, it uses a private temporary directory and tells the model the OpenCode directory. OpenCode tools still run in the selected workspace. If the directory resolves to a different path or a new override appears in a previously clean workspace, the bridge stops before the next prompt. Use `/agy-reset` to start a new worker.

In Code Mode, Auto and Accept edits keep agy in its default approval mode; the relay handles OpenCode permissions. Pure ACP passes the selected mode to agy. The bridge checks installed agent files and private temporary worker logs because agy can silently fall back to the default agent. If the checks fail, restricted requests stop before sending a prompt. Worker log formats can change across agy releases. This check does not provide an OS sandbox. Review any other MCP servers configured in agy.

Use `agy plugin list --json` to inspect the installation. The bridge respects `agy plugin disable opencode-antigravity-acp`. Use `agy plugin enable opencode-antigravity-acp` to restore it. To remove it permanently, disable the OpenCode integration first, then run `agy plugin uninstall opencode-antigravity-acp`.

Select a supported reasoning effort in OpenCode or specify a variant such as `--model antigravity-acp/gemini-4-hydrogen#low`. After switching Google accounts in the same home directory, use `/agy-reset` before continuing; the bridge cannot distinguish those OAuth identities. The bridge reapplies the selection after a resume or fork. Run `/agy-reload` if the list is stale.

Model catalogs are scoped by authentication method and a local fingerprint of the API key, Vertex configuration, or OAuth home directory. To separate OAuth logins that share a home directory, set a distinct non-secret `ANTIGRAVITY_ACP_PROFILE` label in the OpenCode service environment for each login. The label separates local caches and history checks; it does not sign in or switch Google accounts. After switching accounts, refresh the catalog with `/agy-reload` and reset the affected conversation with `/agy-reset`. Existing unscoped catalogs are ignored. The first turn after upgrading from the old history fingerprint can use the bounded text handoff before subsequent turns resume normally. Models omitted from a non-empty discovery result stay marked deprecated for history and cannot run until advertised again.

### Option 1: Install via OpenCode CLI (Recommended)

```bash
opencode plugin add opencode-antigravity-acp
opencode service restart
```

*(You can also install directly from GitHub via `opencode plugin add github:system1970/opencode-antigravity-acp`.)*

### Option 2: Clone into OpenCode's Auto-Discovered Plugin Folder

OpenCode v2 automatically discovers local plugins placed under `~/.config/opencode/plugins/`. Install the checkout's runtime dependencies with Bun; the compiled `dist/gui-experimental.cjs` bundle is already included.

```bash
git clone https://github.com/system1970/opencode-antigravity-acp ~/.config/opencode/plugins/opencode-antigravity-acp
cd ~/.config/opencode/plugins/opencode-antigravity-acp
bun install --frozen-lockfile
opencode service restart
```

After restarting the OpenCode service, press `Ctrl+R` in OpenCode Desktop (if already open) and select any model under **Antigravity (ACP)** in the model picker.

---

## Controls & Slash Commands

When an **Antigravity (ACP)** model is active, an **`ACP`** pill appears above the composer:

- **Approval mode:**
  - `Auto` — Approves edits and shell commands automatically.
  - `Accept edits` — Approves file edits; prompts before shell commands.
  - `Ask` — Prompts before file edits and shell commands.
  - `Plan` — Creates a plan before executing changes.
- **Tool bridge:**
  - `+ Code Mode` *(default)* — Attaches only the single `opencode` Code Mode MCP server *(reconnects automatically with conversation preserved; no tool schemas injected)*.
  - `Pure ACP` — `mcpServers: []`, zero bridged MCPs, 100% native `agy acp`.
- **Actions & Slash commands:**
  - `/agy-reset` — Disposes and resets the active Antigravity ACP session for the current session (background command).
  - `/agy-reload` — Forces live model & reasoning-effort discovery from `agy acp` and reloads providers.

---

## Native tool names

Known `agy` tool calls show as native OpenCode cards by default. Only the displayed names and inputs change: `agy` still executes the tools and handles permissions. Unknown names with no recognized kind fall back to `acp_<name>` with raw inputs. Set `ANTIGRAVITY_ACP_NATIVE_TOOLS=off` to use legacy names and raw inputs for all native calls.

| `agy` tool names | Fallback ACP kind | OpenCode name | Example fields |
| :--- | :--- | :--- | :--- |
| `run_command`, `execute` | `execute` | `bash` | `CommandLine` → `command`, `toolSummary` → `description` |
| `read_file`, `view_file` | `read` | `read` | `Path` → `filePath` |
| `write_to_file` | `edit` with `CodeContent` or `content` | `write` | `TargetFile` → `filePath`, `CodeContent` → `content` |
| `edit_file`, `replace_file_content`, `multi_replace_file_content` | `edit` | `edit` | `Path` → `filePath`, `Target` → `oldString`, `Replacement` → `newString` |
| `grep_search`, `search` | `search` | `grep` | `Query` → `pattern`, `SearchPath` → `path` |
| `find_by_name` | — | `glob` | `Pattern` → `pattern`, `SearchDirectory` → `path` |
| `list_dir` | — | `list` | `DirectoryPath` → `path` |
| `read_url_content`, `search_web` | `fetch` | `webfetch` | `Url` → `url` |

Names take precedence over fallback kinds. Multi-edit cards map the first replacement chunk. If any required field is missing, the call falls back to `acp_<name>` with the raw input unchanged. Execution is unchanged.

### Add support for another agy tool

1. Add one row to `toolMappings` in [`src/native-tool-map.ts`](src/native-tool-map.ts): list the `agy` name(s), the OpenCode `toolName`, and aliases for each display field. Add a fallback `kind` only if it reliably identifies that shape.
2. Add one case to `examples` in [`test/native-tool-map.test.ts`](test/native-tool-map.test.ts) with a representative, sanitized input and the expected display fields. Run `bun test test/native-tool-map.test.ts`.

## Optional preamble

To add a preamble in either mode, create `~/.config/opencode/antigravity-acp-preamble.md` under your home directory or point `ANTIGRAVITY_ACP_PREAMBLE_FILE` to another file. No preamble is sent unless the selected file exists, is readable, and renders to nonblank text. An override does not fall back to the default file. `ANTIGRAVITY_ACP_PREAMBLE=off` disables both paths.

The preamble is a separate text block at the start of the first prompt to a new ACP session, before any Code Mode updates, handoff history and the latest user message. It is not resent on follow-ups. The delivered marker is persisted per session once the first prompt settles (a failed first prompt retries with the preamble), so a plugin reload does not repeat an already-delivered preamble; a resumed session with no stored marker — including a warmed session reloaded before its first prompt — counts as delivered rather than injecting mid-conversation. The bridge substitutes `{{SESSION_ID}}` (the OpenCode session ID) and `{{DIRECTORY}}` (the session's working directory). It omits lines matching internal OpenCode control signatures, ignores files larger than 64 KiB, and caps the rendered text at 4,000 characters.

The rendered text goes to the model, including any substituted values. Include only information you intend to share. See the [generic example](https://github.com/system1970/opencode-antigravity-acp/blob/main/examples/antigravity-acp-preamble.example.md).

## Debugging tool shapes

Set `ANTIGRAVITY_ACP_DEBUG_TOOLS=1` to log native tool shapes as JSON Lines. The bridge attempts one write per exact `agy` name/kind pair per plugin process and prints one warning to stderr when logging is enabled. Logged values are redacted (home directory path → `~`, email addresses → `<email>`, and token-like strings → `<redacted>`) before individual strings are truncated to 300 characters. Logging is off unless explicitly enabled; the output path alone does not enable it.

**Privacy:** Redaction is best-effort and the log can still contain command and file snippets. Keep it private and review it before sharing any excerpt. The bridge skips files it cannot open safely.

### Environment variables

Set these in the environment of the process that loads the plugin.

| Variable | Behavior |
| :--- | :--- |
| `ANTIGRAVITY_ACP_NATIVE_TOOLS` | On by default; `off` restores `acp_<name>` and raw inputs. |
| `ANTIGRAVITY_ACP_PREAMBLE` | `off` disables the preamble, even if a file is configured. Otherwise a populated file is required. |
| `ANTIGRAVITY_ACP_PREAMBLE_FILE` | Overrides `~/.config/opencode/antigravity-acp-preamble.md`. |
| `ANTIGRAVITY_ACP_DEBUG_TOOLS` | Only `1` enables logging. |
| `ANTIGRAVITY_ACP_DEBUG_TOOLS_FILE` | Overrides `antigravity-acp-toolcalls.jsonl` in the OS temporary directory. |

## Development

For each new agy release, follow the [release checklist](./AGENTS.md#every-agy-release) and record the results in the [ACP compatibility log](./docs/acp-spike-findings.md).

```bash
bun install
bun run typecheck
AGY_BIN=/nonexistent/agy bun test
bun run build
```

## Contributing & Security

- See [CONTRIBUTING.md](./CONTRIBUTING.md) for development workflow and safety invariants.
- See [SECURITY.md](./SECURITY.md) for the security model and reporting guidelines.

## License

[MIT](./LICENSE) © system1970
