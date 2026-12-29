# ACP compatibility log

Follow the [release checklist](../AGENTS.md#every-agy-release). Append one entry per agy version. Use **local live** for an authorized run of this plugin, **simulated** for a fake ACP process or loopback test, **static** for source, CLI metadata and release notes, and **external** for another project's results. Mark each untested behavior explicitly.

## 2026-12-24 · agy 1.6.4

**Scope:** Local CLI metadata, simulated bridge tests and upstream review. Local checks: `AGY_BIN=/nonexistent/agy bun test` (212 passed), `bun run typecheck`, `bun run build` and `git diff --check`. No dedicated live ACP compatibility run. The last live version identified in this project's [README](../README.md#bundled-agy-agents) is 1.6.0.

| Source | Audited revision |
| --- | --- |
| Local plugin | `0.2.2`, `f15917b..ee7cad0` |
| OpenCode `dev` | [0c3831ef01…f42d8a81d8](https://github.com/anomalyco/opencode/compare/0c3831ef01...f42d8a81d8); audited tip `f42d8a81d8ea5dae011e3d0b71b0e7e48208dc5c` |
| OpenCode `claude-agent` | Latest path commit `b61cf60b290b7bd2edd9b1c1668e9f4a3fbf9c36` |
| `opencode-agy-auth` `main` | [1.6.4 evidence](https://github.com/anthonyhaussman/opencode-agy-auth/blob/907658b4aef81ca5c7129d2db8a956591ee09c43/docs/acp-spike-findings.md#re-check-on-agy-164); `24e3712..907658b`, audited tip `907658b4aef81ca5c7129d2db8a956591ee09c43` |

This first entry starts at the `claude-agent` commit cited in the external 1.6.3 review. Future ranges start at the two audited tips above.

### Sessions and authentication

- **Static:** `agy --version` reported `1.6.4`. `agy acp --help` lists `--stdio`, `--agent`, `--process-per-session` and `--cli_log_file`. The [release notes](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.6.4) describe changes to headless `session/list` visibility, permission and elicitation ordering for `ask_question`, MCP validation and auth cancellation. This bridge resumes by stored ID without listing sessions.
- **External:** Protocol 1; the reference environment advertised `oauth-personal`, `gemini-api-key` and `agent-platform`. Authentication returned a tier. `session/new`, `fork`, `resume` and `close` retained their shapes. HTTP MCP, prompt append and turn usage were advertised. `compact` appeared in the command list. Model count and tier depend on the account.
- **Simulated:** Each of `initialize`, `authenticate`, `session/new`, `session/fork` and `session/resume` used 60 seconds. `session/set_model` used 10 seconds; `session/prompt` had no client deadline. The fork test reused a parent after a text split and rejected divergent history.

### Agents, permission and MCP

- **Static:** `agy plugin validate ./agy-plugin` passed in an isolated home (two agents, no hooks, informational missing-logo notice). Both bundled agents declare `tools: []`; only `opencode-acp` enables MCP tools. Code Mode supplies the session's HTTP relay at runtime.
- **External:** The reference main agent exposed `manage_task` alone without its bridge, plus `call_mcp_tool`, `list_resources` and `read_resource` with it. Its side agent exposed only `manage_task`. No `read_file` was reported. Rejecting the first of two parallel calls failed its sibling, executed zero bridge calls and ended the turn. A blocked call timed out 180.00 seconds after claim.
- **Simulated:** The loopback relay checked session authorization. After a tool result with `toolChoice: none`, the list was empty. An aborted result cancelled the turn once; an ordinary failure remained a tool error. With Effect's test clock, the bridge dispatched a tool after 60 ms. At 170 seconds it returned a soft reply for a dispatched call and an error for an undispatched call. This checks the bridge deadline only; the CLI limit remains external evidence.

### Usage, errors and remaining checks

- **External:** `usage_update._meta.antigravity.turnUsage` remained present. The quota CLI reported `command.data.groups[].buckets[]` with `window`, `remaining_fraction` and optional `reset_time`. These are separate from billed token counts.
- **Simulated:** A `381.5s` retry delay became 382 seconds; a second request after recreating the manager sent no prompt. A tool refresh on a warm session previously issued a second `session/new` after a 429. The regression test observed one failed refresh, no further setup and zero prompts; a follow-up request stayed blocked. Rolling five-hour warnings and a warning split after partial prose are covered.
- **Simulated, Effect 4.1.0:** Reload during cooldown returned a declared `acp.cooldown` RPC failure without calling provider reload. Unload waited for delayed discovery and storage writes; a shorter cooldown could not replace a longer stored deadline. A new manager observed the cooldown and skipped discovery. Concurrent session refreshes shared one failure. Advancing the test clock five minutes retired an idle main worker; reuse or host background work cancelled retirement.
- **Simulated, review follow-up:** Tool cancellation survived both a disconnected MCP client and a rejected ACP prompt. A child resumed only after its previous worker finished disposal. Catalog changes and an overlapping context-limit update both survived reload. A split retry warning with a 2h 15m delay yielded 8,100 seconds; an inline quotation did not trip the breaker. A 401 preserved the stored session ID. Normal history checks still apply before resume.
- **Pending local live checks:** Verify worker log markers, effective tools for both agents, HTTP MCP header/schema acceptance, `ask_question` sequencing, sibling denial, timeout timing and usage shapes on the actual target CLI. Use simulated errors for quota tests. Keep the existing compatibility claim until there is local evidence.

### OpenCode host review

- [`b61cf60b29`](https://github.com/anomalyco/opencode/commit/b61cf60b29) tightened the Claude SDK server type assertion. Our relay uses Effect MCP.
- [`29036a10c1`](https://github.com/anomalyco/opencode/commit/29036a10c1) refactored AI SDK language resolution and cached projected settings. The adapter still passes `toolChoice`, lowers tool media into a following user message, and maps `APICallError` through the provider error path. The host always supplies a tools array, including when empty. A primary request missing that list grants no tools. `packages/ai/src/provider-error.ts` had no changes in this range.
- No breaking change identified in these three paths. The reference project's 1.6.4 update changed its audit, release metadata and dependencies; there was no `src/acp` delta.

### 2026-12-28 · Code Mode follow-up

- **Local live:** OpenCode `v0.0.0-dev-1625` in standalone mode, agy `1.6.4`, `gemini-helium-low`. A temporary plugin copy counted `session/prompt` calls and checked model selection. Three CLI runs used a disposable project and isolated OpenCode configuration. The installed restricted agent matched the bundle. One `session/new` and two `session/resume` operations passed worker verification. Each run sent one prompt and ended with `end_turn`.
- **Observed results:** The first reply contained the absolute project path, both independent `AGENTS.md` markers and the value returned by one OpenCode `execute` file read. After a CLI restart, the model repeated all three markers without tools. After changing the project instructions and restarting again, it returned the new project marker and unchanged global marker without tools.
- **Simulated:** Covered local agent isolation, fork, auxiliary image input, tool authorization while requests overlap, worker exit with outstanding tool results, late quota errors and cooldown persistence, stop reasons, session moves and cross-provider history. The move cleanup and unknown stop reason changes were made after the live run.
- **Limits:** No live failure injection, alternate providers, Pure ACP, side agent, fork, permission denials or effective tool inventory checks. No global installation or update. The upstream audit baseline above is unchanged.

### 2026-12-28 · Recovery and retry follow-up

- **Simulated:** Disposed the bridge after dispatching an OpenCode tool, then recreated it with the completed result. With and without the host restart notice, the next prompt contained the task and matching result. A disconnected HTTP waiter received no second reply; the tool's normal completion reached the running turn by steering. Host cancellation and a persisted cooldown each prevented that extra prompt.
- **Simulated:** Tested two already-running managers sharing storage, a transient read failure, combined workspace and tool notices, Plan instructions, separate update positions after reload, auxiliary media references, worker refresh failures, and Pure ACP directory changes without fork support.
- **Host code with simulated ACP:** Passed auxiliary errors through a reconstructed HTTP response and the OpenCode `a8fe768419` classifier and retry policy. Refusal, cancellation, 403, 429 and 503 each sent one simulated prompt. An existing cooldown sent zero. All six decisions declined retry; the 429 preserved a 3,600-second wait.
- **Static comparison:** Reviewed recovery and error handling in `opencode-agy-auth` at `1b3676d`. This targeted comparison leaves the release audit baselines unchanged.
- **Final review:** Fetched OpenCode `e840ee3afe` and `opencode-agy-auth` `1b3676d`. Compared with `a8fe768419`, the OpenCode session, AI SDK adapter, retry policy and provider error paths had no net changes. In simulation, session read failures containing a permission denial, login requirement or rate limit each produced zero replacement sessions and zero prompts. A fake ACP process also exercised workspace overrides introduced after startup, invalid and closed sessions, and cancellation while checking a prompt.
- **Limits:** No additional live calls. Mixed notices rely on known OpenCode renderer headings. Recovery requires the latest matching ACP relay call and result in the host history and carries bounded text only. No live multi-workspace, interrupted-tool or quota test was performed.

## 2026-12-29 · agy 1.6.5

- **Local live, Code Mode:** Ran the working tree bridge with two real `opencode-acp` workers, the official ACP transport and loopback MCP in a disposable workspace. A small host harness supplied a single read-only tool, message history and serialized plugin storage. Both workers selected `gemini-helium-low`. Budget and usage: two `session/prompt` requests in 21.7 s, one `session/new`, one `session/resume`. No global reload or plugin installation.
- **Recovery:** After one completed call, the second call reached the host. Disposing the first manager interrupted the outstanding prompt (rejection without an ACP error code). The replacement manager resumed the same native session. Its prompt contained the second result, excluding the first result and original request marker. The final answer reproduced both independently generated values in order, with no repeated tool calls. The bridge saved a completed checkpoint. Final step: `end_turn`, 6,576 context tokens used, 4,015 cache-read tokens reported.
- **Protocol:** Both workers advertised protocol 1, three authentication methods and session capabilities `resume`, `close`, `load`, `list`, `additionalDirectories` and `fork`. `authenticate` returned `_meta`. Both passed restricted worker checks. `agy acp --help` retained the required flags and `agy plugin validate ./agy-plugin` passed with a missing-logo notice.
- **Simulated:** 282 tests passed. For a synthetic history matching the observed message sizes, bounded reconstruction retained 28 tool-result markers, including all 17 in the interrupted turn. Twenty entries were shortened. Type checking, build and whitespace checks passed.
- **Static:** [Release notes](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.6.5) cover Gemini API key thinking retention, atomic MCP schema/instruction caching and quota refresh changes. No breaking change was observed on the tested path.
- **Audited tips:** OpenCode `dev` `f42d8a81d8..661373f95752950a882eaf6ea84f4e5e5aebf24a`, latest `claude-agent` path commit `905dbb44381c3f18dff2703e44dc64f545e04b2e`. Reviewed Claude checkpoint matching, catch-up after tool results, idle eviction, SDK instruction and string result handling, and Gemini `RetryInfo` classification. Keep the ACP retry veto. `opencode-agy-auth` `main` `907658b4ae..1b3676dac3f58972341ef866b8613fc29f0db30e` addresses idle keep-alive resets in its separate proxy. Its session sync did not change; no proxy retries adopted.
- **Limits:** No live OpenCode host reload, exhaustive tool inventory, auxiliary or Pure ACP run, fork, forced fallback, permission failure, quota probe, long timeout, or concurrent workspace test. The low-cost run verifies native recovery through the bridge, not billing or general cache retention.

### 2026-12-29 · Image delivery in Code Mode

- **Local live, agy 1.6.5:** Two fresh restricted workers, `gemini-helium-high`, one `session/prompt` each. A disposable host harness supplied the same four public OpenCode images (one JPEG, three PNGs) in the same order. Both turns ended with `end_turn`. No global changes.
- **Direct attachments (13.0 s):** All four ACP image blocks matched the input bytes and MIME types. The reply matched the three visual cues and transcribed the text image exactly.
- **Tool result (18.2 s):** The harness answered one `execute` call with fixed content. All four images matched at the bridge's MCP result boundary. The reply matched the three visual cues but missed the exact transcription and indicated missing pixels. The completed ACP tool update exposed only text in `content`; that field alone does not establish what the model received.
- **Simulated:** With the context hook's capture step, four JPEG-shaped payloads survived an HTTP loopback round trip byte for byte. Omitting capture left only the text result after AI SDK media lowering.
- **Limits:** The live runs used the real bridge and AGY with a simulated OpenCode host. One comparison cannot establish a size cutoff, identify which images AGY inlined, or confirm the original session's MCP payload.

### 2026-12-29 · Code Mode tool image routing, agy 1.6.5

- **Local live:** Three `session/prompt` requests total, all verified `gemini-helium-low`, two fresh restricted workers, disposable workspaces, no global changes. Each run used the working tree bridge, a simulated OpenCode host and one read-only MCP call returning the same two public JPEGs and two PNGs.
- **Before (one prompt, 16.2 s):** All four images reached the MCP result boundary intact. The completed ACP update contained four resource offload markers. The answer matched two visual cues but missed both text checks. An offload marker alone cannot establish whether a model saw an image.
- **After (two prompts, 21.2 s):** The bridge sent the tool text over MCP and all four images in one ACP continuation. The bytes and MIME types matched. No offload markers or repeated calls. Both prompts ended with `end_turn`. The model initially reported missing pixels, then matched all four checks, including exact transcription and the large JPEG's label.
- **External:** Reviewed `opencode-agy-auth` `ce64007`, particularly `foldToolMedia` and `lateBlocks`. Its normal path returns MCP images. This bridge uses ACP attachments for both timely and late images. This targeted comparison leaves the release audit baselines unchanged.
- **Simulated:** Checked per-call ownership for parallel results, host media filtering, single-call delivery without hook metadata, delayed images, cancellation, cooldown, verified resume and no image replay on the following turn. HTTP loopback confirmed one copy of each image with and without hook metadata for a single call.
- **Follow-up after cleanup:** A separate `gemini-helium-low` run with the final wait instruction used two `session/prompt` requests in 16.5 s. One MCP call, four matching ACP images, no offload markers, two `end_turn` stops. No assistant text arrived before the first prompt settled. The final response matched all four checks without reporting missing pixels.
- **Limits:** A batch with images can cost one additional prompt. One run without an early reply does not guarantee timing. Parallel ordering and reload behavior were checked offline only. The live runs did not exercise a full OpenCode client or private screenshots.
