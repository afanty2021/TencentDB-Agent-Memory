/**
 * L2「正常返回但文件零变更」钉（2026-11-29 评审 K1 / F1）。
 *
 * live 实况：回落模型对 L2 提示只用纯文本作答、零工具调用，runner 正常返回，
 * extract() 报 success，L2 游标照常推进——128 条 L1 的场景抽取被静默消费。
 * 契约：跑完后场景文件（与文件集合）同跑前逐字节一致 ⇒ noFileChanges=true、
 * 指标 success=false / error=no_file_changes（调用方据此不推进游标）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const { metricCalls } = vi.hoisted(() => ({ metricCalls: [] as Array<{ event: string; data: Record<string, unknown> }> }));
vi.mock("../../report/reporter.js", () => ({
  report: (event: string, data: Record<string, unknown>) => {
    metricCalls.push({ event, data });
  },
}));
vi.mock("../../report/metric-tracking-l2-latency.js", () => ({ reportL2LatencyMetrics: () => {} }));

import { SceneExtractor } from "../scene-extractor.js";
import { syncSceneIndex } from "../scene-index.js";

function sceneFile(name: string, body: string): string {
  return `-----META-START-----\ncreated: 2026-01-01\nupdated: 2026-01-01\nsummary: ${name} summary\nheat: 5\n-----META-END-----\n\n${body}\n`;
}

const dirs: string[] = [];
function makeDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tdai-l2-nochange-"));
  fs.mkdirSync(path.join(dir, "scene_blocks"));
  fs.mkdirSync(path.join(dir, ".metadata"));
  dirs.push(dir);
  return dir;
}

function makeLogger() {
  const lines = { debug: [] as string[], info: [] as string[], warn: [] as string[], error: [] as string[] };
  return {
    lines,
    logger: {
      debug: (m: string) => lines.debug.push(m),
      info: (m: string) => lines.info.push(m),
      warn: (m: string) => lines.warn.push(m),
      error: (m: string) => lines.error.push(m),
    },
  };
}

const MEMORIES = [
  { content: "memory one about fractions", created_at: "2026-11-29T00:00:00.000Z", id: "m1" },
  { content: "memory two about equations", created_at: "2026-11-29T00:01:00.000Z", id: "m2" },
];

afterEach(() => {
  metricCalls.length = 0;
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("SceneExtractor no-file-change detection", () => {
  it("LLM returns text, writes nothing, scenes exist → noFileChanges, metric success=false (not a successful extraction)", async () => {
    const dir = makeDir();
    fs.writeFileSync(path.join(dir, "scene_blocks", "alpha.md"), sceneFile("alpha", "Alpha content."));
    await syncSceneIndex(dir);
    const { lines, logger } = makeLogger();
    const extractor = new SceneExtractor({
      dataDir: dir,
      config: {},
      instanceId: "inst-1",
      logger,
      llmRunner: { run: async () => "这些记忆与现有场景相关，无需调整。" },
    });

    const result = await extractor.extract(MEMORIES);

    expect(result.success).toBe(true);
    expect(result.emptyExtraction).toBe(false);
    expect(result.noFileChanges).toBe(true);
    expect(result.memoriesProcessed).toBe(2);
    expect(lines.warn.some((w) => w.includes("produced NO file changes for 2 input memories"))).toBe(true);
    expect(metricCalls.find((m) => m.event === "l2_extraction")?.data).toMatchObject({
      inputMemoryCount: 2,
      filesChanged: 0,
      success: false,
      error: "no_file_changes",
    });
  });

  it("LLM creates a scene file → changes detected, metric success=true", async () => {
    const dir = makeDir();
    fs.writeFileSync(path.join(dir, "scene_blocks", "alpha.md"), sceneFile("alpha", "Alpha content."));
    await syncSceneIndex(dir);
    const { lines, logger } = makeLogger();
    const extractor = new SceneExtractor({
      dataDir: dir,
      config: {},
      instanceId: "inst-1",
      logger,
      llmRunner: {
        run: async (p) => {
          fs.writeFileSync(path.join(String(p.workspaceDir), "beta.md"), sceneFile("beta", "Beta content."));
          return "created beta";
        },
      },
    });

    const result = await extractor.extract(MEMORIES);

    expect(result.noFileChanges).toBe(false);
    expect(lines.warn.some((w) => w.includes("NO file changes"))).toBe(false);
    expect(metricCalls.find((m) => m.event === "l2_extraction")?.data).toMatchObject({ success: true, error: null });
  });

  it("LLM edits an existing scene in place → changes detected", async () => {
    const dir = makeDir();
    const file = path.join(dir, "scene_blocks", "alpha.md");
    fs.writeFileSync(file, sceneFile("alpha", "Alpha content."));
    await syncSceneIndex(dir);
    const { logger } = makeLogger();
    const extractor = new SceneExtractor({
      dataDir: dir,
      config: {},
      instanceId: "inst-1",
      logger,
      llmRunner: {
        run: async () => {
          fs.writeFileSync(file, sceneFile("alpha", "Alpha content, now extended."));
          return "updated alpha";
        },
      },
    });

    const result = await extractor.extract(MEMORIES);

    expect(result.noFileChanges).toBe(false);
    expect(metricCalls.find((m) => m.event === "l2_extraction")?.data).toMatchObject({ success: true });
  });

  it("empty store + no writes keeps the legacy emptyExtraction flag (and is also noFileChanges)", async () => {
    const dir = makeDir();
    const { logger } = makeLogger();
    const extractor = new SceneExtractor({
      dataDir: dir,
      config: {},
      instanceId: "inst-1",
      logger,
      llmRunner: { run: async () => "nothing to add" },
    });

    const result = await extractor.extract(MEMORIES);

    expect(result.emptyExtraction).toBe(true);
    expect(result.noFileChanges).toBe(true);
    expect(metricCalls.find((m) => m.event === "l2_extraction")?.data).toMatchObject({ success: false, error: "no_file_changes" });
  });
});
