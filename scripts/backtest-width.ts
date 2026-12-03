// Back-test curve width against the RECORDED active-bin path (metrics JSONL).
// For each candidate half-width W it replays the reposition rule (recenter when the
// active bin leaves [center-W, center+W]) and counts repositions -- the concrete,
// measured churn driver (each reposition realizes adverse selection + costs fees).
// LVR is shown as a ~1/width scaling relative to the current width (standard
// concentrated-LP result: narrower range = higher liquidity density = more adverse
// flow), so the two columns together bound the win from widening.
//
// Usage:
//   npm run backtest                         # data/metrics.sbtc.jsonl, last 72h + full
//   npm run backtest -- --pool stx           # data/metrics.<pool>.jsonl
//   npm run backtest -- --hours 24           # rolling window only
//   npm run backtest -- data/metrics.jsonl --widths 3,4,6,8,10
//   npm run backtest -- --current 6        # compare against this half-width
//
// "current" is the half-width of the latest recorded tick (signals.width), so it
// follows the pair file (6 for sBTC, 13 for STX) and is always in the table.
// Ticks with no pool read (decision "no_data", activeBinId -1) are skipped.
// Below one hour of history reps/day is shown as "-" rather than extrapolated.
//
// Runs with tsx and no build step; the pure logic lives in src/backtestWidth.ts.

import { readFileSync } from 'fs';
import {
  BacktestRow,
  MIN_RATE_SPAN_HOURS,
  parseRows,
  resolveCurrentWidth,
  spanHours,
  widthTable,
} from '../src/backtestWidth';

const BIN_STEP_BPS = 10; // Both competition pools use a 10 bps bin step.

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const pool = flag('--pool');
const file =
  args.find((a, i) => !a.startsWith('--') && args[i - 1]?.startsWith('--') !== true) ||
  (pool ? `data/metrics.${pool}.jsonl` : 'data/metrics.sbtc.jsonl');
const hoursArg = flag('--hours') ? Number(flag('--hours')) : undefined;
const widths = (flag('--widths') || '3,4,5,6,8,10,12').split(',').map((s) => Math.max(1, Math.floor(Number(s))));
const currentArg = flag('--current') ? Number(flag('--current')) : undefined;

const load = (path: string): BacktestRow[] => {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    console.error(`cannot read ${path}: ${(err as Error).message}`);
    process.exit(1);
  }
  return parseRows(raw);
};

const rows = load(file);
if (rows.length === 0) {
  console.error(`no bin rows in ${file} (ticks without a pool read are skipped; run a tick with --pool first)`);
  process.exit(1);
}
const current = resolveCurrentWidth(rows, widths, currentArg);
const sourceLabel =
  current.source === 'recorded' ? 'from the last tick' : current.source === 'flag' ? 'from --current' : 'assumed: no width recorded';
console.log(`file: ${file}   bin-path ticks: ${rows.length}   current half-width: ${current.width} (${sourceLabel})`);

const report = (slice: BacktestRow[], label: string): void => {
  const h = spanHours(slice);
  console.log(`\n== ${label}: ${slice.length} ticks over ${h.toFixed(1)}h ==`);
  console.log(
    `${'W(±bins)'.padStart(9)} ${'range'.padStart(7)} | ${'reps'.padStart(6)} ${'reps/day'.padStart(9)} | ${'vs cur'.padStart(7)} | ${'LVR~1/W'.padStart(8)}`,
  );
  for (const r of widthTable(slice, widths, current.width, BIN_STEP_BPS)) {
    const perDay = r.perDay === null ? '-' : r.perDay.toFixed(1);
    console.log(
      `${String(r.width).padStart(9)} ${(`±${r.rangePct.toFixed(1)}%`).padStart(7)} | ${String(r.reps).padStart(6)} ${perDay.padStart(9)} | ${r.vsCurrent.padStart(7)} | ${`${r.lvr.toFixed(2)}x`.padStart(8)}${r.current ? '  <- current' : ''}`,
    );
  }
  if (h < MIN_RATE_SPAN_HOURS) {
    console.log(`(under ${MIN_RATE_SPAN_HOURS}h of history: reps/day not extrapolated)`);
  }
};

if (hoursArg && hoursArg > 0) {
  const cutoff = new Date(rows[rows.length - 1].t).getTime() - hoursArg * 3_600_000;
  report(rows.filter((r) => new Date(r.t).getTime() >= cutoff), `rolling ${hoursArg}h`);
} else {
  const cutoff = new Date(rows[rows.length - 1].t).getTime() - 72 * 3_600_000;
  report(rows.filter((r) => new Date(r.t).getTime() >= cutoff), 'rolling 72h');
  report(rows, 'full history');
}
console.log();
