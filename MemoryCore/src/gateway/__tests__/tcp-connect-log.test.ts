/**
 * `[skill-perf] tcp.connect` keepalive 诊断日志门控钉（2026-12-03）：
 *   - 默认（未设 TDAI_DEBUG_TCP_CONNECT）不注册 socket connection 监听器，零日志输出——
 *     避免宿主 `/health` 短连接每分钟/每 8s 刷一条 tcp.connect 噪声（~0.9MB/天）；
 *   - 非 "1" 值（"" / "0" / "false" / "true"）同样保持关闭；
 *   - 显式设 TDAI_DEBUG_TCP_CONNECT=1 时注册监听器，按原格式输出 `[skill-perf] tcp.connect t=... src=...`。
 */
import { EventEmitter } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { attachTcpConnectLogger } from "../server.js";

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
