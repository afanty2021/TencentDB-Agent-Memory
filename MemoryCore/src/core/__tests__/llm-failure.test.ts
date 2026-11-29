/**
 * LLM failure classification pin (2026-11-29 review F2④/S4).
 *
 * retryable:false is reserved for POISON — this very request will be rejected
 * again on a healthy endpoint. Outages and misconfiguration (bad key, unknown
 * model, request-shape bug) stay retryable: they hit every batch alike and
 * abandoning on them would burn the L1 of every active session.
 */
import { describe, expect, it } from "vitest";
import { attachFallbackFailure, classifyLlmFailure } from "../llm-failure.js";

class FakeApiError extends Error {
  statusCode?: number;
  data?: unknown;
  responseBody?: string;
  constructor(message: string, opts: { status?: number; data?: unknown; body?: string } = {}) {
    super(message);
    this.name = "AI_APICallError";
    this.statusCode = opts.status;
    this.data = opts.data;
    this.responseBody = opts.body;
  }
}

class FakeRetryError extends Error {
  errors: unknown[];
  constructor(errors: unknown[]) {
    super(`Failed after ${errors.length} attempts. Last error: ...`);
    this.name = "AI_RetryError";
    this.errors = errors;
  }
}

describe("classifyLlmFailure", () => {
  it.each([
    ["429", new FakeApiError("rate limited", { status: 429 }), "rate_limit", true],
    ["408", new FakeApiError("request timeout", { status: 408 }), "timeout", true],
    ["500", new FakeApiError("boom", { status: 500 }), "server_error", true],
    ["503", new FakeApiError("overloaded", { status: 503 }), "server_error", true],
    ["401 bad key", new FakeApiError("invalid api key", { status: 401 }), "auth", true],
    ["403", new FakeApiError("forbidden", { status: 403 }), "auth", true],
    ["404 model", new FakeApiError("model not found", { status: 404 }), "http_client_error", true],
    ["400 generic", new FakeApiError("invalid request", { status: 400 }), "http_client_error", true],
    ["413", new FakeApiError("payload too large", { status: 413 }), "context_length", false],
    ["400 content filter (zai 1301)", new FakeApiError("sensitive content", { status: 400, data: { error: { code: "1301" } } }), "content_filter", false],
    ["400 context length", new FakeApiError("This model's maximum context length is 128000 tokens", { status: 400 }), "context_length", false],
  ] as const)("%s → %s (retryable=%s)", (_label, err, kind, retryable) => {
    const info = classifyLlmFailure(err);
    expect(info.kind).toBe(kind);
    expect(info.retryable).toBe(retryable);
  });

  it("provider code is lifted from data.error.code or a JSON responseBody", () => {
    expect(classifyLlmFailure(new FakeApiError("x", { status: 429, data: { error: { code: 1305 } } })).providerCode).toBe("1305");
    expect(classifyLlmFailure(new FakeApiError("x", { status: 429, body: JSON.stringify({ error: { code: "1302" } }) })).providerCode).toBe("1302");
  });

  it("unwraps the AI SDK RetryError down to the final attempt", () => {
    const leaf = new FakeApiError("rate limited", { status: 429 });
    const info = classifyLlmFailure(new FakeRetryError([new Error("fetch failed"), leaf]));
    expect(info.kind).toBe("rate_limit");
    expect(info.httpStatus).toBe(429);
  });

  it("AbortSignal.timeout → retryable timeout; caller abort → retryable 'aborted'", () => {
    const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    expect(classifyLlmFailure(timeout)).toMatchObject({ kind: "timeout", retryable: true });
    const abort = new DOMException("aborted", "AbortError");
    expect(classifyLlmFailure(abort)).toMatchObject({ kind: "aborted", retryable: true });
  });

  it("network failures are retryable", () => {
    const err = new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8001"), { code: "ECONNREFUSED" }) });
    expect(classifyLlmFailure(err)).toMatchObject({ kind: "network", retryable: true });
    expect(classifyLlmFailure(new Error("connect ECONNREFUSED"))).toMatchObject({ kind: "network", retryable: true });
  });

  it("request-shape bugs in our own code hold (they hit every batch), unknown errors hold too", () => {
    const bug = new Error("tool read: no such tool");
    bug.name = "AI_NoSuchToolError";
    expect(classifyLlmFailure(bug)).toMatchObject({ kind: "invalid_request", retryable: true });
    expect(classifyLlmFailure(new Error("something odd"))).toMatchObject({ kind: "unknown", retryable: true });
    expect(classifyLlmFailure("not even an error")).toMatchObject({ kind: "unknown", retryable: true });
  });

  it("with a failed fallback attached, retryable is the OR of both endpoints and both kinds are kept", () => {
    const poison = new FakeApiError("sensitive content", { status: 400, data: { error: { code: "1301" } } });
    attachFallbackFailure(poison, { retryable: true, kind: "rate_limit" });
    expect(classifyLlmFailure(poison)).toEqual({
      kind: "content_filter",
      retryable: true,
      httpStatus: 400,
      providerCode: "1301",
      fallback: { retryable: true, kind: "rate_limit" },
    });

    const outage = new FakeApiError("boom", { status: 503 });
    attachFallbackFailure(outage, { retryable: false, kind: "context_length" });
    expect(classifyLlmFailure(outage).retryable).toBe(true);
  });

  it("attaching to a frozen error does not throw; classification then sees the primary alone", () => {
    const err = Object.freeze(new FakeApiError("sensitive content", { status: 400, data: { error: { code: "1301" } } }));
    expect(() => attachFallbackFailure(err, { retryable: true, kind: "rate_limit" })).not.toThrow();
    expect(classifyLlmFailure(err).retryable).toBe(false);
  });
});
