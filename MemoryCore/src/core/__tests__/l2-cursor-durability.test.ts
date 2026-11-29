/**
 * Durable L2 cursor (2026-11-29 remediation, K1).
 *
 * Contract: the service-mode worker only writes l2_last_extraction_time into
 * the IN-MEMORY state backend, so a gateway restart used to reset it to
 * "never ran" and the first L2 after every restart became one un-batched full
 * scan over every L1 record of the scope. runL2WithStore now mirrors the
 * cursor into the scoped checkpoint (best-effort, success runs only) and
 * getL2CursorSeed reads it back for executeL2 to seed an empty state.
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

const OK_RESULT = { creditUsed: 1, scenesCreated: 1, memoriesProcessed: 3 };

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

const SESSION = "team:default|agent:default";

function readCheckpoint(dataDir: string): { pipeline_states?: Record<string, { l2_last_extraction_time?: string }> } {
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

describe("durable L2 cursor", () => {
  it("a successful run mirrors l2_last_extraction_time into the scoped checkpoint and passes the cursor through", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tdai-l2-cursor-"));
    const core = makeCore(dataDir);
    let seenCursor: string | undefined;
    let seenSession: string | undefined;
    createL2RunnerStub.mockImplementation(() => async (sessionKey: string, cursor?: string) => {
      seenSession = sessionKey;
      seenCursor = cursor;
      return OK_RESULT;
    });

    const r = await core.runL2WithStore(SESSION, {} as never, undefined, "2026-11-28T07:00:00.000Z");

    expect(r.skipped).toBe(false);
    expect(seenSession).toBe(SESSION);
    expect(seenCursor).toBe("2026-11-28T07:00:00.000Z");
    const cp = readCheckpoint(dataDir);
    const iso = cp.pipeline_states?.[SESSION]?.l2_last_extraction_time;
    expect(iso).toBeTruthy();
    expect(Number.isNaN(new Date(iso!).getTime())).toBe(false);
  });

  it("a skipped run (no records / empty extraction) writes nothing — records stay eligible", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tdai-l2-cursor-"));
    const core = makeCore(dataDir);
    createL2RunnerStub.mockImplementation(() => async () => undefined);

    const r = await core.runL2WithStore(SESSION, {} as never, undefined, undefined);

    expect(r.skipped).toBe(true);
    const cp = readCheckpoint(dataDir);
    expect(cp.pipeline_states?.[SESSION]?.l2_last_extraction_time).toBeUndefined();
  });

  it("an explicit {skipped:true} result writes nothing either", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tdai-l2-cursor-"));
    const core = makeCore(dataDir);
    createL2RunnerStub.mockImplementation(() => async () => ({ skipped: true }));

    const r = await core.runL2WithStore(SESSION, {} as never, undefined, undefined);

    expect(r.skipped).toBe(true);
    expect(readCheckpoint(dataDir).pipeline_states?.[SESSION]?.l2_last_extraction_time).toBeUndefined();
  });

  it("a durable-write failure is swallowed with a WARN — the extraction result still returns", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tdai-l2-cursor-"));
    const warnLines: string[] = [];
    const core = makeCore(dataDir, warnLines);
    createL2RunnerStub.mockImplementation(() => async () => OK_RESULT);
    const spy = vi.spyOn(CheckpointManager.prototype, "mergePipelineStates").mockRejectedValue(new Error("disk full"));

    const r = await core.runL2WithStore(SESSION, {} as never, undefined, undefined);

    expect(r.skipped).toBe(false);
    expect(warnLines.some((l) => l.includes("durable cursor write failed") && l.includes("disk full"))).toBe(true);
    spy.mockRestore();
  });

  it("getL2CursorSeed reads the value back; unknown session or empty dir → undefined", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tdai-l2-cursor-"));
    const core = makeCore(dataDir);
    createL2RunnerStub.mockImplementation(() => async () => OK_RESULT);
    await core.runL2WithStore(SESSION, {} as never, undefined, undefined);

    expect(await core.getL2CursorSeed(SESSION)).toBeTruthy();
    expect(await core.getL2CursorSeed("team:other|agent:other")).toBeUndefined();
    expect(await core.getL2CursorSeed(SESSION, { dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "tdai-l2-empty-")) })).toBeUndefined();
  });
});
