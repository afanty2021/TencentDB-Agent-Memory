/**
 * llm.fallback 配置装载钉（2026-11-28）：
 *   - yaml llm.fallback 解析（baseUrl+model 齐全才生效）；
 *   - env（TDAI_LLM_FALLBACK_*）优先于 yaml；
 *   - ${VAR} 插值（expandEnvVars 对整个 fileConfig 生效）；
 *   - splice：gateway 顶层 llm.fallback 带入 memory.llm.fallback；
 *   - 残缺配置 → 忽略 + stderr WARN 一次；无配置 → undefined 且零 WARN。
 *
 * harness 沿 multi-user.test.ts "multiUser config loading" 段的既定范式。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadGatewayConfig } from "../config.js";

const tmpRoots: string[] = [];
let stderrSpy: ReturnType<typeof vi.spyOn>;

function writeConfig(lines: string[]): string {
  const file = path.join(tmpRoots[0], "gateway.yaml");
  fs.writeFileSync(file, lines.join("\n"));
  vi.stubEnv("TDAI_GATEWAY_CONFIG", file);
  return file;
}

beforeEach(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tdai-llm-fb-cfg-"));
  tmpRoots.push(dir);
  // Empty JSON config → deterministic base, no host leakage.
  fs.writeFileSync(path.join(dir, "gateway-config.json"), "{}");
  vi.stubEnv("TDAI_GATEWAY_CONFIG", path.join(dir, "gateway-config.json"));
  vi.stubEnv("TDAI_DATA_DIR", path.join(dir, "data"));
  // Mute the console logger; config-load WARNs go to raw stderr — keep them
  // observable for assertions (same deal as the multi-user harness).
  vi.spyOn(console, "debug").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterAll(() => {
  for (const dir of tmpRoots) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup — leftover temp dirs must not fail the suite.
    }
  }
});

describe("llm.fallback config loading", () => {
  it("reads llm.fallback from yaml and splices it into memory.llm", () => {
    writeConfig([
      "llm:",
      '  baseUrl: "https://primary.example/v1"',
      '  apiKey: "primary-key"',
      '  model: "primary-model"',
      "  fallback:",
      '    baseUrl: "http://127.0.0.1:8001/v1"',
      '    apiKey: "fb-key"',
      '    model: "fb-model"',
    ]);
    const cfg = loadGatewayConfig();
    expect(cfg.llm.fallback).toEqual({
      baseUrl: "http://127.0.0.1:8001/v1",
      apiKey: "fb-key",
      model: "fb-model",
    });
    // The splice must carry the fallback endpoint — else the memory-side
    // runners (L1/L2/L3, skill) never see it.
    expect(cfg.memory.llm.fallback).toEqual(cfg.llm.fallback);
  });

  it("prefers TDAI_LLM_FALLBACK_* env over yaml", () => {
    writeConfig([
      "llm:",
      '  baseUrl: "https://primary.example/v1"',
      '  apiKey: "primary-key"',
      '  model: "primary-model"',
      "  fallback:",
      '    baseUrl: "http://127.0.0.1:8001/v1"',
      '    model: "yaml-model"',
    ]);
    vi.stubEnv("TDAI_LLM_FALLBACK_BASE_URL", "http://127.0.0.1:9999/v1");
    vi.stubEnv("TDAI_LLM_FALLBACK_MODEL", "env-model");
    const cfg = loadGatewayConfig();
    expect(cfg.llm.fallback).toEqual({
      baseUrl: "http://127.0.0.1:9999/v1",
      apiKey: "",
      model: "env-model",
    });
    expect(cfg.memory.llm.fallback).toEqual(cfg.llm.fallback);
  });

  it("expands ${VAR} in fallback apiKey from env", () => {
    writeConfig([
      "llm:",
      '  baseUrl: "https://primary.example/v1"',
      '  apiKey: "primary-key"',
      '  model: "primary-model"',
      "  fallback:",
      '    baseUrl: "http://127.0.0.1:8001/v1"',
      '    apiKey: "${TDAI_LLM_FB_KEY_TEST}"',
      '    model: "fb-model"',
    ]);
    vi.stubEnv("TDAI_LLM_FB_KEY_TEST", "interp-secret");
    expect(loadGatewayConfig().llm.fallback?.apiKey).toBe("interp-secret");
  });

  it("ignores an incomplete fallback (missing model) with a stderr WARN", () => {
    writeConfig([
      "llm:",
      '  baseUrl: "https://primary.example/v1"',
      '  apiKey: "primary-key"',
      '  model: "primary-model"',
      "  fallback:",
      '    baseUrl: "http://127.0.0.1:8001/v1"',
    ]);
    const cfg = loadGatewayConfig();
    expect(cfg.llm.fallback).toBeUndefined();
    expect(cfg.memory.llm.fallback).toBeUndefined();
    const warn = stderrSpy.mock.calls.find((call) => String(call[0]).includes("llm.fallback"));
    expect(warn).toBeTruthy();
  });

  it("defaults to no fallback and no WARN without any config", () => {
    const cfg = loadGatewayConfig();
    expect(cfg.llm.fallback).toBeUndefined();
    expect(cfg.memory.llm.fallback).toBeUndefined();
    const warned = stderrSpy.mock.calls.some((call) => String(call[0]).includes("llm.fallback"));
    expect(warned).toBe(false);
  });

  // 2026-11-29 review F5 / F1 / S2 / S5
  it("reads llm.fallback.timeoutMs / tools / freeCredit from yaml and splices them into memory.llm", () => {
    writeConfig([
      "llm:",
      '  baseUrl: "https://primary.example/v1"',
      '  apiKey: "primary-key"',
      '  model: "primary-model"',
      "  fallback:",
      '    baseUrl: "http://127.0.0.1:8001/v1"',
      '    model: "fb-model"',
      "    timeoutMs: 90000",
      "    tools: true",
      "    freeCredit: true",
    ]);
    const cfg = loadGatewayConfig();
    expect(cfg.llm.fallback).toEqual({
      baseUrl: "http://127.0.0.1:8001/v1",
      apiKey: "",
      model: "fb-model",
      timeoutMs: 90_000,
      tools: true,
      freeCredit: true,
    });
    expect(cfg.memory.llm.fallback).toEqual(cfg.llm.fallback);
  });

  it("fallback.tools stays unset unless written (= tool calls are never replayed on the fallback)", () => {
    writeConfig([
      "llm:",
      '  baseUrl: "https://primary.example/v1"',
      '  apiKey: "primary-key"',
      '  model: "primary-model"',
      "  fallback:",
      '    baseUrl: "http://127.0.0.1:8001/v1"',
      '    model: "fb-model"',
    ]);
    const cfg = loadGatewayConfig();
    expect(cfg.llm.fallback && "tools" in cfg.llm.fallback).toBe(false);
    expect(cfg.llm.fallback && "freeCredit" in cfg.llm.fallback).toBe(false);
  });
});

/**
 * llm.apiKey 环境名收敛钉（2026-12-02）：zai 钥与 Hermes 侧同名收敛到
 * `ZAI_API_KEY`（单一真源，主+lt-tutor 两 .env），`TDAI_LLM_API_KEY` 降为
 * deprecated 别名仍兼容——残留的旧名副本不至把 LLM 调用打挂。优先级：
 * ZAI_API_KEY > TDAI_LLM_API_KEY > yaml（含 ${VAR} 插值），env 恒压 yaml 的
 * 既有语义不变。
 */
describe("llm.apiKey env-name resolution (ZAI_API_KEY canonical)", () => {
  /** Explicit per-test env: stub what must exist, delete what must be absent; always restored. */
  function withEnv(vars: Record<string, string | undefined>, fn: () => void): void {
    const saved: Record<string, string | undefined> = {};
    for (const [key, value] of Object.entries(vars)) {
      saved[key] = process.env[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    try {
      fn();
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }

  it("prefers ZAI_API_KEY over the yaml apiKey", () => {
    writeConfig(["llm:", '  apiKey: "yaml-key"', '  model: "primary-model"']);
    withEnv({ ZAI_API_KEY: "zai-env-key", TDAI_LLM_API_KEY: undefined }, () => {
      expect(loadGatewayConfig().llm.apiKey).toBe("zai-env-key");
    });
  });

  it("ZAI_API_KEY wins over the deprecated TDAI_LLM_API_KEY alias", () => {
    writeConfig(["llm:", '  apiKey: "yaml-key"']);
    withEnv({ ZAI_API_KEY: "zai-env-key", TDAI_LLM_API_KEY: "legacy-env-key" }, () => {
      expect(loadGatewayConfig().llm.apiKey).toBe("zai-env-key");
    });
  });

  it("still honors the deprecated TDAI_LLM_API_KEY alias when ZAI_API_KEY is absent", () => {
    writeConfig(["llm:", '  apiKey: "yaml-key"']);
    withEnv({ ZAI_API_KEY: undefined, TDAI_LLM_API_KEY: "legacy-env-key" }, () => {
      expect(loadGatewayConfig().llm.apiKey).toBe("legacy-env-key");
    });
  });

  it("treats a whitespace-only ZAI_API_KEY as absent and falls through to the legacy alias", () => {
    // env() trims and maps "" → undefined, so a docker-compose/.env style empty
    // assignment (ZAI_API_KEY=) must never shadow the fallback chain.
    writeConfig(["llm:", '  apiKey: "yaml-key"']);
    withEnv({ ZAI_API_KEY: "   ", TDAI_LLM_API_KEY: "legacy-env-key" }, () => {
      expect(loadGatewayConfig().llm.apiKey).toBe("legacy-env-key");
    });
  });

  it("falls back to the yaml apiKey, ${VAR} interpolation included, when no env name is set", () => {
    writeConfig(["llm:", '  apiKey: "${TDAI_NAIL_YAML_KEY}"', '  model: "primary-model"']);
    withEnv({ ZAI_API_KEY: undefined, TDAI_LLM_API_KEY: undefined, TDAI_NAIL_YAML_KEY: "yaml-interp-key" }, () => {
      expect(loadGatewayConfig().llm.apiKey).toBe("yaml-interp-key");
    });
  });
});
