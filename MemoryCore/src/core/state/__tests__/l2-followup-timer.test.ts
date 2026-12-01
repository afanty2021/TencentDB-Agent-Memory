/**
 * L2 follow-up timer 钉（2026-11-29 L2 chunking，步骤 3 / D4·D5）。
 *
 * 契约：
 *   ① scheduleL2FollowUp("drain")：L2 因块预算用尽而停、仍有 eligible 记录 →
 *      drainDelay 后续跑，落在 scoped `…:L2_schedule` member（与 advanceL2TimerAfterL1
 *      同一个），无条件替换更晚的 timer；
 *   ② scheduleL2FollowUp("held-retry")：块失败扣住积压 → 按退避重试，落在专用
 *      `…:L2_retry` member（仍按前缀归类为 L2 任务），已在排的更早重试优先；
 *   ③ 退避期间 advanceL2TimerAfterL1 不提前 L2（L1 来新数据对一个失败块没有帮助），
 *      l2_hold_until 过后恢复；
 *   ④ armL2MaxInterval 也落 scoped `L2_schedule` member——所有 L2 timer 同一个
 *      member，「只提前不推后」才跨得住（此前它落的是非 scoped 形态，与
 *      advanceL2TimerAfterL1 是两个 member，maxInterval 兜底永远删不掉）；
 *   ⑤ armL2MaxInterval 的续约本身也只提前不推后（2026-11-30 评审）：L2 任务执行
 *      期间落进的 L1 事件会在同一 member 上排 now+delayAfterL1——那些记录是该轮
 *      L2 没读到的，完成时的续约若无条件覆盖成 maxInterval，就把它们押后最长 1 小时。
 */
import { describe, expect, it } from "vitest";
import { LocalStateBackend } from "../local-backend.js";
import { parsePipelineTimerMember } from "../timer-member.js";
import { StatefulPipelineManager } from "../../../utils/stateful-pipeline-manager.js";

const CFG = { everyNConversations: 5, enableWarmup: true, l1: { idleTimeoutSeconds: 600 }, l2: { delayAfterL1Seconds: 90, minIntervalSeconds: 900, maxIntervalSeconds: 3600, sessionActiveWindowHours: 1 } };
const SCOPE = { teamId: "t1", agentId: "a1" };
const SCHEDULE = "default:scope:team:t1|agent:a1|session:sess-1:L2_schedule";
const RETRY = "default:scope:team:t1|agent:a1|session:sess-1:L2_retry";

async function make() {
  const backend = new LocalStateBackend();
  const manager = new StatefulPipelineManager(CFG, backend, "default");
  const timers = (backend as unknown as { timers: Map<string, { fireAtMs: number }> }).timers;
  return { backend, manager, timers };
}

describe("StatefulPipelineManager.scheduleL2FollowUp", () => {
  it("drain: scoped L2_schedule member at now + delay, replacing a later maxInterval timer", async () => {
    const { backend, manager, timers } = await make();
    await manager.armL2MaxInterval("sess-1", "default", "t1", "a1");
    expect(timers.get(SCHEDULE)!.fireAtMs).toBeGreaterThanOrEqual(Date.now() + 3_590_000);

    const before = Date.now();
    await manager.scheduleL2FollowUp("sess-1", "default", "t1", "a1", 5_000, "drain");
    expect(timers.get(SCHEDULE)!.fireAtMs).toBeGreaterThanOrEqual(before + 5_000);
    expect(timers.get(SCHEDULE)!.fireAtMs).toBeLessThan(before + 6_000);
    await backend.destroy();
  });

  it("held-retry: dedicated L2_retry member (still an L2 task); a sooner pending retry wins; a non-positive delay falls back to 60s", async () => {
    const { backend, manager, timers } = await make();
    const before = Date.now();
    await manager.scheduleL2FollowUp("sess-1", "default", "t1", "a1", 5_000, "held-retry");
    expect(timers.has(SCHEDULE)).toBe(false);
    const armed = timers.get(RETRY)!.fireAtMs;
    expect(armed).toBeGreaterThanOrEqual(before + 5_000);
    // The timers map keys the member by instance; the member itself has no prefix.
    expect(parsePipelineTimerMember(RETRY.slice("default:".length))).toMatchObject({ sessionId: "sess-1", timerType: "L2_retry", taskType: "L2", teamId: "t1", agentId: "a1" });

    await manager.scheduleL2FollowUp("sess-1", "default", "t1", "a1", 3_600_000, "held-retry");
    expect(timers.get(RETRY)!.fireAtMs).toBe(armed);

    const second = await make();
    const t0 = Date.now();
    await second.manager.scheduleL2FollowUp("sess-2", "default", undefined, undefined, 0, "held-retry");
    expect(second.timers.get("default:sess-2:L2_retry")!.fireAtMs).toBeGreaterThanOrEqual(t0 + 59_000);
    await backend.destroy();
    await second.backend.destroy();
  });

  it("advanceL2TimerAfterL1 is a no-op while a held chunk's backoff holds, and works again afterwards", async () => {
    const { backend, manager, timers } = await make();
    await backend.updateSessionState("default", "sess-1", { l2_hold_until: Date.now() + 600_000 }, "t1", "a1");

    await manager.advanceL2TimerAfterL1("sess-1", "default", "t1", "a1");
    expect(timers.has(SCHEDULE)).toBe(false);

    await backend.updateSessionState("default", "sess-1", { l2_hold_until: Date.now() - 1 }, "t1", "a1");
    await manager.advanceL2TimerAfterL1("sess-1", "default", "t1", "a1");
    expect(timers.has(SCHEDULE)).toBe(true);
    await backend.destroy();
  });

  it("armL2MaxInterval uses the same scoped L2_schedule member, so an L1 completion can pull it earlier", async () => {
    const { backend, manager, timers } = await make();
    await manager.armL2MaxInterval("sess-1", "default", "t1", "a1");
    expect(Array.from(timers.keys())).toEqual([SCHEDULE]);

    await manager.advanceL2TimerAfterL1("sess-1", "default", "t1", "a1");
    expect(Array.from(timers.keys())).toEqual([SCHEDULE]);
    expect(timers.get(SCHEDULE)!.fireAtMs).toBeLessThan(Date.now() + 3_600_000);
    await backend.destroy();
  });

  it("the maxInterval renewal keeps an L1 completion that landed mid-run (only-earlier), and still arms when quiet", async () => {
    const { backend, manager, timers } = await make();
    // Mid-run: an L1 completion arms the ordinary ~90s follow-up for records
    // the running L2 task never read.
    await manager.advanceL2TimerAfterL1("sess-1", "default", "t1", "a1");
    const l1Armed = timers.get(SCHEDULE)!.fireAtMs;
    expect(l1Armed).toBeLessThan(Date.now() + 200_000);

    // The L2 run then completes normally: renewing maxInterval must not push
    // those fresh records out to up-to-an-hour-later.
    await manager.armL2MaxInterval("sess-1", "default", "t1", "a1");
    expect(timers.get(SCHEDULE)!.fireAtMs).toBe(l1Armed);
    await backend.destroy();

    // Quiet session (nothing pending): the renewal still arms the backstop.
    const quiet = await make();
    await quiet.manager.armL2MaxInterval("sess-1", "default", "t1", "a1");
    expect(quiet.timers.get(SCHEDULE)!.fireAtMs).toBeGreaterThanOrEqual(Date.now() + 3_590_000);
    await quiet.backend.destroy();
  });
});
