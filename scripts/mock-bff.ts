/**
 * Local mock of the Bitflow BFF v2 API, backed by the repo's own captured
 * fixtures (test/fixtures/bff.json).
 *
 * Why this exists: the live BFF v2 upstream can stall (504 / no response) and
 * then every dry-run tick freezes on `snapshot_fetch_failed`, so there is no
 * way to exercise the strategy offline. This server answers the same routes
 * with the same payload shapes, so `npm run tick -- --pool sbtc` works with
 * no network and no signer.
 *
 * The captured fixture is from 2026-09-15, so its price ladder no longer
 * matches the market and the divergence guardrail would halt every tick with
 * `broken_market`. The mock therefore shifts the ladder (one factor, same
 * shape) onto the live CoinGecko reference the bot's own feed uses, so the
 * simulated pool sits at the market price. Reserves stay as captured.
 *
 * Usage:
 *   npx tsx scripts/mock-bff.ts --port 8099
 *   BFF_API_BASE_URL=http://127.0.0.1:8099/api npm run tick -- --pool sbtc
 *
 *   --mode stall      accept the request and never answer (a BFF whose
 *                     upstream hangs)
 *   --mode degraded   answer 504 (a BFF whose upstream is timing out)
 *
 * Development aid only: mainnet-shaped fixtures, not live pool state. It never
 * signs or broadcasts anything.
 */
import { createServer } from 'http';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

interface Json {
  [key: string]: unknown;
}

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = JSON.parse(
  readFileSync(join(here, '..', 'test', 'fixtures', 'bff.json'), 'utf8'),
) as Json;

const PRICE_SCALE = 1e8;

const tokens = {
  tokens: [
    {
      contract_address: 'SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4.sbtc-token',
      symbol: 'sBTC',
      name: 'sBTC',
      decimals: 8,
      asset_name: 'sbtc-token',
    },
    {
      contract_address: 'SP120SBRBQJ00MCWS7TM5R8WJNTTKD5K0HFRC2CNE.usdcx',
      symbol: 'USDCx',
      name: 'USDCx',
      decimals: 6,
      asset_name: 'usdcx',
    },
    {
      contract_address: 'SM1793C4R5PZ4NS4VQ4WMP7SKKYVH8JZEWSZ9HCCR.token-stx-v-1-2',
      symbol: 'STX',
      name: 'STX',
      decimals: 6,
      asset_name: 'token-stx-v-1-2',
    },
  ],
};

const status = { ready: true, tip_lag: 0, state_height: 8999361, chain_tip: 8999361 };

const referenceIdFor = (poolId: string): string =>
  poolId.includes('stx-usdcx') ? 'blockstack' : 'bitcoin';

// Human price (quote per base) -> the bot's units: quote-micro per base-micro.
const botUnits = (humanPrice: number, baseDecimals: number, quoteDecimals: number): number =>
  humanPrice * Math.pow(10, quoteDecimals - baseDecimals);

const livePrice = async (poolId: string): Promise<number | null> => {
  const id = referenceIdFor(poolId);
  try {
    const res = await fetch(
      `https://api.coingecko.com/api/v3/simple/price?ids=${id}&vs_currencies=usd`,
      { headers: { 'User-Agent': 'bitflow-local-mock/1.0' } },
    );
    if (!res.ok) return null;
    const body = (await res.json()) as Record<string, { usd?: number }>;
    const price = body[id]?.usd;
    return typeof price === 'number' ? price : null;
  } catch {
    return null;
  }
};

const poolFor = (poolId: string): Json => {
  const pool = { ...(fixtures.v2 as Json).pool } as Json;
  pool.pool_id = poolId;
  if (poolId.includes('stx-usdcx')) {
    pool.token_x = 'SM1793C4R5PZ4NS4VQ4WMP7SKKYVH8JZEWSZ9HCCR.token-stx-v-1-2';
  } else {
    pool.token_x = 'SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4.sbtc-token';
  }
  pool.token_y = 'SP120SBRBQJ00MCWS7TM5R8WJNTTKD5K0HFRC2CNE.usdcx';
  return pool;
};

const binsFor = async (poolId: string): Promise<Json> => {
  const bins = { ...(fixtures.v2 as Json).bins } as Json;
  const list = ([...(bins.bins as Json[])] || []).map((b) => ({ ...b }));
  bins.pool_id = poolId;

  const isStx = poolId.includes('stx-usdcx');
  const baseDecimals = isStx ? 6 : 8;
  const quoteDecimals = 6;

  const active = list.find((b) => Number(b.bin_id) === 139) ?? list[0];
  const captured = Number(active?.price ?? 0);
  const price = await livePrice(poolId);
  if (!price || !captured) return bins;

  const target = botUnits(price, baseDecimals, quoteDecimals) * PRICE_SCALE;
  const factor = target / captured;
  bins.bins = list.map((b) => ({
    ...b,
    price: String(Math.round(Number(b.price) * factor)),
  }));
  bins.price_shifted_to = price;
  bins.price_shift_factor = factor;
  return bins;
};

const send = (
  res: { writeHead: (a: number, b: unknown) => void; end: (b?: string) => void },
  code: number,
  body: Json,
): void => {
  const payload = JSON.stringify(body);
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
};

type Mode = 'ok' | 'stall' | 'degraded';

const modeArg = process.argv.indexOf('--mode');
const mode: Mode = (modeArg > 0 ? process.argv[modeArg + 1] : 'ok') as Mode;

const server = createServer((req, res) => {
  const path = (req.url || '').split('?')[0];
  const segments = path.split('/').filter(Boolean);
  const json = (code: number, body: Json): void => send(res, code, body);

  // --mode stall: accept the request and never answer, which is how a BFF
  // whose upstream hangs looks from the client side.
  // --mode degraded: answer 504 like a BFF whose upstream is timing out.
  if (mode === 'stall') return;
  if (mode === 'degraded') return json(504, { message: 'The upstream server is timing out' });

  void (async () => {
    if (segments.includes('tokens')) return json(200, tokens);
    if (segments.includes('status')) return json(200, status);
    if (segments.includes('current-bins')) return json(200, (fixtures.v2 as Json).currentBins);
    if (segments.includes('positions')) return json(200, (fixtures.v1 as Json).positions);
    if (segments.includes('bins')) {
      const poolId = segments[segments.length - 1] || '';
      return json(200, await binsFor(poolId));
    }
    if (segments.includes('pools')) {
      const poolId = segments[segments.length - 1] || '';
      if (segments.includes('app')) return json(200, { poolId, poolContract: poolId });
      return json(200, poolFor(poolId));
    }
    return json(404, { detail: 'not found', path });
  })();
});

const portArg = process.argv.indexOf('--port');
const port = portArg > 0 ? Number(process.argv[portArg + 1]) : 8099;
server.listen(port, '127.0.0.1', () => {
  console.log(
    `mock BFF v2 listening on http://127.0.0.1:${port}/api ` +
      `(fixtures: test/fixtures/bff.json, mode: ${mode})`,
  );
});
