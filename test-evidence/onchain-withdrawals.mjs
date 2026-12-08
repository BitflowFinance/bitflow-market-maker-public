// Read-only check of real mainnet withdrawals through the DLMM liquidity router.
// Not part of `npm test`: it calls the public Hiro API (no keys, no signing, no
// broadcast). Output: test-evidence/onchain-withdrawals.txt.
//
//   node test-evidence/onchain-withdrawals.mjs [pages=40]   (50 router txs per page; the output here used 190)
//
// 1. Pages the router's most recent txs and counts every failure by function and code.
// 2. Lists `withdraw-liquidity-same-multi` calls of 5+ bins (the kit's withdrawal
//    entrypoint) with their bin count, result and how many seconds before the
//    deadline they were mined.
// 3. For each failed one, reads the pool's active bin and the bin balances at the
//    parent block and applies dlmm-core's per-bin rule
//    x = floor(amount * x-balance / bin-shares) >= min-x (same for y)
//    to the positions within 4 bins of the active bin.
import { cvToHex, hexToCV, cvToJSON, uintCV } from '@stacks/transactions';

const API = process.env.HIRO_API || 'https://api.mainnet.hiro.so';
const ROUTER = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-liquidity-router-v-1-2';
const CENTER_BIN = 500; // dlmm-core CENTER_BIN_ID = NUM_OF_BINS / 2
const pages = Number(process.argv[2] || 40);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(path, init) {
  for (let i = 0; ; i++) {
    const res = await fetch(API + path, init);
    if (res.ok) return res.json();
    if (i >= 4) throw new Error(`${res.status} ${path}`);
    await sleep(1500 * (i + 1));
  }
}
async function readOnly(contract, fn, args, tip) {
  const [addr, name] = contract.split('.');
  const body = JSON.stringify({ sender: addr, arguments: args.map((a) => cvToHex(a)) });
  const r = await get(`/v2/contracts/call-read/${addr}/${name}/${fn}?tip=${tip.replace(/^0x/, '')}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body,
  });
  if (!r.okay) throw new Error(`${fn}: ${r.cause}`);
  return cvToJSON(hexToCV(r.result));
}

const txs = new Map();
for (let p = 0; p < pages; p++) {
  const r = await get(`/extended/v1/address/${ROUTER}/transactions?limit=50&offset=${p * 50}`);
  for (const t of r.results) if (t.tx_type === 'contract_call') txs.set(t.tx_id, t);
  await sleep(300);
}
const all = [...txs.values()];
const times = all.map((t) => t.block_time_iso).sort();
console.log(`# ${all.length} router contract calls, ${times[0]} .. ${times.at(-1)} (read ${new Date().toISOString()})`);

const fails = new Map();
for (const t of all) {
  if (t.tx_status === 'success') continue;
  const k = `${t.contract_call.function_name} ${t.tx_result.repr}`;
  fails.set(k, (fails.get(k) || 0) + 1);
}
console.log('\n## Failures by function and result (u5009 = ERR_DEADLINE_PASSED)');
for (const [k, n] of [...fails].sort((a, b) => b[1] - a[1])) console.log(`${String(n).padStart(4)}  ${k}`);
console.log(`u5009 count: ${[...fails].filter(([k]) => k.includes('u5009')).reduce((s, [, n]) => s + n, 0)}`);

const args = (t) => Object.fromEntries(t.contract_call.function_args.map((a) => [a.name, a]));
const multi = all
  .filter((t) => t.contract_call.function_name === 'withdraw-liquidity-same-multi')
  .map((t) => {
    const a = args(t);
    const positions = cvToJSON(hexToCV(a.positions.hex)).value.map((p) => ({
      pool: p.value['pool-trait'].value,
      bin: Number(p.value['bin-id'].value),
      amount: BigInt(p.value.amount.value),
      minX: BigInt(p.value['min-x-amount'].value),
      minY: BigInt(p.value['min-y-amount'].value),
    }));
    const dl = /u(\d+)/.exec(a['deadline-time'].repr);
    return { t, positions, slack: dl ? Number(dl[1]) - t.block_time : null };
  })
  .filter((w) => w.positions.length >= 5)
  .sort((a, b) => a.t.block_time - b.t.block_time);

console.log('\n## withdraw-liquidity-same-multi with 5+ bins');
console.log('mined (UTC)       sender      nonce bins status                   result      mined s before deadline  fee uSTX');
for (const { t, positions, slack } of multi) {
  console.log(`${t.block_time_iso.slice(0, 16).replace('T', ' ')}  ${t.sender_address.slice(0, 10)}  ${String(t.nonce).padStart(5)} ${String(positions.length).padStart(4)} ` +
    `${t.tx_status.padEnd(24)} ${t.tx_result.repr.startsWith('(ok') ? '(ok ...)   ' : t.tx_result.repr.padEnd(11)} ` +
    `${String(slack).padStart(6)}                  ${t.fee_rate}`);
}
const failed = multi.filter((w) => w.t.tx_status !== 'success');
console.log(`total ${multi.length}, failed ${failed.length}, failed after the deadline ${failed.filter((w) => w.slack < 0).length}`);

console.log('\n## Failed ones: dlmm-core per-bin check at the parent block, bins within 4 of the active bin');
for (const { t, positions } of failed) {
  const parent = await get(`/extended/v1/block/${t.parent_block_hash}`);
  const pool = positions[0].pool;
  const active = Number((await readOnly(pool, 'get-active-bin-id', [], parent.index_block_hash)).value.value);
  const near = positions.filter((p) => Math.abs(p.bin - active) <= 4);
  const bad = [];
  for (const p of near) {
    const b = (await readOnly(pool, 'get-bin-balances', [uintCV(p.bin + CENTER_BIN)], parent.index_block_hash)).value.value;
    const xb = BigInt(b['x-balance'].value), yb = BigInt(b['y-balance'].value), sh = BigInt(b['bin-shares'].value);
    const x = sh > 0n ? (p.amount * xb) / sh : 0n, y = sh > 0n ? (p.amount * yb) / sh : 0n;
    if (x < p.minX) bad.push(`bin ${p.bin}: pays x ${x} < min-x ${p.minX} (u1022)`);
    if (y < p.minY) bad.push(`bin ${p.bin}: pays y ${y} < min-y ${p.minY} (u1023)`);
    await sleep(200);
  }
  console.log(`${t.tx_id.slice(0, 12)} nonce ${t.nonce}, active bin ${active} at parent block ${parent.height}: ` +
    (bad.length ? bad.join('; ') : `no failing bin among ${near.length} near-active positions (state may have moved inside the block)`));
}
