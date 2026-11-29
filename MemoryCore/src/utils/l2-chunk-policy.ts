/**
 * Chunk policy for L2 scene extraction (2026-11-29 L2 chunking).
 *
 * A single L2 run used to feed every eligible L1 record of the scope into one
 * tool-calling LLM run. 128 records ≈ 31k prompt tokens; the model's first step
 * alone made 5–7 tool calls / 6–10k completion tokens and the run never finished
 * inside its budget (4 live attempts, zero consumption). The runner now slices
 * the backlog into bounded chunks, each a fresh LLM context, and books progress
 * after every chunk.
 */

/**
 * Why a held chunk was given up on (cursor advanced past it, ERROR + metric).
 * The records stay in the L1 store and remain recallable — they are only never
 * distilled into scenes.
 */
export type L2ChunkAbandonReason =
  /** The retry streak at this cursor ran out (LLM kept failing). */
  | "hold_cap_exceeded"
  /** The model kept returning without writing anything (verdict accepted as "nothing to record"). */
  | "no_change_cap_exceeded"
  /** A poison request (content filter / context length) — retrying cannot help. */
  | "non_retryable";

/**
 * Durable L2 progress, owned by the caller and handed to the L2 runner.
 *
 * The runner has no opinion about where the cursor lives; `checkpointL2CursorStore`
 * binds it to a CheckpointManager, tests pass fakes.
 */
export interface L2CursorStore {
  /**
   * Advance the L2 cursor of `sessionKey` to `cursor` (monotonic) and end its
   * hold streak. Must reject when the write did not persist — progress that was
   * not booked has to be retried, not reported as success.
   */
  advance(sessionKey: string, cursor: string): Promise<void>;
  /**
   * Count a held chunk whose start cursor is `cursor`. Returns the streak length
   * at that cursor (1-based); a hold at a different cursor starts a new streak.
   */
  hold(sessionKey: string, cursor: string): Promise<number>;
}

/**
 * Take the first `maxRecords` records of a backlog, extended over the records
 * that share the boundary record's `updatedAt`.
 *
 * `records` must stay in the store's order (SQLite: `ORDER BY updated_time ASC`)
 * — the next chunk is read with `updated_time > cursor`, so slicing and
 * filtering have to agree on one ordering. Never re-sort the input here.
 *
 * Boundary alignment: the cursor is the boundary record's `updatedAt` and the
 * next read is strictly greater, so splitting a group of same-timestamp records
 * would skip the trailing siblings forever. They are pulled into this chunk
 * instead (a few extra records; L1 slices its L0 rows the same way).
 */
export function sliceL2Chunk<T extends { updatedAt: string }>(
  records: readonly T[],
  maxRecords: number,
): T[] {
  const cap = Number.isFinite(maxRecords) && maxRecords > 0 ? Math.floor(maxRecords) : records.length;
  let end = Math.min(cap, records.length);
  if (end < records.length) {
    const boundary = records[end - 1]!.updatedAt;
    while (end < records.length && records[end]!.updatedAt === boundary) end++;
  }
  return records.slice(0, end);
}

/**
 * Retry policy for a held L2 chunk — the L2 counterpart of l1-hold-policy.ts.
 *
 * A chunk is "held" when the LLM failed (error/timeout) or returned without
 * changing a file, and the cursor did not advance past it. The service-mode
 * executor arms the L2 schedule timer with this backoff.
 *
 * Plain mutable object on purpose: tests shorten the backoff instead of
 * waiting minutes on real timers.
 *
 * maxHolds mirrors L1 (quick retries first, then hourly for about a day: the
 * rate-limit windows on this account run for hours). "No file changed" gets its
 * own, much shorter cap: the fallback endpoint can no longer answer tool runs in
 * plain text (gated off, 2026-11-29 F1), so a model that looks at the same
 * chunk three times and writes nothing is taken at its word — burning a day of
 * LLM calls on a legitimately empty chunk would also freeze the backlog behind it.
 */
export const L2_HOLD_POLICY = {
  /** Delay before retry n (1-based); the last entry repeats. */
  backoffMs: [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 30 * 60_000, 60 * 60_000],
  /** A chunk is abandoned on the hold that reaches this count (LLM failures). */
  maxHolds: 29,
  /** …and on the hold that reaches this count when the model kept writing nothing. */
  noChangeMaxHolds: 3,
};

export function l2HoldRetryDelayMs(holdCount: number): number {
  const last = L2_HOLD_POLICY.backoffMs.length - 1;
  return L2_HOLD_POLICY.backoffMs[Math.min(Math.max(holdCount, 1) - 1, last)];
}

/** Why a held chunk is abandoned on hold number `holdCount` (null = keep retrying). */
export function l2AbandonReason(
  holdCount: number,
  kind: "llm_error" | "no_change",
  retryable: boolean,
): L2ChunkAbandonReason | null {
  if (kind === "llm_error" && !retryable) return "non_retryable";
  const cap = kind === "no_change" ? L2_HOLD_POLICY.noChangeMaxHolds : L2_HOLD_POLICY.maxHolds;
  return holdCount >= cap ? (kind === "no_change" ? "no_change_cap_exceeded" : "hold_cap_exceeded") : null;
}
