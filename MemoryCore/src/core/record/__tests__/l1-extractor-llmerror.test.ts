/**
 * L1 丢档修复钉（2026-11-28 LKEAP 限速战役）——契约层。
 *
 * 契约：LLM runner 抛错时 extractL1Memories **吞错返回 success:false**（不
 * throw）。游标守卫在调用方 pipeline-factory（见 pipeline-factory-l1-cursor
 * 测试）——这样 /seed 的 waitForL1Idle 不会因缓冲区滞留挂满 300s，service
 * 模式 worker 任务也不会进 DLQ，而丢档由「游标不前移」堵死。
 *
 * （曾实现为 rethrow 并实测否决：pipeline-manager 缓冲回填 + 5×30s 重试令
 * executeSeed 的 waitForL1Idle 等满上限，/seed 在 LLM 故障窗挂 5 分钟。）
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { extractL1Memories } from "../l1-extractor.js";

describe("extractL1Memories llm_error contract", () => {
  it("swallows LLM runner failures and returns success:false (caller owns retry/cursor policy)", async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "tdai-l1-throw-"));
    try {
      const result = await extractL1Memories({
        messages: [
          {
            id: "msg-1",
            role: "user",
            content:
              "hello, this is a plain teaching question long enough to pass the L1 quality gate",
            timestamp: Date.now(),
          },
        ],
        sessionKey: "sess-throw-test",
        baseDir,
        config: {},
        options: {
          llmRunner: {
            run: async () => {
              throw new Error("RATE-LIMIT-MARKER");
            },
          },
        },
      });
      expect(result.success).toBe(false);
      expect(result.extractedCount).toBe(0);
      expect(result.storedCount).toBe(0);
      // 2026-11-29 review F2④: the swallowed failure carries its classification
      // so the caller's retry policy can tell an outage from a poison request.
      expect(result.failure).toMatchObject({ kind: "unknown", retryable: true });
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it.each([
    ["outage (429)", Object.assign(new Error("rate limited"), { statusCode: 429 }), "rate_limit", true],
    ["poison (content filter)", Object.assign(new Error("sensitive content"), { statusCode: 400, data: { error: { code: "1301" } } }), "content_filter", false],
    ["misconfigured key (401) holds, not poison", Object.assign(new Error("invalid api key"), { statusCode: 401 }), "auth", true],
  ] as const)("classification of the swallowed failure: %s", async (_label, thrown, kind, retryable) => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "tdai-l1-class-"));
    try {
      const result = await extractL1Memories({
        messages: [
          {
            id: "msg-1",
            role: "user",
            content: "hello, this is a plain teaching question long enough to pass the L1 quality gate",
            timestamp: Date.now(),
          },
        ],
        sessionKey: "sess-class",
        baseDir,
        config: {},
        options: { llmRunner: { run: async () => { throw thrown; } } },
      });
      expect(result.success).toBe(false);
      expect(result.failure).toMatchObject({ kind, retryable });
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });
});
