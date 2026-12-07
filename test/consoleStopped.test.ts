import { describe, expect, it } from 'vitest';
import { BotRecord, TickLike, humanReason, needsOf, stateOf } from '../src/console/model';

// The README/AGENTS flow: copy .env.<pool>.example, leave the wallet blank,
// run `npm run tick -- --pool sbtc|stx` (dry run), then open `npm run ui`.
// The page then lists both pair bots as stopped dry-run bots with no wallet.
const firstTick: TickLike = {
  t: '2026-12-07T13:57:58.605Z',
  decision: 'rebalance',
  reason: 'reposition: initial deploy (no liquidity); rebuild curve on active bin 155',
  activeBinId: 155,
  activeBinPrice: 468.883597,
  walletBase: 0,
  walletQuote: 0,
  ownedBase: 0,
  ownedQuote: 0,
  ownedBinIds: [],
  executed: false,
  txIds: [],
};

const record = (over: Partial<BotRecord> = {}): BotRecord => ({
  id: 'sbtc',
  profile: 'sbtc',
  preview: false,
  pair: 'sBTC / USDCx',
  poolId: 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10',
  baseSymbol: 'sBTC',
  quoteSymbol: 'USDCx',
  running: false,
  paused: false,
  mode: 'dry_run',
  keySet: false,
  address: null,
  env: {},
  lastTick: firstTick,
  history: [firstTick],
  logs: [],
  bins: [],
  binsHavePoolDepth: false,
  ...over,
});

const NOW = Date.parse('2026-12-07T14:00:00Z');

describe('a stopped dry-run bot with nothing in the pool', () => {
  it('is not a serious alarm after the wallet-free dry-run ticks', () => {
    const state = stateOf(record(), NOW);
    expect(state.label).toBe('Stopped');
    expect(state.tone).toBe('info');
    expect(state.detail).not.toContain('Liquidity stays in the pool');
    expect(state.detail).toBe('Stopped. Dry run, nothing in the pool.');
  });

  it('does not add a "Needs attention" item', () => {
    expect(needsOf(record(), NOW)).toEqual([]);
  });

  it('treats a dry-run bot with a wallet but no owned bins the same way', () => {
    const r = record({ keySet: true, address: 'SP000000000000000000002Q6VF78' });
    expect(stateOf(r, NOW).tone).toBe('info');
    expect(needsOf(r, NOW)).toEqual([]);
  });

  it('treats a never-checked dry-run bot with no wallet the same way', () => {
    const r = record({ lastTick: null, history: [] });
    expect(stateOf(r, NOW).tone).toBe('info');
    expect(needsOf(r, NOW)).toEqual([]);
  });
});

describe('a stopped bot that may hold liquidity still needs attention', () => {
  it('live bot', () => {
    const r = record({ mode: 'live', keySet: true, address: 'SP000000000000000000002Q6VF78' });
    expect(stateOf(r, NOW)).toMatchObject({ tone: 'serious', detail: 'Stopped. Liquidity stays in the pool.' });
    expect(needsOf(r, NOW)).toHaveLength(1);
    expect(needsOf(r, NOW)[0]).toMatchObject({ tone: 'serious', detail: 'Liquidity stays in the pool.' });
  });

  it('dry-run bot whose last check owned bins (for example a bot moved back from live)', () => {
    const tick = { ...firstTick, ownedBase: 0.001, ownedQuote: 12, ownedBinIds: [154, 155, 156] };
    const r = record({ keySet: true, address: 'SP000000000000000000002Q6VF78', lastTick: tick, history: [tick] });
    expect(stateOf(r, NOW).tone).toBe('serious');
    expect(needsOf(r, NOW)).toHaveLength(1);
  });

  it('dry-run bot with a wallet that has never checked (holdings unknown)', () => {
    const r = record({ keySet: true, address: 'SP000000000000000000002Q6VF78', lastTick: null, history: [] });
    expect(stateOf(r, NOW).tone).toBe('serious');
    expect(needsOf(r, NOW)).toHaveLength(1);
  });

  it('a start error is always shown', () => {
    const r = record({ startError: 'Exited at start: POOL_ID unset' });
    expect(stateOf(r, NOW)).toMatchObject({ tone: 'serious', detail: 'Exited at start: POOL_ID unset' });
    expect(needsOf(r, NOW)).toEqual([
      expect.objectContaining({ tone: 'serious', detail: 'Exited at start: POOL_ID unset' }),
    ]);
  });
});

describe('first-deploy reason', () => {
  it('does not say the price moved when there is no liquidity yet', () => {
    const reason = humanReason(firstTick.reason, 'rebalance');
    expect(reason.kind).toBe('rebuild');
    expect(reason.text).not.toContain('Price moved');
    expect(reason.text).toBe('No liquidity yet. Placing the first curve.');
  });

  it('still says the price moved for a drift rebuild', () => {
    expect(humanReason('reposition: drift 7 bins; rebuild curve on active bin 512', 'rebalance').text).toBe(
      'Price moved. Re-centering.',
    );
  });
});
