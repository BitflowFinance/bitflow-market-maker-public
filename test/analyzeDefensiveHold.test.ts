import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('explains legacy defensive holds while preserving known and unrelated reason tags', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bitflow-analyze-'));
  try {
    const file = join(dir, 'metrics.jsonl');
    const reason = 'defensive (divergence 153bps); hold, no reposition';
    const rows = [
      { reason, reasonTag: 'other' },
      { reason },
      { reason, reasonTag: 'previously_classified' },
      { reason: 'unclassified hold', reasonTag: 'other' },
    ].map((fields, i) => ({ t: '2026-12-04T20:04:04Z', tickId: i + 1, decision: 'hold', ...fields }));
    writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n'));
    const report = execFileSync(process.execPath, ['--import', 'tsx', 'scripts/analyze-metrics.ts', file], { encoding: 'utf8' });
    expect(report).toContain('defensive_divergence=2 (50.0%)');
    expect(report).toContain('previously_classified=1 (25.0%)');
    expect(report).toContain('other=1 (25.0%)');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
