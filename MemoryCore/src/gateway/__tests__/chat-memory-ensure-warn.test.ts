// ensureChatMemoryAsset 失败日志降噪（2026-12-06 日志巡检第 1 项）：
// conversation/add 每次都重试 ensureChatMemoryAsset（失败降级策略，见
// handleConversationAdd 内注释），对持续缺失的 (team, agent) 每笔写一行
// WARN 会刷屏（live：team=default agent=default 自 10-25 起每笔 L0 一行）。
// 期望语义：同 (team, agent) 首次失败 WARN，之后降 DEBUG；ensure 成功后
// 清除已告警标记，使「成功后再失败」的新一轮失败仍 WARN 一次。
import { describe, it, expect } from "vitest";
import { handleConversationAdd } from "../v2-router.js";
import type { V2RouterDeps } from "../v2-router.js";

const AUTH = { apiKey: "test-key", serviceId: "svc-test" };
const BODY = {
  session_id: "s-ensure-warn",
  messages: [{ role: "user", content: "hello" }],
};

interface Calls {
  warn: string[];
  debug: string[];
}

function makeDeps(ensureImpl: () => Promise<unknown>): { deps: V2RouterDeps; calls: Calls } {
  const calls: Calls = { warn: [], debug: [] };
  const deps = {
    getStore: () => ({ insertL0Batch: async () => {} }),
    getEmbedding: () => undefined,
    getStorage: () => undefined,
    logger: {
      info: () => {},
      error: () => {},
      warn: (m: string) => calls.warn.push(m),
      debug: (m: string) => calls.debug.push(m),
    },
    requestIsolation: { teamId: "t1", agentId: "a1", userId: "u1" },
    getMetadataService: () => Promise.resolve({ ensureChatMemoryAsset: ensureImpl }),
  } as unknown as V2RouterDeps;
  return { deps, calls };
}

const ensureFail = async () => {
  throw new Error("cannot ensure chat_memory asset: agent a1 not found");
};

function ensureCount(calls: Calls, level: "warn" | "debug"): number {
  return calls[level].filter((m) => m.includes("ensureChatMemoryAsset failed")).length;
}

describe("handleConversationAdd: ensureChatMemoryAsset 失败日志降噪", () => {
  it("同 (team, agent) 首败 WARN、再败降 DEBUG、成功后重新武装", async () => {
    let failing = true;
    const { deps, calls } = makeDeps(async () => {
      if (failing) throw new Error("cannot ensure chat_memory asset: agent a1 not found");
    });

    // 1) 首败：WARN 一次，无 DEBUG
    await handleConversationAdd(BODY, AUTH, "r1", deps);
    expect(ensureCount(calls, "warn")).toBe(1);
    expect(ensureCount(calls, "debug")).toBe(0);

    // 2) 同键再败（第 2、3 次重试）：不再 WARN，降 DEBUG
    await handleConversationAdd(BODY, AUTH, "r2", deps);
    await handleConversationAdd(BODY, AUTH, "r3", deps);
    expect(ensureCount(calls, "warn")).toBe(1);
    expect(ensureCount(calls, "debug")).toBe(2);

    // 3) ensure 成功 → 清除已告警标记
    failing = false;
    await handleConversationAdd(BODY, AUTH, "r4", deps);
    expect(ensureCount(calls, "warn")).toBe(1);
    expect(ensureCount(calls, "debug")).toBe(2);

    // 4) 成功后再失败 = 新一轮失败：重新 WARN 一次
    failing = true;
    await handleConversationAdd(BODY, AUTH, "r5", deps);
    expect(ensureCount(calls, "warn")).toBe(2);
    expect(ensureCount(calls, "debug")).toBe(2);
  });

  it("不同 (team, agent) 各自独立：新键首败仍 WARN", async () => {
    const { deps, calls } = makeDeps(ensureFail);
    // 本文件上一用例已把 (t1, a1) 标记为已告警（模块级状态跨用例延续），
    // 换一个此前未出现过的键，其首败必须独立 WARN。
    const deps2: V2RouterDeps = {
      ...deps,
      requestIsolation: { teamId: "t2", agentId: "a2", userId: "u2" },
    } as V2RouterDeps;
    await handleConversationAdd(BODY, AUTH, "r10", deps2);
    expect(ensureCount(calls, "warn")).toBe(1);
    expect(ensureCount(calls, "debug")).toBe(0);

    // 键组合钉：同 agent、不同 team = 新键 → 首败仍 WARN（键必须复合）
    const deps3: V2RouterDeps = {
      ...deps,
      requestIsolation: { teamId: "t3", agentId: "a2", userId: "u2" },
    } as V2RouterDeps;
    await handleConversationAdd(BODY, AUTH, "r11", deps3);
    expect(ensureCount(calls, "warn")).toBe(2);
    expect(ensureCount(calls, "debug")).toBe(0);
  });
});
