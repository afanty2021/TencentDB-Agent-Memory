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
import { afterEach, describe, expect, it } from "vitest";
import { StandaloneLLMRunner } from "../llm-runner.js";
import type { StandaloneLLMConfig } from "../llm-runner.js";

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
