import { spawnSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  BacktestRow,
  binPathRows,
  parseRows,
  repositions,
  resolveCurrentWidth,
  widthTable,
} from '../src/backtestWidth';

const WIDTHS = [3, 4, 5, 6, 8, 10, 12];

// The exact rows a fresh clone writes: the first tick runs before .env.sbtc
// exists (POOL_ID unset, no_data, bin -1), the next one after copying it.
const freshCloneRows = [
  { t: '2026-12-03T00:11:32.749Z', decision: 'no_data', activeBinId: -1 },
  {
    t: '2026-12-03T00:11:40.395Z',
    decision: 'rebalance',
    activeBinId: 384,
    signals: { width: 6, size: 0.45, repoDrift: 6 },
  },
];

const tick = (minutes: number, bin: number, width = 13): BacktestRow => ({
  t: new Date(Date.UTC(2026, 11, 3, 0, 0) + minutes * 60_000).toISOString(),
  decision: 'hold',
  activeBinId: bin,
  signals: { width },
});

describe('backtest width logic', () => {
  it('drops ticks that never read the pool', () => {
    expect(binPathRows(freshCloneRows)).toHaveLength(1);
    expect(binPathRows([{ t: 'x', decision: 'hold' }])).toHaveLength(0);
  });

  it('counts no phantom reposition from a no_data first tick', () => {
    const rows = parseRows(freshCloneRows.map((r) => JSON.stringify(r)).join('\n') + '\nnot json\n');
    for (const w of WIDTHS) expect(repositions(rows, w)).toBe(0);
  });

  it('uses the recorded half-width as current, not the narrowest candidate', () => {
    expect(resolveCurrentWidth([tick(0, 440), tick(2, 441)], WIDTHS)).toEqual({ width: 13, source: 'recorded' });
    expect(resolveCurrentWidth([tick(0, 440)], WIDTHS, 8)).toEqual({ width: 8, source: 'flag' });
    expect(resolveCurrentWidth([{ t: 'x', activeBinId: 1 }], WIDTHS)).toEqual({ width: 3, source: 'assumed' });
  });

  it('adds the current width to the table and scores it 0% against itself', () => {
    const table = widthTable([tick(0, 440), tick(2, 441)], WIDTHS, 13, 10);
    const cur = table.filter((r) => r.current);
    expect(cur).toHaveLength(1);
    expect(cur[0].width).toBe(13);
    expect(cur[0].vsCurrent).toBe('0%');
    expect(cur[0].lvr).toBe(1);
  });

  it('does not extrapolate reps/day from under an hour of ticks', () => {
    const short = widthTable([tick(0, 400), tick(1, 420)], [3], 3, 10);
    expect(short[0].reps).toBe(1);
    expect(short[0].perDay).toBeNull();
    const long = widthTable([tick(0, 400), tick(60, 410), tick(120, 420)], [3], 3, 10);
    expect(long[0].perDay).toBeCloseTo(24, 5);
  });
});

describe('npm run backtest on a fresh-clone metrics file', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mm-backtest-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('reports the pair file width as current and no repositions', () => {
    const file = path.join(dir, 'metrics.sbtc.jsonl');
    writeFileSync(file, freshCloneRows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    // node + tsx's CLI rather than .bin/tsx, which is tsx.cmd on Windows.
    const tsxCli = path.join(__dirname, '..', 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const script = path.join(__dirname, '..', 'scripts', 'backtest-width.ts');
    const res = spawnSync(process.execPath, [tsxCli, script, file], {
      encoding: 'utf8',
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('bin-path ticks: 1');
    expect(res.stdout).toMatch(/^\s+6 .*<- current$/m);
    expect(res.stdout).not.toMatch(/^\s+3 .*<- current$/m);
    expect(res.stdout).not.toContain('11300');
    expect(res.stdout).not.toMatch(/\|\s+1\s/);
  }, 30_000);
});
