import { spawnSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  isValidStacksPrincipal,
  parseEnvAddress,
  resolveFeeReportAddress,
} from '../scripts/fee-report';

const VALID_SP = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const VALID_SM = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD';

const tempDirs: string[] = [];
const makeTempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'bitflow-fee-report-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('fee-report env parsing and dry-run onboarding safety', () => {
  it('never swallows the next line (SIGNER_KEY=) when SIGNER_ADDRESS= is blank in LF or CRLF env files', () => {
    const lfSample = [
      'EXECUTION_MODE=dry_run',
      'SIGNER_ADDRESS=',
      'SIGNER_KEY=',
      'STACKS_NODE_URL=',
    ].join('\n');
    const crlfSample = lfSample.replace(/\n/g, '\r\n');

    expect(parseEnvAddress(lfSample)).toBeNull();
    expect(parseEnvAddress(crlfSample)).toBeNull();
  });

  it('parses valid quoted or inline-commented SIGNER_ADDRESS values', () => {
    expect(parseEnvAddress(`SIGNER_ADDRESS=${VALID_SP} # dedicated bot wallet\n`)).toBe(VALID_SP);
    expect(parseEnvAddress(`  SIGNER_ADDRESS = "${VALID_SM}"\r\n`)).toBe(VALID_SM);
    expect(parseEnvAddress(`SIGNER_ADDRESS='${VALID_SP}'`)).toBe(VALID_SP);
  });

  it('explains wallet-less dry_run cleanly instead of calling Hiro with a bogus address', () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, '.env.stx'),
      'EXECUTION_MODE=dry_run\r\nSIGNER_ADDRESS=\r\nSIGNER_KEY=\r\n',
      'utf8',
    );

    const res = resolveFeeReportAddress(['--pool', 'stx'], {}, dir);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.message).toContain('SIGNER_ADDRESS is empty in .env.stx');
      expect(res.message).toContain('wallet-less dry_run');
      expect(res.message).not.toContain('SIGNER_KEY');
    }
  });

  it('rejects placeholder addresses like SP... and honors --address / --env / ENV_FILE precedence', () => {
    expect(isValidStacksPrincipal('SP...')).toBe(false);
    expect(isValidStacksPrincipal('SIGNER_KEY=')).toBe(false);
    expect(isValidStacksPrincipal(VALID_SP)).toBe(true);

    const dir = makeTempDir();
    writeFileSync(join(dir, '.env.sbtc'), 'SIGNER_ADDRESS=SP...\n', 'utf8');
    const bad = resolveFeeReportAddress(['--pool', 'sbtc'], {}, dir);
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.message).toContain('invalid SIGNER_ADDRESS "SP..."');
    }

    writeFileSync(join(dir, 'custom.env'), `SIGNER_ADDRESS=${VALID_SP}\n`, 'utf8');
    expect(resolveFeeReportAddress(['--env', 'custom.env'], {}, dir)).toEqual({
      ok: true,
      address: VALID_SP,
    });
    expect(resolveFeeReportAddress([], { ENV_FILE: 'custom.env' }, dir)).toEqual({
      ok: true,
      address: VALID_SP,
    });
    expect(resolveFeeReportAddress(['--address', VALID_SM, '--env', 'custom.env'], {}, dir)).toEqual({
      ok: true,
      address: VALID_SM,
    });
  });

  it('exits cleanly with code 1 (no HTTP 400 or Windows libuv UV_HANDLE_CLOSING crash) on blank SIGNER_ADDRESS', () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, '.env.stx'),
      'EXECUTION_MODE=dry_run\r\nSIGNER_ADDRESS=\r\nSIGNER_KEY=\r\n',
      'utf8',
    );
    const repoRoot = resolve(__dirname, '..');
    const tsxCli = resolve(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const script = resolve(repoRoot, 'scripts', 'fee-report.ts');

    const child = spawnSync(process.execPath, [tsxCli, script, '--pool', 'stx'], {
      cwd: dir,
      encoding: 'utf8',
    });

    expect(child.status).toBe(1);
    expect(child.stderr).toContain('SIGNER_ADDRESS is empty in .env.stx');
    expect(child.stderr).not.toContain('UV_HANDLE_CLOSING');
    expect(child.stdout).not.toContain('SIGNER_KEY=');
  });
});
