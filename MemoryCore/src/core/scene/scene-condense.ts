/**
 * Scene size governance (2026-11-29 L2 chunking, D6).
 *
 * A scene block whose body (file content minus META) exceeds
 * `persona.sceneMaxChars` is condensed by ONE text-only LLM call: the body is
 * sent without tools (`enableTools: false`, so a StandaloneLLMRunner also
 * allows the fallback endpoint) and the answer becomes the new body, with the
 * META header kept byte-for-byte.
 *
 * Why: the prompt asks for ≤1500 characters per block, but live blocks had
 * grown to 42.8k. One `read` of that file added 43k context tokens to the L2 tool
 * loop and the whole-file `write` back could not finish — the extraction never
 * completed. Condensation is a deterministic ceiling behind the prompt.
 *
 * Never destroys content: any failure (LLM error, empty output, META marker in
 * the output, not shorter, still over the limit, soft-delete marker) keeps the
 * original file. The caller owns the I/O — this module only reads what it is
 * given and returns the content to write.
 */

import { parseSceneBlock } from "./scene-format.js";
import { buildSceneCondensationPrompt } from "../prompts/scene-condensation.js";
import type { LLMRunParams, Logger } from "../types.js";

const TAG = "[memory-tdai] [scene-condense]";

/** Per-call LLM budget. A condensation is one plain completion, no tool loop. */
export const SCENE_CONDENSE_TIMEOUT_MS = 180_000;
/** Condensations per extraction run, largest body first — bounds the run's extra wall-clock. */
export const SCENE_CONDENSE_MAX_FILES_PER_RUN = 3;

export interface SceneFileLike {
  filename: string;
  /** Full file content including the META header. */
  raw: string;
}

export interface OversizedScene extends SceneFileLike {
  /** Body length in characters (META excluded). */
  bodyChars: number;
}

/**
 * Oversized files, largest body first, at most `maxFiles`.
 * `maxChars <= 0` turns the feature off.
 */
export function selectOversizedScenes(files: SceneFileLike[], maxChars: number, maxFiles: number): OversizedScene[] {
  if (!(maxChars > 0) || !(maxFiles > 0)) return [];
  const oversized: OversizedScene[] = [];
  for (const file of files) {
    const bodyChars = parseSceneBlock(file.raw, file.filename).content.length;
    if (bodyChars > maxChars) oversized.push({ ...file, bodyChars });
  }
  oversized.sort((a, b) => b.bodyChars - a.bodyChars);
  return oversized.slice(0, Math.floor(maxFiles));
}

/** Why a condensed body was rejected. */
export type CondenseRejection = "empty" | "delete_marker" | "meta_in_output" | "not_shorter" | "still_oversized";

/**
 * Validate a condensed body against the original. Returns the rejection reason,
 * or null when the body may replace the original.
 */
export function validateCondensedBody(original: string, candidate: string, maxChars: number): CondenseRejection | null {
  const body = candidate.trim();
  if (body.length === 0) return "empty";
  // The next cleanup pass deletes a file whose whole content is this marker.
  if (body === "[DELETED]") return "delete_marker";
  // The model was asked for the body only; a META marker means we cannot tell
  // whether the header it carried is the original one.
  if (body.includes("-----META-START-----") || body.includes("-----META-END-----")) return "meta_in_output";
  if (body.length >= original.length) return "not_shorter";
  if (body.length > maxChars) return "still_oversized";
  return null;
}

export type CondenseOutcome =
  | { filename: string; action: "condensed"; beforeChars: number; afterChars: number; content: string }
  | { filename: string; action: "kept"; reason: CondenseRejection; beforeChars: number; afterChars: number }
  | { filename: string; action: "failed"; reason: string; beforeChars: number; afterChars: number };

/**
 * Byte-for-byte META preservation (2026-11-30 review Minor): the condensed file
 * keeps `raw` up to the body's first character — the header, every line in it
 * (including ones the machine never writes) and the separator whitespace — and
 * replaces only the body. A parse→format round-trip would re-serialize the
 * header and silently normalize hand-edited files. Returns null when the file
 * carries no META header (nothing is added).
 */
function sceneBodyStartIndex(raw: string): number | null {
  const startIdx = raw.indexOf("-----META-START-----");
  const endIdx = raw.indexOf("-----META-END-----");
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) return null;
  let idx = endIdx + "-----META-END-----".length;
  while (idx < raw.length && /\s/.test(raw[idx]!)) idx += 1;
  return idx;
}

export interface CondenseSceneFileOptions {
  /** Hard body limit (persona.sceneMaxChars). */
  maxChars: number;
  /** Desired body size (persona.sceneCondenseTargetChars). */
  targetChars: number;
  /** The LLM runner's `run`. Called once, text-only. */
  llm: (params: LLMRunParams) => Promise<string>;
  /** Default SCENE_CONDENSE_TIMEOUT_MS. */
  timeoutMs?: number;
  /** langfuse trace fields for the call (buildTraceParams). */
  traceParams?: Pick<LLMRunParams, "traceName" | "userId" | "sessionId" | "tags">;
  logger?: Logger;
}

/**
 * Condense one scene file. Never throws: a failed call is reported as
 * `action: "failed"`, an invalid answer as `action: "kept"`.
 */
export async function condenseSceneFile(file: SceneFileLike, opts: CondenseSceneFileOptions): Promise<CondenseOutcome> {
  const block = parseSceneBlock(file.raw, file.filename);
  const beforeChars = block.content.length;
  const kept = (reason: CondenseRejection): CondenseOutcome => ({ filename: file.filename, action: "kept", reason, beforeChars, afterChars: beforeChars });

  try {
    const bodyStart = sceneBodyStartIndex(file.raw);
    const { systemPrompt, userPrompt } = buildSceneCondensationPrompt({
      body: block.content,
      summary: block.meta.summary,
      targetChars: opts.targetChars,
      maxChars: opts.maxChars,
    });
    const output = await opts.llm({
      systemPrompt,
      prompt: userPrompt,
      taskId: `scene-condense-${Date.now()}`,
      timeoutMs: opts.timeoutMs ?? SCENE_CONDENSE_TIMEOUT_MS,
      // No tools: this is a plain completion. It also lifts the tool-run
      // restriction on the fallback endpoint (StandaloneLLMRunner F1 gate).
      enableTools: false,
      ...opts.traceParams,
    });
    const candidate = stripCodeFence(output ?? "").trim();
    const rejection = validateCondensedBody(block.content, candidate, opts.maxChars);
    // Structural log only — no filename, no content.
    if (rejection) {
      opts.logger?.warn(`${TAG} condensation rejected (${rejection}): ${beforeChars} → ${candidate.length} chars; original kept`);
      return kept(rejection);
    }
    return {
      filename: file.filename,
      action: "condensed",
      beforeChars,
      afterChars: candidate.length,
      // Everything before the body stays byte-for-byte; a file that never had
      // a META header gets none added.
      content: bodyStart === null ? candidate : file.raw.slice(0, bodyStart) + candidate,
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    opts.logger?.warn(`${TAG} condensation failed: ${reason}; original kept`);
    return { filename: file.filename, action: "failed", reason, beforeChars, afterChars: beforeChars };
  }
}

/** Drop a markdown code fence the model wrapped around the whole body. */
function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  const match = trimmed.match(/^```[a-zA-Z]*[ \t]*\r?\n([\s\S]*?)\r?\n?```$/);
  return match ? match[1]! : trimmed;
}
