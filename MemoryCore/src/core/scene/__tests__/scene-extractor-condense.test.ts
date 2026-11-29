/**
 * SceneExtractor Phase 5c：场景体积治理接线（2026-11-29 L2 分块，D6）。
 *
 * 契约：
 *   - 抽取成功后，正文 > sceneMaxChars 的场景文件被一次纯文本 LLM 调用压缩
 *     （enableTools=false ⇒ 不带工具 ⇒ 可走回落端点），最多 3 个、最大的先；
 *   - K1 / 指标以「LLM 刚结束」的快照判定：压缩不算抽取产出——模型零写入、
 *     只有系统压缩发生时仍判 noFileChanges（游标不推进）；
 *   - 压缩失败 / 校验不过只 WARN、保留原文件，不影响抽取结果；
 *   - 抽取本身失败（LLM 抛错）不触发压缩。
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
import type { LLMRunParams } from "../../types.js";

type Meta = { created: string; updated: string; summary: string; heat: number };

const META: Meta = { created: "2026-01-01", updated: "2026-01-01", summary: "alpha summary", heat: 5 };

/** Same bytes as formatSceneBlock() — what the condensation path writes back. */
function sceneFile(body: string, meta: Meta = META): string {
  return `-----META-START-----\ncreated: ${meta.created}\nupdated: ${meta.updated}\nsummary: ${meta.summary}\nheat: ${meta.heat}\n-----META-END-----\n\n${body}`;
}
const X = (n: number): string => "x".repeat(n);

const dirs: string[] = [];
function makeDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tdai-l2-condense-"));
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

/**
 * Runner mock: the extraction call carries no enableTools (runner-level true);
 * the condensation call must carry enableTools=false — that flag is what tells
 * a StandaloneLLMRunner to drop the tools (and so allows the fallback).
 */
function makeRunner(script: {
  tool?: (p: LLMRunParams) => string | Promise<string>;
  condense?: (p: LLMRunParams, call: number) => string | Promise<string>;
} = {}) {
  const calls = { tool: [] as LLMRunParams[], condense: [] as LLMRunParams[] };
  return {
    calls,
    runner: {
      run: async (p: LLMRunParams) => {
        if (p.enableTools === false) {
          calls.condense.push(p);
          return script.condense ? script.condense(p, calls.condense.length) : "";
        }
        calls.tool.push(p);
        return script.tool ? script.tool(p) : "这些记忆与现有场景相关，无需调整。";
      },
    },
  };
}

const MEMORIES = [
  { content: "memory one about fractions", created_at: "2026-11-29T00:00:00.000Z", id: "m1" },
  { content: "memory two about equations", created_at: "2026-11-29T00:01:00.000Z", id: "m2" },
];

const l2Metric = () => metricCalls.find((m) => m.event === "l2_extraction")?.data;
const condenseMetrics = () => metricCalls.filter((m) => m.event === "l2_scene_condense").map((m) => m.data);
const read = (dir: string, name: string) => fs.readFileSync(path.join(dir, "scene_blocks", name), "utf-8");

afterEach(() => {
  metricCalls.length = 0;
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("SceneExtractor Phase 5c — scene size governance", () => {
  it("K1: model writes nothing, only the system condenses an oversized file → still noFileChanges (cursor must not advance)", async () => {
    const dir = makeDir();
    fs.writeFileSync(path.join(dir, "scene_blocks", "alpha.md"), sceneFile(X(7000)));
    await syncSceneIndex(dir);
    const { lines, logger } = makeLogger();
    const { calls, runner } = makeRunner({ condense: () => "压缩后的正文。" });
    const extractor = new SceneExtractor({
      dataDir: dir,
      config: {},
      instanceId: "inst-1",
      logger,
      llmRunner: runner,
      sceneMaxChars: 6000,
      sceneCondenseTargetChars: 2500,
    });

    const result = await extractor.extract(MEMORIES);

    // The file on disk WAS rewritten — by the system, not by the model …
    expect(read(dir, "alpha.md")).toBe(sceneFile("压缩后的正文。"));
    expect(result.scenesCondensed).toBe(1);
    // … and K1 still says the extraction produced nothing.
    expect(result.noFileChanges).toBe(true);
    expect(result.emptyExtraction).toBe(false);
    expect(lines.warn.some((w) => w.includes("produced NO file changes for 2 input memories"))).toBe(true);
    expect(l2Metric()).toMatchObject({
      filesChanged: 0,
      success: false,
      error: "no_file_changes",
      scenesCreated: 0,
      scenesUpdated: 0,
      scenesDeleted: 0,
      resultSceneCount: 0,
    });
    expect(condenseMetrics()).toEqual([expect.objectContaining({ outcome: "condensed", beforeChars: 7000, afterChars: "压缩后的正文。".length })]);
    // Condensation is a text-only call: no tools → the fallback endpoint is allowed.
    expect(calls.tool).toHaveLength(1);
    expect(calls.condense).toHaveLength(1);
    expect(calls.condense[0]).toMatchObject({ enableTools: false, timeoutMs: 180_000, traceName: "memory.scene-condense" });
  });

  it("a model edit that leaves a file oversized counts as extraction output; condensation then shrinks it", async () => {
    const dir = makeDir();
    fs.writeFileSync(path.join(dir, "scene_blocks", "alpha.md"), sceneFile("A."));
    await syncSceneIndex(dir);
    const editedMeta = { ...META, heat: 6 };
    const { runner } = makeRunner({
      tool: () => {
        fs.writeFileSync(path.join(dir, "scene_blocks", "alpha.md"), sceneFile(X(7000), editedMeta));
        return "updated alpha";
      },
      condense: () => "又变短了。",
    });
    const extractor = new SceneExtractor({
      dataDir: dir,
      config: {},
      instanceId: "inst-1",
      logger: makeLogger().logger, // metrics are reported only with a logger
      llmRunner: runner,
      sceneMaxChars: 6000,
      sceneCondenseTargetChars: 2500,
    });

    const result = await extractor.extract(MEMORIES);

    expect(result.noFileChanges).toBe(false);
    expect(result.scenesCondensed).toBe(1);
    // META of the model's edit kept, body condensed.
    expect(read(dir, "alpha.md")).toBe(sceneFile("又变短了。", editedMeta));
    // Metrics describe the extraction (the oversized post-LLM body), not the condensation.
    const metric = l2Metric()!;
    expect(metric).toMatchObject({ filesChanged: 1, success: true, error: null, scenesUpdated: 1, resultSceneCount: 1 });
    expect((metric.resultScenes as Array<{ content: string }>)[0]!.content).toBe(X(7000));
  });

  it("condensation output rejected (empty) → oversized file kept exactly as the LLM wrote it, extraction unaffected", async () => {
    const dir = makeDir();
    fs.writeFileSync(path.join(dir, "scene_blocks", "alpha.md"), sceneFile("A."));
    await syncSceneIndex(dir);
    const edited = sceneFile(X(7000) + "!");
    const { lines, logger } = makeLogger();
    const { runner } = makeRunner({
      tool: () => {
        fs.writeFileSync(path.join(dir, "scene_blocks", "alpha.md"), edited);
        return "updated alpha";
      },
      condense: () => "",
    });
    const extractor = new SceneExtractor({
      dataDir: dir, config: {}, instanceId: "inst-1", logger, llmRunner: runner, sceneMaxChars: 6000, sceneCondenseTargetChars: 2500,
    });

    const result = await extractor.extract(MEMORIES);

    expect(read(dir, "alpha.md")).toBe(edited);
    expect(result).toMatchObject({ success: true, noFileChanges: false, scenesCondensed: 0 });
    expect(lines.warn.some((w) => w.includes("kept") && w.includes("empty"))).toBe(true);
    expect(condenseMetrics()).toEqual([expect.objectContaining({ outcome: "kept", reason: "empty", beforeChars: 7001, afterChars: 7001 })]);
  });

  it("condensation LLM throws → original oversized file kept, WARN only", async () => {
    const dir = makeDir();
    const oversized = sceneFile(X(7000));
    fs.writeFileSync(path.join(dir, "scene_blocks", "alpha.md"), oversized);
    await syncSceneIndex(dir);
    const { lines, logger } = makeLogger();
    const { runner } = makeRunner({
      condense: () => {
        throw new Error("upstream 503");
      },
    });
    const extractor = new SceneExtractor({
      dataDir: dir, config: {}, instanceId: "inst-1", logger, llmRunner: runner, sceneMaxChars: 6000, sceneCondenseTargetChars: 2500,
    });

    const result = await extractor.extract(MEMORIES);

    expect(read(dir, "alpha.md")).toBe(oversized);
    expect(result.scenesCondensed).toBe(0);
    expect(lines.warn.some((w) => w.includes("upstream 503"))).toBe(true);
    expect(condenseMetrics()).toEqual([expect.objectContaining({ outcome: "failed" })]);
  });

  it("at most 3 files per run, largest body first; the rest wait for a later run", async () => {
    const dir = makeDir();
    const sizes: Array<[string, string, number]> = [["c.md", "c", 7000], ["a.md", "a", 9000], ["d.md", "d", 6500], ["b.md", "b", 8000]];
    for (const [name, ch, n] of sizes) fs.writeFileSync(path.join(dir, "scene_blocks", name), sceneFile(ch.repeat(n)));
    await syncSceneIndex(dir);
    const { calls, runner } = makeRunner({ condense: (_p, i) => `condensed ${i}` });
    const extractor = new SceneExtractor({
      dataDir: dir, config: {}, instanceId: "inst-1", llmRunner: runner, sceneMaxChars: 6000, sceneCondenseTargetChars: 2500,
    });

    const result = await extractor.extract(MEMORIES);

    expect(calls.condense.map((p) => ["a", "b", "c", "d"].find((ch) => p.prompt.includes(ch.repeat(100))))).toEqual(["a", "b", "c"]);
    expect(read(dir, "a.md")).toBe(sceneFile("condensed 1"));
    expect(read(dir, "b.md")).toBe(sceneFile("condensed 2"));
    expect(read(dir, "c.md")).toBe(sceneFile("condensed 3"));
    // d.md (smallest oversized) is untouched this run.
    expect(read(dir, "d.md")).toBe(sceneFile("d".repeat(6500)));
    expect(result.scenesCondensed).toBe(3);
  });

  it("no oversized file → the condensation path is never invoked", async () => {
    const dir = makeDir();
    fs.writeFileSync(path.join(dir, "scene_blocks", "alpha.md"), sceneFile("A."));
    await syncSceneIndex(dir);
    const { calls, runner } = makeRunner({
      tool: () => {
        fs.writeFileSync(path.join(dir, "scene_blocks", "beta.md"), sceneFile("Beta content."));
        return "created beta";
      },
    });
    const extractor = new SceneExtractor({
      dataDir: dir, config: {}, instanceId: "inst-1", llmRunner: runner, sceneMaxChars: 6000, sceneCondenseTargetChars: 2500,
    });

    const result = await extractor.extract(MEMORIES);

    expect(calls.condense).toHaveLength(0);
    expect(result.scenesCondensed).toBe(0);
  });

  it("sceneMaxChars unset or 0 → governance off, oversized files are left alone", async () => {
    for (const sceneMaxChars of [undefined, 0]) {
      const dir = makeDir();
      const oversized = sceneFile(X(20_000));
      fs.writeFileSync(path.join(dir, "scene_blocks", "alpha.md"), oversized);
      await syncSceneIndex(dir);
      const { calls, runner } = makeRunner();
      const extractor = new SceneExtractor({
        dataDir: dir, config: {}, instanceId: "inst-1", llmRunner: runner, sceneMaxChars, sceneCondenseTargetChars: 2500,
      });

      const result = await extractor.extract(MEMORIES);

      expect(calls.condense).toHaveLength(0);
      expect(read(dir, "alpha.md")).toBe(oversized);
      expect(result.scenesCondensed).toBe(0);
      metricCalls.length = 0;
    }
  });

  it("a failed extraction (tool LLM throws) never reaches condensation", async () => {
    const dir = makeDir();
    const oversized = sceneFile(X(7000));
    fs.writeFileSync(path.join(dir, "scene_blocks", "alpha.md"), oversized);
    await syncSceneIndex(dir);
    const { calls, runner } = makeRunner({
      tool: () => {
        throw new Error("tool loop timed out");
      },
      condense: () => "should not be called",
    });
    const extractor = new SceneExtractor({
      dataDir: dir, config: {}, instanceId: "inst-1", llmRunner: runner, sceneMaxChars: 6000, sceneCondenseTargetChars: 2500,
    });

    const result = await extractor.extract(MEMORIES);

    expect(result.success).toBe(false);
    expect(calls.condense).toHaveLength(0);
    expect(read(dir, "alpha.md")).toBe(oversized);
  });
});
