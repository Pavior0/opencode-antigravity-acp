import { randomBytes } from "node:crypto"
import { createServer } from "node:http"
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer"
import { Cause, Effect, Exit, Fiber, Schema, Scope } from "effect"
import { McpProtocol, McpSchema } from "effect/ai"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { CODE_MODE_ROUTING, stripUnsafeInternalLines } from "./history-sanitizer.js"

export interface McpToolDescriptor {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
}

export type McpResultContent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly mimeType: string; readonly data: string }

export interface McpCallToolResult {
  readonly content: readonly McpResultContent[]
  readonly isError?: boolean
}

export interface McpRelayHandlers {
  readonly getTools: (sessionID: string) => McpToolDescriptor[]
  readonly callTool: (
    sessionID: string,
    toolName: string,
    args: unknown,
    signal: AbortSignal,
  ) => Promise<McpCallToolResult>
}

export function normalizeMcpInputSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return { type: "object", properties: {} }
  }
  const copy: Record<string, unknown> = { ...schema }
  if (!copy.type && copy.properties) {
    copy.type = "object"
  }
  if (copy.type === "object" && !copy.properties) {
    copy.properties = {}
  }
  delete copy.$schema
  return copy
}

const loopback = "127.0.0.1"
const defaultProtocolVersion = McpProtocol.v2025_03_26.protocolVersion
const supportedProtocolVersions = new Set<string>([
  McpProtocol.v2025_03_26.protocolVersion,
  McpProtocol.v2025_06_18.protocolVersion,
  McpProtocol.v2025_11_25.protocolVersion,
])

// Older agy clients use initialize over JSON POST without a separate MCP session.
const decodeInitialize = Schema.decodeUnknownEffect(Schema.Struct({
  protocolVersion: Schema.optional(McpSchema.Initialize.payloadSchema.fields.protocolVersion),
}))
const decodeMessage = Schema.decodeUnknownEffect(Schema.Struct({
  ...McpSchema.JsonRpcRequest.fields,
  id: Schema.optional(McpSchema.RequestId),
}))
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))
const decodeCall = Schema.decodeUnknownEffect(McpSchema.CallTool.payloadSchema)
const decodeCancellation = Schema.decodeUnknownEffect(McpSchema.CancelledNotification.payloadSchema)

const acknowledged = HttpServerResponse.empty({ status: 202 })
type RequestId = McpSchema.RequestId
type ToolCall = Fiber.Fiber<McpCallToolResult, unknown>
type ActiveCalls = Map<string, Map<RequestId, ToolCall>>

function rpcError(id: RequestId | null, { code, message }: McpSchema.McpError, status = 200) {
  return HttpServerResponse.jsonUnsafe({ jsonrpc: "2.0", id, error: { code, message } }, { status })
}

function rpcResult(id: RequestId, result: unknown) {
  return HttpServerResponse.jsonUnsafe({ jsonrpc: "2.0", id, result })
}

export class McpRelayServer {
  readonly token = randomBytes(24).toString("hex")
  private running?: { readonly scope: Scope.Closeable; readonly ready: Promise<void> }
  private stopping?: Promise<void>
  private port?: number

  constructor(private readonly handlers: McpRelayHandlers) {}

  async start(): Promise<void> {
    if (this.running) return this.running.ready

    const scope = Scope.makeUnsafe()
    const ready = Effect.runPromise(this.listen().pipe(Scope.provide(scope))).then(
      (port) => {
        if (this.running?.scope !== scope) throw new Error("McpRelayServer stopped during startup")
        this.port = port
      },
      async (error: unknown) => {
        try {
          await Effect.runPromise(Scope.close(scope, Exit.fail(error)))
        } finally {
          if (this.running?.scope === scope) this.running = undefined
        }
        throw error
      },
    )
    this.running = { scope, ready }
    return ready
  }

  urlForSession(sessionID: string): string {
    if (this.port === undefined) throw new Error("McpRelayServer has not started")
    return `http://${loopback}:${this.port}/mcp/${encodeURIComponent(sessionID)}`
  }

  authHeaders(): ReadonlyArray<{ readonly name: string; readonly value: string }> {
    return [{ name: "Authorization", value: `Bearer ${this.token}` }]
  }

  async stop(): Promise<void> {
    const running = this.running
    if (!running) return this.stopping

    this.running = undefined
    this.port = undefined
    const stopping = running.ready.catch(() => {}).then(() => Effect.runPromise(Scope.close(running.scope, Exit.void)))
    this.stopping = stopping
    try {
      await stopping
    } finally {
      if (this.stopping === stopping) this.stopping = undefined
    }
  }

  private readonly listen = Effect.fn("McpRelayServer.listen")(function* (this: McpRelayServer) {
    const node = createServer()
    const server = yield* NodeHttpServer.make(() => node, {
      host: loopback,
      port: 0,
      // Interrupt requests before waiting for the socket server to shut down.
      disablePreemptiveShutdown: true,
    })
    if (server.address._tag === "UnixPathAddress") {
      return yield* Effect.die(new Error("Expected the MCP relay to bind a loopback TCP port"))
    }
    const port = server.address.port
    const active: ActiveCalls = new Map()
    yield* Effect.addFinalizer(() => Effect.sync(() => node.closeAllConnections?.()))
    yield* server.serve(this.handle(`http://${loopback}:${port}`, active).pipe(Effect.interruptible))
    return port
  })

  private readonly handle = Effect.fn("McpRelayServer.handle")(function* (
    this: McpRelayServer,
    origin: string,
    active: ActiveCalls,
  ) {
    const request = yield* HttpServerRequest.HttpServerRequest
    if (request.headers.authorization !== `Bearer ${this.token}`) {
      return HttpServerResponse.jsonUnsafe({ error: "Unauthorized" }, { status: 401 })
    }
    if (request.headers.origin !== undefined && request.headers.origin !== origin) {
      return HttpServerResponse.empty({ status: 403 })
    }

    const url = URL.parse(request.url, origin)
    const pathSegment = url?.pathname.match(/^\/mcp\/([^/]+)$/)?.[1]
    if (!pathSegment) return HttpServerResponse.jsonUnsafe({ error: "Not found" }, { status: 404 })
    const session = yield* Effect.result(Effect.try(() => decodeURIComponent(pathSegment)))
    if (session._tag === "Failure") return HttpServerResponse.empty({ status: 400 })
    const sessionID = session.success

    if (request.method === "DELETE") {
      const calls = active.get(sessionID)
      if (calls) yield* Fiber.interruptAll(calls.values())
      return HttpServerResponse.jsonUnsafe({})
    }
    if (request.method !== "POST") {
      return HttpServerResponse.jsonUnsafe(
        request.method === "GET" ? {} : { error: "Method not allowed" },
        { status: 405, headers: { allow: "POST, DELETE" } },
      )
    }

    const body = yield* Effect.result(request.text.pipe(Effect.flatMap(decodeJson)))
    if (body._tag === "Failure") {
      return rpcError(null, new McpSchema.ParseError({ message: "Parse error" }), 400)
    }
    const decoded = yield* Effect.result(decodeMessage(body.success))
    if (decoded._tag === "Failure") {
      return rpcError(null, new McpSchema.InvalidRequest({ message: "Invalid request" }), 400)
    }
    const { id, method, params } = decoded.success
    const protocolHeader = request.headers["mcp-protocol-version"]
    if (method !== "initialize" && protocolHeader !== undefined && !supportedProtocolVersions.has(protocolHeader)) {
      return rpcError(id ?? null, new McpSchema.InvalidRequest({ message: "Unsupported MCP protocol version" }), 400)
    }

    if (id === undefined) {
      if (method === McpSchema.CancelledNotification._tag) {
        const payload = yield* Effect.result(decodeCancellation(params))
        if (payload._tag === "Success") {
          const call = active.get(sessionID)?.get(payload.success.requestId)
          if (call) yield* Fiber.interrupt(call)
        }
      }
      return acknowledged
    }

    switch (method) {
      case "server/discover":
      case McpSchema.Ping._tag:
        return rpcResult(id, {})
      case McpSchema.Initialize._tag: {
        const payload = yield* Effect.result(decodeInitialize(params ?? {}))
        if (payload._tag === "Failure") {
          return rpcError(id, new McpSchema.InvalidParams({ message: "Invalid initialize parameters" }))
        }
        const offered = payload.success.protocolVersion ?? defaultProtocolVersion
        return rpcResult(id, {
          protocolVersion: supportedProtocolVersions.has(offered) ? offered : defaultProtocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: {
            name: "opencode-relay",
            title: "OpenCode Code Mode & Tool Relay",
            version: "0.2.2",
          },
          ...(this.handlers.getTools(sessionID).some((tool) => tool.name === "execute")
            ? { instructions: CODE_MODE_ROUTING }
            : {}),
        } satisfies typeof McpSchema.InitializeResult.Encoded)
      }
      case McpSchema.ListTools._tag:
        return rpcResult(id, {
          tools: this.handlers.getTools(sessionID).map((tool) => ({
            name: tool.name,
            description: stripUnsafeInternalLines(tool.description || "") || `Tool: ${tool.name}`,
            inputSchema: normalizeMcpInputSchema(tool.inputSchema),
          })),
        })
      case McpSchema.CallTool._tag:
        return yield* this.call(active, sessionID, id, params)
      default:
        return rpcError(id, new McpSchema.MethodNotFound({ message: `Method not found: ${method}` }))
    }
  })

  private readonly call = Effect.fn("McpRelayServer.call")(function* (
    this: McpRelayServer,
    active: ActiveCalls,
    sessionID: string,
    id: RequestId,
    params: unknown,
  ) {
    const payload = yield* Effect.result(decodeCall(params))
    if (payload._tag === "Failure") {
      return rpcError(id, new McpSchema.InvalidParams({ message: "Invalid tool call parameters" }))
    }
    const { name, arguments: args } = payload.success
    if (!this.handlers.getTools(sessionID).some((tool) => tool.name === name)) {
      return rpcError(id, new McpSchema.InvalidParams({ message: `Unknown tool: ${name}` }))
    }

    const calls = active.get(sessionID) ?? new Map<RequestId, ToolCall>()
    if (calls.has(id)) {
      return rpcError(id, new McpSchema.InvalidRequest({ message: "Duplicate active request ID" }), 400)
    }
    const call = yield* Effect.forkChild(Effect.tryPromise({
      try: (signal) => this.handlers.callTool(sessionID, name, args, signal),
      catch: (error) => error,
    }), { startImmediately: false })
    active.set(sessionID, calls)
    calls.set(id, call)
    const outcome = yield* Fiber.await(call).pipe(Effect.ensuring(Effect.sync(() => {
      calls.delete(id)
      if (calls.size === 0) active.delete(sessionID)
    })))

    if (Exit.isSuccess(outcome)) return rpcResult(id, outcome.value)
    if (Cause.hasInterruptsOnly(outcome.cause)) return acknowledged
    return rpcError(id, new McpSchema.InternalError({ message: "Tool call failed" }))
  })
}
