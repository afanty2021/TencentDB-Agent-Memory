/**
 * Service 模式 held 轮回归钉（2026-11-29 评审 F6 / F2）。
 *
 * 链路取 live 同款：StatefulPipelineManager + LocalStateBackend + PipelineWorker
 * + 真 TdaiGateway.buildTaskExecutor().executeL1 + 真 core.runL1WithStore
 * + 真 createL1Runner + 真 StandaloneLLMRunner（主 + 回落）。唯一替身是 LLM 端点：
 * 本机 node:http mock（127.0.0.1），不碰任何真实端点。
 *
 * 钉三件事（评审探针 HL-A / HL-C 的反面）：
 *   ① 满积压 + 双端失败：一轮即止，3 秒内请求数有界，排的是 L1_retry 而非 drain；
 *   ② held 后的重试真的会跑（不被 count=0 去重丢掉），端点恢复后游标推进；
 *   ③ 连续失败超过上限后游标推进、有 ERROR，链条终结（无毒丸死循环）。
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TdaiGateway } from "../server.js";
import type { TdaiCore } from "../../core/tdai-core.js";
import { VectorStore } from "../../core/store/sqlite/memory-store.js";
import { createStateBackend } from "../../core/state/index.js";
import { parsePipelineTimerMember } from "../../core/state/timer-member.js";
import type { TimerEntry } from "../../core/state/types.js";
import { createStatefulPipelineManager } from "../../utils/pipeline-factory.js";
import { PipelineWorker } from "../../services/pipeline-worker.js";
import { TracedTaskExecutor } from "../../core/report/traced-task-executor.js";
import { L1_HOLD_POLICY } from "../../utils/l1-hold-policy.js";
import { parseConfig } from "../../config.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return;
    await sleep(25);
  }
  throw new Error(`waitFor timeout: ${label}`);
}

const BASE_MS = 1_700_000_000_000;
const DEFAULT_BACKOFF = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 30 * 60_000, 60 * 60_000];
const openMocks: http.Server[] = [];
const openGws: TdaiGateway[] = [];
let policyBackup = { backoffMs: [...DEFAULT_BACKOFF], maxHolds: 29 };

type MockMode = "ok" | number;

/** Local stand-in for both the primary and the fallback endpoint. */
function startMock(initial: MockMode) {
  const state: { mode: MockMode } = { mode: initial };
  const hits: Array<{ t: number; model: string; ok: boolean }> = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => {
      body += c.toString("utf-8");
      if (body.length > 1_000_000) body = "";
    });
    req.on("end", () => {
      let model = "?";
      try {
        model = String(JSON.parse(body).model ?? "?");
      } catch {
        /* ignore */
      }
      const ok = state.mode === "ok";
      hits.push({ t: Date.now(), model, ok });
      res.writeHead(ok ? 200 : (state.mode as number), { "Content-Type": "application/json" });
      res.end(
        ok
          ? JSON.stringify({
              id: "chatcmpl-mock",
              object: "chat.completion",
              created: 1,
              model,
              choices: [{
                index: 0,
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content: JSON.stringify([{
                    scene_name: "代数基础",
                    message_ids: ["l0-0"],
                    memories: [{ content: "学生在练习分数方程时需要更多示范", type: "episodic", priority: 50, source_message_ids: ["l0-0"] }],
                  }]),
                },
              }],
              usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
            })
          : JSON.stringify({ error: { message: "MOCK-FAIL-MARKER", type: "invalid_request_error" } }),
      );
    });
  });
  openMocks.push(server);
  return new Promise<{ port: number; state: typeof state; hits: typeof hits }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ port: (server.address() as { port: number }).port, state, hits });
    });
  });
}

async function seedL0(store: VectorStore, sessionKey: string, count: number) {
  for (let i = 0; i < count; i++) {
    const ts = BASE_MS + i * 1000;
    await store.upsertL0({
      id: `l0-${i}`,
      sessionKey,
      sessionId: sessionKey,
      teamId: "default",
      userId: "u1",
      agentId: "default",
      taskId: "k1",
      role: "user",
      messageText: `synthetic teaching question number ${i} about fractions and equations`,
      recordedAt: new Date(ts).toISOString(),
      timestamp: ts,
    }, undefined);
  }
}

interface Harness {
  baseDir: string;
  store: VectorStore;
  backend: Awaited<ReturnType<typeof createStateBackend>>;
  worker: PipelineWorker;
  enqueueL1: (sessionId: string) => Promise<void>;
  logs: Record<string, string[]>;
  timerFired: string[];
  cursor: (sessionKey: string) => Promise<{ cursor: number; hold: number } | undefined>;
  timerKeys: () => string[];
  /** Fire the pending timer with the given suffix right now (as its setTimeout would). */
  fireTimer: (suffix: string) => boolean;
}

async function makeHarness(mockPort: number): Promise<Harness> {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "tdai-l1-hold-"));
  fs.writeFileSync(path.join(baseDir, "gateway-config.json"), "{}");
  vi.stubEnv("TDAI_GATEWAY_CONFIG", path.join(baseDir, "gateway-config.json"));
  vi.stubEnv("TDAI_DATA_DIR", path.join(baseDir, "data-root"));
  // Pin every LLM env knob to the local mock so nothing can escape to a real endpoint.
  const mockUrl = `http://127.0.0.1:${mockPort}/v1`;
  vi.stubEnv("TDAI_LLM_PROVIDER", "openai");
  vi.stubEnv("TDAI_LLM_BASE_URL", mockUrl);
  vi.stubEnv("TDAI_LLM_API_KEY", "test-key");
  vi.stubEnv("TDAI_LLM_MODEL", "mock-model");
  vi.stubEnv("TDAI_LLM_FALLBACK_BASE_URL", mockUrl);
  vi.stubEnv("TDAI_LLM_FALLBACK_API_KEY", "test-key");
  vi.stubEnv("TDAI_LLM_FALLBACK_MODEL", "mock-fallback-model");
  vi.stubEnv("TDAI_LLM_FALLBACK_TIMEOUT_MS", "20000");

  const logs: Record<string, string[]> = { debug: [], info: [], warn: [], error: [] };
  for (const lvl of ["debug", "info", "warn", "error"] as const) {
    vi.spyOn(console, lvl).mockImplementation((...args: unknown[]) => {
      logs[lvl].push(args.map((a) => (typeof a === "string" ? a : String(a))).join(" "));
    });
  }

  const gw = new TdaiGateway({
    data: { baseDir },
    // dedup off → one LLM call per round keeps the mock script trivial
    memory: parseConfig({
      extraction: { enableDedup: false },
      embedding: { provider: "none" },
      bm25: { enabled: true },
    }),
    llm: {
      baseUrl: mockUrl,
      apiKey: "test-key",
      model: "mock-model",
      maxTokens: 256,
      timeoutMs: 20_000,
      fallback: { baseUrl: mockUrl, apiKey: "test-key", model: "mock-fallback-model", timeoutMs: 20_000 },
    },
  });
  openGws.push(gw);

  const effective = (gw as unknown as { config: { llm: { baseUrl: string; fallback?: { baseUrl: string } } } }).config.llm;
  if (!Number.isInteger(mockPort) || effective.baseUrl !== mockUrl || effective.fallback?.baseUrl !== mockUrl) {
    throw new Error(`refusing to run: effective LLM endpoints are not the mock (${effective.baseUrl} / ${effective.fallback?.baseUrl})`);
  }

  const timerFired: string[] = [];
  // Same shape server.ts gives a fired pipeline timer (triggeredBy=timer_scanner + timerMember).
  const onTimerExpired = (entry: TimerEntry) => {
        timerFired.push(entry.member);
        const parsed = parsePipelineTimerMember(entry.member);
        const now = Date.now();
        void backend
          .enqueueTask({
            id: `${parsed.taskType}-${parsed.sessionId}-${now}`,
            type: parsed.taskType,
            instanceId: entry.instanceId ?? "default",
            sessionId: parsed.sessionId,
            teamId: parsed.teamId,
            agentId: parsed.agentId,
            priority: 0,
            createdAt: now,
            data: { triggeredBy: "timer_scanner", timerMember: entry.member, instanceId: entry.instanceId, teamId: parsed.teamId, agentId: parsed.agentId },
          })
          .catch(() => {});
  };
  const backend = await createStateBackend({ type: "local", local: { onTimerExpired } });

  const inner = gw as unknown as { core: TdaiCore; storePool: unknown; statefulPipelineManager: unknown; stateBackend: unknown };
  await inner.core.initialize();

  const store = new VectorStore(path.join(baseDir, "probe-vectors.db"), 0);
  await store.init();
  inner.storePool = { getStore: async () => ({ store, embedding: undefined }), setGraceCloseDelay: () => {}, closeAll: async () => {} };
  inner.stateBackend = backend;
  const quiet = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
  const stateful = createStatefulPipelineManager(parseConfig({ pipeline: { l1IdleTimeoutSeconds: 600 } }), backend, "default", quiet);
  inner.statefulPipelineManager = stateful;

  // Same executor the live gateway hands to the worker (private method, real code).
  const executor = (gw as unknown as { buildTaskExecutor: () => ConstructorParameters<typeof TracedTaskExecutor>[0] }).buildTaskExecutor();
  const worker = new PipelineWorker(
    backend,
    new TracedTaskExecutor(executor),
    {
      pollIntervalMs: 20,
      concurrency: 4,
      lockTtlMs: 600_000,
      pendingStaleMs: 300_000,
      onL1Complete: stateful.advanceL2TimerAfterL1.bind(stateful),
      onL2Complete: stateful.armL2MaxInterval.bind(stateful),
    },
    quiet,
  );

  const enqueueL1 = (sessionId: string) =>
    backend.enqueueTask({
      id: `L1-${sessionId}-${Date.now()}`,
      type: "L1",
      instanceId: "default",
      sessionId,
      teamId: "default",
      agentId: "default",
      priority: 0,
      createdAt: Date.now(),
      data: { instanceId: "default", teamId: "default", agentId: "default" },
    });

  const cursor = async (sessionKey: string) => {
    for (const candidate of [path.join(baseDir, ".metadata", "checkpoint.json"), path.join(baseDir, "data-root", ".metadata", "checkpoint.json")]) {
      if (!fs.existsSync(candidate)) continue;
      const cp = JSON.parse(fs.readFileSync(candidate, "utf-8")) as { runner_states?: Record<string, { last_l1_cursor: number; l1_hold_count?: number }> };
      const st = cp.runner_states?.[sessionKey];
      if (st) return { cursor: st.last_l1_cursor, hold: st.l1_hold_count ?? 0 };
    }
    return undefined;
  };
  const timers = (backend as unknown as { timers: Map<string, { member: string }> }).timers;
  const timerKeys = () => Array.from(timers.keys());
  const fireTimer = (suffix: string) => {
    const key = timerKeys().find((k) => k.endsWith(suffix));
    if (!key) return false;
    const entry = timers.get(key)!;
    timers.delete(key);
    onTimerExpired({ instanceId: key.slice(0, key.indexOf(":")), member: entry.member, fireAtMs: Date.now() });
    return true;
  };

  return { baseDir, store, backend, worker, enqueueL1, logs, timerFired, cursor, timerKeys, fireTimer };
}

beforeEach(() => {
  policyBackup = { backoffMs: [...L1_HOLD_POLICY.backoffMs], maxHolds: L1_HOLD_POLICY.maxHolds };
  L1_HOLD_POLICY.backoffMs = [...DEFAULT_BACKOFF];
  L1_HOLD_POLICY.maxHolds = 29;
});

afterEach(() => {
  L1_HOLD_POLICY.backoffMs = policyBackup.backoffMs;
  L1_HOLD_POLICY.maxHolds = policyBackup.maxHolds;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

afterAll(async () => {
  for (const gw of openGws) {
    try {
      await gw.stop();
    } catch {
      /* ignore */
    }
  }
  for (const s of openMocks) await new Promise<void>((d) => s.close(() => d()));
});

describe("service mode: held L1 round (live gateway path, mock LLM)", () => {
  it("full backlog + both endpoints fail → ONE round in 3s, an L1_retry timer (not a drain), no L2 timer", async () => {
    const mock = await startMock(400); // 400 = not retried by the SDK, retryable for the hold policy → fast + held
    const h = await makeHarness(mock.port);
    await seedL0(h.store, "s1", 24);
    await h.worker.start();
    await h.enqueueL1("s1");
    await waitFor(() => h.timerKeys().some((k) => k.endsWith(":L1_retry")), 10_000, "L1_retry timer armed");
    await sleep(3000);

    // Review HL-A on the old code: 30 requests / 15 rounds in 3 s. Now: one round = primary + fallback.
    expect(mock.hits.length).toBe(2);
    expect(mock.hits.filter((x) => x.model === "mock-model").length).toBe(1);
    expect(mock.hits.filter((x) => x.model === "mock-fallback-model").length).toBe(1);
    expect(h.worker.getMetrics().tasksCompleted).toBe(1);
    expect(h.timerKeys().filter((k) => k.endsWith(":L1_retry")).length).toBe(1);
    expect(h.timerKeys().some((k) => k.endsWith(":L1_idle"))).toBe(false);
    // Stored nothing → cascade must not advance L2 for the held round.
    expect(h.timerKeys().some((k) => k.includes(":L2_schedule"))).toBe(false);
    expect(await h.backend.getQueueDepth()).toEqual({ high: 0, low: 0 });
    expect(h.logs.warn.filter((l) => l.includes("L1 incomplete for session s1")).length).toBe(1);
    expect(h.logs.error.filter((l) => l.includes("ABANDONED")).length).toBe(0);
    expect(await h.cursor("s1")).toMatchObject({ cursor: 0, hold: 1 });
    await h.worker.stop();
    h.store.close();
  }, 60_000);

  it("the retry really runs (not dropped by the count=0 dedup) and a recovered endpoint advances the cursor", async () => {
    L1_HOLD_POLICY.backoffMs = [300];
    const mock = await startMock(400);
    const h = await makeHarness(mock.port);
    await seedL0(h.store, "s1", 14); // N < rows < 2N — review HL-C's shape
    await h.worker.start();
    await h.enqueueL1("s1");
    await waitFor(() => h.timerKeys().some((k) => k.endsWith(":L1_retry")), 10_000, "L1_retry timer armed");
    const hitsAfterFirstRound = mock.hits.length;
    expect(hitsAfterFirstRound).toBe(2);
    expect(await h.cursor("s1")).toMatchObject({ cursor: 0, hold: 1 });
    // The session count was zeroed by the cascade of the held round…
    expect((await h.backend.getSessionState("default", "s1", "default", "default"))?.conversation_count).toBe(0);

    mock.state.mode = "ok"; // endpoint recovers before the retry fires
    // 14 rows, 10 processed in the retry round: the cursor lands on the 10th row.
    await waitFor(async () => (await h.cursor("s1"))?.cursor === BASE_MS + 9_000, 10_000, "cursor advanced by the retry");

    expect(h.timerFired.filter((m) => m.endsWith(":L1_retry")).length).toBe(1);
    expect(h.logs.debug.some((l) => l.includes("already processed (count=0)"))).toBe(false);
    expect(mock.hits.length).toBe(3); // 2 failed requests + 1 successful retry
    expect(await h.cursor("s1")).toMatchObject({ cursor: BASE_MS + 9_000, hold: 0 });
    // A completed round advances L2 as usual.
    expect(h.timerKeys().some((k) => k.includes(":L2_schedule"))).toBe(true);
    await h.worker.stop();
    h.store.close();
  }, 60_000);

  it("persistent failure past the hold cap → batches ABANDONED with ERROR, cursor advances, the chain terminates", async () => {
    L1_HOLD_POLICY.backoffMs = [100];
    L1_HOLD_POLICY.maxHolds = 2;
    const mock = await startMock(400);
    const h = await makeHarness(mock.port);
    await seedL0(h.store, "s1", 24); // three batches: 10 + 10 + 4
    await h.worker.start();
    await h.enqueueL1("s1");
    const diag = async () =>
      `hits=${mock.hits.length} cursor=${JSON.stringify(await h.cursor("s1"))} timers=${JSON.stringify(h.timerKeys())} fired=${JSON.stringify(h.timerFired)} metrics=${JSON.stringify(h.worker.getMetrics())}`;
    try {
      // Batches 1 and 2 drain back-to-back (full backlog → immediate next round);
      // each needs maxHolds held rounds + the abandoning one.
      await waitFor(async () => (await h.cursor("s1"))?.cursor === BASE_MS + 19_000, 20_000, "two batches abandoned");
    } catch (err) {
      (err as Error).message += `\n[diag] ${await diag()}`;
      throw err;
    }
    expect(h.logs.error.filter((l) => l.includes("L1 batch ABANDONED for session s1") && l.includes("hold_cap_exceeded")).length).toBe(2);
    expect(mock.hits.length).toBe(12); // 2 batches × 3 rounds × (primary + fallback)
    expect(await h.cursor("s1")).toMatchObject({ cursor: BASE_MS + 19_000, hold: 0 });

    // The remaining 4 rows are a small tail: no L1_retry pending (nothing is
    // being retried after an abandon) and no L2 armed. A timer-scanner L1 task
    // would be count=0-deduped by design (the cascade zeroed the count), so the
    // real-world re-trigger is the session's next conversation — simulated with
    // a direct enqueue (no triggeredBy=timer_scanner → no dedup).
    expect(h.timerKeys().filter((k) => k.endsWith(":L1_retry")).length).toBe(0);
    expect(h.timerFired.filter((m) => m.endsWith(":L2_schedule")).length).toBe(0);
    await h.enqueueL1("s1");
    await waitFor(async () => (await h.cursor("s1"))?.cursor === BASE_MS + 23_000, 20_000, "tail batch abandoned").catch(async (err) => {
      err.message += `\n[diag] ${await diag()}`;
      throw err;
    });

    // Let any stray timer/task fire; nothing may.
    await sleep(500);
    await waitFor(async () => {
      const depth = await h.backend.getQueueDepth();
      return depth.high === 0 && depth.low === 0 && h.timerKeys().filter((k) => k.endsWith(":L1_retry")).length === 0;
    }, 5_000, "chain terminated");

    expect(h.logs.error.filter((l) => l.includes("L1 batch ABANDONED for session s1") && l.includes("hold_cap_exceeded")).length).toBe(3);
    expect(mock.hits.length).toBe(18); // 3 batches × 3 rounds × (primary + fallback)
    expect(await h.cursor("s1")).toMatchObject({ cursor: BASE_MS + 23_000, hold: 0 });
    await h.worker.stop();
    h.store.close();
  }, 90_000);
});
