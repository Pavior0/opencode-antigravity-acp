import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { createHash } from "node:crypto"
import { resolveAcpAuthMethod } from "./acp-client.js"
import { ACP_PROVIDER_ID, isToolMedia } from "./history-sanitizer.js"

export function acpIdentity(env: NodeJS.ProcessEnv = process.env) {
  const method = resolveAcpAuthMethod(env)
  const account = method === "gemini-api-key" ? env.GEMINI_API_KEY
    : method === "agent-platform" ? [env.GOOGLE_CLOUD_PROJECT, env.GOOGLE_CLOUD_LOCATION, env.GOOGLE_APPLICATION_CREDENTIALS]
    : env.HOME ?? env.USERPROFILE
  return createHash("sha256").update(JSON.stringify([method, account, env.ANTIGRAVITY_ACP_PROFILE?.trim()])).digest("hex")
}

function sortedKeys(_key: string, value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
}

function hasAcpPartMarker(holder: any): boolean {
  return Boolean(holder?.providerMetadata?.[ACP_PROVIDER_ID] || holder?.providerOptions?.[ACP_PROVIDER_ID])
}

function hasAcpMessageMarker(message: LanguageModelV3Prompt[number]): boolean {
  if (hasAcpPartMarker(message)) return true
  return Array.isArray(message.content) && message.content.some(hasAcpPartMarker)
}

export function historyDigest(cwd: string, codeMode: boolean, prompt: LanguageModelV3Prompt, agent?: string, reply?: string) {
  const hash = createHash("sha256")
  hash.update(JSON.stringify([cwd, codeMode ? "opencode-acp:isolated" : "pure", agent, acpIdentity()]))
  const messages: LanguageModelV3Prompt = reply === undefined ? prompt :
    [...prompt, { role: "assistant", content: [{ type: "text", text: reply }] }]
  for (const [index, message] of messages.entries()) {
    if (message.role === "system") continue
    const acpMessage = message.role === "assistant" && hasAcpMessageMarker(message)
    const hostedCallIds = new Set<string>()
    const parts: unknown[] = []
    let text = ""
    function flush() {
      if (text) parts.push(["text", text])
      text = ""
    }
    for (const part of message.content) {
      if (part.type === "reasoning") continue
      if (part.type === "text") {
        text += part.text
        continue
      }
      if (message.role === "assistant" && part.type === "tool-call") {
        if (part.providerExecuted === true && (acpMessage || hasAcpPartMarker(part) || part.toolName.startsWith("acp_"))) {
          hostedCallIds.add(part.toolCallId)
          continue
        }
      }
      if (message.role === "assistant" && part.type === "tool-result") {
        // OpenCode omits providerExecuted on lowered tool-result parts (aisdk.ts:588-599).
        if (hostedCallIds.has(part.toolCallId) || hasAcpPartMarker(part) || (acpMessage && part.toolName.startsWith("acp_"))) {
          continue
        }
      }
      flush()
      if (part.type === "file") {
        const data = part.data instanceof Uint8Array ? Buffer.from(part.data).toString("base64") : part.data
        parts.push(["file", part.filename, part.mediaType, data])
      } else if (part.type === "tool-call") {
        parts.push([part.type, part.toolCallId, part.toolName, part.input])
      } else if (part.type === "tool-result") {
        parts.push([part.type, part.toolCallId, part.toolName, part.output])
      }
    }
    flush()
    if (parts.length) hash.update(JSON.stringify([isToolMedia(messages, index) ? "tool" : message.role, parts], sortedKeys))
  }
  return hash.digest("hex")
}
