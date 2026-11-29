/**
 * Scene Condensation Prompt — text-only condensation of an oversized scene block.
 *
 * Scene size governance (2026-11-29 L2 chunking, D6): a scene body that outgrew
 * `persona.sceneMaxChars` is handed to the LLM once, without tools, with the
 * body only (never the META header). The output is validated by
 * `scene-condense.ts` and written back as the new body; anything suspicious is
 * discarded and the original file kept.
 */

export interface SceneCondensationPromptParams {
  /** Scene body (the file content minus META). */
  body: string;
  /** The scene's META summary — orientation only, never echoed. */
  summary: string;
  /** Desired body size in characters (persona.sceneCondenseTargetChars). */
  targetChars: number;
  /** Hard body limit in characters (persona.sceneMaxChars). */
  maxChars: number;
}

export interface SceneCondensationPromptResult {
  systemPrompt: string;
  userPrompt: string;
}

export function buildSceneCondensationPrompt(params: SceneCondensationPromptParams): SceneCondensationPromptResult {
  const { body, summary, targetChars, maxChars } = params;

  const systemPrompt = `你是记忆场景块的压缩编辑。你会收到一个场景文件的正文（不含 META 头），把它压缩成更短的版本，同时尽量保住对理解这个场景有价值的信息。

## 规则
1. **只输出压缩后的正文**：不要输出 META 头、代码围栏、解释或任何前后缀说明。你的全部输出会被原样写回文件正文。
2. **保留结构**：保留原有的章节标题（\`## ...\`）与章节顺序；某一节压缩后确实无内容可写时可以省略该节。
3. **保留什么**：稳定的特征、明确的偏好、可复用的经验/方法/判断依据、带时间或因果的关键事实、隐性信号、演变轨迹里的转折点、仍待确认的矛盾点。
4. **删掉什么**：重复表述、可合并的同类条目（合并成一条概括）、流水账式的过程细节、没有信息量的过渡句。合并时以概括代替罗列。
5. **不要新增**原文没有的事实，不要改写数字、日期、名称；拿不准就删掉那一条，而不是编一个。
6. **语言**：与原文相同的语言。

## 长度
- 目标：不超过 ${targetChars} 个字符。
- 硬上限：${maxChars} 个字符。超过硬上限的输出会被整体丢弃、原文件保持不变。`;

  const userPrompt = `场景摘要（只供你理解主题，不要输出它）：${summary || "(无)"}

场景正文（${body.length} 字符）：
<scene_body>
${body}
</scene_body>

请输出压缩后的正文（目标不超过 ${targetChars} 字符，硬上限 ${maxChars} 字符），直接从第一个章节标题开始。`;

  return { systemPrompt, userPrompt };
}
