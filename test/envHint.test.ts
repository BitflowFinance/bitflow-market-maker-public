import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { missingEnvHint } from '../src/config';

const dirs: string[] = [];

const makeTempDir = (): string => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mm-env-hint-'));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('missingEnvHint', () => {
  it('returns null when the env file exists', () => {
    const dir = makeTempDir();
    const envFile = path.join(dir, '.env.sbtc');
    writeFileSync(envFile, 'POOL_ID=test\n');
    expect(missingEnvHint(envFile, 'sbtc', dir)).toBeNull();
  });

  it('suggests the exact cp command when a matching .example template exists', () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, '.env.sbtc.example'), 'EXECUTION_MODE=dry_run\n');
    const hint = missingEnvHint(path.join(dir, '.env.sbtc'), 'sbtc', dir);
    expect(hint).toContain('cp .env.sbtc.example .env.sbtc');
  });

  it('lists available pool templates when --pool has a typo', () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, '.env.sbtc.example'), 'EXECUTION_MODE=dry_run\n');
    writeFileSync(path.join(dir, '.env.stx.example'), 'EXECUTION_MODE=dry_run\n');
    const hint = missingEnvHint(path.join(dir, '.env.btc'), 'btc', dir);
    expect(hint).toContain('unknown --pool "btc"');
    expect(hint).toContain('sbtc, stx');
  });

  it('falls back cleanly when no templates exist in the directory', () => {
    const dir = makeTempDir();
    const hint = missingEnvHint(path.join(dir, '.env'), '', dir);
    expect(hint).toContain('not found');
    expect(hint).toContain('--env <path>');
  });
});
