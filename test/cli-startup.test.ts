// CLI integration tests for the startup validation: spawn the real entry
// point and assert it fails fast (before any network call) on a missing or
// unfinished setup, and names the exact fix.
//
// These spawn tsx, so each case takes a few seconds; no network is touched —
// the validation fires before the BFF probe, which the tests assert by
// requiring the output to NOT contain 'BFF reachable'.
import { execFile } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { promisify } from 'util';
import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const ROOT = join(__dirname, '..');
const TSX = join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const ENTRY = join(ROOT, 'src', 'index.ts');
const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';

const cleanEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env };
  for (const k of ['POOL_ID', 'POOL_PROFILE', 'ENV_FILE', 'SIGNER_ADDRESS', 'SIGNER_KEY']) {
    delete env[k];
  }
  return env;
};

const runTick = async (args: string[]): Promise<{ code: number; output: string }> => {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [TSX, ENTRY, ...args], {
      cwd: ROOT,
      env: cleanEnv(),
      timeout: 60_000,
    });
    return { code: 0, output: `${stdout}\n${stderr}` };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? -1, output: `${e.stdout ?? ''}\n${e.stderr ?? ''}` };
  }
};

describe('cli startup validation', () => {
  it(
    'missing pair env file exits 1 with the exact copy command, before any network call',
    async () => {
      const profile = `nosuch-${Date.now()}`;
      const { code, output } = await runTick(['--once', '--pool', profile]);
      expect(code).toBe(1);
      expect(output).toContain('POOL_ID is unset');
      expect(output).toContain('does not exist');
      expect(output).toContain(`cp .env.${profile}.example .env.${profile}`);
      expect(output).not.toContain('BFF reachable');
    },
    60_000,
  );

  it(
    'unset signer exits 1 with a signer error, before any network call',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'cli-startup-'));
      try {
        const envFile = join(dir, '.env.empty-signer');
        writeFileSync(envFile, `POOL_ID=${POOL}\nSIGNER_ADDRESS=\nEXECUTION_MODE=dry_run\n`);
        const { code, output } = await runTick(['--once', '--env', envFile, '--pool', 'sbtc']);
        expect(code).toBe(1);
        expect(output).toContain('SIGNER_ADDRESS is unset');
        expect(output).toContain(envFile);
        expect(output).not.toContain('BFF reachable');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
