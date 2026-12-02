// A single-shot (`--once`) tick that holds only because the BFF quote tip is
// one block behind is not a broken setup: the tip usually catches up within
// a block (~10s on Stacks). Retrying the tick a bounded number of times turns
// the common cold-start hold into the plan the user asked for, instead of
// making them re-run the command by hand and guess whether the first hold
// meant "misconfigured" or "try again".
//
// The gate itself never changes: a retry still refuses to size against a
// stale view; it only waits for a fresh one, then runs the normal tick.
// Live loops don't use this: their next tick comes 30s later anyway.

export interface RetryableTick {
  decision: string;
  reason?: string;
}

/** How many single-shot ticks to attempt before giving up on a stale tip. */
export const STALE_TIP_MAX_ATTEMPTS = 3;

/** Wait between attempts: about one Stacks block, the usual tip catch-up. */
export const STALE_TIP_RETRY_DELAY_MS = 10_000;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export async function runOnceWithStaleTipRetry(
  run: () => Promise<RetryableTick | null>,
  onRetry: (attempt: number, maxAttempts: number, delayMs: number) => void,
  maxAttempts: number = STALE_TIP_MAX_ATTEMPTS,
  delayMs: number = STALE_TIP_RETRY_DELAY_MS,
  wait: (ms: number) => Promise<void> = sleep,
): Promise<{ result: RetryableTick | null; attempts: number }> {
  let result = await run();
  let attempts = 1;
  while (
    result !== null &&
    result.decision === 'hold' &&
    result.reason === 'stale_tip' &&
    attempts < maxAttempts
  ) {
    onRetry(attempts, maxAttempts, delayMs);
    await wait(delayMs);
    result = await run();
    attempts += 1;
  }
  return { result, attempts };
}
