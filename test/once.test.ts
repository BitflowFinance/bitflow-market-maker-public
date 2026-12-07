import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// A --once tick with no pool configured used to exit 0 while doing nothing
// (decision="no_data"), which reads as success. It must now fail loud and
// tell the operator to copy the pair env file.
describe('--once tick without POOL_ID', () => {
  it('exits non-zero and names the env file to copy', async () => {
    const root = join(process.cwd(), 'src', 'index.ts');
    const tsx = join(process.cwd(), 'node_modules', '.bin', 'tsx');
    const emptyDir = mkdtempSync(join(tmpdir(), 'mm-once-no-pool-'));
    try {
      const { code, output } = await new Promise<{
        code: number | null;
        output: string;
      }>((resolvePromise) => {
        execFile(
          tsx,
          [root, '--once', '--pool', 'sbtc'],
          { cwd: emptyDir, timeout: 60000 },
          (err, stdout, stderr) => {
            resolvePromise({
              code: err ? (err as { code?: number }).code ?? 1 : 0,
              output: `${stdout}\n${stderr}`,
            });
          },
        );
      });
      expect(code).toBe(1);
      expect(output).toContain('POOL_ID is not set');
      expect(output).toContain('cp .env.sbtc.example .env.sbtc');
    } finally {
      rmSync(emptyDir, { force: true, recursive: true });
    }
  });
});
