import { describe, expect, it } from 'vitest';

import { poolConfigError } from '../src/poolGuard';

describe('poolConfigError', () => {
  it('returns null when a pool contract id is set', () => {
    expect(poolConfigError('SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10')).toBeNull();
  });

  it('fails loud with the fix when POOL_ID is empty', () => {
    const message = poolConfigError('');
    expect(message).not.toBeNull();
    expect(message).toContain('POOL_ID is unset');
    expect(message).toContain('--pool sbtc');
    expect(message).toContain('.env.sbtc.example');
  });

  it('treats a whitespace-only pool id as set only when non-empty after trim is not required', () => {
    // CONFIG normalizes POOL_ID to '' when unset; any non-empty string is a real id.
    expect(poolConfigError('pool')).toBeNull();
  });
});
