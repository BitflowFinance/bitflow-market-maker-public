import { describe, expect, it, vi } from 'vitest';
import {
  runOnceWithStaleTipRetry,
  STALE_TIP_MAX_ATTEMPTS,
  STALE_TIP_RETRY_DELAY_MS,
} from '../src/onceRetry';

describe('runOnceWithStaleTipRetry', () => {
  const noWait = async (): Promise<void> => {};
  const silent = (): void => {};

  it('returns the first result without retrying when it is not a stale_tip hold', async () => {
    const run = vi.fn().mockResolvedValue({ decision: 'rebalance' });
    const { result, attempts } = await runOnceWithStaleTipRetry(run, silent, 3, 10, noWait);
    expect(result).toEqual({ decision: 'rebalance' });
    expect(attempts).toBe(1);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('retries a stale_tip hold and returns the later rebalance', async () => {
    const run = vi
      .fn()
      .mockResolvedValueOnce({ decision: 'hold', reason: 'stale_tip' })
      .mockResolvedValueOnce({ decision: 'hold', reason: 'stale_tip' })
      .mockResolvedValue({ decision: 'rebalance' });
    const onRetry = vi.fn();
    const { result, attempts } = await runOnceWithStaleTipRetry(run, onRetry, 3, 10, noWait);
    expect(result).toEqual({ decision: 'rebalance' });
    expect(attempts).toBe(3);
    expect(run).toHaveBeenCalledTimes(3);
    expect(onRetry).toHaveBeenCalledTimes(2);
    expect(onRetry).toHaveBeenNthCalledWith(1, 1, 3, 10);
    expect(onRetry).toHaveBeenNthCalledWith(2, 2, 3, 10);
  });

  it('stops at the attempt cap and returns the last hold', async () => {
    const run = vi.fn().mockResolvedValue({ decision: 'hold', reason: 'stale_tip' });
    const { result, attempts } = await runOnceWithStaleTipRetry(run, silent, 3, 10, noWait);
    expect(result).toEqual({ decision: 'hold', reason: 'stale_tip' });
    expect(attempts).toBe(3);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('does not retry a hold for any other reason', async () => {
    const run = vi.fn().mockResolvedValue({ decision: 'hold', reason: 'pool_inactive' });
    const { result, attempts } = await runOnceWithStaleTipRetry(run, silent, 3, 10, noWait);
    expect(result).toEqual({ decision: 'hold', reason: 'pool_inactive' });
    expect(attempts).toBe(1);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('does not retry when the tick itself fails (null result)', async () => {
    const run = vi.fn().mockResolvedValue(null);
    const { result, attempts } = await runOnceWithStaleTipRetry(run, silent, 3, 10, noWait);
    expect(result).toBeNull();
    expect(attempts).toBe(1);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('defaults to 3 attempts with a 10s delay', () => {
    expect(STALE_TIP_MAX_ATTEMPTS).toBe(3);
    expect(STALE_TIP_RETRY_DELAY_MS).toBe(10_000);
  });
});
