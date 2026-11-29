/**
 * Service 模式 L2 分块排空钉（2026-11-29 L2 chunking，live 同款 harness）。
 *
 * 链路取 live 同款：StatefulPipelineManager + LocalStateBackend + PipelineWorker
 * （hooks 用生产同款 buildPipelineWorkerHooks）+ 真 TdaiGateway.buildTaskExecutor()
 * .executeL2 + 真 core.runL2WithStore + 真 createL2Runner 块循环 + 真 SceneExtractor
 * + 真 StandaloneLLMRunner（主 + 回落）。唯一替身是 LLM 端点：本机 node:http mock
 * （127.0.0.1），按 OpenAI tool_calls 协议脚本化作答——每个 L2 对话的首个请求回一个
 * `write` 工具调用（写一个合法场景文件），带工具结果的后续请求回纯文本。
 *
 * mock 记下每个 L2 对话 prompt 里出现的记录编号，直接度量「零重复、零丢失」。
 *
 * 钉五件事：
 *   ① 一个任务跑满 3 块（45 条 → 20/20/5），游标落在末条，L3 只执行一次，收尾是
 *      maxInterval 兜底 timer；
 *   ② 块预算用尽（65 条）→ 排的是 drain timer（60s，不是 1h maxInterval），到点
 *      下一任务接着把余下的消费完；
 *   ③ state backend 清空（模拟重启）后下一任务从 checkpoint 播种游标，只处理余下的；
 *   ④ LLM 失败 → held：排的是 L2_retry 退避 timer（不是 drain）、不入队 L3、游标不动、
 *      退避期间 L1 完成不提前 L2；端点恢复后重试真的消费掉这一块；
 *   ⑤ L2 运行期间 L1 新写的记录，下一轮被捞到（记录时间戳游标，不是墙上时钟）。
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { TdaiGateway, buildPipelineWorkerHooks } from "../server.js";
import type { TdaiCore } from "../../core/tdai-core.js";
import { VectorStore } from "../../core/store/sqlite/memory-store.js";
import { createStateBackend } from "../../core/state/index.js";
import { parsePipelineTimerMember } from "../../core/state/timer-member.js";
import type { TimerEntry } from "../../core/state/types.js";
import { createStatefulPipelineManager } from "../../utils/pipeline-factory.js";
import { PipelineWorker } from "../../services/pipeline-worker.js";
import { TracedTaskExecutor } from "../../core/report/traced-task-executor.js";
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

const SID = "20261025_172801_094d1579";
const L2KEY = `profile:team:default|agent:default|session:${SID}`;
const MARKER = "L2HARNESS-REC";
const BASE_MS = Date.parse("2026-11-20T07:00:00.000Z");
const at = (i: number) => new Date(BASE_MS + i * 60_000).toISOString();
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, k) => from + k);

const openMocks: http.Server[] = [];
const openGws: TdaiGateway[] = [];

type MockMode = "ok" | number;

function sceneFile(n: number): string {
  return [
    "-----META-START-----",
    "created: 2026-11-29T00:00:00.000Z",
    "updated: 2026-11-29T00:00:00.000Z",
    `summary: chunk ${n} scene`,
    "heat: 1",
    "-----META-END-----",
    "",
    `# Chunk ${n}`,
    "",
    "Synthetic scene distilled by the mock model.",
  ].join("\n");
}

interface MockState {
  mode: MockMode;
  /** Called at the start of every L2 conversation (1-based number). */
  onL2Conversation?: (n: number) => void;
}

/** Local stand-in for both the primary and the fallback endpoint. */
function startMock(initial: MockMode) {
  const state: MockState = { mode: initial };
  const hits: Array<{ t: number; model: string; ok: boolean; l2: boolean }> = [];
  /** Record numbers present in each L2 conversation's prompt, in conversation order. */
  const seen: number[][] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => {
      body += c.toString("utf-8");
      if (body.length > 2_000_000) body = "";
    });
    req.on("end", () => {
      let parsed: { model?: unknown; messages?: Array<{ role: string; content: unknown }> } = {};
      try {
        parsed = JSON.parse(body);
      } catch {
        /* ignore */
      }
      const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
      const userText = messages
        .filter((m) => m.role === "user" && typeof m.content === "string")
        .map((m) => m.content as string)
        .join("\n");
      const isL2 = userText.includes(MARKER);
      const isContinuation = messages.some((m) => m.role === "tool");
      const ok = state.mode === "ok";
      const model = String(parsed.model ?? "?");
      hits.push({ t: Date.now(), model, ok, l2: isL2 });

      if (!ok) {
        res.writeHead(state.mode as number, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "MOCK-FAIL-MARKER", type: "invalid_request_error" } }));
        return;
      }

      let toolCall: { id: string; type: "function"; function: { name: string; arguments: string } } | null = null;
      if (isL2 && !isContinuation) {
        const ids = Array.from(userText.matchAll(new RegExp(`${MARKER} r(\\d+)`, "g")), (m) => Number(m[1]));
        seen.push(ids);
        state.onL2Conversation?.(seen.length);
        toolCall = {
          id: `call-${seen.length}`,
          type: "function",
          function: {
            name: "write",
            arguments: JSON.stringify({ path: `chunk-scene-${seen.length}.md`, content: sceneFile(seen.length) }),
          },
        };
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-mock",
          object: "chat.completion",
          created: 1,
          model,
          choices: [{
            index: 0,
            finish_reason: toolCall ? "tool_calls" : "stop",
            message: toolCall
              ? { role: "assistant", content: null, tool_calls: [toolCall] }
              : { role: "assistant", content: "done" },
          }],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
        }),
      );
    });
  });
  openMocks.push(server);
  return new Promise<{ port: number; state: typeof state; hits: typeof hits; seen: typeof seen }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ port: (server.address() as { port: number }).port, state, hits, seen });
    });
  });
}

function l1Record(i: number) {
  const ts = at(i);
  return {
    id: `l1-${i}`,
    content: `${MARKER} r${i}: synthetic memory about fractions and equations`,
    type: "episodic" as const,
    priority: 50,
    scene_name: "chunk",
    source_message_ids: [`l0-${i}`],
    metadata: {} as Record<string, never>,
    timestamps: [ts],
    createdAt: ts,
    updatedAt: ts,
    sessionKey: SID,
    sessionId: SID,
    teamId: "default",
    userId: "u1",
    agentId: "default",
  };
}

function seedL1(store: VectorStore, count: number, from = 0): void {
  for (let i = from; i < from + count; i++) store.upsertL1(l1Record(i), undefined);
}

/** Every checkpoint file under the data root (fs mode: recall_checkpoint.json; storage mode: checkpoint.json). */
function findCheckpoints(baseDir: string): string[] {
  const names = ["recall_checkpoint.json", "checkpoint.json"];
  const found: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 5) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) found.push(candidate);
    }
    for (const entry of entries) {
      if (entry.isDirectory()) walk(path.join(dir, entry.name), depth + 1);
    }
  };
  walk(baseDir, 0);
  return found;
}

interface Harness {
  baseDir: string;
  store: VectorStore;
  backend: Awaited<ReturnType<typeof createStateBackend>>;
  worker: PipelineWorker;
  enqueueL2: () => Promise<void>;
  logs: Record<string, string[]>;
  timerFired: string[];
  l3Runs: () => number;
  cursor: () => { cursor: string; hold: number } | undefined;
  timerKeys: () => string[];
  timerFireAt: (suffix: string) => number | undefined;
  fireTimer: (suffix: string) => boolean;
  advanceL2AfterL1: () => Promise<void>;
  sceneFiles: () => string[];
}

async function makeHarness(mockPort: number): Promise<Harness> {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "tdai-l2-drain-"));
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

  const memoryCfg = parseConfig({ embedding: { provider: "none" }, bm25: { enabled: true } });
  const gw = new TdaiGateway({
    data: { baseDir },
    memory: memoryCfg,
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
  let backendRef: Awaited<ReturnType<typeof createStateBackend>> | undefined;
  // Same shape server.ts gives a fired pipeline timer (triggeredBy=timer_scanner + timerMember).
  const onTimerExpired = (entry: TimerEntry) => {
    timerFired.push(entry.member);
    const parsed = parsePipelineTimerMember(entry.member);
    const now = Date.now();
    void backendRef
      ?.enqueueTask({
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
  backendRef = backend;

  const inner = gw as unknown as { core: TdaiCore; storePool: unknown; statefulPipelineManager: unknown; stateBackend: unknown };
  await inner.core.initialize();

  const store = new VectorStore(path.join(baseDir, "probe-vectors.db"), 0);
  await store.init();
  inner.storePool = { getStore: async () => ({ store, embedding: undefined }), setGraceCloseDelay: () => {}, closeAll: async () => {} };
  inner.stateBackend = backend;
  const quiet = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
  const stateful = createStatefulPipelineManager(memoryCfg, backend, "default", quiet);
  inner.statefulPipelineManager = stateful;

  // Same executor the live gateway hands to the worker (private method, real
  // code); only L3 is wrapped to count its executions.
  let l3Runs = 0;
  const raw = (gw as unknown as { buildTaskExecutor: () => ConstructorParameters<typeof TracedTaskExecutor>[0] }).buildTaskExecutor();
  const executor = { ...raw, executeL3: async (task: never, signal?: AbortSignal) => { l3Runs += 1; await raw.executeL3(task, signal); } };
  const worker = new PipelineWorker(
    backend,
    new TracedTaskExecutor(executor),
    {
      pollIntervalMs: 20,
      concurrency: 4,
      lockTtlMs: 600_000,
      pendingStaleMs: 300_000,
      // Production bindings, verbatim.
      ...buildPipelineWorkerHooks(stateful, memoryCfg),
    },
    quiet,
  );

  const enqueueL2 = () =>
    backend.enqueueTask({
      id: `L2-${Date.now()}`,
      type: "L2",
      instanceId: "default",
      sessionId: L2KEY,
      teamId: "default",
      agentId: "default",
      priority: 1,
      createdAt: Date.now(),
      data: { instanceId: "default", teamId: "default", agentId: "default" },
    });

  // The L2 cursor + hold streak of this session key, from whichever checkpoint
  // file carries it. Undefined until the first write.
  const cursor = () => {
    let result: { cursor: string; hold: number } | undefined;
    for (const file of findCheckpoints(baseDir)) {
      let cp: {
        pipeline_states?: Record<string, { last_extraction_updated_time?: string; l2_last_extraction_time?: string }>;
        runner_states?: Record<string, { l2_hold_count?: number }>;
      };
      try {
        cp = JSON.parse(fs.readFileSync(file, "utf-8"));
      } catch {
        continue; // mid-write
      }
      const ps = cp.pipeline_states?.[L2KEY];
      const rs = cp.runner_states?.[L2KEY];
      if (ps?.last_extraction_updated_time) return { cursor: ps.last_extraction_updated_time, hold: rs?.l2_hold_count ?? 0 };
      if (!result && rs) result = { cursor: ps?.last_extraction_updated_time || "", hold: rs.l2_hold_count ?? 0 };
    }
    return result;
  };

  const timers = (backend as unknown as { timers: Map<string, { member: string; fireAtMs: number }> }).timers;
  const timerKeys = () => Array.from(timers.keys());
  const timerFireAt = (suffix: string) => {
    const key = timerKeys().find((k) => k.endsWith(suffix));
    return key ? timers.get(key)!.fireAtMs : undefined;
  };
  const fireTimer = (suffix: string) => {
    const key = timerKeys().find((k) => k.endsWith(suffix));
    if (!key) return false;
    const entry = timers.get(key)!;
    timers.delete(key);
    onTimerExpired({ instanceId: key.slice(0, key.indexOf(":")), member: entry.member, fireAtMs: Date.now() });
    return true;
  };
  const sceneFiles = () => {
    const out: string[] = [];
    const walk = (dir: string, depth: number) => {
      if (depth > 6) return;
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      if (path.basename(dir) === "scene_blocks") {
        out.push(...entries.filter((e) => e.name.endsWith(".md")).map((e) => e.name));
        return;
      }
      for (const entry of entries) if (entry.isDirectory()) walk(path.join(dir, entry.name), depth + 1);
    };
    // The core's data dir is the gateway base dir; scoped scenes live under
    // profiles/<scope>/scene_blocks (the unscoped scene_blocks/ belongs to L3's default scope).
    walk(baseDir, 0);
    return out.sort();
  };

  return {
    baseDir, store, backend, worker, enqueueL2, logs, timerFired,
    l3Runs: () => l3Runs, cursor, timerKeys, timerFireAt, fireTimer, sceneFiles,
    advanceL2AfterL1: () => stateful.advanceL2TimerAfterL1(L2KEY, "default", "default", "default"),
  };
}

async function stopHarness(h: Harness): Promise<void> {
  await h.worker.stop();
  h.store.close();
}

afterEach(() => {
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

describe("service mode: chunked L2 drain (live gateway path, mock LLM)", () => {
  it("one task drains three chunks (45 → 20/20/5): cursor on the last record, L3 once, maxInterval timer afterwards", async () => {
    const mock = await startMock("ok");
    const h = await makeHarness(mock.port);
    seedL1(h.store, 45);
    await h.worker.start();
    await h.enqueueL2();
    try {
      await waitFor(() => h.cursor()?.cursor === at(44), 30_000, "cursor on r44");
      await waitFor(() => h.l3Runs() === 1, 10_000, "L3 executed once");
      await waitFor(async () => (await h.backend.getQueueDepth()).high === 0, 5_000, "queue drained");
      await sleep(300);

      expect(mock.seen).toEqual([range(0, 19), range(20, 39), range(40, 44)]);
      expect(h.l3Runs()).toBe(1);
      expect(h.sceneFiles()).toEqual(["chunk-scene-1.md", "chunk-scene-2.md", "chunk-scene-3.md"]);
      // Everything consumed: the periodic fallback, no drain and no retry pending.
      expect(h.timerKeys().filter((k) => k.endsWith(":L2_retry"))).toEqual([]);
      const fireAt = h.timerFireAt(":L2_schedule");
      expect(fireAt).toBeDefined();
      expect(fireAt!).toBeGreaterThan(Date.now() + 3_500_000);
      expect(h.logs.warn.filter((l) => l.includes("L2 held"))).toEqual([]);
      expect(h.logs.error.filter((l) => l.includes("ABANDONED"))).toEqual([]);
    } finally {
      await stopHarness(h);
    }
  }, 90_000);

  it("chunk budget spent (65 records) → a 60 s drain timer, not maxInterval; it fires and the next task finishes the backlog", async () => {
    const mock = await startMock("ok");
    const h = await makeHarness(mock.port);
    seedL1(h.store, 65);
    await h.worker.start();
    await h.enqueueL2();
    try {
      await waitFor(() => h.cursor()?.cursor === at(59), 30_000, "first task consumed 60");
      await waitFor(() => h.l3Runs() === 1, 10_000, "L3 after the first task");

      const fireAt = h.timerFireAt(":L2_schedule");
      expect(fireAt).toBeDefined();
      expect(Math.abs(fireAt! - (Date.now() + 60_000))).toBeLessThan(10_000);
      expect(h.logs.info.some((l) => l.includes("L2 chunk budget spent") && l.includes("consumed 60 record(s)"))).toBe(true);

      expect(h.fireTimer(":L2_schedule")).toBe(true);
      await waitFor(() => h.cursor()?.cursor === at(64), 30_000, "second task consumed the remaining 5");
      await waitFor(() => h.l3Runs() === 2, 10_000, "L3 after the second task");
      await waitFor(async () => (await h.backend.getQueueDepth()).high === 0, 5_000, "queue drained");
      await sleep(300);

      // 3 chunks + 1; every record exactly once.
      expect(mock.seen).toEqual([range(0, 19), range(20, 39), range(40, 59), range(60, 64)]);
      const all = mock.seen.flat();
      expect(new Set(all).size).toBe(65);
      // Backlog gone → back to the periodic fallback.
      expect(h.timerFireAt(":L2_schedule")!).toBeGreaterThan(Date.now() + 3_500_000);
      expect(h.timerKeys().filter((k) => k.endsWith(":L2_retry"))).toEqual([]);
    } finally {
      await stopHarness(h);
    }
  }, 120_000);

  it("state backend wiped after the first task → the next task seeds the cursor from the checkpoint and processes only the rest", async () => {
    const mock = await startMock("ok");
    const h = await makeHarness(mock.port);
    seedL1(h.store, 65);
    await h.worker.start();
    await h.enqueueL2();
    try {
      await waitFor(() => h.cursor()?.cursor === at(59), 30_000, "first task consumed 60");
      await waitFor(() => h.l3Runs() === 1, 10_000, "L3 after the first task");

      // The live gateway's state backend is in-memory: a restart loses it.
      await h.backend.deleteSessionState("default", L2KEY, "default", "default");
      expect((await h.backend.getSessionState("default", L2KEY, "default", "default"))?.last_extraction_updated_time).toBeFalsy();

      expect(h.fireTimer(":L2_schedule")).toBe(true);
      await waitFor(() => h.cursor()?.cursor === at(64), 30_000, "second task consumed the remaining 5");
      await waitFor(async () => (await h.backend.getQueueDepth()).high === 0, 5_000, "queue drained");
      await sleep(300);

      // Exactly one more conversation, holding only the 5 remaining records.
      expect(mock.seen.slice(3)).toEqual([range(60, 64)]);
      expect(h.logs.info.filter((l) => l.includes("L2 cursor seeded from checkpoint")).length).toBe(1);
      const all = mock.seen.flat();
      expect(new Set(all).size).toBe(65);
    } finally {
      await stopHarness(h);
    }
  }, 120_000);

  it("LLM failure → held: L2_retry backoff (no drain), no L3, cursor unchanged, L1 cannot pull it earlier; a recovered endpoint consumes the chunk", async () => {
    // 400 = not retried by the SDK, retryable for the hold policy → fast + held
    const mock = await startMock(400);
    const h = await makeHarness(mock.port);
    seedL1(h.store, 20);
    await h.worker.start();
    await h.enqueueL2();
    try {
      await waitFor(() => h.timerKeys().some((k) => k.endsWith(":L2_retry")), 30_000, "L2_retry timer armed");
      await sleep(500);

      // One request to the primary only: a tool-calling run is not sent to the
      // fallback endpoint unless fallback.tools is opted in (F1 gate).
      expect(mock.hits.length).toBe(1);
      expect(mock.hits[0]).toMatchObject({ model: "mock-model", l2: true, ok: false });
      expect(h.cursor()).toMatchObject({ cursor: "", hold: 1 });
      expect(h.timerKeys().some((k) => k.endsWith(":L2_schedule"))).toBe(false);
      expect(h.l3Runs()).toBe(0);
      expect(h.logs.warn.filter((l) => l.includes("L2 held: session")).length).toBe(1);
      expect(h.logs.error.filter((l) => l.includes("ABANDONED"))).toEqual([]);

      // An L1 completion during the backoff must not arm an earlier L2.
      await h.advanceL2AfterL1();
      expect(h.timerKeys().some((k) => k.endsWith(":L2_schedule"))).toBe(false);

      mock.state.mode = "ok";
      expect(h.fireTimer(":L2_retry")).toBe(true);
      const diag = async () =>
        `hits=${JSON.stringify(mock.hits)} seen=${JSON.stringify(mock.seen)} cursor=${JSON.stringify(h.cursor())} ` +
        `timers=${JSON.stringify(h.timerKeys())} fired=${JSON.stringify(h.timerFired)} depth=${JSON.stringify(await h.backend.getQueueDepth())} ` +
        `l3Runs=${h.l3Runs()}\n[error]\n${h.logs.error.slice(-8).join("\n")}\n[warn]\n${h.logs.warn.slice(-12).join("\n")}`;
      try {
        await waitFor(() => h.cursor()?.cursor === at(19), 30_000, "retry consumed the chunk");
      } catch (err) {
        (err as Error).message += `\n[diag] ${await diag()}`;
        throw err;
      }
      await waitFor(() => h.l3Runs() === 1, 10_000, "L3 after the recovered run");
      await waitFor(async () => (await h.backend.getQueueDepth()).high === 0, 5_000, "queue drained");
      await sleep(300);

      expect(mock.seen).toEqual([range(0, 19)]);
      expect(h.cursor()).toMatchObject({ cursor: at(19), hold: 0 });
      expect(h.timerKeys().filter((k) => k.endsWith(":L2_retry"))).toEqual([]);
      expect(h.timerFireAt(":L2_schedule")!).toBeGreaterThan(Date.now() + 3_500_000);
    } finally {
      await stopHarness(h);
    }
  }, 120_000);

  it("a record L1 writes while L2 is running is picked up by the next run (record-timestamp cursor)", async () => {
    const mock = await startMock("ok");
    const h = await makeHarness(mock.port);
    seedL1(h.store, 45);
    // L1 lands record 500 while chunk 2 of the first task is being extracted.
    mock.state.onL2Conversation = (n) => {
      if (n === 2) seedL1(h.store, 1, 500);
    };
    await h.worker.start();
    await h.enqueueL2();
    try {
      await waitFor(() => h.cursor()?.cursor === at(44), 30_000, "first task consumed its 45");
      await waitFor(() => h.l3Runs() === 1, 10_000, "L3 after the first task");
      // The run's snapshot predates the new record: no drain was armed for it.
      expect(h.timerFireAt(":L2_schedule")!).toBeGreaterThan(Date.now() + 3_500_000);

      // The next periodic run must see it — under the old wall-clock cursor it
      // was older than "now" and would have been skipped forever.
      expect(h.fireTimer(":L2_schedule")).toBe(true);
      await waitFor(() => h.cursor()?.cursor === at(500), 30_000, "new record consumed by the next run");
      await waitFor(async () => (await h.backend.getQueueDepth()).high === 0, 5_000, "queue drained");
      expect(mock.seen.slice(3)).toEqual([[500]]);
    } finally {
      await stopHarness(h);
    }
  }, 120_000);
});
