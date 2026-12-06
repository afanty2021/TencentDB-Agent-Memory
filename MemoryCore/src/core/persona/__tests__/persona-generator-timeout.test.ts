/**
 * L3 画像生成的 LLM 超时预算钉（2026-12-06 日志巡检）。
 *
 * live 实况：PersonaGenerator 调 runner 时把 timeoutMs 写死 180_000，配置的 llm.timeoutMs
 * （live 600000，L1/L2 都在继承）管不到 L3。12-03 / 12-06 两轮在 180s 处被掐断、各白跑一轮
 * （主库画像自 11-30 未刷新），而 11-30 的成功样本跑了 126s——余量本就很薄。
 * 契约：PersonaGenerator 接受 timeoutMs 选项并原样交给 runner；装配点 createL3Runner 继承
 * cfg.llm.timeoutMs；未传时保持 180_000 缺省（直构方与脚本的行为不变）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../report/reporter.js", () => ({ report: () => {} }));
vi.mock("../../report/metric-tracking-l3-latency.js", () => ({ reportL3LatencyMetrics: () => {} }));

import { PersonaGenerator } from "../persona-generator.js";
import { syncSceneIndex } from "../../scene/scene-index.js";
import { CheckpointManager } from "../../../utils/checkpoint.js";
import { parseConfig } from "../../../config.js";
import { createL3Runner } from "../../../utils/pipeline-factory.js";
import type { LLMRunner } from "../../types.js";

type RunParams = Parameters<LLMRunner["run"]>[0];

function sceneFile(name: string, body: string): string {
  return `-----META-START-----\ncreated: 2026-01-01\nupdated: 2026-01-01\nsummary: ${name} summary\nheat: 5\n-----META-END-----\n\n${body}\n`;
}

const dirs: string[] = [];
async function makeDir(): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tdai-l3-timeout-"));
  fs.mkdirSync(path.join(dir, "scene_blocks"));
  fs.mkdirSync(path.join(dir, ".metadata"));
  fs.writeFileSync(path.join(dir, "scene_blocks", "alpha.md"), sceneFile("alpha", "Alpha content."));
  await syncSceneIndex(dir); // generation reads the index, not the files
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

/** 记下 runner 收到的参数后立刻失败：生成流程走到 LLM 调用即止，不依赖任何模型行为。 */
function capturingRunner(seen: RunParams[]): LLMRunner {
  return {
    run: async (p) => {
      seen.push(p);
      throw new Error("stop-after-capture");
    },
  };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("PersonaGenerator timeoutMs", () => {
  it("传了 timeoutMs → runner.run 收到同一个值", async () => {
    const dir = await makeDir();
    const seen: RunParams[] = [];
    const gen = new PersonaGenerator({ dataDir: dir, config: {}, llmRunner: capturingRunner(seen), timeoutMs: 600_000 });

    await gen.generateLocalPersona("test");

    expect(seen).toHaveLength(1);
    expect(seen[0].timeoutMs).toBe(600_000);
  });

  it("未传 → 保持 180_000 缺省（直构方与脚本的历史行为不变）", async () => {
    const dir = await makeDir();
    const seen: RunParams[] = [];
    const gen = new PersonaGenerator({ dataDir: dir, config: {}, llmRunner: capturingRunner(seen) });

    await gen.generateLocalPersona("test");

    expect(seen).toHaveLength(1);
    expect(seen[0].timeoutMs).toBe(180_000);
  });

  it.each([600_000, 180_000])("日志写的是生效预算 timeout=%ims，不是写死的旧常量", async (timeoutMs) => {
    const dir = await makeDir();
    const { lines, logger } = makeLogger();
    const seen: RunParams[] = [];
    const gen = new PersonaGenerator({ dataDir: dir, config: {}, logger, llmRunner: capturingRunner(seen), timeoutMs });

    await gen.generateLocalPersona("test");

    const calling = lines.debug.find((l) => l.includes("Calling LLM for persona.md generation"));
    expect(calling).toBeDefined();
    expect(calling).toContain(`timeout=${timeoutMs}ms`);
  });
});

describe("createL3Runner → PersonaGenerator 超时装配", () => {
  it.each([600_000, 321_000])("继承 cfg.llm.timeoutMs=%i（与 L2 SceneExtractor 同一口径）", async (timeoutMs) => {
    const dir = await makeDir();
    await new CheckpointManager(dir).setPersonaUpdateRequest("test"); // 触发条件 P1：必有生成
    const cfg = parseConfig({ llm: { timeoutMs } });
    const seen: RunParams[] = [];
    const runL3 = createL3Runner({
      pluginDataDir: dir,
      cfg,
      openclawConfig: {},
      logger: makeLogger().logger,
      llmRunner: capturingRunner(seen),
    });

    await runL3();

    expect(seen).toHaveLength(1);
    expect(seen[0].timeoutMs).toBe(timeoutMs);
  });
});
