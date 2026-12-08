/**
 * createL1Runner 装配钉（2026-12-08 评审 D5）：cfg.llm.timeoutMs 必须传进
 * extractL1Memories 的 options.llmTimeoutMs——L1 抽取（含其去重判定）从此与
 * L2/L3 共用同一超时预算（live 600000；此前 L1 写死 180_000 与配置脱节——
 * 日志窗内未观测到掐断，按所有者 D5 裁定对齐）。mock 掉 extractL1Memories /
 * prompt resolver / checkpoint / reporter，
 * 真跑 runner 闭包的装配参数（pipeline-factory-l1-cursor.test.ts 同款）。
 */
import { describe, expect, it, vi } from "vitest";

const { extractStub } = vi.hoisted(() => ({ extractStub: vi.fn() }));

vi.mock("../../core/record/l1-extractor.js", () => ({
  extractL1Memories: extractStub,
}));

vi.mock("../../core/memory-prompt/resolver.js", () => ({
  resolveMemoryPrompts: async () => new Map(),
  memoryPromptResolveKey: () => "l1",
}));

vi.mock("../../core/report/reporter.js", () => ({
  report: () => {},
}));

vi.mock("../checkpoint.js", () => ({
  CheckpointManager: class {
    async read(): Promise<Record<string, unknown>> {
      return {};
    }
    getRunnerState(_cp: Record<string, unknown>, sessionKey: string) {
      return { last_l1_cursor: 0, last_scene_name: "", l1_hold_count: 0, sessionKey };
    }
    async markL1ExtractionComplete(): Promise<void> {}
    async recordL1Hold(): Promise<number> {
      return 1;
    }
  },
}));

import { createL1Runner } from "../pipeline-factory.js";
import { parseConfig } from "../../config.js";
import type { IMemoryStore } from "../../core/store/types.js";

function storeWithOneRow(): IMemoryStore {
  return {
    isDegraded: () => false,
    queryL0GroupedBySessionId: async () => [{
      sessionId: "s1",
      teamId: "t1",
      taskId: "tk1",
      userId: "u1",
      agentId: "a1",
      messages: [{
        id: "m1", role: "user", content: "hello world", timestamp: 1, recordedAtMs: 1,
      }],
    }],
  } as unknown as IMemoryStore;
}

const QUIET_LOGGER = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

describe("createL1Runner 装配：cfg.llm.timeoutMs → options.llmTimeoutMs", () => {
  it("继承 cfg.llm.timeoutMs=600_000（与 L2/L3 同一口径）", async () => {
    extractStub.mockResolvedValue({
      success: true, extractedCount: 0, storedCount: 0, records: [], sceneNames: [],
    });
    const runner = createL1Runner({
      pluginDataDir: "/tmp/tdai-l1-timeout-wiring",
      cfg: parseConfig({ llm: { timeoutMs: 600_000 } }),
      openclawConfig: undefined,
      vectorStore: storeWithOneRow(),
      embeddingService: undefined,
      logger: QUIET_LOGGER,
      llmRunner: { run: async () => "unused" },
    });

    await runner({ sessionKey: "sess-timeout-wiring" });

    expect(extractStub).toHaveBeenCalledTimes(1);
    const params = extractStub.mock.calls[0][0] as { options: Record<string, unknown> };
    expect(params.options.llmTimeoutMs).toBe(600_000);
  });
});
