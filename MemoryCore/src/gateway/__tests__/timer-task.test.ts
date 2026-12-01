/**
 * buildTimerExpiredTask 钉（2026-11-30 评审 Minor-8）：fired timer → task 的
 * 拼装只有这一份实现，server.ts 的 onTimerExpired 与 live 同款测试 harness
 * （l2-chunk-drain）都调它——形状改动两边同时生效，不再各自手工复刻。
 */
import { describe, expect, it } from "vitest";

import { buildTimerExpiredTask } from "../timer-task.js";

const NOW = 1_764_500_000_000;

describe("buildTimerExpiredTask", () => {
  it("a scoped pipeline member keeps team/agent and decodes the session", () => {
    const task = buildTimerExpiredTask(
      { instanceId: "default", member: "scope:team:t1%7Cx|agent:a1|session:sess%2F1:L2_schedule", fireAtMs: NOW },
      { fallbackInstanceId: "fallback", now: NOW },
    );
    expect(task).toMatchObject({
      id: `L2-sess/1-${NOW}`,
      type: "L2",
      instanceId: "default",
      sessionId: "sess/1",
      teamId: "t1|x",
      agentId: "a1",
      priority: 0,
      createdAt: NOW,
    });
    expect(task.data).toMatchObject({ triggeredBy: "timer_scanner", timerMember: "scope:team:t1%7Cx|agent:a1|session:sess%2F1:L2_schedule", instanceId: "default", teamId: "t1|x", agentId: "a1" });
  });

  it("a legacy member and an entry instanceId win over the fallback", () => {
    const task = buildTimerExpiredTask(
      { instanceId: "mem-1", member: "sess-9:L1_idle", fireAtMs: NOW },
      { fallbackInstanceId: "fallback", now: NOW },
    );
    expect(task).toMatchObject({ id: `L1-sess-9-${NOW}`, type: "L1", instanceId: "mem-1", sessionId: "sess-9", createdAt: NOW });
    expect(task.data?.targetMmdFile).toBeUndefined();
  });

  it("offload-l2 splits the embedded instance, strips the mmd file and extracts targetMmdFile", () => {
    const task = buildTimerExpiredTask(
      { instanceId: undefined, member: "offload-l2:mem-ab12:sess-3:42-abc.mmd", fireAtMs: NOW },
      { fallbackInstanceId: "gw-inst", now: NOW },
    );
    expect(task).toMatchObject({
      id: `offload-l2-sess-3-${NOW}`,
      type: "offload-l2",
      instanceId: "mem-ab12",
      sessionId: "sess-3",
      createdAt: NOW,
    });
    expect(task.data).toMatchObject({ targetMmdFile: "42-abc.mmd", timerMember: "offload-l2:mem-ab12:sess-3:42-abc.mmd" });
  });

  it("offload timers without an embedded instance use the fallback instanceId", () => {
    const task = buildTimerExpiredTask(
      { instanceId: undefined, member: "offload-l1:sess-4", fireAtMs: NOW },
      { fallbackInstanceId: "gw-inst", now: NOW },
    );
    expect(task).toMatchObject({ type: "offload-l1", instanceId: "gw-inst", sessionId: "sess-4" });
  });
});
