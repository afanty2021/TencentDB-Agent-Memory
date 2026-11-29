/**
 * Retry policy for a held L1 round (2026-11-29 review, F2).
 *
 * A round is "held" when an LLM failure stopped the L1 cursor from advancing
 * (`createL1Runner` returning held:true). Before this policy existed a held
 * round was simply re-run whenever something else triggered L1 — never by
 * itself for a small backlog, and in a 200 ms hot loop for a full one.
 *
 * Plain mutable object on purpose: tests shorten the backoff instead of
 * waiting minutes on real timers.
 *
 * Why not the review's suggested cap of 5 (~81 min of backoff): the rate-limit
 * windows on this account run for hours (the 5-hour usage cap), and a held
 * round only reaches this policy when BOTH the primary and the fallback are
 * down. A cap shorter than a known outage window would turn every held batch
 * into an abandoned one — the very loss the cursor guard exists to prevent.
 * So: quick retries first, then hourly for about a day. Only a poison request
 * (content filter / context length, see core/llm-failure.ts) abandons at once.
 */
export const L1_HOLD_POLICY = {
  /** Delay before retry n (1-based); the last entry repeats. */
  backoffMs: [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 30 * 60_000, 60 * 60_000],
  /**
   * Consecutive held rounds after which the batch is abandoned (cursor
   * advanced, ERROR + metric): 5 quick retries (~81 min) + 24 hourly ≈ 25 h.
   */
  maxHolds: 29,
};

export function l1HoldRetryDelayMs(holdCount: number): number {
  const last = L1_HOLD_POLICY.backoffMs.length - 1;
  return L1_HOLD_POLICY.backoffMs[Math.min(Math.max(holdCount, 1) - 1, last)];
}
