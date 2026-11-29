/**
 * L3「正常返回但画像文件原样」钉（2026-11-29 评审 K1 / F1）。
 *
 * live 实况（11-29 09:05）：回落模型纯文本作答，persona.md 被原样重写 9551 字符，
 * 日志打 written、指标 success，3 个变更场景被记为「已并入」。
 * 契约：runner 返回后目标文件与跑前逐字节一致 ⇒ 本次生成按失败处理
 * （返回 false、不推进 last_persona_time、指标 success=false / no_file_changes）。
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
vi.mock("../../report/metric-tracking-l3-latency.js", () => ({ reportL3LatencyMetrics: () => {} }));

import { PersonaGenerator } from "../persona-generator.js";
import { syncSceneIndex } from "../../scene/scene-index.js";
import { CheckpointManager } from "../../../utils/checkpoint.js";

function sceneFile(name: string, body: string): string {
  return `-----META-START-----\ncreated: 2026-01-01\nupdated: 2026-01-01\nsummary: ${name} summary\nheat: 5\n-----META-END-----\n\n${body}\n`;
}

const dirs: string[] = [];
async function makeDir(): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tdai-l3-nochange-"));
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

const EXISTING = "# Persona\n\nExisting persona body.\n";

afterEach(() => {
  metricCalls.length = 0;
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("PersonaGenerator unchanged-file detection", () => {
  it("LLM returns text, persona.md byte-identical → generation treated as failed; checkpoint not advanced", async () => {
    const dir = await makeDir();
    fs.writeFileSync(path.join(dir, "persona.md"), EXISTING);
    const { lines, logger } = makeLogger();
    const gen = new PersonaGenerator({ dataDir: dir, config: {}, instanceId: "inst-1", logger, llmRunner: { run: async () => "已分析变化场景，无需修改。" } });

    const updated = await gen.generate("test");

    expect(updated).toBe(false);
    expect(fs.readFileSync(path.join(dir, "persona.md"), "utf-8")).toBe(EXISTING);
    expect((await new CheckpointManager(dir).read()).last_persona_time).toBe("");
    expect(lines.warn.some((w) => w.includes("returned without changing persona.md") && w.includes("1 changed scene(s) NOT incorporated"))).toBe(true);
    expect(metricCalls.find((m) => m.event === "l3_persona_generation")?.data).toMatchObject({ success: false, error: "no_file_changes" });
  });

  it("LLM rewrites persona.md → generation succeeds and the checkpoint advances", async () => {
    const dir = await makeDir();
    fs.writeFileSync(path.join(dir, "persona.md"), EXISTING);
    const gen = new PersonaGenerator({
      dataDir: dir,
      config: {},
      instanceId: "inst-1",
      logger: makeLogger().logger,
      llmRunner: {
        run: async (p) => {
          fs.writeFileSync(path.join(String(p.workspaceDir), "persona.md"), "# Persona\n\nUpdated body with the new scene.\n");
          return "ok";
        },
      },
    });

    const updated = await gen.generate("test");

    expect(updated).toBe(true);
    expect(fs.readFileSync(path.join(dir, "persona.md"), "utf-8")).toContain("Updated body with the new scene.");
    expect((await new CheckpointManager(dir).read()).last_persona_time).not.toBe("");
    expect(metricCalls.find((m) => m.event === "l3_persona_generation")?.data).toMatchObject({ success: true, error: null });
  });
});
