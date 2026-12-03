import { spawnSync } from 'child_process';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { onceExitCode } from '../src/onceExit';

describe('onceExitCode', () => {
  it('passes only a completed tick', () => {
    expect(onceExitCode('rebalance')).toBe(0);
    expect(onceExitCode('hold')).toBe(0);
    expect(onceExitCode('frozen')).toBe(2);
    expect(onceExitCode('no_data')).toBe(2);
    expect(onceExitCode(null)).toBe(2);
  });
});

describe('npm run tick on a frozen tick', () => {
  // Real process, offline: the BFF points at a refused port and the kill switch
  // freezes the tick before any other read. This used to exit 0.
  it('exits 2 and says why', () => {
    const tsx = join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const run = spawnSync(process.execPath, [tsx, 'src/index.ts', '--once', '--env', '.env.sbtc.example'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: {
        ...process.env,
        KILL_SWITCH: 'true',
        BFF_API_BASE_URL: 'http://127.0.0.1:9/api',
        STACKS_CALL_MAX_RETRIES: '0',
        EXECUTION_MODE: 'dry_run',
        LOG_PRETTY: 'false',
      },
      timeout: 30_000,
    });
    const out = run.stdout + run.stderr;
    expect(run.status).toBe(2);
    expect(out).toContain('decision=\\"frozen\\"');
    expect(out).toContain('--once tick did not complete');
  }, 30_000);
});
