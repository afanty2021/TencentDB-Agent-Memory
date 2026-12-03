/**
 * `[skill-perf] tcp.connect` keepalive 诊断日志门控钉（2026-12-03）：
 *   - 默认（未设 TDAI_DEBUG_TCP_CONNECT）不注册 socket connection 监听器，零日志输出——
 *     避免宿主 `/health` 短连接（watchdog 每 ~10s 一探、每探新建连）刷一条 tcp.connect
 *     噪声（~0.9MB/天）；
 *   - 非 "1" 值（"" / "0" / "false" / "true"）同样保持关闭；
 *   - 显式设 TDAI_DEBUG_TCP_CONNECT=1 时注册监听器，按原格式输出 `[skill-perf] tcp.connect t=... src=...`。
 */
import { EventEmitter } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { attachTcpConnectLogger } from "../server.js";
import { startE2EGateway, stopE2EGateway } from "../chat-memory-e2e-helpers.js";

function makeStubServer() {
  const ee = new EventEmitter();
  return ee as unknown as Pick<http.Server, "on"> & EventEmitter;
}

describe("attachTcpConnectLogger", () => {
  it("is disabled by default and registers no connection listener", () => {
    const server = makeStubServer();
    const debug = vi.fn();

    const attached = attachTcpConnectLogger(server, { debug }, {});

    expect(attached).toBe(false);
    expect(server.listenerCount("connection")).toBe(0);
    server.emit("connection", { remoteAddress: "127.0.0.1", remotePort: 54321 });
    expect(debug).not.toHaveBeenCalled();
  });

  it.each(["", "0", "false", "true", "yes"])(
    "stays disabled when TDAI_DEBUG_TCP_CONNECT=%j",
    (val) => {
      const server = makeStubServer();
      const debug = vi.fn();

      const attached = attachTcpConnectLogger(server, { debug }, { TDAI_DEBUG_TCP_CONNECT: val });

      expect(attached).toBe(false);
      expect(server.listenerCount("connection")).toBe(0);
      server.emit("connection", { remoteAddress: "127.0.0.1", remotePort: 54321 });
      expect(debug).not.toHaveBeenCalled();
    },
  );

  it("attaches and emits tcp.connect debug log when TDAI_DEBUG_TCP_CONNECT=1", () => {
    const server = makeStubServer();
    const debug = vi.fn();

    const attached = attachTcpConnectLogger(server, { debug }, { TDAI_DEBUG_TCP_CONNECT: "1" });

    expect(attached).toBe(true);
    expect(server.listenerCount("connection")).toBe(1);
    server.emit("connection", { remoteAddress: "127.0.0.1", remotePort: 54321 });
    expect(debug).toHaveBeenCalledTimes(1);
    expect(debug.mock.calls[0][0]).toMatch(/^\[skill-perf\] tcp\.connect t=\d+ src=127\.0\.0\.1:54321$/);
  });

  it("falls back to ?:? when socket remote address/port are missing", () => {
    const server = makeStubServer();
    const debug = vi.fn();

    attachTcpConnectLogger(server, { debug }, { TDAI_DEBUG_TCP_CONNECT: "1" });
    server.emit("connection", {});

    expect(debug).toHaveBeenCalledTimes(1);
    expect(debug.mock.calls[0][0]).toMatch(/^\[skill-perf\] tcp\.connect t=\d+ src=\?:\?$/);
  });

  it("real http.Server emits zero tcp.connect logs by default and logs when enabled", async () => {
    for (const [envVal, expectedLogs] of [[undefined, 0], ["1", 1]] as const) {
      const srv = http.createServer((_req, res) => {
        res.writeHead(200);
        res.end("ok");
      });
      const debug = vi.fn();
      const env = envVal === undefined ? {} : { TDAI_DEBUG_TCP_CONNECT: envVal };
      attachTcpConnectLogger(srv, { debug }, env);

      await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
      const { port } = srv.address() as AddressInfo;
      try {
        const resp = await fetch(`http://127.0.0.1:${port}/health`, {
          headers: { Connection: "close" },
        });
        expect(resp.status).toBe(200);
        expect(debug).toHaveBeenCalledTimes(expectedLogs);
        if (expectedLogs === 1) {
          expect(debug.mock.calls[0][0]).toMatch(/^\[skill-perf\] tcp\.connect t=\d+ src=127\.0\.0\.1:\d+$/);
        }
      } finally {
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    }
  });
});

describe("TdaiGateway wiring", () => {
  // 变异钉：删掉 server.ts start() 里的 attachTcpConnectLogger(this.server, this.logger)
  // 调用点，本用例必红——helper 本体测试只能证明 helper 对，证明不了网关真接线；
  // 没有它，调用点被重构掉时门控会静默「失效为永不启用」。
  // 断言钉在 gateway 的 logger.debug 上（不走 stdout/console）：主 logger 的日志级别
  // 在测试配置下可能滤掉 DEBUG；listenerCount 也不可用——Node 的 http.Server 自带
  // 内部 connection 基线监听器，绝对计数随 Node 版本漂移。
  it("the gateway logger receives a tcp.connect debug on a real connection when TDAI_DEBUG_TCP_CONNECT=1", async () => {
    vi.stubEnv("TDAI_DEBUG_TCP_CONNECT", "1");
    const ctx = await startE2EGateway("tcpconnect-wiring");
    try {
      const logger = (ctx.gateway as unknown as { logger: { debug?: (...args: unknown[]) => void } }).logger;
      const dbg = vi.spyOn(logger, "debug");
      const resp = await fetch(`${ctx.baseUrl}/health`, { headers: { Connection: "close" } });
      expect(resp.status).toBe(200);
      const calls = dbg.mock.calls.filter((args) =>
        args.some((a) => String(a).includes("[skill-perf] tcp.connect")),
      );
      expect(calls.length).toBeGreaterThanOrEqual(1);
      expect(String(calls[0][0])).toMatch(/tcp\.connect t=\d+ src=127\.0\.0\.1:\d+/);
    } finally {
      vi.unstubAllEnvs();
      await stopE2EGateway();
    }
  });
});
