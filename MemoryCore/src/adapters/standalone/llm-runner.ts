/**
 * StandaloneLLMRunner — powered by Vercel AI SDK (`ai` + `@ai-sdk/openai`).
 *
 * This runner does NOT depend on OpenClaw's `runEmbeddedPiAgent`. It is designed
 * for the Hermes Gateway scenario where TDAI runs as an independent Node.js sidecar
 * without the OpenClaw host.
 *
 * Capabilities:
 * - `enableTools: false`: pure text output (L1 extraction, L1 dedup)
 * - `enableTools: true`: automatic tool-call loop with local file operations
 *   (L2 scene, L3 persona) via AI SDK's `maxSteps`
 *
 * Tool sandbox:
 *   When tools are enabled, three basic file operations are exposed:
 *   `read`, `write`, `edit` — aligned with OpenClaw host tool names.
 *   All file paths are resolved relative to `workspaceDir`, enforcing sandbox boundaries.
 */

import fsPromises from "node:fs/promises";
import path from "node:path";
import { generateText, streamText, tool, stepCountIs, jsonSchema } from "ai";
import { createOpenAI } from "@ai-sdk/openai";
import { report } from "../../core/report/reporter.js";
import { attachFallbackFailure, classifyLlmFailure } from "../../core/llm-failure.js";
import type {
  LLMRunner,
  LLMRunParams,
  LLMRunnerFactory,
  LLMRunnerCreateOptions,
  Logger,
} from "../../core/types.js";
import type { LLMUsage } from "../../core/report/metric-tracking-runner.js";

const TAG = "[memory-tdai] [standalone-runner]";

// Max iterations in the tool-call loop to prevent infinite loops
const MAX_TOOL_ITERATIONS = 20;

// ============================
// experimental_telemetry.metadata 组装
// ============================

/**
 * 组装传给 Vercel AI SDK 的 experimental_telemetry.metadata。
 *
 * 字段策略：
 *   - instanceId  : 始终写入（未传时降级为 "unknown"）
 *   - traceName   : 存在时 → 写入 langfuseTraceName + langfuseUpdateParent=true
 *                  （让 Langfuse 用业务语义命名 trace，覆盖默认的 Unnamed）
 *   - tags        : 非空数组才写入（避免空 tag 污染 Langfuse 索引）
 *   - sessionId   : 非空字符串才写入（Langfuse UI 顶级筛选字段）
 *   - userId      : 非空字符串才写入（Langfuse UI 顶级筛选字段）
 *
 * 未传对应字段时，metadata 里也不出现该键 —— 保持与旧行为完全一致。
 */
function buildTelemetryMetadata(params: LLMRunParams): Record<string, unknown> {
  const meta: Record<string, unknown> = {
    instanceId: params.instanceId ?? "unknown",
  };
  if (params.traceName) {
    meta.langfuseTraceName = params.traceName;
    // langfuseUpdateParent=true 让子 span 的 name/attrs 传播到 Langfuse trace 根
    meta.langfuseUpdateParent = true;
  }
  if (Array.isArray(params.tags) && params.tags.length > 0) {
    meta.tags = params.tags;
  }
  if (typeof params.sessionId === "string" && params.sessionId.length > 0) {
    meta.sessionId = params.sessionId;
  }
  if (typeof params.userId === "string" && params.userId.length > 0) {
    meta.userId = params.userId;
  }
  return meta;
}

// ============================
// Configuration
// ============================

/**
 * llm.fallback —— 主端点传输失败（限速/5xx/网络/超时）时的一次性回落端点
 * （2026-11-28，仿 Hermes fallback_providers 机制；LKEAP 限速丢档战役）。
 */
export interface StandaloneLLMFallbackConfig {
  /** OpenAI 兼容 API base URL（如 "http://127.0.0.1:8001/v1"）。 */
  baseUrl: string;
  /** 备用端点 API key。 */
  apiKey?: string;
  /** 备用模型名。 */
  model: string;
  /** 该次回落请求的超时毫秒数；缺省继承主端点 timeoutMs。 */
  timeoutMs?: number;
  /**
   * 带工具的调用（L2 场景抽取 / L3 画像 / skill 审阅）是否允许回落。
   * 缺省 false：工具调用整轮不在回落端点上重放。
   *
   * 为什么缺省关（2026-11-29 评审 K1）：回落后整轮从头重放——主端点可能已做过
   * 部分写入；且回落模型在大提示下曾 3/3 只用纯文本作答、零工具调用，调用方却
   * 按成功处理。工具轮失败时让主端点错误直接上抛，调用方走「失败但不丢资格」。
   */
  tools?: boolean;
  /** 回落端点的用量是否不计 credit（自建本地端点）；缺省 false。 */
  freeCredit?: boolean;
}

export interface StandaloneLLMConfig {
  /** OpenAI-compatible API base URL (e.g. "https://api.openai.com/v1"). */
  baseUrl: string;
  /** API key for authentication. */
  apiKey: string;
  /** Default model name (e.g. "gpt-4o"). */
  model: string;
  /** Default max output tokens. */
  maxTokens?: number;
  /** Request timeout in milliseconds (default: 120_000). */
  timeoutMs?: number;
  /**
   * LLM 访问模式（gateway 层解释；runner 拿到的是已解析后的 baseUrl/apiKey）：
   *   - "openai": 直连通用 OpenAI 兼容服务（默认，向后兼容）
   *   - "proxy":  走 context_proxy，运行时会自动把 baseUrl 拼成
   *               `${baseUrl}/proxy/<instanceId>/v1`，apiKey 用 metadata.systemUser.memory.userKey
   */
  provider?: "openai" | "proxy";
  /** provider=proxy 时的可选配置。 */
  proxy?: {
    /** 是否用 memory systemUser.userKey 作为 Authorization（默认 true）。 */
    useMemorySystemUserKey?: boolean;
  };
  /**
   * 是否用流式请求(streamText)调用上游。默认 false(generateText 非流式)。
   * 个别 OpenAI 兼容上游只接受流式请求时置 true。
   *
   * ⚠️ 仅 StandaloneLLMRunner(含 gateway/local/knowledge-ingest)路径生效;
   * OpenClaw host runner 不使用此 runner,该开关被忽略。不会把增量 token
   * 透传给调用方,只是"以流式协议请求上游后等待完整文本"的兼容层。
   */
  stream?: boolean;
  /** 备用端点；主端点调用抛错时对同一请求重试一次。未配置 = 行为不变。 */
  fallback?: StandaloneLLMFallbackConfig;
}

// ============================
// Sandboxed tool execution helpers
// ============================

export function resolveSandboxedPath(workspaceDir: string, relativePath: string): string | null {
  const root = path.resolve(workspaceDir);
  const resolved = path.resolve(root, relativePath);
  // Boundary must include the trailing separator: a plain prefix check admits
  // sibling directories sharing the root's name as a prefix
  // (`../scene_blocks_x/f.md` resolved to `<parent>/scene_blocks_x/f.md`,
  // which starts with `<parent>/scene_blocks`). The workspace dir itself stays
  // allowed — reads on it fail with EISDIR, which is fs behavior, not escape.
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    return null;
  }
  return resolved;
}

// ============================
// Tool definitions (Vercel AI SDK `tool()` format)
// ============================

function createSandboxedTools(workspaceDir: string, logger?: Logger) {
  return {
    read: tool({
      description: "Read the contents of a file at the given relative path.",
      inputSchema: jsonSchema<{ path: string }>({
        type: "object",
        properties: {
          path: { type: "string", description: "Relative file path to read." },
        },
        required: ["path"],
      }),
      execute: (async (args: { path: string }) => {
        const resolved = resolveSandboxedPath(workspaceDir, args.path);
        if (!resolved) return JSON.stringify({ error: `Path "${args.path}" escapes workspace boundary.` });
        try {
          const content = await fsPromises.readFile(resolved, "utf-8");
          logger?.debug?.(`${TAG} read: "${args.path}" → ${content.length} chars`);
          return content;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          logger?.warn?.(`${TAG} read failed: ${msg}`);
          return JSON.stringify({ error: msg });
        }
      }) as any,
    }),

    write: tool({
      description: "Write content to a file at the given relative path. Creates or overwrites.",
      inputSchema: jsonSchema<{ path: string; content: string }>({
        type: "object",
        properties: {
          path: { type: "string", description: "Relative file path to write." },
          content: { type: "string", description: "Content to write." },
        },
        required: ["path", "content"],
      }),
      execute: (async (args: { path: string; content: string }) => {
        const resolved = resolveSandboxedPath(workspaceDir, args.path);
        if (!resolved) return JSON.stringify({ error: `Path "${args.path}" escapes workspace boundary.` });
        try {
          await fsPromises.mkdir(path.dirname(resolved), { recursive: true });
          await fsPromises.writeFile(resolved, args.content, "utf-8");
          logger?.debug?.(`${TAG} write: "${args.path}" → ${Buffer.byteLength(args.content, "utf8")} bytes`);
          return JSON.stringify({ success: true });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          logger?.warn?.(`${TAG} write failed: ${msg}`);
          return JSON.stringify({ error: msg });
        }
      }) as any,
    }),

    edit: tool({
      description: "Apply one or more text replacements to a file. Each edit replaces an exact substring.",
      inputSchema: jsonSchema<{ path: string; edits: Array<{ oldText: string; newText: string }> }>({
        type: "object",
        properties: {
          path: { type: "string", description: "Relative file path." },
          edits: {
            type: "array",
            description: "Array of replacements to apply sequentially.",
            items: {
              type: "object",
              properties: {
                oldText: { type: "string", description: "Exact string to find." },
                newText: { type: "string", description: "Replacement string." },
              },
              required: ["oldText", "newText"],
            },
          },
        },
        required: ["path", "edits"],
      }),
      execute: (async (args: { path: string; edits: Array<{ oldText: string; newText: string }> }) => {
        const resolved = resolveSandboxedPath(workspaceDir, args.path);
        if (!resolved) return JSON.stringify({ error: `Path "${args.path}" escapes workspace boundary.` });
        if (!args.edits || args.edits.length === 0) return JSON.stringify({ error: "edits array cannot be empty." });
        try {
          let content = await fsPromises.readFile(resolved, "utf-8");
          for (const edit of args.edits) {
            if (!edit.oldText) return JSON.stringify({ error: "oldText cannot be empty." });
            if (!content.includes(edit.oldText)) {
              return JSON.stringify({ error: `oldText not found in file "${args.path}": ${edit.oldText.slice(0, 80)}` });
            }
            // Pass a replacer function so `$&`, `$'`, "$`", `$1`, `$$` in newText are
            // inserted literally. A plain string replacement would expand them as
            // special patterns -- `$'` (matched substring's suffix) duplicates the rest
            // of the file on every edit, growing scene blocks exponentially.
            content = content.replace(edit.oldText, () => edit.newText);
          }
          await fsPromises.writeFile(resolved, content, "utf-8");
          logger?.debug?.(
            `${TAG} edit: "${args.path}" → ${args.edits.length} replacement(s), ${Buffer.byteLength(content, "utf8")} bytes`,
          );
          return JSON.stringify({ success: true });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          logger?.warn?.(`${TAG} edit failed: ${msg}`);
          return JSON.stringify({ error: msg });
        }
      }) as any,
    }),
  };
}

/** Read-only tool subset — currently empty.
 *
 * Historically returned `{ read: all.read }` so the AI SDK wouldn't reject
 * an empty tools object. In practice this caused weak models (e.g. small
 * Doubao endpoints) to hallucinate calls like `read({"path":"."})` during
 * pure-text tasks (L1 extraction), triggering EISDIR on the sandbox dir
 * and burning a turn on a useless tool call.
 *
 * Modern AI SDK (v6) accepts an undefined `tools` field, so the runner now
 * skips the `tools`/`stopWhen` parameters entirely when tools are disabled
 * — see `generateText` invocation below.
 */
function createReadOnlyTools(_workspaceDir: string, _logger?: Logger) {
  return {};
}

// ============================
// StandaloneLLMRunner
// ============================

export class StandaloneLLMRunner implements LLMRunner {
  private config: StandaloneLLMConfig;
  private model: string;
  private enableTools: boolean;
  private stream: boolean;
  private logger?: Logger;

  /**
   * Side-channel: 最近一次 run() 调用的 token usage。
   * 由 MetricTrackingRunner 装饰器读取，用于精确上报 credit。
   * 不改变 LLMRunner 接口签名。
   */
  lastUsage?: LLMUsage;
  /**
   * Side-channel: credit multiplier that applies to `lastUsage` (0 = the
   * output came from a fallback endpoint configured with freeCredit).
   * Undefined = default multiplier.
   */
  lastUsageMultiplier?: number;
  /** Per-run request log (structural fields only) — see loggingFetch(). */
  private requestLog: Array<Record<string, unknown>> = [];

  constructor(opts: {
    config: StandaloneLLMConfig;
    model?: string;
    enableTools?: boolean;
    stream?: boolean;
    logger?: Logger;
  }) {
    this.config = opts.config;
    this.model = opts.model ?? opts.config.model;
    this.enableTools = opts.enableTools ?? false;
    this.stream = opts.stream ?? opts.config.stream ?? false;
    this.logger = opts.logger;
  }

  async run(params: LLMRunParams): Promise<string> {
    const runStartMs = Date.now();
    const timeoutMs = params.timeoutMs ?? this.config.timeoutMs ?? 120_000;
    const maxTokens = params.maxTokens ?? this.config.maxTokens ?? 4096;
    const workspaceDir = params.workspaceDir ?? process.cwd();
    // Per-call overrides — when the caller supplies their own tools (e.g.
    // SkillExtractor's skill_list/skill_view/skill_manage), they trump the
    // runner-level enableTools default. This lets one runner instance
    // serve both pure-text L1 extraction and tool-driven skill review.
    const callerProvidedTools = params.tools && Object.keys(params.tools).length > 0;
    const effectiveEnableTools = params.enableTools ?? this.enableTools;
    const maxIterations = params.maxIterations ?? MAX_TOOL_ITERATIONS;

    this.logger?.debug?.(
      `${TAG} run() start: taskId=${params.taskId}, model=${this.model}, ` +
      `tools=${effectiveEnableTools}${callerProvidedTools ? "(caller)" : ""}, timeout=${timeoutMs}ms`,
    );

    // Create OpenAI-compatible provider via AI SDK. `.chat()` targets
    // /chat/completions (not the Responses API), which works with all
    // OpenAI-compatible backends (DeepSeek, Qwen, etc.).
    const provider = createOpenAI({
      baseURL: this.config.baseUrl,
      apiKey: this.config.apiKey,
      fetch: this.loggingFetch(params.taskId, "primary"),
    });

    // Select tools based on mode + storage
    // Service mode (COS): use storage-backed tools → LLM reads/writes via StorageAdapter
    // Standalone mode (local FS): use sandboxed FS tools → LLM reads/writes local files
    // enableTools=false: omit tools entirely so the model cannot hallucinate calls.
    // Caller-provided tools (params.tools) override the defaults — used by
    // SkillExtractor to inject domain-specific tools (skill_list, etc.).
    let tools: Record<string, unknown> | undefined;
    if (callerProvidedTools && effectiveEnableTools) {
      tools = params.tools;
      this.logger?.debug?.(`${TAG} Using caller-provided tools: [${Object.keys(tools!).join(", ")}]`);
    } else if (effectiveEnableTools && params.storage) {
      const { createStorageTools } = await import("./storage-tools.js");
      tools = createStorageTools(params.storage, params.storagePrefix ?? "", this.logger);
      this.logger?.debug?.(`${TAG} Using storage-backed tools (prefix="${params.storagePrefix ?? ""}")`);
    } else if (effectiveEnableTools) {
      tools = createSandboxedTools(workspaceDir, this.logger);
    } else {
      tools = undefined; // pure-text task — never expose any tool to the model
    }

    // Per-attempt invocation: build call params for one (provider, model) pair
    // and run generateText/streamText. Transport failure — including the AI
    // SDK's own internal retry exhausting ("Failed after N attempts") — throws
    // here; the fallback decision lives in run(), not in this helper.
    const attempt = async (
      activeProvider: ReturnType<typeof createOpenAI>,
      activeModel: string,
      attemptTimeoutMs: number,
    ) => {
      // H-11 Step 2: combine internal timeout with caller-provided abortSignal
      // (e.g. pipeline-worker lost its lock and wants the LLM call to bail out).
      // AbortSignal.any (Node 20+) aborts when ANY of the listed signals abort.
      // Fresh timeout per attempt — a fallback invocation gets its own budget.
      const timeoutSignal = AbortSignal.timeout(attemptTimeoutMs);
      const combinedSignal = params.abortSignal
        ? AbortSignal.any([timeoutSignal, params.abortSignal])
        : timeoutSignal;

      const callParams = {
        model: activeProvider.chat(activeModel),
        system: params.systemPrompt,
        prompt: params.prompt,
        // Only attach tools when actually enabled — passing an empty object
        // (or even a tools-only-with-`read`) makes some OpenAI-compatible
        // backends emit spurious tool calls on pure-text tasks.
        ...(tools && Object.keys(tools).length > 0
          ? { tools, stopWhen: stepCountIs(maxIterations) }
          : {}),
        maxOutputTokens: maxTokens,
        abortSignal: combinedSignal,
        experimental_telemetry: {
          isEnabled: true,
          functionId: params.taskId,
          metadata: buildTelemetryMetadata(params),
        },
      };

      // stream=true → streamText(给只吃流式的上游);否则 generateText。
      // 读 totalUsage 而不是单 step 的 usage —— tool-call 多 step 时后者只报最后一步,
      // 会漏掉前序工具调用请求的用量,导致 credit 计费偏低。
      // ai@6.0.164 的字段是 inputTokens/outputTokens/totalTokens。
      return this.stream
        ? (async () => {
            const streamResult = streamText(callParams);
            return {
              text: ((await streamResult.text) ?? "").trim(),
              usage: await streamResult.totalUsage,
              steps: await streamResult.steps,
            };
          })()
        : (async () => {
            const genResult = await generateText(callParams);
            return {
              text: (genResult.text ?? "").trim(),
              usage: genResult.totalUsage,
              steps: genResult.steps,
            };
          })();
    };

    // Fallback endpoint (2026-11-28: llm.fallback, mirroring the Hermes
    // fallback_providers mechanism). Incomplete fallback (missing baseUrl or
    // model) = not configured → legacy behavior, byte-identical. The provider
    // client is built lazily: createOpenAI does no I/O, and the endpoint is
    // only contacted when (and only when) the primary attempt throws.
    const fallbackConfig =
      this.config.fallback?.baseUrl && this.config.fallback?.model
        ? this.config.fallback
        : undefined;

    // K1 (2026-11-29 review): a tool-calling run is replayed from scratch on
    // the fallback — after the primary may already have written through its
    // tools — and the fallback answered in plain text on every real L2/L3
    // prompt so far. Tool runs therefore stay on the primary unless the
    // fallback explicitly opts in with `tools: true`.
    const toolsAttached = !!tools && Object.keys(tools).length > 0;
    const fallbackAllowed = !!fallbackConfig && (!toolsAttached || fallbackConfig.tools === true);

    this.requestLog = [];
    let result: Awaited<ReturnType<typeof attempt>>;
    let activeModel = this.model;
    let usedFallback = false;
    try {
      result = await attempt(provider, this.model, timeoutMs);
    } catch (err) {
      const primaryMs = Date.now() - runStartMs;
      const primaryErrMsg = err instanceof Error ? err.message : String(err);
      // Caller-requested cancellation is not a transport failure — never fall
      // back on it. Without a configured (and allowed) fallback this is the
      // legacy failure path, unchanged.
      if (params.abortSignal?.aborted || !fallbackAllowed) {
        if (fallbackConfig && !fallbackAllowed) {
          this.logger?.warn?.(
            `${TAG} llm-fallback: not used for a tool-calling run (fallback.tools is not true); ` +
              `primary error propagates after ${primaryMs}ms`,
          );
        }
        this.logger?.error(`${TAG} run() failed after ${primaryMs}ms: ${primaryErrMsg}`);

        if (params.instanceId) {
          report("llm_call", {
            taskId: params.taskId,
            provider: "standalone",
            model: this.model,
            inputLength: params.prompt.length,
            outputLength: 0,
            totalDurationMs: primaryMs,
            success: false,
            error: primaryErrMsg,
          });
        }

        throw err;
      }

      const primaryFailure = classifyLlmFailure(err);
      this.logger?.warn?.(
        `${TAG} llm-fallback: primary failed after ${primaryMs}ms: ${primaryErrMsg.slice(0, 200)} ` +
          `→ retrying on fallback model=${fallbackConfig.model}`,
      );
      if (params.instanceId) {
        report("llm_fallback", {
          taskId: params.taskId,
          primaryModel: this.model,
          fallbackModel: fallbackConfig.model,
          reason: primaryFailure.kind,
          httpStatus: primaryFailure.httpStatus ?? null,
          primaryMs,
        });
      }
      activeModel = fallbackConfig.model;
      const fallbackProvider = createOpenAI({
        baseURL: fallbackConfig.baseUrl,
        apiKey: fallbackConfig.apiKey ?? "",
        fetch: this.loggingFetch(params.taskId, "fallback"),
      });
      try {
        result = await attempt(
          fallbackProvider,
          fallbackConfig.model,
          fallbackConfig.timeoutMs ?? timeoutMs,
        );
      } catch (fallbackErr) {
        const fallbackErrMsg =
          fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
        attachFallbackFailure(err, classifyLlmFailure(fallbackErr));
        // Aborted mid-fallback: the cancellation, not the stale primary error,
        // is the freshest cause — surface it.
        if (params.abortSignal?.aborted) {
          this.logger?.warn?.(
            `${TAG} llm-fallback: cancelled after ${Date.now() - runStartMs - primaryMs}ms on fallback model=${fallbackConfig.model}`,
          );
          throw fallbackErr;
        }
        const fallbackMs = Date.now() - runStartMs - primaryMs;
        this.logger?.error(
          `${TAG} llm-fallback failed after ${fallbackMs}ms: ${fallbackErrMsg.slice(0, 200)}; rethrowing primary error`,
        );
        const totalMs = Date.now() - runStartMs;
        this.logger?.error(`${TAG} run() failed after ${totalMs}ms: ${primaryErrMsg}`);

        if (params.instanceId) {
          report("llm_call", {
            taskId: params.taskId,
            provider: "standalone",
            model: this.model,
            inputLength: params.prompt.length,
            outputLength: 0,
            totalDurationMs: totalMs,
            success: false,
            error: primaryErrMsg,
          });
        }

        throw err;
      }
    }

    const totalMs = Date.now() - runStartMs;
    usedFallback = activeModel !== this.model;
    this.lastUsageMultiplier = usedFallback && fallbackConfig?.freeCredit ? 0 : undefined;

    // Per-request structural log (2026-11-29 review S3): request count and
    // per-request latency are what distinguish "the endpoint hangs" from "the
    // tool loop ran long" — neither was visible while K1/K3 were live.
    if (this.requestLog.length > 0) {
      this.logger?.debug?.(
        `${TAG} run() requests=${this.requestLog.length}${usedFallback ? " (incl. fallback)" : ""}: ` +
          this.requestLog.map((r) => JSON.stringify(r)).join(" "),
      );
    }

    // 暴露 token usage 到 side-channel（供 MetricTrackingRunner 读取）
    // AI SDK 用 inputTokens/outputTokens,我们的内部 LLMUsage 沿用旧命名
    // promptTokens/completionTokens 以匹配 MetricTrackingRunner。
    if (result.usage) {
      const promptTokens = result.usage.inputTokens ?? 0;
      const completionTokens = result.usage.outputTokens ?? 0;
      this.lastUsage = {
        promptTokens,
        completionTokens,
        totalTokens: result.usage.totalTokens ?? promptTokens + completionTokens,
      };
    } else {
      this.lastUsage = undefined;
    }

    this.logger?.debug?.(
      `${TAG} run() completed: ${totalMs}ms, steps=${result.steps.length}, output=${result.text.length} chars` +
        `${activeModel !== this.model ? ` (fallback model=${activeModel})` : ""}`,
    );

    // Log each step's activity (tool calls + text output)
    for (const step of result.steps) {
      const calls = step.toolCalls ?? [];
      const textLen = step.text?.length ?? 0;
      if (calls.length > 0) {
        const callSummary = calls.map((tc) =>
          `${tc.toolName}(${JSON.stringify(tc.input).slice(0, 120)})`,
        ).join(", ");
        this.logger?.debug?.(
          `${TAG} step[${step.stepNumber}] toolCalls: ${callSummary}`,
        );
      }
      if (textLen > 0) {
        this.logger?.debug?.(
          `${TAG} step[${step.stepNumber}] text: ${textLen} chars, finishReason=${step.finishReason}`,
        );
      }
      if (calls.length === 0 && textLen === 0) {
        this.logger?.debug?.(
          `${TAG} step[${step.stepNumber}] empty (no tools, no text), finishReason=${step.finishReason}`,
        );
      }
    }

    // Metric — model 报实际产出输出的端点（fallback 成功路径即 fallback model）。
    if (params.instanceId) {
      report("llm_call", {
        taskId: params.taskId,
        provider: "standalone",
        model: activeModel,
        inputLength: params.prompt.length,
        outputLength: result.text.length,
        totalDurationMs: totalMs,
        success: true,
        error: null,
      });
    }

    return result.text;
  }

  /**
   * `fetch` wrapper that records one structural line per upstream request:
   * endpoint tag, request index, elapsed ms, HTTP status and — for a JSON
   * (non-stream) success — finish_reason / tool-call count / token usage.
   * Never records prompt, output or header content.
   */
  private loggingFetch(taskId: string, endpoint: "primary" | "fallback") {
    let index = 0;
    return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const seq = ++index;
      const startedMs = Date.now();
      const entry: Record<string, unknown> = { taskId, endpoint, seq };
      let stream = false;
      try {
        stream = typeof init?.body === "string" && JSON.parse(init.body).stream === true;
      } catch { /* non-JSON body: treat as non-stream */ }
      try {
        const res = await fetch(input, init);
        entry.status = res.status;
        entry.ms = Date.now() - startedMs;
        if (res.ok && !stream) {
          try {
            const body = await res.clone().json() as {
              choices?: Array<{ finish_reason?: string | null; message?: { tool_calls?: unknown[]; reasoning_content?: string } }>;
              usage?: { prompt_tokens?: number; completion_tokens?: number };
            };
            entry.finish = body.choices?.[0]?.finish_reason ?? null;
            entry.toolCalls = body.choices?.[0]?.message?.tool_calls?.length ?? 0;
            entry.reasoningChars = body.choices?.[0]?.message?.reasoning_content?.length ?? 0;
            entry.tokens = body.usage
              ? { prompt: body.usage.prompt_tokens ?? null, completion: body.usage.completion_tokens ?? null }
              : null;
          } catch { /* body not JSON: status + timing are enough */ }
        }
        return res;
      } catch (err) {
        entry.ms = Date.now() - startedMs;
        entry.error = err instanceof Error ? err.name : "Error";
        throw err;
      } finally {
        this.requestLog.push(entry);
        this.logger?.debug?.(`${TAG} request ${JSON.stringify(entry)}`);
      }
    };
  }
}

// ============================
// StandaloneLLMRunnerFactory
// ============================

export interface StandaloneLLMRunnerFactoryOptions {
  /** LLM API configuration. */
  config: StandaloneLLMConfig;
  /** Logger instance. */
  logger?: Logger;
}

/**
 * Factory that creates StandaloneLLMRunner instances.
 *
 * Used by the Gateway and Hermes host adapters.
 */
export class StandaloneLLMRunnerFactory implements LLMRunnerFactory {
  private config: StandaloneLLMConfig;
  private logger?: Logger;

  constructor(opts: StandaloneLLMRunnerFactoryOptions) {
    this.config = opts.config;
    this.logger = opts.logger;
  }

  createRunner(opts?: LLMRunnerCreateOptions): LLMRunner {
    const enableTools = opts?.enableTools ?? false;
    const modelRef = opts?.modelRef;

    // Parse "provider/model" → just use the model part for OpenAI-compatible API
    let model = this.config.model;
    if (modelRef) {
      const slashIdx = modelRef.indexOf("/");
      model = slashIdx > 0 ? modelRef.slice(slashIdx + 1) : modelRef;
    }

    this.logger?.debug?.(
      `${TAG} Creating StandaloneLLMRunner: model=${model}, tools=${enableTools}`,
    );

    return new StandaloneLLMRunner({
      config: this.config,
      model,
      enableTools,
      logger: this.logger,
    });
  }
}
