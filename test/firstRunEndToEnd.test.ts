import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from '../src/config';
import { checkEngineTip } from '../src/bitflow';
import { explainStaleTip, firstRunHint } from '../src/diagnostics';

/**
 * End-to-end check of the first-run path: drive the REAL tip check against a
 * stubbed BFF, then render what runTick() would log. This is the assertion that
 * matters for the friction being fixed — a first-tick hold must produce a line
 * that says it is expected and what to do, not just "quotes trail the chain".
 */

const status = (body: unknown) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })) as never;

/** What runTick() emits for a stale tip, assembled from the same helpers it uses. */
const holdLogLine = async (tipLagMax: number): Promise<string> => {
  CONFIG.BFF_API_VERSION = 'v2';
  CONFIG.BFF_MAX_TIP_LAG = tipLagMax;
  const tip = await checkEngineTip();
  if (tip.fresh) throw new Error('fixture was supposed to be stale');
  return (
    `[mm] GUARDRAIL stale_tip ${tip.reason} -> hold (quotes trail the chain). ` +
    explainStaleTip(tip)
  );
};

const saved = { ...CONFIG };
afterEach(() => Object.assign(CONFIG, saved));
beforeEach(() => {
  CONFIG.STACKS_NODE_URL = 'https://api.hiro.so';
});

describe('first-run sBTC tick: the hold is explained, not just reported', () => {
  it('with the shipped default (max=0) and lag=1, the log explains it and mentions the setting', async () => {
    vi.stubGlobal('fetch', status({ ready: true, tip_lag: 1, state_height: 8999734 }));
    const line = await holdLogLine(0);
    expect(line).toMatch(/tip_lag=1/);
    expect(line).toMatch(/BFF_MAX_TIP_LAG is 0/);
    expect(line).toMatch(/not an error/i);
    expect(line.length).toBeGreaterThan(140); // a real explanation, not a restatement
  });

  it('the first-tick hint states a hold is expected and that the next tick retries', async () => {
    const hint = firstRunHint({ tickId: 1, decision: 'hold', reason: 'stale_tip', tipLagMax: 0 });
    expect(hint).toMatch(/first tick held/);
    expect(hint).toMatch(/next tick/);
    expect(hint).toMatch(/does not mean the kit is broken/i);
  });

  it('once the chain catches up the same profile de ploys with no hold at all', async () => {
    vi.stubGlobal('fetch', status({ ready: true, tip_lag: 0, state_height: 8999734 }));
    CONFIG.BFF_API_VERSION = 'v2';
    CONFIG.BFF_MAX_TIP_LAG = 0;
    const tip = await checkEngineTip();
    expect(tip.fresh).toBe(true);
    // nothing to explain on a fresh tick
    expect(firstRunHint({ tickId: 1, decision: 'rebalance', reason: null, tipLagMax: 0 })).toBe('');
  });
});
