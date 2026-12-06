import { describe, expect, it, vi } from 'vitest';
import { retry } from '../src/stacks';

describe('retry', () => {
  it('returns the first successful result without retrying', async () => {
    const fn = vi.fn(async () => 42);
    await expect(retry(fn, 3)).resolves.toBe(42);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('retries after a failure and returns the eventual result', async () => {
    const fn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('node timeout'))
      .mockResolvedValue('ok');
    await expect(retry(fn, 3)).resolves.toBe('ok');
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('throws the last error after exhausting all attempts', async () => {
    const fn = vi.fn(async (): Promise<string> => {
      throw new Error('still down');
    });
    await expect(retry(fn, 1)).rejects.toThrow('still down');
    expect(fn).toHaveBeenCalledTimes(2); // initial attempt + 1 retry
  });
});
