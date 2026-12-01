import { describe, expect, it } from 'vitest';
import { StartupInput, startupProblems } from '../src/startup';

const OK_ADDRESS = 'SP36RKK300MAZFFBREVM8CZ0NEQ8SW0TCCYB5J80F';

const base = (over: Partial<StartupInput> = {}): StartupInput => ({
  envFile: '/repo/.env.sbtc',
  envFileExists: true,
  envFileExplicit: false,
  poolProfile: 'sbtc',
  poolId: 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10',
  signerAddress: OK_ADDRESS,
  executionMode: 'dry_run',
  signerKeySet: false,
  availableEnvFiles: ['.env.sbtc', '.env.stx'],
  ...over,
});

describe('startupProblems', () => {
  it('accepts a complete dry-run env file', () => {
    expect(startupProblems(base())).toEqual([]);
  });

  it('refuses a named profile whose env file is missing, and lists what is there', () => {
    const problems = startupProblems(base({ envFileExists: false, envFile: '/repo/.env.sbct', poolProfile: 'sbct' }));
    expect(problems).toHaveLength(1);
    expect(problems[0].code).toBe('env_file_missing');
    expect(problems[0].message).toContain('.env.sbct');
    expect(problems[0].message).toContain('found .env.sbtc, .env.stx');
  });

  it('refuses a missing --env file', () => {
    const problems = startupProblems(base({ envFileExists: false, envFileExplicit: true, poolProfile: '' }));
    expect(problems.map((p) => p.code)).toEqual(['env_file_missing']);
    expect(problems[0].message).toContain('--env');
  });

  it('lets a bare env-file-less run through the file check, so env vars alone still work', () => {
    expect(startupProblems(base({ envFileExists: false, poolProfile: '', envFile: '/repo/.env' }))).toEqual([]);
  });

  it('reports an empty POOL_ID', () => {
    const problems = startupProblems(base({ poolId: '  ' }));
    expect(problems.map((p) => p.code)).toEqual(['pool_id_missing']);
    expect(problems[0].message).toContain('.env.sbtc');
  });

  it('reports an empty SIGNER_ADDRESS instead of planning against a zero balance', () => {
    const problems = startupProblems(base({ signerAddress: '' }));
    expect(problems.map((p) => p.code)).toEqual(['signer_address_missing']);
    expect(problems[0].message).toContain('zero balance');
  });

  it('reports a truncated SIGNER_ADDRESS by name, not as an API failure', () => {
    const problems = startupProblems(base({ signerAddress: OK_ADDRESS.slice(0, -1) }));
    expect(problems.map((p) => p.code)).toEqual(['signer_address_invalid']);
  });

  it('refuses live mode without a key', () => {
    const problems = startupProblems(base({ executionMode: 'live', signerKeySet: false }));
    expect(problems.map((p) => p.code)).toEqual(['signer_key_missing']);
  });

  it('stops at the missing file instead of also complaining about its contents', () => {
    const problems = startupProblems(
      base({ envFileExists: false, envFile: '/repo/.env.sbct', poolProfile: 'sbct', poolId: '', signerAddress: '' }),
    );
    expect(problems.map((p) => p.code)).toEqual(['env_file_missing']);
  });

  it('collects every content problem at once', () => {
    const problems = startupProblems(base({ poolId: '', signerAddress: 'nope', executionMode: 'live' }));
    expect(problems.map((p) => p.code)).toEqual(['pool_id_missing', 'signer_address_invalid', 'signer_key_missing']);
  });
});
