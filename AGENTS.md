# Working on opencode-antigravity-acp

This is an OpenCode v2 plugin. Read [CONTRIBUTING.md](CONTRIBUTING.md) before changing the bridge. Keep the plugin release number independent of the agy CLI version.

## Boundaries

- Use the official `agy acp` transport and authentication methods. Never inspect login files, tokens or keychains, call private endpoints, change identities on failure, or bypass permission checks.
- Code Mode uses `opencode-acp` and a session-scoped loopback HTTP MCP relay. Auxiliary requests use `opencode-acp-side`. Keep Pure ACP separate. Stop before prompting if the restricted agent cannot be verified.
- Respect current OpenCode tool choices on every step. Keep cancellations distinct from tool errors. Preserve the host retry veto and server-directed waits. A quota or permission failure must never trigger a replacement prompt.
- Default to simulated ACP and loopback MCP. Live checks need explicit authorization, including any global plugin installation or update. Use a disposable workspace, harmless inputs and a fixed request budget. Stop on auth, policy, quota or rate-limit errors. Never induce a real quota failure.
- Record field names, counts, durations and sanitized outcomes only. Keep raw traffic, prompts, session IDs, account details, headers and worker logs out of the repository.

## Every agy release

Append a dated entry to [the ACP audit log](docs/acp-spike-findings.md), including skipped checks and open risks. Use the last recorded **audited tips** as the start of the next comparison. Keep local live, simulated, static and external evidence separate.

1. **CLI and sessions.** Read the [release notes](https://github.com/google-antigravity/antigravity-cli/releases), check `agy --version`, `agy acp --help` and `agy plugin validate ./agy-plugin`. Compare `initialize` capabilities, auth methods and `authenticate` result shape, `session/new`, `session/fork`, `session/resume`, `session/close`, model variants, modes, append support, updates and stop reasons. Check `src/acp-client.ts` and `src/agy-plugin.ts`, including worker verification after resume.
2. **Tool exposure.** Compare both bundled agents with and without the relay. Record tools actually exposed, including any unexpected filesystem or command tools. A manifest alone cannot establish this. Verify that auxiliary requests cannot execute tools and that Pure ACP has no OpenCode relay.
3. **MCP and permission handling.** Check the loopback URL, session authorization, schemas, `toolChoice`, revocation, `allow_once`, rejected and aborted results, parallel siblings and late results. Measure the soft reply separately from any upstream timeout. Use mocks for slow or destructive cases. Check that outstanding calls settle exactly once and that idle workers preserve background work.
4. **Usage and failures.** Compare `usage_update`, `turnUsage`, context occupancy, billed counts, quota/reset fields, structured JSON-RPC errors and streamed warning lines. Test fragmentation, ordinary text, cooldown persistence after reload, and the number of prompts sent. Check model discovery, profile separation and deprecation after a non-empty refresh.
5. **Upstream changes.** Review [OpenCode](https://github.com/anomalyco/opencode) directly for host behavior. Compare [opencode-agy-auth's ACP observations](https://github.com/anthonyhaussman/opencode-agy-auth/blob/main/docs/acp-spike-findings.md) for protocol behavior. Their relay, agent names and authentication setup differ. Check the underlying diff before adopting a change.

Use fetched refs in separate upstream clones. Leave their working trees untouched. Set `HOST` and `AUTH` to the clone paths and `PREV_HOST` and `PREV_AUTH` to the previous audited tips.

```sh
set -eu
: "${PREV_HOST:?Set the last audited OpenCode tip}" "${PREV_AUTH:?Set the last audited agy-auth tip}"
git -C "$HOST" fetch --no-tags origin dev
git -C "$AUTH" fetch --no-tags origin main
host=$(git -C "$HOST" rev-parse origin/dev)
auth=$(git -C "$AUTH" rev-parse origin/main)
printf 'OpenCode %s\nagy-auth %s\n' "$host" "$auth"
git -C "$HOST" merge-base --is-ancestor "$PREV_HOST" "$host"
git -C "$AUTH" merge-base --is-ancestor "$PREV_AUTH" "$auth"
claude=packages/core/src/plugin/provider/claude-agent
git -C "$HOST" log -1 --format=%H "$host" -- "$claude"
git -C "$HOST" log --oneline "$PREV_HOST..$host" -- "$claude" packages/core/src/aisdk.ts packages/ai/src/provider-error.ts
git -C "$HOST" diff "$PREV_HOST..$host" -- "$claude" packages/core/src/aisdk.ts packages/ai/src/provider-error.ts
git -C "$AUTH" diff "$PREV_AUTH..$auth" -- docs/acp-spike-findings.md src/acp
```

Record both tips and the latest `claude-agent` path commit even if the range is empty. If a ref is unavailable or history diverged, record the gap and retain the last verified baseline. Identify breaking changes, fixes and deferred items. Keep unrelated upstream enhancements separate.

## Local checks

```sh
AGY_BIN=/nonexistent/agy bun test
bun run typecheck
bun run build
git diff --check
```

Use existing test files where possible. Check `dist/gui-experimental.cjs` after a GUI change. A passing simulation does not establish live compatibility.
