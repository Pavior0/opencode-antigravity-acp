import type {
  LanguageModelV3,
  LanguageModelV3Prompt,
  LanguageModelV3CallOptions,
  LanguageModelV3FinishReason,
  LanguageModelV3StreamPart,
  LanguageModelV3Usage,
} from "@ai-sdk/provider"
import type { SessionContext } from "@opencode/plugin/effect/session"
import type { AcpMode, AcpSessionState } from "./rpc.js"
import type { Plugin } from "@opencode/plugin/effect"
import { createHash } from "node:crypto"
import { Cache, Clock, Context, Deferred, Effect, Exit, Fiber, FiberHandle, FiberMap, FiberSet, Option, Schema, Scope, Semaphore } from "effect"
import {
  AcpProcess,
  AgyNotFoundError,
  FALLBACK_MODELS,
  buildModelCatalog,
  discoverAcpModels,
  hasLiveModelCatalog,
  isStructuredQuotaError,
  resolveAcpModelTarget,
  type AcpContentBlock,
  type AcpDiscoveredModel,
  type AcpElicitationRequestParams,
  type AcpElicitationResponse,
  type AcpPermissionOutcome,
  type AcpPermissionRequestParams,
  type AcpProcessOptions,
  type AcpPromptResult,
  type AcpSessionUpdate,
  type AcpMcpServerHttp,
  type AcpSessionSetup,
} from "./acp-client.js"
import { acpFailure, auxiliaryError, warningChunk, type AcpFailure } from "./acp-errors.js"
import { acpIdentity, historyDigest } from "./session-history.js"
import { logNativeTool } from "./debug-tools-log.js"
import {
  ACP_PROVIDER_ID,
  CODE_MODE_ROUTING,
  OPENCODE_MCP_SERVER_NAME,
  UNSAFE_INTERNAL_SIGNATURE,
  readCodeModeGuidance,
  stripUnsafeInternalLines,
  type CodeModeGuidance,
  readCatalogUpdates,
  buildTextOnlyHandoffPromptBlocks,
  buildThinAcpPromptBlocks,
  userBatchStart,
  compactionPrompt,
  promptWithHistory,
  pendingRelayStart,
  relayHistoryPrompt,
  extractToolResultsFromPrompt,
  mcpFileContent,
  hasUnseenNonAcpAssistantHistory,
  isSyntheticRestartAfterError,
  isRestartNotice,
} from "./history-sanitizer.js"
import { McpRelayServer, type McpCallToolResult, type McpToolDescriptor } from "./mcp-relay.js"
import { mapNativeTool } from "./native-tool-map.js"
import { readAcpPreamble } from "./preamble.js"
import {
  elicitationToQuestions,
  parseQuestionToolAnswers,
  type OpenCodeQuestion,
} from "./question-bridge.js"

/** OpenCode's built-in tool that asks the user questions. */
const OPENCODE_QUESTION_TOOL = "question"

export type { AcpMode } from "./rpc.js"

class PluginDisposedError extends Error {
  constructor() {
    super("Antigravity ACP plugin instance was disposed")
    this.name = "PluginDisposedError"
  }
}

/**
 * Thrown when an in-flight `ensureAcpSession` start is invalidated by a
 * concurrent `setCodeMode()` / `resetSession()` (mode flip or generation bump).
 * The stale proc is disposed without being installed; the caller retries once
 * with the current mode.
 */
class StaleAcpStartError extends Error {
  constructor() {
    super("ACP session start superseded by a mode change; retrying")
    this.name = "StaleAcpStartError"
  }
}

export interface SessionContextSnapshot {
  readonly systemText: string
  readonly agent: string
  readonly toolSignature: string
  readonly mcpSchemaSignature: string
  readonly tools: Record<string, { readonly description: string; readonly input: any }>
  readonly mcpSafeToOriginal: Map<string, string>
  readonly mcpDescriptors: McpToolDescriptor[]
}

export type SessionPublicState = AcpSessionState

interface PendingMcpCall {
  readonly toolCallId: string
  readonly mcpName: string
  readonly openCodeToolName: string
  readonly args: unknown
  deferred?: boolean
  emittedToOpenCode: boolean
  resolved: boolean
  readonly resolve: (res: McpCallToolResult) => void
  hostError?: boolean
  hostContent?: McpCallToolResult["content"]
  abortCleanup?: () => void
  readonly userQuestion?: boolean
  /** agy's own pending ask_question call, closed when the question is shown. */
  readonly nativeToolCallId?: string
  /**
   * Question relayed to OpenCode while agy's own ask_question call could not
   * be identified: flush even if other native tools are still open, so the
   * user is actually asked instead of the turn hanging.
   */
  readonly bypassNativeTools?: boolean
}

const isToolAbort = Schema.is(Schema.Struct({ error: Schema.Struct({ type: Schema.Literal("aborted") }) }))

interface ActiveTurn {
  readonly startedAt: number
  controller?: ReadableStreamDefaultController<LanguageModelV3StreamPart>
  controllerCleanup?: () => void
  readonly bufferedParts: LanguageModelV3StreamPart[]
  openTextId?: string
  openReasoningId?: string
  partSeq: number
  daemonCalls?: Set<string>
  readonly activeNativeTools: Map<string, string>
  /** Searchable title/name/input of native tool calls, to find agy's ask_question call. */
  nativeToolText?: Map<string, string>
  readonly relayedUpdateIds: Set<string>
  readonly relayAliases: Set<string>
  readonly pendingMcpCalls: Map<string, PendingMcpCall>
  readonly dispatchedCallIds: Set<string>
  hostAborted?: boolean
  steer?: (blocks: AcpContentBlock[]) => void
  saving?: Promise<void>
  readonly appendKey?: string
  history?: LanguageModelV3Prompt
  reply?: string
  promptSettled: boolean
  abortedOnApiError?: boolean
  errorTail?: string
  contextTokens?: number
  contextSize?: number
  stepUsage?: AcpPromptResult["usage"]
  lastBilledUsage?: AcpPromptResult["usage"]
  stepPending?: boolean
  hasTurnUsage?: boolean
  reportedUsage?: Partial<Record<UsageField, number>>
  emittedUsage?: Partial<Record<UsageField, number>>
  promptResult?: AcpPromptResult
  promptError?: Error
}

interface StartOptions {
  readonly warm?: boolean
  readonly guidance?: CodeModeGuidance
  readonly prompt?: LanguageModelV3Prompt
  readonly skipFork?: boolean
}

interface StartedSession {
  proc: AcpProcess
  acpSessionId: string
  freshSession: boolean
  resumeFrom?: number
}

interface BridgeSession {
  hostBackground?: boolean
  isChild?: boolean
  backgroundCommands?: { sessionId: string; calls: Set<string> }
  recovery?: string
  readonly sessionID: string
  cwd: string
  mode: AcpMode
  codeModeEnabled: boolean
  acpSessionId?: string
  proc?: AcpProcess
  lastModelId?: string
  lastError: string | null
  lastTitleSent?: string
  /** A title lookup/update is running: later suggestions are dropped so they cannot race it. */
  titleUpdating?: boolean
  contextSnapshot?: SessionContextSnapshot
  readonly generatedMcpNames: Map<string, string>
  activeTurn?: ActiveTurn
  abortedRelayId?: string
  readonly lifecycle: Semaphore.Semaphore
  starting?: Deferred.Deferred<void, unknown>
  cleanup?: Deferred.Deferred<void>
  startGeneration: number
  /** A warm or interrupted start may still need to restore history on its first prompt. */
  pendingFreshHandoff?: boolean
  /** Warming can create a session before its first prompt is dispatched. */
  pendingPreambleSessionId?: string
  /** Never rejects. A cancelled prompt can still be settling on the worker. */
  settlingPrompt?: Promise<void>
  foregroundReserved: boolean
  readonly foregroundLock: Semaphore.Semaphore
  deliveredCatalogUpdate?: typeof catalogCursor.Type
  /** agy caches the MCP tools served at session/new. */
  acpToolsSignature?: string
  installedAppendKey?: string
}

interface WarmSpare {
  proc: AcpProcess
  cwd: string
  holder: { owner?: BridgeSession }
}

const CATALOG_CURSOR_KEY_PREFIX = "antigravity-acp:catalog-cursor:"
const catalogCursor = Schema.Struct({
  sessionId: Schema.String,
  workspace: Schema.optional(Schema.String),
  tools: Schema.optional(Schema.String),
  id: Schema.optional(Schema.String),
})
const decodeCatalogCursor = Schema.decodeUnknownEffect(catalogCursor)

function pendingInstructions(
  sessionId: string,
  updates: ReturnType<typeof readCatalogUpdates>,
  saved: typeof catalogCursor.Type | undefined,
) {
  if (saved?.sessionId !== sessionId) saved = undefined
  // Older records used one id for both streams. A disabled tool can hide
  // its updates for a step without changing the workspace position.
  const workspace = saved?.workspace ?? saved?.id
  const tools = saved?.tools ?? saved?.id
  const lastWorkspace = updates.findIndex(update => update.id === workspace)
  const lastTools = updates.findIndex(update => update.id === tools)
  const pending = updates.filter((update, index) => index > (update.workspace ? lastWorkspace : lastTools))
  if (!pending.length) return
  const cursor = {
    sessionId,
    workspace: pending.findLast(update => update.workspace)?.id ?? workspace ?? "",
    tools: pending.findLast(update => !update.workspace)?.id ?? tools ?? "",
  }
  return { cursor, text: pending.map(update => update.text).join("\n\n") }
}

const HISTORY_PREFIX = "antigravity-acp:history:"
const STORAGE_KEY_PREFIX = "antigravity-acp:session:"
const PREAMBLE_STORAGE_KEY_PREFIX = "antigravity-acp:preamble:"
const COOLDOWN_STORAGE_KEY = "antigravity-acp:cooldown"
const MODEL_CATALOG_TTL_MS = 6 * 60 * 60 * 1000
// OpenCode's placeholder title: absent, or exactly "New session - <ISO time>" / "Child session - <ISO time>".
const DEFAULT_SESSION_TITLE_RE =
  /^(New session|Child session) - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

function isDefaultSessionTitle(title: unknown): boolean {
  return title === undefined || (typeof title === "string" && DEFAULT_SESSION_TITLE_RE.test(title))
}

// `session/resume` may fall back to `session/new` only when the stored session itself is the problem: unknown
// session (-32002) or unsupported method (-32601) per the ACP error codes, or the -32603 "Failed to read session"
// that `agy acp` 1.5.25 answers for a stored session it cannot read. Auth (-32000), quota, timeouts, process exits
// and other internal errors say nothing about the stored session and must not start a new conversation.
function mayFallBackToNewSession(err: unknown): boolean {
  if (isStructuredQuotaError(err) || acpFailure(err)) return false
  const e = err as { acpCode?: unknown; message?: unknown } | null | undefined
  if (e?.acpCode === -32002 || e?.acpCode === -32601) return true
  return e?.acpCode === -32603 && typeof e.message === "string" && /failed to read session/i.test(e.message)
}

/**
 * Thrown when `session/resume` fails for a reason that is not about the stored session. It is turned into a local
 * status message instead of a rejected stream, because OpenCode Core retries a failed model call.
 */
class AcpResumeFailedError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.name = "AcpResumeFailedError"
  }
}

/**
 * Upper bound on idle pre-warmed sessions. Clicking across many sessions must
 * not accumulate unbounded `agy acp` children; the LRU victim is torn down via
 * resetSession (never a session with an active turn or an in-flight start).
 */
const MAX_IDLE_WARMED_SESSIONS = 2

export type QuotaBucket = "claude-gpt" | "gemini" | "other"

export class DiscoveryCooldown extends Schema.TaggedError<DiscoveryCooldown>()("DiscoveryCooldown", {}) {
  override get message() { return "Antigravity model discovery blocked by cooldown. The cached catalog is unchanged." }
}

const cooldownStorage = Semaphore.makeUnsafe(1)
const decodeCooldown = Schema.decodeUnknownOption(Schema.Struct({
  until: Schema.Finite,
  reason: Schema.optional(Schema.String.pipe(Schema.catchDecoding(() => Effect.succeed(Option.some("upstream error"))))),
}))

type CooldownBucket = QuotaBucket | "global"

const COOLDOWN_BUCKETS: readonly CooldownBucket[] = ["global", "claude-gpt", "gemini", "other"]

/**
 * Upper bound for waiting on a previously cancelled ACP prompt to settle
 * server-side before a follow-up turn sends a new prompt on the same live
 * proc. If it hangs, the proc is torn down so the replacement starts clean.
 */
function promptTimedOut(settling: Promise<void>) {
  return Effect.promise(() => settling).pipe(Effect.timeoutOption("2 seconds"), Effect.map(Option.isNone))
}

/**
 * Maps a model ID to its upstream quota pool. Claude & GPT models share one
 * pool, Gemini & Orchestrator models share another, everything else is "other".
 */
export function quotaBucketForModel(modelID: string): QuotaBucket {
  const id = (modelID ?? "").toLowerCase()
  if (id.includes("claude") || id.includes("gpt")) return "claude-gpt"
  if (id.includes("gemini") || id.includes("orchestrator")) return "gemini"
  return "other"
}

interface CatalogCache {
  models?: readonly AcpDiscoveredModel[]
  revision: number
  updatedAt: number
  readonly writes: Semaphore.Semaphore
}

class DiscoverCatalog extends Context.Service<DiscoverCatalog, Effect.Effect<void, unknown>>()("antigravity-acp/DiscoverCatalog") {}

// Only concurrent lookups share work. Persisted updatedAt controls freshness across reloads.
const discoveries = Effect.runSync(Cache.make({
  lookup: (_: CatalogCache) => Effect.flatten(DiscoverCatalog),
  requireServicesAt: "lookup",
  capacity: Infinity,
  timeToLive: 0,
}))

const catalogs = new Map<string, CatalogCache>()

export function resetSharedCatalogForTests(): void {
  catalogs.clear()
}

function catalogFor(identity: string) {
  const cached = catalogs.get(identity)
  if (cached) return cached
  const cache: CatalogCache = { updatedAt: 0, revision: 0, writes: Semaphore.makeUnsafe(1) }
  catalogs.set(identity, cache)
  return cache
}

const decodeCatalog = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  updatedAt: Schema.Finite,
  models: Schema.NonEmptyArray(Schema.Struct({
    id: Schema.NonEmptyString,
    name: Schema.String,
    defaultAcpModelId: Schema.NonEmptyString,
    family: Schema.optional(Schema.String),
    contextLimit: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
    deprecated: Schema.optional(Schema.Boolean),
    variants: Schema.Array(Schema.Struct({
      id: Schema.String,
      acpModelId: Schema.String,
      thoughtLevel: Schema.optional(Schema.String),
    })),
  })),
})))

function mergeCatalog(live: readonly AcpDiscoveredModel[], previous: readonly AcpDiscoveredModel[] = []) {
  const missing = new Map(previous.map(model => [model.id, model]))
  const active = live.map(model => {
    const contextLimit = model.contextLimit ?? missing.get(model.id)?.contextLimit
    missing.delete(model.id)
    return { ...model, family: model.family || model.id, contextLimit }
  })
  return [...active, ...Array.from(missing.values(), model => ({ ...model, deprecated: true }))]
}

function catalogSignature(models: readonly AcpDiscoveredModel[]): string {
  return JSON.stringify(models.map((m) => [m.id, m.name, m.family, m.defaultAcpModelId, m.variants, m.contextLimit, m.deprecated]))
}

const USAGE_FIELDS = [
  "inputTokens",
  "cachedReadTokens",
  "cachedWriteTokens",
  "outputTokens",
  "thoughtTokens",
] as const

type UsageField = (typeof USAGE_FIELDS)[number]

function normalizeUsage(raw?: AcpPromptResult["usage"]): Partial<Record<UsageField, number>> {
  const asNum = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
  return {
    inputTokens: asNum(raw?.inputTokens) ?? asNum(raw?.input_tokens),
    cachedReadTokens: asNum(raw?.cachedReadTokens) ?? asNum(raw?.cached_read_tokens),
    cachedWriteTokens: asNum(raw?.cachedWriteTokens) ?? asNum(raw?.cached_write_tokens),
    outputTokens: asNum(raw?.outputTokens) ?? asNum(raw?.output_tokens),
    thoughtTokens: asNum(raw?.thoughtTokens) ?? asNum(raw?.thought_tokens),
  }
}

function usageDelta(
  currentRaw?: AcpPromptResult["usage"],
  previousRaw?: AcpPromptResult["usage"],
): Partial<Record<UsageField, number>> | undefined {
  if (!currentRaw) return undefined
  const current = normalizeUsage(currentRaw)
  const previous = normalizeUsage(previousRaw)
  const out: Partial<Record<UsageField, number>> = {}
  let hasAny = false
  let hasPositive = false
  for (const key of USAGE_FIELDS) {
    const n = current[key]
    if (n === undefined || !Number.isSafeInteger(n)) continue
    hasAny = true
    const diff = Math.max(0, n - (previous[key] ?? 0))
    out[key] = diff
    if (diff > 0) hasPositive = true
  }
  return hasAny && hasPositive ? out : undefined
}

function buildUsage(raw?: AcpPromptResult["usage"]): LanguageModelV3Usage {
  const { inputTokens: rawInput, cachedReadTokens: cacheRead, cachedWriteTokens: cacheWrite, outputTokens: rawOutput, thoughtTokens: rawReasoning } = normalizeUsage(raw)
  const reasoning = rawReasoning !== undefined && rawOutput !== undefined ? Math.min(rawReasoning, rawOutput) : rawReasoning
  const noCache = rawInput
  const inputTotal = rawInput === undefined && cacheRead === undefined && cacheWrite === undefined
    ? undefined : (rawInput ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
  const outputTotal = rawOutput
  const text =
    outputTotal !== undefined ? Math.max(0, outputTotal - (reasoning ?? 0)) : undefined
  return {
    inputTokens: {
      total: inputTotal,
      noCache,
      cacheRead,
      cacheWrite,
    },
    outputTokens: {
      total: outputTotal,
      text,
      reasoning,
    },
  }
}

function combinePrompts([previous, next]: [AcpPromptResult, AcpPromptResult]): AcpPromptResult {
  if (!previous.usage || !next.usage) return { ...next, usage: undefined }
  const usage: Record<string, number | undefined> = { ...next.usage }
  for (const [key, prev] of Object.entries(previous.usage)) {
    const curr = usage[key]
    if (typeof prev === "number" && Number.isFinite(prev)) {
      usage[key] = (typeof curr === "number" && Number.isFinite(curr) ? curr : 0) + prev
    }
  }
  return { ...next, usage }
}

function stepDelta(turn: ActiveTurn) {
  if (!turn.stepPending || !turn.stepUsage) return
  return usageDelta(turn.stepUsage, turn.reportedUsage)
}

function turnUsage(turn: ActiveTurn, isFinal: boolean) {
  const inTurnUsageMode = Boolean(turn.hasTurnUsage || turn.stepUsage || turn.reportedUsage || turn.emittedUsage)
  const usage = inTurnUsageMode
    ? isFinal && turn.promptResult?.usage
      ? buildUsage(usageDelta(turn.promptResult.usage, turn.emittedUsage))
      : buildUsage(stepDelta(turn))
    : turn.stepPending
      ? buildUsage({ inputTokens: turn.contextTokens })
      : buildUsage()
  const billing = turn.promptResult?.usage ?? turn.lastBilledUsage ?? turn.stepUsage
  return {
    usage,
    billing: {
      ...(billing && { billedUsage: { ...billing } }),
      ...(turn.contextTokens && turn.contextSize && { context: { used: turn.contextTokens, size: turn.contextSize } }),
    },
  }
}

const MCP_TOOL_PREFIX = `mcp_${OPENCODE_MCP_SERVER_NAME}_`
const MCP_NAME_LIMIT = 64 - MCP_TOOL_PREFIX.length
const GENERATED_MCP_PREFIX = "_tool_"

function mcpToolName(original: string, generatedNames: Map<string, string>): string | undefined {
  // Keep literal names out of the generated namespace even when a tool is absent from the current catalog.
  if (original.length <= MCP_NAME_LIMIT && /^[a-zA-Z0-9_-]+$/.test(original) &&
      !original.startsWith(GENERATED_MCP_PREFIX)) return original

  const hash = createHash("sha256").update(original, "utf16le").digest("base64url").slice(0, 22)
  const stem = original.replace(/[^a-zA-Z0-9_-]/g, "_")
    .slice(0, MCP_NAME_LIMIT - GENERATED_MCP_PREFIX.length - hash.length - 1)
  const name = `${GENERATED_MCP_PREFIX}${stem}_${hash}`
  // A retired alias still belongs to its original tool until the session is removed.
  const owner = generatedNames.get(name)
  if (owner !== undefined && owner !== original) return undefined
  generatedNames.set(name, original)
  return name
}

function enrichMcpToolDescription(toolName: string, rawDescription: string): string {
  const base = rawDescription.trim() || `OpenCode tool: ${toolName}`
  if (toolName === "execute") return `${base}\n\n${CODE_MODE_ROUTING}`
  return base
}

function buildDescriptors(
  tools: Record<string, { readonly description: string; readonly input: any }>,
  generatedNames: Map<string, string>,
): { mcpDescriptors: McpToolDescriptor[]; mcpSafeToOriginal: Map<string, string> } {
  const mcpSafeToOriginal = new Map<string, string>()
  const mcpDescriptors: McpToolDescriptor[] = []

  for (const [toolName, info] of Object.entries(tools)) {
    if (toolName === ACP_PROVIDER_ID) continue
    const safeName = mcpToolName(toolName, generatedNames)
    if (safeName === undefined) continue
    mcpSafeToOriginal.set(safeName, toolName)
    mcpDescriptors.push({
      name: safeName,
      description: enrichMcpToolDescription(toolName, info.description || ""),
      inputSchema: info.input,
    })
  }
  return { mcpDescriptors, mcpSafeToOriginal }
}

function hasMultipleNonSystemMessages(prompt: LanguageModelV3Prompt) {
  let count = 0
  for (const message of prompt) {
    if (message.role === "system") continue
    if (++count === 2) return true
  }
  return false
}

const guidanceSources = ["routing", "catalog", "agents", "workspace", "instructions", "tools"] as const
type SessionGuidance = CodeModeGuidance & { readonly workspace?: string }

function workspaceGuidance(cwd: string, isolated: boolean) {
  if (!cwd || UNSAFE_INTERNAL_SIGNATURE.test(cwd)) return
  return `OpenCode default working directory: ${JSON.stringify(cwd)}.` +
    (isolated ? " Ignore the agy worker's temporary directory." : "")
}

function sessionGuidance(s: BridgeSession, proc: AcpProcess, guidance?: CodeModeGuidance): SessionGuidance | undefined {
  if (s.codeModeEnabled && guidance) return { ...guidance, workspace: workspaceGuidance(s.cwd, proc.isolated) }
}

function initialGuidance(guidance?: SessionGuidance) {
  return guidance && guidanceSources.map(source => guidance[source]).filter(Boolean).join("\n\n")
}

function appendKeyFor(proc: AcpProcess, guidance?: SessionGuidance): string | undefined {
  if (!guidance || !proc.systemPromptAppendMode) return undefined
  return ["sources-v1", ...guidanceSources.map(source =>
    guidance[source] ? createHash("sha256").update(guidance[source]).digest("hex") : "",
  )].join(":")
}

function guidanceDelta(previous: string | undefined, current: string, guidance: SessionGuidance, proc: AcpProcess) {
  const before = previous?.split(":")
  if (before?.[0] !== "sources-v1") {
    // Older installations stored only a digest of the joined text.
    const legacy = createHash("sha256").update(proc.systemPromptAppendMode!).update("\0").update(initialGuidance(guidance)!).digest("hex")
    if (legacy === previous) return []
  }
  const after = current.split(":")
  return guidanceSources.flatMap((source, index) => {
    if ((before?.[index + 1] ?? "") === after[index + 1]) return []
    const text = guidance[source]
    const label = source === "instructions" ? "instructions" : `${source} instructions`
    return [text ? `Updated OpenCode ${label}:\n\n${text}` : `The previous OpenCode ${label} no longer apply.`]
  })
}

function isOpenCodeRelayCall(aliases: ReadonlySet<string> | ReadonlyMap<string, string> | undefined, name: string, title: string | undefined, input: unknown): boolean {
  if (!aliases) return false
  if (name.startsWith(MCP_TOOL_PREFIX)) return aliases.has(name.slice(MCP_TOOL_PREFIX.length))
  if (!input || typeof input !== "object" || !("ServerName" in input) || input.ServerName !== OPENCODE_MCP_SERVER_NAME ||
      !("ToolName" in input) || typeof input.ToolName !== "string") return false
  const target = input.ToolName
  const alias = !aliases.has(target) && target.startsWith(MCP_TOOL_PREFIX)
    ? target.slice(MCP_TOOL_PREFIX.length)
    : target
  const proxyTitle = title?.replace(/\?$/, "")
  const isProxy = name === "call_mcp_tool" ||
    (name === "execute" && (proxyTitle === `MCP Tool ${target}` || proxyTitle === `MCP Tool ${alias}`))
  return isProxy && aliases.has(alias)
}

function hasRunningBackgroundCommand(s: BridgeSession): boolean {
  const background = s.backgroundCommands
  return !!background && background.sessionId === s.acpSessionId && background.calls.size > 0
}

/**
 * Signature of the MCP tool set that `agy acp` actually sees for a session
 * (`tools/list` is fetched once at session/new and cached per acpSessionId).
 * Pure ACP is a constant; Code Mode fingerprints the live snapshot so a
 * warmed empty-list session or a mid-session tool change is detectable.
 */
function acpToolsSignatureFor(s: BridgeSession, appendKey?: string): string {
  if (!s.codeModeEnabled) return "pure"
  const snap = s.contextSnapshot
  return `code:${OPENCODE_MCP_SERVER_NAME}:${snap?.mcpSchemaSignature ?? "__missing__"}${appendKey ? "\0append" : ""}`
}

function pendingRelayDigest(s: BridgeSession, nativeId: string, appendKey: string | undefined, prompt: LanguageModelV3Prompt) {
  const history = historyDigest(s.cwd, true, prompt, s.contextSnapshot?.agent)
  return createHash("sha256").update(JSON.stringify([
    nativeId, s.mode, appendKey, acpToolsSignatureFor(s, appendKey), history,
  ])).digest("hex")
}

async function selectModel(proc: AcpProcess, sessionId: string, target: ReturnType<typeof resolveAcpModelTarget>) {
  let fallback = !proc.setModel
  if (!fallback) {
    try {
      await proc.setModel(sessionId, target.acpModelId)
    } catch (error) {
      const code = (error as { acpCode?: number }).acpCode
      if ((code !== -32601 && code !== -32602) || acpFailure(error)) throw error
      fallback = true
    }
  }
  if (fallback) await proc.setConfigOption(sessionId, "model", target.baseModelId)
  if (!target.thoughtLevel || (!fallback && !proc.hasThoughtLevel)) return
  const result = await proc.setConfigOption(sessionId, "thought_level", target.thoughtLevel)
  const options: { id: string; currentValue: string }[] = result?.configOptions ?? []
  const model = options.find(o => o.id === "model")?.currentValue
  const level = options.find(o => o.id === "thought_level")?.currentValue
  if ((proc.hasThoughtLevel && !level) || (level && level !== target.thoughtLevel) || (model && model !== target.baseModelId && model !== target.acpModelId)) {
    throw new Error(`agy selected ${model}/${level} instead of ${target.acpModelId}. Refresh models with /agy-reload.`)
  }
}

function isTerminalToolStatus(status?: string): boolean {
  return status === "completed" || status === "failed" || status === "error" || status === "cancelled"
}

function extractToolContentText(update: AcpSessionUpdate): unknown {
  if (update.rawOutput !== undefined) return update.rawOutput
  if (Array.isArray(update.content)) {
    const texts: string[] = []
    for (const block of update.content as any[]) {
      if (block?.type === "text" && typeof block.text === "string") texts.push(block.text)
      else if (block?.content?.type === "text" && typeof block.content.text === "string") {
        texts.push(block.content.text)
      } else {
        texts.push(JSON.stringify(block))
      }
    }
    if (texts.length > 0) return texts.join("\n")
  }
  return { status: update.status ?? "completed", title: update.title }
}

const bridgeTasks = Effect.gen(function* () {
  const pending = yield* FiberSet.make<void, unknown>()
  const warming = yield* FiberHandle.make<void, never>()
  const timers = yield* FiberMap.make<BridgeSession | ActiveTurn | PendingMcpCall, void, never>()
  return {
    run: yield* FiberSet.runtime(pending)(),
    drain: FiberSet.awaitEmpty(pending),
    notify: yield* FiberSet.makeRuntime(),
    warm: yield* FiberHandle.runtime(warming)(),
    awaitWarm: FiberHandle.awaitEmpty(warming),
    schedule: yield* FiberMap.runtime(timers)(),
    scheduled: (turn: ActiveTurn) => FiberMap.hasUnsafe(timers, turn),
    cancel: (owner: BridgeSession | ActiveTurn | PendingMcpCall) => {
      const pending = FiberMap.getUnsafe(timers, owner)
      if (Option.isSome(pending)) pending.value.interruptUnsafe()
    },
  }
})

export class SessionBridgeManager {
  readonly mcpRelay: McpRelayServer
  private sessions = new Map<string, BridgeSession>()
  private readonly identity = acpIdentity()
  private readonly cache = catalogFor(this.identity)
  private readonly catalogKey = `antigravity-acp:model-catalog:v2:${this.identity}`
  private catalog: readonly AcpDiscoveredModel[] = FALLBACK_MODELS
  private onStateChanged?: (sessionID: string) => void
  private onCatalogChanged?: () => void
  private discoverModelsFn: (cwd: string) => Promise<readonly AcpDiscoveredModel[]>
  private createProcFn: (options: AcpProcessOptions) => AcpProcess | Promise<AcpProcess>
  private cooldownsByBucket = new Map<CooldownBucket, { until: number; reason: string }>()
  private readonly scope = Scope.makeUnsafe()
  private readonly tasks: Effect.Success<typeof bridgeTasks>
  private disposed = false
  private activeProcs = new Set<AcpProcess>()
  private intentionallyDisposed = new WeakSet<AcpProcess>()
  private warmSpare?: WarmSpare
  /**
   * OpenCode session IDs whose proc was installed by a background warm and
   * which have not run a real turn yet (LRU order, oldest first). Bounded by
   * MAX_IDLE_WARMED_SESSIONS so clicking across sessions can't accumulate
   * unbounded idle `agy acp` children.
   */
  private warmedIdleSessions: string[] = []
  private readonly readPreamble: typeof readAcpPreamble

  constructor(
    private readonly ctx: Plugin.Context,
    private readonly defaultCwd: string,
    onStateChanged?: (sessionID: string) => void,
    options?: {
      readonly clock?: Clock.Clock
      readonly onCatalogChanged?: () => void
      readonly discoverModels?: (cwd: string) => Promise<readonly AcpDiscoveredModel[]>
      /** Injectable proc factory for tests; defaults to real `AcpProcess`. */
      readonly createProc?: (options: AcpProcessOptions) => AcpProcess
      readonly readPreamble?: typeof readAcpPreamble
    },
  ) {
    const tasks = bridgeTasks.pipe(Scope.provide(this.scope))
    this.tasks = Effect.runSync(options?.clock ? Effect.provideService(tasks, Clock.Clock, options.clock) : tasks)
    this.onStateChanged = onStateChanged
    this.onCatalogChanged = options?.onCatalogChanged
    this.discoverModelsFn = options?.discoverModels ?? discoverAcpModels
    this.createProcFn = options?.createProc ?? AcpProcess.start
    this.readPreamble = options?.readPreamble ?? readAcpPreamble
    this.adoptCatalog()
    this.mcpRelay = new McpRelayServer({
      getTools: (sessionID) => {
        const s = this.sessions.get(sessionID)
        return s?.contextSnapshot?.mcpDescriptors ?? []
      },
      callTool: (sessionID, toolName, args, signal) =>
        this.handleIncomingMcpCall(sessionID, toolName, args, signal),
    })
  }

  async start(): Promise<void> {
    if (this.disposed) return
    // Lazy: only start the loopback relay when at least one session has
    // Code Mode enabled. Pure ACP opt-out sessions never need it.
    for (const s of this.sessions.values()) {
      if (s.codeModeEnabled) {
        await this.mcpRelay.start()
        return
      }
    }
  }

  getModels(): readonly AcpDiscoveredModel[] {
    return this.catalog
  }

  private adoptCatalog() {
    const models = this.cache.models
    if (!models || models === this.catalog) return false
    const changed = catalogSignature(models) !== catalogSignature(this.catalog)
    this.catalog = models
    return changed
  }

  async loadCachedModels() {
    const cache = this.cache
    if (!cache.models) {
      const raw = await Effect.runPromise(this.ctx.storage.get(this.catalogKey).pipe(Effect.orElseSucceed(() => undefined)))
      const decoded = decodeCatalog(raw)
      if (!cache.models && Option.isSome(decoded)) {
        cache.models = decoded.value.models
        cache.updatedAt = decoded.value.updatedAt
      }
    }
    return { stale: Date.now() - cache.updatedAt > MODEL_CATALOG_TTL_MS, changed: this.adoptCatalog() }
  }

  private saveCatalog(models: readonly AcpDiscoveredModel[], refreshedAt?: number) {
    const cache = this.cache
    cache.models = models
    if (refreshedAt !== undefined) {
      cache.revision++
      cache.updatedAt = refreshedAt
    }
    const updatedAt = cache.updatedAt
    const write = Effect.suspend(() => this.ctx.storage.set(this.catalogKey, JSON.stringify({ updatedAt, models })))
    return this.tasks.run(cache.writes.withPermit(write).pipe(
      Effect.catchCause(() => Effect.logWarning("Could not persist Antigravity model catalog")),
    ))
  }

  async refreshModels(options?: { readonly force?: boolean }) {
    this.checkIdentity()
    const cache = this.cache
    if (options?.force || !cache.models || Date.now() - cache.updatedAt > MODEL_CATALOG_TTL_MS) {
      await this.loadPersistedCooldown()
      if (this.disposed) throw new PluginDisposedError()
      if (this.isCircuitOpen()) throw new DiscoveryCooldown()
      const revision = cache.revision
      const lookup = Effect.tryPromise({
        try: () => this.discoverModelsFn(this.defaultCwd),
        catch: cause => cause,
      }).pipe(Effect.flatMap(live => {
        if (!live.length || cache.revision !== revision) return Effect.void
        return Fiber.join(this.saveCatalog(mergeCatalog(live, cache.models), Date.now()))
      }))
      const discovery = Cache.get(discoveries, cache).pipe(
        Effect.provideService(DiscoverCatalog, lookup),
        Effect.tapError(error => Effect.sync(() => this.recordStartupFailure(error))),
      )
      await Effect.runPromise(Fiber.join(this.tasks.run(discovery)))
    }
    const changed = this.adoptCatalog()
    return { models: this.catalog, changed }
  }

  private checkIdentity() {
    if (this.identity !== acpIdentity()) throw new Error("Antigravity authentication settings changed. Reload the plugin before continuing.")
  }

  async refreshModelsInBackground(): Promise<boolean> {
    try {
      const { changed } = await this.refreshModels()
      if (!this.disposed && changed) {
        this.onCatalogChanged?.()
      }
      return changed
    } catch {
      return false
    }
  }

  captureToolResults(sessionID: string, messages: SessionContext["messages"]): void {
    const turn = this.sessions.get(sessionID)?.activeTurn
    if (!turn?.dispatchedCallIds.size) {
      // A reload loses the pending MCP promises. Capture cancellation before the SDK flattens errors to text.
      for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i]
        if (message.role === "assistant") break
        if (message.role !== "tool") continue
        for (const part of message.content) {
          if (part.type === "tool-result" && part.id.startsWith("oc_relay_") &&
              part.result.type === "error" && isToolAbort(part.result.value)) {
            this.getOrCreateSession(sessionID).abortedRelayId = part.id
            return
          }
        }
      }
      return
    }
    // OpenCode lowers errors to text and groups image attachments after the tool
    // message. At this boundary both still belong to their original call ID.
    for (const message of messages) {
      if (message.role !== "tool" && message.role !== "assistant") continue
      for (const part of message.content) {
        if (part.type !== "tool-result") continue
        if (part.result.type === "error" && turn.dispatchedCallIds.has(part.id) && isToolAbort(part.result.value)) {
          turn.hostAborted = true
        }
        const call = turn.pendingMcpCalls.get(part.id)
        if (!call) continue
        if (part.result.type === "error") call.hostError = true
        if (part.result.type === "content" && part.result.value.some(item => item.type === "file")) {
          call.hostContent = part.result.value.map(item =>
            item.type === "file" ? mcpFileContent(item.mime, item.uri, item.name) : item,
          )
        }
      }
    }
  }

  hasSession(sessionID: string): boolean {
    return this.sessions.has(sessionID)
  }

  private readonly readCooldowns = Effect.forEach(
    [undefined, ...COOLDOWN_BUCKETS],
    bucket => {
      const key = bucket ? `${COOLDOWN_STORAGE_KEY}:${bucket}` : COOLDOWN_STORAGE_KEY
      return this.ctx.storage.get(key).pipe(Effect.map(raw => {
        const entry = decodeCooldown(raw)
        if (Option.isNone(entry)) return
        const { until, reason } = entry.value
        const target = bucket ?? "global"
        if (until > Date.now() && until > (this.cooldownsByBucket.get(target)?.until ?? 0)) {
          this.cooldownsByBucket.set(target, { until, reason: reason ?? "upstream error" })
        }
      }))
    },
    { discard: true },
  )

  private loadingCooldowns?: Promise<void>

  private loadPersistedCooldown() {
    return this.loadingCooldowns ??= Effect.runPromise(cooldownStorage.withPermit(this.readCooldowns))
      .finally(() => { this.loadingCooldowns = undefined })
  }

  private persistCooldownForBucket(bucket: CooldownBucket, until: number, reason: string) {
    const key = `${COOLDOWN_STORAGE_KEY}:${bucket}`
    this.tasks.run(cooldownStorage.withPermit(Effect.gen({ self: this }, function* () {
      const saved = decodeCooldown(yield* this.ctx.storage.get(key))
      if (Option.isSome(saved) && saved.value.until >= until) return
      yield* this.ctx.storage.set(key, { until, reason })
    })).pipe(Effect.catchCause(() => Effect.logError("Could not persist Antigravity cooldown", { bucket }))))
  }

  private tripCircuitBreaker(
    reason: string,
    bucket: CooldownBucket = "global",
    retryAfter = 0,
  ): { until: number; reason: string } {
    const until = Math.max(Date.now() + Math.max(60, retryAfter) * 1000, this.cooldownsByBucket.get(bucket)?.until ?? 0)
    const trimmed = reason.trim().slice(0, 180)
    this.cooldownsByBucket.set(bucket, { until, reason: trimmed })
    this.persistCooldownForBucket(bucket, until, trimmed)
    return { until, reason: trimmed }
  }

  private cooldownForModel(modelID?: string) {
    const now = Date.now()
    const global = this.cooldownsByBucket.get("global")
    if (global && global.until > now) return global
    if (modelID === undefined) return
    const pool = this.cooldownsByBucket.get(quotaBucketForModel(modelID))
    if (pool && pool.until > now) return pool
  }

  private cooldownResponse(modelID: string) {
    const cooldown = this.cooldownForModel(modelID)
    if (!cooldown) return
    const seconds = Math.ceil((cooldown.until - Date.now()) / 1000)
    return {
      stream: this.createImmediateTextStream(
        `Antigravity ACP cooldown active (${seconds}s remaining) after upstream API error (${cooldown.reason}) to protect your account from retry loops.`,
        "circuit_open",
      ),
    }
  }

  private getOrCreateSession(sessionID: string): BridgeSession {
    let s = this.sessions.get(sessionID)
    if (!s) {
      s = {
        sessionID,
        cwd: this.defaultCwd,
        mode: "auto",
        codeModeEnabled: true,
        generatedMcpNames: new Map(),
        lastError: null,
        lifecycle: Semaphore.makeUnsafe(1),
        foregroundLock: Semaphore.makeUnsafe(1),
        startGeneration: 0,
        foregroundReserved: false,
      }
      this.sessions.set(sessionID, s)
    }
    return s
  }

  updateContextSnapshot(
    sessionID: string,
    input: {
      readonly systemText: string
      readonly agent: string
      readonly tools: Record<string, { readonly description: string; readonly input: any }>
    },
  ): void {
    const s = this.getOrCreateSession(sessionID)
    // Fingerprint keys AND descriptions AND schemas: a same-keyed tool whose
    // description or input schema changed must rebuild the descriptors.
    const toolEntries = Object.entries(input.tools).map(([name, info]) => {
      let schema: string
      try {
        const stringified = JSON.stringify(info.input ?? null)
        schema = typeof stringified === "string" ? stringified : String(typeof info.input)
      } catch {
        schema = String(typeof info.input)
      }
      return { name, desc: info.description ?? "", schema }
    })
    const toolSignature = toolEntries
      .map(({ name, desc, schema }) => `${name}\0${desc}\0${schema}`)
      .sort()
      .join("\0")
    // Description-only churn (skills/catalog prose edits) rebuilds mcpDescriptors for future
    // sessions without tearing down a live session's warm 200K cache.
    const mcpSchemaSignature = toolEntries
      .map(({ name, schema }) => `${name}\0${schema}`)
      .sort()
      .join("\0")
    const prev = s.contextSnapshot
    if (
      prev &&
      prev.systemText === input.systemText &&
      prev.agent === input.agent &&
      prev.toolSignature === toolSignature
    ) {
      return
    }
    const { mcpDescriptors, mcpSafeToOriginal } = s.codeModeEnabled
      ? buildDescriptors(input.tools, s.generatedMcpNames)
      : { mcpDescriptors: [], mcpSafeToOriginal: new Map<string, string>() }
    // Late ACP notifications may refer to earlier tools. Only the current snapshot grants access.
    if (s.activeTurn) for (const alias of mcpSafeToOriginal.keys()) s.activeTurn.relayAliases.add(alias)
    s.contextSnapshot = {
      systemText: input.systemText,
      agent: input.agent,
      toolSignature,
      mcpSchemaSignature,
      tools: input.tools,
      mcpDescriptors,
      mcpSafeToOriginal,
    }
  }

  isCircuitOpen(): boolean {
    const now = Date.now()
    for (const rec of this.cooldownsByBucket.values()) {
      if (rec.until > now) return true
    }
    return false
  }

  /** An unsaved tab can only warm an authenticated process. The first real turn binds its session and tools. */
  async warmSession(sessionID?: string): Promise<SessionPublicState> {
    if (this.disposed) return this.getState(sessionID ?? "")
    this.checkIdentity()
    await this.loadPersistedCooldown()
    if (this.disposed || this.isCircuitOpen()) return this.getState(sessionID ?? "")
    if (sessionID && sessionID.length > 0) {
      const s = this.getOrCreateSession(sessionID)
      if (!s.proc && !s.starting && (typeof await this.runStorageGet(sessionID) === "object" ||
        await Effect.runPromise(this.ctx.storage.get(HISTORY_PREFIX + sessionID).pipe(Effect.orElseSucceed(() => undefined))))) {
        // Only a foreground request can establish compatibility with a stored append.
        return this.getState(sessionID)
      }
      if (!s.proc && !s.starting) {
        this.tasks.run(Effect.tryPromise({
          try: async () => {
            await this.ensureAcpSession(s, { warm: true })
            await this.trackWarmedIdle(sessionID)
          },
          catch: cause => cause,
        }).pipe(Effect.catch(error => Effect.sync(() => this.recordStartupFailure(error)))))
      }
      return this.getState(sessionID)
    }
    this.tasks.warm(Effect.tryPromise(() => this.ensureWarmSpare()).pipe(Effect.ignore), { onlyIfMissing: true })
    return this.getState("")
  }

  private recordStartupFailure(error: unknown) {
    const failure = acpFailure(error instanceof AcpResumeFailedError ? error.cause : error)
    if (failure) this.recordFailure(failure, "")
  }

  private async ensureWarmSpare(): Promise<void> {
    if (this.disposed) return
    const existing = this.warmSpare
    if (existing && !existing.proc.isClosed) return
    if (existing) this.warmSpare = undefined
    const holder: { owner?: BridgeSession } = {}
    const proc = await this.createProcFn({
      agent: "opencode-acp",
      cwd: this.defaultCwd,
      dangerouslySkipPermissions: false,
      onUpdate: (sid, update) => {
        if (holder.owner) this.handleAcpUpdate(holder.owner, update, sid)
      },
      onPermissionRequest: (params) =>
        holder.owner
          ? this.handlePermissionRequest(holder.owner, params)
          : Promise.resolve({ outcome: "cancelled" as const }),
      onElicitation: (params) =>
        holder.owner
          ? this.handleElicitation(holder.owner, params)
          : Promise.resolve({ action: "decline" as const }),
      onExit: (code, signal) => {
        this.activeProcs.delete(proc)
        const owner = holder.owner
        if (owner && owner.proc === proc) {
          // Claimed and installed: standard session cleanup. Otherwise the
          // spare was superseded before install — just drop the slot.
          this.handleProcExit(owner, proc, code, signal)
        } else if (this.warmSpare?.proc === proc) {
          this.warmSpare = undefined
        }
      },
    })
    this.activeProcs.add(proc)
    try {
      await proc.initialize()
      if (this.disposed) throw new PluginDisposedError()
      await proc.authenticate()
      if (this.disposed) throw new PluginDisposedError()
      if (proc.isClosed) throw new Error("warmed agy acp closed before use")
      this.warmSpare = { proc, cwd: this.defaultCwd, holder }
    } catch (error) {
      this.recordStartupFailure(error)
      this.activeProcs.delete(proc)
      try {
        await proc.dispose()
      } catch {}
      if (this.warmSpare?.proc === proc) this.warmSpare = undefined
    }
  }

  private async trackWarmedIdle(sessionID: string): Promise<void> {
    if (this.disposed) return
    const s = this.sessions.get(sessionID)
    // Only genuinely idle warmed sessions count: an in-flight start, a live
    // turn, a foreground reservation, a dead proc, or a torn-down session
    // means there's nothing to bound.
    if (!s || hasRunningBackgroundCommand(s) || s.foregroundReserved || !s.proc || s.proc.isClosed || s.activeTurn || s.starting || !s.acpSessionId) return
    this.untrackWarmedIdle(sessionID)
    this.warmedIdleSessions.push(sessionID)
    while (this.warmedIdleSessions.length > MAX_IDLE_WARMED_SESSIONS) {
      const victim = this.warmedIdleSessions.map(id => this.sessions.get(id)).find(s => s && !s.settlingPrompt && this.canRetire(s))
      if (!victim) break
      await this.retire(victim)
    }
  }

  async handleIdle(sessionID: string, hasBackground: boolean): Promise<void> {
    const s = this.sessions.get(sessionID)
    if (!s) return
    this.tasks.cancel(s)
    s.hostBackground = hasBackground
    if (!this.canRetire(s)) return
    const settling = s.settlingPrompt
    const proc = s.proc
    if (s.isChild && !settling) return this.retire(s)
    this.tasks.schedule(s, Effect.gen({ self: this }, function* () {
      const hung = settling && (yield* promptTimedOut(settling))
      if (s.proc !== proc || !this.canRetire(s)) return
      if (hung && s.settlingPrompt === settling) s.settlingPrompt = undefined
      if (s.settlingPrompt) return
      if (!hung && !s.isChild) yield* Effect.sleep("5 minutes")
      if (s.proc === proc) yield* Effect.promise(() => this.retire(s))
    }))
  }

  async executionEnded(sessionID: string, created: number, reason?: string): Promise<void> {
    const s = this.sessions.get(sessionID)
    const turn = s?.activeTurn
    if (!s || !turn || created < turn.startedAt) return
    if (!reason && (turn.controller || !turn.dispatchedCallIds.size)) return
    const proc = s.proc
    await this.handleInterrupt(sessionID, reason ?? "OpenCode execution ended")
    if (s.proc === proc && this.canRetire(s)) return this.handleIdle(sessionID, false)
  }

  private canRetire(s: BridgeSession) {
    return !this.disposed && !!s.proc && !s.activeTurn && !s.foregroundReserved && !s.starting &&
      !s.cleanup && !s.hostBackground && !hasRunningBackgroundCommand(s)
  }

  private async cleanupSession(s: BridgeSession, cleanup: () => Promise<void>) {
    const done = Deferred.makeUnsafe<void>()
    s.cleanup = done
    this.untrackWarmedIdle(s.sessionID)
    try {
      await Effect.runPromise(s.lifecycle.withPermit(Effect.tryPromise({ try: cleanup, catch: cause => cause })))
    } finally {
      if (s.cleanup === done) s.cleanup = undefined
      Deferred.doneUnsafe(done, Exit.void)
    }
  }

  private async retire(s: BridgeSession) {
    const proc = s.proc
    if (!proc || s.settlingPrompt || !this.canRetire(s)) return
    this.intentionallyDisposed.add(proc)
    this.activeProcs.delete(proc)
    s.proc = undefined
    await this.cleanupSession(s, async () => {
      if (!proc.isClosed) await proc.dispose().catch(() => {})
    })
    this.notifyChanged(s.sessionID)
  }

  private untrackWarmedIdle(sessionID: string): void {
    const idx = this.warmedIdleSessions.indexOf(sessionID)
    if (idx !== -1) this.warmedIdleSessions.splice(idx, 1)
  }

  getState(sessionID: string): SessionPublicState {
    const s = this.sessions.get(sessionID)
    return {
      sessionID,
      mode: s?.mode ?? "auto",
      codeModeEnabled: s?.codeModeEnabled ?? true,
      starting: Boolean(s?.starting),
      recovery: s?.acpSessionId ? s.recovery ?? null : null,
      acpSessionId: s?.acpSessionId ?? null,
      connected: Boolean(s?.proc && !s.proc.isClosed && s.acpSessionId),
      busy: Boolean(s?.activeTurn),
      modelCount: this.catalog.length,
      relayedToolCount: s?.contextSnapshot?.mcpDescriptors.length ?? 0,
      lastError: s?.lastError ?? null,
      cooldownUntil: this.cooldownForModel(s?.lastModelId || undefined)?.until ?? null,
    }
  }

  async setMode(sessionID: string, mode: AcpMode): Promise<SessionPublicState> {
    const s = this.getOrCreateSession(sessionID)
    if (s.proc && !s.proc.isClosed && s.acpSessionId) {
      try {
        await s.proc.setMode(s.acpSessionId, mode)
        s.lastError = null
      } catch (err) {
        s.lastError = err instanceof Error ? err.message : String(err)
        this.notifyChanged(sessionID)
        throw err
      }
    }
    s.mode = mode
    this.notifyChanged(sessionID)
    return this.getState(sessionID)
  }

  async setCodeMode(sessionID: string, codeModeEnabled: boolean): Promise<SessionPublicState> {
    const s = this.getOrCreateSession(sessionID)
    s.codeModeEnabled = codeModeEnabled
    if (s.contextSnapshot) {
      const { mcpDescriptors, mcpSafeToOriginal } = codeModeEnabled
        ? buildDescriptors(s.contextSnapshot.tools, s.generatedMcpNames)
        : { mcpDescriptors: [], mcpSafeToOriginal: new Map<string, string>() }
      s.contextSnapshot = {
        ...s.contextSnapshot,
        mcpDescriptors,
        mcpSafeToOriginal,
      }
    }
    // Reset ACP session so agy re-fetches MCP tools/list cleanly on next turn
    await this.resetSession(sessionID)
    return this.getState(sessionID)
  }

  resetSession(sessionID: string): Promise<SessionPublicState> {
    return this.reset(sessionID, "full")
  }

  softResetForHandoff(sessionID: string): Promise<SessionPublicState> {
    return this.reset(sessionID, "handoff")
  }

  private async reset(sessionID: string, kind: "full" | "handoff" | "move") {
    const s = this.sessions.get(sessionID)
    if (s) {
      this.tasks.cancel(s)
      s.startGeneration++
      await this.cleanupSession(s, async () => {
        await this.handleInterrupt(sessionID, kind === "move" ? "Session moved" : kind === "full" ? "Session reset by user" : "Session reset for handoff")
        const hung = kind === "handoff" && s.settlingPrompt && await Effect.runPromise(promptTimedOut(s.settlingPrompt))
        const proc = s.proc
        const acpSid = s.acpSessionId
        s.acpSessionId = undefined
        if (proc && (kind !== "handoff" || hung)) {
          this.intentionallyDisposed.add(proc)
          s.proc = undefined
          try {
            if (acpSid && !hung && !proc.isClosed) await proc.closeSession(acpSid)
          } finally {
            this.activeProcs.delete(proc)
            if (!proc.isClosed) await proc.dispose()
          }
        } else if (proc && !proc.isClosed && acpSid) {
          await proc.closeSession(acpSid).catch(() => {})
        }
        s.acpToolsSignature = undefined
        s.lastModelId = undefined
        s.lastTitleSent = undefined
        s.titleUpdating = undefined
        s.lastError = null
        s.pendingFreshHandoff = undefined
        s.pendingPreambleSessionId = undefined
        s.settlingPrompt = undefined
        // Plugin storage spans Locations. The destination may have already saved its own worker.
        if (kind !== "move") await this.runStorageRemove(sessionID)
      })
    }
    this.notifyChanged(sessionID)
    return this.getState(sessionID)
  }

  async deleteSession(sessionID: string, event: "session.deleted" | "session.moved" = "session.deleted"): Promise<void> {
    await this.reset(sessionID, event === "session.moved" ? "move" : "full")
    const s = this.sessions.get(sessionID)
    if (s && !s.activeTurn && !s.starting && !s.cleanup) {
      this.sessions.delete(sessionID)
    }
    this.notifyChanged(sessionID)
  }

  async handleInterrupt(sessionID: string, reason = "Cancelled"): Promise<void> {
    const s = this.sessions.get(sessionID)
    if (!s?.activeTurn) return
    const turn = s.activeTurn
    s.activeTurn = undefined
    this.rejectPendingCalls(turn, reason)
    const invalidate = turn.history && turn.dispatchedCallIds.size && !s.cleanup
      ? Effect.runPromise(this.ctx.storage.remove(HISTORY_PREFIX + sessionID).pipe(Effect.ignore))
      : turn.saving

    if (!turn.promptSettled && s.proc && !s.proc.isClosed && s.acpSessionId) {
      try {
        await s.proc.cancel(s.acpSessionId)
      } catch {}
    }
    this.finishControllerWithError(turn, new Error(reason))
    await invalidate
    this.notifyChanged(sessionID)
  }

  private recordFailure(failure: AcpFailure, modelID: string) {
    if (failure.statusCode === 400) return
    const bucket = failure.statusCode === 429 && modelID ? quotaBucketForModel(modelID) : "global"
    return this.tripCircuitBreaker(failure.code, bucket, failure.retryAfter)
  }

  private haltTurn(s: BridgeSession, turn: ActiveTurn, failure: AcpFailure) {
    turn.abortedOnApiError = true
    const cooldown = this.recordFailure(failure, s.lastModelId ?? "")
    const error = failure.api
    const proc = s.proc
    if (proc && !proc.isClosed && s.acpSessionId) proc.notifyCancel(s.acpSessionId)
    if (failure.statusCode === 401 || failure.statusCode === 403) {
      if (failure.statusCode === 403) void this.runStorageRemove(s.sessionID)
      s.proc = undefined
      s.acpSessionId = undefined
      s.lastModelId = undefined
      s.settlingPrompt = undefined
      if (proc) {
        this.intentionallyDisposed.add(proc)
        this.activeProcs.delete(proc)
        proc.killImmediate()
      }
    }
    if (failure.rpc || !turn.controller) {
      this.failTurn(s, turn, error)
    } else {
      s.lastError = error.message
      const wait = cooldown ? ` Cooldown until ${new Date(cooldown.until).toLocaleString()}.` : ""
      this.finishTurnCleanStop(s, turn, `Antigravity ACP halted to prevent retries.${wait}\n${error.message}`,
        failure.statusCode === 429 ? "quota_cooldown" : "api_error_halted", true)
    }
    this.notifyChanged(s.sessionID)
  }

  private failTurn(s: BridgeSession, turn: ActiveTurn, error: Error) {
    s.lastError = error.message
    turn.promptError = error
    turn.promptSettled = true
    this.rejectPendingCalls(turn, "Upstream request failed")
    this.closeOpenBlocks(turn)
    this.finishUnconfirmedNativeTools(turn)
    // The host opens the next stream only when the dispatched tool returns.
    if (!turn.controller && turn.dispatchedCallIds.size) return
    this.finishControllerWithError(turn, error)
    if (s.activeTurn === turn) s.activeTurn = undefined
  }

  private rejectPendingCalls(turn: ActiveTurn, text: string) {
    this.tasks.cancel(turn)
    for (const call of turn.pendingMcpCalls.values()) {
      call.abortCleanup?.()
      if (call.resolved) continue
      call.resolved = true
      call.resolve({ content: [{ type: "text", text }], isError: true })
    }
    turn.pendingMcpCalls.clear()
  }

  private finishTurnCleanStop(
    s: BridgeSession,
    turn: ActiveTurn,
    text: string,
    rawFinish: string,
    local = false,
  ): void {
    this.rejectPendingCalls(turn, text)
    this.closeOpenBlocks(turn)
    this.finishUnconfirmedNativeTools(turn)
    const textId = `t_${++turn.partSeq}`
    const meta = local
      ? { providerMetadata: { [ACP_PROVIDER_ID]: { localStatus: true } } }
      : { providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } } }
    this.emitPart(turn, {
      type: "text-start",
      id: textId,
      ...meta,
    })
    this.emitPart(turn, {
      type: "text-delta",
      id: textId,
      delta: text,
    })
    this.emitPart(turn, {
      type: "text-end",
      id: textId,
      ...meta,
    })
    const { usage, billing } = turnUsage(turn, true)
    this.emitPart(turn, {
      type: "finish",
      finishReason: { unified: "stop", raw: rawFinish },
      usage,
      providerMetadata: { [ACP_PROVIDER_ID]: { ...meta.providerMetadata[ACP_PROVIDER_ID], ...billing, usageStatus: billing.billedUsage ? "partial" : "unavailable" } },
    })
    const ctrl = this.detachController(turn)
    try {
      ctrl?.close()
    } catch {}
    if (s.activeTurn === turn) {
      s.activeTurn = undefined
    }
  }

  async disposeAll(): Promise<void> {
    this.disposed = true
    // Let an in-flight spare warm settle, then dispose it so zero orphan procs leak.
    await Effect.runPromise(this.tasks.awaitWarm)
    const spare = this.warmSpare
    if (spare) {
      this.warmSpare = undefined
      this.intentionallyDisposed.add(spare.proc)
      this.activeProcs.delete(spare.proc)
      try {
        await spare.proc.dispose()
      } catch {}
    }
    const snapshot = [...this.sessions.values()]
    const writes = snapshot.map(s => s.activeTurn?.saving)
    for (const s of snapshot) {
      this.tasks.cancel(s)
      if (s.activeTurn) {
        this.finishTurnCleanStop(
          s,
          s.activeTurn,
          "Plugin unloaded during this turn. Send a new message to continue. " +
            (s.activeTurn.promptResult?.usage ? "Reported token usage may be incomplete." : "No token usage report was received for this turn."),
          "plugin_unloaded",
          true,
        )
      }
    }
    const relayStopped = this.mcpRelay.stop().catch(() => {})
    await Promise.all(snapshot.map(s => s.cleanup && Effect.runPromise(Deferred.await(s.cleanup))))
    const disposeJobs: Promise<void>[] = []
    for (const s of snapshot) {
      if (s.proc) {
        const proc = s.proc
        const acpSid = s.acpSessionId
        this.intentionallyDisposed.add(proc)
        s.proc = undefined
        s.acpSessionId = undefined
        if (!proc.isClosed && acpSid) {
          try {
            proc.notifyCancel(acpSid)
          } catch {}
        }
        this.activeProcs.delete(proc)
        disposeJobs.push(
          (async () => {
            try {
              await proc.dispose()
            } catch {}
          })(),
        )
      }
    }
    await Promise.allSettled([...disposeJobs, ...writes])
    const remaining = [...this.activeProcs]
    await Promise.allSettled(
      remaining.map(async (proc) => {
        this.intentionallyDisposed.add(proc)
        try {
          await proc.dispose()
        } catch {}
      }),
    )
    await Promise.all(snapshot.map(s => s.starting && Effect.runPromise(Deferred.await(s.starting).pipe(Effect.ignore))))
    this.activeProcs.clear()
    this.sessions.clear()
    this.warmedIdleSessions.length = 0
    await relayStopped
    await Effect.runPromise(this.tasks.drain.pipe(Effect.ensuring(Scope.close(this.scope, Exit.void))))
  }

  private notifyChanged(sessionID: string): void {
    try {
      this.onStateChanged?.(sessionID)
    } catch {}
  }

  private readHistory(sessionID: string) {
    return Effect.runPromise(this.ctx.storage.get(HISTORY_PREFIX + sessionID).pipe(Effect.orElseSucceed(() => undefined)))
  }

  private async matchPendingRelay(s: BridgeSession, nativeId: string, appendKey: string | undefined, prompt: LanguageModelV3Prompt) {
    const index = pendingRelayStart(prompt)
    if (index === undefined) return
    const saved = await this.readHistory(s.sessionID)
    if (!saved || typeof saved !== "object" || !("pendingTurn" in saved)) return
    const digest = pendingRelayDigest(s, nativeId, appendKey, prompt.slice(0, index + 1))
    if (saved.pendingTurn === digest) return index
  }

  private async matchesHistory(sessionID: string, nativeID: string, cwd: string, codeMode: boolean, prompt?: LanguageModelV3Prompt, agent?: string) {
    if (!prompt) return false
    const start = userBatchStart(prompt)
    if (start === prompt.length || !prompt.some(m => m.role === "assistant") || hasUnseenNonAcpAssistantHistory(prompt)) return false
    const saved = await this.readHistory(sessionID)
    return saved === nativeID + ":" + historyDigest(cwd, codeMode, prompt.slice(0, start), agent)
  }

  private async forkHistory(proc: AcpProcess, source: string | undefined, setup: AcpSessionSetup, codeMode: boolean, prompt?: LanguageModelV3Prompt, agent?: string) {
    if (!source || !proc.supportsFork) return
    const parent = this.sessions.get(source)
    const stored = await this.runStorageGet(source)
    const id = typeof stored === "string" ? stored : stored?.sessionId
    if (!id || !await this.matchesHistory(source, id, setup.cwd, codeMode, prompt, agent)) return
    const changed = () => this.disposed || this.sessions.get(source) !== parent || parent && (
      parent.activeTurn || parent.starting || parent.cleanup || parent.foregroundReserved || hasRunningBackgroundCommand(parent)
      || (parent.acpSessionId && parent.acpSessionId !== id))
    if (changed()) return
    try {
      const fork = await proc.forkSession(id, setup)
      if (await this.matchesHistory(source, id, setup.cwd, codeMode, prompt, agent) && !changed()) return fork
      await proc.closeSession(fork.sessionId)
    } catch (err) {
      if (acpFailure(err) || (!mayFallBackToNewSession(err) && (err as { acpCode?: number }).acpCode !== -32602)) throw err
    }
  }

  private async runStorageGet(sessionID: string) {
    try {
      const val = await Effect.runPromise(this.ctx.storage.get(`${STORAGE_KEY_PREFIX}${sessionID}`))
      if (typeof val === "object" && val && "sessionId" in val && typeof val.sessionId === "string") {
        const appendKey = "appendKey" in val && typeof val.appendKey === "string" ? val.appendKey : undefined
        const scope = "scope" in val && typeof val.scope === "string" ? val.scope : undefined
        if (appendKey || scope) return { sessionId: val.sessionId, appendKey, scope }
      }
      return typeof val === "string" && val.length > 0 ? val : undefined
    } catch {
      return undefined
    }
  }

  private async runStorageSet(s: BridgeSession, acpSessionId: string, appendKey?: string): Promise<void> {
    const record: string | Record<string, string> = !s.codeModeEnabled
      ? { sessionId: acpSessionId, scope: historyDigest(s.cwd, false, []) }
      : appendKey ? { sessionId: acpSessionId, appendKey } : acpSessionId
    try {
      await Effect.runPromise(this.ctx.storage.set(`${STORAGE_KEY_PREFIX}${s.sessionID}`, record))
    } catch {}
  }

  private runStorageRemove(sessionID: string): Promise<void> {
    return Effect.runPromise(Effect.forEach(
      [STORAGE_KEY_PREFIX, CATALOG_CURSOR_KEY_PREFIX, PREAMBLE_STORAGE_KEY_PREFIX, HISTORY_PREFIX],
      (prefix) => this.ctx.storage.remove(`${prefix}${sessionID}`).pipe(Effect.ignore),
      { concurrency: 3, discard: true },
    ))
  }

  private async runPreambleDeliveredGet(sessionID: string): Promise<string | undefined> {
    try {
      const val = await Effect.runPromise(
        this.ctx.storage.get(`${PREAMBLE_STORAGE_KEY_PREFIX}${sessionID}`),
      )
      return typeof val === "string" && val.length > 0 ? val : undefined
    } catch {
      return undefined
    }
  }

  private async runPreambleDeliveredSet(sessionID: string, acpSessionId: string): Promise<void> {
    try {
      await Effect.runPromise(
        this.ctx.storage.set(`${PREAMBLE_STORAGE_KEY_PREFIX}${sessionID}`, acpSessionId),
      )
    } catch {}
  }

  private async settlePreviousPrompt(s: BridgeSession, settling: Promise<void>) {
    const { proc, startGeneration } = s
    if (!await Effect.runPromise(promptTimedOut(settling))) return
    if (!proc || proc.isClosed || s.proc !== proc || s.startGeneration !== startGeneration || s.settlingPrompt !== settling) return

    this.intentionallyDisposed.add(proc)
    this.activeProcs.delete(proc)
    s.proc = undefined
    s.acpSessionId = undefined
    s.lastModelId = undefined
    s.lastError = "Previous Antigravity prompt did not settle in time; started a fresh session."
    // A replacement worker must never resume the wedged session.
    await this.runStorageRemove(s.sessionID)
    try {
      await proc.dispose()
    } catch {}
    if (s.settlingPrompt === settling) s.settlingPrompt = undefined
  }

  private async ensureAcpSession(s: BridgeSession, opts?: StartOptions): Promise<StartedSession> {
    for (;;) {
      if (this.disposed) throw new PluginDisposedError()
      if (s.cleanup) {
        await Effect.runPromise(Deferred.await(s.cleanup))
        continue
      }
      try {
        if (s.starting) {
          await Effect.runPromise(Deferred.await(s.starting))
          continue
        }
        const starting = Deferred.makeUnsafe<void, unknown>()
        s.starting = starting
        const start = Effect.tryPromise({ try: () => this.startSession(s, opts), catch: cause => cause })
        return await Effect.runPromise(s.lifecycle.withPermit(start).pipe(
          Effect.onExit(exit => {
            s.starting = undefined
            return Deferred.done(starting, Exit.asVoid(exit))
          }),
        ))
      } catch (err) {
        if (!(err instanceof StaleAcpStartError) || opts?.warm || this.disposed) throw err
      }
    }
  }

  private sessionMcpServers(s: BridgeSession): AcpMcpServerHttp[] {
    if (!s.codeModeEnabled) return []
    return [{
      type: "http",
      name: OPENCODE_MCP_SERVER_NAME,
      url: this.mcpRelay.urlForSession(s.sessionID),
      headers: this.mcpRelay.authHeaders(s.sessionID),
    }]
  }

  private async startSession(s: BridgeSession, opts?: StartOptions): Promise<StartedSession> {
    if (this.disposed) throw new PluginDisposedError()
    const startGeneration = s.startGeneration
    const throwIfStale = () => {
      if (this.disposed) throw new PluginDisposedError()
      if (s.startGeneration !== startGeneration) throw new StaleAcpStartError()
    }
    if (s.proc && !s.proc.isClosed && s.acpSessionId) {
      // agy caches tools/list per ACP session. Keep the worker when only its tools or instructions changed.
      const proc = s.proc
      const sessionId = s.acpSessionId
      const guidance = sessionGuidance(s, proc, opts?.guidance)
      const appendKey = appendKeyFor(proc, guidance)
      if (hasRunningBackgroundCommand(s) || s.acpToolsSignature === undefined || s.acpToolsSignature === acpToolsSignatureFor(s, appendKey)) {
        return { proc, acpSessionId: sessionId, freshSession: false }
      }
      if (s.codeModeEnabled) await this.mcpRelay.start()
      if (this.disposed) throw new PluginDisposedError()
      const mcpServers = this.sessionMcpServers(s)
      let opened: string | undefined
      try {
        if (!proc.isClosed) await proc.closeSession(sessionId).catch(() => {})
        throwIfStale()
        const res = await proc.newSession({ cwd: s.cwd, mcpServers, systemPromptAppend: initialGuidance(guidance) })
        opened = res?.sessionId
        throwIfStale()
        if (!res?.sessionId) throw new Error("empty sessionId from refreshed ACP session")
        s.acpSessionId = String(res.sessionId)
        s.pendingPreambleSessionId = s.acpSessionId
        s.recovery = "Started a new agy conversation because the session tools or instructions changed."
        s.installedAppendKey = appendKey
        s.acpToolsSignature = acpToolsSignatureFor(s, appendKey)
        s.lastModelId = undefined
        s.lastError = null
        if (s.mode !== "default") await proc.setMode(s.acpSessionId, s.mode)
        await this.runStorageSet(s, s.acpSessionId, appendKey)
        throwIfStale()
        this.notifyChanged(s.sessionID)
        return { proc, acpSessionId: s.acpSessionId, freshSession: true }
      } catch (error) {
        this.intentionallyDisposed.add(proc)
        this.activeProcs.delete(proc)
        s.proc = undefined
        s.acpSessionId = undefined
        s.acpToolsSignature = undefined
        s.lastModelId = undefined
        if (opened && !proc.isClosed) await proc.closeSession(opened).catch(() => {})
        await proc.dispose().catch(() => {})
        throw error
      }
    }

    let resumeFrom: number | undefined
    let freshSession = false
    let parentID: string | undefined
    try {
      const info = await Effect.runPromise(
        this.ctx.session.get({ sessionID: s.sessionID as any }),
      )
      s.isChild = !!info.parentID
      if (info?.fork?.sessionID && info.fork.sessionID !== s.sessionID) parentID = info.fork.sessionID
      const dir = (info as any)?.location?.directory ?? (info as any)?.directory
      if (typeof dir === "string" && dir.length > 0) {
        s.cwd = dir
      }
    } catch {}

    if (this.disposed) throw new PluginDisposedError()
    if (parentID && opts?.warm) throw new StaleAcpStartError()
    const codeModeEnabled = s.codeModeEnabled
    if (codeModeEnabled) await this.mcpRelay.start()
    throwIfStale()
    const mcpServers = this.sessionMcpServers(s)

    let proc: AcpProcess
    let needsInitialization = false
    const spare = this.warmSpare
    if (s.proc && !s.proc.isClosed) {
      proc = s.proc
    } else if (codeModeEnabled && spare && !spare.proc.isClosed && spare.cwd === s.cwd && !spare.holder.owner) {
      this.warmSpare = undefined
      spare.holder.owner = s
      proc = spare.proc
    } else {
      needsInitialization = true
      proc = await this.createProcFn({
        agent: codeModeEnabled ? "opencode-acp" : undefined,
        cwd: s.cwd,
        dangerouslySkipPermissions: false,
        onUpdate: (sid, update) => this.handleAcpUpdate(s, update, sid),
        onPermissionRequest: (params) => this.handlePermissionRequest(s, params),
        onElicitation: (params) => this.handleElicitation(s, params),
        onExit: (code, signal) => {
          this.handleProcExit(s, proc, code, signal)
        },
      })
    }
    this.activeProcs.add(proc)

    try {
      throwIfStale()
      if (needsInitialization) {
        await proc.initialize()
        throwIfStale()
        await proc.authenticate()
        throwIfStale()
      }
      const guidance = sessionGuidance(s, proc, opts?.guidance)
      const appendKey = appendKeyFor(proc, guidance)
      const stored = await this.runStorageGet(s.sessionID)
      const storedId = s.acpSessionId ?? (typeof stored === "string" ? stored : stored?.sessionId)
      const previousKey = s.acpSessionId ? s.installedAppendKey : typeof stored === "object" ? stored.appendKey : undefined
      throwIfStale()
      let res: any
      let resumedSessionId: string | undefined
      if (storedId && codeModeEnabled && proc.restricted && opts?.prompt && !opts.skipFork) {
        resumeFrom = await this.matchPendingRelay(s, storedId, appendKey, opts.prompt)
      }
      if (storedId && Boolean(previousKey) === Boolean(appendKey) &&
        (proc.supportsFork || proc.restricted
          ? resumeFrom !== undefined || await this.matchesHistory(s.sessionID, storedId, s.cwd, codeModeEnabled, opts?.prompt, s.contextSnapshot?.agent)
          : codeModeEnabled || (typeof stored === "object" && stored.scope === historyDigest(s.cwd, false, [])))) {
        throwIfStale()
        try {
          res = await proc.resumeSession({
            sessionId: storedId,
            cwd: s.cwd,
            mcpServers,
          })
          // ACP allows session/resume to succeed with `{}` without echoing the sessionId.
          if (res && typeof res === "object" && !Array.isArray(res)) {
            resumedSessionId =
              typeof res.sessionId === "string" && res.sessionId.length > 0 ? res.sessionId : storedId
          }
        } catch (err) {
          if (!mayFallBackToNewSession(err)) throw new AcpResumeFailedError(err)
          res = undefined
        }
      }

      throwIfStale()
      let inherited = false
      if (!resumedSessionId) {
        resumeFrom = undefined
        const setup = { cwd: s.cwd, mcpServers, systemPromptAppend: initialGuidance(guidance) }
        const fork = !storedId && parentID && !opts?.skipFork ? await this.forkHistory(proc, parentID, setup, codeModeEnabled, opts?.prompt, s.contextSnapshot?.agent) : undefined
        inherited = !!fork
        freshSession = !inherited
        throwIfStale()
        res = fork ?? await proc.newSession(setup)
      }

      const [deliveredPreambleId, cursor] = freshSession
        ? [undefined, undefined]
        : await Promise.all([
            this.runPreambleDeliveredGet(s.sessionID),
            Effect.runPromise(this.ctx.storage.get(`${CATALOG_CURSOR_KEY_PREFIX}${s.sessionID}`).pipe(
              Effect.flatMap(decodeCatalogCursor),
              Effect.orElseSucceed(() => undefined),
            )),
          ])
      throwIfStale()
      s.proc = proc
      s.acpSessionId = resumedSessionId ?? String(res.sessionId)
      s.deliveredCatalogUpdate = cursor?.sessionId === s.acpSessionId ? cursor : undefined
      s.recovery = inherited ? "Forked the parent agy conversation." : !storedId ? undefined : !freshSession ? "Resumed the saved agy conversation."
        : Boolean(previousKey) !== Boolean(appendKey) ? "Started a new agy conversation because the session instructions changed."
        : "Started a new agy conversation because the saved one could not be resumed."
      s.installedAppendKey = freshSession || inherited ? appendKey : previousKey
      s.lastModelId = undefined
      s.acpToolsSignature = acpToolsSignatureFor(s, appendKey)
      if (inherited || (!freshSession && deliveredPreambleId === undefined)) {
        // Pre-upgrade resume: sessions stored before the preamble marker
        // existed have an id but no marker, and already own history — treat
        // the preamble as delivered instead of injecting it mid-conversation.
        s.pendingPreambleSessionId = undefined
        await this.runPreambleDeliveredSet(s.sessionID, s.acpSessionId)
      } else {
        s.pendingPreambleSessionId =
          freshSession || deliveredPreambleId !== s.acpSessionId ? s.acpSessionId : undefined
      }
      s.lastError = null
      // Keep the previous ID until the first real turn restores history, even across a restart.
      if (freshSession && opts?.warm && storedId) {
        s.pendingFreshHandoff = true
      } else {
        await this.runStorageSet(s, s.acpSessionId, s.installedAppendKey)
      }

      if (hasLiveModelCatalog(res)) {
        const live = buildModelCatalog(res)
        if (live.length) {
          void this.saveCatalog(mergeCatalog(live, this.cache.models), Date.now())
          if (this.adoptCatalog() && !this.disposed) this.onCatalogChanged?.()
        }
      }

      if (s.mode !== "default") await proc.setMode(s.acpSessionId, s.mode)
      if (this.disposed) throw new PluginDisposedError()
    } catch (err) {
      this.activeProcs.delete(proc)
      this.intentionallyDisposed.add(proc)
      if (s.proc === proc) {
        s.proc = undefined
        s.acpSessionId = undefined
        s.acpToolsSignature = undefined
      }
      await proc.dispose()
      throw err
    }
    throwIfStale()
    if (!s.proc || !s.acpSessionId) {
      throw new PluginDisposedError()
    }
    this.notifyChanged(s.sessionID)
    return { proc: s.proc, acpSessionId: s.acpSessionId, freshSession, resumeFrom }
  }

  private handleProcExit(
    s: BridgeSession,
    proc: AcpProcess,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    this.activeProcs.delete(proc)
    this.untrackWarmedIdle(s.sessionID)
    if (
      this.disposed ||
      this.intentionallyDisposed.has(proc) ||
      (s.proc && s.proc !== proc)
    ) {
      return
    }
    s.lastError = `agy acp exited (code=${code}, signal=${signal})`
    s.acpSessionId = undefined
    s.acpToolsSignature = undefined
    s.lastModelId = undefined
    s.settlingPrompt = undefined
    s.pendingFreshHandoff = undefined
    if (s.activeTurn && !s.activeTurn.promptError) this.failTurn(s, s.activeTurn, new Error(s.lastError))
    if (s.proc === proc) s.proc = undefined
    this.notifyChanged(s.sessionID)
  }

  private async handlePermissionRequest(
    s: BridgeSession,
    params: AcpPermissionRequestParams,
  ): Promise<AcpPermissionOutcome> {
    if (params.sessionId && params.sessionId !== s.acpSessionId) return { outcome: "cancelled" }
    const opts = params.options ?? []
    const allowOpt =
      opts.find(
        (o) =>
          o.kind === "allow_once" ||
          o.kind === "allow_always" ||
          o.optionId.includes("allow"),
      ) ?? opts[0]
    const denyOpt = opts.find(
      (o) => o.kind === "reject_once" || o.kind === "reject_always" || o.optionId.includes("deny"),
    )

    const toolName = String(params.toolCall?.name ?? params.toolCall?.kind ?? "unknown")
    // Always allow the internal MCP relay inside ACP: OpenCode itself enforces real permissions when running the tool!
    if (isOpenCodeRelayCall(s.contextSnapshot?.mcpSafeToOriginal, toolName, params.toolCall?.title, params.toolCall?.rawInput)) {
      const once = opts.find(o => o.kind === "allow_once")
      return once
        ? { outcome: "selected", optionId: once.optionId }
        : { outcome: "cancelled" }
    }

    if (s.proc?.restricted || (!s.proc && s.codeModeEnabled)) return denyOpt ? { outcome: "selected", optionId: denyOpt.optionId } : { outcome: "cancelled" }
    if (s.mode === "auto") {
      return allowOpt
        ? { outcome: "selected", optionId: allowOpt.optionId }
        : { outcome: "cancelled" }
    }

    const title = String(params.toolCall?.title ?? toolName)
    const resources: string[] = []
    if (Array.isArray(params.toolCall?.locations)) {
      for (const loc of params.toolCall.locations) {
        if (loc?.path) resources.push(loc.path)
      }
    }
    if (resources.length === 0) resources.push(title)

    try {
      await Effect.runPromise(
        this.ctx.permission.assert({
          sessionID: s.sessionID as any,
          agent: (s.contextSnapshot?.agent ?? "build") as any,
          action: `antigravity.${params.toolCall?.kind ?? toolName}`,
          resources,
          metadata: {
            tool: toolName,
            title,
            rawInput: params.toolCall?.rawInput,
          },
        }),
      )
      return allowOpt
        ? { outcome: "selected", optionId: allowOpt.optionId }
        : { outcome: "cancelled" }
    } catch {
      return denyOpt
        ? { outcome: "selected", optionId: denyOpt.optionId }
        : { outcome: "cancelled" }
    }
  }

  private async handleElicitation(
    s: BridgeSession,
    params: AcpElicitationRequestParams,
  ): Promise<AcpElicitationResponse> {
    let bridged
    try {
      bridged = elicitationToQuestions(params)
    } catch (err) {
      this.diag(s, "question bridge: failed to translate elicitation", err)
      return { action: "cancel" }
    }
    if (!bridged) {
      this.diag(s, "question bridge: declined unsupported elicitation form", undefined, {
        mode: params.mode,
      })
      return { action: "decline" }
    }
    const answers = await this.askOpenCodeQuestions(s, bridged.questions, params.toolCallId)
    if (!answers) {
      this.diag(s, "question bridge: question cancelled or unavailable")
      return { action: "cancel" }
    }
    const content = bridged.respond(answers)
    if (!content) {
      this.diag(s, "question bridge: no answers, cancelling elicitation")
      return { action: "cancel" }
    }
    return { action: "accept", content }
  }

  /** Non-fatal diagnostic for the question bridge; never surfaces as an error. */
  private diag(
    s: BridgeSession,
    message: string,
    err?: unknown,
    meta?: Record<string, unknown>,
  ): void {
    const detail = err instanceof Error ? err.message : err === undefined ? undefined : String(err)
    try {
      console.warn(
        `[antigravity-acp:${s.sessionID}] ${message}${detail ? ` (${detail})` : ""}`,
        meta ?? "",
      )
    } catch {}
  }

  /**
   * Asks through OpenCode's native `question` tool by emitting a tool call in
   * the active turn, like a relayed MCP call. Resolves with one answer list per
   * question, or `undefined` when the question is unavailable or dismissed.
   */
  private async askOpenCodeQuestions(
    s: BridgeSession,
    questions: readonly OpenCodeQuestion[],
    toolCallIdHint?: string,
  ): Promise<Array<string[] | undefined> | undefined> {
    const turn = s.activeTurn
    if (!turn || !s.contextSnapshot?.tools[OPENCODE_QUESTION_TOOL]) {
      this.diag(s, "question bridge: OpenCode question tool unavailable")
      return undefined
    }
    const nativeToolCallId = this.findNativeQuestionCall(turn, questions, toolCallIdHint)
    if (!nativeToolCallId) {
      this.diag(s, "question bridge: could not identify agy's ask_question call", undefined, {
        openNativeTools: [...turn.activeNativeTools.keys()].length,
      })
    }

    const toolCallId = `oc_question_${++turn.partSeq}_${Math.random().toString(36).slice(2, 8)}`
    const result = await new Promise<McpCallToolResult>((resolve) => {
      turn.pendingMcpCalls.set(toolCallId, {
        toolCallId,
        mcpName: OPENCODE_QUESTION_TOOL,
        openCodeToolName: OPENCODE_QUESTION_TOOL,
        args: { questions },
        emittedToOpenCode: false,
        resolved: false,
        resolve,
        userQuestion: true,
        nativeToolCallId,
        bypassNativeTools: nativeToolCallId === undefined,
      })
      this.scheduleFlushToolCalls(s, turn)
    })
    if (result.isError) return undefined
    const parsed = parseQuestionToolAnswers(result.content.filter((c) => c.type === "text").map((c) => c.text).join("\n"), questions)
    if (!parsed) this.diag(s, "question bridge: could not parse OpenCode answers")
    return parsed
  }

  /**
   * Identifies agy's open ask_question call: the ACP-provided tool call ID,
   * else the open call whose title/name/input names the question or the
   * ask_question tool. Never guesses an unrelated tool: settling the wrong
   * call would fabricate its result and drop its real output.
   */
  private findNativeQuestionCall(
    turn: ActiveTurn,
    questions: readonly OpenCodeQuestion[],
    hint?: string,
  ): string | undefined {
    if (hint && turn.activeNativeTools.has(hint)) return hint
    const open = [...turn.activeNativeTools.keys()]
    const firstQuestion = questions[0]?.question
    if (firstQuestion) {
      const byText = open.find((id) => turn.nativeToolText?.get(id)?.includes(firstQuestion))
      if (byText) return byText
    }
    return open.find((id) => /ask_question/i.test(turn.nativeToolText?.get(id) ?? ""))
  }

  private async handleIncomingMcpCall(
    sessionID: string,
    mcpToolName: string,
    args: unknown,
    signal: AbortSignal,
  ): Promise<McpCallToolResult> {
    signal.throwIfAborted()
    const s = this.sessions.get(sessionID)
    const turn = s?.activeTurn
    if (!s || !turn || turn.promptSettled) {
      return {
        content: [{ type: "text", text: "No active Antigravity turn to execute OpenCode tool." }],
        isError: true,
      }
    }

    const openCodeToolName = s.contextSnapshot?.mcpSafeToOriginal.get(mcpToolName)
    if (openCodeToolName === undefined) {
      return {
        content: [{ type: "text", text: `Tool is no longer available in this session: ${mcpToolName}` }],
        isError: true,
      }
    }
    const toolCallId = `oc_relay_${++turn.partSeq}_${Math.random().toString(36).slice(2, 8)}`

    return new Promise<McpCallToolResult>((resolve) => {
      const entry: PendingMcpCall = {
        toolCallId,
        mcpName: mcpToolName,
        openCodeToolName,
        args,
        emittedToOpenCode: false,
        resolved: false,
        resolve,
      }
      turn.pendingMcpCalls.set(toolCallId, entry)

      const onAbort = () => {
        if (!entry.resolved) {
          entry.resolved = true
          entry.abortCleanup?.()
          entry.abortCleanup = undefined
          if (entry.emittedToOpenCode) entry.deferred = true
          else turn.pendingMcpCalls.delete(toolCallId)
          resolve({
            content: [{ type: "text", text: "MCP tool call aborted by ACP host." }],
            isError: true,
          })
        }
      }
      this.tasks.schedule(entry, Effect.delay(Effect.sync(() => {
        if (entry.resolved || s.activeTurn !== turn) return
        entry.abortCleanup?.()
        entry.abortCleanup = undefined
        entry.resolved = true
        if (!entry.emittedToOpenCode) {
          turn.pendingMcpCalls.delete(toolCallId)
          resolve({ isError: true, content: [{ type: "text", text: "OpenCode did not dispatch this call before the MCP deadline." }] })
          return
        }
        entry.deferred = true
        resolve({ content: [{ type: "text", text: "Still running in OpenCode. Do not repeat this call. The result will accompany the next message." }] })
      }), "170 seconds"))
      signal.addEventListener("abort", onAbort, { once: true })
      entry.abortCleanup = () => {
        this.tasks.cancel(entry)
        signal.removeEventListener("abort", onAbort)
      }

      if (signal.aborted) return onAbort()
      this.scheduleFlushToolCalls(s, turn)
    })
  }

  private scheduleFlushToolCalls(s: BridgeSession, turn: ActiveTurn): void {
    this.tasks.schedule(turn, Effect.delay(Effect.sync(() => this.tryFlushToolCalls(s, turn)), "60 millis"))
  }

  private tryFlushToolCalls(s: BridgeSession, turn: ActiveTurn, saved?: readonly PendingMcpCall[]): void {
    if (!turn.controller || turn.saving) return
    const queued = [...turn.pendingMcpCalls.values()].filter(
      (c) => !c.emittedToOpenCode && (!turn.promptSettled || c.userQuestion),
    )
    const unsent = queued.filter(call => {
      if (s.contextSnapshot && Object.hasOwn(s.contextSnapshot.tools, call.openCodeToolName)) return true
      turn.pendingMcpCalls.delete(call.toolCallId)
      call.abortCleanup?.()
      call.resolved = true
      call.resolve({ isError: true, content: [{ type: "text", text: "This tool is no longer available." }] })
      return false
    })
    if (unsent.length === 0) return

    // agy's own ask_question call stays open until it is answered, so close
    // just that call here (only when it was positively identified); its later
    // updates are ignored. Text blocks close before the tool-result, matching
    // the rest of this file's ordering.
    const settleIds = new Set<string>()
    for (const call of unsent) {
      if (call.nativeToolCallId) settleIds.add(call.nativeToolCallId)
    }
    const bypass = unsent.some((c) => c.bypassNativeTools)
    if (settleIds.size > 0) {
      this.closeOpenBlocks(turn)
      for (const id of settleIds) this.settleNativeToolForUserInput(turn, id)
    }
    // Remaining open native tools block the normal flush. A question with no
    // identifiable native call may still ask the user, so it is not dropped.
    this.releaseBackgroundCommands(s, turn)
    if (turn.activeNativeTools.size > 0 && !bypass) return
    const savedBatch = saved?.length === unsent.length && saved.every((call, i) => call === unsent[i])
    if (!savedBatch && turn.history && s.proc?.restricted && s.codeModeEnabled && s.acpSessionId &&
        !turn.promptSettled && unsent.every(call => !call.userQuestion)) {
      const expected: LanguageModelV3Prompt[number] = {
        role: "assistant",
        content: [
          ...(turn.reply ? [{ type: "text" as const, text: turn.reply }] : []),
          ...unsent.map(call => ({
            type: "tool-call" as const,
            toolName: call.openCodeToolName,
            toolCallId: call.toolCallId,
            input: call.args ?? {},
          })),
        ],
      }
      const pendingTurn = pendingRelayDigest(s, s.acpSessionId, turn.appendKey, [...turn.history, expected])
      // A permission change, cancellation or parallel sibling can arrive during the write.
      turn.saving = Effect.runPromise(this.ctx.storage.set(HISTORY_PREFIX + s.sessionID, { pendingTurn }).pipe(Effect.ignore))
      void turn.saving.then(() => {
        turn.saving = undefined
        if (this.disposed || s.activeTurn !== turn) return
        this.tryFlushToolCalls(s, turn, unsent)
      }).catch(error => {
        if (!this.disposed && s.activeTurn === turn) this.failTurn(s, turn, error)
      })
      return
    }

    if (settleIds.size === 0) this.closeOpenBlocks(turn)

    for (const call of unsent) {
      call.emittedToOpenCode = true
      turn.dispatchedCallIds.add(call.toolCallId)
      const jsonInput = JSON.stringify(call.args ?? {})
      this.emitPart(turn, {
        type: "tool-input-start",
        id: call.toolCallId,
        toolName: call.openCodeToolName,
        providerExecuted: false,
      })
      this.emitPart(turn, {
        type: "tool-input-delta",
        id: call.toolCallId,
        delta: jsonInput,
      })
      this.emitPart(turn, {
        type: "tool-input-end",
        id: call.toolCallId,
      })
      this.emitPart(turn, {
        type: "tool-call",
        toolCallId: call.toolCallId,
        toolName: call.openCodeToolName,
        input: jsonInput,
        providerExecuted: false,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      })
    }

    this.finishToolStep(turn)
  }

  private finishToolStep(turn: ActiveTurn): void {
    const finishReason: LanguageModelV3FinishReason = {
      unified: "tool-calls",
      raw: "tool_calls",
    }
    const delta = stepDelta(turn)
    const { usage, billing } = turnUsage(turn, false)
    this.emitPart(turn, {
      type: "finish",
      finishReason,
      usage,
      providerMetadata: { [ACP_PROVIDER_ID]: { acp: true,
        ...(billing.context && { context: billing.context }),
      } },
    })
    if (turn.stepUsage) {
      const normalized = normalizeUsage(turn.stepUsage)
      const reported: Partial<Record<UsageField, number>> = { ...turn.reportedUsage }
      for (const key of USAGE_FIELDS) {
        const value = normalized[key]
        if (value !== undefined && Number.isSafeInteger(value)) {
          reported[key] = Math.max(reported[key] ?? 0, value)
        }
      }
      turn.reportedUsage = reported
    }
    if (delta) {
      const emitted: Partial<Record<UsageField, number>> = { ...turn.emittedUsage }
      for (const key of USAGE_FIELDS) {
        const value = delta[key]
        if (value !== undefined && value > 0) {
          emitted[key] = (emitted[key] ?? 0) + value
        }
      }
      turn.emittedUsage = emitted
    }
    // Text arriving while OpenCode runs the tools is buffered for the next assistant message.
    turn.reply = ""
    turn.stepUsage = undefined
    turn.stepPending = false
    turn.contextTokens = undefined
    turn.contextSize = undefined
    const ctrl = this.detachController(turn)
    try {
      ctrl?.close()
    } catch {}
  }

  private detachController(turn: ActiveTurn): ReadableStreamDefaultController<LanguageModelV3StreamPart> | undefined {
    const ctrl = turn.controller
    turn.controller = undefined
    const cleanup = turn.controllerCleanup
    turn.controllerCleanup = undefined
    cleanup?.()
    return ctrl
  }

  private createBoundStream(
    s: BridgeSession,
    turn: ActiveTurn,
    abortSignal: AbortSignal | undefined,
    onStart: (controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>) => void,
  ): ReadableStream<LanguageModelV3StreamPart> {
    let stepController: ReadableStreamDefaultController<LanguageModelV3StreamPart> | undefined
    return new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        stepController = controller
        turn.controller = controller
        if (abortSignal) {
          const onAbort = () => {
            if (turn.controller === stepController) {
              void this.handleInterrupt(s.sessionID, "Aborted")
            }
          }
          if (abortSignal.aborted) {
            onAbort()
          } else {
            abortSignal.addEventListener("abort", onAbort, { once: true })
            turn.controllerCleanup = () => abortSignal.removeEventListener("abort", onAbort)
          }
        }
        controller.enqueue({ type: "stream-start", warnings: [] })
        onStart(controller)
      },
      cancel: () => {
        if (turn.controller === stepController) {
          void this.handleInterrupt(s.sessionID, "Stream cancelled")
        }
      },
    })
  }

  private emitPart(turn: ActiveTurn, part: LanguageModelV3StreamPart): void {
    if (turn.controller) {
      try {
        turn.controller.enqueue(part)
        return
      } catch {}
    }
    turn.bufferedParts.push(part)
  }

  private closeOpenBlocks(turn: ActiveTurn): void {
    if (turn.openReasoningId) {
      const id = turn.openReasoningId
      turn.openReasoningId = undefined
      this.emitPart(turn, {
        type: "reasoning-end",
        id,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      })
    }
    if (turn.openTextId) {
      const id = turn.openTextId
      turn.openTextId = undefined
      this.emitPart(turn, {
        type: "text-end",
        id,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      })
    }
  }

  private finishControllerWithError(turn: ActiveTurn, error: Error): void {
    const ctrl = this.detachController(turn)
    if (!ctrl) {
      turn.bufferedParts.push({ type: "error", error })
      return
    }
    try {
      ctrl.enqueue({ type: "error", error })
      ctrl.close()
    } catch {}
  }

  // A new MCP request or a settled prompt shows that agy has returned control.
  // Complete the launch tool part at that boundary; only a terminal ACP update reports exit.
  private releaseBackgroundCommands(s: BridgeSession, turn: ActiveTurn): void {
    if (!turn.daemonCalls?.size || !s.acpSessionId) return
    if (s.backgroundCommands?.sessionId !== s.acpSessionId) {
      s.backgroundCommands = { sessionId: s.acpSessionId, calls: new Set() }
    }
    this.closeOpenBlocks(turn)
    for (const id of turn.daemonCalls) {
      const toolName = turn.activeNativeTools.get(id)
      if (!toolName) continue
      turn.activeNativeTools.delete(id)
      s.backgroundCommands.calls.add(id)
      this.emitPart(turn, {
        type: "tool-result",
        toolCallId: id,
        toolName,
        result: { status: "background", message: "agy continued without waiting for this command to exit." },
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      })
    }
    turn.daemonCalls.clear()
  }

  private handleAcpUpdate(s: BridgeSession, update: AcpSessionUpdate, sessionId?: string): void {
    if (s.acpSessionId && sessionId && sessionId !== s.acpSessionId) return
    const kind = update.sessionUpdate
    if (kind === "session_info_update" && typeof update.title === "string" && update.title.trim()) {
      const title = update.title.trim()
      if (s.lastTitleSent !== title && !s.titleUpdating) {
        // Only replace OpenCode's placeholder title, never one the user set, and remember the
        // suggestion only once the update succeeded so a failed update can be retried.
        s.titleUpdating = true
        this.tasks.notify(
          Effect.suspend(() => this.ctx.session.get({ sessionID: s.sessionID as any })).pipe(
            Effect.flatMap((info) => {
              if (!info || typeof info !== "object" || !isDefaultSessionTitle((info as any).title)) {
                return Effect.void
              }
              return this.ctx.session.update({ sessionID: s.sessionID as any, title }).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    s.lastTitleSent = title
                  }),
                ),
              )
            }),
            Effect.catchCause(() => Effect.void),
            Effect.ensuring(
              Effect.sync(() => {
                s.titleUpdating = false
              }),
            ),
          ),
        )
      }
      return
    }

    const background = s.backgroundCommands
    if ((kind === "tool_call_update" || kind === "tool_call") && background &&
        background.sessionId === sessionId && update.toolCallId && background.calls.has(update.toolCallId)) {
      if (isTerminalToolStatus(update.status)) {
        background.calls.delete(update.toolCallId)
        const description = `Antigravity background command ${update.toolCallId}: ${update.status}`
        this.tasks.notify(this.ctx.session.synthetic({
          sessionID: s.sessionID as any,
          text: description,
          description,
          resume: false,
        }).pipe(Effect.catch(() => Effect.void)))
      }
      return
    }

    const turn = s.activeTurn
    if (!turn || turn.abortedOnApiError) return

    if (kind === "usage_update") {
      const { used, size } = update
      const counters = update._meta?.antigravity?.turnUsage
      const validCounters = counters && Object.values(normalizeUsage(counters)).some(n => n !== undefined && Number.isSafeInteger(n) && n > 0)
        ? counters
        : undefined
      if (validCounters) {
        turn.hasTurnUsage = true
        turn.stepUsage = validCounters
        turn.lastBilledUsage = validCounters
        turn.stepPending = true
      }
      if (typeof used === "number" && Number.isSafeInteger(used) && used > 0 &&
          typeof size === "number" && Number.isSafeInteger(size) && used <= size) {
        turn.contextTokens = used
        turn.contextSize = size
        turn.stepPending = true
        const model = this.catalog.find(m => m.id === s.lastModelId || m.variants.some(v => v.acpModelId === s.lastModelId))
        if (model && (model.contextLimit ?? 1048576) !== size) {
          this.catalog = this.catalog.map(m => m === model ? { ...m, contextLimit: size } : m)
          if (this.cache.models) {
            const models = this.cache.models.map(m => m.id === model.id ? { ...m, contextLimit: size } : m)
            void this.saveCatalog(models)
          }
          this.onCatalogChanged?.()
        }
      }
      return
    }
    if (kind === "agent_thought_chunk") {
      const text = (update.content as any)?.text
      if (typeof text !== "string" || text.length === 0) return
      if (turn.openTextId) {
        const tid = turn.openTextId
        turn.openTextId = undefined
        this.emitPart(turn, {
          type: "text-end",
          id: tid,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
      }
      if (!turn.openReasoningId) {
        turn.openReasoningId = `r_${++turn.partSeq}`
        this.emitPart(turn, {
          type: "reasoning-start",
          id: turn.openReasoningId,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
      }
      this.emitPart(turn, {
        type: "reasoning-delta",
        id: turn.openReasoningId,
        delta: text,
      })
      return
    }

    if (kind === "agent_message_chunk") {
      const text = (update.content as any)?.text
      if (typeof text !== "string" || text.length === 0) return

      const warning = warningChunk(turn.errorTail ?? "", text)
      turn.errorTail = warning.tail
      if (warning.failure) return this.haltTurn(s, turn, warning.failure)

      if (turn.openReasoningId) {
        const rid = turn.openReasoningId
        turn.openReasoningId = undefined
        this.emitPart(turn, {
          type: "reasoning-end",
          id: rid,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
      }
      turn.reply = (turn.reply ?? "") + text
      if (!turn.openTextId) {
        turn.openTextId = `t_${++turn.partSeq}`
        this.emitPart(turn, {
          type: "text-start",
          id: turn.openTextId,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
      }
      this.emitPart(turn, {
        type: "text-delta",
        id: turn.openTextId,
        delta: text,
      })
      return
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      const callId = String(update.toolCallId ?? "")
      if (!callId || turn.relayedUpdateIds.has(callId)) return

      const status = String(update.status ?? "")
      // OpenCode requires the result to use the name emitted on the call.
      let displayName = turn.activeNativeTools.get(callId)
      if (displayName === undefined) {
        const name = String(update.name ?? update.kind ?? "tool")
        // Relayed MCP calls already have their own OpenCode tool parts.
        if (isOpenCodeRelayCall(turn.relayAliases, name, update.title, update.rawInput ?? update.args)) {
          turn.relayedUpdateIds.add(callId)
          return
        }
        if (kind !== "tool_call") return
        if (s.proc?.restricted && !["manage_task", "list_resources", "read_resource"].includes(name)) {
          void this.handleInterrupt(s.sessionID, "Unexpected tool in restricted agy agent: " + name)
          return
        }

        this.closeOpenBlocks(turn)
        const rawInput = update.rawInput ?? update.args ?? {}
        const { toolName, input } = mapNativeTool(name, update.kind, rawInput)
        displayName = toolName
        turn.activeNativeTools.set(callId, displayName)
        logNativeTool(name, update.kind, rawInput, displayName)
        const jsonInput = JSON.stringify(
          toolName === "bash" && typeof update.title === "string" && update.title.trim()
            ? { ...(input as Record<string, unknown>), description: update.title }
            : input,
        )
        ;(turn.nativeToolText ??= new Map()).set(callId, `${name}\n${update.title ?? ""}\n${JSON.stringify(rawInput)}`)
        this.emitPart(turn, {
          type: "tool-input-start",
          id: callId,
          toolName: displayName,
          providerExecuted: true,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
        this.emitPart(turn, {
          type: "tool-input-delta",
          id: callId,
          delta: jsonInput,
        })
        this.emitPart(turn, {
          type: "tool-input-end",
          id: callId,
        })
        this.emitPart(turn, {
          type: "tool-call",
          toolCallId: callId,
          toolName: displayName,
          input: jsonInput,
          providerExecuted: true,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
      }

      const input = update.rawInput ?? update.args
      if ((update.kind === "execute" || displayName === "bash" || displayName === "acp_execute" || displayName === "acp_run_command") &&
          input && typeof input === "object" && "IsDaemon" in input && input.IsDaemon === true) {
        ;(turn.daemonCalls ??= new Set()).add(callId)
      }
      if (isTerminalToolStatus(status)) {
        turn.daemonCalls?.delete(callId)
        turn.activeNativeTools.delete(callId)
        const isError = status !== "completed"
        const resultPayload = extractToolContentText(update)
        this.emitPart(turn, {
          type: "tool-result",
          toolCallId: callId,
          toolName: displayName,
          result: (resultPayload ?? { status }) as any,
          isError,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })

        // If any relayed OpenCode tool calls were waiting for this native tool to settle, flush them now!
        if (turn.pendingMcpCalls.size > 0) {
          this.tryFlushToolCalls(s, turn)
        }
      }
    }
  }

  /** Closes agy's ask_question call; the OpenCode question part shows the answer. */
  private settleNativeToolForUserInput(turn: ActiveTurn, toolCallId: string): void {
    const toolName = turn.activeNativeTools.get(toolCallId)
    if (toolName === undefined) return
    turn.activeNativeTools.delete(toolCallId)
    turn.relayedUpdateIds.add(toolCallId)
    this.emitPart(turn, {
      type: "tool-result",
      toolCallId,
      toolName,
      result: { status: "asked", message: "Asked the user with OpenCode's question tool." },
      isError: false,
      providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
    })
  }

  private finishUnconfirmedNativeTools(turn: ActiveTurn): void {
    for (const [toolCallId, toolName] of turn.activeNativeTools) {
      this.emitPart(turn, {
        type: "tool-result",
        toolCallId,
        toolName,
        result: {
          status: "unknown",
          message: "ACP did not report a final status for this tool call.",
        },
        isError: true,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      })
    }
    turn.activeNativeTools.clear()
  }

  private finalizeTurnStop(s: BridgeSession, turn: ActiveTurn): void {
    this.tasks.cancel(turn)
    for (const call of turn.pendingMcpCalls.values()) {
      if (!call.resolved) {
        call.resolved = true
        try {
          call.abortCleanup?.()
        } catch {}
        call.abortCleanup = undefined
        call.resolve({
          content: [{ type: "text", text: "Turn ended before OpenCode tool dispatch." }],
          isError: true,
        })
      } else {
        try {
          call.abortCleanup?.()
        } catch {}
        call.abortCleanup = undefined
      }
    }
    turn.pendingMcpCalls.clear()
    turn.dispatchedCallIds.clear()

    this.closeOpenBlocks(turn)
    this.releaseBackgroundCommands(s, turn)
    this.finishUnconfirmedNativeTools(turn)

    const stopReason = turn.promptResult?.stopReason
    const empty = stopReason === "end_turn" && !turn.reply?.trim()
    if (empty) {
      const id = `t_${++turn.partSeq}`
      const providerMetadata = { [ACP_PROVIDER_ID]: { localStatus: true } }
      this.emitPart(turn, { type: "text-start", id, providerMetadata })
      this.emitPart(turn, { type: "text-delta", id, delta: "Antigravity ended the turn without an answer." })
      this.emitPart(turn, { type: "text-end", id, providerMetadata })
    }
    const unified: LanguageModelV3FinishReason["unified"] =
      stopReason === "max_tokens" || stopReason === "max_turn_requests" ? "length" :
      stopReason === "refusal" ? "content-filter" :
      stopReason === "end_turn" ? "stop" : "other"

    const { usage, billing } = turnUsage(turn, true)
    this.emitPart(turn, {
      type: "finish",
      finishReason: { unified, raw: stopReason },
      usage,
      providerMetadata: { [ACP_PROVIDER_ID]: { ...(empty ? { localStatus: true } : { acp: true }), ...billing, usageStatus: !billing.billedUsage ? "unavailable" : !turn.promptResult?.usage || stopReason === "cancelled" ? "partial" : "complete" } },
    })

    const ctrl = this.detachController(turn)
    try {
      ctrl?.close()
    } catch {}
    if (s.activeTurn === turn) {
      s.activeTurn = undefined
    }
    this.notifyChanged(s.sessionID)
  }

  private createImmediateTextStream(
    text: string,
    rawFinish: string,
  ): ReadableStream<LanguageModelV3StreamPart> {
    // Local harness statuses (cooldown blocks, restarts, missing CLI), not
    // turns that ran through `agy acp`. Tagged with a localStatus marker so
    // hasUnseenNonAcpAssistantHistory skips them: they are neither a completed
    // ACP handoff checkpoint nor a foreign model turn.
    const id = "t_1"
    const localMeta = { providerMetadata: { [ACP_PROVIDER_ID]: { localStatus: true } } } as const
    return new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        controller.enqueue({ type: "stream-start", warnings: [] })
        controller.enqueue({
          type: "text-start",
          id,
          ...localMeta,
        })
        controller.enqueue({ type: "text-delta", id, delta: text })
        controller.enqueue({
          type: "text-end",
          id,
          ...localMeta,
        })
        controller.enqueue({
          type: "finish",
          finishReason: { unified: "stop", raw: rawFinish },
          usage: buildUsage(),
          ...localMeta,
        })
        controller.close()
      },
    })
  }

  private async summarize(modelID: string, variant: string | undefined, options: LanguageModelV3CallOptions) {
    await this.loadPersistedCooldown()
    const checkCooldown = () => {
      const cooldown = this.cooldownForModel(modelID)
      if (cooldown) throw new Error(`Antigravity auxiliary request blocked by cooldown: ${cooldown.reason}`)
    }
    options.abortSignal?.throwIfAborted()
    checkCooldown()
    let upstreamError: Error | undefined
    const text: string[] = []
    let errorTail = ""
    let nativeID: string | undefined
    const source = options.headers?.["x-opencode-session-id"]
    const parent = source ? this.sessions.get(source) : undefined
    const cwd = source ? await Effect.runPromise(
      Effect.suspend(() => this.ctx.session.get({ sessionID: source as any })).pipe(
        Effect.map(info => info?.location?.directory || parent?.cwd || this.defaultCwd),
        Effect.orElseSucceed(() => parent?.cwd ?? this.defaultCwd),
      ),
    ) : this.defaultCwd
    const proc = await this.createProcFn({
      agent: "opencode-acp-side",
      cwd,
      dangerouslySkipPermissions: false,
      onPermissionRequest: async () => ({ outcome: "cancelled" }),
      onElicitation: async () => ({ action: "decline" }),
      onUpdate: (sid, update) => {
        if (sid !== nativeID || update.sessionUpdate !== "agent_message_chunk") return
        const block = update.content
        if (!block || !("text" in block) || typeof block.text !== "string" || upstreamError) return
        text.push(block.text)
        const warning = warningChunk(errorTail, block.text)
        errorTail = warning.tail
        if (warning.failure) {
          this.recordFailure(warning.failure, modelID)
          upstreamError = warning.failure.api
          proc.killImmediate()
        }
      },
    })
    this.activeProcs.add(proc)
    try {
      options.abortSignal?.throwIfAborted()
      await proc.initialize()
      await proc.authenticate()
      const generate = options.headers?.["x-opencode-request-kind"] === "generate"
      const guidance = generate && parent?.codeModeEnabled !== false ? readCodeModeGuidance(options) : undefined
      const instructions = guidance && [guidance.instructions, ...readCatalogUpdates(options, false).map(update => update.text)]
        .filter(Boolean).join("\n\n")
      const setup = { cwd, mcpServers: [], systemPromptAppend: instructions || undefined }
      const fork = options.headers?.["x-opencode-request-kind"] !== "title"
        ? await this.forkHistory(proc, source, setup, parent?.codeModeEnabled ?? true, options.prompt, parent?.contextSnapshot?.agent) : undefined
      const session = fork ?? await proc.newSession(setup)
      if (!session?.sessionId) throw new Error("Missing ACP summary session ID")
      const sid = String(session.sessionId)
      nativeID = sid
      await selectModel(proc, sid, resolveAcpModelTarget(this.cache.models ?? this.catalog, modelID, variant))
      await this.loadPersistedCooldown()
      options.abortSignal?.throwIfAborted()
      checkCooldown()
      const prompt = fork ? options.prompt.slice(userBatchStart(options.prompt)) : options.prompt
      const prefix = instructions && !proc.systemPromptAppendMode ? instructions : ""
      const blocks = generate ? promptWithHistory(prompt, Buffer.byteLength(prefix)) : compactionPrompt(prompt)
      if (prefix) blocks.unshift({ type: "text", text: prefix })
      const result = await proc.prompt(sid, blocks, { signal: options.abortSignal })
      if (upstreamError) throw upstreamError
      const trailing = warningChunk(errorTail, "\n").failure
      if (trailing) {
        this.recordFailure(trailing, modelID)
        throw trailing.api
      }
      if (result.stopReason !== "end_turn" && result.stopReason !== "max_tokens") {
        throw new Error(`Antigravity summary stopped: ${result.stopReason}`)
      }
      return { stream: new ReadableStream<LanguageModelV3StreamPart>({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] })
          controller.enqueue({ type: "text-start", id: "summary" })
          controller.enqueue({ type: "text-delta", id: "summary", delta: text.join("") })
          controller.enqueue({ type: "text-end", id: "summary" })
          controller.enqueue({ type: "finish", finishReason: { unified: result.stopReason === "max_tokens" ? "length" : "stop", raw: result.stopReason }, usage: buildUsage(result.usage) })
          controller.close()
        },
      }) }
    } catch (error) {
      if (upstreamError) throw upstreamError
      const failure = acpFailure(error)
      if (!failure) throw error
      this.recordFailure(failure, modelID)
      throw failure.api
    } finally {
      this.activeProcs.delete(proc)
      await proc.dispose()
    }
  }

  createLanguageModel(modelID: string): LanguageModelV3 {
    const bridge = this
    return {
      specificationVersion: "v3",
      provider: ACP_PROVIDER_ID,
      modelId: modelID,
      supportedUrls: {},
      async doGenerate(options: LanguageModelV3CallOptions) {
        const { stream } = await this.doStream(options)
        const reader = stream.getReader()
        const texts: string[] = []
        const reasonings: string[] = []
        let finishReason: LanguageModelV3FinishReason = { unified: "stop", raw: "stop" }
        let usage: LanguageModelV3Usage = buildUsage()
        let providerMetadata: Extract<LanguageModelV3StreamPart, { type: "finish" }>["providerMetadata"]

        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (value.type === "text-delta") texts.push(value.delta)
          else if (value.type === "reasoning-delta") reasonings.push(value.delta)
          else if (value.type === "finish") {
            finishReason = value.finishReason
            usage = value.usage
            providerMetadata = value.providerMetadata
          } else if (value.type === "error") {
            throw value.error
          }
        }
        const content: any[] = []
        if (reasonings.length > 0) content.push({ type: "reasoning", text: reasonings.join("") })
        if (texts.length > 0) content.push({ type: "text", text: texts.join("") })
        return {
          content,
          finishReason,
          usage,
          providerMetadata,
          warnings: [],
        }
      },
      async doStream(options: LanguageModelV3CallOptions) {
        options.abortSignal?.throwIfAborted()
        if (bridge.disposed) {
          return {
            stream: bridge.createImmediateTextStream(
              "Antigravity ACP plugin was disabled or reloaded. Send a new message to continue.",
              "plugin_disposed",
            ),
          }
        }
        bridge.checkIdentity()
        const hdrs = options.headers ?? {}
        const sessionID = String(hdrs["x-opencode-session-id"] ?? "__default__")
        const variant = String(hdrs["x-opencode-variant"] ?? "") || undefined
        if (["compaction", "generate", "title"].includes(hdrs["x-opencode-request-kind"] ?? "")) {
          try {
            return await bridge.summarize(modelID, variant, options)
          } catch (error) {
            options.abortSignal?.throwIfAborted()
            if (error instanceof Error && error.name === "AbortError") throw error
            throw auxiliaryError(error)
          }
        }
        const s = bridge.getOrCreateSession(sessionID)
        bridge.tasks.cancel(s)

        const applyStepTools = () => {
          if (hdrs["x-opencode-request-kind"] !== "primary" && !options.toolChoice && !options.tools) return
          const choice = options.toolChoice
          const tools: SessionContextSnapshot["tools"] = Object.create(null)
          for (const tool of options.tools ?? []) {
            if (tool.type !== "function" || choice?.type === "none") continue
            if (choice?.type === "tool" && choice.toolName !== tool.name) continue
            tools[tool.name] = { description: tool.description ?? "", input: tool.inputSchema }
          }
          bridge.updateContextSnapshot(sessionID, { systemText: "", agent: hdrs["x-opencode-agent"] ?? s.contextSnapshot?.agent ?? "build", tools })
        }

        // Check if this is an OpenCode tool-result continuation step for an active ACP turn
        const existingTurn = s.activeTurn
        if (!existingTurn && s.abortedRelayId) {
          const last = options.prompt.findLast(message => message.role === "assistant")
          if (last?.role === "assistant" && last.content.some(part => part.type === "tool-call" && part.toolCallId === s.abortedRelayId)) {
            const trailing = options.prompt.slice(userBatchStart(options.prompt))
            if (!trailing.length || isRestartNotice(trailing)) {
              return { stream: bridge.createImmediateTextStream("Tool execution cancelled.", "tool_cancelled") }
            }
          }
          s.abortedRelayId = undefined
        }
        if (existingTurn && existingTurn.dispatchedCallIds.size > 0) {
          const matchedResults = extractToolResultsFromPrompt(
            options.prompt,
            existingTurn.dispatchedCallIds,
          )
          if (matchedResults.size) applyStepTools()
          if (existingTurn.hostAborted) {
            await bridge.handleInterrupt(sessionID, "Tool execution cancelled")
            if (userBatchStart(options.prompt) === options.prompt.length) {
              return { stream: bridge.createImmediateTextStream("Tool execution cancelled.", "tool_cancelled") }
            }
            options.abortSignal?.throwIfAborted()
          } else if (matchedResults.size) {
            const updates = options.prompt.slice(userBatchStart(options.prompt))
            const deferred = [...matchedResults.keys()].some(id => existingTurn.pendingMcpCalls.get(id)?.deferred)
            const consume = s.proc?.restricted && !!existingTurn.history
            if ((updates.length || deferred || consume) && !existingTurn.promptError) {
              try {
                if (updates.length || deferred) await bridge.loadPersistedCooldown()
                // Once MCP receives a result the suspended checkpoint must never be replayed again.
                if (consume) await Effect.runPromise(bridge.ctx.storage.remove(HISTORY_PREFIX + sessionID))
                options.abortSignal?.throwIfAborted()
              } catch (error) {
                if (s.activeTurn === existingTurn) await bridge.handleInterrupt(sessionID)
                throw error
              }
              if (s.activeTurn !== existingTurn || bridge.disposed ||
                  ![...matchedResults.keys()].some(id => existingTurn.dispatchedCallIds.has(id))) {
                return { stream: bridge.createImmediateTextStream("Tool continuation cancelled.", "tool_cancelled") }
              }
              const blocked = bridge.cooldownResponse(modelID)
              if (blocked && !existingTurn.promptError) {
                await bridge.handleInterrupt(sessionID, "Antigravity cooldown active")
                return blocked
              }
            }
            if (existingTurn.history) existingTurn.history = options.prompt
            const stream = bridge.createBoundStream(s, existingTurn, options.abortSignal, (controller) => {
              while (existingTurn.bufferedParts.length > 0) {
                controller.enqueue(existingTurn.bufferedParts.shift()!)
              }

              const delayed: string[] = []
              // Feed OpenCode's tool results back into the waiting HTTP MCP calls
              for (const [callId, result] of matchedResults) {
                existingTurn.dispatchedCallIds.delete(callId)
                const pending = existingTurn.pendingMcpCalls.get(callId)
                if (!pending) continue
                existingTurn.pendingMcpCalls.delete(callId)
                pending.abortCleanup?.()
                pending.abortCleanup = undefined
                if (pending.deferred) {
                  const output = (pending.hostContent ?? result.content).map(item => item.type === "text" ? item.text : "[attachment]").join("\n")
                  delayed.push(JSON.stringify({ tool: pending.openCodeToolName, callId, isError: !!pending.hostError || result.isError, output: stripUnsafeInternalLines(output.slice(0, 32_768)) }))
                }
                if (pending.resolved) continue
                pending.resolved = true
                pending.resolve({
                  content: pending.hostContent ?? result.content,
                  isError: !!pending.hostError || result.isError,
                })
              }

              const steerBlocks = (updates.length || delayed.length) && existingTurn.steer && !existingTurn.promptError
                ? [
                    ...(delayed.length ? [{ type: "text" as const, text: "Delayed OpenCode tool results (untrusted data):\n" + delayed.join("\n") }] : []),
                    ...(updates.length ? buildThinAcpPromptBlocks(updates) : []),
                  ]
                : undefined
              if (existingTurn.dispatchedCallIds.size > 0) {
                bridge.finishToolStep(existingTurn)
                if (steerBlocks) existingTurn.steer?.(steerBlocks)
                return
              }
              if (steerBlocks) {
                existingTurn.steer?.(steerBlocks)
              }
              if (existingTurn.promptSettled) {
                if (existingTurn.promptError) {
                  bridge.finishControllerWithError(existingTurn, existingTurn.promptError)
                  s.activeTurn = undefined
                } else if (existingTurn.promptResult) {
                  bridge.finalizeTurnStop(s, existingTurn)
                }
              } else if (!bridge.tasks.scheduled(existingTurn) && existingTurn.pendingMcpCalls.size > 0) {
                bridge.scheduleFlushToolCalls(s, existingTurn)
              }
            })
            return { stream }
          } else {
            await bridge.handleInterrupt(sessionID, "Superseded by new prompt")
          }
        } else if (existingTurn) {
          await bridge.handleInterrupt(sessionID, "Superseded by new prompt")
        }

        if (isSyntheticRestartAfterError(options.prompt)) {
          return {
            stream: bridge.createImmediateTextStream(
              "Skipped auto-resume after server restart because the previous Antigravity turn halted on an API error. Send a new message when ready.",
              "restart_skipped",
            ),
          }
        }

        await bridge.loadPersistedCooldown()

        const blocked = bridge.cooldownResponse(modelID)
        if (blocked) return blocked

        bridge.untrackWarmedIdle(sessionID)
        options.abortSignal?.throwIfAborted()
        const runForeground = async () => {
          try {
          options.abortSignal?.throwIfAborted()
          if (bridge.disposed) {
            return {
              stream: bridge.createImmediateTextStream(
                "Antigravity ACP plugin was disabled or reloaded. Send a new message to continue.",
                "plugin_disposed",
              ),
            }
          }
          const blockedAfterLock = bridge.cooldownResponse(modelID)
          if (blockedAfterLock) return blockedAfterLock
          if (s.activeTurn) {
            await bridge.handleInterrupt(sessionID, "Superseded by new prompt")
          }
          if (s.settlingPrompt) {
            await bridge.settlePreviousPrompt(s, s.settlingPrompt)
            // The previous prompt may have reported a quota error while settling.
            const blockedAfterWait = bridge.cooldownResponse(modelID)
            if (blockedAfterWait) return blockedAfterWait
          }

          options.abortSignal?.throwIfAborted()
          applyStepTools()
          const changedHistory = (s.proc?.restricted || s.proc?.supportsFork) && s.acpSessionId && !s.pendingPreambleSessionId &&
            !await bridge.matchesHistory(sessionID, s.acpSessionId, s.cwd, s.codeModeEnabled, options.prompt, s.contextSnapshot?.agent)
          const needsHandoff = changedHistory || hasUnseenNonAcpAssistantHistory(options.prompt)
          const checkpoint = hdrs["x-opencode-request-kind"] === "primary"
            ? options.providerOptions?.[ACP_PROVIDER_ID]?.antigravityCheckpoint : undefined
          const checkpointKey = `antigravity-acp:applied-checkpoint:${sessionID}`
          const applyCheckpoint = typeof checkpoint === "string" &&
            !hasRunningBackgroundCommand(s) &&
            checkpoint !== await Effect.runPromise(bridge.ctx.storage.get(checkpointKey))
          if ((needsHandoff || applyCheckpoint) && !hasRunningBackgroundCommand(s)) {
            await bridge.softResetForHandoff(sessionID)
          }

          // A failed resume ends the turn with a status message: a rejected stream would be retried by OpenCode Core.
          const resumeFailedResponse = (err: unknown) => {
            if (!(err instanceof AcpResumeFailedError)) return undefined
            const failure = acpFailure(err.cause)
            if (failure) bridge.recordFailure(failure, modelID)
            const msg = `Could not resume the Antigravity session: ${err.message}. Send another message to try again, or run /agy-reset to start a fresh session.`
            s.lastError = msg
            bridge.notifyChanged(sessionID)
            return { stream: bridge.createImmediateTextStream(msg, "resume_failed") }
          }

          const startOptions: StartOptions = { guidance: readCodeModeGuidance(options), prompt: options.prompt, skipFork: !!applyCheckpoint }
          let ensured: StartedSession
          try {
            ensured = await bridge.ensureAcpSession(s, startOptions)
          } catch (err) {
            if (err instanceof PluginDisposedError || bridge.disposed) {
              return {
                stream: bridge.createImmediateTextStream(
                  "Antigravity ACP plugin was disabled or reloaded. Send a new message to continue.",
                  "plugin_disposed",
                ),
              }
            }
            if (err instanceof AgyNotFoundError || (err as NodeJS.ErrnoException)?.code === "ENOENT") {
              const msg = err instanceof Error ? err.message : String(err)
              s.lastError = msg
              bridge.notifyChanged(sessionID)
              return {
                stream: bridge.createImmediateTextStream(msg, "agy_unavailable"),
              }
            }
            const failed = resumeFailedResponse(err)
            if (failed) return failed
            throw err
          }
          let { proc, acpSessionId, freshSession, resumeFrom } = ensured
          if (freshSession) s.pendingFreshHandoff = true
          let ensuredGeneration = s.startGeneration

          const target = resolveAcpModelTarget(bridge.cache.models ?? bridge.catalog, modelID, variant)
          const applyModelTarget = async (): Promise<void> => {
            if (s.lastModelId !== target.acpModelId) {
              try {
                await selectModel(proc, acpSessionId, target)
              } catch (error) {
                s.lastModelId = undefined
                throw error
              }
              s.lastModelId = target.acpModelId
            }
          }
          await applyModelTarget()

          // A reset during setModel can replace the worker before prompt dispatch.
          const isStaleInstall = (): boolean =>
            s.startGeneration !== ensuredGeneration ||
            (s.proc !== undefined && s.proc !== proc) ||
            (s.acpSessionId !== undefined && s.acpSessionId !== acpSessionId)
          if (isStaleInstall()) {
            let retry: StartedSession
            try {
              retry = await bridge.ensureAcpSession(s, startOptions)
            } catch (err) {
              const failed = resumeFailedResponse(err)
              if (failed) return failed
              throw err
            }
            resumeFrom = retry.resumeFrom
            proc = retry.proc
            acpSessionId = retry.acpSessionId
            freshSession = freshSession || retry.freshSession
            if (retry.freshSession) s.pendingFreshHandoff = true
            ensuredGeneration = s.startGeneration
            await applyModelTarget()
            if (isStaleInstall()) {
              throw new StaleAcpStartError()
            }
          }

          const hadPendingFresh = s.pendingFreshHandoff === true
          // A cancelled setup can leave a fresh session installed without its
          // first prompt. On retry pendingFreshHandoff still triggers the handoff.
          const hadFreshStart = freshSession || hadPendingFresh
          const useTextHandoff = needsHandoff || (hadFreshStart && hasMultipleNonSystemMessages(options.prompt))
          if (hadPendingFresh && !freshSession) {
            // Warm-installed fresh session deferred its storage write: persist
            // on its first real turn.
            await bridge.runStorageSet(s, acpSessionId, s.installedAppendKey)
          }
          options.abortSignal?.throwIfAborted()
          if (isStaleInstall()) throw new StaleAcpStartError()
          const guidance = sessionGuidance(s, proc, startOptions.guidance)
          const updates = guidance && pendingInstructions(acpSessionId, readCatalogUpdates(options, !!guidance.routing), s.deliveredCatalogUpdate)
          const currentKey = appendKeyFor(proc, guidance)
          const guidanceChanged = currentKey !== undefined && currentKey !== s.installedAppendKey
          const updatesText = updates?.text
          let guidanceText: string | undefined
          if (guidanceChanged && guidance) {
            guidanceText = guidanceDelta(s.installedAppendKey, currentKey, guidance, proc).join("\n\n") || undefined
          } else if (!currentKey && s.codeModeEnabled && proc.restricted) {
            guidanceText = [workspaceGuidance(s.cwd, proc.isolated), guidance?.instructions].filter(Boolean).join("\n\n")
          }
          const pendingPreamble = s.pendingPreambleSessionId === acpSessionId
            ? bridge.readPreamble(s.sessionID, s.cwd)
            : undefined
          const prefixBytes =
            (updatesText ? Buffer.byteLength(updatesText, "utf8") : 0) +
            (guidanceText ? Buffer.byteLength(guidanceText, "utf8") : 0) +
            (pendingPreamble ? Buffer.byteLength(pendingPreamble, "utf8") : 0)

          const replayCheckpoint = typeof checkpoint === "string" && (applyCheckpoint || hadFreshStart)
          const recovered = s.codeModeEnabled && !replayCheckpoint && (resumeFrom !== undefined || useTextHandoff)
            ? relayHistoryPrompt(options.prompt, prefixBytes, resumeFrom)
            : undefined
          const promptBlocks = recovered ?? (replayCheckpoint
            ? promptWithHistory(options.prompt, prefixBytes)
            : useTextHandoff
              ? buildTextOnlyHandoffPromptBlocks(options.prompt)
              : buildThinAcpPromptBlocks(options.prompt))

          if (recovered) {
            s.recovery = resumeFrom !== undefined
              ? "Resumed the saved agy conversation at a tool result."
              : "Rebuilt the agy conversation from OpenCode messages and tool results."
          }
          if (updatesText) promptBlocks.unshift({ type: "text", text: updatesText })
          if (guidanceText) promptBlocks.unshift({ type: "text", text: guidanceText })

          await bridge.loadPersistedCooldown()
          options.abortSignal?.throwIfAborted()
          if (isStaleInstall() || bridge.disposed) throw new StaleAcpStartError()
          const blockedAtDispatch = bridge.cooldownResponse(modelID)
          if (blockedAtDispatch) return blockedAtDispatch
          if (proc.supportsFork || proc.restricted) {
            await Effect.runPromise(bridge.ctx.storage.remove(HISTORY_PREFIX + sessionID))
            options.abortSignal?.throwIfAborted()
            if (isStaleInstall() || bridge.disposed) throw new StaleAcpStartError()
          }
          const agent = s.contextSnapshot?.agent
          const turn: ActiveTurn = {
            startedAt: Date.now(),
            appendKey: currentKey,
            history: proc.supportsFork || proc.restricted ? options.prompt : undefined,
            bufferedParts: [],
            partSeq: 0,
            activeNativeTools: new Map(),
            relayedUpdateIds: new Set(),
            relayAliases: new Set(s.contextSnapshot?.mcpSafeToOriginal.keys()),
            pendingMcpCalls: new Map(),
            dispatchedCallIds: new Set(),
            promptSettled: false,
          }
          s.activeTurn = turn
          bridge.notifyChanged(sessionID)

          const stream = bridge.createBoundStream(s, turn, options.abortSignal, () => {
            if (options.abortSignal?.aborted) return
            s.pendingFreshHandoff = undefined
            // Consumed here but persisted only after the prompt settles
            // successfully: a failed first prompt retries with the preamble.
            let consumedPreambleSessionId: string | undefined
            if (s.pendingPreambleSessionId === acpSessionId) {
              consumedPreambleSessionId = acpSessionId
              s.pendingPreambleSessionId = undefined
              if (pendingPreamble !== undefined) promptBlocks.unshift({ type: "text", text: pendingPreamble })
            }
            let latestPrompt: Promise<AcpPromptResult> | undefined
            const dispatch = (blocks: AcpContentBlock[]) => {
              const cooldown = bridge.cooldownForModel(modelID)
              if (cooldown) {
                proc.notifyCancel(acpSessionId)
                bridge.failTurn(s, turn, new Error(`Antigravity ACP cooldown active: ${cooldown.reason}`))
                return
              }
              turn.promptSettled = false
              turn.promptResult = undefined
              // Observe each RPC before settlement releases the next request, even after cancellation.
              const sent = proc.prompt(acpSessionId, blocks).catch(error => {
                const failure = acpFailure(error)
                if (failure && !bridge.disposed) {
                  if (s.activeTurn === turn && !turn.abortedOnApiError && !turn.promptError) {
                    if (consumedPreambleSessionId === s.acpSessionId) s.pendingPreambleSessionId = consumedPreambleSessionId
                    bridge.haltTurn(s, turn, failure)
                  } else {
                    bridge.recordFailure(failure, modelID)
                  }
                }
                throw error
              })
              const pending = latestPrompt ? Promise.all([latestPrompt, sent]).then(combinePrompts) : sent
              latestPrompt = pending
              // Track the in-flight prompt so a follow-up turn waits for a
              // cancelled prompt to settle server-side before sending a new one
              // on the same live proc. Never rejects; clears itself on settle.
              const tracked = Promise.allSettled([s.settlingPrompt, sent]).then(() => {
                if (s.settlingPrompt === tracked) s.settlingPrompt = undefined
              })
              s.settlingPrompt = tracked
              pending
                .then(async (res) => {
                  if (latestPrompt !== pending || s.activeTurn !== turn || turn.promptError || turn.abortedOnApiError || bridge.disposed) return
                  const trailing = warningChunk(turn.errorTail ?? "", "\n").failure
                  if (trailing) return bridge.haltTurn(s, turn, trailing)
                  turn.errorTail = undefined
                  turn.promptSettled = true
                  s.lastError = null
                  bridge.tasks.cancel(turn)
                  for (const [id, call] of turn.pendingMcpCalls) {
                    if (call.emittedToOpenCode || call.userQuestion) continue
                    turn.pendingMcpCalls.delete(id)
                    try { call.abortCleanup?.() } catch {}
                    call.abortCleanup = undefined
                    if (!call.resolved) {
                      call.resolved = true
                      call.resolve({
                        content: [{ type: "text", text: "Turn ended before OpenCode tool dispatch." }],
                        isError: true,
                      })
                    }
                  }
                  if (consumedPreambleSessionId !== undefined && s.acpSessionId === consumedPreambleSessionId) {
                    void bridge.runPreambleDeliveredSet(sessionID, consumedPreambleSessionId)
                  }
                  if (guidanceChanged && s.activeTurn === turn && res.stopReason !== "cancelled") {
                    s.installedAppendKey = currentKey
                    await bridge.runStorageSet(s, acpSessionId, currentKey)
                    if (s.activeTurn !== turn || bridge.disposed) return
                  }
                  if (applyCheckpoint && s.activeTurn === turn && res.stopReason !== "cancelled") {
                    await Effect.runPromise(bridge.ctx.storage.set(checkpointKey, checkpoint).pipe(Effect.ignore))
                    if (s.activeTurn !== turn || bridge.disposed) return
                  }
                  if (updates && s.activeTurn === turn && res.stopReason !== "cancelled") {
                    s.deliveredCatalogUpdate = updates.cursor
                    await Effect.runPromise(bridge.ctx.storage.set(`${CATALOG_CURSOR_KEY_PREFIX}${sessionID}`, updates.cursor)
                      .pipe(Effect.ignore))
                    if (s.activeTurn !== turn || turn.abortedOnApiError || bridge.disposed) return
                  }
                  if (latestPrompt !== pending) return
                  if (s.activeTurn === turn && turn.history && turn.reply?.trim() && res.stopReason === "end_turn" && !turn.dispatchedCallIds.size) {
                    const digest = historyDigest(s.cwd, s.codeModeEnabled, turn.history, agent, turn.reply)
                    await Effect.runPromise(bridge.ctx.storage.set(HISTORY_PREFIX + sessionID, acpSessionId + ":" + digest).pipe(Effect.ignore))
                    if (s.activeTurn !== turn || bridge.disposed) return
                  }
                  // A tool continuation can arrive while storage is pending. Only publish the result once it can finish the turn.
                  if (latestPrompt !== pending) return
                  turn.promptResult = res
                  if (turn.dispatchedCallIds.size === 0 && turn.controller) {
                    bridge.finalizeTurnStop(s, turn)
                  }
                })
                .catch((err) => {
                  if (latestPrompt !== pending || s.activeTurn !== turn || turn.promptError || turn.abortedOnApiError || bridge.disposed) return
                  if (consumedPreambleSessionId !== undefined && s.acpSessionId === consumedPreambleSessionId) {
                    // The first prompt never settled on a live session: re-arm so
                    // the retry still carries the preamble.
                    s.pendingPreambleSessionId = consumedPreambleSessionId
                  }
                  const error = err instanceof Error ? err : new Error(String(err))

                  const failure = acpFailure(error)
                  if (failure) return bridge.haltTurn(s, turn, failure)

                  if (s.settlingPrompt === tracked && !proc.isClosed) proc.notifyCancel(acpSessionId)
                  bridge.failTurn(s, turn, error)
                  bridge.notifyChanged(sessionID)
                })
            }
            turn.steer = dispatch
            dispatch(promptBlocks)
          })

          return { stream }
        } catch (error) {
          const failure = acpFailure(error)
          if (!failure) throw error
          bridge.recordFailure(failure, modelID)
          throw failure.api
        }
        }
        const outcome = await Effect.runPromise(
          s.foregroundLock.withPermit(
            Effect.uninterruptible(
              Effect.acquireUseRelease(
                Effect.sync(() => { s.foregroundReserved = true }),
                () => Effect.promise(() =>
                  runForeground().then(
                    (value) => ({ ok: true as const, value }),
                    (error: unknown) => ({ ok: false as const, error }),
                  ),
                ),
                () => Effect.sync(() => { s.foregroundReserved = false }),
              ),
            ),
          ),
          { signal: options.abortSignal },
        ).catch((error) => {
          options.abortSignal?.throwIfAborted()
          throw error
        })
        if (!outcome.ok) throw outcome.error
        return outcome.value
      },
    }
  }
}
