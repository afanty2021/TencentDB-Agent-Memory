/**
 * LLM call failure classification (2026-11-29 review, F2④ / S4).
 *
 * `retryable: false` means POISON: this very request will be rejected again
 * even when the endpoint is healthy — a content-moderation block on this
 * batch, or a prompt that exceeds the context window. Callers that hold state
 * for a later retry (the L1 cursor guard) give up on a poison batch at once
 * instead of letting it block the session until the hold cap.
 *
 * Everything else is `retryable: true`, deliberately including failures that
 * are deterministic *today* but are the operator's to fix — bad credentials,
 * unknown model, a malformed request caused by a config/code bug. Those hit
 * every batch alike; abandoning on them would burn the L1 of every active
 * session within minutes of a key expiring. Holding costs a delayed retry;
 * abandoning costs data. The hold cap is the backstop for both.
 *
 * "unknown" is retryable for the same reason.
 */

export type LlmFailureKind =
  | "rate_limit"
  | "timeout"
  | "aborted"
  | "server_error"
  | "network"
  | "content_filter"
  | "context_length"
  | "invalid_request"
  | "auth"
  | "http_client_error"
  | "unknown";

export interface LlmFailureInfo {
  /** false only for a poison request (see module doc) — never for outages or misconfiguration. */
  retryable: boolean;
  kind: LlmFailureKind;
  httpStatus?: number;
  /** Provider error code when the response body carried one (e.g. zai "1301"). */
  providerCode?: string;
  /**
   * Set when the standalone runner already retried this call on the fallback
   * endpoint and that attempt failed too.
   */
  fallback?: LlmFailureInfo;
}

/** Property the standalone runner sets on the error it rethrows after a failed fallback. */
const FALLBACK_FIELD = "tdaiLlmFallbackFailure";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

/**
 * Unwrap the AI SDK RetryError (`.errors[]`, last entry = the final attempt)
 * down to the leaf error that carries status / body.
 */
function leafError(err: unknown): Record<string, unknown> | null {
  let cur: unknown = err;
  for (let guard = 0; guard < 5; guard++) {
    const inner = asRecord(cur)?.errors;
    if (!Array.isArray(inner) || inner.length === 0) break;
    cur = inner[inner.length - 1];
  }
  return asRecord(cur);
}

const SDK_REQUEST_BUG_NAMES = new Set([
  "AI_InvalidArgumentError",
  "AI_LoadAPIKeyError",
  "AI_NoSuchToolError",
  "AI_InvalidToolInputError",
  "AI_UnsupportedFunctionalityError",
  "AI_MessageConversionError",
  "AI_InvalidMessageRoleError",
  "AI_InvalidDataContentError",
  "AI_ToolCallRepairError",
]);

const NETWORK_CODES = new Set([
  "ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "EPIPE", "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
]);

const CONTENT_FILTER_RE =
  /content[_ ]?filter|content[_ ]?management|sensitive content|unsafe content|content_policy|safety system|不安全|敏感内容|安全审核|内容安全/i;
const CONTEXT_LENGTH_RE =
  /context[_ ]?(?:length|window)|maximum context|context_length_exceeded|too many tokens|prompt is too long|exceeds the (?:maximum )?(?:context|token)|上下文长度|max_tokens/i;

function extractProviderCode(leaf: Record<string, unknown> | null): string | undefined {
  for (const source of [leaf?.data, leaf?.responseBody]) {
    let candidate: unknown = source;
    if (typeof source === "string") {
      try { candidate = JSON.parse(source); } catch { continue; }
    }
    const code = asRecord(asRecord(candidate)?.error)?.code;
    if (typeof code === "string" || typeof code === "number") return String(code);
  }
  return undefined;
}

function classifySingle(err: unknown): LlmFailureInfo {
  const leaf = leafError(err);
  const name = typeof leaf?.name === "string" ? leaf.name : "";
  const message = typeof leaf?.message === "string" ? leaf.message : String(leaf ?? err ?? "");
  const status = typeof leaf?.statusCode === "number" ? leaf.statusCode : undefined;
  const providerCode = extractProviderCode(leaf);

  // Timeout / abort: AbortSignal.timeout → TimeoutError, caller cancel → AbortError.
  // Neither carries an HTTP status.
  if (
    name === "AbortError" || name === "TimeoutError" || name === "APIUserAbortError" ||
    (status === undefined && /aborted|timed out|timeout/i.test(message))
  ) {
    const callerAbort = name === "AbortError" || name === "APIUserAbortError";
    return { retryable: true, kind: callerAbort ? "aborted" : "timeout", providerCode };
  }

  if (status !== undefined) {
    if (status === 429) return { retryable: true, kind: "rate_limit", httpStatus: status, providerCode };
    if (status === 408) return { retryable: true, kind: "timeout", httpStatus: status, providerCode };
    if (status >= 500) return { retryable: true, kind: "server_error", httpStatus: status, providerCode };
    // Other 4xx: deterministic request-level rejection, with two named shapes.
    if (CONTENT_FILTER_RE.test(message) || providerCode === "1301") {
      return { retryable: false, kind: "content_filter", httpStatus: status, providerCode };
    }
    if (status === 413 || CONTEXT_LENGTH_RE.test(message)) {
      return { retryable: false, kind: "context_length", httpStatus: status, providerCode };
    }
    // Bad credentials / unknown model / malformed request: deterministic today,
    // but global and the operator's to fix — hold, do not abandon (module doc).
    if (status === 401 || status === 403) {
      return { retryable: true, kind: "auth", httpStatus: status, providerCode };
    }
    return { retryable: true, kind: "http_client_error", httpStatus: status, providerCode };
  }

  if (SDK_REQUEST_BUG_NAMES.has(name)) {
    // Code/config bug in how WE build the request — hits every batch alike.
    return { retryable: true, kind: "invalid_request", providerCode };
  }
  const causeCode = asRecord(leaf?.cause)?.code;
  if ((typeof causeCode === "string" && NETWORK_CODES.has(causeCode)) || /fetch failed|ECONNREFUSED|ENOTFOUND/i.test(message)) {
    return { retryable: true, kind: "network", providerCode };
  }
  if (CONTENT_FILTER_RE.test(message)) {
    return { retryable: false, kind: "content_filter", providerCode };
  }
  if (CONTEXT_LENGTH_RE.test(message)) {
    return { retryable: false, kind: "context_length", providerCode };
  }
  return { retryable: true, kind: "unknown", providerCode };
}

/**
 * Attach the fallback attempt's failure to the error that will be thrown, so
 * `classifyLlmFailure` on the caller side sees both endpoints. Best effort —
 * a frozen error object simply goes without the annotation.
 */
export function attachFallbackFailure(err: unknown, fallbackFailure: LlmFailureInfo): void {
  try {
    Object.defineProperty(err, FALLBACK_FIELD, { value: fallbackFailure, enumerable: false, configurable: true, writable: true });
  } catch { /* non-extensible error: classification falls back to the primary alone */ }
}

/**
 * Classify a thrown LLM error. The result is retryable if EITHER endpoint's
 * failure is retryable: when both failed, the next attempt may well succeed
 * on the endpoint that was only transiently down.
 */
export function classifyLlmFailure(err: unknown): LlmFailureInfo {
  const base = classifySingle(err);
  const fallback = asRecord(leafError(err) ?? err)?.[FALLBACK_FIELD] as LlmFailureInfo | undefined;
  if (!fallback) return base;
  return { ...base, retryable: base.retryable || fallback.retryable, fallback };
}
