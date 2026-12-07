import { describe, expect, it } from 'vitest';
import { assertPoolConfigured } from '../src/config';

describe('assertPoolConfigured', () => {
  it('does nothing when a pool id is configured', () => {
    expect(() =>
      assertPoolConfigured(
        'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10',
        '/repo/.env.sbtc',
        'sbtc',
      ),
    ).not.toThrow();
  });

  it('throws an actionable error naming the copy command when POOL_ID is empty for a pool profile', () => {
    expect(() => assertPoolConfigured('', '/repo/.env.sbtc', 'sbtc')).toThrow(
      /cp \.env\.sbtc\.example \.env\.sbtc/,
    );
  });

  it('throws an actionable error naming the default example when there is no profile', () => {
    expect(() => assertPoolConfigured('', '/repo/.env', '')).toThrow(/cp \.env\.example \.env/);
  });
});
