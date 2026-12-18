import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { createHash } from "node:crypto"
import { resolveAcpAuthMethod } from "./acp-client.js"

export function historyDigest(cwd: string, codeMode: boolean, prompt: LanguageModelV3Prompt, agent?: string, reply?: string) {
  const hash = createHash("sha256")
  const method = resolveAcpAuthMethod()
  const env = process.env
  const identity = method === "gemini-api-key" ? env.GEMINI_API_KEY
    : method === "agent-platform" ? [env.GOOGLE_CLOUD_PROJECT, env.GOOGLE_CLOUD_LOCATION, env.GOOGLE_APPLICATION_CREDENTIALS]
    : env.HOME ?? env.USERPROFILE
  hash.update(JSON.stringify([cwd, codeMode ? "opencode-acp:isolated" : "pure", agent, method, identity]))
  for (const message of prompt) {
    if (message.role === "system") continue
    for (const part of message.content) {
      if (part.type === "reasoning") continue
      if (part.type === "text") {
        if (part.text.trim()) hash.update(JSON.stringify([message.role, part.text.trim()]))
      } else if (part.type === "file") {
        hash.update(JSON.stringify([message.role, part.filename, part.mediaType, part.data]))
      } else if (part.type === "tool-call") {
        hash.update(JSON.stringify([part.type, part.toolCallId, part.toolName, part.input]))
      } else if (part.type === "tool-result") {
        hash.update(JSON.stringify([part.type, part.toolCallId, part.toolName, part.output]))
      }
    }
  }
  if (reply?.trim()) hash.update(JSON.stringify(["assistant", reply.trim()]))
  return hash.digest("hex")
}