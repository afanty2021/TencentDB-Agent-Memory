/**
 * Durable L2 cursor — record-timestamp semantics (2026-11-29 L2 chunking, step 1;
 * supersedes the wall-clock mirror of the same day's K1 remediation).
 *
 * Contract: runL2WithStore hands the runner an L2CursorStore bound to the scoped
 * checkpoint and a hooks object. The runner advances
 * `last_extraction_updated_time` (max updated_time of its records) durably
 * through the store and only then fires `hooks.onCursorAdvanced`, which
 * runL2WithStore wires to the state-backend mirror (best-effort).
 * `l2_last_extraction_time` is informational only (it used to BE the cursor:
 * the wall-clock time of the L2 run, so a chunk finished now would mark every
 * older unconsumed record as consumed).
 *
 * A cursor that fails to persist fails the run: progress that was not booked
 * must be retried, not reported as success. (The store → hook ordering itself
 * is pinned on the real runner in l2-chunk-runner.test.ts.)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { createL2RunnerStub } = vi.hoisted(() => ({
  createL2RunnerStub: vi.fn(),
}));

vi.mock("../../utils/pipeline-factory.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../utils/pipeline-factory.js")>();
  return { ...actual, createL2Runner: createL2RunnerStub };
});

import { TdaiCore } from "../tdai-core.js";
import { CheckpointManager } from "../../utils/checkpoint.js";
import { parseConfig } from "../../config.js";
import type { L2CursorStore } from "../../utils/l2-chunk-policy.js";
import type { L2RunHooks } from "../../utils/pipeline-manager.js";

const SESSION = "team:default|agent:default";
const CHUNK_CURSOR = "2026-11-28T07:05:00.000Z";

function makeCore(dataDir: string, warnLines: string[] = []): TdaiCore {
  // Minimal `this` for the two methods under test — no store, no scheduler.
  const core = Object.create(TdaiCore.prototype) as TdaiCore;
  Object.assign(core, {
    cfg: parseConfig({}),
    hostAdapter: { hostType: "openclaw" },
    runnerFactory: undefined,
    instanceId: "default",
    dataDir,
    logger: {
      debug: () => {},
      info: () => {},
      warn: (m: string) => warnLines.push(m),
      error: (m: string) => warnLines.push(m),
    },
    getStorage: () => undefined,
  });
  return core;
}

function readCheckpoint(dataDir: string): {
  pipeline_states?: Record<string, { last_extraction_updated_time?: string; l2_last_extraction_time?: string }>;
  runner_states?: Record<string, { l2_hold_count?: number; l2_hold_cursor?: string }>;
} {
  // fs-mode CheckpointManager persists to .metadata/recall_checkpoint.json
  // (storage-mode uses StoragePaths.checkpoint). A run that wrote nothing may
  // leave no file at all.
  try {
    return JSON.parse(fs.readFileSync(path.join(dataDir, ".metadata", "recall_checkpoint.json"), "utf-8"));
  } catch {
    return {};
  }
}

beforeEach(() => {
  createL2RunnerStub.mockReset();
});

describe("durable L2 cursor (record-timestamp semantics)", () => {
  it("an advanced chunk lands in the scoped checkpoint as the record cursor, then is mirrored via onCursorAdvanced", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tdai-l2-cursor-"));
    const core = makeCore(dataDir);
    const mirrors: string[] = [];
    let seenCursor: string | undefined;
    let seenSession: string | undefined;
    createL2RunnerStub.mockImplementation((opts: { cursorStore: L2CursorStore }) => async (sessionKey: string, cursor?: string, hooks?: L2RunHooks) => {
      seenSession = sessionKey;
      seenCursor = cursor;
      await opts.cursorStore.advance(sessionKey, CHUNK_CURSOR);
      await hooks?.onCursorAdvanced?.(CHUNK_CURSOR);
      return { latestCursor: CHUNK_CURSOR, hasMore: true, processed: 20 };
    });

    const r = await core.runL2WithStore(SESSION, {} as never, undefined, "2026-11-28T07:00:00.000Z", {
      onCursorAdvanced: async (cursor) => {
        mirrors.push(cursor);
      },
    });

    expect(r).toMatchObject({ skipped: false, hasMore: true, processed: 20 });
    expect(seenSession).toBe(SESSION);
    expect(seenCursor).toBe("2026-11-28T07:00:00.000Z");
    expect(mirrors).toEqual([CHUNK_CURSOR]);
    const cp = readCheckpoint(dataDir);
    expect(cp.pipeline_states?.[SESSION]?.last_extraction_updated_time).toBe(CHUNK_CURSOR);
    // No wall-clock mirror: the cursor is the record timestamp, nothing else.
    expect(cp.pipeline_states?.[SESSION]?.l2_last_extraction_time).toBeFalsy();
  });

  it("a skipped run (no records) writes nothing — records stay eligible", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tdai-l2-cursor-"));
    const core = makeCore(dataDir);
    const mirrors: string[] = [];
    createL2RunnerStub.mockImplementation(() => async () => ({ skipped: true }));

    const r = await core.runL2WithStore(SESSION, {} as never, undefined, undefined, {
      onCursorAdvanced: async (cursor) => {
        mirrors.push(cursor);
      },
    });

    expect(r.skipped).toBe(true);
    expect(mirrors).toEqual([]);
    expect(readCheckpoint(dataDir).pipeline_states?.[SESSION]).toBeUndefined();
  });

  it("a legacy runner returning undefined counts as skipped and writes nothing either", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tdai-l2-cursor-"));
    const core = makeCore(dataDir);
    createL2RunnerStub.mockImplementation(() => async () => undefined);

    const r = await core.runL2WithStore(SESSION, {} as never, undefined, undefined);

    expect(r.skipped).toBe(true);
    expect(readCheckpoint(dataDir).pipeline_states?.[SESSION]).toBeUndefined();
  });

  it("a held chunk records its hold on the scoped checkpoint and is NOT reported as skipped", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tdai-l2-cursor-"));
    const core = makeCore(dataDir);
    const mirrors: string[] = [];
    createL2RunnerStub.mockImplementation((opts: { cursorStore: L2CursorStore }) => async (sessionKey: string) => {
      const holdCount = await opts.cursorStore.hold(sessionKey, "2026-11-28T07:00:00.000Z");
      return { held: true, holdCount, heldRetryDelayMs: 60_000 };
    });

    const r = await core.runL2WithStore(SESSION, {} as never, undefined, "2026-11-28T07:00:00.000Z", {
      onCursorAdvanced: async (cursor) => {
        mirrors.push(cursor);
      },
    });

    // "skipped" used to be the worker's cue for "no new data — arm nothing".
    expect(r).toMatchObject({ skipped: false, held: true, holdCount: 1, heldRetryDelayMs: 60_000 });
    expect(mirrors).toEqual([]);
    expect(readCheckpoint(dataDir).runner_states?.[SESSION]).toMatchObject({ l2_hold_count: 1, l2_hold_cursor: "2026-11-28T07:00:00.000Z" });
    expect(readCheckpoint(dataDir).pipeline_states?.[SESSION]?.last_extraction_updated_time).toBeFalsy();
  });

  it("a cursor persistence failure propagates — the run is not booked as success and nothing is mirrored", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tdai-l2-cursor-"));
    const core = makeCore(dataDir);
    const mirrors: string[] = [];
    createL2RunnerStub.mockImplementation((opts: { cursorStore: L2CursorStore }) => async (sessionKey: string, cursor?: string, hooks?: L2RunHooks) => {
      await opts.cursorStore.advance(sessionKey, CHUNK_CURSOR);
      await hooks?.onCursorAdvanced?.(CHUNK_CURSOR);
      return { latestCursor: CHUNK_CURSOR };
    });
    const spy = vi.spyOn(CheckpointManager.prototype, "markL2ChunkComplete").mockRejectedValue(new Error("disk full"));

    await expect(core.runL2WithStore(SESSION, {} as never, undefined, undefined, {
      onCursorAdvanced: async (cursor) => {
        mirrors.push(cursor);
      },
    })).rejects.toThrow("disk full");
    expect(mirrors).toEqual([]);
    spy.mockRestore();
  });

  it("getL2CursorSeed reads the record cursor back; a legacy wall-clock store falls back; unknown session → undefined", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tdai-l2-cursor-"));
    const core = makeCore(dataDir);
    createL2RunnerStub.mockImplementation((opts: { cursorStore: L2CursorStore }) => async (sessionKey: string, cursor?: string, hooks?: L2RunHooks) => {
      await opts.cursorStore.advance(sessionKey, CHUNK_CURSOR);
      await hooks?.onCursorAdvanced?.(CHUNK_CURSOR);
      return { latestCursor: CHUNK_CURSOR };
    });
    await core.runL2WithStore(SESSION, {} as never, undefined, undefined);

    expect(await core.getL2CursorSeed(SESSION)).toBe(CHUNK_CURSOR);
    expect(await core.getL2CursorSeed("team:other|agent:other")).toBeUndefined();
    expect(await core.getL2CursorSeed(SESSION, { dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "tdai-l2-empty-")) })).toBeUndefined();

    // Store written by older code only has the wall-clock field — it keeps its position.
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), "tdai-l2-legacy-"));
    await new CheckpointManager(legacyDir).mergePipelineStates({ [SESSION]: { l2_last_extraction_time: "2026-11-28T07:00:00.000Z" } });
    expect(await core.getL2CursorSeed(SESSION, { dataDir: legacyDir })).toBe("2026-11-28T07:00:00.000Z");
  });

  it("a failing state-backend mirror does not fail the run — the durable cursor is already written", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tdai-l2-cursor-"));
    const warnLines: string[] = [];
    const core = makeCore(dataDir, warnLines);
    createL2RunnerStub.mockImplementation((opts: { cursorStore: L2CursorStore }) => async (sessionKey: string, cursor?: string, hooks?: L2RunHooks) => {
      await opts.cursorStore.advance(sessionKey, CHUNK_CURSOR);
      await hooks?.onCursorAdvanced?.(CHUNK_CURSOR);
      return { latestCursor: CHUNK_CURSOR };
    });

    const r = await core.runL2WithStore(SESSION, {} as never, undefined, undefined, {
      onCursorAdvanced: async () => {
        throw new Error("state backend down");
      },
    });

    expect(r.latestCursor).toBe(CHUNK_CURSOR);
    expect(readCheckpoint(dataDir).pipeline_states?.[SESSION]?.last_extraction_updated_time).toBe(CHUNK_CURSOR);
    expect(warnLines.some((line) => line.includes("cursor mirror failed"))).toBe(true);
  });
});
