import { randomBytes } from "node:crypto"
import * as BunHttpServer from "@effect/platform-bun/BunHttpServer"
import { Context, Effect, Exit, Layer, Schema, Scope } from "effect"
import { McpProtocol, McpSchema, McpServer } from "effect/ai"
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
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
  if (!copy.type) copy.type = "object"
  if (copy.type === "object" && !copy.properties) copy.properties = {}
  delete copy.$schema
  return copy
}

const loopback = "127.0.0.1"
const sessionPath = "/mcp/:sessionID"
const decodeToolInput = Schema.decodeUnknownEffect(McpSchema.ToolJson)
const decodeToolResult = Schema.decodeUnknownEffect(McpSchema.CallToolResult)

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
    const context = yield* Layer.build(BunHttpServer.layerServer({
      hostname: loopback,
      port: 0,
      disablePreemptiveShutdown: true,
    }))
    const server = Context.get(context, HttpServer.HttpServer)
    if (server.address._tag === "UnixPathAddress") return yield* Effect.die(new Error("Expected a loopback TCP port"))
    const { port } = server.address
    const routes = Layer.effectDiscard(Effect.gen({ self: this }, function* () {
      const router = yield* HttpRouter.HttpRouter
      yield* router.add("*", sessionPath, this.handle(`http://${loopback}:${port}`))
    }))
    yield* server.serve(yield* HttpRouter.toHttpEffect(routes))
    return port
  })

  private readonly handle = Effect.fn("McpRelayServer.handle")(function* (this: McpRelayServer, origin: string) {
    const request = yield* HttpServerRequest.HttpServerRequest
    if (request.headers.authorization !== `Bearer ${this.token}`) {
      return HttpServerResponse.empty({ status: 401, headers: { "www-authenticate": "Bearer" } })
    }
    if (request.headers.origin !== undefined && request.headers.origin !== origin) {
      return HttpServerResponse.empty({ status: 403 })
    }
    const { sessionID } = yield* HttpRouter.params
    if (!sessionID) return HttpServerResponse.empty({ status: 404 })

    const catalog = this.handlers.getTools(sessionID)
    // Effect 4.1 registers tools at layer build. Each POST gets its own catalog snapshot.
    const protocol = McpServer.layerHttpRequestScoped({
      name: "opencode-relay",
      version: "0.2.2",
      path: sessionPath,
      protocols: [McpProtocol.v2026_07_28],
      allowedOrigins: [origin],
      instructions: catalog.some((tool) => tool.name === "execute") ? CODE_MODE_ROUTING : undefined,
      registrations: Layer.effectDiscard(this.registerTools(sessionID, catalog)),
    })
    const handleMcp = yield* HttpRouter.toHttpEffect(protocol)
    return yield* handleMcp.pipe(Effect.map(HttpServerResponse.setHeader("cache-control", "private, no-store")))
  })

  private readonly registerTools = Effect.fn("McpRelayServer.registerTools")(function* (
    this: McpRelayServer,
    sessionID: string,
    catalog: readonly McpToolDescriptor[],
  ) {
    const server = yield* McpServer.McpServer
    for (const descriptor of catalog) {
      const inputSchema = yield* decodeToolInput(normalizeMcpInputSchema(descriptor.inputSchema))
      const tool = McpSchema.Tool.make({
        name: descriptor.name,
        description: stripUnsafeInternalLines(descriptor.description || "") || `Tool: ${descriptor.name}`,
        inputSchema,
      })
      yield* server.addTool({
        tool,
        annotations: Context.empty(),
        handle: (args: unknown) => this.callTool(sessionID, tool.name, args),
      })
    }
  })

  private readonly callTool = Effect.fn("McpRelayServer.callTool")(function* (
    this: McpRelayServer,
    sessionID: string,
    name: string,
    args: unknown,
  ) {
    const { inputResponses, requestState } = yield* McpSchema.McpRequestContext
    if (requestState !== undefined || inputResponses !== undefined) {
      return yield* new McpSchema.InvalidParams({ message: "Tool continuations are not supported" })
    }
    const result = yield* Effect.tryPromise({
      try: (signal) => this.handlers.callTool(sessionID, name, args ?? {}, signal),
      catch: () => new McpSchema.InternalError({ message: "Tool call failed" }),
    })
    return yield* decodeToolResult(result).pipe(
      Effect.catchTag("SchemaError", () => Effect.fail(new McpSchema.InternalError({ message: "Invalid tool result" }))),
    )
  })
}
