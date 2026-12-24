import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { createHash } from "node:crypto"
import { resolveAcpAuthMethod } from "./acp-client.js"
import { isToolMedia } from "./history-sanitizer.js"

function sortedKeys(_key: string, value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
}

export function historyDigest(cwd: string, codeMode: boolean, prompt: LanguageModelV3Prompt, agent?: string, reply?: string) {
  const hash = createHash("sha256")
  const method = resolveAcpAuthMethod()
  const env = process.env
  const identity = method === "gemini-api-key" ? env.GEMINI_API_KEY
    : method === "agent-platform" ? [env.GOOGLE_CLOUD_PROJECT, env.GOOGLE_CLOUD_LOCATION, env.GOOGLE_APPLICATION_CREDENTIALS]
    : env.HOME ?? env.USERPROFILE
  hash.update(JSON.stringify([cwd, codeMode ? "opencode-acp:isolated" : "pure", agent, method, identity]))
  const messages: LanguageModelV3Prompt = reply === undefined ? prompt :
    [...prompt, { role: "assistant", content: [{ type: "text", text: reply }] }]
  for (const [index, message] of messages.entries()) {
    if (message.role === "system") continue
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
