/**
 * One-shot scene condensation CLI（2026-11-29 L2 chunking，D7）。
 *
 * 契约：
 *   - `--list`：只扫描，不调 LLM、不写；
 *   - `--dry-run`：真调 LLM（一次彩排），零写入；
 *   - `--apply`：写回通过的压缩，META 原样保留，事后重同步场景索引；
 *   - `--scope` 限定一个隔离域；缺省扫描 store 根 + profiles/* 下所有域；
 *   - 校验不过 / LLM 抛错的文件原样保留；扫描后被别的写入方改过的文件不覆盖；
 *   - 输出只有结构字段（域、序号、前后字符数、结果、耗时），不带文件名和内容。
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildLlmFromGatewayConfig,
  discoverScopes,
  parseCondenseArgs,
  resolveCondenseSettings,
  runCondense,
  scopeDataDir,
  writeFileAtomic,
} from "../../scripts/condense-scenes/lib.js";
import { loadGatewayConfig } from "../../src/gateway/config.js";
import { readSceneIndex } from "../../src/core/scene/scene-index.js";
import { formatSceneBlock } from "../../src/core/scene/scene-format.js";
import type { LLMRunParams } from "../../src/core/types.js";

const META = { created: "2026-01-01", updated: "2026-01-01", summary: "s", heat: 3 };
const X = (n: number, ch = "x"): string => ch.repeat(n);
const DEFAULT_SCOPE = "team:default|agent:default";
const OTHER_SCOPE = "team:t1|agent:a1";

const tmpDirs: string[] = [];
function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tdai-condense-cli-"));
  tmpDirs.push(dir);
  return dir;
}
const scenePath = (root: string, scope: string, name: string) => path.join(scopeDataDir(root, scope), "scene_blocks", name);
function writeScene(root: string, scope: string, name: string, body: string): string {
  const file = scenePath(root, scope, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const content = formatSceneBlock(META, body);
  fs.writeFileSync(file, content);
  return content;
}
/** name → bytes for every .md under every scope (plus the index), to prove nothing moved. */
function digestTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out[path.relative(root, full)] = fs.readFileSync(full, "utf-8");
    }
  };
  walk(root);
  return out;
}

const SILENT = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

/** An OpenAI-compatible base URL on a local mock server. */
async function listen(server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  return `http://127.0.0.1:${address.port}/v1`;
}

function llmSpy(reply: (p: LLMRunParams, call: number) => string) {
  const calls: LLMRunParams[] = [];
  const llm = vi.fn(async (p: LLMRunParams) => {
    calls.push(p);
    return reply(p, calls.length);
  });
  return { llm, calls };
}

/** A store with an oversized file in the default scope and two in another scope. */
function seedStore(): string {
  const root = tmp();
  writeScene(root, DEFAULT_SCOPE, "small.md", "tiny");
  writeScene(root, DEFAULT_SCOPE, "big.md", X(9000, "a"));
  writeScene(root, OTHER_SCOPE, "mid.md", X(7000, "b"));
  writeScene(root, OTHER_SCOPE, "huge.md", X(12_000, "c"));
  return root;
}

afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe("parseCondenseArgs", () => {
  it("requires exactly one mode", () => {
    expect(() => parseCondenseArgs([])).toThrow(/exactly one of/);
    expect(() => parseCondenseArgs(["--dry-run", "--apply"])).toThrow(/exactly one of/);
    expect(parseCondenseArgs(["--list"]).mode).toBe("list");
  });

  it("parses every option", () => {
    expect(parseCondenseArgs([
      "--apply", "--config", "/x/tdai-gateway.yaml", "--data-dir", "/x/data", "--scope", DEFAULT_SCOPE,
      "--max-chars", "6000", "--target-chars", "2500", "--max-files", "4", "--json",
    ])).toEqual({
      mode: "apply", config: "/x/tdai-gateway.yaml", dataDir: "/x/data", scope: DEFAULT_SCOPE,
      maxChars: 6000, targetChars: 2500, maxFiles: 4, json: true,
    });
  });

  it("rejects unknown flags, dangling values and non-numeric numbers", () => {
    expect(() => parseCondenseArgs(["--apply", "--force"])).toThrow(/unknown argument/);
    expect(() => parseCondenseArgs(["--apply", "--scope"])).toThrow(/requires a value/);
    expect(() => parseCondenseArgs(["--apply", "--max-chars", "abc"])).toThrow(/must be a number/);
    expect(() => parseCondenseArgs(["--apply", "--max-files", "-1"])).toThrow(/must be >= 0/);
  });

  it("--help is a mode of its own", () => {
    expect(parseCondenseArgs(["--help"]).help).toBe(true);
  });
});

describe("scope layout", () => {
  it("maps a scope to the same directory the pipeline uses (encodeURIComponent under profiles/)", () => {
    expect(scopeDataDir("/d", "global")).toBe("/d");
    expect(scopeDataDir("/d", DEFAULT_SCOPE)).toBe(`/d/profiles/${encodeURIComponent(DEFAULT_SCOPE)}`);
  });

  it("discovers the default scope (when it has scene_blocks) and every profiles/* scope", async () => {
    const root = seedStore();
    writeScene(root, "team:only|agent:z", "o.md", "x");
    expect(await discoverScopes(root)).toEqual([DEFAULT_SCOPE, OTHER_SCOPE, "team:only|agent:z"].sort());
    const empty = tmp();
    expect(await discoverScopes(empty)).toEqual([]);
  });
});

describe("runCondense", () => {
  it("--list: reports oversized files per scope, largest first, never calls the LLM, writes nothing", async () => {
    const root = seedStore();
    const before = digestTree(root);
    const { llm, calls } = llmSpy(() => "unused");

    const summary = await runCondense({ mode: "list", dataDir: root, maxChars: 6000, targetChars: 2500, maxFiles: 0, llm, logger: SILENT });

    expect(calls).toHaveLength(0);
    expect(digestTree(root)).toEqual(before);
    expect(summary).toMatchObject({ mode: "list", scopesScanned: 2, filesScanned: 4, oversized: 3, written: 0 });
    expect(summary.rows).toEqual([
      { scope: DEFAULT_SCOPE, index: 1, beforeChars: 9000, afterChars: 9000, outcome: "listed", durationMs: 0, written: false },
      { scope: OTHER_SCOPE, index: 1, beforeChars: 12_000, afterChars: 12_000, outcome: "listed", durationMs: 0, written: false },
      { scope: OTHER_SCOPE, index: 2, beforeChars: 7000, afterChars: 7000, outcome: "listed", durationMs: 0, written: false },
    ]);
  });

  it("--dry-run: a real rehearsal — the LLM is called per oversized file (each scope, largest first), and nothing is written", async () => {
    const root = seedStore();
    const before = digestTree(root);
    const { llm, calls } = llmSpy(() => "压缩后的正文。");

    const summary = await runCondense({ mode: "dry-run", dataDir: root, maxChars: 6000, targetChars: 2500, maxFiles: 0, llm, logger: SILENT });

    // Scopes in sorted order (default scope first), largest body first inside each.
    expect(calls.map((p) => ["a", "c", "b"].find((ch) => p.prompt.includes(ch.repeat(100))))).toEqual(["a", "c", "b"]);
    expect(calls.every((p) => p.enableTools === false)).toBe(true);
    expect(digestTree(root)).toEqual(before);
    expect(summary).toMatchObject({ oversized: 3, written: 0 });
    expect(summary.rows.map((r) => [r.scope, r.index, r.beforeChars, r.outcome, r.afterChars, r.written])).toEqual([
      [DEFAULT_SCOPE, 1, 9000, "condensed", 7, false],
      [OTHER_SCOPE, 1, 12_000, "condensed", 7, false],
      [OTHER_SCOPE, 2, 7000, "condensed", 7, false],
    ]);
  });

  it("--apply: writes the condensed bodies with META intact, leaves small files alone, re-syncs the scene index", async () => {
    const root = seedStore();
    const { llm } = llmSpy((_p, call) => `condensed ${call}`);

    const summary = await runCondense({ mode: "apply", dataDir: root, maxChars: 6000, targetChars: 2500, maxFiles: 0, llm, logger: SILENT });

    expect(summary.written).toBe(3);
    expect(fs.readFileSync(scenePath(root, DEFAULT_SCOPE, "big.md"), "utf-8")).toBe(formatSceneBlock(META, "condensed 1"));
    expect(fs.readFileSync(scenePath(root, OTHER_SCOPE, "huge.md"), "utf-8")).toBe(formatSceneBlock(META, "condensed 2"));
    expect(fs.readFileSync(scenePath(root, OTHER_SCOPE, "mid.md"), "utf-8")).toBe(formatSceneBlock(META, "condensed 3"));
    expect(fs.readFileSync(scenePath(root, DEFAULT_SCOPE, "small.md"), "utf-8")).toBe(formatSceneBlock(META, "tiny"));
    // Index re-synced per touched scope: same files, META-derived fields unchanged.
    expect((await readSceneIndex(scopeDataDir(root, DEFAULT_SCOPE))).map((e) => [e.filename, e.summary, e.heat])).toEqual([["big.md", "s", 3], ["small.md", "s", 3]]);
    expect((await readSceneIndex(scopeDataDir(root, OTHER_SCOPE))).map((e) => e.filename)).toEqual(["huge.md", "mid.md"]);
    // No temp files left behind.
    expect(fs.readdirSync(path.join(scopeDataDir(root, DEFAULT_SCOPE), "scene_blocks")).sort()).toEqual(["big.md", "small.md"]);
  });

  it("--scope narrows the run to one scope; other scopes are not even read", async () => {
    const root = seedStore();
    const other = digestTree(scopeDataDir(root, OTHER_SCOPE));
    const { llm, calls } = llmSpy(() => "short");

    const summary = await runCondense({ mode: "apply", dataDir: root, scope: DEFAULT_SCOPE, maxChars: 6000, targetChars: 2500, maxFiles: 0, llm, logger: SILENT });

    expect(calls).toHaveLength(1);
    expect(summary).toMatchObject({ scopesScanned: 1, filesScanned: 2, oversized: 1, written: 1 });
    expect(digestTree(scopeDataDir(root, OTHER_SCOPE))).toEqual(other);
  });

  it("an explicit --scope must name an existing scope directory (a typo is an error, not a silent no-op)", async () => {
    const root = seedStore();
    await expect(runCondense({ mode: "list", dataDir: root, scope: "team:nobody|agent:a1", maxChars: 6000, targetChars: 2500, maxFiles: 0, logger: SILENT }))
      .rejects.toThrow(/no scene_blocks directory for scope/);
    await expect(runCondense({ mode: "list", dataDir: root, scope: "not-a-scope", maxChars: 6000, targetChars: 2500, maxFiles: 0, logger: SILENT }))
      .rejects.toThrow(/invalid scope/);
  });

  it("maxFiles caps the run per scope, largest first; the rest are left for a later run", async () => {
    const root = seedStore();
    const { llm, calls } = llmSpy(() => "short");

    const summary = await runCondense({ mode: "apply", dataDir: root, maxChars: 6000, targetChars: 2500, maxFiles: 1, llm, logger: SILENT });

    expect(calls).toHaveLength(2); // one per scope
    expect(summary).toMatchObject({ oversized: 2, written: 2 });
    expect(fs.readFileSync(scenePath(root, OTHER_SCOPE, "huge.md"), "utf-8")).toBe(formatSceneBlock(META, "short"));
    expect(fs.readFileSync(scenePath(root, OTHER_SCOPE, "mid.md"), "utf-8")).toBe(formatSceneBlock(META, X(7000, "b")));
  });

  it("a rejected or failed condensation keeps the file byte-for-byte and is reported as such", async () => {
    const root = seedStore();
    const { llm, calls } = llmSpy((p) => {
      if (p.prompt.includes("c".repeat(100))) return X(12_000); // not shorter → rejected
      if (p.prompt.includes("a".repeat(100))) throw new Error("upstream 503");
      return "fine";
    });

    const summary = await runCondense({ mode: "apply", dataDir: root, maxChars: 6000, targetChars: 2500, maxFiles: 0, llm, logger: SILENT });

    expect(calls).toHaveLength(3);
    expect(fs.readFileSync(scenePath(root, OTHER_SCOPE, "huge.md"), "utf-8")).toBe(formatSceneBlock(META, X(12_000, "c")));
    expect(fs.readFileSync(scenePath(root, DEFAULT_SCOPE, "big.md"), "utf-8")).toBe(formatSceneBlock(META, X(9000, "a")));
    expect(fs.readFileSync(scenePath(root, OTHER_SCOPE, "mid.md"), "utf-8")).toBe(formatSceneBlock(META, "fine"));
    expect(summary.rows.map((r) => [r.beforeChars, r.outcome, r.reason ?? null, r.written])).toEqual([
      [9000, "failed", "upstream 503", false],
      [12_000, "kept", "not_shorter", false],
      [7000, "condensed", null, true],
    ]);
    expect(summary.written).toBe(1);
  });

  it("--apply never overwrites a file somebody else changed after the scan (gateway writing concurrently)", async () => {
    const root = seedStore();
    const changed = formatSceneBlock({ ...META, heat: 9 }, "written by a concurrent L2 run");
    const { llm } = llmSpy(() => {
      // The LLM call is in flight; meanwhile the live pipeline rewrites the file.
      fs.writeFileSync(scenePath(root, DEFAULT_SCOPE, "big.md"), changed);
      return "condensed";
    });

    const summary = await runCondense({ mode: "apply", dataDir: root, scope: DEFAULT_SCOPE, maxChars: 6000, targetChars: 2500, maxFiles: 0, llm, logger: SILENT });

    expect(summary.rows).toEqual([expect.objectContaining({ beforeChars: 9000, outcome: "changed_during_run", afterChars: 9000, written: false })]);
    expect(summary.written).toBe(0);
    expect(fs.readFileSync(scenePath(root, DEFAULT_SCOPE, "big.md"), "utf-8")).toBe(changed);
  });

  it("dry-run / apply without an LLM runner is a programming error", async () => {
    await expect(runCondense({ mode: "dry-run", dataDir: tmp(), maxChars: 6000, targetChars: 2500, maxFiles: 0 }))
      .rejects.toThrow(/requires an LLM runner/);
  });

  it("maxChars <= 0 selects nothing (governance off) and the index is not touched", async () => {
    const root = seedStore();
    const before = digestTree(root);
    const { llm, calls } = llmSpy(() => "short");
    const summary = await runCondense({ mode: "apply", dataDir: root, maxChars: 0, targetChars: 2500, maxFiles: 0, llm, logger: SILENT });
    expect(calls).toHaveLength(0);
    expect(summary.oversized).toBe(0);
    expect(digestTree(root)).toEqual(before);
  });

  it("--apply sweeps stale .condense-tmp-* residue but leaves a fresh (possibly concurrent) temp alone; --list never deletes", async () => {
    const root = seedStore();
    const stalePath = `${scenePath(root, DEFAULT_SCOPE, "big.md")}.condense-tmp-999999`;
    fs.writeFileSync(stalePath, "residue from a crashed run");
    const aged = new Date(Date.now() - 2 * 60_000);
    fs.utimesSync(stalePath, aged, aged);
    const freshPath = `${scenePath(root, DEFAULT_SCOPE, "small.md")}.condense-tmp-888888`;
    fs.writeFileSync(freshPath, "a concurrent run may be between write and rename");

    const { llm } = llmSpy(() => "condensed");
    await runCondense({ mode: "apply", dataDir: root, scope: DEFAULT_SCOPE, maxChars: 6000, targetChars: 2500, maxFiles: 0, llm, logger: SILENT });

    expect(fs.existsSync(stalePath)).toBe(false);
    expect(fs.existsSync(freshPath)).toBe(true);

    const listRoot = seedStore();
    const listStale = `${scenePath(listRoot, DEFAULT_SCOPE, "big.md")}.condense-tmp-999999`;
    fs.writeFileSync(listStale, "stale");
    fs.utimesSync(listStale, aged, aged);
    await runCondense({ mode: "list", dataDir: listRoot, scope: DEFAULT_SCOPE, maxChars: 6000, targetChars: 2500, maxFiles: 0, llm, logger: SILENT });
    expect(fs.existsSync(listStale)).toBe(true);
  });

  it("writeFileAtomic removes its temp file when the rename fails", async () => {
    const dir = tmp();
    // A directory where the file should be: write succeeds, rename cannot.
    fs.mkdirSync(path.join(dir, "out.md"));
    await expect(writeFileAtomic(path.join(dir, "out.md"), "body")).rejects.toThrow();
    // The only entry left is the obstruction itself — no .condense-tmp-* residue.
    expect(fs.readdirSync(dir)).toEqual(["out.md"]);
  });
});

describe("settings precedence", () => {
  const config = {
    data: { baseDir: "/from/config" },
    memory: { persona: { sceneMaxChars: 4321, sceneCondenseTargetChars: 1000 } },
  } as unknown as ReturnType<typeof loadGatewayConfig>;

  it("flag > gateway config > built-in default", () => {
    expect(resolveCondenseSettings(parseCondenseArgs(["--list"]), config)).toEqual({ dataDir: "/from/config", maxChars: 4321, targetChars: 1000 });
    expect(resolveCondenseSettings(parseCondenseArgs(["--list", "--data-dir", "/flag", "--max-chars", "10", "--target-chars", "5"]), config))
      .toEqual({ dataDir: "/flag", maxChars: 10, targetChars: 5 });
    const bare = { data: {}, memory: { persona: {} } } as unknown as ReturnType<typeof loadGatewayConfig>;
    expect(resolveCondenseSettings(parseCondenseArgs(["--list", "--data-dir", "/flag"]), bare)).toEqual({ dataDir: "/flag", maxChars: 6000, targetChars: 2500 });
  });
});

describe("LLM wiring from the gateway config", () => {
  function mockCompletion(reply: string) {
    const seen: Array<{ url: string; auth: string | undefined; body: Record<string, unknown> }> = [];
    const server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        seen.push({ url: req.url ?? "", auth: req.headers.authorization, body: JSON.parse(raw) });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "x", object: "chat.completion", created: 0, model: "m", choices: [{ index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
      });
    });
    return { seen, server };
  }

  it("builds a text-only StandaloneLLMRunner from the yaml: no tools sent, key + model from config", async () => {
    const { seen, server } = mockCompletion("压缩后的正文。");
    const baseUrl = await listen(server);
    const root = tmp();
    const yamlPath = path.join(root, "tdai-gateway-test.yaml");
    fs.writeFileSync(yamlPath, [
      `llm:`,
      `  baseUrl: ${baseUrl}`,
      `  apiKey: unit-test-key`,
      `  model: unit-test-model`,
      `memory:`,
      `  persona:`,
      `    sceneMaxChars: 6000`,
      `    sceneCondenseTargetChars: 2500`,
    ].join("\n"));
    vi.stubEnv("TDAI_GATEWAY_CONFIG", yamlPath);
    // The key name converged with the Hermes .env name (2026-12-02): a host shell that sourced
    // it would override the yaml's apiKey via env, fail this assertion AND print the real key in
    // the vitest diff. Pin the yaml as the only key source for this test.
    vi.stubEnv("ZAI_API_KEY", "");
    vi.stubEnv("TDAI_LLM_API_KEY", "");
    vi.stubEnv("TDAI_LLM_BASE_URL", "");
    vi.stubEnv("TDAI_LLM_MODEL", "");
    try {
      const config = loadGatewayConfig();
      const { llm, model } = buildLlmFromGatewayConfig(config, SILENT);
      expect(model).toBe("unit-test-model");
      writeScene(root, DEFAULT_SCOPE, "big.md", X(9000));
      const summary = await runCondense({ mode: "apply", dataDir: root, scope: DEFAULT_SCOPE, maxChars: 6000, targetChars: 2500, maxFiles: 0, llm, logger: SILENT });
      expect(summary.written).toBe(1);
      expect(fs.readFileSync(scenePath(root, DEFAULT_SCOPE, "big.md"), "utf-8")).toBe(formatSceneBlock(META, "压缩后的正文。"));
      expect(seen).toHaveLength(1);
      expect(seen[0]!.url).toBe("/v1/chat/completions");
      expect(seen[0]!.auth).toBe("Bearer unit-test-key");
      expect(seen[0]!.body.model).toBe("unit-test-model");
      // Text-only: no tool definitions reach the model.
      expect(seen[0]!.body.tools).toBeUndefined();
      const messages = seen[0]!.body.messages as Array<{ role: string; content: unknown }>;
      expect(messages[0]!.role).toBe("system");
      expect(String(messages[0]!.content)).toContain("只输出压缩后的正文");
    } finally {
      vi.unstubAllEnvs();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("CLI entry (subprocess)", () => {
  const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../scripts/condense-scenes/condense-scenes.ts");
  const tsx = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../node_modules/.bin/tsx");
  /** Host env minus the LLM key vars (canonical ZAI_API_KEY + deprecated TDAI_LLM_*): a shell
   *  exporting them would otherwise ride into the child, override --config, and send the host's
   *  real key upstream — same leak class the multi-user e2e suite scrubs at its child boundary. */
  const scrubbedEnv = (): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined) continue;
      if (key === "ZAI_API_KEY" || key.startsWith("TDAI_LLM_")) continue;
      env[key] = value;
    }
    return env;
  };
  const run = (args: string[], env: Record<string, string | undefined> = {}) =>
    spawnSync(tsx, [script, ...args], { encoding: "utf8", env: { ...scrubbedEnv(), ...env }, timeout: 60_000 });
  /** Async variant: the parent's event loop stays free to serve a mock endpoint. */
  const runAsync = (args: string[], env: Record<string, string | undefined> = {}) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(tsx, [script, ...args], { env: { ...scrubbedEnv(), ...env } });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
      child.on("error", reject);
      child.on("close", (status) => {
        clearTimeout(timer);
        resolve({ status, stdout, stderr });
      });
    });

  it("--help prints the usage and exits 0", () => {
    const result = run(["--help"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("--dry-run");
    expect(result.stdout).toContain("--apply");
  });

  it("--list scans a store without an LLM: structural rows only (no filenames, no content), exit 0", () => {
    const root = seedStore();
    const before = digestTree(root);
    const result = run(["--list", "--data-dir", root, "--max-chars", "6000"], { TDAI_GATEWAY_CONFIG: "" });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(DEFAULT_SCOPE);
    expect(result.stdout).toContain("9000");
    expect(result.stdout).toContain("12000");
    // Zero content, zero filenames.
    expect(result.stdout).not.toContain("big.md");
    expect(result.stdout).not.toContain("xxxx");
    expect(digestTree(root)).toEqual(before);
  });

  it("--json emits the summary as JSON", () => {
    const root = seedStore();
    const result = run(["--list", "--json", "--data-dir", root], { TDAI_GATEWAY_CONFIG: "" });
    expect(result.status).toBe(0);
    const summary = JSON.parse(result.stdout);
    expect(summary).toMatchObject({ mode: "list", scopesScanned: 2, oversized: 3, written: 0 });
    expect(summary.rows).toHaveLength(3);
  });

  it("bad arguments exit 2 with a message on stderr", () => {
    const result = run(["--apply", "--force"], { TDAI_GATEWAY_CONFIG: "" });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("unknown argument");
  });

  it("--list with maxChars 0 refuses instead of reporting 'nothing over the limit' — governance off must not read as a clean scan (2026-11-30 review Minor)", () => {
    const root = seedStore();
    const result = run(["--list", "--max-chars", "0", "--data-dir", root], { TDAI_GATEWAY_CONFIG: "" });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("governance is off");
  });

  it("--dry-run against a local mock endpoint rehearses end to end and writes nothing; exit 1 because one file is rejected", async () => {
    // Call order: default scope's file (9000) first, then the other scope (12000, 7000).
    // The first answer is not shorter than its input → that file is kept → exit 1.
    const replies = [X(9000), "short enough", "short enough"];
    let n = 0;
    const server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        const reply = replies[Math.min(n, replies.length - 1)];
        n += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "x", object: "chat.completion", created: 0, model: "m", choices: [{ index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
      });
    });
    const baseUrl = await listen(server);
    const root = seedStore();
    const before = digestTree(root);
    const yamlPath = path.join(tmp(), "tdai-gateway-test.yaml");
    fs.writeFileSync(yamlPath, `llm:\n  baseUrl: ${baseUrl}\n  apiKey: unit-test-key\n  model: unit-test-model\n`);
    try {
      const result = await runAsync(["--dry-run", "--config", yamlPath, "--data-dir", root, "--json"]);
      expect(result.stderr).not.toContain("unit-test-key");
      expect(result.status).toBe(1);
      const summary = JSON.parse(result.stdout);
      expect(summary.rows.map((r: { outcome: string }) => r.outcome)).toEqual(["kept", "condensed", "condensed"]);
      expect(n).toBe(3);
      expect(digestTree(root)).toEqual(before);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
