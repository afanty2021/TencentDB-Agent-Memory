/**
 * L1 的 LLM 超时预算钉（2026-12-08 评审 D5——L1 继承 llm.timeoutMs）。
 *
 * 背景：L1 抽取与去重判定的 runner 调用把 timeoutMs 写死 180_000，配置的
 * llm.timeoutMs（live 600000，L2/L3 都在继承）管不到 L1——与 12-06 修掉的 L3
 * 180s 掐断同型（PersonaGenerator 曾在同一处被掐）。契约：
 *   - extractL1Memories / batchDedup 接受 options.llmTimeoutMs 并原样交给
 *     runner（抽取与去重判定两次调用都带）；
 *   - 未传时保持 180_000 缺省（直构方与 OpenClaw 路径行为不变）；
 *   - 装配点 createL1Runner 继承 cfg.llm.timeoutMs。
 *
 * 钉法与 persona-generator-timeout.test.ts 同款：只记参数后立刻失败的假
 * runner，不依赖任何模型行为。假 store 走 FTS 腿（vectorSearch=false）供给
 * 去重候选，让第二次调用（去重判定）真实发生。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { CleanContextRunner } from "../../../utils/clean-context-runner.js";
import { extractL1Memories } from "../l1-extractor.js";
import { batchDedup } from "../l1-dedup.js";
import type { LLMRunner } from "../../types.js";
import type { IMemoryStore, L1FtsResult } from "../../store/types.js";
import type { ExtractedMemory } from "../types.js";

type RunParams = Parameters<LLMRunner["run"]>[0];

const EXTRACT_JSON = JSON.stringify([
  {
    scene_name: "课堂",
    message_ids: ["msg-1"],
    memories: [{ content: "classroom management plan for grade three English", type: "episodic", priority: 50 }],
  },
]);

/** 记下 runner 收到的参数后按脚本应答；第二次调用（去重判定）先记参数再失败。 */
function scriptedRunner(seen: RunParams[], replies: string[]): LLMRunner {
  let i = 0;
  return {
    run: async (p) => {
      seen.push(p);
      const reply = replies[Math.min(i, replies.length - 1)];
      i += 1;
      if (reply === "THROW") throw new Error("stop-after-capture");
      return reply;
    },
  };
}

function ftsHit(): L1FtsResult {
  return {
    record_id: "old-1",
    content: "classroom management plan for grade three English",
    type: "episodic",
    priority: 50,
    scene_name: "课堂",
    score: 0.9,
    timestamp_str: "",
    timestamp_start: "",
    timestamp_end: "",
    version: 1,
    session_key: "sess-timeout",
    session_id: "sess-timeout",
    team_id: "t1",
    task_id: "",
    user_id: "u1",
    agent_id: "a1",
    metadata_json: "{}",
  };
}

/** 关键词-only 假 store：走 FTS 腿供给候选，绝不做向量化（无需 embedding service）。 */
function ftsOnlyStore(): IMemoryStore {
  return {
    countL1: async () => 3,
    isFtsAvailable: () => true,
    isDegraded: () => false,
    getCapabilities: () => ({ vectorSearch: false }),
    searchL1Fts: async () => [ftsHit()],
  } as unknown as IMemoryStore;
}

const GATE_PASSING_MESSAGE = {
  id: "msg-1",
  role: "user" as const,
  content: "hello, this is a plain teaching question long enough to pass the L1 quality gate",
  timestamp: Date.now(),
};

function makeBaseDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "tdai-l1-timeout-"));
}

function memoryWithId(): Array<ExtractedMemory & { record_id: string }> {
  return [{
    content: "classroom management plan for grade three English",
    type: "episodic",
    priority: 50,
    source_message_ids: [],
    metadata: {},
    record_id: "new-1",
  } as unknown as ExtractedMemory & { record_id: string }];
}

describe("extractL1Memories llmTimeoutMs（抽取调用）", () => {
  it("传了 llmTimeoutMs → 抽取 runner.run 收到同一个值", async () => {
    const baseDir = makeBaseDir();
    try {
      const seen: RunParams[] = [];
      await extractL1Memories({
        messages: [GATE_PASSING_MESSAGE],
        sessionKey: "sess-timeout-a",
        baseDir,
        config: {},
        options: { llmTimeoutMs: 600_000, llmRunner: scriptedRunner(seen, ["THROW"]) },
      });
      expect(seen).toHaveLength(1);
      expect(seen[0].taskId).toBe("l1-extraction");
      expect(seen[0].timeoutMs).toBe(600_000);
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it("未传 → 保持 180_000 缺省（直构方与 OpenClaw 路径行为不变）", async () => {
    const baseDir = makeBaseDir();
    try {
      const seen: RunParams[] = [];
      await extractL1Memories({
        messages: [GATE_PASSING_MESSAGE],
        sessionKey: "sess-timeout-b",
        baseDir,
        config: {},
        options: { llmRunner: scriptedRunner(seen, ["THROW"]) },
      });
      expect(seen[0].timeoutMs).toBe(180_000);
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });
});

describe("batchDedup llmTimeoutMs（去重判定调用）", () => {
  it("传了 llmTimeoutMs → 去重 runner.run 收到同一个值", async () => {
    const seen: RunParams[] = [];
    const decisions = await batchDedup({
      memories: memoryWithId(),
      config: {},
      vectorStore: ftsOnlyStore(),
      embeddingService: undefined,
      llmTimeoutMs: 600_000,
      llmRunner: scriptedRunner(seen, ["THROW"]),
    });
    expect(seen).toHaveLength(1);
    expect(seen[0].taskId).toBe("l1-conflict-detection");
    expect(seen[0].timeoutMs).toBe(600_000);
    // runner 失败按契约回落 store-all（去重失败不丢档）
    expect(decisions).toHaveLength(1);
    expect(decisions[0].action).toBe("store");
  });

  it("未传 → 保持 180_000 缺省", async () => {
    const seen: RunParams[] = [];
    await batchDedup({
      memories: memoryWithId(),
      config: {},
      vectorStore: ftsOnlyStore(),
      embeddingService: undefined,
      llmRunner: scriptedRunner(seen, ["THROW"]),
    });
    expect(seen[0].timeoutMs).toBe(180_000);
  });
});

describe("CleanContextRunner 路径（else 分支）llmTimeoutMs——12-08 复审 N-8", () => {
  // live 网关走 host-neutral 分支，else（CleanContextRunner / OpenClaw 路径）此前只有
  // 头注把它写进契约、没有验证——回退 else 的 timeoutMs 六例全绿（变异 V-C2/V-C3）。
  // 桩掉原型 run：构造函数只是模型解析，run 的真实 OpenClaw 工作不进测试。

  it("抽取：不传 llmRunner → CleanContextRunner.run 收到继承值", async () => {
    const baseDir = makeBaseDir();
    const seen: RunParams[] = [];
    const spy = vi.spyOn(CleanContextRunner.prototype, "run").mockImplementation(async (p) => {
      seen.push(p);
      throw new Error("stop-after-capture");
    });
    try {
      await extractL1Memories({
        messages: [GATE_PASSING_MESSAGE],
        sessionKey: "sess-timeout-ccr-a",
        baseDir,
        config: {},
        options: { llmTimeoutMs: 600_000 },   // 无 llmRunner → else 分支
      });
      expect(seen).toHaveLength(1);
      expect(seen[0].taskId).toBe("l1-extraction");
      expect(seen[0].timeoutMs).toBe(600_000);
    } finally {
      spy.mockRestore();
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it("去重：不传 llmRunner → CleanContextRunner.run 收到继承值", async () => {
    const seen: RunParams[] = [];
    const spy = vi.spyOn(CleanContextRunner.prototype, "run").mockImplementation(async (p) => {
      seen.push(p);
      throw new Error("stop-after-capture");
    });
    try {
      const decisions = await batchDedup({
        memories: memoryWithId(),
        config: {},
        vectorStore: ftsOnlyStore(),
        embeddingService: undefined,
        llmTimeoutMs: 600_000,                 // 无 llmRunner → else 分支
      });
      expect(seen).toHaveLength(1);
      expect(seen[0].taskId).toBe("l1-conflict-detection");
      expect(seen[0].timeoutMs).toBe(600_000);
      // runner 失败按契约回落 store-all（去重失败不丢档）
      expect(decisions).toHaveLength(1);
      expect(decisions[0].action).toBe("store");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("extractL1Memories → batchDedup 转发（两跳同值）", () => {
  it("抽取与去重判定两次调用都继承 options.llmTimeoutMs", async () => {
    const baseDir = makeBaseDir();
    try {
      const seen: RunParams[] = [];
      await extractL1Memories({
        messages: [GATE_PASSING_MESSAGE],
        sessionKey: "sess-timeout-c",
        baseDir,
        config: {},
        options: {
          enableDedup: true,
          llmTimeoutMs: 321_000,
          llmRunner: scriptedRunner(seen, [EXTRACT_JSON, "THROW"]),
          vectorStore: ftsOnlyStore(),
          embeddingService: undefined,
        },
      });
      expect(seen.length).toBeGreaterThanOrEqual(2);
      expect(seen[0].taskId).toBe("l1-extraction");
      expect(seen[0].timeoutMs).toBe(321_000);
      expect(seen[1].taskId).toBe("l1-conflict-detection");
      expect(seen[1].timeoutMs).toBe(321_000);
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });
});
