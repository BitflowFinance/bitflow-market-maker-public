import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, expect, it } from 'vitest';

const dir = mkdtempSync(join(tmpdir(), 'pnl-watch-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function report(times: string[]): string {
  const file = join(dir, 'metrics.stx.jsonl');
  const rows = times.map((t, i) => JSON.stringify({
    t, portfolioValue: 10 + i, pnlVsHodl: i, executed: true, planType: 'reposition',
  }));
  writeFileSync(file, rows.join('\n'));
  return execFileSync(process.execPath, [require.resolve('tsx/cli'), resolve('scripts/pnl-watch.ts'), file], {
    encoding: 'utf8',
  });
}

const first = '2026-12-04T00:00:00Z';
it.each([[first], [first, first]])('waits for elapsed time before reporting rates', (...times) => {
  const out = report(times);
  expect(out).toContain('0.0h observed');
  expect(out).not.toMatch(/\/h[,)]|\/day\)/);
  expect(out).toMatch(/repositions\s+\d+/);
});

it('uses observed time for rates once a later tick exists', () => {
  const out = report([first, '2026-12-04T02:00:00Z']);
  expect(out).toContain('2.0h observed');
  expect(out).toMatch(/nominal change\s+\+\$1\.00\s+\(\+\$0\.50\/h, \+\$12\.00\/day\)/);
  expect(out).toMatch(/repositions\s+2\s+\(24\.0\/day\)/);
});
