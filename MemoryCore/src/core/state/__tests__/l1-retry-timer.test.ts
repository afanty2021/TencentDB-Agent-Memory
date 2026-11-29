/**
 * L1_retry 定时器钉（2026-11-29 评审 F2②）。
 *
 * 背景：held 轮之后 cascadeSchedule 会把 conversation_count 清零，而 executeL1
 * 对 count=0 的 timer 任务直接跳过——用 L1_idle 成员排的重试 4/4 被丢掉。
 * 契约：专用成员 `…:L1_retry` 仍被归类为 L1 任务（前缀规则），executeL1 据后缀
 * 豁免去重；StatefulPipelineManager.scheduleL1Retry 用 setTimerIfEarlier 排它
 * （已在排的更早重试优先）。
 */
import { describe, expect, it } from "vitest";
import { buildPipelineTimerMember, parsePipelineTimerMember } from "../timer-member.js";
import { LocalStateBackend } from "../local-backend.js";
import { StatefulPipelineManager } from "../../../utils/stateful-pipeline-manager.js";

describe("L1_retry timer member", () => {
  it("plain member: classified as an L1 task with timerType L1_retry", () => {
    expect(parsePipelineTimerMember("sess-1:L1_retry")).toEqual({
      sessionId: "sess-1",
      timerType: "L1_retry",
      taskType: "L1",
      priority: 0,
    });
  });

  it("scoped member round-trips with team/agent and keeps the :L1_retry suffix executeL1 exempts", () => {
    const member = buildPipelineTimerMember("sess-1", "L1_retry", { teamId: "team 1", agentId: "agent/1" });
    expect(member.endsWith(":L1_retry")).toBe(true);
    expect(parsePipelineTimerMember(member)).toEqual({
      sessionId: "sess-1",
      timerType: "L1_retry",
      taskType: "L1",
      priority: 0,
      teamId: "team 1",
      agentId: "agent/1",
    });
  });
});

describe("StatefulPipelineManager.scheduleL1Retry", () => {
  it("arms the dedicated L1_retry timer for the delay; a sooner pending retry is kept", async () => {
    const backend = new LocalStateBackend();
    const manager = new StatefulPipelineManager(
      { everyNConversations: 5, enableWarmup: true, l1: { idleTimeoutSeconds: 600 }, l2: { delayAfterL1Seconds: 90, minIntervalSeconds: 900, maxIntervalSeconds: 3600, sessionActiveWindowHours: 1 } },
      backend,
      "default",
    );
    const timers = (backend as unknown as { timers: Map<string, { fireAtMs: number }> }).timers;

    const before = Date.now();
    await manager.scheduleL1Retry("sess-1", "default", "t1", "a1", 5_000);
    // team+agent given → the scoped member form, same as every other pipeline timer.
    expect(Array.from(timers.keys())).toEqual(["default:scope:team:t1|agent:a1|session:sess-1:L1_retry"]);
    const key = "default:scope:team:t1|agent:a1|session:sess-1:L1_retry";
    const armed = timers.get(key)!.fireAtMs;
    expect(armed).toBeGreaterThanOrEqual(before + 5_000);

    // A later request for a longer delay must not push the retry out.
    await manager.scheduleL1Retry("sess-1", "default", "t1", "a1", 60_000);
    expect(timers.get(key)!.fireAtMs).toBe(armed);

    // A shorter delay pulls it in.
    await manager.scheduleL1Retry("sess-1", "default", "t1", "a1", 1_000);
    expect(timers.get(key)!.fireAtMs).toBeLessThan(armed);

    // Never arms an L1_idle timer (that one is dropped by the count=0 dedup).
    expect(Array.from(timers.keys()).some((k) => k.endsWith(":L1_idle"))).toBe(false);
    await backend.destroy();
  });

  it("ignores non-positive delays (falls back to 60s) instead of arming a bogus timer", async () => {
    const backend = new LocalStateBackend();
    const manager = new StatefulPipelineManager(
      { everyNConversations: 5, enableWarmup: true, l1: { idleTimeoutSeconds: 600 }, l2: { delayAfterL1Seconds: 90, minIntervalSeconds: 900, maxIntervalSeconds: 3600, sessionActiveWindowHours: 1 } },
      backend,
      "default",
    );
    const timers = (backend as unknown as { timers: Map<string, { fireAtMs: number }> }).timers;
    const before = Date.now();
    await manager.scheduleL1Retry("sess-2", "default", undefined, undefined, 0);
    expect(timers.get("default:sess-2:L1_retry")!.fireAtMs).toBeGreaterThanOrEqual(before + 59_000);
    await backend.destroy();
  });
});
