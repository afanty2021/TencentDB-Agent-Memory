/**
 * StandaloneLLMRunner fallback 端点行为钉（2026-11-28 LKEAP 限速丢档战役）。
 *
 * 契约：
 *   - 主端点传输失败（限速/5xx/网络/超时）→ 用 llm.fallback 端点对同一请求重试一次；
 *   - caller abort 不是传输失败 → 永不回落；
 *   - 未配置或配置残缺（缺 model）→ 行为与旧版一致（主端点错误原样抛出）；
 *   - 双端点全挂 → 抛**主端点**的错误（调用方既有语义不变，fallback 失败只进日志）；
 *   - fallback 成功时 lastUsage side-channel 来自 fallback 调用（credit 上报不退化）。
 *
 * mock = 本进程 node:http 的 OpenAI 兼容 /chat/completions（真跑 AI SDK 的
 * 请求与重试路径，不 mock generateText —— 范式沿 e2e 的 mock LLM server）。
 */
import http from "node:http";
import { jsonSchema, tool } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StandaloneLLMRunner } from "../llm-runner.js";
import type { StandaloneLLMConfig } from "../llm-runner.js";
import { classifyLlmFailure } from "../../../core/llm-failure.js";

const { metricCalls } = vi.hoisted(() => ({ metricCalls: [] as Array<{ event: string; data: Record<string, unknown> }> }));
vi.mock("../../../core/report/reporter.js", () => ({
  report: (event: string, data: Record<string, unknown>) => {
    metricCalls.push({ event, data });
  },
}));

interface MockLlm {
  port: number;
  hits: () => number;
  close: () => Promise<void>;
}

const PRIMARY_ERROR_BODY = JSON.stringify({
  error: { message: "PRIMARY-RATE-LIMIT-MARKER", type: "rate_limit_error" },
});
const FALLBACK_ERROR_BODY = JSON.stringify({
  error: { message: "FALLBACK-BROKEN-MARKER", type: "server_error" },
});

function completionBody(content: string): string {
  return JSON.stringify({
    id: "chatcmpl-mock",
    object: "chat.completion",
    created: 1,
    model: "mock",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  });
}

function startLlmMock(opts: { status?: number; body?: string; sse?: boolean }): Promise<MockLlm> {
  return new Promise((resolve) => {
    let hits = 0;
    const server = http.createServer((_req, res) => {
      hits += 1;
      if (opts.sse) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const frames = [
          `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model: "mock-fb", choices: [{ index: 0, delta: { role: "assistant", content: "fallback-ok" }, finish_reason: null }] })}\n\n`,
          `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model: "mock-fb", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`,
          "data: [DONE]\n\n",
        ];
        for (const frame of frames) res.write(frame);
        res.end();
        return;
      }
      res.writeHead(opts.status ?? 200, { "Content-Type": "application/json" });
      res.end(opts.body ?? completionBody("primary-ok"));
    });
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolve({
        port,
        hits: () => hits,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

const CLIENT_ERROR_BODY = JSON.stringify({
  error: { message: "PRIMARY-AUTH-MARKER", type: "authentication_error" },
});
const FALLBACK_RATE_LIMIT_BODY = JSON.stringify({
  error: { message: "FALLBACK-RATE-MARKER", type: "rate_limit_error" },
});
const PRIMARY_POISON_BODY = JSON.stringify({
  error: { code: "1301", message: "PRIMARY-POISON-MARKER", type: "invalid_request_error" },
});

function toolCallBody(name = "read"): string {
  return JSON.stringify({
    id: "chatcmpl-mock",
    object: "chat.completion",
    created: 1,
    model: "mock",
    choices: [{
      index: 0,
      message: {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_1", type: "function", function: { name, arguments: JSON.stringify({ path: "a.md" }) } }],
      },
      finish_reason: "tool_calls",
    }],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  });
}

/** Scripted mock: hit n gets script[n-1]; the last entry repeats. */
function startScriptedMock(script: Array<{ status?: number; body: string }>): Promise<MockLlm> {
  return new Promise((resolve) => {
    let hits = 0;
    const server = http.createServer((_req, res) => {
      const step = script[Math.min(hits, script.length - 1)];
      hits += 1;
      res.writeHead(step.status ?? 200, { "Content-Type": "application/json" });
      res.end(step.body);
    });
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolve({ port, hits: () => hits, close: () => new Promise<void>((done) => server.close(() => done())) });
    });
  });
}

const callerTool = {
  read: tool({
    description: "read a file",
    inputSchema: jsonSchema<{ path: string }>({ type: "object", properties: { path: { type: "string" } }, required: ["path"] }),
    execute: (async () => "file-content") as any,
  }),
};

const openMocks: MockLlm[] = [];

async function start(opts: Parameters<typeof startLlmMock>[0]): Promise<MockLlm> {
  const mock = await startLlmMock(opts);
  openMocks.push(mock);
  return mock;
}

afterEach(async () => {
  for (const mock of openMocks.splice(0)) {
    await mock.close();
  }
  metricCalls.length = 0;
});

function makeRunner(opts: {
  primaryPort: number;
  fallback?: Record<string, unknown>;
  stream?: boolean;
}): StandaloneLLMRunner {
  const config = {
    baseUrl: `http://127.0.0.1:${opts.primaryPort}/v1`,
    apiKey: "primary-key",
    model: "primary-model",
    maxTokens: 256,
    timeoutMs: 20_000,
    stream: opts.stream,
    ...(opts.fallback ? { fallback: opts.fallback } : {}),
  } as unknown as StandaloneLLMConfig;
  return new StandaloneLLMRunner({ config });
}

describe("StandaloneLLMRunner fallback endpoint", () => {
  it("primary 429 → one retry on the fallback endpoint succeeds (usage comes from the fallback call)", async () => {
    const primary = await start({ status: 429, body: PRIMARY_ERROR_BODY });
    const fb = await start({ body: completionBody("fallback-ok") });
    const runner = makeRunner({
      primaryPort: primary.port,
      fallback: { baseUrl: `http://127.0.0.1:${fb.port}/v1`, apiKey: "fb-key", model: "fb-model" },
    });

    const text = await runner.run({ prompt: "ping", taskId: "t-fb-1" });

    expect(text).toBe("fallback-ok");
    expect(primary.hits()).toBe(3); // AI SDK 内部重试：首试 + 2 重试耗尽
    expect(fb.hits()).toBe(1); // fallback 恰好一次
    expect(runner.lastUsage?.totalTokens).toBe(5); // side-channel 来自 fallback 调用
  }, 60_000);

  it("primary healthy → fallback is never contacted", async () => {
    const primary = await start({});
    const fb = await start({});
    const runner = makeRunner({
      primaryPort: primary.port,
      fallback: { baseUrl: `http://127.0.0.1:${fb.port}/v1`, apiKey: "fb-key", model: "fb-model" },
    });

    const text = await runner.run({ prompt: "ping", taskId: "t-fb-2" });

    expect(text).toBe("primary-ok");
    expect(primary.hits()).toBe(1);
    expect(fb.hits()).toBe(0);
  });

  it("caller abort → no fallback attempt (cancellation is not a transport failure)", async () => {
    const primary = await start({ status: 429, body: PRIMARY_ERROR_BODY });
    const fb = await start({});
    const runner = makeRunner({
      primaryPort: primary.port,
      fallback: { baseUrl: `http://127.0.0.1:${fb.port}/v1`, apiKey: "fb-key", model: "fb-model" },
    });
    const abort = new AbortController();
    abort.abort();

    await expect(
      runner.run({ prompt: "ping", taskId: "t-fb-3", abortSignal: abort.signal }),
    ).rejects.toThrow();
    expect(fb.hits()).toBe(0);
  }, 60_000);

  it("no fallback configured → primary error thrown as before (legacy behavior pinned)", async () => {
    const primary = await start({ status: 429, body: PRIMARY_ERROR_BODY });
    const runner = makeRunner({ primaryPort: primary.port });

    await expect(runner.run({ prompt: "ping", taskId: "t-fb-4" })).rejects.toThrow(
      /PRIMARY-RATE-LIMIT-MARKER/,
    );
  }, 60_000);

  it("incomplete fallback (missing model) → treated as not configured", async () => {
    const primary = await start({ status: 429, body: PRIMARY_ERROR_BODY });
    const fb = await start({});
    const runner = makeRunner({
      primaryPort: primary.port,
      fallback: { baseUrl: `http://127.0.0.1:${fb.port}/v1` }, // model 缺失
    });

    await expect(runner.run({ prompt: "ping", taskId: "t-fb-5" })).rejects.toThrow(
      /PRIMARY-RATE-LIMIT-MARKER/,
    );
    expect(fb.hits()).toBe(0);
  }, 60_000);

  it("both endpoints fail → the PRIMARY error is rethrown (fallback failure only logged)", async () => {
    const primary = await start({ status: 429, body: PRIMARY_ERROR_BODY });
    const fb = await start({ status: 500, body: FALLBACK_ERROR_BODY });
    const runner = makeRunner({
      primaryPort: primary.port,
      fallback: { baseUrl: `http://127.0.0.1:${fb.port}/v1`, apiKey: "fb-key", model: "fb-model" },
    });

    const err: unknown = await runner.run({ prompt: "ping", taskId: "t-fb-6" }).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(Error);
    const message = String((err as Error).message);
    expect(message).toContain("PRIMARY-RATE-LIMIT-MARKER");
    expect(message).not.toContain("FALLBACK-BROKEN-MARKER");
  }, 60_000);

  it("stream mode → fallback covers streamText too", async () => {
    const primary = await start({ status: 429, body: PRIMARY_ERROR_BODY });
    const fb = await start({ sse: true });
    const runner = makeRunner({
      primaryPort: primary.port,
      fallback: { baseUrl: `http://127.0.0.1:${fb.port}/v1`, apiKey: "fb-key", model: "fb-model" },
      stream: true,
    });

    const text = await runner.run({ prompt: "ping", taskId: "t-fb-7" });

    expect(text).toBe("fallback-ok");
    expect(fb.hits()).toBe(1);
  }, 60_000);
});

/**
 * K1 (2026-11-29 review): live, every L2/L3 run that fell back came back as
 * plain text with zero tool calls while the caller booked it as success.
 * Tool-calling runs therefore stay on the primary unless the fallback opts in.
 */
describe("StandaloneLLMRunner fallback × tool calls", () => {
  it("caller tools + primary failure → fallback NOT contacted, primary error propagates", async () => {
    const primary = await start({ status: 401, body: CLIENT_ERROR_BODY });
    const fb = await start({});
    const runner = makeRunner({
      primaryPort: primary.port,
      fallback: { baseUrl: `http://127.0.0.1:${fb.port}/v1`, apiKey: "fb-key", model: "fb-model" },
    });

    await expect(
      runner.run({ prompt: "ping", taskId: "scene-extract-1", tools: callerTool, enableTools: true }),
    ).rejects.toThrow(/PRIMARY-AUTH-MARKER/);
    expect(fb.hits()).toBe(0);
  });

  it("storage-backed tools (service mode) + primary failure → fallback NOT contacted", async () => {
    const primary = await start({ status: 401, body: CLIENT_ERROR_BODY });
    const fb = await start({});
    const runner = new StandaloneLLMRunner({
      config: {
        baseUrl: `http://127.0.0.1:${primary.port}/v1`,
        apiKey: "primary-key",
        model: "primary-model",
        maxTokens: 256,
        timeoutMs: 20_000,
        fallback: { baseUrl: `http://127.0.0.1:${fb.port}/v1`, apiKey: "fb-key", model: "fb-model" },
      } as unknown as StandaloneLLMConfig,
      enableTools: true,
    });

    await expect(
      runner.run({ prompt: "ping", taskId: "scene-extract-2", storage: {} as never }),
    ).rejects.toThrow(/PRIMARY-AUTH-MARKER/);
    expect(fb.hits()).toBe(0);
  });

  it("fallback.tools: true → the tool run IS replayed on the fallback (explicit opt-in)", async () => {
    const primary = await start({ status: 401, body: CLIENT_ERROR_BODY });
    const fb = await startScriptedMock([{ body: toolCallBody() }, { body: completionBody("fb-done") }]);
    openMocks.push(fb);
    const runner = makeRunner({
      primaryPort: primary.port,
      fallback: { baseUrl: `http://127.0.0.1:${fb.port}/v1`, apiKey: "fb-key", model: "fb-model", tools: true },
    });

    const text = await runner.run({ prompt: "ping", taskId: "scene-extract-3", tools: callerTool, enableTools: true });

    expect(text).toBe("fb-done");
    expect(fb.hits()).toBe(2); // tool-call step + the step after the tool result
  }, 30_000);

  it("tool run + primary failure + fallback.tools unset → a WARN explains why the fallback was skipped", async () => {
    const primary = await start({ status: 401, body: CLIENT_ERROR_BODY });
    const fb = await start({});
    const warnings: string[] = [];
    const runner = new StandaloneLLMRunner({
      config: {
        baseUrl: `http://127.0.0.1:${primary.port}/v1`,
        apiKey: "primary-key",
        model: "primary-model",
        maxTokens: 256,
        timeoutMs: 20_000,
        fallback: { baseUrl: `http://127.0.0.1:${fb.port}/v1`, apiKey: "fb-key", model: "fb-model" },
      } as unknown as StandaloneLLMConfig,
      logger: { info: () => {}, warn: (m: string) => warnings.push(m), error: () => {} },
    });

    await expect(
      runner.run({ prompt: "ping", taskId: "scene-extract-4", tools: callerTool, enableTools: true }),
    ).rejects.toThrow();
    expect(warnings.some((w) => w.includes("not used for a tool-calling run"))).toBe(true);
  });
});

/**
 * S3/S4/S5 (2026-11-29 review): what used to be invisible — request count and
 * per-request timing, why the fallback fired, which endpoint failed how, and
 * which endpoint's usage is being charged.
 */
describe("StandaloneLLMRunner fallback observability and failure classification", () => {
  it("both endpoints fail → the thrown (primary) error carries the fallback failure; retryable = OR", async () => {
    const primary = await start({ status: 400, body: PRIMARY_POISON_BODY });
    const fb = await start({ status: 429, body: FALLBACK_RATE_LIMIT_BODY });
    const runner = makeRunner({
      primaryPort: primary.port,
      fallback: { baseUrl: `http://127.0.0.1:${fb.port}/v1`, apiKey: "fb-key", model: "fb-model" },
    });

    const err: unknown = await runner.run({ prompt: "ping", taskId: "l1-extraction" }).then(
      () => null,
      (e: unknown) => e,
    );

    expect(String((err as Error).message)).toContain("PRIMARY-POISON-MARKER");
    const info = classifyLlmFailure(err);
    expect(info.kind).toBe("content_filter");
    expect(info.retryable).toBe(true); // the fallback was only rate-limited: the next round may pass there
    expect(info.fallback?.kind).toBe("rate_limit");
  }, 60_000);

  it("fallback use is reported as a metric with the primary failure's kind", async () => {
    const primary = await start({ status: 429, body: PRIMARY_ERROR_BODY });
    const fb = await start({});
    const runner = makeRunner({
      primaryPort: primary.port,
      fallback: { baseUrl: `http://127.0.0.1:${fb.port}/v1`, apiKey: "fb-key", model: "fb-model" },
    });

    await runner.run({ prompt: "ping", taskId: "l1-extraction", instanceId: "inst-1" });

    expect(metricCalls.map((m) => m.event)).toContain("llm_fallback");
    expect(metricCalls.find((m) => m.event === "llm_fallback")?.data).toMatchObject({
      taskId: "l1-extraction",
      primaryModel: "primary-model",
      fallbackModel: "fb-model",
      reason: "rate_limit",
      httpStatus: 429,
    });
  }, 60_000);

  it("each upstream request leaves one structural log line (no prompt / output content)", async () => {
    const primary = await start({ status: 429, body: PRIMARY_ERROR_BODY });
    const fb = await start({});
    const debug: string[] = [];
    const runner = new StandaloneLLMRunner({
      config: {
        baseUrl: `http://127.0.0.1:${primary.port}/v1`,
        apiKey: "primary-key",
        model: "primary-model",
        maxTokens: 256,
        timeoutMs: 20_000,
        fallback: { baseUrl: `http://127.0.0.1:${fb.port}/v1`, apiKey: "fb-key", model: "fb-model" },
      } as unknown as StandaloneLLMConfig,
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: (m: string) => debug.push(m) },
    });

    await runner.run({ prompt: "SECRET-PROMPT-MARKER", taskId: "l1-extraction" });

    const requestLines = debug.filter((l) => l.includes("] request {"));
    expect(requestLines.length).toBeGreaterThanOrEqual(4); // 3 primary attempts + 1 fallback
    const parsed = requestLines.map((l) => JSON.parse(l.slice(l.indexOf("{"))) as Record<string, unknown>);
    expect(parsed.filter((r) => r.endpoint === "primary").every((r) => r.status === 429)).toBe(true);
    expect(parsed.filter((r) => r.endpoint === "primary").map((r) => r.seq)).toEqual([1, 2, 3]);
    const fallbackLine = parsed.find((r) => r.endpoint === "fallback");
    expect(fallbackLine).toMatchObject({ seq: 1, status: 200, finish: "stop", toolCalls: 0 });
    expect(typeof fallbackLine?.ms).toBe("number");
    expect(debug.join("\n")).not.toContain("SECRET-PROMPT-MARKER");
    expect(debug.join("\n")).not.toContain("fallback-ok");
    // Summary line on the run: request count + per-request records.
    expect(debug.some((l) => l.includes("run() requests=4 (incl. fallback)"))).toBe(true);
  }, 60_000);

  it("freeCredit → fallback usage is not charged (lastUsageMultiplier 0); primary usage keeps the default", async () => {
    const primaryFail = await start({ status: 429, body: PRIMARY_ERROR_BODY });
    const fb = await start({});
    const freeRunner = makeRunner({
      primaryPort: primaryFail.port,
      fallback: { baseUrl: `http://127.0.0.1:${fb.port}/v1`, apiKey: "fb-key", model: "fb-model", freeCredit: true },
    });
    await freeRunner.run({ prompt: "ping", taskId: "l1-extraction" });
    expect(freeRunner.lastUsageMultiplier).toBe(0);

    const primaryOk = await start({});
    const paidRunner = makeRunner({
      primaryPort: primaryOk.port,
      fallback: { baseUrl: `http://127.0.0.1:${fb.port}/v1`, apiKey: "fb-key", model: "fb-model", freeCredit: true },
    });
    await paidRunner.run({ prompt: "ping", taskId: "l1-extraction" });
    expect(paidRunner.lastUsageMultiplier).toBeUndefined();
  }, 60_000);
});
