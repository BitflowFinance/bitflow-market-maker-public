// Unit tests for the startup validation (src/startup.ts).
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { envSetupHint, validateStartupConfig, type StartupConfigInput } from '../src/startup';

const VALID_SIGNER = 'SP1A2Y77ZB6B2WJE90HBT11PTJN0R5362KBXNJG2J';
const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';

let dir = '';
let missingFile = '';
let existingFile = '';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'startup-test-'));
  missingFile = join(dir, '.env.nosuch');
  existingFile = join(dir, '.env.sbtc');
  writeFileSync(existingFile, `POOL_ID=${POOL}\nSIGNER_ADDRESS=${VALID_SIGNER}\n`);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const base = (over: Partial<StartupConfigInput>): StartupConfigInput => ({
  envFile: existingFile,
  poolProfile: 'sbtc',
  poolId: POOL,
  signerAddress: VALID_SIGNER,
  needsPool: true,
  ...over,
});

describe('envSetupHint', () => {
  it('names the pair example file for a profile', () => {
    expect(envSetupHint('sbtc')).toBe('cp .env.sbtc.example .env.sbtc');
    expect(envSetupHint('stx')).toBe('cp .env.stx.example .env.stx');
  });

  it('names the default example file without a profile', () => {
    expect(envSetupHint('')).toBe('cp .env.example .env');
  });
});

describe('validateStartupConfig', () => {
  it('passes a complete setup', () => {
    expect(validateStartupConfig(base({}))).toEqual([]);
  });

  it('missing file + unset pool reports one error with the exact copy command', () => {
    const errors = validateStartupConfig(
      base({ envFile: missingFile, poolProfile: 'nosuch', poolId: '', signerAddress: VALID_SIGNER }),
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('POOL_ID is unset');
    expect(errors[0]).toContain(missingFile);
    expect(errors[0]).toContain('cp .env.nosuch.example .env.nosuch');
  });

  it('missing file + unset signer reports the copy command', () => {
    const errors = validateStartupConfig(
      base({ envFile: missingFile, poolProfile: 'nosuch', signerAddress: '' }),
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('SIGNER_ADDRESS is unset');
    expect(errors[0]).toContain('cp .env.nosuch.example .env.nosuch');
  });

  it('existing file + unset pool names the file', () => {
    const errors = validateStartupConfig(base({ poolId: '' }));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('POOL_ID is unset');
    expect(errors[0]).toContain(existingFile);
  });

  it('existing file + unset signer names the file', () => {
    const errors = validateStartupConfig(base({ signerAddress: '' }));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('SIGNER_ADDRESS is unset');
    expect(errors[0]).toContain(existingFile);
  });

  it('invalid signer address is rejected', () => {
    const errors = validateStartupConfig(base({ signerAddress: 'not-an-address' }));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('not a valid Stacks address');
  });

  it('env-var-only setup with no file passes', () => {
    // POOL_ID / SIGNER_ADDRESS passed through the shell (CI, Docker) need no
    // file at all.
    expect(
      validateStartupConfig(base({ envFile: missingFile, poolProfile: '', poolId: POOL })),
    ).toEqual([]);
  });

  it('bridge withdrawals need a signer but no pool', () => {
    expect(
      validateStartupConfig(base({ poolId: '', needsPool: false })),
    ).toEqual([]);
    const errors = validateStartupConfig(
      base({ poolId: '', signerAddress: '', needsPool: false }),
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('SIGNER_ADDRESS is unset');
  });
});
