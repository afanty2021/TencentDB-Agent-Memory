/**
 * The task a fired pipeline timer becomes (2026-11-30 review Minor).
 *
 * Single source of shape for the gateway's local-backend `onTimerExpired` and
 * the live-like test harnesses (l2-chunk-drain): the task used to be built by
 * hand in both places, so a shape change on one side silently drifted from the
 * other. Both now call this one builder. The Redis-path TimerScanner keeps its
 * own assembly on purpose — different deployment contract (instance-split
 * member, per-member priority), changing it is a behavior change, not a
 * refactor.
 */

import { parsePipelineTimerMember } from "../core/state/timer-member.js";
import type { TaskPayload, TimerEntry } from "../core/state/types.js";

export interface BuildTimerTaskOptions {
  /** Used when neither the timer entry nor anything else carries an instanceId (the gateway passes `config.instanceId`). */
  fallbackInstanceId?: string;
  /** Defaults to Date.now(); tests pin it for deterministic ids. */
  now?: number;
}

export function buildTimerExpiredTask(entry: TimerEntry, opts: BuildTimerTaskOptions = {}): TaskPayload {
  // Parse timer member by prefix: "offload-{type}:{instanceId}:{sessionId}[:{extra}]"
  // or legacy "session:L2_schedule" / scoped "scope:team:T|agent:A|session:S:L2_schedule".
  const member = entry.member;
  let taskType: TaskPayload["type"];
  let instanceId: string;
  let sessionId: string;
  let teamId: string | undefined;
  let agentId: string | undefined;

  const firstColon = member.indexOf(":");
  const prefix = firstColon > 0 ? member.slice(0, firstColon) : member;

  if (prefix === "offload-l1" || prefix === "offload-l15" || prefix === "offload-l2") {
    taskType = prefix;
    // Format: "offload-{type}:{instanceId}:{sessionId}[:{mmdFile}]"
    // instanceId is the segment right after the prefix
    const rest = member.slice(firstColon + 1);
    const instanceEnd = rest.indexOf(":");
    if (instanceEnd > 0) {
      instanceId = rest.slice(0, instanceEnd);
      sessionId = rest.slice(instanceEnd + 1);
    } else {
      instanceId = opts.fallbackInstanceId ?? "default";
      sessionId = rest;
    }
    // For offload-l2: strip trailing ":{mmdFile}" from sessionId
    // (mmdFile is extracted separately from timerMember in the executor)
    if (prefix === "offload-l2" && sessionId.endsWith(".mmd")) {
      const lastColon = sessionId.lastIndexOf(":");
      if (lastColon > 0) {
        sessionId = sessionId.slice(0, lastColon);
      }
    }
  } else {
    // Pipeline memory timer. The member may be legacy "sessionId:L1_idle"
    // or scoped "scope:team:T|agent:A|session:S:L1_idle"; scope is member
    // data only and does not affect Redis key slotting.
    const parsed = parsePipelineTimerMember(member);
    sessionId = parsed.sessionId;
    taskType = parsed.taskType;
    teamId = parsed.teamId;
    agentId = parsed.agentId;
    instanceId = entry.instanceId ?? opts.fallbackInstanceId ?? "default";
  }
  const now = opts.now ?? Date.now();
  // Extract targetMmdFile from member for offload-l2 (needed by pipeline-worker lockKey)
  let targetMmdFile: string | undefined;
  if (taskType === "offload-l2") {
    const mmdMatch = member.match(/(\d+-[^:]+\.mmd)$/);
    if (mmdMatch) targetMmdFile = mmdMatch[1];
  }
  return {
    id: `${taskType}-${sessionId}-${now}`,
    type: taskType,
    instanceId,
    sessionId,
    teamId,
    agentId,
    priority: 0,
    createdAt: now,
    data: { triggeredBy: "timer_scanner", timerMember: member, instanceId, targetMmdFile, teamId, agentId },
  };
}
