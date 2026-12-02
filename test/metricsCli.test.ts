import { spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { createRequire } from 'module';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const root = resolve(__dirname, '..');
const loader = createRequire(join(root, 'package.json')).resolve('tsx');
let cwd: string;

beforeAll(() => {
  cwd = mkdtempSync(join(tmpdir(), 'mm-metrics-cli-'));
  mkdirSync(join(cwd, 'data'));
  for (const pool of ['sbtc', 'stx']) {
    writeFileSync(
      join(cwd, 'data', `metrics.${pool}.jsonl`),
      JSON.stringify({
        t: '2026-12-01T00:00:00.000Z',
        tickId: 1,
        pool,
        decision: 'hold',
        portfolioValue: pool === 'stx' ? 100 : 200,
        pnlVsHodl: 0,
        executed: false,
      }) + '\n',
    );
  }
});

afterAll(() => rmSync(cwd, { recursive: true, force: true }));

for (const script of ['analyze-metrics.ts', 'pnl-watch.ts']) {
  describe(script, () => {
    const run = (args: string[]) =>
      spawnSync(process.execPath, ['--import', loader, join(root, 'scripts', script), ...args], {
        cwd,
        encoding: 'utf8',
        timeout: 10_000,
      });

    it.each([['--pool', 'stx'], ['--pool=stx']])('selects STX with %j', (...args) => {
      const result = run(args);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('data/metrics.stx.jsonl');
      expect(result.stdout).not.toContain('data/metrics.sbtc.jsonl');
    });

    it('keeps the default sBTC file', () => {
      const result = run([]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('data/metrics.sbtc.jsonl');
    });

    it('lets an explicit file override the pool profile', () => {
      const result = run(['data/metrics.sbtc.jsonl', '--pool=stx']);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('data/metrics.sbtc.jsonl');
      expect(result.stdout).not.toContain('data/metrics.stx.jsonl');
    });
  });
}
