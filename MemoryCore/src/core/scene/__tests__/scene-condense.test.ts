/**
 * 场景体积治理（2026-11-29 L2 分块，D6）。
 *
 * live 实况：12 个场景文件里 4 个异常大（最大 4.3 万字符，prompt 只要求 1500）。
 * 模型一次 read 那个文件 = +43k 上下文 tokens，随后整文件 write 回写撞输出上限。
 * 契约：正文（去 META）> sceneMaxChars 的文件由一次纯文本 LLM 调用压缩；
 * 只换正文、META 原样保留；任何校验不过（空 / 带 META 标记 / 没变短 / 仍超限 /
 * 删除标记）或 LLM 抛错都保留原文件，绝不毁内容。
 */
import { describe, expect, it, vi } from "vitest";
import {
  SCENE_CONDENSE_MAX_FILES_PER_RUN,
  SCENE_CONDENSE_TIMEOUT_MS,
  condenseSceneFile,
  selectOversizedScenes,
  validateCondensedBody,
  type CondenseOutcome,
} from "../scene-condense.js";
import { buildSceneCondensationPrompt } from "../../prompts/scene-condensation.js";
import { formatMeta, formatSceneBlock, parseSceneBlock } from "../scene-format.js";
import type { LLMRunParams } from "../../types.js";

const META = { created: "2026-01-01T00:00:00.000Z", updated: "2026-02-02T00:00:00.000Z", summary: "alpha summary", heat: 7 };

function sceneFile(body: string): string {
  return formatSceneBlock(META, body);
}
const X = (n: number): string => "x".repeat(n);

/** Narrow a union the test just asserted to be the condensed variant. */
function asCondensed(outcome: CondenseOutcome) {
  if (outcome.action !== "condensed") throw new Error(`expected condensed, got ${outcome.action}`);
  return outcome;
}

function llmSpy(reply: string | (() => string)) {
  const calls: LLMRunParams[] = [];
  const llm = vi.fn(async (p: LLMRunParams) => {
    calls.push(p);
    return typeof reply === "function" ? reply() : reply;
  });
  return { llm, calls };
}

describe("selectOversizedScenes", () => {
  it("selects bodies over the limit (META excluded); a body exactly at the limit is not oversized", () => {
    const picked = selectOversizedScenes(
      [
        { filename: "small.md", raw: sceneFile("short") },
        { filename: "edge.md", raw: sceneFile(X(6000)) },
        { filename: "over.md", raw: sceneFile(X(6001)) },
      ],
      6000,
      3,
    );
    expect(picked.map((f) => f.filename)).toEqual(["over.md"]);
    expect(picked[0]!.bodyChars).toBe(6001);
  });

  it("largest body first, at most maxFiles", () => {
    const files = [
      { filename: "c.md", raw: sceneFile(X(7000)) },
      { filename: "a.md", raw: sceneFile(X(9000)) },
      { filename: "d.md", raw: sceneFile("tiny") },
      { filename: "b.md", raw: sceneFile(X(8000)) },
      { filename: "e.md", raw: sceneFile(X(6500)) },
    ];
    expect(selectOversizedScenes(files, 6000, 3).map((f) => [f.filename, f.bodyChars])).toEqual([
      ["a.md", 9000],
      ["b.md", 8000],
      ["c.md", 7000],
    ]);
    expect(selectOversizedScenes(files, 6000, SCENE_CONDENSE_MAX_FILES_PER_RUN)).toHaveLength(3);
  });

  it("maxChars <= 0 turns the feature off", () => {
    expect(selectOversizedScenes([{ filename: "a.md", raw: sceneFile(X(50_000)) }], 0, 3)).toEqual([]);
    expect(selectOversizedScenes([{ filename: "a.md", raw: sceneFile(X(50_000)) }], -1, 3)).toEqual([]);
  });
});

describe("validateCondensedBody", () => {
  const original = X(9000);

  it("accepts a shorter body within the limit", () => {
    expect(validateCondensedBody(original, X(2500), 6000)).toBeNull();
    expect(validateCondensedBody(original, X(6000), 6000)).toBeNull();
  });

  it("rejects an empty / whitespace-only body", () => {
    expect(validateCondensedBody(original, "", 6000)).toBe("empty");
    expect(validateCondensedBody(original, "  \n\t ", 6000)).toBe("empty");
  });

  it("rejects a body carrying a META marker (the model was asked for body only)", () => {
    expect(validateCondensedBody(original, "-----META-START-----\ncreated: x\n\nshort", 6000)).toBe("meta_in_output");
    expect(validateCondensedBody(original, "short\n-----META-END-----", 6000)).toBe("meta_in_output");
  });

  it("rejects a body that is not shorter than the original", () => {
    expect(validateCondensedBody(original, X(9000), 20_000)).toBe("not_shorter");
    expect(validateCondensedBody(original, X(9001), 20_000)).toBe("not_shorter");
  });

  it("rejects a body that still exceeds the limit", () => {
    expect(validateCondensedBody(original, X(6001), 6000)).toBe("still_oversized");
  });

  it("rejects the soft-delete marker — writing it would make the next cleanup delete the scene", () => {
    expect(validateCondensedBody(original, "[DELETED]", 6000)).toBe("delete_marker");
  });
});

describe("condenseSceneFile", () => {
  const file = { filename: "alpha.md", raw: sceneFile(X(9000)) };

  it("condenses: body = LLM output, META preserved byte-for-byte", async () => {
    const { llm } = llmSpy("## 核心\n压缩后的正文。");
    const outcome = await condenseSceneFile(file, { maxChars: 6000, targetChars: 2500, llm });

    expect(outcome).toEqual({
      filename: "alpha.md",
      action: "condensed",
      beforeChars: 9000,
      afterChars: "## 核心\n压缩后的正文。".length,
      content: sceneFile("## 核心\n压缩后的正文。"),
    });
    expect(asCondensed(outcome).content.startsWith(formatMeta(META))).toBe(true);
    expect(parseSceneBlock(asCondensed(outcome).content, "alpha.md").meta).toEqual(META);
  });

  it("calls the LLM text-only: enableTools=false, no tools / workspace, 180 s timeout, trace params passed through", async () => {
    const { llm, calls } = llmSpy("short");
    await condenseSceneFile(file, {
      maxChars: 6000,
      targetChars: 2500,
      llm,
      traceParams: { traceName: "memory.scene-condense", userId: "u1", sessionId: "s1", tags: ["team:t1"] },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      enableTools: false,
      timeoutMs: SCENE_CONDENSE_TIMEOUT_MS,
      traceName: "memory.scene-condense",
      userId: "u1",
      sessionId: "s1",
      tags: ["team:t1"],
    });
    expect(calls[0]!.tools).toBeUndefined();
    expect(calls[0]!.workspaceDir).toBeUndefined();
    expect(calls[0]!.storage).toBeUndefined();
    expect(SCENE_CONDENSE_TIMEOUT_MS).toBe(180_000);
  });

  it("feeds the body (not the META) and the limits to the prompt", async () => {
    const { llm, calls } = llmSpy("short");
    await condenseSceneFile(file, { maxChars: 6000, targetChars: 2500, llm });
    const expected = buildSceneCondensationPrompt({ body: X(9000), summary: META.summary, targetChars: 2500, maxChars: 6000 });
    expect(calls[0]!.systemPrompt).toBe(expected.systemPrompt);
    expect(calls[0]!.prompt).toBe(expected.userPrompt);
    expect(calls[0]!.prompt).toContain(X(9000));
    expect(calls[0]!.prompt).not.toContain("-----META-START-----");
    expect(calls[0]!.systemPrompt).not.toContain(X(9000));
  });

  it.each([
    ["empty output", "", "empty"],
    ["META marker in output", "short\n-----META-END-----", "meta_in_output"],
    ["not shorter", X(9000), "not_shorter"],
    ["still oversized", X(6500), "still_oversized"],
    ["soft-delete marker", "[DELETED]", "delete_marker"],
  ])("keeps the original when the LLM output is invalid (%s)", async (_label, reply, reason) => {
    const { llm } = llmSpy(reply);
    const outcome = await condenseSceneFile(file, { maxChars: 6000, targetChars: 2500, llm });
    expect(outcome).toEqual({ filename: "alpha.md", action: "kept", reason, beforeChars: 9000, afterChars: 9000 });
    expect("content" in outcome).toBe(false);
  });

  it("LLM throws → action=failed, the error never propagates", async () => {
    const { llm } = llmSpy(() => {
      throw new Error("upstream 503");
    });
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const outcome = await condenseSceneFile(file, { maxChars: 6000, targetChars: 2500, llm, logger });
    expect(outcome).toMatchObject({ action: "failed", beforeChars: 9000, afterChars: 9000 });
    expect(outcome.action === "failed" && outcome.reason).toContain("upstream 503");
    expect(logger.warn).toHaveBeenCalled();
  });

  it("strips a code-fence wrapper the model added around the body", async () => {
    const { llm } = llmSpy("```markdown\n## 核心\n正文\n```");
    const outcome = await condenseSceneFile(file, { maxChars: 6000, targetChars: 2500, llm });
    expect(asCondensed(outcome).content).toBe(sceneFile("## 核心\n正文"));
  });

  it("a file without a META header is condensed without adding one", async () => {
    const { llm } = llmSpy("short body");
    const outcome = await condenseSceneFile({ filename: "bare.md", raw: X(9000) }, { maxChars: 6000, targetChars: 2500, llm });
    expect(asCondensed(outcome).content).toBe("short body");
  });

  it("a hand-edited META header survives byte-for-byte: extra fields, multi-line summary, leading-zero heat (2026-11-30 review Minor)", async () => {
    // parse→format would re-serialize this header and silently normalize it away.
    const handHeader = [
      "-----META-START-----",
      "created: 2026-01-01T00:00:00.000Z",
      "updated: 2026-02-02T00:00:00.000Z",
      "summary: first line of a two-line summary",
      "  continued summary line",
      "heat: 007",
      "reviewer: hand-noted",
      "-----META-END-----",
    ].join("\n");
    const raw = `${handHeader}\n\n${X(9000)}`;
    const { llm } = llmSpy("short");

    const outcome = await condenseSceneFile({ filename: "hand.md", raw }, { maxChars: 6000, targetChars: 2500, llm });

    expect(asCondensed(outcome).content).toBe(`${handHeader}\n\nshort`);
    expect(parseSceneBlock(asCondensed(outcome).content, "hand.md").meta.heat).toBe(7);
  });

  it("the separator bytes between header and body are preserved too (CRLF files stay CRLF)", async () => {
    const header = ["-----META-START-----", "created: c", "updated: u", "summary: s", "heat: 3", "-----META-END-----"].join("\r\n");
    const raw = `${header}\r\n\r\n${X(9000)}`;
    const { llm } = llmSpy("short");

    const outcome = await condenseSceneFile({ filename: "crlf.md", raw }, { maxChars: 6000, targetChars: 2500, llm });

    expect(asCondensed(outcome).content).toBe(`${header}\r\n\r\nshort`);
  });
});
