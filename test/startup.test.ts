import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { portInUseMessage } from '../src/console/ports';
import { checkStartup, shippedProfiles, StartupFacts } from '../src/startup';

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';

const facts = (over: Partial<StartupFacts> = {}): StartupFacts => ({
  envFile: '/repo/.env.sbtc',
  envFileExists: true,
  poolProfile: 'sbtc',
  poolId: POOL,
  signerAddress: 'SP2J6ZY48GV1EZ5V2V5RB9MP66SW86PYKKNRV9EJ7',
  executionMode: 'dry_run',
  shippedProfiles: ['sbtc', 'stx'],
  ...over,
});

describe('startup checks', () => {
  it('passes a configured dry run without errors or warnings', () => {
    expect(checkStartup(facts())).toEqual({ errors: [], warnings: [] });
  });

  it('names the cp command when the profile ships a template but .env.<pool> is missing', () => {
    const { errors } = checkStartup(facts({ envFileExists: false, poolId: '' }));

    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('no env file at /repo/.env.sbtc');
    expect(errors[0]).toContain('cp .env.sbtc.example .env.sbtc');
  });

  it('lists the shipped profiles and the custom-name rule when --pool is a typo', () => {
    const { errors } = checkStartup(
      facts({ envFile: '/repo/.env.stx1', envFileExists: false, poolProfile: 'stx1', poolId: '' }),
    );

    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('--pool stx1 has no env file');
    expect(errors[0]).toContain('Shipped profiles: sbtc, stx');
    expect(errors[0]).toContain('BOT_PROFILE=sbtc or stx');
  });

  it('names a template when there is no env file and no --pool either', () => {
    const { errors } = checkStartup(facts({ envFile: '/repo/.env', envFileExists: false, poolProfile: '', poolId: '' }));

    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('start from a template: cp .env.sbtc.example .env.sbtc');
    expect(errors[0]).toContain('--pool sbtc');
  });

  it('accepts POOL_ID from the process environment when no env file is used', () => {
    expect(checkStartup(facts({ envFile: '/repo/.env.sbtc', envFileExists: false })).errors).toEqual([]);
  });

  it('names the env file when it exists but POOL_ID is empty', () => {
    const { errors } = checkStartup(facts({ poolId: '' }));

    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('POOL_ID is empty in /repo/.env.sbtc');
  });

  it('warns that a dry run without an address reads an empty wallet, and does not block it', () => {
    const { errors, warnings } = checkStartup(facts({ signerAddress: '' }));

    expect(errors).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('SIGNER_ADDRESS is unset');
    expect(warnings[0]).toContain('only live needs SIGNER_KEY');
  });

  it('leaves the missing signer to the live key check', () => {
    const { warnings } = checkStartup(facts({ signerAddress: '', executionMode: 'live' }));

    expect(warnings).toEqual([]);
  });
});

describe('shippedProfiles', () => {
  it('reads profile names off the template files and ignores .env and .env.example', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mm-startup-'));
    for (const name of ['.env.example', '.env.sbtc.example', '.env.stx.example', '.env.sbtc']) {
      writeFileSync(join(dir, name), '');
    }

    expect(shippedProfiles(dir)).toEqual(['sbtc', 'stx']);
  });

  it('returns an empty list for a directory it cannot read', () => {
    expect(shippedProfiles('/nonexistent/mm-startup')).toEqual([]);
  });
});

describe('console port messages', () => {
  it('names the variable that moves each port', () => {
    expect(portInUseMessage('api', 4173)).toContain('CONSOLE_API_PORT');
    expect(portInUseMessage('page', 5191)).toContain('CONSOLE_PAGE_PORT');
    expect(portInUseMessage('page', 5191)).toContain('5191');
  });
});
