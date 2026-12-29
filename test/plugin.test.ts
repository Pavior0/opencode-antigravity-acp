import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { APICallError } from "@ai-sdk/provider"
import { acpFailure } from "../src/acp-errors.js"
import { Effect, Stream } from "effect"
import { TestClock } from "effect/testing"
import {
  AcpProcess,
  AgyNotFoundError,
  FALLBACK_MODELS,
  buildAgySpawnEnv,
  buildAgySpawnOptions,
  buildModelCatalog,
  discoverAcpModels,
  hasLiveModelCatalog,
  resolveAcpAuthMethod,
  resolveAcpModelTarget,
  resolveAgyBinary,
  type AcpDiscoveredModel,
  type AcpContentBlock,
  type AcpSessionUpdate,
} from "../src/acp-client.js"
import {
  ACP_PROVIDER_ID,
  API_ERROR_ABORT_PATTERN,
  TEXT_ONLY_HANDOFF_HEADER,
  UNSAFE_INTERNAL_SIGNATURE,
  buildTextOnlyHandoffPromptBlocks,
  buildThinAcpPromptBlocks,
  compactionPrompt,
  relayContinuation,
  readCodeModeGuidance,
  readCatalogUpdates,
  hasNonAcpAssistantHistory,
  hasUnseenNonAcpAssistantHistory,
  isSyntheticRestartAfterError,
  sanitizeForAcpModel,
  sanitizeForNonAcpModel,
  stripUnsafeInternalLines,
} from "../src/history-sanitizer.js"
import { historyDigest } from "../src/session-history.js"
import plugin from "../src/index.js"
import { McpRelayServer } from "../src/mcp-relay.js"
import { elicitationToQuestions, parseQuestionToolAnswers } from "../src/question-bridge.js"
import {
  SessionBridgeManager,
  quotaBucketForModel,
  resetSharedCatalogForTests,
} from "../src/session-bridge.js"

const bridgeEnv = [
  "ANTIGRAVITY_ACP_NATIVE_TOOLS",
  "ANTIGRAVITY_ACP_DEBUG_TOOLS",
  "ANTIGRAVITY_ACP_DEBUG_TOOLS_FILE",
  "ANTIGRAVITY_ACP_PREAMBLE",
] as const
let previousBridgeEnv: (string | undefined)[]
beforeEach(() => {
  previousBridgeEnv = bridgeEnv.map((key) => process.env[key])
  for (const key of bridgeEnv) delete process.env[key]
  process.env.ANTIGRAVITY_ACP_PREAMBLE = "off"
})
afterEach(() => {
  for (const [index, key] of bridgeEnv.entries()) {
    const value = previousBridgeEnv[index]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

function makeMockCtx(initialStorage?: Record<string, unknown>) {
  const store = new Map<string, unknown>(Object.entries(initialStorage ?? {}))
  return {
    location: { directory: "/tmp/acp-test-dir" },
    storage: {
      get: (k: string) => Effect.succeed(store.get(k)),
      set: (k: string, v: unknown) => Effect.sync(() => void store.set(k, v)),
      remove: (k: string) => Effect.sync(() => void store.delete(k)),
    },
    session: {
      get: () => Effect.succeed({ location: { directory: "/tmp/acp-test-dir" } }),
      update: () => Effect.void,
    },
    permission: {
      assert: () => Effect.void,
    },
  } as any
}

async function readAllParts(stream: ReadableStream<any>) {
  const reader = stream.getReader()
  const parts: any[] = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  return parts
}

async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting for background warm")
    await new Promise((r) => setTimeout(r, 10))
  }
}

describe("resolveAgyBinary & missing binary handling", () => {
  test("respects AGY_BIN env override", () => {
    expect(resolveAgyBinary({ AGY_BIN: " /custom/path/agy " })).toBe("/custom/path/agy")
  })

  test("finds executable agy on PATH when present", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-bin-test-"))
    try {
      const fakeBin = path.join(tmpDir, process.platform === "win32" ? "agy.exe" : "agy")
      fs.writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n")
      fs.chmodSync(fakeBin, 0o755)
      expect(resolveAgyBinary({ PATH: tmpDir })).toBe(fakeBin)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test("discoverAcpModels throws AgyNotFoundError on missing binary", async () => {
    await expect(
      discoverAcpModels("/tmp", { binaryPath: "/nonexistent/path/agy-missing-bin" }),
    ).rejects.toBeInstanceOf(AgyNotFoundError)
  })
})

describe("buildAgySpawnOptions", () => {
  test("uses the workspace for restricted spawn, new, fork and resume unless local agents can override the bundle", async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-workspace-")))
    const cwd = path.join(dir, "nested project")
    const binaryPath = path.join(dir, "fake-agy")
    const script = binaryPath + ".mjs"
    try {
      fs.mkdirSync(cwd)
      fs.mkdirSync(path.join(dir, ".git"))
      fs.mkdirSync(path.join(dir, ".agents", "skills"), { recursive: true })
      fs.writeFileSync(binaryPath, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`, { mode: 0o755 })
      fs.writeFileSync(script, `import fs from "node:fs"
import readline from "node:readline"
const args = process.argv.slice(2)
if (args[0] === "plugin") {
  const manifest = JSON.parse(fs.readFileSync("plugin.json", "utf8"))
  console.log(JSON.stringify([{...manifest, enabled: true, path: process.cwd()}]))
} else if (args[0] === "agents") console.log("opencode-acp opencode-acp-side")
else {
  const log = args[args.indexOf("--log-file") + 1] + ".worker"
  for await (const line of readline.createInterface({input: process.stdin})) {
    const {id, method, params} = JSON.parse(line)
    const marker = method === "session/new" ? "agentScript=true" : method === "session/fork" ? "agentOverride=true" : "Loading/Resuming session: " + params.sessionId
    fs.writeFileSync(log, params.sessionId === "invalid" ? "agentScript=false" : marker)
    const result = {worker: process.cwd(), cwd: params.cwd, sessionId: method === "session/resume" ? params.sessionId : "new"}
    console.log(JSON.stringify({jsonrpc: "2.0", id, result}))
  }
}`)
      const proc = await AcpProcess.start({ agent: "opencode-acp", binaryPath, cwd })
      try {
        for (const result of [await proc.newSession({ cwd }), await proc.forkSession("parent", { cwd }),
          await proc.resumeSession({ cwd, sessionId: "saved" })]) {
          expect(result).toMatchObject({ worker: cwd, cwd })
        }
        await expect(proc.resumeSession({ cwd, sessionId: "invalid" })).rejects.toThrow("fell back")
        await expect(proc.prompt("invalid", [])).rejects.toThrow("Unverified")
        const pending = proc.prompt("saved", [])
        proc.notifyCancel("saved")
        await expect(pending).rejects.toMatchObject({ name: "AbortError" })
        expect(await proc.prompt("saved", [])).toMatchObject({ worker: cwd })
        await proc.closeSession("new")
        await expect(proc.prompt("new", [])).rejects.toThrow("Unverified")
        fs.writeFileSync(path.join(dir, ".agents", "agents.json"), "{}")
        await expect(proc.prompt("saved", [{ type: "text", text: "check" }])).rejects.toThrow("workspace changed")
        await expect(proc.newSession({ cwd })).rejects.toThrow("workspace changed")
      } finally {
        await proc.dispose()
      }
      const isolated = await AcpProcess.start({ agent: "opencode-acp-side", binaryPath, cwd })
      try {
        const session = await isolated.newSession({ cwd })
        expect(session.cwd).not.toBe(cwd)
        expect(fs.realpathSync(session.cwd)).toBe(session.worker)
      } finally {
        await isolated.dispose()
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("hides the Windows console window and keeps stdio piped", () => {
    const opts = buildAgySpawnOptions({ cwd: "/tmp/acp-test-dir" }, "win32")
    expect(opts.windowsHide).toBe(true)
    expect(opts.detached).toBe(false)
    expect(opts.stdio).toEqual(["pipe", "pipe", "pipe"])
  })

  test("keeps detached on non-Windows platforms", () => {
    const opts = buildAgySpawnOptions({ cwd: "/tmp/acp-test-dir" }, "linux")
    expect(opts.windowsHide).toBe(true)
    expect(opts.detached).toBe(true)
  })
})

describe("McpRelayServer", () => {
  test("supports start -> stop -> start, concurrent stop, auth, and tool scrubbing", async () => {
    const relay = new McpRelayServer({
      getTools: () => [
        {
          name: "execute",
          description: "Run JS code.\ntools.opencode.session_move({})\nSafe tool line.",
          inputSchema: { type: "object", properties: { code: { type: "string" } } },
        },
      ],
      callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
    })

    expect(() => relay.urlForSession("s1")).toThrow(/McpRelayServer has not started/)

    await relay.start()
    const url1 = relay.urlForSession("s1")
    expect(url1).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/s1$/)

    const unauth = await fetch(url1, { method: "POST", body: "{}" })
    expect(unauth.status).toBe(401)

    const listRes = await fetch(url1, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "Mcp-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/list",
        ...Object.fromEntries(relay.authHeaders("s1").map(({ name, value }) => [name, value])),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    })
    expect(listRes.status).toBe(200)
    const listJson = (await listRes.json()) as any
    const desc = listJson.result.tools[0].description as string
    expect(UNSAFE_INTERNAL_SIGNATURE.test(desc)).toBe(false)
    expect(desc).toContain("Safe tool line.")

    await relay.stop()
    expect(() => relay.urlForSession("s1")).toThrow(/McpRelayServer has not started/)

    await relay.start()
    const url2 = relay.urlForSession("s1")
    expect(url2).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/s1$/)
    await relay.stop()

    const startP = relay.start()
    const stopP = relay.stop()
    await Promise.allSettled([startP, stopP])
    expect(() => relay.urlForSession("s1")).toThrow(/McpRelayServer has not started/)
  })
})

describe("SessionBridgeManager native ACP tool results", () => {
  const executeSnapshot = {
    systemText: "",
    agent: "build",
    tools: { execute: { description: "Execute", input: { type: "object" } } },
  }

  const codeModeRequest = (updates: string[], instructions?: string) => ({
    headers: { "x-opencode-session-id": "relay-test", "x-opencode-request-kind": "primary" },
    tools: [{ type: "function" as const, name: "execute", inputSchema: { type: "object" as const } }],
    providerOptions: {
      [ACP_PROVIDER_ID]: {
        antigravityCodeModeGuidance: { routing: "route via OpenCode", instructions },
        antigravityCodeModeUpdates: updates.map((text) => ({ id: text, text })),
      },
    },
  })

  function foreground(overrides: object) {
    const ctx = makeMockCtx()
    const bridge = new SessionBridgeManager(ctx, ctx.location.directory, undefined, {
      createProc: () => ({
        isClosed: false, initialize: async () => ({}), authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "native" }), setModel: async () => {},
        setMode: async () => {}, dispose: async () => {}, cancel: async () => {}, notifyCancel: () => {},
        ...overrides,
      } as any),
    })
    bridge.updateContextSnapshot("relay-test", executeSnapshot)
    const lm = bridge.createLanguageModel("gemini-helium")
    const request = { ...codeModeRequest([]), prompt: [{ role: "user" as const, content: [{ type: "text" as const, text: "hello" }] }] }
    return { bridge, lm, request, ctx }
  }

  test("keeps independent cursors when execute is withdrawn, including after reload", async () => {
    const ctx = makeMockCtx()
    const sent: string[][] = []
    const start = () => new SessionBridgeManager(ctx, ".", undefined, {
      createProc: () => ({
        systemPromptAppendMode: "standard", initialize: async () => {}, authenticate: async () => {},
        newSession: async () => ({ sessionId: "same" }), resumeSession: async () => ({}), setMode: async () => {},
        setModel: async () => {}, dispose: async () => {},
        prompt: async (_sid: string, blocks: { text: string }[]) => {
          sent.push(blocks.map(block => block.text))
          return { stopReason: "end_turn" }
        },
      } as any),
    })
    for (const [turn, execute, changed] of [["one", true, false], ["two", false, true], ["three", true, true]] as const) {
      const bridge = start()
      try {
        const initial = codeModeRequest([], "BASE")
        const updates = initial.providerOptions[ACP_PROVIDER_ID].antigravityCodeModeUpdates
        const rule = (id: string) => ({ id, text: id, workspace: true })
        updates.push(rule("rule1"), { id: "tools1", text: "tools1" })
        if (changed) updates.push({ id: "tools2", text: "tools2" }, rule("rule2"))
        await bridge.createLanguageModel("gemini-helium").doGenerate({
          ...initial, toolChoice: execute ? { type: "auto" } : { type: "none" },
          prompt: [{ role: "user", content: [{ type: "text", text: turn }] }],
        })
      } finally {
        await bridge.disposeAll()
      }
    }
    const updates = sent.map(blocks => blocks.filter(block => /^(rule|tools)/.test(block)))
    expect(updates).toEqual([["rule1\n\ntools1"], ["rule2"], ["tools2"]])
  })

  test("binds Pure ACP resume without fork support to the source directory", async () => {
    const ctx = makeMockCtx()
    const attempts: string[] = []
    for (const directory of ["/source", "/source", "/destination"]) {
      ctx.session.get = () => Effect.succeed({ location: { directory } })
      const bridge = new SessionBridgeManager(ctx, directory, undefined, {
        createProc: () => ({
          restricted: false, supportsFork: false, initialize: async () => {}, authenticate: async () => {}, setMode: async () => {},
          newSession: async () => { attempts.push("new"); return { sessionId: "pure" } },
          resumeSession: async () => { attempts.push("resume"); return {} },
          setModel: async () => {}, closeSession: async () => {}, dispose: async () => {},
          prompt: async () => ({ stopReason: "end_turn" }),
        } as any),
      })
      try {
        const session = (bridge as any).getOrCreateSession("relay-test")
        session.codeModeEnabled = false
        await bridge.createLanguageModel("gemini-helium").doGenerate({
          ...codeModeRequest([]), prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        })
        await bridge.deleteSession("relay-test", "session.moved")
      } finally {
        await bridge.disposeAll()
      }
    }
    expect(attempts).toEqual(["new", "resume", "new"])
  })

  test.each(["newSession", "setMode"])("disposes the old worker on refresh failure in %s", async fail => {
    const closed: string[] = []
    const disposed: number[] = []
    let spawns = 0
    let opens = 0
    const bridge = new SessionBridgeManager(makeMockCtx(), ".", undefined, {
      createProc: () => {
        const n = ++spawns
        return {
          restricted: true, initialize: async () => {}, authenticate: async () => {},
          newSession: async () => {
            if (++opens === 2 && fail === "newSession") throw new Error("workspace changed")
            return { sessionId: String(opens) }
          },
          closeSession: async (id: string) => { closed.push(id) },
          setMode: async () => { if (opens === 2) throw new Error("unsupported mode") },
          dispose: async () => { disposed.push(n) },
        } as any
      },
    })
    try {
      const session = (bridge as any).getOrCreateSession("relay-test")
      const start = () => (bridge as any).ensureAcpSession(session)
      await bridge.setMode("relay-test", "plan")
      await start()
      bridge.updateContextSnapshot("relay-test", executeSnapshot)
      await expect(start()).rejects.toThrow(fail === "newSession" ? "workspace changed" : "unsupported mode")
      expect(disposed).toEqual([1])
      expect(closed).toEqual(fail === "newSession" ? ["1"] : ["1", "2"])
      expect((await start()).acpSessionId).toBe("3")
      expect(spawns).toBe(2)
    } finally {
      await bridge.disposeAll()
    }
  })

  test("reads another Location's cooldown after an earlier successful request and recovers from read failure", async () => {
    let sent = 0
    const { bridge, lm, request, ctx } = foreground({
      prompt: async () => { sent++; return { stopReason: "end_turn" } },
    })
    const other = new SessionBridgeManager(ctx, "/workspace/other")
    try {
      const get = ctx.storage.get
      let fail = true
      ctx.storage.get = (key: string) => {
        if (fail && key.includes(":cooldown")) {
          fail = false
          return Effect.fail(new Error("storage unavailable"))
        }
        return get(key)
      }
      await expect(lm.doGenerate(request)).rejects.toThrow("storage unavailable")
      expect((await lm.doGenerate(request)).finishReason.raw).toBe("end_turn")
      ;(other as any).tripCircuitBreaker("rate_limit_exceeded", "gemini", 900)
      await other.disposeAll()
      expect((await lm.doGenerate(request)).finishReason.raw).toBe("circuit_open")
      expect(sent).toBe(1)
    } finally {
      await other.disposeAll()
      await bridge.disposeAll()
    }
  })

  test.each(["refusal", "cancelled", "cooldown"])("auxiliary %s errors veto OpenCode's buffered retry policy", async stop => {
    let sent = 0
    const { bridge, lm, request } = foreground({
      prompt: async () => { sent++; return { stopReason: stop } },
    })
    try {
      if (stop === "cooldown") (bridge as any).tripCircuitBreaker("quota", "gemini")
      await expect(lm.doGenerate({ ...request, headers: { "x-opencode-request-kind": "generate" } }))
        .rejects.toMatchObject({ isRetryable: false, responseHeaders: { "x-should-retry": "false" } })
      expect(sent).toBe(stop === "cooldown" ? 0 : 1)
    } finally {
      await bridge.disposeAll()
    }
  })

  test.each([false, true])("empty end_turn gives the host a visible local status (reasoning: %s)", async reasoning => {
    const { bridge, lm, request } = foreground({ prompt: async () => {
      if (reasoning) (bridge as any).handleAcpUpdate((bridge as any).sessions.get("relay-test"), {
        sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" },
      }, "native")
      return { stopReason: "end_turn" }
    } })
    try {
      const parts = await readAllParts((await lm.doStream(request)).stream)
      expect(parts.some(p => p.type === "reasoning-delta")).toBe(reasoning)
      expect(parts.find(p => p.type === "text-delta")?.delta).toContain("without an answer")
      expect(parts.at(-1).providerMetadata[ACP_PROVIDER_ID].localStatus).toBe(true)
    } finally {
      await bridge.disposeAll()
    }
  })

  test.each([true, false])("recovers the last relay result without replaying unrelated tools (restart notice: %s)", async restart => {
    const sent: unknown[] = []
    const { bridge, lm, request } = foreground({
      restricted: true, prompt: async (_sid: string, blocks: unknown[]) => { sent.push(blocks); return { stopReason: "end_turn" } },
    })
    const tool = (toolCallId: string, value: string) => [
      { role: "assistant" as const, content: [{ type: "tool-call" as const, toolName: "execute", toolCallId, input: {}, providerOptions: { [ACP_PROVIDER_ID]: { acp: true } } }] },
      { role: "tool" as const, content: [{ type: "tool-result" as const, toolName: "execute", toolCallId, output: { type: "text" as const, value } }] },
    ]
    try {
      await lm.doGenerate({ ...request, prompt: [
        ...tool("oc_relay_1_old", "OLD_TOOL_OUTPUT"), ...request.prompt,
        ...tool("oc_relay_2_current", "COMPLETED_ONCE"),
        ...(restart ? [{ role: "user" as const, content: [{ type: "text" as const, text: "The server restarted while you were working." }] }] : []),
      ] })
      expect(sent).toHaveLength(1)
      expect(JSON.stringify(sent)).toContain("COMPLETED_ONCE")
      expect(JSON.stringify(sent)).not.toMatch(/OLD_TOOL_OUTPUT|Continue\./)
    } finally {
      await bridge.disposeAll()
    }
  })

  test.each(["resume", "resume with steer", "missing", "edited", "changed tools", "blocked", "partial", "aborted", "aborted restart"])(
    "reload at a parallel tool boundary: %s",
    async scenario => {
      const ctx = makeMockCtx()
      const request = codeModeRequest([])
      const prompt: any[] = [{ role: "user", content: [{ type: "text", text: "ORIGINAL_TASK" }] }]
      const attempts: string[] = []
      const prompts: string[] = []
      const attachments: AcpContentBlock[][] = []
      const pending = Promise.withResolvers<{ stopReason: string }>()
      const start = () => {
        const bridge = new SessionBridgeManager(ctx, ".", undefined, {
          createProc: ({ onUpdate }) => ({
            restricted: true, isClosed: false, systemPromptAppendMode: "standard",
            initialize: async () => {}, authenticate: async () => {}, setModel: async () => {}, setMode: async () => {},
            dispose: async () => {}, notifyCancel: () => {}, cancel: async () => {}, closeSession: async () => {},
            newSession: async () => {
              attempts.push("new")
              return { sessionId: `worker-${attempts.length}` }
            },
            resumeSession: async ({ sessionId }: { sessionId: string }) => {
              attempts.push(`resume ${sessionId}`)
              if (scenario === "missing") throw Object.assign(new Error("not found"), { acpCode: -32002 })
              if (scenario === "blocked") throw Object.assign(new Error("quota"), { acpCode: -32002, acpData: { code: 429 } })
              return {}
            },
            prompt: async (sid: string, blocks: AcpContentBlock[]) => {
              attachments.push(blocks.filter(block => block.type === "image"))
              prompts.push(blocks.map(block => block.type === "text" ? block.text : "").join("\n"))
              if (prompts.length === 1) return pending.promise
              onUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "finished" } })
              return { stopReason: "end_turn" }
            },
          } as any),
        })
        return { bridge, lm: bridge.createLanguageModel("gemini-4-neon") }
      }
      const first = start()
      try {
        for (const labels of [["EARLIER"], ["FINAL_A", "FINAL_B"]]) {
          const { stream } = await first.lm.doStream({ ...request, prompt: [...prompt] })
          const internal = first.bridge as any
          const session = internal.sessions.get("relay-test")
          for (const label of labels) {
            void internal.handleIncomingMcpCall("relay-test", "execute", { code: `RUN_${label}` }, new AbortController().signal)
          }
          internal.tryFlushToolCalls(session, session.activeTurn)
          const calls = (await readAllParts(stream)).filter(part => part.type === "tool-call")
          expect(calls).toHaveLength(labels.length)
          const saved = await Effect.runPromise(ctx.storage.get("antigravity-acp:history:relay-test"))
          expect(saved).toEqual({ pendingTurn: expect.stringMatching(/^[a-f0-9]{64}$/) })
          prompt.push({
            role: "assistant",
            content: calls.map(call => ({ ...call, input: JSON.parse(call.input), providerOptions: call.providerMetadata })),
          }, {
            role: "tool",
            content: calls.map(({ toolCallId, toolName }, i) => ({
              type: "tool-result", toolCallId, toolName, output: { type: "text", value: `RESULT_${labels[i]}` },
            })),
          })
        }
      } finally {
        await first.bridge.disposeAll()
        pending.resolve({ stopReason: "cancelled" })
      }

      if (scenario === "edited") prompt[2].content[0].output.value = "EDITED_EARLIER"
      if (scenario === "partial") prompt.at(-1).content.pop()
      const data = "/9j/" + "A".repeat(36)
      prompt.push({ role: "user", content: [
        { type: "text", text: "Attached media from tool result:" },
        { type: "file", mediaType: "image/jpeg", data },
      ] })
      if (scenario === "aborted restart") {
        prompt.push({ role: "user", content: [{ type: "text", text: "The server restarted while you were working." }] })
      } else if (scenario !== "aborted" && scenario !== "resume") {
        prompt.push({ role: "user", content: [{ type: "text", text: "FOLLOW_UP" }] })
      }
      const next = start()
      try {
        if (scenario.startsWith("aborted")) next.bridge.captureToolResults("relay-test", [{ role: "tool", content: [{
          type: "tool-result", id: prompt[4].content[0].toolCallId, name: "execute",
          result: { type: "error", value: { error: { type: "aborted" } } },
        }] }])
        const result = await next.lm.doGenerate({
          ...request, prompt, ...(scenario === "changed tools" && { toolChoice: { type: "none" as const } }),
        })
        if (scenario.startsWith("aborted")) {
          expect(prompts).toHaveLength(1)
          expect(attempts).toEqual(["new"])
          expect(result.finishReason.raw).toBe("tool_cancelled")
          return
        }
        if (scenario === "blocked") {
          expect(prompts).toHaveLength(1)
          expect(attempts).toEqual(["new", "resume worker-1"])
          return
        }
        expect(prompts).toHaveLength(2)
        expect(attachments[1]).toEqual(scenario.startsWith("resume") ? [{ type: "image", mimeType: "image/jpeg", data }] : [])
        expect(prompts[1].match(/RESULT_FINAL_A/g)).toHaveLength(1)
        if (scenario !== "partial") expect(prompts[1].match(/RESULT_FINAL_B/g)).toHaveLength(1)
        if (scenario !== "resume") expect(prompts[1].match(/FOLLOW_UP/g)).toHaveLength(1)
        if (scenario.startsWith("resume")) {
          expect(attempts).toEqual(["new", "resume worker-1"])
          expect(prompts[1]).not.toMatch(/ORIGINAL_TASK|EARLIER/)
          prompt.push(
            { role: "assistant", content: [{ type: "text", text: "finished", providerOptions: { [ACP_PROVIDER_ID]: { acp: true } } }] },
            { role: "user", content: [{ type: "text", text: "background result" }] },
          )
          await next.lm.doGenerate({ ...request, prompt })
          expect(prompts[2]).toBe("background result")
          expect(attachments[2]).toEqual([])
          expect(attempts).toHaveLength(2)
        } else {
          expect(attempts).toEqual(scenario === "missing" ? ["new", "resume worker-1", "new"] : ["new", "new"])
          expect(prompts[1]).toContain("ORIGINAL_TASK")
          expect(prompts[1]).toContain(scenario === "edited" ? "EDITED_EARLIER" : "RESULT_EARLIER")
        }
      } finally {
        await next.bridge.disposeAll()
      }
    },
  )

  test("delivers parallel tool images once in the same ACP prompt as steering, respecting host media limits", async () => {
    const prompts: AcpContentBlock[][] = []
    const done = Promise.withResolvers<{ stopReason: string }>()
    const { bridge, lm, request } = foreground({
      restricted: true,
      prompt: (_id: string, blocks: AcpContentBlock[]) => { prompts.push(blocks); return done.promise },
    })
    try {
      const first = await lm.doStream(request)
      const internal = bridge as any
      const session = internal.sessions.get("relay-test")
      const replies = [1, 2].map(i => internal.handleIncomingMcpCall("relay-test", "execute", { i }, new AbortController().signal))
      internal.tryFlushToolCalls(session, session.activeTurn)
      const calls = (await readAllParts(first.stream)).filter(p => p.type === "tool-call")
      const data = ["/9j/" + "A".repeat(36), "/9j/" + "B".repeat(36)]
      const removed = "/9j/" + "C".repeat(36)
      bridge.captureToolResults("relay-test", calls.map(({ toolCallId }, i) => ({
        role: "tool", content: [{ type: "tool-result", id: toolCallId, name: "execute", result: {
          type: "content", value: [...(i ? [] : [removed]), data[i]].map(bytes => ({
            type: "file", mime: "image/jpeg", uri: `data:image/jpeg;base64,${bytes}`,
          })),
        } }],
      })))
      const next = await lm.doStream({ ...request, prompt: [
        ...request.prompt,
        ...calls.map(({ toolCallId }, i) => ({ role: "tool" as const, content: [{
          type: "tool-result" as const, toolCallId, toolName: "execute", output: { type: "text" as const, value: `result ${i}` },
        }] })),
        { role: "user", content: [
          { type: "text", text: "Attached media from tool result:" },
          ...data.map(bytes => ({ type: "file" as const, mediaType: "image/jpeg", data: bytes })),
        ] },
        { role: "user", content: [{ type: "text", text: "compare them" }] },
      ] })
      expect(prompts).toHaveLength(2)
      expect(prompts[1]).toHaveLength(5)
      expect(prompts[1].at(-1)).toEqual({ type: "text", text: "compare them" })
      for (const [i, reply] of (await Promise.all(replies)).entries()) {
        const id = calls[i].toolCallId
        expect(reply.content).toEqual([
          { type: "text", text: `result ${i}` },
          { type: "text", text: expect.stringContaining(id) },
        ])
        expect(prompts[1][2 * i]).toEqual({ type: "text", text: expect.stringContaining(id) })
        expect(prompts[1][2 * i + 1]).toEqual({ type: "image", mimeType: "image/jpeg", data: data[i] })
      }
      done.resolve({ stopReason: "end_turn" })
      expect((await readAllParts(next.stream)).filter(p => p.type === "finish")).toHaveLength(1)
    } finally {
      done.resolve({ stopReason: "cancelled" })
      await bridge.disposeAll()
    }
  })

  test("keeps buffered text in the completed checkpoint when a delayed tool result starts a second prompt", async () => {
    const ctx = makeMockCtx()
    const sent: string[] = []
    const images: AcpContentBlock[] = []
    const pending = Promise.withResolvers<{ stopReason: string }>()
    let sessions = 0
    const bridge = new SessionBridgeManager(ctx, ".", undefined, {
      createProc: ({ onUpdate }) => ({
        restricted: true, isClosed: false, systemPromptAppendMode: "standard", initialize: async () => {}, authenticate: async () => {},
        newSession: async () => ({ sessionId: `worker-${++sessions}` }),
        setModel: async () => {}, setMode: async () => {}, closeSession: async () => {}, dispose: async () => {},
        notifyCancel: () => {}, cancel: async () => {},
        prompt: async (sid: string, blocks: AcpContentBlock[]) => {
          images.push(...blocks.filter(block => block.type === "image"))
          sent.push(blocks.map(block => block.type === "text" ? block.text : "").join("\n"))
          if (sent.length === 1) return pending.promise
          onUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "AFTER" } })
          return { stopReason: "end_turn" }
        },
      } as any),
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const request = codeModeRequest([])
    const user = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }] })
    const prompt: any[] = [user("FIRST")]
    try {
      const { stream } = await lm.doStream({ ...request, prompt: [...prompt] })
      const internal = bridge as any
      const session = internal.sessions.get("relay-test")
      const connection = new AbortController()
      const call = internal.handleIncomingMcpCall("relay-test", "execute", {}, connection.signal)
      internal.tryFlushToolCalls(session, session.activeTurn)
      const step = (await readAllParts(stream)).find(part => part.type === "tool-call")
      connection.abort()
      await call
      internal.handleAcpUpdate(session, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "BEFORE" } }, "worker-1")
      pending.resolve({ stopReason: "end_turn" })
      await waitFor(() => !!session.activeTurn.promptResult)
      prompt.push({ role: "assistant", content: [{ ...step, input: {}, providerOptions: step.providerMetadata }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: step.toolCallId, toolName: "execute", output: { type: "text", value: "LATE" } }] })
      const data = "/9j/" + "A".repeat(36)
      prompt.push({ role: "user", content: [
        { type: "text", text: "Attached media from tool result:" },
        { type: "file", mediaType: "image/jpeg", data },
      ] })
      const answer = await lm.doGenerate({ ...request, prompt: [...prompt] })
      expect(sent[1]).toContain("LATE")
      expect(images).toEqual([{ type: "image", mimeType: "image/jpeg", data }])
      expect(answer.content).toEqual([{ type: "text", text: "BEFOREAFTER" }])
      prompt.push({ role: "assistant", content: [{ ...answer.content[0], providerOptions: { [ACP_PROVIDER_ID]: { acp: true } } }] },
        user("BACKGROUND_FINISHED"))
      await lm.doGenerate({ ...request, prompt })
      expect(sessions).toBe(1)
      expect(sent[2]).toBe("BACKGROUND_FINISHED")
    } finally {
      pending.resolve({ stopReason: "cancelled" })
      await bridge.disposeAll()
    }
  })

  test("rechecks tool access if it changes while the relay checkpoint is being written", async () => {
    const pending = Promise.withResolvers<{ stopReason: string }>()
    const gate = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const { ctx, bridge, lm, request } = foreground({ restricted: true, prompt: () => pending.promise })
    const set = ctx.storage.set
    ctx.storage.set = (key, value) => key.startsWith("antigravity-acp:history:")
      ? Effect.promise(() => { entered.resolve(); return gate.promise }).pipe(Effect.andThen(set(key, value)))
      : set(key, value)
    try {
      const { stream } = await lm.doStream(request)
      const internal = bridge as any
      const session = internal.sessions.get("relay-test")
      const result = internal.handleIncomingMcpCall("relay-test", "execute", {}, new AbortController().signal)
      internal.tryFlushToolCalls(session, session.activeTurn)
      await entered.promise
      bridge.updateContextSnapshot("relay-test", { ...executeSnapshot, tools: {} })
      gate.resolve()
      expect((await result).isError).toBe(true)
      pending.resolve({ stopReason: "end_turn" })
      expect((await readAllParts(stream)).some(p => p.type === "tool-call")).toBe(false)
    } finally {
      gate.resolve()
      pending.resolve({ stopReason: "cancelled" })
      await bridge.disposeAll()
    }
  })

  test("rebuilds a long Code Mode turn within budget, excluding unrelated and internal tool data", async () => {
    const sent: string[] = []
    const { bridge, lm, request } = foreground({
      restricted: true, prompt: async (_id: string, blocks: { text: string }[]) => {
        sent.push(blocks.map(block => block.text).join(""))
        return { stopReason: "end_turn" }
      },
    })
    const history = Array.from({ length: 17 }, (_, index) => {
      const toolCallId = `oc_relay_${index}_step`
      return [
        { role: "assistant" as const, content: [
          { type: "reasoning" as const, text: "PRIVATE_REASONING" },
          { type: "tool-call" as const, toolName: "execute", toolCallId, input: { index }, providerOptions: { [ACP_PROVIDER_ID]: { acp: true } } },
        ] },
        { role: "tool" as const, content: [
          { type: "tool-result" as const, toolName: "execute", toolCallId, output: {
            type: "text" as const, value: `BEGIN_${index}\ntools.opencode.session.move\n${"文".repeat(6000)}\nEND_${index}`,
          } },
          { type: "tool-result" as const, toolName: "execute", toolCallId: "unknown", output: { type: "text" as const, value: "UNPAIRED" } },
        ] },
      ]
    })
    try {
      await lm.doGenerate({ ...request, prompt: [...request.prompt, ...history.flat()] })
      expect(sent).toHaveLength(1)
      expect(Buffer.byteLength(sent[0])).toBeLessThanOrEqual(160_000)
      expect(sent[0].match(/BEGIN_\d+/g)).toHaveLength(17)
      expect(sent[0].match(/END_\d+/g)).toHaveLength(17)
      expect(sent[0]).not.toMatch(/UNPAIRED|PRIVATE_REASONING|tools\.opencode|�/)
    } finally {
      await bridge.disposeAll()
    }
  })

  test("reads only structured RPC details when classifying additional quota responses", () => {
    for (const [message, data, seconds] of [
      ["internal", { code: 429, retryDelay: "3600s" }, 3600],
      ["internal", { status: "RESOURCE_EXHAUSTED", message: "Quota reached. Resets in 2h 15m" }, 8100],
      ["internal", "RESOURCE_EXHAUSTED. Retry in 5m", 300],
      ["429 Too Many Requests. Wait 15 minutes", {}, 900],
      ["internal", { message: "429: Too Many Requests. Wait 15 minutes" }, 900],
      ["internal", { details: [{ message: "Rate limited. Retry in 5m" }] }, 300],
    ] as const) {
      const error = Object.assign(new Error(message), { acpCode: -32603, acpData: data })
      expect(acpFailure(error)).toMatchObject({ statusCode: 429, retryAfter: seconds, api: {
        responseHeaders: { "x-should-retry": "false", "retry-after": String(seconds) },
      } })
    }
    expect(acpFailure(new Error("429 Too Many Requests"))).toBeUndefined()
  })

  test("a cancelled waiter cannot enable tools for an in-flight toolChoice none", async () => {
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const { bridge, lm, request } = foreground({
      setModel: () => { entered.resolve(); return gate.promise },
      prompt: async () => ({ stopReason: "end_turn" }),
    })
    try {
      const first = lm.doGenerate({ ...request, toolChoice: { type: "none" } })
      await entered.promise
      const cancel = new AbortController()
      const waiting = lm.doGenerate({ ...request, abortSignal: cancel.signal }).catch(error => error)
      cancel.abort()
      expect((await waiting).name).toBe("AbortError")
      gate.resolve()
      await first
      expect((bridge as any).sessions.get("relay-test").contextSnapshot.mcpDescriptors).toEqual([])
    } finally {
      gate.resolve()
      await bridge.disposeAll()
    }
  })

  test("holds a late quota failure across cancellation and reload", async () => {
    const first = Promise.withResolvers<never>()
    let sent = 0
    const { bridge, lm, request, ctx } = foreground({
      prompt: () => ++sent === 1 ? first.promise : Promise.resolve({ stopReason: "end_turn" }),
    })
    try {
      const stream = await lm.doStream(request)
      await stream.stream.cancel()
      first.reject(Object.assign(new Error("quota"), { acpCode: -32603, acpData: { status: "RESOURCE_EXHAUSTED", retryDelay: "3600s" } }))
      const next = await lm.doGenerate(request)
      expect(sent).toBe(1)
      expect(next.finishReason.raw).toBe("circuit_open")
    } finally {
      await bridge.disposeAll()
    }
    const reloaded = new SessionBridgeManager(ctx, ".")
    try {
      const next = await reloaded.createLanguageModel("gemini-helium").doGenerate(request)
      expect(next.finishReason.raw).toBe("circuit_open")
      const saved = await Effect.runPromise(ctx.storage.get("antigravity-acp:cooldown:gemini")) as { until: number }
      expect(saved.until).toBeGreaterThan(Date.now() + 3500_000)
    } finally {
      await reloaded.disposeAll()
    }
  })

  test("a cooldown during model selection blocks dispatch", async () => {
    let sent = 0
    const { bridge, lm, request } = foreground({
      setModel: async () => { (bridge as any).tripCircuitBreaker("quota", "gemini", 90) },
      prompt: async () => { sent++; return { stopReason: "end_turn" } },
    })
    try {
      const result = await lm.doGenerate(request)
      expect(sent).toBe(0)
      expect(result.finishReason.raw).toBe("circuit_open")
    } finally {
      await bridge.disposeAll()
    }
  })

  test("releases a moved worker without deleting the destination's resume record", async () => {
    let disposed = 0
    const { bridge, lm, request, ctx } = foreground({
      prompt: async () => ({ stopReason: "end_turn" }),
      closeSession: async () => {},
      dispose: async () => { disposed++ },
    })
    try {
      await lm.doGenerate(request)
      const key = "antigravity-acp:session:relay-test"
      await Effect.runPromise(ctx.storage.set(key, "destination"))
      await bridge.deleteSession("relay-test", "session.moved")
      expect(bridge.hasSession("relay-test")).toBe(false)
      expect(disposed).toBe(1)
      expect(await Effect.runPromise(ctx.storage.get(key))).toBe("destination")
    } finally {
      await bridge.disposeAll()
    }
  })

  test.each([
    ["refusal", "content-filter"], ["cancelled", "other"], ["max_turn_requests", "length"], ["unexpected", "other"],
  ])("does not report an empty %s as a normal stop", async (stopReason, expected) => {
    const { bridge, lm, request } = foreground({ prompt: async () => ({ stopReason }) })
    try {
      expect((await lm.doGenerate(request)).finishReason).toEqual({ unified: expected, raw: stopReason })
    } finally {
      await bridge.disposeAll()
    }
  })

  test("generate delivers current image bytes and keeps old images as history text", async () => {
    let sent: any[] = []
    const { bridge, lm } = foreground({
      prompt: async (_id: string, blocks: any[]) => { sent = blocks; return { stopReason: "end_turn" } },
    })
    try {
      const file = { type: "file" as const, mediaType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=" }
      await lm.doGenerate({
        headers: { "x-opencode-request-kind": "generate" },
        prompt: [
          { role: "user", content: [file] },
          { role: "assistant", content: [{ type: "text", text: "previous" }] },
          { role: "user", content: [{ type: "text", text: "inspect" }, file] },
        ],
      })
      expect(sent.filter(block => block.type === "image")).toEqual([{ type: "image", mimeType: "image/png", data: file.data }])
      expect(sent.at(-2)?.text).toBe("inspect")
    } finally {
      await bridge.disposeAll()
    }
  })

  test.each([false, true])("resumes Code Mode without replaying delivered instructions (legacy workspace: %s)", async legacy => {
    const ctx = makeMockCtx()
    const directory = "/work/文档 and notes"
    ctx.session.get = () => Effect.succeed({ location: { directory } })
    const prompts: string[][] = []
    const appends: string[] = []
    const resumed: string[] = []
    const start = () => {
      const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
        readPreamble: () => "opening",
        createProc: () => ({
          systemPromptAppendMode: "standard",
          initialize: async () => ({}), authenticate: async () => ({}),
          newSession: async ({ systemPromptAppend }: { systemPromptAppend: string }) => {
            appends.push(systemPromptAppend)
            return { sessionId: "agy-code" }
          },
          resumeSession: async ({ sessionId }: { sessionId: string }) => {
            resumed.push(sessionId)
            return {}
          },
          setMode: async () => {}, setModel: async () => {}, closeSession: async () => {}, dispose: async () => {},
          prompt: async (_id: string, blocks: { text: string }[]) => {
            prompts.push(blocks.map((block) => block.text))
            return { stopReason: "end_turn" }
          },
        } as any),
      })
      bridge.updateContextSnapshot("relay-test", executeSnapshot)
      const lm = bridge.createLanguageModel("gemini-4-neon")
      return {
        bridge,
        send: (text: string, updates: string[]) => lm.doGenerate({
          ...codeModeRequest(updates, "GLOBAL RULE"),
          prompt: [{ role: "user", content: [{ type: "text", text }] }],
        }),
      }
    }
    const first = start()
    try {
      await first.send("first", ["notice 1"])
    } finally {
      await first.bridge.disposeAll()
    }
    if (legacy) {
      const key = "antigravity-acp:session:relay-test"
      const saved = await Effect.runPromise(ctx.storage.get(key)) as { sessionId: string; appendKey: string }
      // Earlier releases stored only the routing, catalog and agent digests.
      await Effect.runPromise(ctx.storage.set(key, { ...saved, appendKey: saved.appendKey.split(":").slice(0, 4).join(":") }))
    }
    const reloaded = start()
    try {
      await reloaded.send("next", ["notice 1", "notice 2"])
      await reloaded.send("again", ["notice 1", "notice 2"])
      expect(appends).toHaveLength(1)
      expect(appends[0]).toContain("route via OpenCode")
      expect(appends[0]).toContain("GLOBAL RULE")
      expect(appends[0]).toContain(JSON.stringify(directory))
      expect(appends[0]).not.toContain(ctx.location.directory)
      expect(resumed).toEqual(["agy-code"])
      const workspace = legacy ? [expect.stringContaining(JSON.stringify(directory))] : []
      expect(prompts).toEqual([["opening", "notice 1", "first"], [...workspace, "notice 2", "next"], ["again"]])
      if (legacy) expect(prompts[1][0]).toContain("GLOBAL RULE")
      await reloaded.bridge.resetSession("relay-test")
      for (const key of ["session", "catalog-cursor", "preamble"]) {
        expect(await Effect.runPromise(ctx.storage.get(`antigravity-acp:${key}:relay-test`))).toBeUndefined()
      }
    } finally {
      await reloaded.bridge.disposeAll()
    }
  })

  test("keeps workspace context scoped to Code Mode without system append or execute", async () => {
    const ctx = makeMockCtx()
    const directory = '/work/project "demo"\nnotes'
    ctx.session.get = ({ sessionID }: { sessionID: string }) => Effect.succeed({
      location: { directory: sessionID === "unsafe" ? "/work/tools.opencode.hidden" : directory },
    })
    const prompts: string[][] = []
    const bridge = new SessionBridgeManager(ctx, ctx.location.directory, undefined, {
      createProc: ({ agent }) => ({
        restricted: !!agent,
        initialize: async () => ({}), authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "native" }),
        setMode: async () => {}, setModel: async () => {}, dispose: async () => {},
        prompt: async (_id: string, blocks: { text: string }[]) => {
          prompts.push(blocks.map(block => block.text))
          return { stopReason: "end_turn" }
        },
      } as any),
    })
    try {
      const model = bridge.createLanguageModel("gemini-helium")
      await bridge.setCodeMode("pure", false)
      for (const id of ["relay-test", "no-tools", "unsafe", "pure"]) {
        await model.doGenerate({
          ...codeModeRequest([]),
          headers: { "x-opencode-session-id": id, "x-opencode-request-kind": "primary" },
          toolChoice: id === "no-tools" ? { type: "none" } : undefined,
          prompt: [{ role: "user", content: [{ type: "text", text: "where?" }] }],
        })
      }
      expect(prompts[0][0]).toContain(JSON.stringify(directory))
      expect(prompts[0][0]).not.toContain("\nnotes")
      expect(prompts[0].at(-1)).toBe("where?")
      expect(prompts[1]).toEqual(prompts[0])
      expect(prompts[2]).toEqual(["where?"])
      expect(prompts[3]).toEqual(["where?"])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("resolves the source directory for an auxiliary request before the first primary turn", async () => {
    const ctx = makeMockCtx()
    ctx.session.get = () => Effect.succeed({ location: { directory: "/work/other" } })
    const starts: unknown[] = []
    const bridge = new SessionBridgeManager(ctx, ctx.location.directory, undefined, {
      createProc: ({ agent, cwd }) => {
        starts.push({ agent, cwd })
        return {
          initialize: async () => ({}), authenticate: async () => ({}),
          newSession: async (setup: unknown) => { starts.push(setup); return { sessionId: "side" } },
          setModel: async () => {}, dispose: async () => {},
          prompt: async () => ({ stopReason: "end_turn" }),
        } as any
      },
    })
    try {
      await bridge.createLanguageModel("gemini-helium").doGenerate({
        headers: { "x-opencode-session-id": "aux-source", "x-opencode-request-kind": "generate" },
        prompt: [{ role: "user", content: [{ type: "text", text: "summarize" }] }],
      })
      expect(starts).toEqual([{ agent: "opencode-acp-side", cwd: "/work/other" }, { cwd: "/work/other", mcpServers: [] }])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("forks the completed parent tip and falls back to text when the history diverges", async () => {
    const ctx = makeMockCtx()
    ctx.session.get = ({ sessionID }: { sessionID: string }) => Effect.succeed({
      location: ctx.location, fork: sessionID === "root" ? undefined : { sessionID: "root" },
    })
    const forks: string[] = []
    const prompts: any[] = []
    const models: string[] = []
    let created = 0
    const bridge = new SessionBridgeManager(ctx, ctx.location.directory, undefined, {
      createProc: ({ onUpdate }) => ({
        isClosed: false, supportsFork: true, initialize: async () => ({}), authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "new-" + ++created }),
        forkSession: async (id: string) => { forks.push(id); return { sessionId: "branch" } },
        setModel: async (id: string) => { models.push(id) },
        setMode: async () => {}, notifyCancel: () => {}, dispose: async () => {},
        prompt: async (id: string, blocks: unknown[]) => {
          prompts.push(blocks)
          onUpdate?.(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "saved" } })
          return { stopReason: "end_turn" }
        },
      } as any),
    })
    const user = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }] })
    const reply = { role: "assistant" as const, content: [
      { type: "text" as const, text: "sa" }, { type: "reasoning" as const, text: "hidden" }, { type: "text" as const, text: "ved" },
    ],
      providerOptions: { [ACP_PROVIDER_ID]: { acp: true } } }
    const lm = bridge.createLanguageModel("gemini-4-hydrogen")
    try {
      await lm.doGenerate({ headers: { "x-opencode-session-id": "root" }, prompt: [user("original")] })
      for (const text of ["original", "edited"]) {
        await lm.doGenerate({ headers: { "x-opencode-session-id": text }, prompt: [user(text), reply, user("follow-up")] })
      }
      expect(forks).toEqual(["new-1"])
      expect(models).toEqual(["new-1", "branch", "new-2"])
      expect(prompts[1]).toEqual([{ type: "text", text: "follow-up" }])
      expect(prompts[2][0].text).toContain("edited")
      expect(prompts[2][0].text).not.toContain("original")
    } finally {
      await bridge.disposeAll()
    }
  })

  test("flushes once at 60 ms and distinguishes queued calls at the 170 second MCP deadline", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const clock = yield* TestClock.make()
      const pending = Promise.withResolvers<{ stopReason: string }>()
      const prompts: AcpContentBlock[][] = []
      const bridge = new SessionBridgeManager(makeMockCtx(), ".", undefined, {
        clock,
        createProc: () => ({
          isClosed: false, initialize: async () => ({}), authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "native" }), setModel: async () => {},
          setMode: async () => {}, dispose: async () => {}, notifyCancel: () => {},
          prompt: (_id: string, blocks: AcpContentBlock[]) => { prompts.push(blocks); return pending.promise },
        } as any),
      })
      try {
        bridge.updateContextSnapshot("relay-test", executeSnapshot)
        const lm = bridge.createLanguageModel("gemini-helium")
        const request = lm.doStream({
          ...codeModeRequest([]), prompt: [{ role: "user", content: [{ type: "text", text: "start" }] }],
        })
        const { stream } = yield* Effect.promise(() => request)
        const replies: any[] = []
        const call = () => (bridge as any).handleIncomingMcpCall("relay-test", "execute", {}, new AbortController().signal)
          .then((reply: any) => replies.push(reply))
        const first = call()
        yield* clock.adjust("60 millis")
        const parts = yield* Effect.promise(() => readAllParts(stream))
        expect(parts.filter(p => p.type === "tool-call")).toHaveLength(1)
        const queued = call()
        yield* clock.adjust("169939 millis")
        expect(replies).toHaveLength(0)
        yield* clock.adjust("1 millis")
        expect(replies[0].content[0].text).toContain("Do not repeat")
        yield* clock.adjust("60 millis")
        yield* Effect.promise(() => Promise.all([first, queued]))
        expect(replies[1].isError).toBe(true)
        expect(replies[1].content[0].text).toContain("did not dispatch")
        const toolCallId = parts.find(p => p.type === "tool-call").toolCallId
        const data = "/9j/" + "A".repeat(36)
        const next = yield* Effect.promise(() => lm.doStream({ ...codeModeRequest([]), prompt: [{
          role: "tool", content: [{
            type: "tool-result", toolCallId, toolName: "execute",
            output: { type: "content", value: [{ type: "image-data", mediaType: "image/jpeg", data }] },
          }],
        }] }))
        expect(prompts).toHaveLength(2)
        expect(prompts[1].filter(block => block.type === "image")).toEqual([{ type: "image", mimeType: "image/jpeg", data }])
        pending.resolve({ stopReason: "end_turn" })
        yield* Effect.promise(() => readAllParts(next.stream))
        expect(replies).toHaveLength(2)
      } finally {
        pending.resolve({ stopReason: "end_turn" })
        yield* Effect.promise(() => bridge.disposeAll())
      }
    })))
  })

  test.each(["aborted", "failed", "ok", "upstream-error", "exit", "revoked", "disconnected", "disconnected-cooldown", "image-cooldown", "disconnected-aborted", "rejected-aborted"])("rechecks tool choice and propagates %s on continuation", async status => {
    const pending = Promise.withResolvers<{ stopReason: string }>()
    let cancels = 0
    const prompts: unknown[] = []
    const ctx = makeMockCtx()
    const bridge = new SessionBridgeManager(ctx, ".", undefined, {
      createProc: () => ({
        isClosed: false, restricted: status === "revoked", initialize: async () => ({}), authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "acp-relay" }), setModel: async () => {},
        setMode: async () => {}, dispose: async () => {}, notifyCancel: () => {},
        prompt: (_id: string, blocks: unknown[]) => { prompts.push(blocks); return pending.promise },
        cancel: async () => { cancels++; pending.resolve({ stopReason: "cancelled" }) },
      } as any),
    })
    const request = codeModeRequest([])
    try {
      bridge.updateContextSnapshot("relay-test", executeSnapshot)
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const first = await lm.doStream({ ...request, prompt: [{ role: "user", content: [{ type: "text", text: "start" }] }] })
      const session = (bridge as any).sessions.get("relay-test")
      const connection = new AbortController()
      const call = (signal = new AbortController().signal) => (bridge as any).handleIncomingMcpCall("relay-test", "execute", {}, signal)
      const result = call(connection.signal)
      ;(bridge as any).tryFlushToolCalls(session, session.activeTurn)
      const id = (await readAllParts(first.stream)).find(p => p.type === "tool-call").toolCallId
      const queued = call()
      if (status === "exit") {
        ;(bridge as any).handleProcExit(session, session.proc, 1, null)
        pending.resolve({ stopReason: "cancelled" })
      }
      const aborted = status.endsWith("aborted")
      const cooldown = status.endsWith("cooldown")
      if (status.startsWith("disconnected")) connection.abort()
      if (cooldown) {
        await Effect.runPromise(ctx.storage.set("antigravity-acp:cooldown:gemini", { until: Date.now() + 60_000 }))
      }
      if (status === "upstream-error" || status === "rejected-aborted") {
        pending.reject(Object.assign(new Error("invalid prompt"), { acpCode: -32602 }))
        expect((await result).isError).toBe(true)
      }
      if (aborted || status === "failed") bridge.captureToolResults("relay-test", [{ role: "tool", content: [{
        type: "tool-result", id, name: "execute", result: { type: "error", value: { error: { type: aborted ? "aborted" : status } } },
      }] }])
      const withImage = aborted || cooldown || status === "failed" || status === "upstream-error"
      const next = await lm.doStream({ ...request, toolChoice: { type: "none" }, prompt: [{
        role: "tool", content: [{ type: "tool-result", toolCallId: id, toolName: "execute", output: { type: "text", value: status } }],
      }, ...(withImage ? [{
        role: "user" as const, content: [
          { type: "text" as const, text: "Attached media from tool result:" },
          { type: "file" as const, mediaType: "image/jpeg", data: "/9j/" + "A".repeat(36) },
        ],
      }] : [])] })
      if (status === "revoked") {
        const rawInput = { ServerName: "opencode", ToolName: "execute" }
        ;(bridge as any).handleAcpUpdate(session, {
          sessionUpdate: "tool_call", name: "call_mcp_tool", toolCallId: "late", rawInput,
        }, "acp-relay")
        const decision = await (bridge as any).handlePermissionRequest(session, {
          toolCall: { name: "call_mcp_tool", rawInput },
          options: [{ kind: "allow_once", optionId: "yes" }, { kind: "reject_once", optionId: "no" }],
        })
        expect(decision.optionId).toBe("no")
      }
      expect(!!(await result).isError).toBe(status !== "ok" && status !== "revoked")
      expect(cancels).toBe((aborted && status !== "rejected-aborted") || cooldown ? 1 : 0)
      expect(session.contextSnapshot.mcpDescriptors).toEqual([])
      expect((await call()).isError).toBe(true)
      if (session.activeTurn) (bridge as any).tryFlushToolCalls(session, session.activeTurn)
      expect((await queued).isError).toBe(true)
      pending.resolve({ stopReason: "end_turn" })
      const parts = await readAllParts(next.stream)
      expect(parts.some(p => p.type === "tool-call")).toBe(false)
      if (status === "upstream-error") expect(parts.at(-1)?.error.statusCode).toBe(400)
      if (status === "exit") expect(parts.at(-1)?.error?.message).toContain("exited")
      if (aborted) expect(parts.at(-1)?.finishReason?.raw).toBe("tool_cancelled")
      if (cooldown) expect(parts.at(-1)?.finishReason?.raw).toBe("circuit_open")
      expect(prompts).toHaveLength(status === "disconnected" ? 2 : 1)
      if (status === "disconnected") {
        expect(JSON.stringify(prompts[1])).toContain(id)
        expect(JSON.stringify(prompts[1])).toContain(status)
      }
    } finally {
      pending.resolve({ stopReason: "cancelled" })
      await bridge.disposeAll()
    }
  })

  test.each(["running", "settled", "rejected"])("handles steering with a tool result (%s)", async state => {
    const first = Promise.withResolvers<any>()
    const second = Promise.withResolvers<any>()
    const prompts: any[] = []
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => ({
        isClosed: false, initialize: async () => ({}), authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "acp-relay" }), setModel: async () => {},
        setMode: async () => {}, notifyCancel: () => {}, dispose: async () => {},
        prompt: (_id: string, blocks: unknown[]) => {
          prompts.push(blocks)
          return prompts.length === 1 ? first.promise : second.promise
        },
      } as any),
    })
    try {
      bridge.updateContextSnapshot("relay-test", executeSnapshot)
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const user = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }] })
      const headers = { "x-opencode-session-id": "relay-test" }
      const initial = await lm.doStream({ prompt: [user("start")], headers })
      const result = (bridge as any).handleIncomingMcpCall("relay-test", "execute", {}, new AbortController().signal)
      const session = (bridge as any).sessions.get("relay-test")
      const turn = session.activeTurn
      ;(bridge as any).tryFlushToolCalls(session, turn)
      const call = (await readAllParts(initial.stream)).find(p => p.type === "tool-call")
      if (state === "settled") {
        first.resolve({ stopReason: "end_turn", usage: { inputTokens: 5 } })
        await session.settlingPrompt
        expect(turn.promptSettled).toBe(true)
      }
      const continuation = await lm.doStream({ headers, prompt: [user("start"), { role: "tool", content: [{
        type: "tool-result", toolCallId: call.toolCallId, toolName: "execute", output: { type: "text", value: "done" },
      }] }, user("one"), user("two")] })
      expect((await result).content[0].text).toBe("done")
      expect(prompts.slice(1)).toEqual([[{ type: "text", text: "one" }, { type: "text", text: "two" }]])
      if (state === "rejected") {
        second.reject(new Error("steer failed"))
        const parts = await readAllParts(continuation.stream)
        expect(parts.find(p => p.type === "error")?.error.message).toBe("steer failed")
        expect(session.settlingPrompt).toBeDefined()
        first.resolve({ stopReason: "cancelled" })
        await session.settlingPrompt
        expect(session.settlingPrompt).toBeUndefined()
        return
      }
      first.resolve({ stopReason: "end_turn", usage: { inputTokens: 5 } })
      await first.promise
      expect(session.activeTurn).toBe(turn)
      second.resolve({ stopReason: "end_turn", usage: { inputTokens: 7 } })
      const parts = await readAllParts(continuation.stream)
      expect(parts.filter(p => p.type === "finish")).toHaveLength(1)
      expect(parts.at(-1).providerMetadata[ACP_PROVIDER_ID].billedUsage.inputTokens).toBe(12)
    } finally {
      await bridge.disposeAll()
    }
  })

  test.each([0, 1, 2])("rejects late and %i queued relay calls after ACP settles while preserving dispatched results", async (count) => {
    let settle!: (value: any) => void
    const prompt = new Promise<any>((resolve) => { settle = resolve })
    const saving = Promise.withResolvers<void>()
    const saved = Promise.withResolvers<void>()
    const ctx = makeMockCtx()
    const set = ctx.storage.set
    ctx.storage.set = (key: string, value: unknown) => key === "antigravity-acp:catalog-cursor:relay-test"
      ? Effect.promise(() => {
          saving.resolve()
          return saved.promise
        }).pipe(Effect.andThen(set(key, value)))
      : set(key, value)
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
      createProc: () => ({
        isClosed: false, initialize: async () => ({}), authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "acp-relay" }), setModel: async () => {},
        setMode: async () => {}, notifyCancel: () => {}, dispose: async () => {},
        prompt: () => prompt,
      } as any),
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    bridge.updateContextSnapshot("relay-test", executeSnapshot)
    const headers = { "x-opencode-session-id": "relay-test" }
    const user = { role: "user", content: [{ type: "text", text: "Run tools" }] }
    const firstStream = (await lm.doStream({ prompt: [user], ...codeModeRequest(["notice"]) } as any)).stream
    const session = (bridge as any).sessions.get("relay-test")
    const turn = session.activeTurn
    const first = (bridge as any).handleIncomingMcpCall("relay-test", "execute", {}, new AbortController().signal)
    ;(bridge as any).tryFlushToolCalls(session, turn)
    const firstParts = await readAllParts(firstStream)
    const call = firstParts.find((p) => p.type === "tool-call")
    const abort = new AbortController()
    const queuedResults: any[] = []
    const queued = Array.from({ length: count }, () =>
      (bridge as any).handleIncomingMcpCall("relay-test", "execute", {}, abort.signal)
        .then((result: any) => { queuedResults.push(result) }),
    )
    settle({ stopReason: "end_turn" })
    await saving.promise
    let lateResult: any
    const late = (bridge as any).handleIncomingMcpCall("relay-test", "execute", {}, new AbortController().signal)
      .then((result: any) => { lateResult = result })
    await Promise.resolve()
    await Promise.resolve()
    try {
      expect(queuedResults.map((result) => result.isError)).toEqual(Array(count).fill(true))
      expect(lateResult?.isError).toBe(true)
      expect(turn.pendingMcpCalls.size).toBe(1)
      abort.abort()
      await Promise.all(queued)
      await late
      const continuation = await lm.doStream({
        prompt: [user, { role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId,
          toolName: "execute", output: { type: "text", value: "actual result" } }] }], headers,
      } as any)
      expect(await first).toEqual({ content: [{ type: "text", text: "actual result" }], isError: false })
      expect(session.activeTurn).toBe(turn)
      saved.resolve()
      const next = await readAllParts(continuation.stream)
      expect(next.filter((p) => p.type === "tool-call")).toHaveLength(0)
      expect(next.at(-1)?.finishReason?.unified).toBe("stop")
    } finally {
      saved.resolve()
      await bridge.disposeAll()
    }
  })

  async function streamToolUpdates(updates: readonly AcpSessionUpdate[]) {
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: ({ onUpdate }) => ({
        isClosed: false,
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "acp-native-tools" }),
        setModel: async () => {},
        setMode: async () => {},
        notifyCancel: () => {},
        dispose: async () => {},
        prompt: async (sessionId: string) => {
          for (const update of updates) onUpdate?.(sessionId, update)
          return { stopReason: "end_turn" }
        },
      } as any),
    })
    try {
      bridge.updateContextSnapshot("ses-native-tools", executeSnapshot)
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const { stream } = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Check the tool result" }] }],
        headers: { "x-opencode-session-id": "ses-native-tools" },
      })
      return await readAllParts(stream)
    } finally {
      await bridge.disposeAll()
    }
  }

  test("keeps the announced tool name on terminal updates with an omitted or changed name", async () => {
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "read", name: "read_file", status: "pending", rawInput: { Path: "/repo/a" } },
      { sessionUpdate: "tool_call", toolCallId: "run", name: "run_command", status: "in_progress", title: "Print directory", rawInput: { CommandLine: "pwd", WaitMsBeforeAsync: 1000 } },
      { sessionUpdate: "tool_call_update", toolCallId: "read", status: "completed", rawOutput: "file text" },
      { sessionUpdate: "tool_call_update", toolCallId: "run", name: "read_file", status: "failed", rawOutput: "command failed" },
    ])

    const calls = parts.filter((p) => p.type === "tool-call")
    expect(calls.map((p) => [p.toolCallId, p.toolName, JSON.parse(p.input), p.providerExecuted])).toEqual([
      ["read", "read", { filePath: "/repo/a" }, true],
      ["run", "bash", { description: "Print directory", command: "pwd" }, true],
    ])
    expect(calls.every((p) => p.providerMetadata?.["antigravity-acp"]?.acp === true)).toBe(true)
    expect(parts.filter((p) => p.type === "tool-input-start").every(
      (p) => p.providerMetadata?.["antigravity-acp"]?.acp === true,
    )).toBe(true)
    const results = parts.filter((p) => p.type === "tool-result")
    expect(results.map((p) => [p.toolCallId, p.toolName, p.result, p.isError])).toEqual([
      ["read", "read", "file text", false],
      ["run", "bash", "command failed", true],
    ])
  })

  test("does not emit mapped native parts for relayed MCP updates", async () => {
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "relay", name: "mcp_opencode_execute", kind: "execute", rawInput: { CommandLine: "pwd" } },
      { sessionUpdate: "tool_call_update", toolCallId: "relay", name: "run_command", status: "completed" },
    ])
    expect(parts.filter((p) => ["tool-input-start", "tool-call", "tool-result"].includes(p.type))).toEqual([])
  })

  test("keeps a mapped daemon command in the background when agy omits kind", async () => {
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "daemon", name: "run_command", status: "in_progress",
        rawInput: { CommandLine: "bun run dev", IsDaemon: true } },
    ])
    expect(parts.filter((p) => p.type === "tool-result")).toEqual([
      expect.objectContaining({ toolCallId: "daemon", toolName: "bash", result: expect.objectContaining({ status: "background" }) }),
    ])
  })

  test("restores legacy display names and raw inputs with native tools off", async () => {
    process.env.ANTIGRAVITY_ACP_NATIVE_TOOLS = "off"
    const rawInput = { CommandLine: "pwd", WaitMsBeforeAsync: 1000 }
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "run", name: "run_command", kind: "execute", title: "Directory", rawInput },
      { sessionUpdate: "tool_call_update", toolCallId: "run", status: "completed" },
    ])
    expect(parts.find((p) => p.type === "tool-call")).toMatchObject({
      toolName: "acp_run_command", input: JSON.stringify(rawInput), providerExecuted: true,
    })
    expect(parts.find((p) => p.type === "tool-result")?.toolName).toBe("acp_run_command")
  })

  test.skipIf(process.platform === "win32")("logs the first tool shape only after opt-in, with a private file and truncated strings", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-tool-log-"))
    const file = path.join(dir, "calls.jsonl")
    process.env.ANTIGRAVITY_ACP_DEBUG_TOOLS_FILE = file
    const rawInput = { sample: "x ".repeat(175), short: "value" }
    const updates = [
      { sessionUpdate: "tool_call", toolCallId: "a", name: "diagnostic_tool", kind: "other", rawInput },
      { sessionUpdate: "tool_call", toolCallId: "b", name: "diagnostic_tool", kind: "other", rawInput: { sample: "not first" } },
      { sessionUpdate: "tool_call", toolCallId: "c", name: "diagnostic_tool", kind: "execute", rawInput: { CommandLine: "pwd" } },
    ] as const
    try {
      await streamToolUpdates(updates)
      expect(fs.existsSync(file)).toBe(false)
      process.env.ANTIGRAVITY_ACP_DEBUG_TOOLS = "true"
      await streamToolUpdates(updates)
      expect(fs.existsSync(file)).toBe(false)
      process.env.ANTIGRAVITY_ACP_DEBUG_TOOLS = "1"
      await streamToolUpdates(updates)
      const lines = fs.readFileSync(file, "utf8").trimEnd().split("\n")
      expect(lines.map((line) => JSON.parse(line))).toEqual([
        { name: "diagnostic_tool", kind: "other", rawInput: { ...rawInput, sample: "x ".repeat(150) }, mappedTo: "acp_diagnostic_tool" },
        { name: "diagnostic_tool", kind: "execute", rawInput: { CommandLine: "pwd" }, mappedTo: "bash" },
      ])
      expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test.skipIf(process.platform === "win32")("refuses a symlink or a shared file without interrupting the tool stream", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-tool-log-"))
    const file = path.join(dir, "calls.jsonl")
    const link = path.join(dir, "link.jsonl")
    process.env.ANTIGRAVITY_ACP_DEBUG_TOOLS = "1"
    try {
      fs.writeFileSync(file, "unchanged", { mode: 0o600 })
      fs.symlinkSync(file, link)
      process.env.ANTIGRAVITY_ACP_DEBUG_TOOLS_FILE = link
      await streamToolUpdates([{ sessionUpdate: "tool_call", toolCallId: "a", name: "linked_log_shape", status: "completed" }])
      expect(fs.readFileSync(file, "utf8")).toBe("unchanged")
      fs.chmodSync(file, 0o644)
      process.env.ANTIGRAVITY_ACP_DEBUG_TOOLS_FILE = file
      const parts = await streamToolUpdates([{ sessionUpdate: "tool_call", toolCallId: "a", name: "shared_log_shape", status: "completed" }])
      expect(fs.readFileSync(file, "utf8")).toBe("unchanged")
      expect(parts.find((p) => p.type === "tool-result")?.toolName).toBe("acp_shared_log_shape")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("marks an unfinished tool as unknown with its original name when the turn ends", async () => {
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "run", name: "run_command", status: "pending", rawInput: { CommandLine: "pwd" } },
      { sessionUpdate: "tool_call_update", toolCallId: "run", status: "in_progress", kind: "execute" },
    ])

    const results = parts.filter((p) => p.type === "tool-result")
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({
      toolCallId: "run",
      toolName: "bash",
      result: { status: "unknown" },
      isError: true,
    })
    expect(parts.at(-1)?.finishReason?.unified).toBe("stop")
  })

  test("uses the result when the initial tool call already reports a terminal status", async () => {
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "read", kind: "read", status: "completed", rawInput: { Path: "/repo/a" }, rawOutput: "file text" },
    ])

    const results = parts.filter((p) => p.type === "tool-result")
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({
      toolCallId: "read",
      toolName: "read",
      result: "file text",
      isError: false,
    })
  })
})

describe("SessionBridgeManager lifecycle & cached discovery", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
  })

  test("post-dispose cached LanguageModelV3 returns non-retryable plugin_disposed stop stream", async () => {
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir")
    const cachedLm = bridge.createLanguageModel("gemini-4-neon")
    expect(bridge.getState("sess-1").cooldownUntil).toBeNull()

    await bridge.disposeAll()

    const res = await cachedLm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      headers: { "x-opencode-session-id": "sess-1" },
    } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.some((p) => p.type === "error")).toBe(false)
    const finish = parts.find((p) => p.type === "finish")
    expect(finish?.finishReason?.unified).toBe("stop")
    expect(finish?.finishReason?.raw).toBe("plugin_disposed")
  })

  test("mid-turn disposeAll() cleanly terminates stream with plugin_unloaded", async () => {
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir")
    const sessionObj = (bridge as any).getOrCreateSession("sess-active")
    let resolvedMcp!: (res: any) => void
    const mcpPromise = new Promise((resolve) => {
      resolvedMcp = resolve
    })
    const turnObj: any = {
      bufferedParts: [],
      partSeq: 0,
      activeNativeTools: new Map(),
      relayedUpdateIds: new Set(),
      pendingMcpCalls: new Map([
        [
          "call-1",
          {
            toolCallId: "call-1",
            mcpName: "execute",
            openCodeToolName: "execute",
            args: {},
            emittedToOpenCode: false,
            resolved: false,
            resolve: resolvedMcp,
          },
        ],
      ]),
      dispatchedCallIds: new Set(),
      promptSettled: false,
    }
    const activeStream = (bridge as any).createBoundStream(sessionObj, turnObj, undefined, () => {})
    sessionObj.activeTurn = turnObj
    ;(bridge as any).handleAcpUpdate(sessionObj, {
      sessionUpdate: "tool_call",
      toolCallId: "native-1",
      name: "run_command",
      status: "in_progress",
      rawInput: { CommandLine: "pwd" },
    })

    const streamReaderPromise = readAllParts(activeStream)
    await bridge.disposeAll()
    const midTurnParts = await streamReaderPromise
    const mcpResult = (await mcpPromise) as any
    expect(mcpResult.isError).toBe(true)
    expect(midTurnParts.some((p) => p.type === "error")).toBe(false)
    expect(midTurnParts.find((p) => p.type === "tool-result")).toMatchObject({
      toolCallId: "native-1",
      toolName: "bash",
      result: { status: "unknown" },
      isError: true,
    })
    const midFinish = midTurnParts.find((p) => p.type === "finish")
    expect(midFinish?.finishReason?.unified).toBe("stop")
    expect(midFinish?.finishReason?.raw).toBe("plugin_unloaded")
  })

  test("surfaces AgyNotFoundError as non-retryable agy_unavailable stream", async () => {
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir")
    ;(bridge as any).ensureAcpSession = async () => {
      throw new AgyNotFoundError("/missing/agy")
    }
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      headers: { "x-opencode-session-id": "sess-missing" },
    } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.some((p) => p.type === "error")).toBe(false)
    const text = parts
      .filter((p) => p.type === "text-delta")
      .map((p) => p.delta)
      .join("")
    expect(text).toContain("Antigravity CLI")
    const finish = parts.find((p) => p.type === "finish")
    expect(finish?.finishReason?.raw).toBe("agy_unavailable")
    await bridge.disposeAll()
  })

  test("exposes cooldownUntil when circuit breaker is tripped", async () => {
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir")
    ;(bridge as any).tripCircuitBreaker("RESOURCE_EXHAUSTED (code 429)")
    const st = bridge.getState("s3")
    expect(typeof st.cooldownUntil).toBe("number")
    expect(st.cooldownUntil!).toBeGreaterThan(Date.now())
    await bridge.disposeAll()
  })

  test("scopes cached catalogs by profile, restores deprecated models and revives returning models", async () => {
    const before = process.env.ANTIGRAVITY_ACP_PROFILE
    const ctx = makeMockCtx()
    const model = (id: string) => ({ id, name: id, defaultAcpModelId: id, variants: [] })
    let live: AcpDiscoveredModel[] = [{ ...model("old"), contextLimit: 128_000 }, model("active")]
    const open = (profile: string) => {
      process.env.ANTIGRAVITY_ACP_PROFILE = profile
      return new SessionBridgeManager(ctx, ".", undefined, { discoverModels: async () => live })
    }
    try {
      const a = open("a")
      await a.refreshModels()
      live = [model("active")]
      await a.refreshModels({ force: true })
      expect(a.getModels()[1]).toMatchObject({ id: "old", deprecated: true, contextLimit: 128_000 })
      expect(() => resolveAcpModelTarget(a.getModels(), "old")).toThrow("no longer advertised")
      const b = open("b")
      expect((await b.loadCachedModels()).stale).toBe(true)
      live = [model("different")]
      await b.refreshModels()
      expect(b.getModels().map(m => m.id)).toEqual(["different"])
      await expect(a.refreshModels({ force: true })).rejects.toThrow("authentication settings changed")
      await Promise.all([a.disposeAll(), b.disposeAll()])
      resetSharedCatalogForTests()
      const restored = open("a")
      expect((await restored.loadCachedModels()).stale).toBe(false)
      expect(restored.getModels()).toEqual(a.getModels())
      live = []
      await restored.refreshModels({ force: true })
      expect(restored.getModels()).toEqual(a.getModels())
      live = [model("old"), model("active")]
      await restored.refreshModels({ force: true })
      expect(restored.getModels()[0].deprecated).toBeFalsy()
      expect(restored.getModels()[0].contextLimit).toBe(128_000)
      await restored.disposeAll()
    } finally {
      if (before === undefined) delete process.env.ANTIGRAVITY_ACP_PROFILE
      else process.env.ANTIGRAVITY_ACP_PROFILE = before
    }
  })

  test("retains usage limits while installing a concurrently discovered catalog", async () => {
    const ctx = makeMockCtx()
    const model = { id: "gemini-helium", name: "Helium", defaultAcpModelId: "gemini-helium", variants: [] }
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<AcpDiscoveredModel[]>()
    const bridge = new SessionBridgeManager(ctx, ".", undefined, {
      discoverModels: () => { started.resolve(); return finish.promise },
      createProc: ({ onUpdate }) => ({
        isClosed: false, initialize: async () => ({}), authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "test", models: { availableModels: [{ modelId: model.id }] } }),
        setModel: async () => {}, setMode: async () => {}, dispose: async () => {},
        prompt: async (sid: string) => {
          await started.promise
          onUpdate?.(sid, { sessionUpdate: "usage_update", used: 512, size: 128_000 })
          finish.resolve([model, { ...model, id: "added", defaultAcpModelId: "added" }])
          return { stopReason: "end_turn" }
        },
      } as any),
    })
    try {
      const request = await bridge.createLanguageModel(model.id).doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "start" }] }],
      })
      const refreshed = await bridge.refreshModels({ force: true })
      await readAllParts(request.stream)
      expect(refreshed.models.map(m => m.id)).toEqual([model.id, "added"])
      expect(refreshed.models[0].contextLimit).toBe(128_000)
      resetSharedCatalogForTests()
      const restored = new SessionBridgeManager(ctx, ".")
      await restored.loadCachedModels()
      expect(restored.getModels()).toEqual(refreshed.models)
      await restored.disposeAll()
    } finally {
      await bridge.disposeAll()
    }
  })

  test("drains an in-flight discovery failure on unload and blocks another discovery after reload", async () => {
    const ctx = makeMockCtx()
    const started = Promise.withResolvers<void>()
    const discovery = Promise.withResolvers<AcpDiscoveredModel[]>()
    let calls = 0
    const open = () => new SessionBridgeManager(ctx, ".", undefined, {
      discoverModels: () => {
        calls++
        started.resolve()
        return discovery.promise
      },
    })
    const bridge = open()
    const refresh = bridge.refreshModelsInBackground()
    await started.promise
    let unloaded = false
    const closed = bridge.disposeAll().then(() => { unloaded = true })
    await new Promise<void>(resolve => setImmediate(resolve))
    const closedBeforeFailure = unloaded
    discovery.reject(Object.assign(new Error("Rate limit exceeded"), {
      acpCode: -32603, acpData: { status: "RESOURCE_EXHAUSTED", retryDelay: "381s" },
    }))
    await closed
    const restored = open()
    try {
      expect(await refresh).toBe(false)
      expect(closedBeforeFailure).toBe(false)
      await expect(restored.refreshModels({ force: true })).rejects.toThrow("cooldown")
      expect(calls).toBe(1)
    } finally {
      await restored.disposeAll()
    }
  })

  test("shares only in-flight discoveries and serializes overlapping catalog updates through unload", async () => {
    const ctx = makeMockCtx()
    const id = "gemini-helium"
    const model = { id, name: "Helium", defaultAcpModelId: id, variants: [] }
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const set = ctx.storage.set
    const writes: number[] = []
    ctx.storage.set = (key: string, value: string) => !key.includes("model-catalog") ? set(key, value) : Effect.gen(function* () {
      const size = JSON.parse(value).models[0].contextLimit
      if (size === 64_000) {
        started.resolve()
        yield* Effect.promise(() => release.promise)
      }
      writes.push(size)
      yield* set(key, value)
    })
    let calls = 0
    const bridge = new SessionBridgeManager(ctx, ".", undefined, {
      discoverModels: async () => {
        calls++
        if (calls === 1) throw new Error("discovery unavailable")
        if (calls === 2) return []
        return [{ ...model, contextLimit: 64_000 }]
      },
    })
    const refresh = () => bridge.refreshModels({ force: true })
    try {
      const failed = await Promise.allSettled([refresh(), refresh()])
      expect(failed.map(result => result.status)).toEqual(["rejected", "rejected"])
      expect(calls).toBe(1)
      await refresh()
      expect(calls).toBe(2)
      const installing = refresh()
      await started.promise
      ;(bridge as any).saveCatalog([{ ...model, contextLimit: 128_000 }])
      let unloaded = false
      const closed = bridge.disposeAll().then(() => { unloaded = true })
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(unloaded).toBe(false)
      release.resolve()
      await Promise.all([installing, closed])
      expect(calls).toBe(3)
      expect(writes).toEqual([64_000, 128_000])
      resetSharedCatalogForTests()
      const restored = new SessionBridgeManager(ctx, ".")
      await restored.loadCachedModels()
      expect(restored.getModels()[0].contextLimit).toBe(128_000)
      await restored.disposeAll()
    } finally {
      release.resolve()
      await bridge.disposeAll()
    }
  })

  test("deduplicates live discovery and loads fresh catalog from storage cache", async () => {
    const liveModels: AcpDiscoveredModel[] = [
      {
        id: "gemini-4-carbon",
        name: "Gemini 4 Carbon",
        family: "gemini-4-carbon",
        defaultAcpModelId: "gemini-4-carbon-high",
        variants: [{ id: "high", acpModelId: "gemini-4-carbon-high", thoughtLevel: "high" }],
      },
    ]

    let discoverCalls = 0
    let reloadNotifications = 0
    const ctx = makeMockCtx()
    const discoverModels = async () => {
      discoverCalls++
      await new Promise((r) => setTimeout(r, 15))
      return liveModels
    }

    const b1 = new SessionBridgeManager(ctx, "/tmp/w1", undefined, {
      onCatalogChanged: () => reloadNotifications++,
      discoverModels,
    })
    const b2 = new SessionBridgeManager(ctx, "/tmp/w2", undefined, {
      onCatalogChanged: () => reloadNotifications++,
      discoverModels,
    })

    const c1 = await b1.loadCachedModels()
    const c2 = await b2.loadCachedModels()
    expect(c1.stale).toBe(true)
    expect(c2.stale).toBe(true)

    const [changed1, changed2] = await Promise.all([
      b1.refreshModelsInBackground(),
      b2.refreshModelsInBackground(),
    ])
    expect(discoverCalls).toBe(1)
    expect(changed1).toBe(true)
    expect(changed2).toBe(true)
    expect(reloadNotifications).toBe(2)
    expect(b1.getModels().map((m) => m.id)).toEqual(["gemini-4-carbon"])

    // Simulate fresh server restart where memory cache is cleared but storage persists
    resetSharedCatalogForTests()
    let warmDiscoverCalls = 0
    const b3 = new SessionBridgeManager(ctx, "/tmp/w1", undefined, {
      discoverModels: async () => {
        warmDiscoverCalls++
        return liveModels
      },
    })
    const c3 = await b3.loadCachedModels()
    expect(c3.stale).toBe(false)
    expect(c3.changed).toBe(true)
    expect(b3.getModels().map((m) => m.id)).toEqual(["gemini-4-carbon"])
    expect(warmDiscoverCalls).toBe(0)

    await Promise.all([b1.disposeAll(), b2.disposeAll(), b3.disposeAll()])
  })
})

describe("Model catalog & family visibility", () => {
  test("does not prompt when agy rejects a requested effort or reports a different one", async () => {
    let prompts = 0
    let selections = 0
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => ({
        initialize: async () => ({}), authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "effort" }), hasThoughtLevel: true,
        setMode: async () => {}, setModel: async () => {},
        setConfigOption: async () => {
          if (++selections === 1) throw new Error("selection failed")
          return { configOptions: [{ id: "thought_level", currentValue: "high" }] }
        },
        prompt: async () => { prompts++; return { stopReason: "end_turn" } },
        dispose: async () => {},
      } as any),
    })
    try {
      const send = () => bridge.createLanguageModel("gemini-4-hydrogen").doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        headers: { "x-opencode-session-id": "effort", "x-opencode-variant": "low" },
      })
      await expect(send()).rejects.toThrow("selection failed")
      await expect(send()).rejects.toThrow("agy selected")
      expect(prompts).toBe(0)
    } finally {
      await bridge.disposeAll()
    }
  })

  test("rejects an unavailable variant instead of quietly using the default effort", () => {
    expect(() => resolveAcpModelTarget(FALLBACK_MODELS, "gemini-4-hydrogen", "invalid")).toThrow("Unsupported reasoning effort")
  })

  test("treats variant 'default' as unspecified for known and unknown models", () => {
    const helium = resolveAcpModelTarget(FALLBACK_MODELS, "gemini-helium", "default")
    expect(helium).toEqual(resolveAcpModelTarget(FALLBACK_MODELS, "gemini-helium"))
    const unknown = resolveAcpModelTarget(FALLBACK_MODELS, "custom-model", "default")
    expect(unknown).toEqual({ baseModelId: "custom-model", acpModelId: "custom-model", thoughtLevel: undefined })
  })

  test("serializes concurrent foreground startups instead of throwing 'already starting'", async () => {
    const gate = Promise.withResolvers<void>()
    let setups = 0
    let promptCalls = 0
    const ctx = makeMockCtx()
    ctx.session.get = () => Effect.succeed({ id: "serial-ses", location: { directory: "." } })
    const bridge = new SessionBridgeManager(ctx, ".", undefined, {
      createProc: () => ({
        isClosed: false, restricted: true, supportsFork: true,
        initialize: async () => ({}), authenticate: async () => ({}),
        newSession: async () => {
          setups++
          if (setups === 1) await gate.promise
          return { sessionId: `acp-serial-${setups}` }
        },
        resumeSession: async (p) => ({ sessionId: p.sessionId }),
        closeSession: async () => {},
        setMode: async () => {}, setModel: async () => {}, notifyCancel: () => {}, dispose: async () => {},
        prompt: async () => {
          promptCalls++
          return { stopReason: "end_turn" }
        },
      }),
    })
    try {
      const lm = bridge.createLanguageModel("gemini-helium")
      const req = (text: string) => lm.doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text }] }],
        headers: { "x-opencode-session-id": "serial-ses", "x-opencode-variant": "default" },
      })
      const p1 = req("first")
      const p2 = req("second")
      await new Promise((r) => setTimeout(r, 20))
      gate.resolve()
      const [r1, r2] = await Promise.all([p1, p2])
      expect(r1.finishReason.unified).toBe("stop")
      expect(r2.finishReason.unified).toBe("stop")
      expect(promptCalls).toBe(2)
    } finally {
      await bridge.disposeAll()
    }
  })

  test("keeps foreground Semaphore permit locked for C when waiting caller B aborts while A holds it", async () => {
    const ctx = makeMockCtx()
    const bridge = new SessionBridgeManager(ctx, ".")
    try {
      const s = (bridge as any).getOrCreateSession("lock-abort-ses")
      let releaseA!: () => void
      const holdA = Effect.runPromise(
        s.foregroundLock.withPermit(
          Effect.uninterruptible(
            Effect.acquireUseRelease(
              Effect.sync(() => { s.foregroundReserved = true }),
              () => Effect.promise(() => new Promise<void>((resolve) => { releaseA = resolve })),
              () => Effect.sync(() => { s.foregroundReserved = false }),
            ),
          ),
        ),
      )
      await new Promise((r) => setTimeout(r, 10))
      expect(s.foregroundReserved).toBe(true)

      const acB = new AbortController()
      let bRan = false
      const waitB = Effect.runPromise(
        s.foregroundLock.withPermit(Effect.sync(() => { bRan = true })),
        { signal: acB.signal },
      ).catch(() => "aborted")
      acB.abort()
      expect(await waitB).toBe("aborted")
      expect(bRan).toBe(false)

      let cRan = false
      const waitC = Effect.runPromise(
        s.foregroundLock.withPermit(Effect.sync(() => { cRan = true })),
      )
      await new Promise((r) => setTimeout(r, 15))
      expect(cRan).toBe(false)
      expect(s.foregroundReserved).toBe(true)

      releaseA()
      await Promise.all([holdA, waitC])
      expect(cRan).toBe(true)
      expect(s.foregroundReserved).toBe(false)
    } finally {
      await bridge.disposeAll()
    }
  })

  test("keeps live session when only a tool description changes", async () => {
    let newSessions = 0
    const ctx = makeMockCtx()
    ctx.session.get = () => Effect.succeed({ id: "desc-ses", location: { directory: "." } })
    const bridge = new SessionBridgeManager(ctx, ".", undefined, {
      createProc: (opts) => {
        let sid = ""
        return {
          isClosed: false, restricted: true, supportsFork: true,
          initialize: async () => ({}), authenticate: async () => ({}),
          newSession: async () => {
            sid = `acp-desc-${++newSessions}`
            return { sessionId: sid }
          },
          resumeSession: async (p) => ({ sessionId: p.sessionId }),
          closeSession: async () => {},
          setMode: async () => {}, setModel: async () => {}, notifyCancel: () => {}, dispose: async () => {},
          prompt: async () => {
            opts.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } })
            return { stopReason: "end_turn" }
          },
        }
      },
    })
    try {
      const headers = { "x-opencode-session-id": "desc-ses", "x-opencode-variant": "low" }
      const lm = bridge.createLanguageModel("gemini-helium")
      const u1 = { role: "user" as const, content: [{ type: "text" as const, text: "one" }] }
      const a1 = { role: "assistant" as const, content: [{ type: "text" as const, text: "ok", providerOptions: { [ACP_PROVIDER_ID]: { acp: true } } }] }
      const u2 = { role: "user" as const, content: [{ type: "text" as const, text: "two" }] }
      const a2 = { role: "assistant" as const, content: [{ type: "text" as const, text: "ok", providerOptions: { [ACP_PROVIDER_ID]: { acp: true } } }] }
      const u3 = { role: "user" as const, content: [{ type: "text" as const, text: "three" }] }
      bridge.updateContextSnapshot("desc-ses", {
        systemText: "", agent: "build",
        tools: { execute: { description: "Run JS v1", input: { type: "object" } } },
      })
      await lm.doGenerate({ prompt: [u1], headers })
      expect(newSessions).toBe(1)
      bridge.updateContextSnapshot("desc-ses", {
        systemText: "", agent: "build",
        tools: { execute: { description: "Run JS v2 (updated skill text)", input: { type: "object" } } },
      })
      await lm.doGenerate({ prompt: [u1, a1, u2], headers })
      expect(newSessions).toBe(1)
      // Schema change must still open a new session so agy re-fetches MCP tools/list.
      bridge.updateContextSnapshot("desc-ses", {
        systemText: "", agent: "build",
        tools: { execute: { description: "Run JS v2", input: { type: "object", properties: { code: { type: "string" } } } } },
      })
      await lm.doGenerate({ prompt: [u1, a1, u2, a2, u3], headers })
      expect(newSessions).toBe(2)
    } finally {
      await bridge.disposeAll()
    }
  })

  test("FALLBACK_MODELS includes Helium Low on a cold start and distinct families", () => {
    expect(FALLBACK_MODELS.find(m => m.id === "gemini-helium")?.variants).toContainEqual({
      id: "low", acpModelId: "gemini-helium-low", thoughtLevel: "low",
    })
    const families = new Set<string>()
    let totalTargets = 0
    for (const m of FALLBACK_MODELS) {
      expect(m.name).not.toContain("(ACP)")
      expect(m.family).toBe(m.id)
      expect(families.has(m.family!)).toBe(false)
      families.add(m.family!)
      totalTargets += m.variants.length > 0 ? m.variants.length : 1
    }
    expect(totalTargets).toBe(27)
    expect(FALLBACK_MODELS.find((m) => m.id === "gemini-pro-orchestrator-neon")?.name).toBe(
      "Orchestrator (Neon)",
    )
    expect(FALLBACK_MODELS.find((m) => m.id === "gemini-pro-orchestrator-g1-pro")?.name).toBe(
      "Orchestrator (Argon)",
    )
  })

  test("buildModelCatalog strips (ACP), discovers extra suffixes and standalone models", () => {
    const cat1 = buildModelCatalog({
      models: {
        availableModels: [{ modelId: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium) (ACP)" }],
      },
      configOptions: [
        { id: "model", options: [{ value: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium) (ACP)" }] },
      ],
    })
    expect(cat1[0].name).toBe("GPT-OSS 120B (Medium)")
    expect(cat1[0].family).toBe("gpt-oss-120b-medium")

    const cat2 = buildModelCatalog({
      models: {
        availableModels: [
          { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
          { modelId: "gemini-4-neon-minimal", name: "Gemini 4 Neon (Minimal)" },
          { modelId: "gemini-4-carbon", name: "Gemini 4 Carbon" },
        ],
      },
      configOptions: [
        { id: "model", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] },
        { id: "thought_level", options: [{ value: "low" }, { value: "high" }] },
      ],
    })
    expect(cat2).toHaveLength(2)
    expect(cat2[0].variants.map((v) => v.id)).toEqual(["low", "minimal"])
    expect(cat2[0].family).toBe("gemini-4-neon")
    expect(cat2[1].id).toBe("gemini-4-carbon")
    expect(cat2[1].family).toBe("gemini-4-carbon")
  })
})

describe("History sanitizer & cross-model context handoff", () => {
  test("history follows visible content across reasoning splits and reordered arguments", () => {
    const digest = (content: any[]) => historyDigest(".", true, [{ role: "assistant", content }])
    const text = (text: string) => ({ type: "text", text })
    const split = [text("hello "), { type: "reasoning", text: "thinking" }, text("world")]
    expect(digest(split)).toBe(historyDigest(".", true, [], undefined, "hello world"))
    expect(digest(split)).not.toBe(digest([text("hello"), text("world")]))
    const call = (input: object) => ({ type: "tool-call", toolName: "read", toolCallId: "a", input })
    expect(digest([call({ nested: { a: 1, b: 2 } })])).toBe(digest([call({ nested: { b: 2, a: 1 } })]))
    expect(digest([text("a"), call({}), text("b")])).not.toBe(digest([text("ab"), call({})]))
  })

  test("keeps lowered tool media out of human steering and handoff, including after a restart", () => {
    const label = "Attached media from tool result:"
    const user = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }] })
    const media = { role: "user" as const, content: [...user(label).content,
      { type: "file" as const, mediaType: "image/png", filename: "screen.png", data: "iVBORw0KGgo=" }] }
    const tool = { role: "tool" as const, content: [{
      type: "tool-result" as const, toolName: "execute", toolCallId: "id", output: { type: "text" as const, value: "ok" },
    }] }
    const prompt = [tool, media, user("one"), user("two")]
    expect(buildThinAcpPromptBlocks(prompt)).toEqual([...user("one").content, ...user("two").content])
    expect(buildTextOnlyHandoffPromptBlocks(prompt)).toEqual(buildThinAcpPromptBlocks(prompt))
    expect(compactionPrompt(prompt)[1].text).toStartWith("[TOOL]:")
    expect(compactionPrompt(prompt)[1].text).toContain("screen.png")
    const interleaved = [tool, { role: "system" as const, content: "system" }, media, user("one"), user("two")]
    expect(compactionPrompt(interleaved)).toEqual(compactionPrompt(prompt))
    expect(historyDigest(".", true, interleaved)).toBe(historyDigest(".", true, prompt))
    expect(buildThinAcpPromptBlocks([media])[0].text).toBe(label)
    expect(buildThinAcpPromptBlocks([tool, { ...media, content: [...media.content, ...user("keep").content] }]).at(-1)?.text).toBe("keep")
  })

  test("recovers a single lowered tool image without a hook, preserving inline images and excluding other files", () => {
    const inline = "A".repeat(40)
    const data = new Uint8Array([1, 2, 3])
    const upload = { role: "user" as const, content: [{ type: "file" as const, mediaType: "image/png", data: "B".repeat(40) }] }
    const { results, updates } = relayContinuation([
      { role: "tool", content: [{
        type: "tool-result", toolCallId: "one", toolName: "read",
        output: { type: "content", value: [{ type: "image-data", mediaType: "image/png", data: inline }] },
      }] },
      { role: "user", content: [
        { type: "text", text: "Attached media from tool result:" },
        { type: "file", mediaType: "image/jpeg", data },
        { type: "file", mediaType: "image/jpeg", data: new URL("file:///private/a.jpg") },
      ] },
      upload,
    ], new Set(["one"]), new Map())
    expect(updates).toEqual([upload])
    expect(results.get("one")?.images).toEqual([
      { type: "image", mimeType: "image/png", data: inline },
      { type: "image", mimeType: "image/jpeg", data: "AQID" },
    ])
    expect(results.get("one")?.text).toEqual(["[Attachment image/jpeg]"])
  })

  test("bounds compactionPrompt under MAX_PROMPT_BYTES while pinning checkpoint summary and newest context", () => {
    const summary = { role: "user" as const, content: [{ type: "text" as const, text: "<conversation-checkpoint>\nKeep this summary.\n</conversation-checkpoint>" }] }
    const hugeTool = (id: string) => ({
      role: "tool" as const,
      content: [{ type: "tool-result" as const, toolCallId: id, toolName: "execute", output: { type: "text" as const, value: "x".repeat(5500) } }],
    })
    const prompt = [summary, ...Array.from({ length: 60 }, (_, i) => hugeTool(`t${i}`))]
    const blocks = compactionPrompt(prompt, { maxBytes: 8_000 })
    const total = blocks.reduce((sum, b) => sum + (b.type === "text" ? Buffer.byteLength(b.text, "utf8") : 0), 0)
    expect(total).toBeLessThanOrEqual(8_000)
    expect(blocks[0]?.text).toContain("Keep this summary.")
    expect(blocks.some((b) => b.type === "text" && b.text.includes("omitted"))).toBe(true)
  })

  test("compactionPrompt respects tiny multibyte UTF-8 budgets without replacement chars or overrunning maxBytes", () => {
    const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "你好世界测试字符串" }] }]
    const blocks = compactionPrompt(prompt, { maxBytes: 10 })
    const text = blocks.map(b => b.type === "text" ? b.text : "").join("")
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(10)
    expect(text).not.toContain("\uFFFD")
  })

  test("compactionPrompt preserves assistant prose when Stage 1 shrinks tool outputs", () => {
    const prompt = [
      {
        role: "assistant" as const,
        content: [
          { type: "text" as const, text: "Important analysis prose that must survive compaction." },
          { type: "tool-result" as const, toolCallId: "n1", toolName: "acp_manage_task", output: { type: "text" as const, value: "y".repeat(2000) } } as any,
        ],
      },
      ...Array.from({ length: 10 }, (_, i) => ({
        role: "tool" as const,
        content: [{ type: "tool-result" as const, toolCallId: `t${i}`, toolName: "execute", output: { type: "text" as const, value: "z".repeat(4000) } }],
      })),
    ]
    const blocks = compactionPrompt(prompt, { maxBytes: 4_000 })
    expect(blocks.some(b => b.type === "text" && b.text.includes("Important analysis prose"))).toBe(true)
    const total = blocks.reduce((sum, b) => sum + (b.type === "text" ? Buffer.byteLength(b.text, "utf8") : 0), 0)
    expect(total).toBeLessThanOrEqual(4_000)
  })

  test("historyDigest handles split prose around ACP native tools, mapped tools without tool-result providerExecuted, same-provider switches, and keeps client acp_* tools", () => {
    const expected = historyDigest(".", true, [], undefined, "Before After")
    const splitWithAcpManage = historyDigest(".", true, [{
      role: "assistant",
      content: [
        { type: "text", text: "Before " },
        { type: "tool-call", toolCallId: "n1", toolName: "acp_manage_task", input: { action: "status" }, providerExecuted: true } as any,
        { type: "tool-result", toolCallId: "n1", toolName: "acp_manage_task", output: { type: "text", value: "running" } } as any,
        { type: "text", text: "After" },
      ],
    }])
    expect(splitWithAcpManage).toBe(expected)

    // Mapped native tool (e.g. Pure ACP "read"): tool-call may lose providerOptions on same-provider model switch;
    // OpenCode omits providerExecuted on tool-result (aisdk.ts:588-599).
    const mappedSwitched = historyDigest(".", false, [{
      role: "assistant",
      content: [
        { type: "text", text: "Before " },
        { type: "tool-call", toolCallId: "n2", toolName: "read", input: { path: "a.ts" }, providerExecuted: true } as any,
        { type: "tool-result", toolCallId: "n2", toolName: "read", output: { type: "text", value: "ok" }, providerOptions: { [ACP_PROVIDER_ID]: { acp: true } } } as any,
        { type: "text", text: "After" },
      ],
    }])
    expect(mappedSwitched).toBe(historyDigest(".", false, [], undefined, "Before After"))

    // Client-executed tool named acp_* MUST still affect the digest.
    const clientAcpA = historyDigest(".", true, [{
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: "c1", toolName: "acp_custom", input: { a: 1 }, providerExecuted: false } as any],
    }])
    const clientAcpB = historyDigest(".", true, [{
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: "c1", toolName: "acp_custom", input: { a: 2 }, providerExecuted: false } as any],
    }])
    expect(clientAcpA).not.toBe(clientAcpB)
  })

  test("applyCheckpoint accounts for preamble, guidanceDelta and catalog updates inside MAX_PROMPT_BYTES", async () => {
    let sentBlocks: any[] = []
    const ctx = makeMockCtx()
    ctx.session.get = () => Effect.succeed({ id: "budget-ses", location: { directory: "." } })
    const bridge = new SessionBridgeManager(ctx, ".", undefined, {
      readPreamble: () => "PREAMBLE_".repeat(500),
      createProc: () => ({
        isClosed: false, restricted: true, supportsFork: true, systemPromptAppendMode: "append",
        initialize: async () => ({}), authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "acp-budget" }),
        setMode: async () => {}, setModel: async () => {}, notifyCancel: () => {}, dispose: async () => {},
        prompt: async (_sid, blocks) => {
          sentBlocks = blocks
          return { stopReason: "end_turn" }
        },
      }),
    })
    try {
      const prompt = [
        { role: "user" as const, content: [{ type: "text" as const, text: "<conversation-checkpoint>\nSummary\n</conversation-checkpoint>" }] },
        ...Array.from({ length: 45 }, (_, i) => ({
          role: "tool" as const,
          content: [{ type: "tool-result" as const, toolCallId: `c${i}`, toolName: "execute", output: { type: "text" as const, value: "B".repeat(5500) } }],
        })),
        { role: "user" as const, content: [{ type: "text" as const, text: "TAIL_MARKER_123" }] },
      ]
      await bridge.createLanguageModel("gemini-helium").doGenerate({
        prompt,
        headers: { "x-opencode-session-id": "budget-ses", "x-opencode-request-kind": "primary" },
        tools: [{ type: "function", name: "execute", description: "run", inputSchema: { type: "object" } }],
        providerOptions: {
          [ACP_PROVIDER_ID]: {
            antigravityCheckpoint: "msg_cp_1",
            antigravityCodeModeGuidance: { routing: "R".repeat(4000) },
            antigravityCodeModeUpdates: [{ id: "u1", text: "U".repeat(8000) }],
          },
        },
      })
      const totalBytes = sentBlocks.reduce((sum, b) => sum + (b.type === "text" ? Buffer.byteLength(b.text, "utf8") : 0), 0)
      expect(totalBytes).toBeLessThanOrEqual(160_000)
      expect(sentBlocks.at(-1)?.text).toContain("TAIL_MARKER_123")
      expect(sentBlocks[0]?.text).toContain("PREAMBLE_")
    } finally {
      await bridge.disposeAll()
    }
  })

  test("strips internal signatures and recognizes API error warnings", () => {
    expect(stripUnsafeInternalLines("keep\ntools.opencode.session_move()\nsession_move\nok")).toBe(
      "keep\nok",
    )
    expect(API_ERROR_ABORT_PATTERN.test("⚠ API error (attempt 1): RESOURCE_EXHAUSTED (code 429)")).toBe(
      true,
    )
    expect(API_ERROR_ABORT_PATTERN.test("Normal response chunk")).toBe(false)
  })

  test("keeps a batch of steers live and ordered during thin prompts and handoff", () => {
    const prompt = ["one", "two"].map(text => ({ role: "user" as const, content: [{ type: "text" as const, text }] }))
    const expected = [{ type: "text", text: "one" }, { type: "text", text: "two" }]
    expect(buildThinAcpPromptBlocks(prompt)).toEqual(expected)
    expect(buildTextOnlyHandoffPromptBlocks(prompt)).toEqual(expected)
  })

  test("thin prompt blocks send ONLY the raw latest human prompt (zero replay)", () => {
    const thinBlocks = buildThinAcpPromptBlocks(
      [
        { role: "user", content: [{ type: "text", text: "Secret codeword is ALPHA_9" }] },
        { role: "assistant", content: [{ type: "text", text: "Noted codeword ALPHA_9." }] },
        { role: "user", content: [{ type: "text", text: "Now switch to Antigravity and repeat it" }] },
      ] as any,
    )
    expect(thinBlocks).toHaveLength(1)
    expect((thinBlocks[0] as any).text).toBe("Now switch to Antigravity and repeat it")
    expect(JSON.stringify(thinBlocks)).not.toContain("ALPHA_9")
    expect(JSON.stringify(thinBlocks)).not.toContain("conversation_context_from_other_models")
    expect(JSON.stringify(thinBlocks)).not.toContain("workspace_tools_bridge")
    expect(JSON.stringify(thinBlocks)).not.toContain("workspace_context")

    const thinAfterAcp = buildThinAcpPromptBlocks(
      [
        { role: "user", content: [{ type: "text", text: "First ACP prompt" }] },
        {
          role: "assistant",
          content: [{ type: "text", text: "ACP already knows this" }],
          providerOptions: { "antigravity-acp": { acp: true } },
        },
        { role: "user", content: [{ type: "text", text: "Back to ACP now" }] },
      ] as any,
    )
    expect(thinAfterAcp).toHaveLength(1)
    expect((thinAfterAcp[0] as any).text).toBe("Back to ACP now")

    const thinImages = buildThinAcpPromptBlocks(
      [
        {
          role: "user",
          content: [
            { type: "text", text: "Look at this" },
            { type: "file", data: `data:image/png;base64,${Buffer.from("imgbytes").toString("base64")}`, mediaType: "image/png", filename: "shot.png" },
          ],
        },
      ] as any,
    )
    expect(thinImages).toHaveLength(2)
    expect((thinImages[0] as any).text).toBe("Look at this")
    expect((thinImages[1] as any).type).toBe("image")

    // Non-data: strings are NOT inline base64 — they fall back to a placeholder.
    const thinPlainStringFile = buildThinAcpPromptBlocks(
      [
        {
          role: "user",
          content: [
            { type: "text", text: "Look at this" },
            { type: "file", data: Buffer.from("imgbytes").toString("base64"), mediaType: "image/png", filename: "shot.png" },
          ],
        },
      ] as any,
    )
    expect(thinPlainStringFile).toHaveLength(2)
    expect((thinPlainStringFile[1] as any).type).toBe("text")
    expect((thinPlainStringFile[1] as any).text).toContain("[Attached file: shot.png (image/png)]")
  })

  test("hasNonAcpAssistantHistory locks threads with foreign model turns", () => {
    expect(hasNonAcpAssistantHistory([{ role: "user", content: [{ type: "text", text: "hi" }] }] as any)).toBe(false)
    expect(
      hasNonAcpAssistantHistory([
        { role: "user", content: [{ type: "text", text: "hi" }] },
        { role: "assistant", content: [{ type: "text", text: "foreign model reply" }] },
      ] as any),
    ).toBe(true)
    expect(
      hasNonAcpAssistantHistory([
        { role: "user", content: [{ type: "text", text: "hi" }] },
        {
          role: "assistant",
          content: [{ type: "text", text: "ACP reply" }],
          providerOptions: { "antigravity-acp": { acp: true } },
        },
        { role: "user", content: [{ type: "text", text: "follow-up" }] },
      ] as any),
    ).toBe(false)
  })

  test("resolveAcpAuthMethod honors override, GEMINI_API_KEY, and oauth-personal default", () => {
    expect(resolveAcpAuthMethod({ ANTIGRAVITY_ACP_AUTH_METHOD: "agent-platform" } as any)).toBe("agent-platform")
    expect(resolveAcpAuthMethod({ GEMINI_API_KEY: "key-123" } as any)).toBe("gemini-api-key")
    expect(
      resolveAcpAuthMethod({
        ANTIGRAVITY_ACP_AUTH_METHOD: "gemini-api-key",
        GEMINI_API_KEY: "key-123",
      } as any),
    ).toBe("gemini-api-key")
    expect(resolveAcpAuthMethod({} as any)).toBe("oauth-personal")
  })

  test("thin-mode bridge defaults to Code Mode and hands off non-ACP history without a thread lock", async () => {
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir")
    const initial = bridge.getState("thin-sess")
    expect(initial.codeModeEnabled).toBe(true)
    expect(initial.relayedToolCount).toBe(0)

    bridge.updateContextSnapshot("thin-sess", {
      systemText: "",
      agent: "build",
      tools: { read: { description: "r", input: { type: "object" } } },
    })
    expect(bridge.getState("thin-sess").relayedToolCount).toBe(1)

    bridge.updateContextSnapshot("thin-sess", {
      systemText: "",
      agent: "build",
      tools: { mytool: { description: "r", input: { type: "object" } } },
    })
    expect(bridge.getState("thin-sess").relayedToolCount).toBe(1)

    const disabled = await bridge.setCodeMode("thin-sess", false)
    expect(disabled.codeModeEnabled).toBe(false)
    expect(disabled.relayedToolCount).toBe(0)
    const enabled = await bridge.setCodeMode("thin-sess", true)
    expect(enabled.codeModeEnabled).toBe(true)
    expect(enabled.relayedToolCount).toBe(1)

    // v0.2.0: non-ACP history no longer returns thin_history_locked. It resets
    // to a fresh agy session and sends a plain-text-only handoff instead.
    // Mock the ACP transport so no real `agy` binary is spawned.
    let resetCalls = 0
    const origSoftReset = (bridge as any).softResetForHandoff.bind(bridge)
    ;(bridge as any).softResetForHandoff = async (sid: string) => {
      resetCalls++
      return origSoftReset(sid)
    }
    let capturedPrompt: any[] | undefined
    ;(bridge as any).ensureAcpSession = async (s: any) => {
      const fakeProc = {
        setModel: async () => {},
        setConfigOption: async () => {},
        prompt: async (_sid: string, prompt: any[]) => {
          capturedPrompt = prompt
          return { stopReason: "end_turn" }
        },
      }
      return { proc: fakeProc, acpSessionId: "acp-fresh", freshSession: true }
    }

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      prompt: [
        { role: "user", content: [{ type: "text", text: "hello" }] },
        { role: "assistant", content: [{ type: "text", text: "foreign reply" }] },
        { role: "user", content: [{ type: "text", text: "continue in ACP" }] },
      ],
      headers: { "x-opencode-session-id": "thin-sess" },
    } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.some((p) => p.type === "error")).toBe(false)
    const text = parts.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")
    // Handoff prompt itself isn't echoed; the turn just completes cleanly.
    expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    expect(resetCalls).toBeGreaterThan(0)
    expect(capturedPrompt).toBeDefined()
    const handoffText = (capturedPrompt as any[]).find((b) => b.type === "text")?.text ?? ""
    expect(handoffText).toContain("Historical conversation context")
    expect(handoffText).toContain("foreign reply")
    expect(JSON.stringify(capturedPrompt)).not.toContain("thin_history_locked")
    expect(bridge.hasSession("thin-sess")).toBe(true)
    await bridge.disposeAll()
  })

  test("buildTextOnlyHandoffPromptBlocks caps at 16k and drops tool/reasoning parts", () => {
    const blocks = buildTextOnlyHandoffPromptBlocks(
      [
        { role: "user", content: [{ type: "text", text: "first question" }] },
        {
          role: "assistant",
          content: [
            { type: "text", text: "foreign answer with tool work" },
            { type: "tool-call", toolName: "bash", input: "{}" },
            { type: "tool-result", toolCallId: "c1", toolName: "bash", output: { type: "text", value: "secret-output" } },
          ],
        } as any,
        {
          role: "assistant",
          content: [{ type: "reasoning", text: "should never leak" }] as any,
        } as any,
        { role: "user", content: [{ type: "text", text: "second question" }] },
        { role: "assistant", content: [{ type: "text", text: "second foreign reply" }] },
        { role: "user", content: [{ type: "text", text: "continue in ACP now" }] },
      ] as any,
      { maxChars: 16_000 },
    )
    const joined = JSON.stringify(blocks)
    expect(blocks[0].type).toBe("text")
    expect((blocks[0] as any).text).toContain(TEXT_ONLY_HANDOFF_HEADER)
    expect((blocks[0] as any).text).toContain("[Historical user]")
    expect((blocks[0] as any).text).toContain("[Historical assistant]")
    expect((blocks[0] as any).text).toContain("foreign answer with tool work")
    // Tool/reasoning internals are dropped, never replayed.
    expect(joined).not.toContain("secret-output")
    expect(joined).not.toContain("should never leak")
    expect(joined).not.toContain("tool-call")
    expect(joined).not.toContain("workspace_tools_bridge")
    expect(joined).not.toContain("workspace_context")
    // Latest raw prompt is appended last.
    expect((blocks[blocks.length - 1] as any).text).toBe("continue in ACP now")

    // 16k cap: oversized history keeps the newest turns and stays bounded.
    const bigText = "x".repeat(20_000)
    const capped = buildTextOnlyHandoffPromptBlocks(
      [
        { role: "user", content: [{ type: "text", text: "old question" }] },
        { role: "assistant", content: [{ type: "text", text: bigText }] },
        { role: "user", content: [{ type: "text", text: "continue in ACP now" }] },
      ] as any,
      { maxChars: 16_000 },
    )
    expect(((capped[0] as any).text as string).length).toBeLessThanOrEqual(16_000)
    expect((capped[capped.length - 1] as any).text).toBe("continue in ACP now")
  })

  test("hasUnseenNonAcpAssistantHistory only fires after a model switch", () => {
    // Normal ACP-to-ACP flow: no handoff.
    expect(
      hasUnseenNonAcpAssistantHistory([
        { role: "user", content: [{ type: "text", text: "First ACP prompt" }] },
        {
          role: "assistant",
          content: [{ type: "text", text: "ACP reply" }],
          providerOptions: { "antigravity-acp": { acp: true } },
        },
        { role: "user", content: [{ type: "text", text: "follow-up in ACP" }] },
      ] as any),
    ).toBe(false)
    // Muse Spark -> ACP, or ACP -> Muse Spark -> ACP: handoff.
    expect(
      hasUnseenNonAcpAssistantHistory([
        { role: "user", content: [{ type: "text", text: "hello" }] },
        { role: "assistant", content: [{ type: "text", text: "foreign reply" }] },
        { role: "user", content: [{ type: "text", text: "continue in ACP" }] },
      ] as any),
    ).toBe(true)
    expect(
      hasUnseenNonAcpAssistantHistory([
        { role: "user", content: [{ type: "text", text: "First ACP prompt" }] },
        {
          role: "assistant",
          content: [{ type: "text", text: "ACP reply" }],
          providerOptions: { "antigravity-acp": { acp: true } },
        },
        { role: "user", content: [{ type: "text", text: "ask Muse Spark" }] },
        { role: "assistant", content: [{ type: "text", text: "spark reply" }] },
        { role: "user", content: [{ type: "text", text: "back to ACP" }] },
      ] as any),
    ).toBe(true)
  })

  test("buildAgySpawnEnv scrubs ambient keys only for oauth-personal", () => {
    // Explicit oauth-personal with stray ambient keys: scrubbed (the collision case).
    const oauthEnv = buildAgySpawnEnv({
      ANTIGRAVITY_ACP_AUTH_METHOD: "oauth-personal",
      GEMINI_API_KEY: "k",
      GOOGLE_API_KEY: "g",
      GOOGLE_APPLICATION_CREDENTIALS: "/creds.json",
      OTHER: "keep",
    } as any)
    expect(oauthEnv.GEMINI_API_KEY).toBeUndefined()
    expect(oauthEnv.GOOGLE_API_KEY).toBeUndefined()
    expect(oauthEnv.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined()
    expect(oauthEnv.OTHER).toBe("keep")

    const keyEnv = buildAgySpawnEnv({
      ANTIGRAVITY_ACP_AUTH_METHOD: "gemini-api-key",
      GEMINI_API_KEY: "k",
      GOOGLE_API_KEY: "g",
    } as any)
    expect(keyEnv.GEMINI_API_KEY).toBe("k")
    expect(keyEnv.GOOGLE_API_KEY).toBe("g")

    const platformEnv = buildAgySpawnEnv({
      ANTIGRAVITY_ACP_AUTH_METHOD: "agent-platform",
      GOOGLE_APPLICATION_CREDENTIALS: "/creds.json",
    } as any)
    expect(platformEnv.GOOGLE_APPLICATION_CREDENTIALS).toBe("/creds.json")

    // oauth-business is also a browser OAuth flow: ambient keys are scrubbed too.
    const businessEnv = buildAgySpawnEnv({
      ANTIGRAVITY_ACP_AUTH_METHOD: "oauth-business",
      GEMINI_API_KEY: "k",
      GOOGLE_API_KEY: "g",
      GOOGLE_APPLICATION_CREDENTIALS: "/creds.json",
    } as any)
    expect(businessEnv.GEMINI_API_KEY).toBeUndefined()
    expect(businessEnv.GOOGLE_API_KEY).toBeUndefined()
    expect(businessEnv.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined()
  })

  test("freshSession fallback sends a text handoff for prior ACP turns, thin for brand-new threads", async () => {
    // Even when all prior turns were ACP-marked (no model switch), a fresh
    // session/new after a failed resume owns no history — hand it off as text
    // so the earlier conversation isn't silently lost.
    const acpPrompt = [
      { role: "user", content: [{ type: "text", text: "First ACP question" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "ACP answer one" }],
        providerOptions: { "antigravity-acp": { acp: true } },
      },
      { role: "user", content: [{ type: "text", text: "Follow-up in ACP" }] },
    ] as any

    async function runWithFresh(freshSession: boolean) {
      const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir")
      let capturedPrompt: any[] | undefined
      ;(bridge as any).ensureAcpSession = async (s: any) => {
        const fakeProc = {
          setModel: async () => {},
          setConfigOption: async () => {},
          prompt: async (_sid: string, prompt: any[]) => {
            capturedPrompt = prompt
            return { stopReason: "end_turn" }
          },
        }
        return { proc: fakeProc, acpSessionId: "acp-fresh", freshSession }
      }
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const res = await lm.doStream({
        prompt: acpPrompt,
        headers: { "x-opencode-session-id": "fresh-sess" },
      } as any)
      const parts = await readAllParts(res.stream)
      expect(parts.some((p) => p.type === "error")).toBe(false)
      expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
      await bridge.disposeAll()
      return capturedPrompt as any[] | undefined
    }

    const handoffPrompt = await runWithFresh(true)
    expect(handoffPrompt).toBeDefined()
    const handoffHead = handoffPrompt!.find((b) => b.type === "text")?.text ?? ""
    expect(handoffHead).toContain(TEXT_ONLY_HANDOFF_HEADER)
    expect(handoffHead).toContain("ACP answer one")
    expect((handoffPrompt![handoffPrompt!.length - 1] as any).text).toBe("Follow-up in ACP")

    // Brand-new conversation (single user turn, nothing prior): raw thin prompt.
    const thinOnly = await (async () => {
      const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir")
      let capturedPrompt: any[] | undefined
      ;(bridge as any).ensureAcpSession = async (s: any) => {
        const fakeProc = {
          setModel: async () => {},
          setConfigOption: async () => {},
          prompt: async (_sid: string, prompt: any[]) => {
            capturedPrompt = prompt
            return { stopReason: "end_turn" }
          },
        }
        return { proc: fakeProc, acpSessionId: "acp-new", freshSession: true }
      }
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const res = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Hello fresh thread" }] }],
        headers: { "x-opencode-session-id": "brand-new" },
      } as any)
      await readAllParts(res.stream)
      await bridge.disposeAll()
      return capturedPrompt as any[] | undefined
    })()
    expect(thinOnly).toHaveLength(1)
    expect((thinOnly![0] as any).text).toBe("Hello fresh thread")
  })

  test("concurrent starters join one in-flight start; invalidation yields exactly one retry install", async () => {
    const factoryCalls: any[] = []
    let openFirstInit!: () => void
    const makeFakeProc = () => {
      const callIndex = factoryCalls.length
      const state = { disposed: false, closed: false }
      let resolveFirstInit!: () => void
      const firstGate = new Promise<void>((r) => {
        resolveFirstInit = r
      })
      if (callIndex === 0) openFirstInit = () => resolveFirstInit()
      const fake: any = {
        get disposed() {
          return state.disposed
        },
        get isClosed() {
          return state.closed
        },
        initialize: () => (callIndex === 0 ? firstGate : Promise.resolve()),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: `acp-fan-${callIndex}` }),
        resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
        setMode: async () => {},
        setConfigOption: async () => {},
        closeSession: async () => {},
        notifyCancel: () => {},
        cancel: async () => {},
        dispose: async () => {
          state.disposed = true
          state.closed = true
        },
      }
      factoryCalls.push(fake)
      return fake
    }
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => makeFakeProc(),
    })
    const s = (bridge as any).getOrCreateSession("fan-sess")

    // Two concurrent starters while the first initialize is gated: single spawn.
    const p1 = (bridge as any).ensureAcpSession(s)
    const p2 = (bridge as any).ensureAcpSession(s)
    await new Promise((r) => setTimeout(r, 20))
    expect(factoryCalls.length).toBe(1)

    // Invalidate mid-flight via a real reset (bumps generation, awaits the lock).
    const pr = bridge.resetSession("fan-sess")
    expect((bridge as any).getOrCreateSession("fan-sess").startGeneration).toBe(1)
    openFirstInit()
    await pr
    const [r1, r2] = await Promise.all([p1, p2])

    // Exactly one retry install; the stale proc was disposed, never installed.
    expect(factoryCalls.length).toBe(2)
    expect(factoryCalls[0].disposed).toBe(true)
    expect(factoryCalls[1].disposed).toBe(false)
    expect(r1.proc).toBe(factoryCalls[1])
    expect(r2.proc).toBe(factoryCalls[1])
    expect(r1.acpSessionId).toBe("acp-fan-1")
    expect((bridge as any).getOrCreateSession("fan-sess").proc).toBe(factoryCalls[1])
    // No orphan procs: only the installed one remains tracked.
    expect((bridge as any).activeProcs.size).toBe(1)
    expect((bridge as any).activeProcs.has(factoryCalls[1])).toBe(true)
    await bridge.disposeAll()
  })

  test("setCodeMode during startup invalidates the stale start and re-ensures with the new mode", async () => {
    const factoryCalls: any[][] = []
    let openFirstInitialize!: () => void
    const makeFakeProc = () => {
      const callIndex = factoryCalls.length
      const state = { disposed: false, newSessionServers: [] as any[], closed: false }
      let resolveFirstInit!: () => void
      const firstGate = new Promise<void>((r) => {
        resolveFirstInit = r
      })
      if (callIndex === 0) openFirstInitialize = () => resolveFirstInit()
      const fake: any = {
        newSessionServers: state.newSessionServers,
        get disposed() {
          return state.disposed
        },
        get isClosed() {
          return state.closed
        },
        // First start parks at initialize so the mode flip lands mid-startup;
        // retries resolve immediately.
        initialize: () => (callIndex === 0 ? firstGate : Promise.resolve()),
        authenticate: async () => ({}),
        newSession: async (params: any) => {
          state.newSessionServers.push(params.mcpServers)
          return { sessionId: `acp-${callIndex}` }
        },
        resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
        setMode: async () => {},
        setConfigOption: async () => {},
        closeSession: async () => {},
        notifyCancel: () => {},
        cancel: async () => {},
        dispose: async () => {
          state.disposed = true
        },
      }
      factoryCalls.push([fake])
      return fake
    }

    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => makeFakeProc(),
    })
    const s = (bridge as any).getOrCreateSession("race-sess")
    expect(s.startGeneration).toBe(0)

    // Kick off a startup with Code Mode off; it parks at initialize.
    const startP = (bridge as any).ensureAcpSession(s)
    await new Promise((r) => setTimeout(r, 20))
    expect(factoryCalls.length).toBe(1)

    // Flip the mode mid-startup: reset invalidates the in-flight start...
    const modeP = bridge.setCodeMode("race-sess", true)
    expect((bridge as any).getOrCreateSession("race-sess").startGeneration).toBe(1)
    // ...then let the stale start proceed; it must dispose itself, not install.
    openFirstInitialize()
    await modeP
    // The original ensure transparently retried and installed with the new mode.
    const ensured = await startP
    expect(factoryCalls[0][0].disposed).toBe(true)
    expect(factoryCalls.length).toBe(2)
    expect(ensured.acpSessionId).toBe("acp-1")
    expect(factoryCalls[1][0].disposed).toBe(false)
    // Retry installed with the new mode: the OpenCode MCP server.
    expect(factoryCalls[1][0].newSessionServers).toHaveLength(1)
    expect(factoryCalls[1][0].newSessionServers[0]).toHaveLength(1)
    expect(factoryCalls[1][0].newSessionServers[0][0].name).toBe("opencode")
    expect((bridge as any).getOrCreateSession("race-sess").proc).toBe(factoryCalls[1][0])
    expect(bridge.getState("race-sess").codeModeEnabled).toBe(true)
    await bridge.disposeAll()
  })

  test("warmSession(sessionID) pre-warms so the first turn reuses it without a second spawn", async () => {
    const factoryCalls: any[] = []
    const makeFakeProc = () => {
      const state = { disposed: false, closed: false, prompts: [] as any[] }
      const fake: any = {
        get disposed() {
          return state.disposed
        },
        get isClosed() {
          return state.closed
        },
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "acp-warm-1" }),
        resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
        setModel: async () => {},
        setMode: async () => {},
        setConfigOption: async () => {},
        closeSession: async () => {},
        notifyCancel: () => {},
        cancel: async () => {},
        prompt: async (_sid: string, prompt: any[]) => {
          state.prompts.push(prompt)
          return { stopReason: "end_turn" }
        },
        dispose: async () => {
          state.disposed = true
          state.closed = true
        },
        _prompts: state.prompts,
      }
      factoryCalls.push(fake)
      return fake
    }
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => makeFakeProc(),
    })

    const st = await bridge.warmSession("ses-warm-1")
    expect(st.sessionID).toBe("ses-warm-1")
    await waitFor(() => (bridge as any).getOrCreateSession("ses-warm-1").proc !== undefined)
    expect(factoryCalls.length).toBe(1)
    expect(bridge.getState("ses-warm-1").connected).toBe(true)

    // First real turn must reuse the warmed session — no second spawn.
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello warmed ACP" }] }],
      headers: { "x-opencode-session-id": "ses-warm-1" },
    } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.some((p) => p.type === "error")).toBe(false)
    expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    expect(factoryCalls.length).toBe(1)
    expect(factoryCalls[0]._prompts).toHaveLength(1)
    await bridge.disposeAll()
  })

  test("warmed empty tools/list refreshes on first real turn with same proc", async () => {
    const newSessionCalls: any[] = []
    let procInstance: any
    const makeFakeProc = () => {
      const state = { disposed: false, closed: false, prompts: [] as any[] }
      const fake: any = {
        get disposed() {
          return state.disposed
        },
        get isClosed() {
          return state.closed
        },
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async (params: any) => {
          newSessionCalls.push(params)
          return { sessionId: `acp-sess-${newSessionCalls.length}` }
        },
        resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
        setModel: async () => {},
        setMode: async () => {},
        setConfigOption: async () => {},
        closeSession: async () => {},
        notifyCancel: () => {},
        cancel: async () => {},
        prompt: async (_sid: string, prompt: any[]) => {
          state.prompts.push(prompt)
          return { stopReason: "end_turn" }
        },
        dispose: async () => {
          state.disposed = true
          state.closed = true
        },
        _prompts: state.prompts,
      }
      procInstance = fake
      return fake
    }
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => makeFakeProc(),
    })

    // Warm creates the ACP session before contextSnapshot exists (empty tools).
    await bridge.warmSession("ses-tools-refresh")
    await waitFor(() => (bridge as any).getOrCreateSession("ses-tools-refresh").proc !== undefined)
    expect(newSessionCalls).toHaveLength(1)
    expect(newSessionCalls[0].mcpServers).toHaveLength(1)
    const warmedId = (bridge as any).getOrCreateSession("ses-tools-refresh").acpSessionId
    expect(warmedId).toBe("acp-sess-1")

    // First real turn populates the snapshot (context hook) with a real tool.
    // updateContextSnapshot runs before doStream in the real plugin (index.ts).
    bridge.updateContextSnapshot("ses-tools-refresh", {
      systemText: "",
      agent: "build",
      tools: { mytool: { description: "r", input: { type: "object" } } },
    })

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello with tools" }] }],
      headers: { "x-opencode-session-id": "ses-tools-refresh" },
    } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.some((p) => p.type === "error")).toBe(false)
    expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    // Same proc reused (no extra spawn) but ACP session refreshed for tools.
    expect(newSessionCalls).toHaveLength(2)
    const refreshedId = (bridge as any).getOrCreateSession("ses-tools-refresh").acpSessionId
    expect(refreshedId).toBe("acp-sess-2")
    expect(refreshedId).not.toBe(warmedId)
    expect((bridge as any).getOrCreateSession("ses-tools-refresh").proc).toBe(procInstance)
    await bridge.disposeAll()
  })

  test("concurrent callers share a failed tool refresh without creating a replacement session", async () => {
    const gate = Promise.withResolvers<void>()
    const failure = Object.assign(new Error("Rate limit exceeded"), { acpCode: -32603 })
    let calls = 0
    const bridge = new SessionBridgeManager(makeMockCtx(), ".", undefined, {
      createProc: () => ({
        isClosed: false, initialize: async () => ({}), authenticate: async () => ({}),
        closeSession: async () => {}, setMode: async () => {}, dispose: async () => {},
        newSession: async () => {
          if (++calls === 1) return { sessionId: "warm" }
          await gate.promise
          throw failure
        },
      } as any),
    })
    try {
      const s = (bridge as any).getOrCreateSession("shared")
      const start = () => (bridge as any).ensureAcpSession(s)
      await start()
      bridge.updateContextSnapshot("shared", {
        systemText: "", agent: "build", tools: { execute: { description: "run", input: { type: "object" } } },
      })
      const results = Promise.allSettled([start(), start()])
      gate.resolve()
      expect(await results).toEqual(Array(2).fill({ status: "rejected", reason: failure }))
      expect(calls).toBe(2)
    } finally {
      gate.resolve()
      await bridge.disposeAll()
    }
  })

  test("stops before prompting when a tool refresh hits a server cooldown", async () => {
    const calls: string[] = []
    const bridge = new SessionBridgeManager(makeMockCtx(), ".", undefined, {
      createProc: () => ({
        isClosed: false, restricted: true, initialize: async () => ({}), authenticate: async () => ({}),
        newSession: async () => {
          calls.push("new")
          if (calls.length === 1) return { sessionId: "warm" }
          throw Object.assign(new Error("Model quota reached"), {
            acpCode: -32603, acpData: { status: "RESOURCE_EXHAUSTED", retryDelay: "3600s" },
          })
        },
        closeSession: async () => { calls.push("close") },
        setModel: async () => {}, setMode: async () => {}, dispose: async () => {},
        prompt: async () => { calls.push("prompt"); return { stopReason: "end_turn" } },
      } as any),
    })
    try {
      await bridge.warmSession("warmed")
      await waitFor(() => bridge.getState("warmed").acpSessionId === "warm")
      bridge.updateContextSnapshot("warmed", {
        systemText: "", agent: "build", tools: { execute: { description: "run", input: { type: "object" } } },
      })
      const model = bridge.createLanguageModel("gemini-helium")
      const request = () => model.doStream({
        headers: { "x-opencode-session-id": "warmed" },
        prompt: [{ role: "user", content: [{ type: "text", text: "go" }] }],
      })
      await expect(request()).rejects.toMatchObject({ statusCode: 429, responseHeaders: { "retry-after": "3600" } })
      expect((await readAllParts((await request()).stream)).at(-1)?.finishReason.raw).toBe("circuit_open")
      expect(calls).toEqual(["new", "close", "new"])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("warmSession('') parks a spare that the first real session claims; disposeAll cleans unclaimed spares", async () => {
    const factoryCalls: any[] = []
    const makeFakeProc = () => {
      const state = { disposed: false, closed: false, prompts: [] as any[] }
      const fake: any = {
        get disposed() {
          return state.disposed
        },
        get isClosed() {
          return state.closed
        },
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "acp-claimed-1" }),
        resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
        setMode: async () => {},
        setConfigOption: async () => {},
        closeSession: async () => {},
        notifyCancel: () => {},
        cancel: async () => {},
        prompt: async (_sid: string, prompt: any[]) => {
          state.prompts.push(prompt)
          return { stopReason: "end_turn" }
        },
        dispose: async () => {
          state.disposed = true
          state.closed = true
        },
        _prompts: state.prompts,
      }
      factoryCalls.push(fake)
      return fake
    }
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => makeFakeProc(),
    })

    await bridge.warmSession("")
    await waitFor(() => (bridge as any).warmSpare?.proc !== undefined)
    expect(factoryCalls.length).toBe(1)
    const spare = factoryCalls[0]
    expect(spare.disposed).toBe(false)

    // First real turn with a fresh ses_... id claims the spare — no new spawn.
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "first message in new tab" }] }],
      headers: { "x-opencode-session-id": "ses-claim-1" },
    } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.some((p) => p.type === "error")).toBe(false)
    expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    expect(factoryCalls.length).toBe(1)
    expect((bridge as any).warmSpare).toBeUndefined()
    expect((bridge as any).getOrCreateSession("ses-claim-1").proc).toBe(spare)
    expect(spare._prompts).toHaveLength(1)

    // Park another spare, then dispose: the unclaimed spare must be disposed, zero leaks.
    await bridge.warmSession("")
    await waitFor(() => (bridge as any).warmSpare?.proc !== undefined)
    expect(factoryCalls.length).toBe(2)
    const spare2 = factoryCalls[1]
    await bridge.disposeAll()
    expect(spare2.disposed).toBe(true)
    expect((bridge as any).warmSpare).toBeUndefined()
    expect((bridge as any).activeProcs.size).toBe(0)
  })

  test("warmSession stays quiet during circuit-breaker cooldown", async () => {
    let spawns = 0
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => {
        spawns++
        throw new Error("must not spawn during cooldown")
      },
    })
    ;(bridge as any).tripCircuitBreaker("RESOURCE_EXHAUSTED (code 429)")
    expect(bridge.isCircuitOpen()).toBe(true)
    await expect(bridge.refreshModels({ force: true })).rejects.toThrow("cooldown")
    await bridge.warmSession("ses-cool-1")
    await bridge.warmSession("")
    expect(spawns).toBe(0)
    await bridge.disposeAll()
  })

  test("warmSession does not reinstall after a reset invalidates it", async () => {
    const factoryCalls: any[] = []
    let openInit!: () => void
    const makeFakeProc = () => {
      const callIndex = factoryCalls.length
      const state = { disposed: false, closed: false }
      let resolveInit!: () => void
      const gate = new Promise<void>((r) => {
        resolveInit = r
      })
      if (callIndex === 0) openInit = () => resolveInit()
      const fake: any = {
        get disposed() {
          return state.disposed
        },
        get isClosed() {
          return state.closed
        },
        initialize: () => (callIndex === 0 ? gate : Promise.resolve()),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: `acp-warm-${callIndex}` }),
        resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
        setMode: async () => {},
        setConfigOption: async () => {},
        closeSession: async () => {},
        notifyCancel: () => {},
        cancel: async () => {},
        dispose: async () => {
          state.disposed = true
          state.closed = true
        },
      }
      factoryCalls.push(fake)
      return fake
    }
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => makeFakeProc(),
    })

    // Kick off a background warm, then reset while it is still starting.
    const warmP = bridge.warmSession("ses-quiet-1")
    await waitFor(() => factoryCalls.length === 1)
    const resetP = bridge.resetSession("ses-quiet-1")
    expect((bridge as any).getOrCreateSession("ses-quiet-1").startGeneration).toBe(1)
    // Let the stale warm proceed: it must dispose itself and NOT reinstall.
    openInit()
    await resetP
    await warmP
    await new Promise((r) => setTimeout(r, 50))
    expect(factoryCalls.length).toBe(1)
    expect(factoryCalls[0].disposed).toBe(true)
    expect((bridge as any).getOrCreateSession("ses-quiet-1").proc).toBeUndefined()
    expect(bridge.getState("ses-quiet-1").connected).toBe(false)
    await bridge.disposeAll()
  })

  test("quotaBucketForModel maps models to their upstream quota pools", () => {
    expect(quotaBucketForModel("claude-opus-5-5")).toBe("claude-gpt")
    expect(quotaBucketForModel("claude-sonnet-5-5")).toBe("claude-gpt")
    expect(quotaBucketForModel("claude-opus-5-5-medium")).toBe("claude-gpt")
    expect(quotaBucketForModel("gpt-oss-120b-medium")).toBe("claude-gpt")
    expect(quotaBucketForModel("gemini-4-neon")).toBe("gemini")
    expect(quotaBucketForModel("gemini-4-hydrogen-high")).toBe("gemini")
    expect(quotaBucketForModel("gemini-pro-orchestrator-neon")).toBe("gemini")
    expect(quotaBucketForModel("gemini-3.8-flash")).toBe("gemini")
    expect(quotaBucketForModel("some-future-model")).toBe("other")
    expect(quotaBucketForModel("")).toBe("other")
  })

  test("quota trip on claude blocks its pool but preserves the session; gemini proceeds immediately", async () => {
    const factoryCalls: any[] = []
    let failNextPrompt: Error | undefined = new Error(
      "API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Individual quota reached",
    )
    const makeFakeProc = () => {
      const state = { disposed: false, closed: false, prompts: [] as any[], setModels: [] as string[] }
      const fake: any = {
        get disposed() {
          return state.disposed
        },
        get isClosed() {
          return state.closed
        },
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "acp-quota-1" }),
        resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
        setModel: async (sid: string, modelId: string) => {
          state.setModels.push(modelId)
        },
        setMode: async () => {},
        setConfigOption: async () => {},
        closeSession: async () => {},
        notifyCancel: () => {},
        cancel: async () => {},
        prompt: async (_sid: string, prompt: any[]) => {
          state.prompts.push(prompt)
          if (failNextPrompt) {
            const err = failNextPrompt
            failNextPrompt = undefined
            throw err
          }
          return { stopReason: "end_turn" }
        },
        dispose: async () => {
          state.disposed = true
          state.closed = true
        },
        _state: state,
      }
      factoryCalls.push(fake)
      return fake
    }
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => makeFakeProc(),
    })

    // Turn 1 on claude-opus-5-5 hits pool quota.
    const lmClaude = bridge.createLanguageModel("claude-opus-5-5")
    const res1 = await lmClaude.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello claude" }] }],
      headers: { "x-opencode-session-id": "ses-quota-1" },
    } as any)
    const parts1 = await readAllParts(res1.stream)
    expect(parts1.some((p) => p.type === "error")).toBe(false)
    expect(parts1.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    const text1 = parts1.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")
    expect(text1).toContain("quota")
    expect(factoryCalls.length).toBe(1)

    // Proc, session id, and storage all survive a pool-quota halt.
    const s = (bridge as any).getOrCreateSession("ses-quota-1")
    expect(s.proc).toBe(factoryCalls[0])
    expect(s.proc.isClosed).toBe(false)
    expect(s.acpSessionId).toBe("acp-quota-1")
    expect(factoryCalls[0].disposed).toBe(false)
    expect(await (bridge as any).runStorageGet("ses-quota-1")).toBe("acp-quota-1")

    // Same-pool retry is gated without spawning or prompting.
    const promptsBefore = factoryCalls[0]._state.prompts.length
    const lmSonnet = bridge.createLanguageModel("claude-sonnet-5-5")
    const resBlocked = await lmSonnet.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello sonnet" }] }],
      headers: { "x-opencode-session-id": "ses-quota-1" },
    } as any)
    const blockedParts = await readAllParts(resBlocked.stream)
    expect(blockedParts.find((p) => p.type === "finish")?.finishReason?.raw).toBe("circuit_open")
    expect(factoryCalls.length).toBe(1)
    expect(factoryCalls[0]._state.prompts.length).toBe(promptsBefore)
    // Session-bucket cooldown is exposed for the GUI banner.
    expect(bridge.getState("ses-quota-1").cooldownUntil).toBeGreaterThan(Date.now())

    // Other pool proceeds immediately on the SAME live session.
    const lmGemini = bridge.createLanguageModel("gemini-4-hydrogen")
    const resOk = await lmGemini.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello gemini" }] }],
      headers: { "x-opencode-session-id": "ses-quota-1" },
    } as any)
    const okParts = await readAllParts(resOk.stream)
    expect(okParts.some((p) => p.type === "error")).toBe(false)
    expect(okParts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    expect(factoryCalls.length).toBe(1)
    expect((bridge as any).getOrCreateSession("ses-quota-1").proc).toBe(factoryCalls[0])
    expect(factoryCalls[0]._state.prompts.length).toBe(promptsBefore + 1)
    expect(factoryCalls[0]._state.setModels).toContain("gemini-4-hydrogen-high")
    await bridge.disposeAll()
  })

  test("fatal 403 trips the global breaker and tears the session down", async () => {
    const factoryCalls: any[] = []
    const makeFakeProc = () => {
      const state = { disposed: false, closed: false, prompts: [] as any[] }
      const fake: any = {
        get disposed() {
          return state.disposed
        },
        get isClosed() {
          return state.closed
        },
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "acp-fatal-1" }),
        resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
        setModel: async () => {},
        setMode: async () => {},
        setConfigOption: async () => {},
        closeSession: async () => {},
        notifyCancel: () => {},
        cancel: async () => {},
        killImmediate: () => {
          state.closed = true
        },
        prompt: async () => {
          throw new Error("API error (attempt 1): PERMISSION_DENIED (code 403): access denied")
        },
        dispose: async () => {
          state.disposed = true
          state.closed = true
        },
      }
      factoryCalls.push(fake)
      return fake
    }
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => makeFakeProc(),
    })

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      headers: { "x-opencode-session-id": "ses-fatal-1" },
    } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.some((p) => p.type === "error")).toBe(false)
    expect(parts.find((p) => p.type === "finish")?.finishReason?.raw).toBe("api_error_halted")

    // Global path kills the proc, clears the session id + storage.
    const s = (bridge as any).getOrCreateSession("ses-fatal-1")
    expect(s.proc).toBeUndefined()
    expect(s.acpSessionId).toBeUndefined()
    expect(factoryCalls[0].isClosed).toBe(true)
    expect(await (bridge as any).runStorageGet("ses-fatal-1")).toBeUndefined()
    expect(bridge.getState("ses-fatal-1").cooldownUntil).toBeGreaterThan(Date.now())

    // Global cooldown blocks every pool — the turn never reaches prompt.
    const resBlocked = await bridge.createLanguageModel("claude-opus-5-5").doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello again" }] }],
      headers: { "x-opencode-session-id": "ses-fatal-1" },
    } as any)
    const blockedParts = await readAllParts(resBlocked.stream)
    expect(blockedParts.find((p) => p.type === "finish")?.finishReason?.raw).toBe("circuit_open")
    expect(factoryCalls.length).toBe(1)
    await bridge.disposeAll()
  })

  test("sanitizes synthetic restart and cross-provider parts safely", () => {
    expect(
      isSyntheticRestartAfterError([
        {
          role: "assistant",
          content: [{ type: "text", text: "Antigravity ACP halted immediately after 1st upstream error" }],
        },
        {
          role: "user",
          content: [{ type: "text", text: "The server restarted while you were working. Continue." }],
        },
      ] as any),
    ).toBe(true)

    const nonAcpMsgs = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            name: "acp_bash",
            input: { command: "ls" },
            providerExecuted: true,
            providerMetadata: { "antigravity-acp": { acp: true } },
          },
        ],
      },
    ]
    sanitizeForNonAcpModel(nonAcpMsgs)
    expect(nonAcpMsgs[0].content[0].type).toBe("text")

    const acpMsgs = [
      {
        role: "assistant",
        content: [
          { type: "compaction", text: "Summary" },
          { type: "effort", value: "high" },
        ],
      },
    ]
    sanitizeForAcpModel(acpMsgs)
    expect(acpMsgs[0].content).toHaveLength(1)
    expect(acpMsgs[0].content[0].type).toBe("text")
  })
})

describe("CodeRabbit review findings: races, handoffs, scrubbing, budgets", () => {
  const SESSION_KEY_PREFIX = "antigravity-acp:session:"

  function makeIdleFakeProc(onPrompt?: (prompt: any[]) => Promise<any>) {
    const state = {
      disposed: false,
      closed: false,
      prompts: [] as any[],
      setModels: [] as string[],
    }
    const fake: any = {
      get disposed() {
        return state.disposed
      },
      get isClosed() {
        return state.closed
      },
      initialize: async () => ({}),
      authenticate: async () => ({}),
      newSession: async () => ({ sessionId: `acp-test-${Math.random().toString(36).slice(2, 8)}` }),
      resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
      setModel: async (_sid: string, modelId: string) => {
        state.setModels.push(modelId)
      },
      setMode: async () => {},
      setConfigOption: async () => {},
      closeSession: async () => {},
      notifyCancel: () => {},
      cancel: async () => {},
      prompt: async (_sid: string, prompt: any[]) => {
        state.prompts.push(prompt)
        if (onPrompt) return onPrompt(prompt)
        return { stopReason: "end_turn" }
      },
      dispose: async () => {
        state.disposed = true
        state.closed = true
      },
      _state: state,
    }
    return fake
  }

  test("finding 1: stale-start retry waits for reset cleanup before reading storage", async () => {
    const events: string[] = []
    const SESSION_ID = "ses-race-barrier"
    const SESSION_KEY = `${SESSION_KEY_PREFIX}${SESSION_ID}`
    let releaseRemove!: () => void
    const removeGate = new Promise<void>((r) => {
      releaseRemove = r
    })
    const ctx = makeMockCtx({ [SESSION_KEY]: "acp-stale" })
    const rawGet = ctx.storage.get.bind(ctx.storage)
    const rawRemove = ctx.storage.remove.bind(ctx.storage)
    ctx.storage.get = ((key: string) => {
      if (String(key) === SESSION_KEY) events.push(`get:${key}`)
      return rawGet(key)
    }) as any
    ctx.storage.remove = ((key: string) => {
      if (String(key) !== SESSION_KEY) return rawRemove(key)
      return Effect.promise(async () => {
        events.push(`remove-start:${key}`)
        await removeGate
        events.push(`remove-end:${key}`)
        await Effect.runPromise(rawRemove(key) as Effect.Effect<unknown>)
      }) as any
    }) as any

    const factoryCalls: any[] = []
    let openInit!: () => void
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
      createProc: () => {
        const callIndex = factoryCalls.length
        const state = { disposed: false, closed: false }
        let resolveInit!: () => void
        const gate = new Promise<void>((r) => {
          resolveInit = r
        })
        if (callIndex === 0) openInit = () => resolveInit()
        const fake: any = {
          get disposed() {
            return state.disposed
          },
          get isClosed() {
            return state.closed
          },
          initialize: () => (callIndex === 0 ? gate : Promise.resolve()),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: `acp-race-${callIndex}` }),
          resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
          setMode: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => {},
          prompt: async () => ({ stopReason: "end_turn" }),
          dispose: async () => {
            state.disposed = true
            state.closed = true
          },
        }
        factoryCalls.push(fake)
        return fake
      },
    })

    // Start 1 parks at initialize; a reset invalidates it mid-flight.
    const s = (bridge as any).getOrCreateSession(SESSION_ID)
    const startP = (bridge as any).ensureAcpSession(s)
    await waitFor(() => factoryCalls.length === 1)
    const resetP = bridge.resetSession(SESSION_ID)
    expect((bridge as any).getOrCreateSession(SESSION_ID).startGeneration).toBe(1)
    openInit()
    await new Promise((r) => setTimeout(r, 50))
    // The stale start disposed itself; the retry is parked on the reset
    // barrier — no second spawn, and storage hasn't been read yet.
    expect(factoryCalls.length).toBe(1)
    expect(factoryCalls[0].disposed).toBe(true)
    expect(events.filter((e) => e === `get:${SESSION_KEY}`).length).toBe(0)
    expect(events).toContain(`remove-start:${SESSION_KEY}`)
    // Release cleanup; the retry may now read storage and spawn fresh.
    releaseRemove()
    const ensured = await startP
    await resetP
    expect(factoryCalls.length).toBe(2)
    expect(ensured.proc).toBe(factoryCalls[1])
    expect((bridge as any).getOrCreateSession(SESSION_ID).proc).toBe(factoryCalls[1])
    const readIdx = events.findIndex((e) => e === `get:${SESSION_KEY}`)
    const removeEndIdx = events.indexOf(`remove-end:${SESSION_KEY}`)
    expect(removeEndIdx).toBeGreaterThanOrEqual(0)
    expect(readIdx).toBeGreaterThan(removeEndIdx)
    await bridge.disposeAll()
  })

  test("finding 2: concurrent cooldown loads share one in-flight read", async () => {
    const getCalls: string[] = []
    let releaseReads!: () => void
    const readGate = new Promise<void>((r) => {
      releaseReads = r
    })
    const ctx = makeMockCtx({
      "antigravity-acp:cooldown:global": { until: Date.now() + 60_000, reason: "test-quota" },
    })
    const rawGet = ctx.storage.get.bind(ctx.storage)
    ctx.storage.get = ((key: string) => {
      getCalls.push(String(key))
      return Effect.promise(async () => {
        await readGate
        return await Effect.runPromise(rawGet(key))
      }) as any
    }) as any
    let spawns = 0
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
      createProc: (() => {
        spawns++
        throw new Error("must not spawn during cooldown")
      }) as any,
    })
    const p1 = bridge.warmSession("ses-shared-a")
    const p2 = bridge.warmSession("ses-shared-b")
    await new Promise((r) => setTimeout(r, 50))
    // Both wait on the same in-flight load: no proc spawned while hydrating.
    expect(spawns).toBe(0)
    releaseReads()
    const [s1, s2] = await Promise.all([p1, p2])
    expect(s1.cooldownUntil).not.toBeNull()
    expect(s2.cooldownUntil).not.toBeNull()
    // Exactly one read pass over the cooldown keys (legacy + 4 buckets).
    expect(getCalls.filter((k) => k.startsWith("antigravity-acp:cooldown")).length).toBe(5)
    await bridge.disposeAll()
  })

  test("finding 3: idle warmed sessions are LRU-capped; active turns are never evicted", async () => {
    const factoryCalls: any[] = []
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => {
        const fake = makeIdleFakeProc()
        factoryCalls.push(fake)
        return fake as any
      },
    })
    for (const sid of ["w1", "w2", "w3"]) {
      await bridge.warmSession(sid)
      await waitFor(() => bridge.getState(sid).connected)
    }
    // Cap is 2: the oldest idle session was torn down.
    await waitFor(() => factoryCalls[0].disposed)
    expect(bridge.getState("w1").connected).toBe(false)
    expect(bridge.getState("w2").connected).toBe(true)
    expect(bridge.getState("w3").connected).toBe(true)
    // Pin w2 with an active turn: eviction must skip it.
    ;(bridge as any).getOrCreateSession("w2").activeTurn = { bufferedParts: [] } as any
    for (const sid of ["w4", "w5"]) {
      await bridge.warmSession(sid)
      await waitFor(() => bridge.getState(sid).connected)
    }
    await waitFor(() => factoryCalls[3].disposed)
    expect(bridge.getState("w2").connected).toBe(true)
    expect(factoryCalls[1].disposed).toBe(false)
    expect(bridge.getState("w5").connected).toBe(true)
    expect(bridge.getState("w4").connected).toBe(false)
    expect(factoryCalls[3].disposed).toBe(true)
    expect(factoryCalls[2].disposed).toBe(true)
    ;(bridge as any).getOrCreateSession("w2").activeTurn = undefined
    await bridge.disposeAll()
  })

  test("finding 4: warm-installed fresh session triggers text handoff on first turn", async () => {
    const SESSION_ID = "ses-handoff-warm"
    const ctx = makeMockCtx({ [`antigravity-acp:session:${SESSION_ID}`]: "acp-stale" })
    let captured: any[] | undefined
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
      createProc: () => {
        const fake = makeIdleFakeProc((prompt) => {
          captured = prompt
          return Promise.resolve({ stopReason: "end_turn" })
        })
        fake.resumeSession = async () => {
          throw Object.assign(new Error("session gone"), { acpCode: -32002 })
        }
        return fake as any
      },
    })
    await bridge.warmSession(SESSION_ID)
    await waitFor(() => bridge.getState(SESSION_ID).connected)
    // Resume failed during warm → fresh install armed the handoff flag.
    expect((bridge as any).getOrCreateSession(SESSION_ID).pendingFreshHandoff).toBe(true)

    const acpPrompt = [
      { role: "user", content: [{ type: "text", text: "First ACP question" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "ACP answer one" }],
        providerOptions: { "antigravity-acp": { acp: true } },
      },
      { role: "user", content: [{ type: "text", text: "Back to ACP now" }] },
    ] as any
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({ prompt: acpPrompt, headers: { "x-opencode-session-id": SESSION_ID } } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    const head = (captured ?? []).find((b) => b.type === "text")?.text ?? ""
    expect(head).toContain(TEXT_ONLY_HANDOFF_HEADER)
    expect(head).toContain("First ACP question")
    expect(head).toContain("ACP answer one")
    expect((captured ?? [])[(captured ?? []).length - 1].text).toBe("Back to ACP now")
    // The flag is consumed by the first real turn.
    expect((bridge as any).getOrCreateSession(SESSION_ID).pendingFreshHandoff).toBeFalsy()
    await bridge.disposeAll()

    // Control: resume succeeds → no flag, raw thin prompt.
    let captured2: any[] | undefined
    const ctx2 = makeMockCtx({ "antigravity-acp:session:ses-handoff-ok": "acp-live" })
    const bridge2 = new SessionBridgeManager(ctx2, "/tmp/acp-test-dir", undefined, {
      createProc: () => {
        const fake = makeIdleFakeProc((prompt) => {
          captured2 = prompt
          return Promise.resolve({ stopReason: "end_turn" })
        })
        return fake as any
      },
    })
    await bridge2.warmSession("ses-handoff-ok")
    await waitFor(() => bridge2.getState("ses-handoff-ok").connected)
    expect((bridge2 as any).getOrCreateSession("ses-handoff-ok").pendingFreshHandoff).toBeFalsy()
    const lm2 = bridge2.createLanguageModel("gemini-4-neon")
    const res2 = await lm2.doStream({
      prompt: acpPrompt,
      headers: { "x-opencode-session-id": "ses-handoff-ok" },
    } as any)
    await readAllParts(res2.stream)
    expect(captured2).toHaveLength(1)
    expect(JSON.stringify(captured2)).not.toContain(TEXT_ONLY_HANDOFF_HEADER)
    await bridge2.disposeAll()
  })

  test("finding 5: file parts accept data URIs and raw inline base64, reject URLs/paths/plain text", () => {
    const rawB64 = Buffer.from("x".repeat(48)).toString("base64")
    expect(rawB64.length % 4).toBe(0)
    const paddedB64 = Buffer.from("y".repeat(47)).toString("base64")
    expect(paddedB64).toContain("=")
    const blocks = buildThinAcpPromptBlocks(
      [
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            { type: "file", data: `data:image/png;base64,${rawB64}`, mediaType: "image/png", filename: "a.png" },
            { type: "file", data: rawB64, mediaType: "image/png", filename: "b.png" },
            { type: "file", data: paddedB64, mediaType: "image/png", filename: "b2.png" },
            { type: "file", data: "https://example.com/i.png", mediaType: "image/png", filename: "c.png" },
            { type: "file", data: "http://example.com/i.png", mediaType: "image/png", filename: "c2.png" },
            { type: "file", data: "/tmp/i.png", mediaType: "image/png", filename: "d.png" },
            { type: "file", data: "hello", mediaType: "text/plain", filename: "e.txt" },
          ],
        },
      ] as any,
    )
    const images = blocks.filter((b) => b.type === "image")
    expect(images).toHaveLength(3)
    expect(images.map((b: any) => b.mimeType)).toEqual(["image/png", "image/png", "image/png"])
    const texts = blocks
      .filter((b) => b.type === "text")
      .map((b) => (b as any).text)
      .join("\n")
    expect(texts).toContain("[Attached file: c.png")
    expect(texts).toContain("[Attached file: c2.png")
    expect(texts).toContain("[Attached file: d.png")
    expect(texts).toContain("[Attached file: e.txt")
    expect(JSON.stringify(blocks)).not.toContain("https://example.com")
  })

  test("finding 6: follow-up turn waits for a cancelled prompt to settle before sending a new prompt", async () => {
    const order: string[] = []
    let resolveFirst!: (v: any) => void
    const factoryCalls: any[] = []
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => {
        const fake: any = {
          get isClosed() {
            return false
          },
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-settle-1" }),
          resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => {},
          prompt: async () => {
            if (order.length === 0) {
              order.push("p1-sent")
              const v = await new Promise<any>((r) => {
                resolveFirst = r
              })
              order.push("p1-settled")
              return v
            }
            order.push("p2-sent")
            return { stopReason: "end_turn" }
          },
          dispose: async () => {},
        }
        factoryCalls.push(fake)
        return fake
      },
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const sid = "ses-settle-order"
    const r1 = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "one" }] }],
      headers: { "x-opencode-session-id": sid },
    } as any)
    await waitFor(() => order.length === 1)
    // Turn 2 starts while turn 1's prompt is still unsettled server-side.
    const p2 = lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "two" }] }],
      headers: { "x-opencode-session-id": sid },
    } as any)
    await new Promise((r) => setTimeout(r, 100))
    expect(order).toEqual(["p1-sent"])
    expect(factoryCalls.length).toBe(1)
    resolveFirst({ stopReason: "end_turn" })
    const r2 = await p2
    const parts2 = await readAllParts(r2.stream)
    expect(parts2.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    expect(order).toEqual(["p1-sent", "p1-settled", "p2-sent"])
    expect(factoryCalls.length).toBe(1)
    // The superseded turn's stream terminates with an error part instead of
    // hanging forever (regression: interrupt used to orphan the controller).
    const r1parts = await readAllParts(r1.stream)
    expect(r1parts.some((p) => p.type === "error")).toBe(true)
    await bridge.disposeAll()
  })

  test("finding 6: wedged prompt is torn down after the settle timeout so the next turn starts fresh", async () => {
    const factoryCalls: any[] = []
    let promptCalls = 0
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => {
        const state = { disposed: false, closed: false }
        const fake: any = {
          get disposed() {
            return state.disposed
          },
          get isClosed() {
            return state.closed
          },
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: `acp-hang-${factoryCalls.length}` }),
          resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => {},
          prompt: async () => {
            promptCalls++
            if (promptCalls === 1) {
              // Only the very first prompt wedges forever: the replacement
              // proc must answer normally so the follow-up turn can finish.
              await new Promise(() => {})
            }
            return { stopReason: "end_turn" }
          },
          dispose: async () => {
            state.disposed = true
            state.closed = true
          },
        }
        factoryCalls.push(fake)
        return fake
      },
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const sid = "ses-settle-hang"
    const r1 = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "one" }] }],
      headers: { "x-opencode-session-id": sid },
    } as any)
    void readAllParts(r1.stream).catch(() => {})
    const t0 = Date.now()
    const r2 = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "two" }] }],
      headers: { "x-opencode-session-id": sid },
    } as any)
    const parts2 = await readAllParts(r2.stream)
    // Bounded wait (not forever): the wedged proc is torn down and replaced.
    expect(Date.now() - t0).toBeLessThan(10000)
    expect(parts2.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    expect(factoryCalls.length).toBe(2)
    expect(factoryCalls[0].disposed).toBe(true)
    expect((bridge as any).getOrCreateSession(sid).proc).toBe(factoryCalls[1])
    expect(bridge.getState(sid).connected).toBe(true)
    await bridge.disposeAll()
  }, 15000)

  test("finding 7: local status streams carry localStatus marker and never suppress handoff", async () => {
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir")
    ;(bridge as any).tripCircuitBreaker("RESOURCE_EXHAUSTED (code 429)", "gemini")
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      headers: { "x-opencode-session-id": "ses-local-marker" },
    } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.find((p) => p.type === "finish")?.finishReason?.raw).toBe("circuit_open")
    for (const p of parts) {
      if (p.type === "text-start" || p.type === "text-end" || p.type === "finish") {
        expect((p as any).providerMetadata?.["antigravity-acp"]?.localStatus).toBe(true)
      }
    }
    await bridge.disposeAll()
    // A history containing only a localStatus-marked cooldown notice is skipped:
    // neither a foreign handoff nor an ACP checkpoint.
    expect(
      hasUnseenNonAcpAssistantHistory([
        { role: "user", content: [{ type: "text", text: "hello" }] },
        {
          role: "assistant",
          content: [
            {
              type: "text",
              text: "Antigravity ACP cooldown active (12s remaining)",
              providerMetadata: { "antigravity-acp": { localStatus: true } },
            },
          ],
        },
        { role: "user", content: [{ type: "text", text: "now?" }] },
      ] as any),
    ).toBe(false)
  })

  test("finding 10: context snapshot rebuilds when descriptions or schemas change", async () => {
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir")
    await bridge.setCodeMode("sess-sig", true)
    const inputA = {
      description: "does A",
      input: { type: "object", properties: { x: { type: "string" } } },
    }
    bridge.updateContextSnapshot("sess-sig", {
      systemText: "",
      agent: "build",
      tools: { mytool: inputA },
    } as any)
    const snapA = (bridge as any).sessions.get("sess-sig").contextSnapshot
    expect(snapA.mcpDescriptors).toHaveLength(1)
    expect(snapA.mcpDescriptors[0].description).toBe("does A")
    // Same keys, new description → must rebuild (old signature ignored it).
    bridge.updateContextSnapshot("sess-sig", {
      systemText: "",
      agent: "build",
      tools: { mytool: { description: "does B", input: inputA.input } },
    } as any)
    const snapB = (bridge as any).sessions.get("sess-sig").contextSnapshot
    expect(snapB).not.toBe(snapA)
    expect(snapB.mcpDescriptors[0].description).toBe("does B")
    // Same keys + description, new schema → must rebuild.
    const inputC = { type: "object", properties: { y: { type: "number" } } }
    bridge.updateContextSnapshot("sess-sig", {
      systemText: "",
      agent: "build",
      tools: { mytool: { description: "does B", input: inputC } },
    } as any)
    const snapC = (bridge as any).sessions.get("sess-sig").contextSnapshot
    expect(snapC).not.toBe(snapB)
    expect(snapC.mcpDescriptors[0].inputSchema).toEqual(inputC)
    // Identical input → no rebuild (same snapshot object).
    bridge.updateContextSnapshot("sess-sig", {
      systemText: "",
      agent: "build",
      tools: { mytool: { description: "does B", input: inputC } },
    } as any)
    expect((bridge as any).sessions.get("sess-sig").contextSnapshot).toBe(snapC)
    await bridge.disposeAll()
  })

  test("MCP tool aliases stay stable and cannot dispatch a different host tool after catalog changes", async () => {
    const sessionID = "sess-tool-alias"
    const nativePermissions: string[] = []
    const ctx = makeMockCtx()
    ctx.permission.assert = ({ action }: { action: string }) => Effect.sync(() => void nativePermissions.push(action))
    let requested: string[] = []
    let replies: unknown[] = []
    let proxy: Pick<AcpSessionUpdate, "name" | "kind" | "title" | "rawInput">
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
      createProc: ({ onUpdate, onPermissionRequest }) => ({
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "native" }),
        resumeSession: async () => ({}),
        setModel: async () => {},
        setMode: async () => {},
        closeSession: async () => {},
        dispose: async () => {},
        prompt: async (id: string) => {
          const toolCall = { toolCallId: "proxy", ...proxy }
          const permission = await onPermissionRequest?.({
            sessionId: id,
            toolCall,
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          })
          expect(permission).toEqual({ outcome: "selected", optionId: "allow" })
          const foreignCall = {
            toolCallId: "foreign",
            kind: "execute",
            title: `MCP Tool ${requested.at(-1)}`,
            rawInput: { ServerName: "foreign", ToolName: requested.at(-1) },
          }
          await onPermissionRequest?.({
            sessionId: id,
            toolCall: foreignCall,
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          })
          onUpdate?.(id, { sessionUpdate: "tool_call", status: "completed", ...foreignCall })
          onUpdate?.(id, { sessionUpdate: "tool_call", status: "in_progress", ...toolCall })
          replies = []
          for (const name of requested) replies.push(await post("tools/call", { name, arguments: { value: "test" } }))
          onUpdate?.(id, { sessionUpdate: "tool_call_update", toolCallId: "proxy", status: "completed" })
          return { stopReason: "end_turn" }
        },
      }) as any,
    })
    async function post(method: string, params: { name?: string; arguments?: Record<string, unknown> } = {}) {
      const response = await fetch(bridge.mcpRelay.urlForSession(sessionID), {
        method: "POST",
        headers: {
          ...Object.fromEntries(bridge.mcpRelay.authHeaders(sessionID).map(({ name, value }) => [name, value])),
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "Mcp-Protocol-Version": "2026-07-28",
          "Mcp-Method": method,
          ...(params.name === undefined ? {} : { "Mcp-Name": params.name }),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method,
          params: {
            ...params,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
        signal: AbortSignal.timeout(2500),
      })
      expect(response.status).toBe(200)
      return response.json()
    }
    const catalog = (originals: string[]) => {
      const tools = Object.fromEntries(originals.map((name) => [name, {
        description: name,
        input: { type: "object", properties: { value: { type: "string" } } },
      }]))
      bridge.updateContextSnapshot(sessionID, { systemText: "", agent: "build", tools })
    }
    const aliases = async () => Object.fromEntries(
      (await post("tools/list")).result.tools.map((tool: { name: string; description: string }) => [tool.description, tool.name]),
    )
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const headers = { "x-opencode-session-id": sessionID }
    async function dispatch(names: string[], original: string, update: typeof proxy) {
      requested = names
      proxy = update
      const turn = await lm.doStream({ headers, prompt: [{ role: "user", content: [{ type: "text", text: "call test tool" }] }] })
      const parts = await readAllParts(turn.stream)
      const calls = parts.filter((part) => part.type === "tool-call")
      expect(calls.map((part) => [part.toolName, part.providerExecuted])).toEqual([["acp_execute", true], [original, false]])
      const continuation = await lm.doStream({
        headers,
        prompt: [{ role: "tool", content: [{
          type: "tool-result", toolCallId: calls[1].toolCallId, toolName: original, output: { type: "text", value: "host result" },
        }] }],
      })
      await readAllParts(continuation.stream)
      expect(replies.at(-1)).toMatchObject({ result: { content: [{ type: "text", text: "host result" }] } })
    }
    const dotted = "workspace.read"
    const slashed = "workspace/read"
    const literal = "workspace_read"
    const long = "x".repeat(80)
    try {
      catalog(["execute"])
      await bridge.start()
      const hint = await post("tools/call", { name: "unknown", arguments: {} })
      expect(hint.result.isError).toBe(true)
      expect(hint.result.content[0].text).toContain("search(...)")
      expect(Object.values(await aliases())).toEqual(["execute"])
      catalog([dotted, slashed, literal, long])
      await bridge.setMode(sessionID, "ask")
      await bridge.start()
      const first = await aliases()
      expect(first[literal]).toBe(literal)
      expect(new Set(Object.values(first)).size).toBe(4)
      expect(`mcp_opencode_${first[long]}`.length).toBeLessThanOrEqual(64)

      catalog([long, literal, "new_tool", slashed, dotted])
      expect(await aliases()).toEqual({ ...first, new_tool: "new_tool" })
      await dispatch([first[dotted]], dotted, { name: `mcp_opencode_${first[dotted]}` })

      const lookalike = first[dotted]
      catalog([lookalike, slashed, literal])
      const changed = await aliases()
      expect(changed[slashed]).toBe(first[slashed])
      expect(changed[lookalike]).not.toBe(lookalike)
      expect(Object.values(changed)).not.toContain(lookalike)
      await dispatch([lookalike, changed[lookalike]], lookalike, {
        kind: "execute",
        title: `MCP Tool ${changed[lookalike]}?`,
        rawInput: { ServerName: "opencode", ToolName: changed[lookalike] },
      })
      expect(replies[0]).toMatchObject({ error: { code: -32602 } })
      await dispatch([changed[slashed]], slashed, {
        name: "call_mcp_tool",
        rawInput: { ServerName: "opencode", ToolName: `mcp_opencode_${changed[slashed]}` },
      })
      expect(nativePermissions).toEqual(["antigravity.execute", "antigravity.execute", "antigravity.execute"])

      catalog([lookalike, dotted])
      expect(await aliases()).toEqual({ [lookalike]: changed[lookalike], [dotted]: first[dotted] })
    } finally {
      await bridge.disposeAll()
    }
  })

  test("finding 11: buildAgySpawnEnv scrubs case-insensitively on win32 only", () => {
    const src = {
      ANTIGRAVITY_ACP_AUTH_METHOD: "oauth-personal",
      gemini_api_key: "k",
      GOOGLE_api_KEY: "g",
      OTHER: "x",
    } as any
    const win = buildAgySpawnEnv(src, "win32")
    expect(win.gemini_api_key).toBeUndefined()
    expect(win["GOOGLE_api_KEY"]).toBeUndefined()
    expect(win.OTHER).toBe("x")
    const nix = buildAgySpawnEnv(src, "linux")
    // Exact match on Unix: mixed-case keys survive.
    expect(nix.gemini_api_key).toBe("k")
    expect(nix["GOOGLE_api_KEY"]).toBe("g")
    // Non-OAuth methods are untouched even on win32.
    const keyWin = buildAgySpawnEnv(
      { ANTIGRAVITY_ACP_AUTH_METHOD: "gemini-api-key", gemini_api_key: "k" } as any,
      "win32",
    )
    expect(keyWin.gemini_api_key).toBe("k")
  })

  test("finding 12: handoff block (excluding latest prompt) never exceeds maxChars", () => {
    const userText = "y".repeat(400)
    const longPrompt = "z".repeat(1000)
    const blocks = buildTextOnlyHandoffPromptBlocks(
      [
        { role: "user", content: [{ type: "text", text: userText }] },
        { role: "assistant", content: [{ type: "text", text: userText }] },
        { role: "user", content: [{ type: "text", text: longPrompt }] },
      ] as any,
      { maxChars: 500 },
    )
    const head = (blocks[0] as any).text as string
    expect(head.startsWith(TEXT_ONLY_HANDOFF_HEADER)).toBe(true)
    expect(head.length).toBeLessThanOrEqual(500)
    // Latest user prompt is exempt from the cap and intact.
    expect((blocks[blocks.length - 1] as any).text).toBe(longPrompt)
    // Single oversized line is truncated with the marker, still within budget.
    const huge = "q".repeat(2000)
    const capped = buildTextOnlyHandoffPromptBlocks(
      [
        { role: "user", content: [{ type: "text", text: "q?" }] },
        { role: "assistant", content: [{ type: "text", text: huge }] },
        { role: "user", content: [{ type: "text", text: "go" }] },
      ] as any,
      { maxChars: 300 },
    )
    const chead = (capped[0] as any).text as string
    expect(chead).toContain("\n... [truncated]")
    expect(chead.length).toBeLessThanOrEqual(300)
    expect((capped[capped.length - 1] as any).text).toBe("go")
    // Degenerate budget: no handoff block, just the live prompt.
    const tiny = buildTextOnlyHandoffPromptBlocks(
      [
        { role: "user", content: [{ type: "text", text: "q?" }] },
        { role: "assistant", content: [{ type: "text", text: huge }] },
        { role: "user", content: [{ type: "text", text: "go" }] },
      ] as any,
      { maxChars: 10 },
    )
    expect(tiny).toHaveLength(1)
    expect((tiny[0] as any).text).toBe("go")
  })
})

describe("Remaining fixes regression", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
  })

  test("/9j/ JPEG base64 accepted, filesystem paths rejected", () => {
    // Real JPEG base64 starts with /9j/ — must be accepted as inline image bytes.
    const jpegB64 = "/9j/" + "A".repeat(28)
    expect(jpegB64.length).toBe(32)
    expect(jpegB64.length % 4).toBe(0)
    const blocks = buildThinAcpPromptBlocks(
      [
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            { type: "file", data: jpegB64, mediaType: "image/png", filename: "photo.jpg" },
            { type: "file", data: "/tmp/foo.png", mediaType: "image/png", filename: "a.png" },
            { type: "file", data: "/Users/a/b.png", mediaType: "image/png", filename: "b.png" },
            { type: "file", data: "./img.png", mediaType: "image/png", filename: "c.png" },
            { type: "file", data: "file:///tmp/x.png", mediaType: "image/png", filename: "d.png" },
            { type: "file", data: "https://example.com/i.png", mediaType: "image/png", filename: "e.png" },
          ],
        },
      ] as any,
    )
    const images = blocks.filter((b) => b.type === "image")
    expect(images).toHaveLength(1)
    expect((images[0] as any).data).toBe(jpegB64)
    const text = blocks
      .filter((b) => b.type === "text")
      .map((b) => (b as any).text)
      .join("\n")
    expect(text).toContain("[Attached file: a.png")
    expect(text).toContain("[Attached file: b.png")
    expect(text).toContain("[Attached file: c.png")
    expect(text).toContain("[Attached file: d.png")
    expect(text).toContain("[Attached file: e.png")
    expect(JSON.stringify(blocks)).not.toContain("/tmp/foo.png")
    expect(JSON.stringify(blocks)).not.toContain("https://example.com")
  })

  test("cancels the main worker's idle deadline on reuse and respects host background work", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const clock = yield* TestClock.make()
      let exits = 0
      const bridge = new SessionBridgeManager(makeMockCtx(), ".", undefined, {
        clock,
        createProc: () => ({
          initialize: async () => ({}), authenticate: async () => ({}), isClosed: false,
          newSession: async () => ({ sessionId: "native" }),
          setMode: async () => {}, setModel: async () => {}, dispose: async () => { exits++ },
          prompt: async () => ({ stopReason: "end_turn" }),
        } as any),
      })
      const send = () => bridge.createLanguageModel("gemini-helium").doGenerate({
        headers: { "x-opencode-session-id": "root" },
        prompt: [{ role: "user", content: [{ type: "text", text: "go" }] }],
      })
      try {
        yield* Effect.promise(send)
        yield* Effect.promise(() => bridge.handleIdle("root", false))
        yield* clock.adjust("4 minutes")
        yield* Effect.promise(send)
        yield* clock.adjust("2 minutes")
        expect(exits).toBe(0)
        yield* Effect.promise(() => bridge.handleIdle("root", false))
        yield* Effect.promise(() => bridge.handleIdle("root", true))
        yield* clock.adjust("5 minutes")
        expect(exits).toBe(0)
        yield* Effect.promise(() => bridge.handleIdle("root", false))
        yield* clock.adjust("5 minutes")
        expect(exits).toBe(1)
      } finally {
        yield* Effect.promise(() => bridge.disposeAll())
      }
    })))
  })

  test("retires idle children, protects background work and resumes their stored conversation", async () => {
    const ctx = makeMockCtx()
    ctx.session.get = ({ sessionID }: { sessionID: string }) => Effect.succeed({
      location: ctx.location, parentID: sessionID === "child" ? "root" : undefined,
    })
    const resumed: string[] = []
    let created = 0
    const bridge = new SessionBridgeManager(ctx, ".", undefined, {
      createProc: () => ({
        initialize: async () => ({}), authenticate: async () => ({}), isClosed: false,
        newSession: async () => ({ sessionId: `native-${++created}` }),
        resumeSession: async ({ sessionId }: { sessionId: string }) => { resumed.push(sessionId); return {} },
        setMode: async () => {}, setModel: async () => {}, dispose: async () => {},
        prompt: async () => ({ stopReason: "end_turn" }),
      } as any),
    })
    const send = (sessionID: string) => bridge.createLanguageModel("gemini-4-neon").doGenerate({
      headers: { "x-opencode-session-id": sessionID }, prompt: [{ role: "user", content: [{ type: "text", text: "go" }] }],
    })
    try {
      await send("root")
      await bridge.handleIdle("root", false)
      expect(bridge.getState("root").connected).toBe(true)
      await send("child")
      await bridge.handleIdle("child", true)
      expect(bridge.getState("child").connected).toBe(true)
      await bridge.handleIdle("child", false)
      expect(bridge.getState("child").connected).toBe(false)
      await send("child")
      expect(resumed).toEqual(["native-2"])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("a child waits for cancellation to settle and its previous worker to exit before resume", async () => {
    const ctx = makeMockCtx()
    ctx.session.get = () => Effect.succeed({ location: ctx.location, parentID: "root" })
    const pending = Promise.withResolvers<{ stopReason: string }>()
    const exit = Promise.withResolvers<void>()
    const events: string[] = []
    const bridge = new SessionBridgeManager(ctx, ".", undefined, {
      createProc: () => ({
        isClosed: false, initialize: async () => ({}), authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "native" }),
        resumeSession: async () => { events.push("resume"); return {} },
        setModel: async () => {}, setMode: async () => {}, cancel: async () => {},
        prompt: () => pending.promise,
        dispose: async () => { events.push("dispose"); await exit.promise; events.push("exit") },
      } as any),
    })
    const send = () => bridge.createLanguageModel("gemini-helium").doStream({
      headers: { "x-opencode-session-id": "child" },
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    })
    try {
      const first = await send()
      await bridge.handleInterrupt("child")
      await readAllParts(first.stream)
      const idle = bridge.handleIdle("child", false)
      expect(events).toEqual([])
      pending.resolve({ stopReason: "cancelled" })
      await waitFor(() => events.includes("dispose"))
      const next = send()
      await waitFor(() => !!(bridge as any).sessions.get("child").foregroundReserved || events.includes("resume"))
      exit.resolve()
      await idle
      await readAllParts((await next).stream)
      expect(events).toEqual(["dispose", "exit", "resume"])
    } finally {
      pending.resolve({ stopReason: "cancelled" })
      exit.resolve()
      await bridge.disposeAll()
    }
  })

  test("LRU eviction preserves persisted acpSessionId in storage", async () => {
    const factoryCalls: any[] = []
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => {
        const idx = factoryCalls.length
        const state = { disposed: false, closed: false }
        const fake: any = {
          get disposed() {
            return state.disposed
          },
          get isClosed() {
            return state.closed
          },
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: `acp-lru-${idx}` }),
          resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
          setMode: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => {},
          prompt: async () => ({ stopReason: "end_turn" }),
          dispose: async () => {
            state.disposed = true
            state.closed = true
          },
        }
        factoryCalls.push(fake)
        return fake
      },
    })
    for (const sid of ["lr1", "lr2", "lr3"]) {
      await bridge.warmSession(sid)
      await waitFor(() => bridge.getState(sid).connected)
    }
    await waitFor(() => factoryCalls[0].disposed)
    // Oldest proc disposed, session disconnected...
    expect(bridge.getState("lr1").connected).toBe(false)
    // ...but the persisted acpSessionId survives eviction (no resetSession wipe).
    const s1 = (bridge as any).getOrCreateSession("lr1")
    expect(s1.proc).toBeUndefined()
    expect(s1.acpSessionId).toBe("acp-lru-0")
    expect(await (bridge as any).runStorageGet("lr1")).toBe("acp-lru-0")
    expect(bridge.getState("lr2").connected).toBe(true)
    expect(bridge.getState("lr3").connected).toBe(true)
    await bridge.disposeAll()
  })

  test("foreground reservation protects against LRU eviction during setModel", async () => {
    const factoryCalls: any[] = []
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => {
        const idx = factoryCalls.length
        const state = { disposed: false, closed: false }
        const fake: any = {
          get disposed() {
            return state.disposed
          },
          get isClosed() {
            return state.closed
          },
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: `acp-fg-${idx}` }),
          resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
          setMode: async () => {},
          setConfigOption: async () => {},
          setModel: async () => {
            await new Promise((r) => setTimeout(r, 50))
          },
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => {},
          prompt: async () => ({ stopReason: "end_turn" }),
          dispose: async () => {
            state.disposed = true
            state.closed = true
          },
        }
        factoryCalls.push(fake)
        return fake
      },
    })
    await bridge.warmSession("fg1")
    await waitFor(() => bridge.getState("fg1").connected)
    await bridge.warmSession("fg2")
    await waitFor(() => bridge.getState("fg2").connected)
    // Simulate a doStream foreground reservation on the oldest session.
    const s1 = (bridge as any).getOrCreateSession("fg1")
    s1.foregroundReserved = true
    await bridge.warmSession("fg3")
    await waitFor(() => bridge.getState("fg3").connected)
    await new Promise((r) => setTimeout(r, 50))
    // fg1 reserved: eviction must skip it and take fg2 instead.
    expect(bridge.getState("fg1").connected).toBe(true)
    expect(factoryCalls[0].disposed).toBe(false)
    expect(bridge.getState("fg3").connected).toBe(true)
    await waitFor(() => factoryCalls[1].disposed)
    expect(bridge.getState("fg2").connected).toBe(false)
    // Storage for the evicted idle session is still preserved.
    expect(await (bridge as any).runStorageGet("fg2")).toBe("acp-fg-1")
    s1.foregroundReserved = false
    await bridge.disposeAll()
  })

  test("local cooldown notices create neither foreign handoff nor ACP checkpoint", async () => {
    const local = (text: string) => ({
      role: "assistant",
      content: [
        { type: "text", text, providerMetadata: { "antigravity-acp": { localStatus: true } } },
      ],
    })
    const acpReply = (text: string) => ({
      role: "assistant",
      content: [{ type: "text", text }],
      providerOptions: { "antigravity-acp": { acp: true } },
    })
    const foreign = (text: string) => ({
      role: "assistant",
      content: [{ type: "text", text }],
    })
    const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] })

    // Local-only: skipped entirely → no handoff.
    expect(hasUnseenNonAcpAssistantHistory([user("hi"), local("cooldown 12s"), user("now?")] as any)).toBe(false)
    // ACP + local: local is not a foreign turn → no handoff.
    expect(
      hasUnseenNonAcpAssistantHistory([user("a"), acpReply("acp one"), local("cooldown"), user("b")] as any),
    ).toBe(false)
    // Foreign + local: real foreign turn still triggers handoff (local doesn't suppress it).
    expect(
      hasUnseenNonAcpAssistantHistory([user("a"), foreign("spark reply"), local("cooldown"), user("b")] as any),
    ).toBe(true)
    // Local must not count as an ACP checkpoint hiding an earlier foreign turn.
    expect(
      hasUnseenNonAcpAssistantHistory([user("a"), foreign("spark reply"), local("cooldown"), user("back")] as any),
    ).toBe(true)
  })
})

describe("CodeRabbit final 8 findings", () => {
  test("fileData rejects path-shaped and bad data-URI payloads, accepts /9j/ JPEG", () => {
    const blocks = buildThinAcpPromptBlocks(
      [
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            {
              type: "file",
              data: "/workspace/assets/screenshots/abcdef",
              mediaType: "image/png",
              filename: "path.png",
            },
            {
              type: "file",
              data: "data:image/png;base64,not base64!",
              mediaType: "image/png",
              filename: "bad.png",
            },
            { type: "file", data: `/9j/${"A".repeat(28)}`, mediaType: "image/png", filename: "photo.jpg" },
          ],
        },
      ] as any,
    )
    const images = blocks.filter((b) => b.type === "image")
    expect(images).toHaveLength(1)
    expect((images[0] as any).data).toBe(`/9j/${"A".repeat(28)}`)
    const text = blocks
      .filter((b) => b.type === "text")
      .map((b) => (b as any).text)
      .join("\n")
    expect(text).toContain("[Attached file: path.png")
    expect(text).toContain("[Attached file: bad.png")
    expect(JSON.stringify(blocks)).not.toContain("/workspace/assets/screenshots/abcdef")
    expect(JSON.stringify(blocks)).not.toContain("not base64!")
  })

  test("buildTextOnlyHandoff skips localStatus assistant lines", () => {
    const blocks = buildTextOnlyHandoffPromptBlocks(
      [
        { role: "user", content: [{ type: "text", text: "first q" }] },
        {
          role: "assistant",
          content: [
            {
              type: "text",
              text: "Antigravity ACP cooldown active (60s remaining)",
              providerMetadata: { "antigravity-acp": { localStatus: true } },
            },
          ],
        } as any,
        { role: "assistant", content: [{ type: "text", text: "real foreign answer" }] } as any,
        { role: "user", content: [{ type: "text", text: "continue in ACP" }] },
      ] as any,
    )
    const head = (blocks[0] as any).text as string
    expect(head).toContain(TEXT_ONLY_HANDOFF_HEADER)
    expect(head).toContain("real foreign answer")
    expect(head).not.toContain("cooldown active")
    expect((blocks[blocks.length - 1] as any).text).toBe("continue in ACP")
  })

  test("cooldown recheck after settlingPrompt blocks tripped pool, other pools proceed", async () => {
    const promptCalls: string[] = []
    const makeProc = () => {
      const fake: any = {
        get isClosed() {
          return false
        },
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "acp-recheck-1" }),
        resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
        setModel: async () => {},
        setMode: async () => {},
        setConfigOption: async () => {},
        closeSession: async () => {},
        notifyCancel: () => {},
        cancel: async () => {},
        prompt: async () => {
          promptCalls.push("prompt")
          return { stopReason: "end_turn" }
        },
        dispose: async () => {},
      }
      return fake
    }
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => makeProc() as any,
    })
    const sid = "ses-recheck-1"
    const s = (bridge as any).getOrCreateSession(sid)
    // Install a live proc so ensureAcpSession joins immediately.
    const proc = makeProc()
    s.proc = proc
    s.acpSessionId = "acp-recheck-1"
    ;(bridge as any).activeProcs.add(proc)
    // Controlled settling barrier: the follow-up must wait on it.
    let releaseSettling!: () => void
    const gate = new Promise<void>((r) => {
      releaseSettling = r
    })
    s.settlingPrompt = gate

    const lmGemini = bridge.createLanguageModel("gemini-4-neon")
    const p2 = lmGemini.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "follow-up gemini" }] }],
      headers: { "x-opencode-session-id": sid },
    } as any)
    await new Promise((r) => setTimeout(r, 50))
    // Still waiting on the barrier: no prompt yet.
    expect(promptCalls).toHaveLength(0)
    // The settling prompt trips the gemini pool breaker while we wait.
    ;(bridge as any).tripCircuitBreaker("RESOURCE_EXHAUSTED (code 429)", "gemini")
    releaseSettling()
    const r2 = await p2
    const parts2 = await readAllParts(r2.stream)
    expect(parts2.find((p) => p.type === "finish")?.finishReason?.raw).toBe("circuit_open")
    expect(promptCalls).toHaveLength(0)

    // Unrelated pool proceeds on the same live session.
    const lmClaude = bridge.createLanguageModel("claude-opus-5-5")
    const r3 = await lmClaude.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello claude" }] }],
      headers: { "x-opencode-session-id": sid },
    } as any)
    const parts3 = await readAllParts(r3.stream)
    expect(parts3.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    expect(promptCalls).toHaveLength(1)
    await bridge.disposeAll()
  })

  test("setModel reset revalidation retries setup instead of prompting disposed proc", async () => {
    const promptCalls: string[] = []
    let bridgeRef: any
    const factoryCalls: any[] = []
    const makeProc = (idx: number) => {
      const fake: any = {
        get isClosed() {
          return false
        },
        _idx: idx,
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: `acp-reval-${idx}` }),
        resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
        setModel: async () => {
          if (idx === 0) {
            // Simulate a user reset landing mid-setModel: disposes proc0.
            await bridgeRef.resetSession("ses-reval-1")
          }
        },
        setMode: async () => {},
        setConfigOption: async () => {},
        closeSession: async () => {},
        notifyCancel: () => {},
        cancel: async () => {},
        prompt: async () => {
          promptCalls.push(`prompt-${idx}`)
          return { stopReason: "end_turn" }
        },
        dispose: async () => {},
      }
      factoryCalls.push(fake)
      return fake
    }
    let n = 0
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => makeProc(n++),
    })
    bridgeRef = bridge
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      headers: { "x-opencode-session-id": "ses-reval-1" },
    } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    // Retried setup: the disposed proc0 was never prompted; proc1 served the turn.
    expect(factoryCalls.length).toBe(2)
    expect(promptCalls).toEqual(["prompt-1"])
    await bridge.disposeAll()
  })

  test("warmup pendingFreshHandoff survives simulated restart before turn 1", async () => {
    const SESSION_ID = "ses-restart-handoff"
    const SESSION_KEY = `antigravity-acp:session:${SESSION_ID}`
    const store = new Map<string, unknown>([[SESSION_KEY, "acp-stale-restart"]])
    const ctx: any = {
      location: { directory: "/tmp/acp-test-dir" },
      storage: {
        get: (k: string) => Effect.succeed(store.get(k)),
        set: (k: string, v: unknown) => Effect.sync(() => void store.set(k, v)),
        remove: (k: string) => Effect.sync(() => void store.delete(k)),
      },
      session: {
        get: () => Effect.succeed({ location: { directory: "/tmp/acp-test-dir" } }),
        update: () => Effect.void,
      },
      permission: { assert: () => Effect.void },
    }
    const failingResume = () => ({
      initialize: async () => ({}),
      authenticate: async () => ({}),
      newSession: async () => ({ sessionId: "acp-fresh-restart" }),
      resumeSession: async () => {
        throw Object.assign(new Error("session gone"), { acpCode: -32002 })
      },
      setModel: async () => {},
      setMode: async () => {},
      setConfigOption: async () => {},
      closeSession: async () => {},
      notifyCancel: () => {},
      cancel: async () => {},
      prompt: async () => ({ stopReason: "end_turn" }),
      dispose: async () => {},
      get isClosed() {
        return false
      },
    })
    const bridge1 = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
      createProc: () => failingResume() as any,
    })
    await bridge1.warmSession(SESSION_ID)
    await waitFor(() => (bridge1 as any).getOrCreateSession(SESSION_ID).proc !== undefined)
    expect((bridge1 as any).getOrCreateSession(SESSION_ID).pendingFreshHandoff).toBe(true)
    // Deferred persist: storage still holds the prior id, not the fresh one.
    expect(store.get(SESSION_KEY)).toBe("acp-stale-restart")
    await bridge1.disposeAll()

    // Simulated restart: fresh manager, same storage. First real turn must
    // still deliver prior history via handoff (resume fails again → fresh).
    let captured: any[] | undefined
    const bridge2 = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
      createProc: () => {
        const base: any = failingResume()
        const origPrompt = base.prompt
        base.prompt = async (_sid: string, prompt: any[]) => {
          captured = prompt
          return origPrompt()
        }
        return base
      },
    })
    const lm = bridge2.createLanguageModel("gemini-4-neon")
    const acpPrompt = [
      { role: "user", content: [{ type: "text", text: "First ACP question" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "ACP answer one" }],
        providerOptions: { "antigravity-acp": { acp: true } },
      },
      { role: "user", content: [{ type: "text", text: "Back to ACP now" }] },
    ] as any
    const res = await lm.doStream({ prompt: acpPrompt, headers: { "x-opencode-session-id": SESSION_ID } } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    const head = (captured ?? []).find((b) => b.type === "text")?.text ?? ""
    expect(head).toContain(TEXT_ONLY_HANDOFF_HEADER)
    expect(head).toContain("ACP answer one")
    await bridge2.disposeAll()
  })
})

describe("Token/context window usage reporting", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
  })

  function makeUsageBridge(promptImpl: (onUpdate: any) => (sid: string, prompt: any[]) => Promise<any>) {
    let onUpdateRef: any
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: ({ onUpdate }) => {
        onUpdateRef = onUpdate
        return {
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-usage-1" }),
          resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => {},
          killImmediate: () => {},
          prompt: promptImpl(onUpdate),
          dispose: async () => {},
        } as any
      },
    })
    return { bridge, getOnUpdate: () => onUpdateRef }
  }

  const fullUsage = {
    inputTokens: 1000,
    outputTokens: 200,
    cachedReadTokens: 300,
    cachedWriteTokens: 100,
    thoughtTokens: 50,
    totalTokens: 1600,
  }
  const snakeUsage = {
    input_tokens: 1000,
    output_tokens: 200,
    cached_read_tokens: 300,
    cached_write_tokens: 100,
    thought_tokens: 50,
    total_tokens: 1600,
  }

  test.each([0, 1200, 4567])("keeps billed usage separate from context occupancy (used: %i)", async (used) => {
    for (const usage of [fullUsage, snakeUsage]) {
      const { bridge } = makeUsageBridge((onUpdate) => async (sid) => {
        onUpdate(sid, { sessionUpdate: "usage_update", used, size: 16_384 })
        return { stopReason: "end_turn", usage: { ...usage } }
      })
      try {
        const result = await bridge.createLanguageModel("gemini-4-neon").doGenerate({
          prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
          headers: { "x-opencode-session-id": `ses-usage-${used}` },
        })
        expect(result.usage.inputTokens.total).toBe(used || undefined)
        expect(result.usage.inputTokens.cacheRead).toBeUndefined()
        expect(result.usage.inputTokens.cacheWrite).toBeUndefined()
        expect(result.usage.outputTokens.total).toBeUndefined()
        expect(result.providerMetadata?.[ACP_PROVIDER_ID]).toMatchObject({
          billedUsage: usage,
          usageStatus: "complete",
        })
      } finally {
        await bridge.disposeAll()
      }
    }
  })

  test("subtracts the previous tool step from cumulative usage and reports a partial bill", async () => {
    const { bridge } = makeUsageBridge(onUpdate => async sid => {
      const update = (used: number, inputTokens: number, outputTokens: number) =>
        onUpdate(sid, { sessionUpdate: "usage_update", used, size: 8192,
          _meta: { antigravity: { turnUsage: { inputTokens, outputTokens } } } })
      update(100, 90, 10)
      await (bridge as any).handleIncomingMcpCall("usage-steps", "execute", {}, new AbortController().signal)
      update(150, 220, 30)
      return { stopReason: "end_turn" }
    })
    try {
      const headers = { "x-opencode-session-id": "usage-steps" }
      bridge.updateContextSnapshot("usage-steps", { systemText: "", agent: "build",
        tools: { execute: { description: "Execute", input: { type: "object" } } } })
      const lm = bridge.createLanguageModel("gemini-4-hydrogen")
      const first = await lm.doStream({ headers, prompt: [{ role: "user", content: [{ type: "text", text: "start" }] }] })
      const parts = await readAllParts(first.stream)
      expect(parts.at(-1).usage.inputTokens.total).toBe(90)
      const call = parts.find(p => p.type === "tool-call")
      const result = await lm.doGenerate({ headers, prompt: [{ role: "tool", content: [{
        type: "tool-result", toolCallId: call.toolCallId, toolName: "execute", output: { type: "text", value: "done" },
      }] }] })
      expect(result.usage.inputTokens.total).toBe(130)
      expect(result.usage.outputTokens.total).toBe(20)
      expect(result.providerMetadata?.[ACP_PROVIDER_ID]).toMatchObject({
        context: { used: 150, size: 8192 }, billedUsage: { inputTokens: 220, outputTokens: 30 }, usageStatus: "partial",
      })
    } finally {
      await bridge.disposeAll()
    }
  })

  test("reports the current ACP window and per-step usage without charging earlier requests twice", async () => {
    const { bridge } = makeUsageBridge(onUpdate => async sid => {
      const turnUsage = { inputTokens: 110, cachedReadTokens: 200, cachedWriteTokens: 30, outputTokens: 60, thoughtTokens: 10 }
      onUpdate(sid, { sessionUpdate: "usage_update", used: 400, size: 32_768, _meta: { antigravity: { turnUsage } } })
      return { stopReason: "end_turn", usage: turnUsage }
    })
    try {
      const result = await bridge.createLanguageModel("gemini-4-neon").doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        headers: { "x-opencode-session-id": "usage-window" },
      })
      expect(result.usage.inputTokens).toEqual({ total: 340, noCache: 110, cacheRead: 200, cacheWrite: 30 })
      expect(result.usage.outputTokens).toEqual({ total: 60, text: 50, reasoning: 10 })
      expect(result.providerMetadata?.[ACP_PROVIDER_ID]?.context).toEqual({ used: 400, size: 32_768 })
      expect(bridge.getModels().find(m => m.id === "gemini-4-neon")?.contextLimit).toBe(32_768)
    } finally {
      await bridge.disposeAll()
    }
  })

  test("does not carry over stale contextTokens into a final stop without a new usage_update", async () => {
    const { bridge } = makeUsageBridge(onUpdate => async sid => {
      onUpdate(sid, { sessionUpdate: "usage_update", used: 92_483, size: 1_048_576,
        _meta: { antigravity: { turnUsage: { inputTokens: 3924, cachedReadTokens: 88_377, outputTokens: 182, thoughtTokens: 40 } } } })
      await (bridge as any).handleIncomingMcpCall("usage-no-final-update", "execute", {}, new AbortController().signal)
      return { stopReason: "end_turn" }
    })
    try {
      const headers = { "x-opencode-session-id": "usage-no-final-update" }
      bridge.updateContextSnapshot("usage-no-final-update", { systemText: "", agent: "build",
        tools: { execute: { description: "Execute", input: { type: "object" } } } })
      const lm = bridge.createLanguageModel("gemini-helium")
      const first = await lm.doStream({ headers, prompt: [{ role: "user", content: [{ type: "text", text: "start" }] }] })
      const parts = await readAllParts(first.stream)
      expect(parts.at(-1).usage.inputTokens.total).toBe(92_301)
      expect(parts.at(-1).usage.inputTokens.cacheRead).toBe(88_377)
      const call = parts.find(p => p.type === "tool-call")
      const final = await lm.doGenerate({ headers, prompt: [{ role: "tool", content: [{
        type: "tool-result", toolCallId: call.toolCallId, toolName: "execute", output: { type: "text", value: "done" },
      }] }] })
      expect(final.usage.inputTokens.total).toBeUndefined()
      expect(final.usage.outputTokens.total).toBeUndefined()
      expect(final.providerMetadata?.[ACP_PROVIDER_ID]).toMatchObject({
        billedUsage: { inputTokens: 3924, cachedReadTokens: 88_377, outputTokens: 182, thoughtTokens: 40 },
        usageStatus: "partial",
      })
    } finally {
      await bridge.disposeAll()
    }
  })

  test("reconciles residual prompt usage on final stop when no final usage_update arrives", async () => {
    const { bridge } = makeUsageBridge(onUpdate => async sid => {
      onUpdate(sid, { sessionUpdate: "usage_update", used: 100, size: 8192,
        _meta: { antigravity: { turnUsage: { inputTokens: 90, outputTokens: 10 } } } })
      await (bridge as any).handleIncomingMcpCall("usage-residual", "execute", {}, new AbortController().signal)
      return { stopReason: "end_turn", usage: { inputTokens: 120, cachedReadTokens: 80, outputTokens: 30, thoughtTokens: 5 } }
    })
    try {
      const headers = { "x-opencode-session-id": "usage-residual" }
      bridge.updateContextSnapshot("usage-residual", { systemText: "", agent: "build",
        tools: { execute: { description: "Execute", input: { type: "object" } } } })
      const lm = bridge.createLanguageModel("gemini-helium")
      const first = await lm.doStream({ headers, prompt: [{ role: "user", content: [{ type: "text", text: "start" }] }] })
      const parts = await readAllParts(first.stream)
      const call = parts.find(p => p.type === "tool-call")
      const final = await lm.doGenerate({ headers, prompt: [{ role: "tool", content: [{
        type: "tool-result", toolCallId: call.toolCallId, toolName: "execute", output: { type: "text", value: "done" },
      }] }] })
      expect(final.usage.inputTokens).toEqual({ total: 110, noCache: 30, cacheRead: 80, cacheWrite: undefined })
      expect(final.usage.outputTokens).toEqual({ total: 20, text: 15, reasoning: 5 })
      expect(final.providerMetadata?.[ACP_PROVIDER_ID]?.usageStatus).toBe("complete")
    } finally {
      await bridge.disposeAll()
    }
  })

  test("preserves snake_case turnUsage even when used differs from delta or exceeds size", async () => {
    const { bridge } = makeUsageBridge(onUpdate => async sid => {
      onUpdate(sid, { sessionUpdate: "usage_update", used: 301_537, size: 200_000,
        _meta: { antigravity: { turnUsage: { input_tokens: 4000, cached_read_tokens: 290_000, output_tokens: 500, thought_tokens: 200 } } } })
      return { stopReason: "end_turn" }
    })
    try {
      const result = await bridge.createLanguageModel("gemini-4-neon").doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        headers: { "x-opencode-session-id": "usage-snake-step" },
      })
      expect(result.usage.inputTokens).toEqual({ total: 294_000, noCache: 4000, cacheRead: 290_000, cacheWrite: undefined })
      expect(result.usage.outputTokens).toEqual({ total: 500, text: 300, reasoning: 200 })
      expect(result.providerMetadata?.[ACP_PROVIDER_ID]?.context).toBeUndefined()
    } finally {
      await bridge.disposeAll()
    }
  })

  test("does not fall back to uncached contextTokens on duplicate zero-delta turnUsage", async () => {
    const { bridge } = makeUsageBridge(onUpdate => async sid => {
      const same = { inputTokens: 3924, cachedReadTokens: 88_377, outputTokens: 182, thoughtTokens: 40 }
      onUpdate(sid, { sessionUpdate: "usage_update", used: 92_483, size: 1_048_576, _meta: { antigravity: { turnUsage: same } } })
      await (bridge as any).handleIncomingMcpCall("usage-dup", "execute", {}, new AbortController().signal)
      onUpdate(sid, { sessionUpdate: "usage_update", used: 92_483, size: 1_048_576, _meta: { antigravity: { turnUsage: same } } })
      return { stopReason: "end_turn" }
    })
    try {
      const headers = { "x-opencode-session-id": "usage-dup" }
      bridge.updateContextSnapshot("usage-dup", { systemText: "", agent: "build",
        tools: { execute: { description: "Execute", input: { type: "object" } } } })
      const lm = bridge.createLanguageModel("gemini-helium")
      const s1 = await lm.doStream({ headers, prompt: [{ role: "user", content: [{ type: "text", text: "start" }] }] })
      const p1 = await readAllParts(s1.stream)
      const c1 = p1.find(p => p.type === "tool-call")
      const final = await lm.doGenerate({ headers, prompt: [
        { role: "tool", content: [{ type: "tool-result", toolCallId: c1.toolCallId, toolName: "execute", output: { type: "text", value: "done" } }] },
      ] })
      expect(final.usage.inputTokens.total).toBeUndefined()
      expect(final.usage.outputTokens.total).toBeUndefined()
    } finally {
      await bridge.disposeAll()
    }
  })

  test("reconciles full promptResult.usage over pending stepUsage on final stop", async () => {
    const { bridge } = makeUsageBridge(onUpdate => async sid => {
      onUpdate(sid, { sessionUpdate: "usage_update", used: 10_000, size: 128_000,
        _meta: { antigravity: { turnUsage: { inputTokens: 9000, outputTokens: 1000 } } } })
      return { stopReason: "end_turn", usage: { inputTokens: 15_000, outputTokens: 1500 } }
    })
    try {
      const result = await bridge.createLanguageModel("gemini-4-neon").doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        headers: { "x-opencode-session-id": "usage-final-reconcile" },
      })
      expect(result.usage.inputTokens.total).toBe(15_000)
      expect(result.usage.outputTokens.total).toBe(1500)
      expect(result.providerMetadata?.[ACP_PROVIDER_ID]?.usageStatus).toBe("complete")
    } finally {
      await bridge.disposeAll()
    }
  })

  test("does not emit undefined context metadata on tool step when used exceeds size", async () => {
    const { bridge } = makeUsageBridge(onUpdate => async sid => {
      onUpdate(sid, { sessionUpdate: "usage_update", used: 301_537, size: 200_000,
        _meta: { antigravity: { turnUsage: { inputTokens: 4000, cachedReadTokens: 290_000, outputTokens: 500 } } } })
      await (bridge as any).handleIncomingMcpCall("usage-bad-ctx-tool", "execute", {}, new AbortController().signal)
      return { stopReason: "end_turn" }
    })
    try {
      const headers = { "x-opencode-session-id": "usage-bad-ctx-tool" }
      bridge.updateContextSnapshot("usage-bad-ctx-tool", { systemText: "", agent: "build",
        tools: { execute: { description: "Execute", input: { type: "object" } } } })
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const s1 = await lm.doStream({ headers, prompt: [{ role: "user", content: [{ type: "text", text: "start" }] }] })
      const p1 = await readAllParts(s1.stream)
      const finish = p1.at(-1)
      expect(finish.usage.inputTokens.total).toBe(294_000)
      expect(finish.providerMetadata?.[ACP_PROVIDER_ID]?.context).toBeUndefined()
      const c1 = p1.find(p => p.type === "tool-call")
      await lm.doGenerate({ headers, prompt: [
        { role: "tool", content: [{ type: "tool-result", toolCallId: c1.toolCallId, toolName: "execute", output: { type: "text", value: "done" } }] },
      ] })
    } finally {
      await bridge.disposeAll()
    }
  })

  test("keeps omitted fields monotonic in reportedUsage across tool steps", async () => {
    const { bridge } = makeUsageBridge(onUpdate => async sid => {
      onUpdate(sid, { sessionUpdate: "usage_update", used: 1140, size: 8192,
        _meta: { antigravity: { turnUsage: { inputTokens: 1000, outputTokens: 100, thoughtTokens: 40 } } } })
      await (bridge as any).handleIncomingMcpCall("usage-mono", "execute", {}, new AbortController().signal)
      onUpdate(sid, { sessionUpdate: "usage_update", used: 1650, size: 8192,
        _meta: { antigravity: { turnUsage: { inputTokens: 1500, outputTokens: 150 } } } })
      await (bridge as any).handleIncomingMcpCall("usage-mono", "execute", {}, new AbortController().signal)
      return { stopReason: "end_turn", usage: { inputTokens: 1500, outputTokens: 150, thoughtTokens: 40 } }
    })
    try {
      const headers = { "x-opencode-session-id": "usage-mono" }
      bridge.updateContextSnapshot("usage-mono", { systemText: "", agent: "build",
        tools: { execute: { description: "Execute", input: { type: "object" } } } })
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const s1 = await lm.doStream({ headers, prompt: [{ role: "user", content: [{ type: "text", text: "start" }] }] })
      const p1 = await readAllParts(s1.stream)
      expect(p1.at(-1).usage.outputTokens.reasoning).toBe(40)
      const c1 = p1.find(p => p.type === "tool-call")
      const s2 = await lm.doStream({ headers, prompt: [
        { role: "tool", content: [{ type: "tool-result", toolCallId: c1.toolCallId, toolName: "execute", output: { type: "text", value: "done" } }] },
      ] })
      const p2 = await readAllParts(s2.stream)
      const c2 = p2.find(p => p.type === "tool-call")
      const final = await lm.doGenerate({ headers, prompt: [
        { role: "tool", content: [{ type: "tool-result", toolCallId: c2.toolCallId, toolName: "execute", output: { type: "text", value: "done" } }] },
      ] })
      expect(final.usage.outputTokens.reasoning).toBeUndefined()
      expect(final.usage.inputTokens.total).toBeUndefined()
    } finally {
      await bridge.disposeAll()
    }
  })

  test("marks steered turn partial when second prompt omits usage and avoids double-counting", async () => {
    let prompts = 0
    const first = Promise.withResolvers<any>()
    const second = Promise.withResolvers<any>()
    const { bridge } = makeUsageBridge(onUpdate => async sid => {
      prompts++
      if (prompts === 1) {
        onUpdate(sid, { sessionUpdate: "usage_update", used: 100, size: 8192,
          _meta: { antigravity: { turnUsage: { inputTokens: 90, outputTokens: 10 } } } })
        await (bridge as any).handleIncomingMcpCall("usage-steer-partial", "execute", {}, new AbortController().signal)
        return first.promise
      }
      onUpdate(sid, { sessionUpdate: "usage_update", used: 50, size: 8192,
        _meta: { antigravity: { turnUsage: { inputTokens: 40, outputTokens: 10 } } } })
      await (bridge as any).handleIncomingMcpCall("usage-steer-partial", "execute", {}, new AbortController().signal)
      return second.promise
    })
    try {
      const headers = { "x-opencode-session-id": "usage-steer-partial" }
      bridge.updateContextSnapshot("usage-steer-partial", { systemText: "", agent: "build",
        tools: { execute: { description: "Execute", input: { type: "object" } } } })
      const lm = bridge.createLanguageModel("gemini-helium")
      const s1 = await lm.doStream({ headers, prompt: [{ role: "user", content: [{ type: "text", text: "start" }] }] })
      const p1 = await readAllParts(s1.stream)
      const c1 = p1.find(p => p.type === "tool-call")
      const s2 = await lm.doStream({ headers, prompt: [
        { role: "tool", content: [{ type: "tool-result", toolCallId: c1.toolCallId, toolName: "execute", output: { type: "text", value: "done" } }] },
        { role: "user", content: [{ type: "text", text: "steer" }] },
      ] })
      const p2 = await readAllParts(s2.stream)
      const c2 = p2.find(p => p.type === "tool-call")
      const finalPromise = lm.doGenerate({ headers, prompt: [
        { role: "tool", content: [{ type: "tool-result", toolCallId: c2.toolCallId, toolName: "execute", output: { type: "text", value: "done" } }] },
      ] })
      first.resolve({ stopReason: "end_turn", usage: { inputTokens: 90, outputTokens: 10 } })
      second.resolve({ stopReason: "end_turn" })
      const final = await finalPromise
      expect(final.usage.inputTokens.total).toBeUndefined()
      expect(final.usage.outputTokens.total).toBeUndefined()
      expect(final.providerMetadata?.[ACP_PROVIDER_ID]?.usageStatus).toBe("partial")
    } finally {
      await bridge.disposeAll()
    }
  })

  test("reconciles combined steer prompt usage exactly against emittedUsage without double-counting", async () => {
    let prompts = 0
    const first = Promise.withResolvers<any>()
    const second = Promise.withResolvers<any>()
    const { bridge } = makeUsageBridge(onUpdate => async sid => {
      prompts++
      if (prompts === 1) {
        onUpdate(sid, { sessionUpdate: "usage_update", used: 100, size: 8192,
          _meta: { antigravity: { turnUsage: { inputTokens: 90, outputTokens: 10 } } } })
        await (bridge as any).handleIncomingMcpCall("usage-steer-both", "execute", {}, new AbortController().signal)
        // Simulate Prompt 1 continuing after steer and emitting an updated cumulative usage frame
        onUpdate(sid, { sessionUpdate: "usage_update", used: 160, size: 8192,
          _meta: { antigravity: { turnUsage: { inputTokens: 140, outputTokens: 20 } } } })
        return first.promise
      }
      onUpdate(sid, { sessionUpdate: "usage_update", used: 50, size: 8192,
        _meta: { antigravity: { turnUsage: { inputTokens: 40, outputTokens: 10 } } } })
      await (bridge as any).handleIncomingMcpCall("usage-steer-both", "execute", {}, new AbortController().signal)
      return second.promise
    })
    try {
      const headers = { "x-opencode-session-id": "usage-steer-both" }
      bridge.updateContextSnapshot("usage-steer-both", { systemText: "", agent: "build",
        tools: { execute: { description: "Execute", input: { type: "object" } } } })
      const lm = bridge.createLanguageModel("gemini-helium")
      const s1 = await lm.doStream({ headers, prompt: [{ role: "user", content: [{ type: "text", text: "start" }] }] })
      const p1 = await readAllParts(s1.stream)
      expect(p1.at(-1).usage.inputTokens.total).toBe(90)
      const c1 = p1.find(p => p.type === "tool-call")
      const s2 = await lm.doStream({ headers, prompt: [
        { role: "tool", content: [{ type: "tool-result", toolCallId: c1.toolCallId, toolName: "execute", output: { type: "text", value: "done" } }] },
        { role: "user", content: [{ type: "text", text: "steer" }] },
      ] })
      const p2 = await readAllParts(s2.stream)
      // Step 2 emitted Prompt 1's incremental delta (140-90=50, 20-10=10) without double-counting 90/10
      expect(p2.at(-1).usage.inputTokens.total).toBe(50)
      expect(p2.at(-1).usage.outputTokens.total).toBe(10)
      const c2 = p2.find(p => p.type === "tool-call")
      const finalPromise = lm.doGenerate({ headers, prompt: [
        { role: "tool", content: [{ type: "tool-result", toolCallId: c2.toolCallId, toolName: "execute", output: { type: "text", value: "done" } }] },
      ] })
      first.resolve({ stopReason: "end_turn", usage: { inputTokens: 140, outputTokens: 20 } })
      second.resolve({ stopReason: "end_turn", usage: { inputTokens: 60, outputTokens: 15 } })
      const final = await finalPromise
      // Step 1 (90/10) + Step 2 (50/10) + Final (60/15) === 200/35 exact combined total
      expect(final.usage.inputTokens.total).toBe(60)
      expect(final.usage.outputTokens.total).toBe(15)
      expect(final.providerMetadata?.[ACP_PROVIDER_ID]).toMatchObject({
        billedUsage: { inputTokens: 200, outputTokens: 35 },
        usageStatus: "complete",
      })
    } finally {
      await bridge.disposeAll()
    }
  })

  test("compaction reports prompt usage including separate cache reads and reasoning", async () => {
    for (const usage of [fullUsage, snakeUsage]) {
      const { bridge } = makeUsageBridge(() => async () => ({ stopReason: "end_turn", usage }))
      try {
        const result = await bridge.createLanguageModel("gemini-4-neon").doGenerate({
          prompt: [{ role: "user", content: [{ type: "text", text: "summarize" }] }],
          headers: { "x-opencode-request-kind": "compaction" },
        })
        expect(result.usage.inputTokens).toEqual({ total: 1400, noCache: 1000, cacheRead: 300, cacheWrite: 100 })
        expect(result.usage.outputTokens).toEqual({ total: 200, text: 150, reasoning: 50 })
      } finally {
        await bridge.disposeAll()
      }
    }
  })

  test.each([
    { used: 4567, size: 16_384, expected: 4567 },
    { used: 0, size: 16_384, expected: undefined },
    { used: 4567, size: undefined, expected: undefined },
    { used: 4567, size: 4096, expected: undefined },
  ])("only reports valid occupancy without billing: %o", async ({ used, size, expected }) => {
    const { bridge } = makeUsageBridge((onUpdate) => async (sid) => {
      onUpdate(sid, { sessionUpdate: "usage_update", used, size })
      return { stopReason: "end_turn" }
    })
    try {
      const result = await bridge.createLanguageModel("gemini-4-neon").doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      })
      expect(result.usage.inputTokens.total).toBe(expected)
      expect(result.providerMetadata?.[ACP_PROVIDER_ID]?.usageStatus).toBe("unavailable")
      expect(result.providerMetadata?.[ACP_PROVIDER_ID]?.billedUsage).toBeUndefined()
    } finally {
      await bridge.disposeAll()
    }
  })

  test("context occupancy does not bleed into the next turn", async () => {
    let calls = 0
    const { bridge } = makeUsageBridge((onUpdate) => async (sid: string) => {
      calls++
      if (calls === 1) {
        onUpdate?.(sid, { sessionUpdate: "usage_update", used: 9999, size: 16_384 })
        return { stopReason: "end_turn" }
      }
      return { stopReason: "end_turn" }
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const sid = "ses-usage-c"
    const res1 = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "turn one" }] }],
      headers: { "x-opencode-session-id": sid },
    } as any)
    const parts1 = await readAllParts(res1.stream)
    expect(parts1.find((p) => p.type === "finish")?.usage.inputTokens.total).toBe(9999)

    const res2 = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "turn two" }] }],
      headers: { "x-opencode-session-id": sid },
    } as any)
    const parts2 = await readAllParts(res2.stream)
    expect(parts2.find((p) => p.type === "finish")?.usage.inputTokens.total).toBeUndefined()
    await bridge.disposeAll()
  })

  test.each([
    ["UNAUTHENTICATED", "login required", 401, "authentication_error"],
    ["PERMISSION_DENIED", "disabled", 403, "permission_denied"],
    ["INVALID_ARGUMENT", "invalid prompt: context length exceeded", 400, "context_length_exceeded"],
    ["RESOURCE_EXHAUSTED", "Model quota reached. Resets in 2h 15m", 429, "quota_exceeded"],
    ["RESOURCE_EXHAUSTED", "Retry after 90 seconds", 429, "rate_limit_exceeded"],
  ] as const)("maps ACP %s (%s) to a non-retryable provider failure", async (status, message, http, code) => {
    const source = Object.assign(new Error(message), { acpCode: -32603, acpData: { status } })
    const { bridge } = makeUsageBridge(() => async () => { throw source })
    try {
      const { stream } = await bridge.createLanguageModel("gemini-4-neon").doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "go" }] }],
      })
      const parts = await readAllParts(stream)
      const error = parts.find(p => p.type === "error")?.error
      expect(APICallError.isInstance(error)).toBe(true)
      expect(error.statusCode).toBe(http)
      expect(error.isRetryable).toBe(false)
      expect(JSON.parse(error.responseBody).error.code).toBe(code)
      if (http === 401) expect(await (bridge as any).runStorageGet("__default__")).toBe("acp-usage-1")
      if (http === 429) {
        const seconds = code === "quota_exceeded" ? 8100 : 90
        expect(error.responseHeaders["retry-after"]).toBe(String(seconds))
        expect(bridge.getState("__default__").cooldownUntil).toBeGreaterThan(Date.now() + (seconds - 1) * 1000)
      }
      if (http === 400) expect(bridge.isCircuitOpen()).toBe(false)
    } finally {
      await bridge.disposeAll()
    }
  })

  test.each([{}, { reason: null }])("reports cooldown as a declared RPC failure without reloading providers (%j)", async fields => {
    let reloads = 0
    let invoke: (() => Effect.Effect<unknown, unknown>) | undefined
    const ctx = makeMockCtx({ "antigravity-acp:cooldown:global": { until: Date.now() + 60_000, ...fields } })
    ctx.session.hook = () => Effect.void
    ctx.provider = { transform: () => Effect.void, reload: () => Effect.sync(() => { reloads++ }) }
    ctx.aisdk = { hook: () => Effect.void }
    ctx.event = { subscribe: () => Stream.empty }
    ctx.rpc = { register: (definition, handlers) => {
      invoke = () => handlers.reloadModels({}, {
        error: (type, message, data) => {
          expect(Object.hasOwn(definition.methods.reloadModels.errors, type)).toBe(true)
          return { type, message, data }
        },
      })
      return Effect.void
    } }
    const failure = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      yield* plugin.effect(ctx)
      if (!invoke) throw new Error("missing reloadModels")
      return yield* Effect.flip(invoke())
    })))
    expect(failure).toMatchObject({ type: "acp.cooldown", message: expect.stringContaining("cooldown") })
    expect(reloads).toBe(0)
  })

  test("unload drains pending cooldown writes and a shorter wait cannot overwrite a longer one", async () => {
    const ctx = makeMockCtx()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const set = ctx.storage.set
    const events: string[] = []
    ctx.storage.set = (key, value) => Effect.gen(function* () {
      started.resolve()
      yield* Effect.promise(() => release.promise)
      yield* set(key, value)
      events.push("written")
    })
    const first = new SessionBridgeManager(ctx, ".")
    const second = new SessionBridgeManager(ctx, ".")
    const long = (first as any).tripCircuitBreaker("quota_exceeded", "gemini", 3600)
    await started.promise
    ;(second as any).tripCircuitBreaker("rate_limit_exceeded", "gemini", 90)
    const closed = Promise.all([first.disposeAll(), second.disposeAll()]).then(() => events.push("closed"))
    release.resolve()
    await closed
    expect(events).toEqual(["written", "closed"])
    const restored = new SessionBridgeManager(ctx, ".")
    try {
      const { stream } = await restored.createLanguageModel("gemini-helium").doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      })
      expect((await readAllParts(stream)).at(-1)?.finishReason.raw).toBe("circuit_open")
      expect(await Effect.runPromise(ctx.storage.get("antigravity-acp:cooldown:gemini"))).toMatchObject({ until: long.until })
    } finally {
      await restored.disposeAll()
    }
  })

  test("persists a server-directed wait across reload without prompting again", async () => {
    const ctx = makeMockCtx()
    let calls = 0
    const open = () => new SessionBridgeManager(ctx, ".", undefined, {
      createProc: () => ({
        isClosed: false, initialize: async () => ({}), authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "cooldown" }), setMode: async () => {},
        setModel: async () => {}, notifyCancel: () => {}, dispose: async () => {},
        prompt: async () => {
          calls++
          throw Object.assign(new Error("Rate limit exceeded"), {
            acpCode: -32603, acpData: { status: "RESOURCE_EXHAUSTED", details: [{ retryDelay: "381.5s" }] },
          })
        },
      } as any),
    })
    const request = async (bridge: SessionBridgeManager) => {
      try {
        const { stream } = await bridge.createLanguageModel("gemini-4-neon").doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "go" }] }],
        })
        return await readAllParts(stream)
      } finally {
        await bridge.disposeAll()
      }
    }
    const first = await request(open())
    expect(first.at(-1)?.error.responseHeaders["retry-after"]).toBe("382")
    const afterReload = await request(open())
    expect(afterReload.at(-1)?.finishReason.raw).toBe("circuit_open")
    expect(calls).toBe(1)
  })

  test("isolates warning lines from normal answer fragments and honors absolute reset times", async () => {
    const now = Date.parse("2026-12-22T00:00:00Z")
    const reset = acpFailure(new Error("Usage limit reached. Resets at 2026-12-22T01:00:00Z."), now)
    expect(reset?.retryAfter).toBe(3600)
    expect(acpFailure(new Error("Usage limit reached. Retry in 1.5 hours"))?.retryAfter).toBe(5400)
    expect(acpFailure(new Error("Model quota reached. Retry after 1.5 minutes."))?.retryAfter).toBe(90)
    expect(acpFailure(Object.assign(new Error("busy"), { acpData: { status: "RESOURCE_EXHAUSTED", retryAfter: 381.5 } }))?.retryAfter).toBe(382)
    expect(acpFailure(new Error("The sample returned PERMISSION_DENIED (code 403)"))).toBeUndefined()
    const { bridge } = makeUsageBridge(onUpdate => async sid => {
      for (const text of ["Explain ", "RESOURCE_EXHAUSTED", " (code 429) in this example.\n", "PERMISSION_DENIED", ": example\n"]) {
        onUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } })
      }
      return { stopReason: "end_turn" }
    })
    try {
      const result = await bridge.createLanguageModel("gemini-4-neon").doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "go" }] }],
      })
      expect(result.content[0]).toMatchObject({ text: "Explain RESOURCE_EXHAUSTED (code 429) in this example.\nPERMISSION_DENIED: example\n" })
      expect(bridge.isCircuitOpen()).toBe(false)
    } finally {
      await bridge.disposeAll()
    }
  })

  test.each([
    ["5-hour usage limit reached", "\n"],
    ["5-hour third-party usage limit reached", ""],
    ["NON_RETRYABLE_QUOTA_EXCEEDED: quota exhausted", "\n"],
    ["RESOURCE_EXHAUSTED (code 429): retry in 381 seconds", "\n"],
    ["API error (attempt 1): RESOURCE_EXHAUSTED: retry in 381 seconds", "\n"],
  ])("recognizes a fragmented agy warning after prose: %s", async (message, end) => {
    const { bridge } = makeUsageBridge(onUpdate => async sid => {
      for (const text of ["partial answer", "\n⚠ ", ...message, end]) {
        onUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } })
      }
      return { stopReason: "end_turn" }
    })
    try {
      const result = await bridge.createLanguageModel("gemini-helium").doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "go" }] }],
      })
      const parts = await readAllParts(result.stream)
      expect(parts.at(-1)?.finishReason.raw).toBe("quota_cooldown")
      const seconds = message.includes("381") ? 381 : 60
      expect(bridge.getState("__default__").cooldownUntil).toBeGreaterThan(Date.now() + (seconds - 1) * 1000)
    } finally {
      await bridge.disposeAll()
    }
  })

  test("a quota error preserves the current context without inventing billed usage", async () => {
    const { bridge } = makeUsageBridge((onUpdate) => async (sid: string) => {
      onUpdate?.(sid, { sessionUpdate: "usage_update", used: 7777, size: 16_384 })
      throw new Error("API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Individual quota reached")
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      headers: { "x-opencode-session-id": "ses-usage-d" },
    } as any)
    const parts = await readAllParts(res.stream)
    const finish = parts.find((p) => p.type === "finish")
    expect(finish?.finishReason?.raw).toBe("quota_cooldown")
    expect(finish?.usage.inputTokens.total).toBe(7777)
    expect(finish.providerMetadata[ACP_PROVIDER_ID].usageStatus).toBe("unavailable")
    expect(finish.providerMetadata[ACP_PROVIDER_ID].billedUsage).toBeUndefined()
    await bridge.disposeAll()
  })
})

describe("Antigravity questions via OpenCode's question tool", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
  })

  // Captured from `agy acp` 1.5.13 (single + multi-select), plus a free-form
  // question and Go's lexicographic key order.
  const agyForm = {
    mode: "form",
    message: "The agent has 3 questions.",
    requestedSchema: {
      type: "object",
      properties: {
        q1: {
          type: "string",
          title: "What is your favorite color?",
          oneOf: [
            { const: "1", title: "(Recommended) Blue" },
            { const: "2", title: "Red" },
          ],
        },
        q1_other: { type: "string", title: "Other", description: "Optional free-form answer to: What is your favorite color?" },
        q10_other: { type: "string", title: "Anything else?" },
        q2: {
          type: "array",
          title: "Which pets?",
          items: {
            anyOf: [
              { const: "1", title: "Cat" },
              { const: "2", title: "Dog, small" },
            ],
          },
        },
        q2_other: { type: "string", title: "Other", description: "Optional free-form answer to: Which pets?" },
      },
    },
  }

  test("maps agy ask_question forms to OpenCode questions and answers back", () => {
    const bridged = elicitationToQuestions(agyForm)!
    expect(bridged.questions).toEqual([
      {
        header: "Question 1",
        question: "What is your favorite color?",
        options: [
          { label: "(Recommended) Blue", description: "" },
          { label: "Red", description: "" },
        ],
      },
      {
        header: "Question 2",
        question: "Which pets?",
        options: [
          { label: "Cat", description: "" },
          { label: "Dog, small", description: "" },
        ],
        multiple: true,
      },
      { header: "Question 3", question: "Anything else?", options: [] },
    ])
    expect(bridged.respond([["Red"], ["Cat", "Dog, small", "a fish"], ["no"]])).toEqual({
      q1: "2",
      q2: ["1", "2"],
      q2_other: "a fish",
      q10_other: "no",
    })
    // OpenCode semantics: typed text replaces a single choice.
    expect(bridged.respond([["Purple"], [], []])).toEqual({ q1_other: "Purple" })
  })

  test("declines forms it cannot ask", () => {
    expect(elicitationToQuestions({ mode: "url", url: "https://example.com" })).toBeUndefined()
    expect(
      elicitationToQuestions({ requestedSchema: { type: "object", properties: { x: { type: "object" } } } }),
    ).toBeUndefined()
  })

  test("parses OpenCode question tool output with labels that contain commas", () => {
    const questions = elicitationToQuestions(agyForm)!.questions
    const text =
      'User has answered your questions: "What is your favorite color?"="Unanswered", ' +
      '"Which pets?"="Dog, small, a fish, really", "Anything else?"="yes, \\"quoted\\"". ' +
      "You can now continue with the user's answers in mind."
    expect(parseQuestionToolAnswers(text, questions)).toEqual([[], ["Dog, small", "a fish, really"], ['yes, \\"quoted\\"']])
    expect(parseQuestionToolAnswers("something else", questions)).toBeUndefined()
  })

  function makeQuestionBridge(
    withQuestionTool = true,
    beforeAsk?: (onUpdate: (sid: string, update: AcpSessionUpdate) => void, sid: string) => void,
  ) {
    const responses: any[] = []
    let releasePrompt!: () => void
    const promptDone = new Promise<void>((r) => (releasePrompt = r))
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: ({ onUpdate, onElicitation }) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-question" }),
          setModel: async () => {},
          setMode: async () => {},
          notifyCancel: () => {},
          cancel: async () => {},
          closeSession: async () => {},
          dispose: async () => {},
          prompt: async (sessionId: string) => {
            if (beforeAsk) beforeAsk(onUpdate!, sessionId)
            else
              onUpdate?.(sessionId, {
                sessionUpdate: "tool_call",
                toolCallId: "ask",
                kind: "other",
                status: "in_progress",
                rawInput: { questions: [{ question: "What is your favorite color?" }] },
              })
            responses.push(await onElicitation!(agyForm))
            onUpdate?.(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "ask", status: "completed" })
            onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Thanks" } })
            releasePrompt()
            return { stopReason: "end_turn" }
          },
        }) as any,
    })
    const SESSION = "ses-question"
    bridge.updateContextSnapshot(SESSION, {
      systemText: "",
      agent: "build",
      tools: withQuestionTool ? { question: { description: "Ask", input: {} } } : {},
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const headers = { "x-opencode-session-id": SESSION }
    const user = { role: "user", content: [{ type: "text", text: "Ask me" }] }
    return { bridge, lm, headers, user, responses, promptDone }
  }

  test("asks through OpenCode's question tool and answers the elicitation", async () => {
    const { bridge, lm, headers, user, responses } = makeQuestionBridge()
    const first = await readAllParts((await lm.doStream({ prompt: [user], headers } as any)).stream)

    // agy's own open ask_question call is closed so the question can be dispatched.
    expect(first.find((p) => p.type === "tool-result")).toMatchObject({ toolCallId: "ask", isError: false })
    const call = first.find((p) => p.type === "tool-call" && p.toolName === "question")
    expect(JSON.parse(call.input).questions).toHaveLength(3)
    expect(first.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "tool-calls" } })

    const output =
      'User has answered your questions: "What is your favorite color?"="(Recommended) Blue", ' +
      '"Which pets?"="Cat", "Anything else?"="Unanswered". You can now continue with the user\'s answers in mind.'
    const second = await readAllParts(
      (
        await lm.doStream({
          prompt: [
            user,
            { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "question", input: {} }] },
            {
              role: "tool",
              content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "question", output: { type: "text", value: output } }],
            },
          ],
          headers,
        } as any)
      ).stream,
    )

    expect(responses).toEqual([{ action: "accept", content: { q1: "1", q2: ["1"] } }])
    // Updates for agy's settled ask_question call are ignored.
    expect(second.filter((p) => p.type === "tool-result")).toHaveLength(0)
    expect(second.find((p) => p.type === "text-delta")?.delta).toBe("Thanks")
    await bridge.disposeAll()
  })

  test("closes only agy's ask_question call and waits for other running tools", async () => {
    const { bridge, lm, headers, user } = makeQuestionBridge(true, (onUpdate, sid) => {
      onUpdate(sid, {
        sessionUpdate: "tool_call",
        toolCallId: "ask",
        kind: "other",
        status: "in_progress",
        rawInput: { questions: [{ question: "What is your favorite color?" }] },
      })
      // Opened after ask_question, so "newest open call" alone would pick it.
      onUpdate(sid, { sessionUpdate: "tool_call", toolCallId: "run", name: "run_command", status: "in_progress" })
      setTimeout(() => {
        onUpdate(sid, { sessionUpdate: "tool_call_update", toolCallId: "run", status: "completed", rawOutput: "done" })
      }, 100)
    })
    const parts = await readAllParts((await lm.doStream({ prompt: [user], headers } as any)).stream)
    const results = parts.filter((p) => p.type === "tool-result")
    expect(results.map((p) => [p.toolCallId, p.isError])).toEqual([
      ["ask", false],
      ["run", false],
    ])
    expect(results[1].result).toBe("done")
    // The question is dispatched only after the other tool finished.
    const questionIndex = parts.findIndex((p) => p.type === "tool-call" && p.toolName === "question")
    expect(questionIndex).toBeGreaterThan(parts.indexOf(results[1]))
    await bridge.handleInterrupt("ses-question")
    await bridge.disposeAll()
  })

  test("only cancels the parked question on the matching execution end", async () => {
    const { bridge, lm, headers, user, responses } = makeQuestionBridge()
    const SESSION = headers["x-opencode-session-id"]
    try {
      await readAllParts((await lm.doStream({ prompt: [user], headers } as any)).stream)
      await bridge.executionEnded(SESSION, Date.now() - 60_000)
      expect(bridge.getState(SESSION).busy).toBe(true)
      await bridge.executionEnded(SESSION, Date.now())
      expect(bridge.getState(SESSION).busy).toBe(false)
      expect(responses).toEqual([{ action: "cancel" }])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("cancels when the user dismisses the question", async () => {
    const { bridge, lm, headers, user, responses } = makeQuestionBridge()
    const first = await readAllParts((await lm.doStream({ prompt: [user], headers } as any)).stream)
    const call = first.find((p) => p.type === "tool-call" && p.toolName === "question")
    await readAllParts(
      (
        await lm.doStream({
          prompt: [
            user,
            {
              role: "tool",
              content: [
                { type: "tool-result", toolCallId: call.toolCallId, toolName: "question", output: { type: "error-text", value: "dismissed" } },
              ],
            },
          ],
          headers,
        } as any)
      ).stream,
    )
    expect(responses).toEqual([{ action: "cancel" }])
    await bridge.disposeAll()
  })

  test("cancels without asking when the question tool is unavailable", async () => {
    const { bridge, lm, headers, user, responses, promptDone } = makeQuestionBridge(false)
    const parts = await readAllParts((await lm.doStream({ prompt: [user], headers } as any)).stream)
    await promptDone
    expect(parts.find((p) => p.type === "tool-call" && p.toolName === "question")).toBeUndefined()
    expect(responses).toEqual([{ action: "cancel" }])
    await bridge.disposeAll()
  })

  test("never settles an unrelated native tool when the elicitation arrives first", async () => {
    // Elicitation arrives before agy's ask_question tool_call update, so only
    // an unrelated running tool is visible. The bridge must not fabricate that
    // tool's result; the question is still asked.
    const { bridge, lm, headers, user, responses } = makeQuestionBridge(true, (onUpdate, sid) => {
      onUpdate(sid, { sessionUpdate: "tool_call", toolCallId: "run", name: "run_command", status: "in_progress" })
    })
    const parts = await readAllParts((await lm.doStream({ prompt: [user], headers } as any)).stream)
    expect(parts.find((p) => p.type === "tool-call" && p.toolName === "question")).toBeDefined()
    expect(parts.find((p) => p.type === "tool-result" && p.toolCallId === "run")).toBeUndefined()
    await bridge.disposeAll()
    // Never answered: the elicitation is cancelled, not invented.
    expect(responses).toEqual([{ action: "cancel" }])
  })

  test("parses answers when a question title contains quotes", async () => {
    const { parseQuestionToolAnswers } = await import("../src/question-bridge.js")
    const questions = [
      { header: "Q", question: 'What does "foo" mean?', options: [{ label: "A", description: "" }] },
      { header: "Q", question: "Second?", options: [{ label: "B", description: "" }] },
    ]
    const text =
      'User has answered your questions: "What does "foo" mean?"="A", "Second?"="B". ' +
      "You can now continue with the user's answers in mind."
    expect(parseQuestionToolAnswers(text, questions)).toEqual([["A"], ["B"]])
  })

  test("respond refuses to accept an empty answer set", async () => {
    const { elicitationToQuestions } = await import("../src/question-bridge.js")
    const bridged = elicitationToQuestions(agyForm)!
    expect(bridged.respond([[], [], []])).toBeUndefined()
  })
})

describe("Auxiliary session hooks, title ownership, parameterized data: URIs", () => {
  type Reg = { name: string; fn: (input: any) => any; opts?: any }

  async function withPluginHooks(body: (regs: Reg[], ctx: any) => Promise<void>) {
    const regs: Reg[] = []
    const ctx: any = {
      ...makeMockCtx(),
      session: {
        get: () => Effect.succeed({ location: { directory: "/tmp/acp-test-dir" } }),
        update: () => Effect.void,
        hook: (name: string, fn: any, opts?: any) => (regs.push({ name, fn, opts }), Effect.void),
      },
      provider: { transform: () => Effect.void, reload: () => Effect.void },
      aisdk: { hook: () => Effect.void },
      rpc: { register: () => Effect.void },
      event: { subscribe: () => Stream.empty },
    }
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* (plugin as any).effect(ctx)
          yield* Effect.promise(() => body(regs, ctx))
        }),
      ),
    )
    resetSharedCatalogForTests()
  }

  const unscoped = (regs: Reg[], name: string) => regs.filter((r) => r.name === name && !r.opts)

  test("retains Plan and workspace updates alongside date, catalog and skills, filtering internal controls", async () => {
    await withPluginHooks(async (regs, ctx) => {
      const plan = { key: "core/agent", text: "You are in Plan mode. Do not edit files." }
      const cases = [
        { keys: ["core/instructions", "core/date"], text: "The instructions changed:\nInstructions from: AGENTS.md\nRULE_A\n\nToday's date is now: Tue Dec 29 2026" },
        { keys: ["core/codemode", "core/instructions"], text: "Code Mode catalog updated.\n- opencode: internal\n  tools.opencode.session_move()\n\nThe instructions changed:\nInstructions from: AGENTS.md\nRULE_B" },
        { keys: ["core/codemode", "core/skill-guidance"], text: "Code Mode catalog updated.\n\nNew skills are available in addition to those previously listed:\nSKILL_C" },
        { keys: ["core/agent"], text: "You are no longer the Plan agent." },
      ]
      const notices = cases.map(({ keys, text }, i) => ({ id: String(i), type: "system", text, metadata: { notice: "instructions", instructionSources: keys } }))
      ctx.session.context = () => Effect.succeed(notices)
      const input = {
        sessionID: "plan", model: { providerID: ACP_PROVIDER_ID }, agent: "plan", options: {},
        system: [{ text: plan.text, metadata: { experimental: { instructions: [plan] } } }],
        messages: notices.map(n => ({ id: n.id, role: "system", content: [{ type: "text", text: n.text }] })),
        tools: { execute: { description: "execute", input: { type: "object" } } },
      }
      await Effect.runPromise(unscoped(regs, "context")[0].fn(input))
      const options = { providerOptions: { [ACP_PROVIDER_ID]: input.options }, prompt: [] }
      const workspace = JSON.stringify(readCatalogUpdates(options, false))
      expect(JSON.stringify(input.options)).toContain(plan.text)
      for (const rule of ["RULE_A", "RULE_B", "no longer the Plan"]) expect(workspace).toContain(rule)
      expect(workspace).not.toMatch(/SKILL_C|session_move|catalog updated/)
      expect(JSON.stringify(readCatalogUpdates(options, true))).toContain("SKILL_C")
      expect(JSON.stringify(input.options)).not.toContain("session_move")
    })
  })

  test.each([true, false])("generate forwards visible workspace instructions without tool guidance (append: %s)", async append => {
    await withPluginHooks(async (regs, ctx) => {
      const instructions = [
        { key: "core/instructions", text: "PROJECT_RULE" },
        { key: "core/agent", text: "PLAN_RULE" },
        { key: "core/skill-guidance", text: "SKILLS" },
        { key: "core/codemode", text: "tools.opencode.session_move()" },
      ]
      const input = {
        sessionID: "side", model: { providerID: ACP_PROVIDER_ID }, options: {}, tools: {},
        system: [{ text: "PRIVATE" }, { text: instructions.map(i => i.text).join("\n\n"), metadata: { experimental: { instructions } } }],
        messages: [{ id: "n", role: "system", content: [{ type: "text", text: "UPDATED" }] }],
      }
      ctx.session.context = () => Effect.succeed([{ type: "system", id: "n", text: "UPDATED", metadata: {
        notice: "instructions", instructionSources: ["core/instructions"],
      } }])
      await Effect.runPromise(unscoped(regs, "generate")[0].fn(input))
      expect(input.system).toEqual([])
      expect(input.messages).toEqual([])
      const seen: unknown[] = []
      const bridge = new SessionBridgeManager(ctx, ".", undefined, {
        createProc: () => ({
          systemPromptAppendMode: append ? "standard" : undefined,
          initialize: async () => {}, authenticate: async () => {}, setModel: async () => {}, dispose: async () => {},
          newSession: async (setup: any) => { if (append) seen.push(setup.systemPromptAppend); return { sessionId: "side" } },
          prompt: async (_sid: string, blocks: unknown[]) => { seen.push(blocks); return { stopReason: "end_turn" } },
        } as any),
      })
      try {
        await bridge.createLanguageModel("gemini-helium").doGenerate({
          headers: { "x-opencode-session-id": "side", "x-opencode-request-kind": "generate" },
          providerOptions: { [ACP_PROVIDER_ID]: input.options },
          prompt: [{ role: "user", content: [{ type: "text", text: "TASK" }] }],
        })
        const text = JSON.stringify(seen)
        for (const rule of ["PROJECT_RULE", "PLAN_RULE", "UPDATED", "TASK"]) expect(text.split(rule)).toHaveLength(2)
        expect(text).not.toMatch(/PRIVATE|SKILLS|session_move/)
      } finally {
        await bridge.disposeAll()
      }
    })
  })

  test("sanitizes provider media references before auxiliary ACP lowering", async () => {
    await withPluginHooks(async regs => {
      for (const name of ["generate", "compaction"]) {
        const messages = [{ role: "user", content: [{ type: "media", media: { source: { type: "ref", provider: "openai", id: "opaque" } } }] }]
        await Effect.runPromise(unscoped(regs, name)[0].fn({ model: { providerID: ACP_PROVIDER_ID }, system: [], options: {}, messages }))
        expect(messages[0].content[0].type).toBe("text")
      }
    })
  })

  test("identifies mapped ACP hosted tools by message origin after a provider switch", async () => {
    await withPluginHooks(async (regs, ctx) => {
      ctx.session.context = () => Effect.succeed(["antigravity-acp", "other"].map(providerID => ({
        id: providerID, type: "assistant", model: { providerID },
      })))
      const messages = ["antigravity-acp", "other"].map(id => ({
        role: "assistant", id, content: [
          { type: "tool-call", name: "read", id: "r", input: {}, providerExecuted: true },
          { type: "tool-result", name: "read", id: "r", result: { type: "text", value: "file" }, providerExecuted: true },
        ],
      }))
      await Effect.runPromise(unscoped(regs, "context")[0].fn({ model: { providerID: "anthropic" }, sessionID: "cross", messages }))
      expect(messages[0].content.map(p => p.type)).toEqual(["text"])
      expect(messages[1].content.map(p => p.type)).toEqual(["tool-call", "tool-result"])
    })
  })

  test("preserves other providers' native checkpoints and effort through all shared hooks", async () => {
    await withPluginHooks(async regs => {
      for (const name of ["context", "compaction", "generate", "title"]) {
        const checkpoint = { role: "assistant", content: [{ type: "compaction", provider: "openai", encrypted: "opaque" }] }
        const effort = { role: "system", content: [{ type: "effort", effort: "high" }] }
        const messages = [checkpoint, effort]
        await Effect.runPromise(unscoped(regs, name)[0].fn({ model: { providerID: "openai" }, messages }))
        expect(messages[0]).toBe(checkpoint)
        expect(messages[1]).toBe(effort)
      }
    })
  })

  test("forwards visible global, project and cwd rules through the ACP context hook and filters updates", async () => {
    await withPluginHooks(async (regs, ctx) => {
      const instructions = [
        { key: "core/instructions", text: "Instructions from: /home/test/.config/opencode/AGENTS.md\nGLOBAL\ntools.opencode.session_move()\n\nInstructions from: /project/AGENTS.md\nPROJECT" },
        { key: "core/cwd-instructions", text: "Instructions from: /project/src/AGENTS.md\nNESTED" },
        { key: "core/environment", text: "Working directory: /project/src" },
        { key: "core/reference-guidance", text: "REFERENCE" },
        { key: "core/skill-guidance", text: "SKILLS" },
        { key: "core/mcp-guidance", text: "MCP" },
        { key: "core/codemode", text: "- opencode: Internal controls\n  tools.opencode.session_move()\n- external_ns: Safe workspace tool" },
        { key: "internal/opencode-system", text: "PRIVATE" },
        { key: "core/codemode-agents", text: "## llm() in Code Mode\nHIDDEN" },
      ]
      const notices = [
        { id: "u1", text: "UPDATED\nsession_move", keys: ["core/instructions"] },
        { id: "u2", text: "MIXED", keys: ["core/instructions", "unknown"] },
        { id: "u3", text: "REDACTED", keys: ["core/instructions"] },
      ]
      ctx.session.context = () => Effect.succeed(notices.map(({ keys, ...message }) => ({
        ...message, type: "system", metadata: { notice: "instructions", instructionSources: keys },
      })))
      const input = {
        sessionID: "example", model: { providerID: ACP_PROVIDER_ID }, agent: "build", options: {},
        system: [{ text: instructions.slice(0, -1).map(i => i.text).join("\n\n"), metadata: { experimental: { instructions } } }],
        messages: notices.slice(0, 2).map(n => ({ id: n.id, role: "system", content: [{ type: "text", text: n.text }] })),
        tools: { execute: { description: "execute", input: { type: "object" } } },
      }
      await Effect.runPromise(unscoped(regs, "context")[0].fn(input))
      expect(input.system).toEqual([])
      expect(input.messages).toEqual([])
      const options = {
        headers: { "x-opencode-request-kind": "primary" }, prompt: [],
        providerOptions: { [ACP_PROVIDER_ID]: input.options },
        tools: [{ type: "function" as const, name: "execute", inputSchema: { type: "object" as const } }],
      }
      const guidance = readCodeModeGuidance(options)!
      for (const expected of ["GLOBAL", "PROJECT", "NESTED", "/project/src", "REFERENCE"]) {
        expect(guidance.instructions).toContain(expected)
      }
      expect(guidance.tools).toContain("SKILLS")
      expect(guidance.tools).toContain("MCP")
      expect(guidance.catalog).toContain("external_ns")
      expect(JSON.stringify(input.options)).not.toMatch(/PRIVATE|HIDDEN|session_move|MIXED|REDACTED/)
      expect(readCatalogUpdates(options, true)).toEqual([{ id: "u1", text: "UPDATED", workspace: true }])
      expect(readCodeModeGuidance({ ...options, toolChoice: { type: "none" } })).toEqual({
        routing: "", instructions: guidance.instructions,
      })
    })
  })

  const acpTurn = () => ({
    role: "assistant",
    content: [
      { type: "text", text: "LEAD" },
      { type: "tool-call", id: "c1", name: "acp_run_command", input: { CommandLine: "echo CMD" }, providerExecuted: true },
      { type: "tool-result", id: "c1", name: "acp_run_command", result: { type: "text", value: "OUT" }, providerExecuted: true },
    ],
  })

  for (const hook of ["compaction", "generate", "title"] as const) {
    test(`${hook}: ACP-hosted tool calls are rewritten as text for a non-ACP model only`, async () => {
      await withPluginHooks(async (regs) => {
        expect(unscoped(regs, hook)).toHaveLength(1)
        const run = (input: any) => Effect.runPromise(unscoped(regs, hook)[0].fn(input))

        const other: any[] = [{ role: "user", content: [{ type: "text", text: "U" }] }, acpTurn()]
        await run({ model: { providerID: "anthropic" }, messages: other })
        expect(other[1].content).toHaveLength(1)
        expect(other[1].content[0].type).toBe("text")
        expect(other[1].content[0].text).toContain("[Antigravity tool call `acp_run_command`")
        expect(other[1].content[0].text).toContain("[Antigravity tool `acp_run_command` result: OUT]")

        const own: any[] = [acpTurn()]
        await run({ model: { providerID: ACP_PROVIDER_ID }, system: [], options: {}, messages: own })
        expect(own[0].content).toHaveLength(3)
        expect(own[0].content[1].type).toBe("tool-call")
      })
    })
  }

  const initialTitleRequest = "Here is the first message of the conversation:\n\n<message>\nFix chapter search\n</message>\n\nReply with only the title."
  const regenerateTitleRequest = "Here is the conversation so far:\n\n<conversation>\nOriginal request:\nFix chapter search\n</conversation>\n\nCurrent title: Search\nReply with only a different title."

  test.each(["other-provider", ACP_PROVIDER_ID])("leaves initial and regenerated titles to OpenCode (%s)", async providerID => {
    await withPluginHooks(async regs => {
      const hooks = regs.filter(r => r.name === "title" && (!r.opts?.providerID || r.opts.providerID === providerID))
      for (const text of [initialTitleRequest, regenerateTitleRequest]) {
        const input = {
          model: { providerID }, messages: [{ role: "user", content: [{ type: "text", text }] }],
          result: undefined,
        }
        for (const hook of hooks) await Effect.runPromise(hook.fn(input))
        expect(input.result).toBeUndefined()
        expect(input.messages[0].content[0].text).toBe(text)
      }
    })
  })

  test("an ACP title fallback uses a fresh tool-free worker and returns the generated text", async () => {
    const ctx = makeMockCtx()
    const agents: string[] = []
    const prompts: string[] = []
    const setups: unknown[] = []
    let disposed = 0
    const bridge = new SessionBridgeManager(ctx, ctx.location.directory, undefined, {
      createProc: ({ agent, onUpdate }) => {
        agents.push(agent ?? "")
        return {
          initialize: async () => {}, authenticate: async () => {}, setModel: async () => {},
          newSession: async (setup: unknown) => {
            setups.push(setup)
            return { sessionId: "title-only" }
          },
          prompt: async (sid: string, blocks: { text: string }[]) => {
            prompts.push(blocks.map(block => block.text).join("\n"))
            onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Chapter search fix" } })
            return { stopReason: "end_turn" }
          },
          dispose: async () => { disposed++ },
        } as any
      },
    })
    try {
      const result = await bridge.createLanguageModel("gemini-helium").doGenerate({
        headers: { "x-opencode-session-id": "source", "x-opencode-request-kind": "title" },
        prompt: [{ role: "user", content: [{ type: "text", text: initialTitleRequest }] }],
      })
      expect(result.content).toEqual([{ type: "text", text: "Chapter search fix" }])
      expect(agents).toEqual(["opencode-acp-side"])
      expect(setups).toEqual([{ cwd: ctx.location.directory, mcpServers: [] }])
      expect(prompts).toHaveLength(1)
      expect(prompts[0]).toContain("Fix chapter search")
      expect(prompts[0]).toContain("Reply with only the title.")
      expect(bridge.hasSession("source")).toBe(false)
      expect(disposed).toBe(1)
    } finally {
      await bridge.disposeAll()
    }
  })

  test("data: URIs with several parameters are decoded; non-base64 and remote data stay placeholders", () => {
    const prompt: any = [
      {
        role: "user",
        content: [
          { type: "file", mediaType: "image/png", filename: "param.png", data: "data:image/png;charset=utf-8;base64,QUFBQQ==" },
          { type: "file", mediaType: "image/png", filename: "plain.png", data: "data:image/png;base64,QUFBQQ==" },
          { type: "file", mediaType: "image/svg+xml", filename: "inline.svg", data: "data:image/svg+xml,<svg/>" },
          { type: "file", mediaType: "image/png", filename: "remote.png", data: "https://example.com/remote.png" },
        ],
      },
    ]
    expect(buildThinAcpPromptBlocks(prompt)).toEqual([
      { type: "image", data: "QUFBQQ==", mimeType: "image/png" },
      { type: "image", data: "QUFBQQ==", mimeType: "image/png" },
      { type: "text", text: "[Attached file: inline.svg (image/svg+xml)]" },
      { type: "text", text: "[Attached file: remote.png (image/png)]" },
    ])
  })

  test("native session_info_update never renames the OpenCode session", async () => {
    const ctx = makeMockCtx()
    let writes = 0
    ctx.session.update = () => Effect.sync(() => { writes++ })
    const bridge = new SessionBridgeManager(ctx, ctx.location.directory, undefined, {
      createProc: ({ onUpdate }) => ({
        initialize: async () => {}, authenticate: async () => {}, setModel: async () => {}, setMode: async () => {},
        newSession: async () => ({ sessionId: "primary" }),
        prompt: async (sid: string) => {
          onUpdate?.(sid, { sessionUpdate: "session_info_update", title: "Native suggestion" })
          onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } })
          return { stopReason: "end_turn" }
        },
        notifyCancel: () => {}, dispose: async () => {},
      } as any),
    })
    try {
      const answer = await bridge.createLanguageModel("gemini-helium").doGenerate({
        headers: { "x-opencode-session-id": "source", "x-opencode-request-kind": "primary" },
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      })
      expect(answer.content).toEqual([{ type: "text", text: "Done" }])
      expect(writes).toBe(0)
    } finally {
      await bridge.disposeAll()
    }
  })
})

describe("session/resume results and errors, cached catalog on empty discovery", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
  })

  const SID = "ses-resume"
  const KEY = `antigravity-acp:session:${SID}`
  const acpError = (code: number, data?: unknown) => Object.assign(new Error(`acp error ${code}`), { acpCode: code, acpData: data })

  function makeResumeBridge(resume: (params: any) => Promise<any>, extra?: { newSession?: () => Promise<any>; onCatalogChanged?: () => void; onSetModel?: (bridge: SessionBridgeManager) => Promise<void>; removeFails?: boolean }) {
    const holder: { bridge?: SessionBridgeManager } = {}
    const store = new Map<string, unknown>([[KEY, "acp-stored"]])
    const ctx: any = makeMockCtx()
    ctx.storage = {
      get: (k: string) => Effect.succeed(store.get(k)),
      set: (k: string, v: unknown) => Effect.sync(() => void store.set(k, v)),
      remove: (k: string) => (extra?.removeFails ? Effect.fail(new Error("remove failed")) : Effect.sync(() => void store.delete(k))),
    }
    const calls = { resume: 0, newSession: 0, prompts: [] as string[] }
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
      onCatalogChanged: extra?.onCatalogChanged,
      createProc: () =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => {
            calls.newSession++
            return extra?.newSession ? extra.newSession() : { sessionId: "acp-fresh" }
          },
          resumeSession: async (params: any) => {
            calls.resume++
            return resume(params)
          },
          setModel: async () => {
            await extra?.onSetModel?.(holder.bridge!)
          },
          setMode: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => {},
          prompt: async (sid: string) => {
            calls.prompts.push(sid)
            return { stopReason: "end_turn" }
          },
          dispose: async () => {},
        }) as any,
    })
    holder.bridge = bridge
    const turn = async () => {
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const res = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        headers: { "x-opencode-session-id": SID },
      } as any)
      return readAllParts(res.stream)
    }
    return { bridge, store, calls, turn }
  }

  test("an empty `{}` session/resume result keeps the stored session", async () => {
    for (const result of [{}, { sessionId: "" }, { sessionId: undefined }]) {
      const { bridge, store, calls, turn } = makeResumeBridge(async () => result)
      const parts = await turn()
      expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
      expect(calls.newSession).toBe(0)
      expect(calls.prompts).toEqual(["acp-stored"])
      expect(store.get(KEY)).toBe("acp-stored")
      await bridge.disposeAll()
    }
  })

  test("a resume result that names a session id uses that id", async () => {
    const { bridge, store, calls, turn } = makeResumeBridge(async () => ({ sessionId: "acp-renamed" }))
    await turn()
    expect(calls.newSession).toBe(0)
    expect(calls.prompts).toEqual(["acp-renamed"])
    expect(store.get(KEY)).toBe("acp-renamed")
    await bridge.disposeAll()
  })

  const UNREADABLE = "Failed to read session acp-stored; retry, or load it with session/load"
  for (const [code, message] of [
    [-32002, "Resource not found"],
    [-32601, "Method not found"],
    [-32603, UNREADABLE],
  ] as const) {
    test(`resume error ${code} (${message.slice(0, 22)}...) falls back to session/new`, async () => {
      const { bridge, store, calls, turn } = makeResumeBridge(async () => {
        throw Object.assign(new Error(`${message} (ACP code ${code})`), { acpCode: code })
      })
      const parts = await turn()
      expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
      expect(calls.newSession).toBe(1)
      expect(calls.prompts).toEqual(["acp-fresh"])
      expect(store.get(KEY)).toBe("acp-fresh")
      await bridge.disposeAll()
    })
  }

  const finalErrors: Array<[string, () => Error]> = [
    ...["Permission denied", "Login required", "Rate limited. Wait 15 minutes"].map((message): [string, () => Error] =>
      [`a read error caused by ${message}`, () => Object.assign(new Error(UNREADABLE), { acpCode: -32603, acpData: { message } })]),
    ["authentication required (-32000)", () => acpError(-32000)],
    ["an unrelated internal error (-32603)", () => Object.assign(new Error("Internal error (ACP code -32603)"), { acpCode: -32603 })],
    ["structured quota error", () => acpError(-32603, { status: "RESOURCE_EXHAUSTED" })],
    ["request timeout (no ACP code)", () => new Error("ACP request session/resume timed out")],
  ]
  for (const [label, makeErr] of finalErrors) {
    test(`resume failure with ${label} is not turned into a new conversation`, async () => {
      const { bridge, store, calls, turn } = makeResumeBridge(async () => {
        throw makeErr()
      })
      // A rejected stream would make OpenCode Core retry the model call (up to 10 times), so the failure is a local status message.
      const parts = await turn()
      const text = parts.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")
      expect(text).toContain("Could not resume the Antigravity session")
      expect(text).toContain("/agy-reset")
      expect(parts.find((p) => p.type === "finish")?.finishReason?.raw).toBe("resume_failed")
      expect(calls.resume).toBe(1)
      expect(calls.newSession).toBe(0)
      expect(calls.prompts).toEqual([])
      expect(store.get(KEY)).toBe("acp-stored") // the stored conversation is kept for the next attempt
      await bridge.disposeAll()
    })
  }

  test("a resume failure on the stale-install retry also ends the turn with a local status message", async () => {
    let reset = false
    const { bridge, store, calls, turn } = makeResumeBridge(
      async () => {
        if (calls.resume === 1) return {}
        throw acpError(-32000)
      },
      {
        // A reset that lands during setModel makes the first install stale; its storage removal fails, so the stored id stays.
        removeFails: true,
        onSetModel: async (b) => {
          if (reset) return
          reset = true
          await b.resetSession(SID)
        },
      },
    )
    const parts = await turn()
    expect(parts.find((p) => p.type === "finish")?.finishReason?.raw).toBe("resume_failed")
    expect(calls.resume).toBe(2)
    expect(calls.prompts).toEqual([])
    expect(store.get(KEY)).toBe("acp-stored")
    await bridge.disposeAll()
  })

  test("hasLiveModelCatalog is true only for an advertised model list", () => {
    expect(hasLiveModelCatalog(undefined)).toBe(false)
    expect(hasLiveModelCatalog({})).toBe(false)
    expect(hasLiveModelCatalog({ models: { availableModels: [] } })).toBe(false)
    expect(hasLiveModelCatalog({ configOptions: [{ id: "mode", options: [{ value: "x" }] }] })).toBe(false)
    expect(hasLiveModelCatalog({ configOptions: [{ id: "model", options: [] }] })).toBe(false)
    expect(hasLiveModelCatalog({ models: { availableModels: [{ modelId: "m1" }] } })).toBe(true)
    expect(hasLiveModelCatalog({ configOptions: [{ id: "model", options: [{ value: "m1" }] }] })).toBe(true)
  })

  test("a resume result without a model list does not replace the live catalog with the fallback list", async () => {
    let changed = 0
    const { bridge, turn } = makeResumeBridge(
      async () => ({ sessionId: "acp-stored", configOptions: [{ id: "mode", options: [{ value: "default" }] }] }),
      { onCatalogChanged: () => void changed++ },
    )
    const live: AcpDiscoveredModel[] = [
      { id: "gemini-4-neon", name: "Gemini 4 Neon", family: "gemini-4-neon", defaultAcpModelId: "gemini-4-neon", variants: [] },
    ]
    ;(bridge as any).catalog = live
    await turn()
    expect(changed).toBe(0)
    expect(bridge.getModels()).toBe(live)
    await bridge.disposeAll()
  })

  test("discoverAcpModels returns no models, not the fallback list, when the session result advertises none", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-discover-"))
    try {
      const bin = path.join(dir, "fake-agy.mjs")
      fs.writeFileSync(
        bin,
        `import readline from "node:readline"
const rl = readline.createInterface({ input: process.stdin })
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n")
rl.on("line", (line) => {
  const m = JSON.parse(line)
  if (m.method === "session/new") reply(m.id, { sessionId: "probe-1" })
  else reply(m.id, {})
})
`,
      )
      // The runtime that runs the tests runs the stub, so no `bun` or `node` on PATH is needed.
      const launcher = path.join(dir, "fake-agy")
      fs.writeFileSync(launcher, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(bin)}\n`, { mode: 0o755 })
      expect(await discoverAcpModels(dir, { binaryPath: launcher })).toEqual([])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
