import { describe, expect, it } from 'vitest';
import { poolIdUnsetHint } from '../src/config';
import { TickResult } from '../src/mm';

// What `npm run tick -- --pool sbtc` does on a fresh clone: dotenv finds no
// `.env.sbtc`, POOL_ID stays empty, and runTick returns a "no_data" result.
const noData = (decision: string): Pick<TickResult, 'decision'> =>
  ({ decision: decision as TickResult['decision'] });

// Mirrors safeTick()'s mapping in src/index.ts (one shot exits non-zero unless 'ok').
const oneShotExit = (result: TickResult | Error): number => {
  if (result instanceof Error) return 1;
  const outcome = result.decision === 'frozen' || result.decision === 'no_data' ? 'held' : 'ok';
  return outcome === 'ok' ? 0 : 1;
};

describe('poolIdUnsetHint', () => {
  it('names the missing file and the copy command for --pool sbtc', () => {
    const hint = poolIdUnsetHint('/repo/.env.sbtc', false, ['--once', '--pool', 'sbtc']);
    expect(hint).toContain('"/repo/.env.sbtc" not found');
    expect(hint).toContain('cp .env.sbtc.example .env.sbtc');
  });

  it('follows the profile that is actually selected', () => {
    expect(poolIdUnsetHint('/repo/.env.stx', false, ['--pool', 'stx'])).toContain(
      'cp .env.stx.example .env.stx',
    );
  });

  it('separates a missing file from one that exists without POOL_ID', () => {
    expect(poolIdUnsetHint('/repo/.env', false, [])).toContain('not found');
    expect(poolIdUnsetHint('/repo/.env', true, [])).toContain('has no POOL_ID');
  });

  it('falls back to the single-pool .env command when no profile is given', () => {
    expect(poolIdUnsetHint('/repo/.env', false, [])).toContain('cp .env.sbtc.example .env.sbtc');
  });

  it('does not treat a missing --pool value as a profile', () => {
    const hint = poolIdUnsetHint('/repo/.env', false, ['--once', '--pool', '--cash-out']);
    expect(hint).toContain('cp .env.sbtc.example .env.sbtc');
  });
});

describe('one-shot tick exit status', () => {
  it('fails when the env file never configured a pool', () => {
    expect(oneShotExit(noData('no_data') as TickResult)).toBe(1);
  });

  it('fails when a guard froze the tick', () => {
    expect(oneShotExit(noData('frozen') as TickResult)).toBe(1);
  });

  it('fails when the tick threw', () => {
    expect(oneShotExit(new Error('snapshot_fetch_failed'))).toBe(1);
  });

  it('passes on a real decision, including holding on purpose', () => {
    expect(oneShotExit(noData('rebalance') as TickResult)).toBe(0);
    expect(oneShotExit(noData('hold') as TickResult)).toBe(0);
  });
});
