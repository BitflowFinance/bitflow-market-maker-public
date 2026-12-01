import { describe, expect, it } from 'vitest';
import { explainStaleTip, firstRunHint } from '../src/diagnostics';
import type { TipCheck } from '../src/bitflow';

/**
 * A first run on the sBTC profile silently HOLDS on its very first tick while the
 * STX profile deploys, because BFF_MAX_TIP_LAG defaults to 0 and the v2 engine
 * reports tip_lag=1. The log line is accurate but there is nothing in it telling a
 * new user whether the kit is broken, whether they misconfigured something, or
 * whether they should just wait. These tests pin the explanation so the first-run
 * experience stops looking like a failure.
 */

const tip = (reason: string): TipCheck => ({ fresh: false, reason });

describe('explainStaleTip', () => {
  it('names the setting to change when the lag simply exceeds a zero threshold', () => {
    const out = explainStaleTip(tip('tip_lag=1 > max=0'));
    expect(out).toContain('BFF_MAX_TIP_LAG');
    expect(out).toMatch(/tip_lag=1/);
    // must tell the user this is normal and not a fault
    expect(out).toMatch(/normal|not (an )?error|expected/i);
  });

  it('does not tell the user to relax the gate when the engine is not ready', () => {
    const out = explainStaleTip(tip('engine not ready'));
    expect(out).toMatch(/not ready/i);
    expect(out).not.toContain('BFF_MAX_TIP_LAG');
  });

  it('distinguishes an unknown tip from a caught-up engine', () => {
    const out = explainStaleTip(tip('tip_lag unknown (state_height=412)'));
    expect(out).toMatch(/cannot see the tip|unknown/i);
    expect(out).toContain('state_height=412');
    expect(out).not.toContain('BFF_MAX_TIP_LAG');
  });

  it('passes through any other reason without inventing advice', () => {
    const out = explainStaleTip(tip('something new'));
    expect(out).toContain('something new');
  });
});

describe('firstRunHint', () => {
  it('says a hold on the first tick is expected, not a failure', () => {
    const out = firstRunHint({ tickId: 1, decision: 'hold', reason: 'stale_tip', tipLagMax: 0 });
    expect(out).toMatch(/first tick/i);
    expect(out).toMatch(/expected|normal/i);
    expect(out).toMatch(/wait|retry|next tick/i);
  });

  it('stays silent after the first tick', () => {
    expect(firstRunHint({ tickId: 2, decision: 'hold', reason: 'stale_tip', tipLagMax: 0 })).toBe('');
  });

  it('stays silent when the first tick deployed normally', () => {
    expect(firstRunHint({ tickId: 1, decision: 'rebalance', reason: null, tipLagMax: 0 })).toBe('');
  });

  it('quotes the threshold so the user can see what held it', () => {
    const out = firstRunHint({ tickId: 1, decision: 'hold', reason: 'stale_tip', tipLagMax: 0 });
    expect(out).toContain('BFF_MAX_TIP_LAG=0');
  });
});
