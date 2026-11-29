/**
 * L2 分块策略（2026-11-29 L2 chunking，步骤 2）。
 *
 * 契约见 l2-chunk-policy.ts 头注。钉：
 *   ① sliceL2Chunk 取前 N 条 + 同 updatedAt 边界对齐（宁可不拆兄弟记录）、
 *      绝不重排（切片与 `updated_time > cursor` 过滤必须同一字典序）；
 *   ② held 退避表与 L1 同款；
 *   ③ 弃块判定：不可重试即弃、LLM 失败到 maxHolds 弃、「无可写」到更短的
 *      noChangeMaxHolds 弃。
 */
import { describe, expect, it } from "vitest";

import {
  L2_HOLD_POLICY,
  l2AbandonReason,
  l2HoldRetryDelayMs,
  sliceL2Chunk,
} from "../l2-chunk-policy.js";

const rec = (i: number, updatedAt: string) => ({ id: `r${i}`, content: `c${i}`, updatedAt });

describe("sliceL2Chunk", () => {
  it("takes at most maxRecords leading records", () => {
    const records = Array.from({ length: 45 }, (_, i) => rec(i, `2026-11-28T07:${String(i).padStart(2, "0")}:00.000Z`));
    const chunk = sliceL2Chunk(records, 20);
    expect(chunk).toHaveLength(20);
    expect(chunk[0]!.id).toBe("r0");
    expect(chunk[19]!.id).toBe("r19");
  });

  it("keeps same-timestamp siblings of the boundary record together, even past maxRecords", () => {
    // r19, r20, r21 share one updated_at: the next read is `> cursor`, so cutting
    // between them would skip r20/r21 forever.
    const records = [
      ...Array.from({ length: 19 }, (_, i) => rec(i, `2026-11-28T07:0${i % 10}:00.00${i}Z`)),
      rec(19, "2026-11-28T07:30:00.000Z"),
      rec(20, "2026-11-28T07:30:00.000Z"),
      rec(21, "2026-11-28T07:30:00.000Z"),
      rec(22, "2026-11-28T07:40:00.000Z"),
    ];
    const chunk = sliceL2Chunk(records, 20);
    expect(chunk.map((r) => r.id)).toEqual([
      ...Array.from({ length: 19 }, (_, i) => `r${i}`),
      "r19",
      "r20",
      "r21",
    ]);
  });

  it("never re-sorts: the store order is handed back even when it is not lexicographic", () => {
    const storeOrder = [rec(0, "2026-11-28T07:20:00.000Z"), rec(1, "2026-11-28T07:10:00.000Z"), rec(2, "2026-11-28T07:30:00.000Z")];
    expect(sliceL2Chunk(storeOrder, 2).map((r) => r.id)).toEqual(["r0", "r1"]);
  });

  it("returns the whole backlog when it fits, and disables chunking on a non-positive or invalid maxRecords", () => {
    const records = [rec(0, "a"), rec(1, "b"), rec(2, "c")];
    expect(sliceL2Chunk(records, 5)).toEqual(records);
    expect(sliceL2Chunk(records, 0)).toEqual(records);
    expect(sliceL2Chunk(records, -1)).toEqual(records);
    expect(sliceL2Chunk(records, Number.NaN)).toEqual(records);
    expect(sliceL2Chunk([], 20)).toEqual([]);
  });

  it("does not mutate the input", () => {
    const records = [rec(0, "a"), rec(1, "b")];
    const copy = [...records];
    sliceL2Chunk(records, 1);
    expect(records).toEqual(copy);
  });
});

describe("L2 hold policy", () => {
  it("backs off like L1: 60s, 5m, 15m, 30m, 30m, 60m, then hourly", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 40].map(l2HoldRetryDelayMs)).toEqual([
      60_000, 300_000, 900_000, 1_800_000, 1_800_000, 3_600_000, 3_600_000, 3_600_000,
    ]);
    expect(L2_HOLD_POLICY.maxHolds).toBe(29);
  });

  it("an LLM failure is abandoned on the hold that reaches maxHolds; earlier holds keep retrying", () => {
    expect(l2AbandonReason(1, "llm_error", true)).toBeNull();
    expect(l2AbandonReason(L2_HOLD_POLICY.maxHolds - 1, "llm_error", true)).toBeNull();
    expect(l2AbandonReason(L2_HOLD_POLICY.maxHolds, "llm_error", true)).toBe("hold_cap_exceeded");
  });

  it("a non-retryable failure is abandoned at once", () => {
    expect(l2AbandonReason(1, "llm_error", false)).toBe("non_retryable");
  });

  it("'no file changed' is abandoned on the noChangeMaxHolds-th hold, far sooner than an LLM failure", () => {
    expect(L2_HOLD_POLICY.noChangeMaxHolds).toBeLessThan(L2_HOLD_POLICY.maxHolds);
    expect(l2AbandonReason(L2_HOLD_POLICY.noChangeMaxHolds - 1, "no_change", true)).toBeNull();
    expect(l2AbandonReason(L2_HOLD_POLICY.noChangeMaxHolds, "no_change", true)).toBe("no_change_cap_exceeded");
  });
});
