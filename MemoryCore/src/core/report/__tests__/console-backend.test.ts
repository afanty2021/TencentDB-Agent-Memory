/**
 * ConsoleTraceMiddleware 健康探针静音钉（2026-12-02）：
 *   - GET /health 成功（<400）不记 REQUEST_START / REQUEST_END——宿主 Hermes 插件
 *     watchdog 每 ~10s 探一次，START+END 两行/探是 gateway.stdout.log 的体量大头
 *     （实测全窗 38.56 天中探针字节占约一半、近期切片 90%+、~2.4-3.3MB/天），
 *     淹掉真正的运行信号且该文件无轮转；
 *   - 失败照记：handler 抛错 → REQUEST_ERROR 且异常原样上抛；handler 自写 ≥400 →
 *     REQUEST_END 保留（探针失联时日志里要看得见；恰 400 这一档有独立用例钉住，
 *     防 `>=400` 退化为 `>400` 的变异）；
 *   - 非探针请求行为不变（其它路径 / 非 GET /health）：START + END 两条；
 *   - 注意：handleHealth 恒 200（degraded 写在 body 里），故 degraded 态同样静音——
 *     盯 degraded 应在 handleHealth 层打点，不靠探针日志。
 */
import type http from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConsoleTraceMiddleware } from "../console-backend.js";

function makeReq(method: string, url: string): http.IncomingMessage {
  return { method, url } as unknown as http.IncomingMessage;
}

function makeRes(): http.ServerResponse {
  return { statusCode: 200 } as unknown as http.ServerResponse;
}

let logSpy: ReturnType<typeof vi.spyOn>;
let errSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

const mw = new ConsoleTraceMiddleware();

describe("ConsoleTraceMiddleware health-probe quieting", () => {
  it("successful GET /health writes no request lines", async () => {
    await mw.wrapWithTrace(makeReq("GET", "/health"), makeRes(), async () => {});
    expect(logSpy).not.toHaveBeenCalled();
    expect(errSpy).not.toHaveBeenCalled();
  });

  it("a query string on /health is still a probe", async () => {
    await mw.wrapWithTrace(makeReq("GET", "/health?probe=1"), makeRes(), async () => {});
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("GET /health whose handler sets a failing status still logs REQUEST_END", async () => {
    const res = makeRes();
    await mw.wrapWithTrace(makeReq("GET", "/health"), res, async () => {
      res.statusCode = 503;
    });
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(logSpy.mock.calls[0][0]).toContain("REQUEST_END GET /health status=503");
  });

  it("GET /health with status exactly 400 is a failure (>=400 lower boundary)", async () => {
    const res = makeRes();
    await mw.wrapWithTrace(makeReq("GET", "/health"), res, async () => {
      res.statusCode = 400;
    });
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(logSpy.mock.calls[0][0]).toContain("REQUEST_END GET /health status=400");
  });

  it("GET /health whose handler throws logs REQUEST_ERROR and rethrows", async () => {
    await expect(
      mw.wrapWithTrace(makeReq("GET", "/health"), makeRes(), async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(logSpy).not.toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(errSpy.mock.calls[0][0]).toContain("REQUEST_ERROR GET /health");
  });

  it("non-probe requests keep both lines", async () => {
    await mw.wrapWithTrace(makeReq("POST", "/v3/conversation/add"), makeRes(), async () => {});
    expect(logSpy).toHaveBeenCalledTimes(2);
    expect(logSpy.mock.calls[0][0]).toContain("REQUEST_START POST /v3/conversation/add");
    expect(logSpy.mock.calls[1][0]).toContain("REQUEST_END POST /v3/conversation/add status=200");
  });

  it("POST /health is not a probe (only GET /health is routed as health)", async () => {
    await mw.wrapWithTrace(makeReq("POST", "/health"), makeRes(), async () => {});
    expect(logSpy).toHaveBeenCalledTimes(2);
  });

  it("/healthy is not a probe (exact path match)", async () => {
    await mw.wrapWithTrace(makeReq("GET", "/healthy"), makeRes(), async () => {});
    expect(logSpy).toHaveBeenCalledTimes(2);
  });
});
