import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { expect, it } from 'vitest';

it('uses the limits recorded for each tick and distinguishes old rows without limits', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mm-analyze-'));
  try {
    const file = join(dir, 'history.jsonl');
    const row = (dBps: number, warnBps?: number, haltBps?: number) => ({
      t: '2026-12-02T00:00:00Z',
      tickId: 1,
      decision: 'hold',
      signals: { dBps },
      divergenceLimits: warnBps === undefined ? undefined : { warnBps, haltBps },
    });
    const rows = [
      row(150, 150, 250), row(151, 150, 250), row(250, 150, 250), row(251, 150, 250),
      row(151, 80, 150), row(270),
    ];
    writeFileSync(file, rows.map(item => JSON.stringify(item)).join('\n'));
    const report = execFileSync(
      process.execPath,
      [require.resolve('tsx/cli'), 'scripts/analyze-metrics.ts', file],
      { encoding: 'utf8' },
    );

    expect(report).toContain('4 ticks: above warn (>150 bps): 3   above halt (>250 bps): 1');
    expect(report).toContain('1 tick: above warn (>80 bps): 1   above halt (>150 bps): 1');
    expect(report).toContain('1 tick without recorded limits');
    expect(report).toContain('peak: 270');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
