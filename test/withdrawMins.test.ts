import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cvToHex, deserializeCV, responseOkCV, tupleCV, uintCV } from '@stacks/transactions';
import { CONFIG } from '../src/config';

// Replays two real mainnet withdrawals that failed while three larger ones with
// the same shape succeeded (pool dlmm-pool-sbtc-usdcx-v-1-bps-10, router
// dlmm-liquidity-router-v-1-2, deny mode, one maybe-sent NFT condition per bin,
// deadline = sign time + 120 s, i.e. this kit's call). For each failed tx the
// per-bin balances below were read with get-bin-balances at the parent block of
// the block that mined it; the stale "ladder" reserves are back-solved from the
// min-x-amount / min-y-amount the tx actually carried. dlmm-core pays
// floor(amount * balance / bin-shares) and asserts x >= min-x, y >= min-y and
// min-x + min-y > 0, so a position that breaks any of those reverts the whole call.
//
// 0x9b5b63784efe4ab77164f2b3fd66506679146e184a34c3202dc4e97f38296df5 (77 bins):
//   active bin -188 would pay y = 7,600 but carried min-y-amount 124,407.
// 0xc385e00bc2d752bf1696557588cb623c91b0428829577cf126a84f47f61077fd (77 bins):
//   bin -205 had already flipped to all-Y (x-balance 0) but carried min-x-amount 219.

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP1DHNEB08A5ZM8KNZG3KQ3PN9ES52BB8MGV7EC0X';

interface Fixture {
  unsigned: number;
  userShares: bigint;
  chain: { x: bigint; y: bigint; shares: bigint } | 'unreadable';
  ladder: { x: bigint; y: bigint; shares: bigint };
}
let fixtures: Fixture[] = [];
let chainReads = 0;

vi.mock('../src/bitflow', async () => {
  const actual = await vi.importActual<typeof import('../src/bitflow')>('../src/bitflow');
  return {
    ...actual,
    fetchQuotesPool: async () => ({
      pool_token: POOL,
      token_x: CONFIG.BASE_TOKEN_CONTRACT,
      token_y: CONFIG.QUOTE_TOKEN_CONTRACT,
      active_bin: 312,
    }),
    fetchUserBins: async () => fixtures.map((f) => ({ bin_id: f.unsigned, userShares: String(f.userShares) })),
    fetchPoolBins: async () => ({
      success: true,
      bins: fixtures.map((f) => ({
        bin_id: f.unsigned,
        reserve_x: String(f.ladder.x),
        reserve_y: String(f.ladder.y),
        liquidity: String(f.ladder.shares),
        price: '0',
      })),
    }),
  };
});

// Answer the Hiro read-only endpoint the way mainnet does, so the real
// callReadOnly -> parseReadOnlyResponse -> getBinBalances path runs.
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
  const u = String(url);
  if (!u.includes('/get-bin-balances')) return realFetch(url as string, init);
  chainReads++;
  const arg = deserializeCV(JSON.parse(String(init?.body)).arguments[0]) as { value: bigint };
  const f = fixtures.find((x) => BigInt(x.unsigned) === BigInt(arg.value));
  if (!f || f.chain === 'unreadable') return new Response('upstream error', { status: 503 });
  const result = cvToHex(
    responseOkCV(
      tupleCV({ 'x-balance': uintCV(f.chain.x), 'y-balance': uintCV(f.chain.y), 'bin-shares': uintCV(f.chain.shares) }),
    ),
  );
  return new Response(JSON.stringify({ okay: true, result }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}) as typeof fetch;

const { prepareWithdrawLiquidity } = await import('../src/liquidity');

// What dlmm-core withdraw-liquidity would do with these minimums at chain state.
const coreRejects = (amount: bigint, minX: bigint, minY: bigint, chain: { x: bigint; y: bigint; shares: bigint }) => {
  const x = (amount * chain.x) / chain.shares;
  const y = (amount * chain.y) / chain.shares;
  if (minX + minY === BigInt(0)) return 'ERR_INVALID_AMOUNT (u1002): min-x + min-y = 0';
  if (x + y === BigInt(0)) return 'ERR_INVALID_AMOUNT (u1002): pays nothing';
  if (x < minX) return `ERR_MINIMUM_X_AMOUNT (u1022): pays ${x} < min ${minX}`;
  if (y < minY) return `ERR_MINIMUM_Y_AMOUNT (u1023): pays ${y} < min ${minY}`;
  return null;
};

const minsFor = async () => {
  const prepared = await prepareWithdrawLiquidity({ poolId: 'dlmm_6', signer: SIGNER, percentage: 100 });
  // stacks-tx-v7 list/tuple CVs: { type: 'list', value: [{ type: 'tuple', value: {...} }] }
  type Field = { value: bigint | string };
  const list = prepared.call.functionArgs[0] as unknown as { value: { value: Record<string, Field> }[] };
  const items = list.value.map((t) => t.value);
  return items.map((d) => ({
    signedBin: Number(d['bin-id'].value),
    amount: BigInt(d.amount.value),
    minX: BigInt(d['min-x-amount'].value),
    minY: BigInt(d['min-y-amount'].value),
  }));
};

const rejections = async () => {
  const out: string[] = [];
  for (const p of await minsFor()) {
    const f = fixtures.find((x) => x.unsigned - 500 === p.signedBin)!;
    if (f.chain === 'unreadable') continue;
    const why = coreRejects(p.amount, p.minX, p.minY, f.chain);
    if (why) out.push(`bin ${p.signedBin}: ${why}`);
  }
  return out;
};

beforeEach(() => {
  chainReads = 0;
  Object.assign(CONFIG, { LIQUIDITY_SLIPPAGE_BPS: 100, STACKS_CALL_MAX_RETRIES: 0 });
});

describe('withdraw minimums match what dlmm-core will pay', () => {
  it('active bin whose X/Y mix moved since the ladder snapshot (mainnet tx 0x9b5b6378, bin -188)', async () => {
    fixtures = [
      {
        unsigned: 312,
        userShares: BigInt(818946),
        chain: { x: BigInt(254546), y: BigInt(2634310), shares: BigInt(283830432) },
        // back-solved from the tx's min-x-amount 513 / min-y-amount 124,407 at 1% slippage
        ladder: { x: BigInt(179600), y: BigInt(43553000), shares: BigInt(283830432) },
      },
    ];
    expect(await rejections()).toEqual([]);
  });

  it('bin the price already crossed, now holding only Y (mainnet tx 0xc385e00b, bin -205)', async () => {
    fixtures = [
      {
        unsigned: 295,
        userShares: BigInt(953944),
        chain: { x: BigInt(0), y: BigInt(142337338), shares: BigInt(1132996888) },
        // back-solved from the tx's min-x-amount 219, min-y-amount 0
        ladder: { x: BigInt(262700), y: BigInt(0), shares: BigInt(1132996888) },
      },
    ];
    expect(await rejections()).toEqual([]);
  });

  it('dust position paying 1 unit: minimums must not both round to 0 (core ERR_INVALID_AMOUNT u1002)', async () => {
    const bin = { x: BigInt(1000), y: BigInt(0), shares: BigInt(1_000_000) };
    fixtures = [
      { unsigned: 320, userShares: BigInt(5_000_000), chain: { x: BigInt(9_000_000), y: BigInt(0), shares: BigInt(50_000_000) }, ladder: { x: BigInt(9_000_000), y: BigInt(0), shares: BigInt(50_000_000) } },
      { unsigned: 340, userShares: BigInt(1000), chain: bin, ladder: bin },
    ];
    expect(await rejections()).toEqual([]);
  });

  it('a large multi-bin withdrawal is only as good as its worst bin', async () => {
    const flat = (u: number) => ({
      unsigned: u,
      userShares: BigInt(1_000_000),
      chain: { x: BigInt(5_000_000), y: BigInt(0), shares: BigInt(100_000_000) },
      ladder: { x: BigInt(5_000_000), y: BigInt(0), shares: BigInt(100_000_000) },
    });
    fixtures = Array.from({ length: 30 }, (_, i) => flat(313 + i));
    // one bin near the active bin flipped between the snapshot and the sign
    fixtures[0] = { ...fixtures[0], chain: { x: BigInt(0), y: BigInt(400_000_000), shares: BigInt(100_000_000) } };
    expect(await rejections()).toEqual([]);
  });

  it('falls back to the ladder for a bin the chain read cannot return, and still withdraws it', async () => {
    fixtures = [
      { unsigned: 330, userShares: BigInt(1_000_000), chain: 'unreadable', ladder: { x: BigInt(5_000_000), y: BigInt(0), shares: BigInt(100_000_000) } },
    ];
    const mins = await minsFor();
    expect(mins).toHaveLength(1);
    expect(mins[0]).toMatchObject({ signedBin: -170, amount: BigInt(1_000_000), minX: BigInt(49_500), minY: BigInt(0) });
    expect(chainReads).toBeGreaterThan(0);
  });
});
