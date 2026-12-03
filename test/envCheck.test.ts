import { spawnSync } from 'child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { EnvSetup, drySignerNote, envSetupProblem, listEnvProfiles, signerAddressProblem } from '../src/envCheck';

const REPO_FILES = ['.env.example', '.env.sbtc.example', '.env.stx.example', 'package.json'];

const setup = (over: Partial<EnvSetup>): EnvSetup => ({
  envFile: '/repo/.env.sbtc',
  source: '--pool sbtc',
  profile: 'sbtc',
  envFileExists: true,
  poolId: 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10',
  cwd: '/repo',
  needsPool: true,
  ...listEnvProfiles(REPO_FILES),
  ...over,
});

describe('listEnvProfiles', () => {
  it('splits copied profiles from examples and skips .env and .env.example', () => {
    expect(listEnvProfiles(['.env', '.env.example', '.env.stx', '.env.sbtc.example', '.env.stx.example', 'x'])).toEqual({
      profiles: ['stx'],
      exampleProfiles: ['sbtc', 'stx'],
    });
  });
});

describe('envSetupProblem', () => {
  it('passes a copied pair file', () => {
    expect(envSetupProblem(setup({}))).toBeNull();
  });

  it('names the cp command when the example was never copied', () => {
    const msg = envSetupProblem(setup({ envFileExists: false, poolId: '' }));
    expect(msg).toBe(
      'env file not found: /repo/.env.sbtc (from --pool sbtc); create it from the example: cp .env.sbtc.example .env.sbtc',
    );
  });

  it('points a wrong-case profile at the existing file', () => {
    const msg = envSetupProblem(
      setup({ envFile: '/repo/.env.STX', source: '--pool STX', profile: 'STX', envFileExists: false, poolId: '', ...listEnvProfiles([...REPO_FILES, '.env.stx']) }),
    );
    expect(msg).toContain('profile names are case-sensitive: use --pool stx');
  });

  it('points a wrong-case profile at the example when nothing was copied', () => {
    const msg = envSetupProblem(setup({ envFile: '/repo/.env.SBTC', source: '--pool SBTC', profile: 'SBTC', envFileExists: false, poolId: '' }));
    expect(msg).toContain('cp .env.sbtc.example .env.sbtc, then use --pool sbtc');
  });

  it('lists the known profiles for an unknown one', () => {
    const msg = envSetupProblem(setup({ envFile: '/repo/.env.btc', source: '--pool btc', profile: 'btc', envFileExists: false, poolId: '' }));
    expect(msg).toContain('profiles here: sbtc, stx; create one with: cp .env.sbtc.example .env.sbtc');
  });

  it('says to run from the repo root when no examples are in the working directory', () => {
    const msg = envSetupProblem(setup({ cwd: '/home/me', envFile: '/home/me/.env.sbtc', envFileExists: false, poolId: '', profiles: [], exampleProfiles: [] }));
    expect(msg).toContain('no .env.<name>.example files in /home/me; run from the repo root');
  });

  it('reports a missing --env path as a path problem', () => {
    const msg = envSetupProblem(setup({ envFile: '/repo/bots/a.env', source: '--env bots/a.env', envFileExists: false }));
    expect(msg).toBe('env file not found: /repo/bots/a.env (from --env bots/a.env); check the path (relative paths resolve from /repo)');
  });

  it('asks for --pool when nothing was selected and there is no .env', () => {
    const msg = envSetupProblem(setup({ envFile: '/repo/.env', source: '', profile: '', envFileExists: false, poolId: '' }));
    expect(msg).toBe(
      'no pool selected: no --pool flag and no /repo/.env; run with --pool sbtc or --pool stx (first: cp .env.sbtc.example .env.sbtc)',
    );
  });

  it('accepts no env file when POOL_ID comes from the environment', () => {
    expect(envSetupProblem(setup({ envFile: '/repo/.env', source: '', profile: '', envFileExists: false }))).toBeNull();
  });

  it('flags an env file that exists but has no POOL_ID', () => {
    expect(envSetupProblem(setup({ poolId: '' }))).toContain('POOL_ID is not set in /repo/.env.sbtc');
  });

  it('does not ask a bridge withdrawal for POOL_ID, but still for a missing env file', () => {
    expect(envSetupProblem(setup({ poolId: '', needsPool: false }))).toBeNull();
    expect(envSetupProblem(setup({ envFile: '/repo/.env', source: '', profile: '', envFileExists: false, poolId: '', needsPool: false }))).toBeNull();
    expect(envSetupProblem(setup({ envFileExists: false, poolId: '', needsPool: false }))).toContain('env file not found');
  });
});

describe('drySignerNote', () => {
  it('says a dry run without SIGNER_ADDRESS plans against an empty wallet', () => {
    expect(drySignerNote('dry_run', '', '/repo/.env.sbtc')).toBe(
      'dry run with SIGNER_ADDRESS unset: the plan assumes an empty wallet (no balances, no positions); set SIGNER_ADDRESS in /repo/.env.sbtc to preview your own wallet',
    );
  });

  it('stays quiet with an address, and in live mode (the key check covers it)', () => {
    expect(drySignerNote('dry_run', 'SP000000000000000000002Q6VF78', '/repo/.env.sbtc')).toBeNull();
    expect(drySignerNote('live', '', '/repo/.env.sbtc')).toBeNull();
  });
});

describe('signerAddressProblem', () => {
  const ENV = '/repo/.env.sbtc';

  it('accepts a blank address (dry run) and a mainnet wallet address', () => {
    expect(signerAddressProblem('', 'mainnet', ENV)).toBeNull();
    expect(signerAddressProblem('SP000000000000000000002Q6VF78', 'mainnet', ENV)).toBeNull();
    expect(signerAddressProblem('ST000000000000000000002AMW42H', 'testnet', ENV)).toBeNull();
  });

  it('names a testnet address on mainnet', () => {
    expect(signerAddressProblem('ST000000000000000000002AMW42H', 'mainnet', ENV)).toBe(
      'SIGNER_ADDRESS "ST000000000000000000002AMW42H" is on the wrong network for STACKS_NETWORK_VERSION=mainnet; set a mainnet address (starts with SP or SM) in /repo/.env.sbtc, or leave it blank for a dry run',
    );
  });

  it('names a typo, stray whitespace and a contract id', () => {
    expect(signerAddressProblem('SP000000000000000000002Q6VF79', 'mainnet', ENV)).toContain('is not a valid Stacks address');
    expect(signerAddressProblem('SP000000000000000000002Q6VF78 ', 'mainnet', ENV)).toContain('is not a valid Stacks address');
    expect(signerAddressProblem('SP000000000000000000002Q6VF78.pool', 'mainnet', ENV)).toContain('is a contract id');
  });
});

describe('bot startup with a missing env file', () => {
  // Real process, no mocks: this is the run that used to log "POOL_ID unset;
  // nothing to do" and exit 0. The check runs before any network call.
  it('exits 1 with the cp command instead of a silent no-op tick', () => {
    const tsx = join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const run = spawnSync(process.execPath, [tsx, 'src/index.ts', '--once', '--pool', 'no-such-profile'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: { ...process.env, ENV_FILE: '', POOL_PROFILE: '', POOL_ID: '', LOG_PRETTY: 'false' },
      timeout: 30_000,
    });
    const out = run.stdout + run.stderr;
    expect(run.status).toBe(1);
    expect(out).toContain('env file not found');
    expect(out).toContain('profiles here:');
    expect(out).not.toContain('tick_start');
  }, 30_000);
  // Used to read the BFF for ~8 s and freeze on a bare `400` naming nothing.
  it('exits 1 on a testnet SIGNER_ADDRESS before any network call', () => {
    const tsx = join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const run = spawnSync(process.execPath, [tsx, 'src/index.ts', '--once', '--env', '.env.sbtc.example'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: {
        ...process.env,
        SIGNER_ADDRESS: 'ST000000000000000000002AMW42H',
        STACKS_NETWORK_VERSION: 'mainnet',
        EXECUTION_MODE: 'dry_run',
        BFF_API_BASE_URL: 'http://127.0.0.1:9/api',
        LOG_PRETTY: 'false',
      },
      timeout: 30_000,
    });
    const out = run.stdout + run.stderr;
    expect(run.status).toBe(1);
    expect(out).toContain('is on the wrong network');
    expect(out).not.toContain('BFF');
  }, 30_000);
});

describe('npm run fees with the shipped env file', () => {
  // The example files ship `SIGNER_ADDRESS=` blank with `SIGNER_KEY=` on the next
  // line. The report used to read on past the blank value and query the Hiro API
  // for a wallet named "SIGNER_KEY=". It now reads the file with dotenv, as the bot does.
  const fees = (envText: string | null): { status: number | null; out: string } => {
    const dir = mkdtempSync(join(tmpdir(), 'fees-env-'));
    try {
      if (envText === null) copyFileSync(join(process.cwd(), '.env.sbtc.example'), join(dir, '.env.sbtc'));
      else writeFileSync(join(dir, '.env.sbtc'), envText);
      const tsx = join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
      const run = spawnSync(process.execPath, [tsx, join(process.cwd(), 'scripts', 'fee-report.ts')], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, HIRO_API_URL: 'http://127.0.0.1:9' },
        timeout: 30_000,
      });
      return { status: run.status, out: run.stdout + run.stderr };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('says there is no wallet when SIGNER_ADDRESS is blank', () => {
    const { status, out } = fees(null);
    expect(status).toBe(1);
    expect(out).toContain('no wallet');
    expect(out).not.toContain('SIGNER_KEY');
  }, 30_000);

  it('reads a quoted SIGNER_ADDRESS the way the bot does', () => {
    const { out } = fees('SIGNER_ADDRESS="SP000000000000000000002Q6VF78" # treasury\nSIGNER_KEY=\n');
    expect(out).toContain('wallet:  SP000000000000000000002Q6VF78\n');
  }, 30_000);
});
