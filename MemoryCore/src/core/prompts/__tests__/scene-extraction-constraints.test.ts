/**
 * L2 场景抽取 prompt 的体积约束钉（2026-11-29 L2 分块，D6）。
 *
 * live 实况：模型 read 了 4.3 万字符的场景文件（+43k tokens），随后整体 write 回写
 * 撞输出上限 / 被上游 ~300s 掐断——128 条 L1 四次尝试零消费。prompt 此前还
 * 「建议 read + write 整体重写」大文件。契约（code / chat 两个变体都要）：
 *   - 更新已有文件必须 edit；禁止 read 整个文件后 write 整体回写；
 *   - UPDATE 是合并改写，不是文末流水账追加；
 *   - 正文目标 1500 字符，硬上限 = 配置的 sceneMaxChars，超限会被系统压缩；
 *   - 不再出现「建议整体重写」类措辞。
 */
import { describe, expect, it } from "vitest";
import { buildSceneExtractionPrompt } from "../scene-extraction.js";

const BASE = {
  memoriesJson: "[]",
  sceneSummaries: "(无已有场景)",
  currentTimestamp: "2026-11-29T00:00:00.000Z",
  existingSceneFiles: [],
  maxScenes: 15,
};

describe.each(["chat", "code"] as const)("scene extraction prompt (%s) — size & update constraints", (promptMode) => {
  const system = (sceneMaxChars?: number) => buildSceneExtractionPrompt({ ...BASE, promptMode, sceneMaxChars }).systemPrompt;

  it("updating an existing file must use edit; a whole-file write after read is forbidden", () => {
    const s = system(6000);
    expect(s).toContain("更新已有场景文件必须使用 edit");
    expect(s).toContain("禁止 read 整个文件后再用 write 整体回写");
    expect(s.match(/禁止 read 整个文件后再用 write 整体回写/g)).toHaveLength(2); // rule + closing bullets
  });

  it("no longer recommends a whole-file rewrite", () => {
    const s = system(6000);
    expect(s).not.toContain("建议使用 **read** + **write** 整体重写");
    expect(s).not.toContain("整体重写该场景文件");
    expect(s).not.toContain("可使用 **write** 整体重写");
    expect(s).not.toContain("**write** 整体重写 或 **edit** 局部替换");
    expect(s).not.toContain("创建新文件或**整体重写**已有场景文件");
    expect(s).not.toContain("创建新文件或整体重写已有场景文件");
  });

  it("UPDATE is a merged rewrite, not a chronological append", () => {
    expect(system(6000)).toContain("合并改写");
    expect(system(6000)).toContain("不是在文末流水账式追加");
  });

  it("states the body target (1500) and the configured hard limit with the condensation consequence", () => {
    const s = system(6000);
    expect(s).toContain("目标 1500 字符");
    expect(s).toContain("硬上限 6000 字符");
    expect(s).toContain("自动压缩");
    // The opening constraint stays true to what the code will actually do.
    expect(system(0)).toContain("目标 1500 字符");
    expect(system(0)).not.toContain("自动压缩");
    expect(system(undefined)).not.toContain("硬上限");
  });

  it("the UPDATE walkthrough goes through edit only (no write-back step)", () => {
    const s = system(6000);
    // chat: worked example A; code: the UPDATE bullet of the strategy list.
    const from = promptMode === "chat" ? s.indexOf("示例 A") : s.indexOf("1. **UPDATE");
    const to = promptMode === "chat" ? s.indexOf("示例 B") : s.indexOf("2. **MERGE");
    expect(from).toBeGreaterThan(0);
    expect(to).toBeGreaterThan(from);
    const walkthrough = s.slice(from, to);
    expect(walkthrough).toContain("**edit**");
    expect(walkthrough).not.toContain("**write**");
    expect(walkthrough).not.toContain("整体重写");
  });
});
