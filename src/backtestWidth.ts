// Pure logic behind `npm run backtest` (scripts/backtest-width.ts), kept here so
// it is type-checked and unit-tested with the rest of the bot.

export interface BacktestRow {
  t: string;
  decision?: string;
  activeBinId?: number;
  signals?: Record<string, number>;
}

// Rows that carry a real active bin. A tick that never read the pool (POOL_ID
// unset, which is the first tick on every fresh clone before the env file is
// copied) is recorded with decision "no_data" and activeBinId -1. Counting it
// would add a phantom reposition from bin -1 to the first real bin at every width.
export const binPathRows = (rows: BacktestRow[]): BacktestRow[] =>
  rows.filter(
    (r) =>
      r.decision !== 'no_data' &&
      typeof r.activeBinId === 'number' &&
      Number.isInteger(r.activeBinId) &&
      r.activeBinId >= 0,
  );

export const parseRows = (raw: string): BacktestRow[] => {
  const rows: BacktestRow[] = [];
  for (const line of raw.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try {
      rows.push(JSON.parse(s) as BacktestRow);
    } catch {
      // skip malformed
    }
  }
  return binPathRows(rows);
};

// Replays the reposition rule (recenter when the active bin leaves
// [center-W, center+W]) and counts repositions.
export const repositions = (rows: BacktestRow[], w: number): number => {
  if (rows.length === 0) return 0;
  let center = rows[0].activeBinId as number;
  let reps = 0;
  for (const r of rows) {
    const b = r.activeBinId as number;
    if (Math.abs(b - center) > w) {
      reps += 1;
      center = b;
    }
  }
  return reps;
};

export const spanHours = (rows: BacktestRow[]): number =>
  rows.length < 2
    ? 0
    : (new Date(rows[rows.length - 1].t).getTime() - new Date(rows[0].t).getTime()) / 3_600_000;

export interface CurrentWidth {
  width: number;
  source: 'flag' | 'recorded' | 'assumed';
}

// The half-width the bot is running now: an explicit --current wins, then the
// width the latest recorded tick used (signals.width, which already includes M2
// vol scaling), and only then the narrowest candidate. The pair files default to
// 6 (sBTC) and 13 (STX), so assuming the narrowest candidate (3) compared every
// row against a width the bot never used.
export const resolveCurrentWidth = (
  rows: BacktestRow[],
  widths: number[],
  explicit?: number,
): CurrentWidth => {
  if (explicit !== undefined && Number.isFinite(explicit) && explicit >= 1) {
    return { width: Math.floor(explicit), source: 'flag' };
  }
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const w = rows[i].signals?.width;
    if (typeof w === 'number' && Number.isFinite(w) && w >= 1) return { width: Math.floor(w), source: 'recorded' };
  }
  return { width: Math.min(...widths), source: 'assumed' };
};

export const withCurrent = (widths: number[], current: number): number[] =>
  Array.from(new Set([...widths, current])).sort((a, b) => a - b);

// Below one hour of history a per-day rate is an extrapolation of a handful of
// ticks (two ticks seconds apart read as thousands of repositions a day).
export const MIN_RATE_SPAN_HOURS = 1;

export interface WidthRow {
  width: number;
  rangePct: number;
  reps: number;
  perDay: number | null;
  vsCurrent: string;
  lvr: number;
  current: boolean;
}

export const widthTable = (
  rows: BacktestRow[],
  widths: number[],
  currentWidth: number,
  binStepBps: number,
): WidthRow[] => {
  const h = spanHours(rows);
  const base = repositions(rows, currentWidth);
  return withCurrent(widths, currentWidth).map((w) => {
    const reps = repositions(rows, w);
    let vsCurrent: string;
    if (base > 0) vsCurrent = `${(((reps - base) / base) * 100).toFixed(0)}%`;
    else vsCurrent = reps === 0 ? '0%' : `+${reps}`;
    return {
      width: w,
      rangePct: ((2 * w + 1) * binStepBps) / 100,
      reps,
      perDay: h >= MIN_RATE_SPAN_HOURS ? (reps / h) * 24 : null,
      vsCurrent,
      lvr: currentWidth / w,
      current: w === currentWidth,
    };
  });
};
