import { APICallError } from "@ai-sdk/provider"

export const API_ERROR_ABORT_PATTERN =
  /^\s*(?:⚠️?\s*)?(?:API error \(attempt \d+\):|(?:RESOURCE_EXHAUSTED|PERMISSION_DENIED|UNAUTHENTICATED|NON_RETRYABLE_QUOTA_EXCEEDED)(?=\s*(?:$|:|\(code \d+\)))|\(code (?:401|403|429)\)|(?:5-hour )?(?:(?:individual|model|third-party) )?(?:quota (?:limit )?reached|usage limit reached)(?=\s*(?:$|[.:!]|until\b|resets?\b)))/i

export function warningChunk(previous: string, chunk: string) {
  // agy emits newline-delimited warnings in the same stream as model prose.
  const lines = (previous + chunk).split("\n")
  const tail = lines.pop() ?? ""
  for (const line of lines) {
    if (!/^\s*(?:⚠|API error \(attempt \d+\):)/i.test(line) || !API_ERROR_ABORT_PATTERN.test(line)) continue
    return { tail: "", failure: acpFailure(new Error(line)) }
  }
  return { tail: tail.length <= 4096 ? tail : "…", failure: undefined }
}

function retryHint(data: unknown) {
  if (!data || typeof data !== "object") return
  if ("retryAfterMs" in data && typeof data.retryAfterMs === "number") return Math.ceil(data.retryAfterMs / 1000)
  if ("retryAfter" in data && typeof data.retryAfter === "number") return Math.ceil(data.retryAfter)
  if ("retryDelay" in data && typeof data.retryDelay === "string" && /^\d+(?:\.\d+)?s$/.test(data.retryDelay)) {
    return Math.ceil(Number.parseFloat(data.retryDelay))
  }
}

function retrySeconds(message: string, data: unknown, now: number) {
  const details = data && typeof data === "object" && "details" in data && Array.isArray(data.details) ? data.details : []
  const delays = [retryHint(data), ...details.map(retryHint), textDelay(message, now)]
  let longest = 0
  for (const delay of delays) {
    if (delay && Number.isSafeInteger(delay) && delay > longest && now + delay * 1000 <= 8.64e15) longest = delay
  }
  return longest || undefined
}

function textDelay(message: string, now: number) {
  const reset = /\b(?:resets?(?: at)?|until|retry after)\s*:?\s*(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d\d:?\d\d))/i.exec(message)
  if (reset) {
    const seconds = Math.ceil((Date.parse(reset[1]) - now) / 1000)
    if (seconds > 0) return seconds
  }
  const delay = /\b(?:retry[- ]after|retry in|try again in|resets? in|available in)\s*[:=]?\s*(\d(?:[^\n.;]|\.(?=\d))*)/i.exec(message)?.[1]
  if (!delay) return
  let seconds = 0
  for (const item of delay.matchAll(/(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])/gi)) {
    const unit = item[2][0].toLowerCase()
    seconds += Number(item[1]) * (unit === "h" ? 3600 : unit === "m" ? 60 : 1)
  }
  if (!seconds && /^\d+(?:\.\d+)?(?:\s+\(ACP code -?\d+\))?$/.test(delay.trim())) seconds = Number.parseFloat(delay)
  return Math.ceil(seconds)
}

export function acpFailure(error: unknown, now = Date.now()) {
  if (!(error instanceof Error) || APICallError.isInstance(error)) return
  const rpc = "acpCode" in error || "acpData" in error
  const data = "acpData" in error ? error.acpData : undefined
  const status = data && typeof data === "object" && "status" in data ? data.status : undefined
  const message = error.message.trim()
  const warning = API_ERROR_ABORT_PATTERN.test(message)
  const context = /context(?: length| window)? (?:limit |length )?exceeded|context_length_exceeded|prompt (?:is )?too long|exceeds? (?:the )?(?:maximum )?token limit/i.test(message)
  let statusCode: number
  let code: string
  if (status === "UNAUTHENTICATED" || ("acpCode" in error && error.acpCode === -32000) ||
      /^(?:authentication required|not logged in)\b/i.test(message) || ((rpc || warning) && /UNAUTHENTICATED|code 401/i.test(message))) {
    statusCode = 401
    code = "authentication_error"
  } else if (status === "PERMISSION_DENIED" || ((rpc || warning) && /PERMISSION_DENIED|code 403/i.test(message))) {
    statusCode = 403
    code = "permission_denied"
  } else if (status === "RESOURCE_EXHAUSTED" || ((warning || rpc) &&
      /RESOURCE_EXHAUSTED|code 429|quota (?:limit )?reached|usage limit reached|quota[_ ]exceeded|rate limit exceeded/i.test(message))) {
    statusCode = 429
    code = /quota (?:limit )?reached|usage limit reached|quota[_ ]exceeded/i.test(message) ? "quota_exceeded" : "rate_limit_exceeded"
  } else if ((rpc || warning) && (context || /invalid prompt/i.test(message))) {
    statusCode = 400
    code = context ? "context_length_exceeded" : "invalid_request_error"
  } else if (warning) {
    statusCode = 503
    code = "upstream_error"
  } else return

  const retryAfter = statusCode === 429 || statusCode === 503 ? retrySeconds(message, data, now) : undefined
  const detail = retryAfter ? `${message} (retry after ${new Date(now + retryAfter * 1000).toLocaleString()})` : message
  const api = new APICallError({
    message: detail,
    statusCode,
    responseBody: JSON.stringify({ error: { code, message: detail } }),
    responseHeaders: retryAfter ? { "retry-after": String(retryAfter) } : undefined,
    url: "acp://agy",
    requestBodyValues: {},
    isRetryable: false,
    cause: error,
  })
  return { api, statusCode, code, retryAfter, rpc }
}

export type AcpFailure = NonNullable<ReturnType<typeof acpFailure>>
