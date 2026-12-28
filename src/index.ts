import { Plugin } from "@opencode/plugin/effect"
import type { SessionContext, SessionRequest } from "@opencode/plugin/effect/session"
import { isMappedNativeTool } from "./native-tool-map.js"
import { Effect, FiberSet, Stream } from "effect"
import type { AcpDiscoveredModel } from "./acp-client.js"
import {
  ACP_PROVIDER_ID,
  CODE_MODE_AGENTS_INSTRUCTIONS,
  CODE_MODE_GUIDANCE_OPTION,
  CODE_MODE_ROUTING,
  CODE_MODE_UPDATES_OPTION,
  catalogUpdateText,
  CODE_MODE_INSTRUCTIONS,
  extractCodeModeInstructions,
  instructionText,
  instructionUpdates,
  safeAgentsGuidance,
  stripInternalOpencodeNamespace,
  sanitizeForAcpModel,
  sanitizeForNonAcpModel,
} from "./history-sanitizer.js"
import { AcpRpc, type AcpMode, type AcpSessionState } from "./rpc.js"
import { DiscoveryCooldown, SessionBridgeManager } from "./session-bridge.js"

function rpcMessage(cause: unknown) {
  return cause instanceof Error ? cause.message : "Antigravity ACP operation failed."
}

function sessionRpc<E>(
  error: (type: "acp.failed", message: string, data: null) => E,
  run: () => Promise<AcpSessionState>,
) {
  return Effect.tryPromise({ try: run, catch: cause => error("acp.failed", rpcMessage(cause), null) })
}

function buildModelEntries(models: readonly AcpDiscoveredModel[], bridgeGeneration: string): any[] {
  return models.map((m) => ({
    id: m.id,
    modelID: m.id,
    providerID: ACP_PROVIDER_ID,
    type: "chat",
    family: m.family ?? m.id,
    name: m.name,
    package: "aisdk:antigravity-acp",
    // Per-bridge-generation marker. OpenCode caches LanguageModelV3 objects
    // keyed by {providerID, id, modelID, package, settings, headers, body,
    // limit} and never evicts on plugin reload, so a reloaded plugin would
    // otherwise keep resolving to the disposed bridge's stale LM. Bumping this
    // inert settings field forces a cache miss so turns resolve to the live
    // bridge. Ignored semantically (our sdk/language hooks override everything).
    settings: { antigravityBridgeGeneration: bridgeGeneration },
    capabilities: {
      tools: true,
      input: ["text", "image"],
      output: ["text"],
    },
    variants: m.variants.map((v) => ({ id: v.id })),
    time: { released: 0 },
    cost: [],
    status: m.deprecated ? "deprecated" : "active",
    enabled: true,
    limit: {
      context: m.contextLimit ?? 1048576,
      output: 65536,
    },
  }))
}

function summarizeTitleFromMessages(messages: readonly any[]): string | undefined {
  let hasNonTextUserPart = false
  for (const msg of messages) {
    if (msg?.role !== "user" || !Array.isArray(msg.content)) continue
    const text = msg.content
      .filter((p: any) => p?.type === "text" && typeof p.text === "string")
      .map((p: any) => p.text)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim()
    if (text) return text.length > 60 ? `${text.slice(0, 57)}...` : text
    if (msg.content.some((p: any) => p?.type !== "text")) hasNonTextUserPart = true
  }
  // An image- or file-only first message still gets a local title instead of an ACP turn.
  return hasNonTextUserPart ? "Attachment" : undefined
}

export default Plugin.define({
  id: ACP_PROVIDER_ID,
  effect: (ctx) =>
    Effect.gen(function* () {
      const bridgeGeneration = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
      const reload = yield* FiberSet.makeRuntime()
      const bridge = new SessionBridgeManager(ctx, ctx.location.directory, undefined, {
        onCatalogChanged: () => {
          reload(ctx.provider.reload().pipe(Effect.ignore))
        },
      })

      yield* Effect.addFinalizer(() => Effect.promise(() => bridge.disposeAll()))

      const cacheStatus = yield* Effect.promise(() => bridge.loadCachedModels())

      yield* ctx.provider.transform((editor) => {
        if (editor.get(ACP_PROVIDER_ID as any)) {
          editor.remove(ACP_PROVIDER_ID as any)
        }
        editor.add({
          info: {
            id: ACP_PROVIDER_ID as any,
            name: "Antigravity (ACP)",
            activation: "enabled",
            package: "aisdk:antigravity-acp",
          } as any,
          models: buildModelEntries(bridge.getModels(), bridgeGeneration) as any,
        })
      })

      // Both sdk and language AISDK hooks are required when using "aisdk:antigravity-acp"
      yield* ctx.aisdk.hook(
        "sdk",
        (input) =>
          Effect.sync(() => {
            input.sdk = {
              languageModel: (id: string) => bridge.createLanguageModel(id),
            }
          }),
        { providerID: ACP_PROVIDER_ID as any },
      )

      yield* ctx.aisdk.hook(
        "language",
        (input) =>
          Effect.sync(() => {
            const id = String(input.model.modelID ?? input.model.id)
            input.language = bridge.createLanguageModel(id)
          }),
        { providerID: ACP_PROVIDER_ID as any },
      )

      const sanitizeHistory = Effect.fnUntraced(function* (input: SessionRequest) {
        if (input.model.providerID === ACP_PROVIDER_ID) return sanitizeForAcpModel(input.messages)
        // OpenCode drops provider metadata across providers. A mapped name alone cannot prove origin.
        const mapped = input.messages.some(message => message.role === "assistant" && message.id &&
          message.content.some(part => (part.type === "tool-call" || part.type === "tool-result") &&
            part.providerExecuted && isMappedNativeTool(part.name)))
        const origins = mapped ? yield* ctx.session.context({ sessionID: input.sessionID }).pipe(
          Effect.map(messages => new Set<string>(messages.flatMap(message =>
            message.type === "assistant" && message.model.providerID === ACP_PROVIDER_ID ? [message.id] : []))),
          Effect.orElseSucceed(() => undefined),
        ) : undefined
        sanitizeForNonAcpModel(input.messages, origins)
      })
      const applyInstructions = Effect.fnUntraced(function* (input: SessionContext, execute: boolean) {
        const sources = extractCodeModeInstructions(input.system)
        const visible = new Map<string, string>()
        for (const message of input.messages) {
          if (message.role === "system" && message.id) {
            visible.set(message.id, message.content.map(part => part.type === "text" ? part.text : "").join(""))
          }
        }
        if (visible.size) {
          const notices = yield* ctx.session.context({ sessionID: input.sessionID }).pipe(
            Effect.map((messages) => messages.filter((message) => message.type === "system")),
            Effect.orElseSucceed(() => undefined),
          )
          if (!notices) sources.clear()
          else {
            const updates = []
            for (const message of notices) {
              if (message.metadata?.notice !== "instructions" || visible.get(message.id) !== message.text) continue
              const keys = message.metadata?.instructionSources
              if (Array.isArray(keys)) {
                for (const update of instructionUpdates(message.text, keys, execute)) {
                  updates.push({ id: update.workspace ? message.id : `${message.id}:tools`, ...update })
                }
              }
              if (execute && (!Array.isArray(keys) || keys.includes(CODE_MODE_AGENTS_INSTRUCTIONS))) {
                const agents = Array.isArray(keys) && keys.length === 1
                  ? safeAgentsGuidance(message.text, input.tools) : undefined
                if (agents) sources.set(CODE_MODE_AGENTS_INSTRUCTIONS, agents)
                else sources.delete(CODE_MODE_AGENTS_INSTRUCTIONS)
              }
              if (execute && (!Array.isArray(keys) || keys.includes(CODE_MODE_INSTRUCTIONS))) {
                updates.push({ id: `${message.id}:catalog`, text: catalogUpdateText(message.text, Array.isArray(keys) ? keys : []) })
              }
            }
            input.options[CODE_MODE_UPDATES_OPTION] = updates
          }
        }
        const catalog = sources.get(CODE_MODE_INSTRUCTIONS)
        const agents = sources.get(CODE_MODE_AGENTS_INSTRUCTIONS)
        input.options[CODE_MODE_GUIDANCE_OPTION] = {
          instructions: instructionText(sources, "workspace"),
          tools: execute ? instructionText(sources, "tools") : undefined,
          routing: execute ? CODE_MODE_ROUTING : "",
          catalog: execute && catalog ? stripInternalOpencodeNamespace(catalog) : undefined,
          agents: execute && agents ? safeAgentsGuidance(agents, input.tools) : undefined,
        }
      })

      const verifiedCheckpoints = new Map<string, string>()
      yield* ctx.session.hook("context", (input) =>
        Effect.gen(function* () {
          if (input.model.providerID === ACP_PROVIDER_ID) {
            const first = input.messages.find(message => message.role !== "system")
            if (first?.role === "user" && first.id && first.content.some(part =>
              part.type === "text" && part.text.startsWith("<conversation-checkpoint>"))) {
              const committed = verifiedCheckpoints.get(input.sessionID) === first.id || (yield* ctx.session.context({ sessionID: input.sessionID }).pipe(
                Effect.map(messages => messages.some(message =>
                  message.type === "compaction" && message.status === "completed" && message.id === first.id)),
                Effect.orElseSucceed(() => false),
              ))
              if (committed) {
                verifiedCheckpoints.set(input.sessionID, first.id)
                input.options.antigravityCheckpoint = first.id
              }
            }
            bridge.captureToolResults(input.sessionID, input.messages)
            sanitizeForAcpModel(input.messages)
            const { codeModeEnabled, busy } = bridge.getState(input.sessionID)
            const returningToolResult = busy && input.messages.at(-1)?.role === "tool"
            if (codeModeEnabled && !returningToolResult) yield* applyInstructions(input, Object.hasOwn(input.tools, "execute"))
            // The OpenCode AI SDK adapter wraps chronological system messages as
            // user text. Forward only allowlisted instruction sources and updates.
            input.messages = input.messages.filter((message) => message.role !== "system")
            input.system = []
            // Pure ACP still keeps `question` so agy's ask_question can be answered.
            if (!codeModeEnabled) {
              const question = input.tools.question
              input.tools = question ? { question } : {}
            }
          } else {
            yield* sanitizeHistory(input)
          }
        }),
      )

      // Auxiliary requests bypass the primary context hook.
      yield* ctx.session.hook("compaction", sanitizeHistory)
      yield* ctx.session.hook("generate", Effect.fnUntraced(function* (input) {
        yield* sanitizeHistory(input)
        if (input.model.providerID !== ACP_PROVIDER_ID) return
        if (bridge.getState(input.sessionID).codeModeEnabled) yield* applyInstructions(input, false)
        input.messages = input.messages.filter(message => message.role !== "system")
        input.system = []
      }))
      yield* ctx.session.hook("title", sanitizeHistory)

      yield* ctx.session.hook("retry", (input) => Effect.sync(() => {
        if (input.model.providerID === ACP_PROVIDER_ID) input.decision = { retry: false }
      }))

      // Pass exact sessionID, request kind, and selected variant into LanguageModelV3.doStream via headers
      yield* ctx.session.hook(
        "model.request",
        (input) =>
          Effect.sync(() => {
            input.headers["x-opencode-session-id"] = input.sessionID
            input.headers["x-opencode-request-kind"] = input.kind
            input.headers["x-opencode-agent"] = input.agent
            input.headers["x-opencode-variant"] = input.model.variant ?? ""
          }),
        { providerID: ACP_PROVIDER_ID as any },
      )

      // Avoid burning an ACP session/turn just to auto-title new threads
      yield* ctx.session.hook(
        "title",
        (input) =>
          Effect.sync(() => {
            if (input.result) return
            const derived = summarizeTitleFromMessages(input.messages as any[])
            if (derived) input.result = derived
          }),
        { providerID: ACP_PROVIDER_ID as any },
      )

      yield* ctx.rpc.register(AcpRpc, {
        getState: (input) => {
          const { sessionID } = input as { sessionID: string }
          return Effect.sync(() => bridge.getState(sessionID))
        },
        setMode: (input, { error }) => {
          const { sessionID, mode } = input as { sessionID: string; mode: AcpMode }
          return sessionRpc(error, () => bridge.setMode(sessionID, mode))
        },
        setCodeMode: (input, { error }) => {
          const { sessionID, codeModeEnabled } = input as { sessionID: string; codeModeEnabled: boolean }
          return sessionRpc(error, () => bridge.setCodeMode(sessionID, codeModeEnabled))
        },
        resetSession: (input, { error }) => {
          const { sessionID } = input as { sessionID: string }
          return sessionRpc(error, () => bridge.resetSession(sessionID))
        },
        warmSession: (input, { error }) => {
          const { sessionID } = input as { sessionID?: string }
          return sessionRpc(error, () => bridge.warmSession(sessionID))
        },
        reloadModels: (_, { error }) =>
          Effect.gen(function* () {
            const { models } = yield* Effect.tryPromise({
              try: () => bridge.refreshModels({ force: true }),
              catch: cause => cause instanceof DiscoveryCooldown
                ? error("acp.cooldown", cause.message, null)
                : error("acp.failed", rpcMessage(cause), null),
            })
            yield* ctx.provider.reload().pipe(Effect.mapError(cause => error("acp.failed", rpcMessage(cause), null)))
            return { modelCount: models.length }
          }),
      })

      if (cacheStatus.stale) {
        yield* Effect.forkScoped(Effect.promise(() => bridge.refreshModelsInBackground()))
      }

      yield* ctx.session.hook("experimental.idle", ({ sessionID, background }) =>
        Effect.promise(() => bridge.handleIdle(sessionID, background.length > 0)),
      )

      // Ensure Stop / Esc / failures / session deletion interrupt or dispose `agy acp` cleanly
      yield* Effect.forkScoped(
        ctx.event
          .subscribe({
            types: ["session.execution.succeeded", "session.execution.interrupted", "session.execution.failed", "session.deleted", "session.moved"],
          })
          .pipe(
            Stream.runForEach((evt: any) => {
              const sid = evt?.data?.sessionID
              if (typeof sid !== "string" || sid.length === 0 || !bridge.hasSession(sid)) {
                return Effect.void
              }
              // OpenCode delivers a move to both Locations. The destination can already be running.
              if (evt.type === "session.moved" && evt.data.location?.directory === ctx.location.directory &&
                evt.data.location.workspaceID === ctx.location.workspaceID) return Effect.void
              return Effect.tryPromise(async () => {
                if (evt.type === "session.deleted" || evt.type === "session.moved") {
                  await bridge.deleteSession(sid, evt.type)
                  return
                }
                await bridge.executionEnded(
                  sid, evt.created,
                  evt.type === "session.execution.interrupted"
                    ? "Interrupted by user"
                    : evt.type === "session.execution.failed" ? "Session execution failed" : undefined,
                )
              }).pipe(Effect.catch(() => Effect.logWarning("Antigravity session cleanup failed", { event: evt.type })))
            }),
            Effect.catch(() => Effect.void),
          ),
      )

      yield* Effect.logInfo("Antigravity ACP plugin loaded", {
        directory: ctx.location.directory,
        models: bridge.getModels().length,
      })
    }).pipe(Effect.orDie),
})
