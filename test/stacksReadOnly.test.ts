import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from '../src/config';
import { callReadOnly } from '../src/stacks';

// What undici rejects with when the AbortController in getNetwork's fetchFn
// fires after STACKS_CALL_TIMEOUT_MS: a DOMException named "AbortError" whose
// message ("This operation was aborted") says nothing about the timeout.
const abortError = (): Error => {
  const err = new Error('This operation was aborted');
  err.name = 'AbortError';
  return err;
};

const originalTimeout = CONFIG.STACKS_CALL_TIMEOUT_MS;
const originalRetries = CONFIG.STACKS_CALL_MAX_RETRIES;

beforeEach(() => {
  CONFIG.STACKS_CALL_MAX_RETRIES = 0;
  CONFIG.STACKS_CALL_TIMEOUT_MS = 1234;
});

afterEach(() => {
  CONFIG.STACKS_CALL_TIMEOUT_MS = originalTimeout;
  CONFIG.STACKS_CALL_MAX_RETRIES = originalRetries;
  vi.unstubAllGlobals();
});

describe('callReadOnly', () => {
  it('names the timeout and the env knob when the read aborts', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw abortError();
      }),
    );
    await expect(
      callReadOnly('SP120SBRBQJ00MCWS7TM5R8WJNTTKD5K0HFRC2CNE.usdcx', 'get-balance', [], 'SP3C4Y7STS4HT600NMQF25H1PZ0AQC7CPNZWQFPGD'),
    ).rejects.toThrow('timed out after 1234ms (STACKS_CALL_TIMEOUT_MS)');
  });

  it('passes non-abort fetch failures through unchanged', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed');
      }),
    );
    await expect(
      callReadOnly('SP120SBRBQJ00MCWS7TM5R8WJNTTKD5K0HFRC2CNE.usdcx', 'get-balance', [], 'SP3C4Y7STS4HT600NMQF25H1PZ0AQC7CPNZWQFPGD'),
    ).rejects.toThrow('fetch failed');
  });
});
