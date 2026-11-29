/**
 * L2 游标记账（2026-11-29 L2 分块，步骤 1）。
 *
 * 契约：L2 游标 = 已消费记录的最大 `updated_time`，落在既有的
 * `pipeline_states[key].last_extraction_updated_time`。service 模式此前把
 * 「L2 完成时的墙上时钟」（l2_last_extraction_time）当游标用——单批整跑时
 * 只是潜在竞态（L2 运行期间 L1 新写的记录被永久跳过），分块后每块写一次
 * 墙上时钟更是会把后面未处理的旧记录全判为已消费。
 *
 * 钉四件事：
 *   ① markL2ChunkComplete 推进记录游标并清掉 hold streak；
 *   ② 推进是单调的，过期游标绝不回拨；
 *   ③ recordL2Hold 的 streak 钉在块起始游标上，游标一变即重新计数；
 *   ④ 读取优先记录游标，回落 legacy 墙上时钟（迁移兼容 = 现状行为）；
 *   ⑤ standalone persister 的 mergePipelineStates 不会用陈旧内存快照回拨游标。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { CheckpointManager } from "../checkpoint.js";

const SESSION = "profile:team:default|agent:default|session:s1";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "tdai-l2cp-"));
}

function readCp(dir: string): {
  pipeline_states?: Record<string, { last_extraction_updated_time?: string; l2_last_extraction_time?: string }>;
  runner_states?: Record<string, { l2_hold_count?: number; l2_hold_cursor?: string }>;
} {
  return JSON.parse(fs.readFileSync(path.join(dir, ".metadata", "recall_checkpoint.json"), "utf-8"));
}

describe("L2 cursor bookkeeping", () => {
  it("markL2ChunkComplete advances last_extraction_updated_time to the chunk cursor and ends the hold streak", async () => {
    const dir = tmpDir();
    const cp = new CheckpointManager(dir);

    await cp.recordL2Hold(SESSION, "2026-11-28T07:00:00.000Z");
    expect((await cp.read()).runner_states[SESSION]!.l2_hold_count).toBe(1);

    await expect(cp.markL2ChunkComplete(SESSION, "2026-11-28T07:05:00.000Z")).resolves.toBe(true);

    const onDisk = readCp(dir);
    expect(onDisk.pipeline_states?.[SESSION]?.last_extraction_updated_time).toBe("2026-11-28T07:05:00.000Z");
    // No wall-clock mirror: l2_last_extraction_time stays what it was (unset here).
    expect(onDisk.pipeline_states?.[SESSION]?.l2_last_extraction_time).toBeFalsy();
    expect(onDisk.runner_states?.[SESSION]?.l2_hold_count).toBe(0);
    expect(onDisk.runner_states?.[SESSION]?.l2_hold_cursor).toBe("");
  });

  it("is monotonic: a stale cursor neither rolls the persisted one back nor counts as an advance", async () => {
    const dir = tmpDir();
    const cp = new CheckpointManager(dir);
    await cp.markL2ChunkComplete(SESSION, "2026-11-28T07:05:00.000Z");

    await expect(cp.markL2ChunkComplete(SESSION, "2026-11-28T07:01:00.000Z")).resolves.toBe(false);
    await expect(cp.markL2ChunkComplete(SESSION, "2026-11-28T07:05:00.000Z")).resolves.toBe(false);

    expect(readCp(dir).pipeline_states?.[SESSION]?.last_extraction_updated_time).toBe("2026-11-28T07:05:00.000Z");
  });

  it("recordL2Hold counts a streak pinned to the chunk-start cursor; a different cursor starts over", async () => {
    const dir = tmpDir();
    const cp = new CheckpointManager(dir);

    expect(await cp.recordL2Hold(SESSION, "2026-11-28T07:00:00.000Z")).toBe(1);
    expect(await cp.recordL2Hold(SESSION, "2026-11-28T07:00:00.000Z")).toBe(2);
    expect(await cp.recordL2Hold(SESSION, "2026-11-28T07:00:00.000Z")).toBe(3);
    // The cursor moved (chunk consumed or abandoned) — a hold at the new position is a new streak.
    await cp.markL2ChunkComplete(SESSION, "2026-11-28T07:05:00.000Z");
    expect(await cp.recordL2Hold(SESSION, "2026-11-28T07:05:00.000Z")).toBe(1);

    const onDisk = readCp(dir);
    expect(onDisk.runner_states?.[SESSION]?.l2_hold_count).toBe(1);
    expect(onDisk.runner_states?.[SESSION]?.l2_hold_cursor).toBe("2026-11-28T07:05:00.000Z");
    // Holding never touches the cursor.
    expect(onDisk.pipeline_states?.[SESSION]?.last_extraction_updated_time).toBe("2026-11-28T07:05:00.000Z");
  });

  it("getL2Cursor prefers the record cursor and falls back to the legacy wall-clock l2_last_extraction_time", async () => {
    const dir = tmpDir();
    const cp = new CheckpointManager(dir);

    // Store written by older code: only the wall-clock field exists.
    await cp.mergePipelineStates({ [SESSION]: { l2_last_extraction_time: "2026-11-28T07:00:00.000Z" } });
    expect(cp.getL2Cursor(await cp.read(), SESSION)).toBe("2026-11-28T07:00:00.000Z");

    await cp.markL2ChunkComplete(SESSION, "2026-11-28T06:00:00.000Z");
    expect(cp.getL2Cursor(await cp.read(), SESSION)).toBe("2026-11-28T06:00:00.000Z");

    expect(cp.getL2Cursor(await cp.read(), "profile:team:other|agent:other")).toBeUndefined();
  });

  it("checkpoints written before this change load with the new runner-state fields defaulted", async () => {
    const dir = tmpDir();
    fs.mkdirSync(path.join(dir, ".metadata"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".metadata", "recall_checkpoint.json"),
      JSON.stringify({
        runner_states: { [SESSION]: { last_captured_timestamp: 1, last_l1_cursor: 2, last_scene_name: "s", l1_hold_count: 0 } },
        pipeline_states: { [SESSION]: { l2_last_extraction_time: "2026-11-28T07:00:00.000Z" } },
      }),
    );

    const loaded = await new CheckpointManager(dir).read();
    expect(loaded.runner_states[SESSION]).toMatchObject({ l2_hold_count: 0, l2_hold_cursor: "" });
    expect(loaded.pipeline_states[SESSION]?.last_extraction_updated_time).toBe("");
  });

  it("mergePipelineStates never rolls the durable L2 cursor back to a stale in-memory position", async () => {
    const dir = tmpDir();
    const cp = new CheckpointManager(dir);
    await cp.markL2ChunkComplete(SESSION, "2026-11-28T07:05:00.000Z");

    // The standalone persister writes whole in-memory session states. A
    // snapshot taken before the runner's per-chunk advance carries the old
    // position (or "" on the session's first L2 run); it must not undo the booking.
    await cp.mergePipelineStates({
      [SESSION]: { last_extraction_updated_time: "2026-11-28T07:01:00.000Z", l2_pending_l1_count: 3 },
    });
    await cp.mergePipelineStates({ [SESSION]: { last_extraction_updated_time: "" } });

    expect(readCp(dir).pipeline_states?.[SESSION]?.last_extraction_updated_time).toBe("2026-11-28T07:05:00.000Z");
    // Sibling fields merge as before.
    expect((await cp.read()).pipeline_states[SESSION]?.l2_pending_l1_count).toBe(3);

    // A newer position still lands.
    await cp.mergePipelineStates({ [SESSION]: { last_extraction_updated_time: "2026-11-28T07:09:00.000Z" } });
    expect(readCp(dir).pipeline_states?.[SESSION]?.last_extraction_updated_time).toBe("2026-11-28T07:09:00.000Z");
  });
});
