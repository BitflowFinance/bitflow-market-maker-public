import { execFileSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { expect, it } from 'vitest';
import { tightenSecretFile, writeSecretFile } from '../src/console/envFile';

const expectPrivate = (file: string): void => {
  if (process.platform === 'win32') {
    const acl = execFileSync('icacls', [file], { encoding: 'utf8' });
    expect(acl).not.toMatch(/\(I\)/);
    expect(acl).toMatch(new RegExp(process.env.USERNAME || '', 'i'));
  } else {
    expect(statSync(file).mode & 0o777).toBe(0o600);
  }
};

it('writes a secret file readable only by this user', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bitflow-secret-'));
  try {
    const file = join(dir, '.env.test');
    writeSecretFile(file, 'SIGNER_KEY=test\n');
    expect(readFileSync(file, 'utf8')).toBe('SIGNER_KEY=test\n');
    expectPrivate(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('tightens a file that already existed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bitflow-secret-'));
  try {
    const file = join(dir, '.env.test');
    writeFileSync(file, 'SIGNER_KEY=test\n', { mode: 0o644 });
    tightenSecretFile(file);
    expect(readFileSync(file, 'utf8')).toBe('SIGNER_KEY=test\n');
    expectPrivate(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('drops inherited access when tightening on Windows', () => {
  if (process.platform !== 'win32') return;
  const dir = mkdtempSync(join(tmpdir(), 'bitflow-secret-'));
  try {
    execFileSync('icacls', [dir, '/grant', '*S-1-1-0:(OI)(CI)(R)']);
    const file = join(dir, '.env.test');
    writeFileSync(file, 'SIGNER_KEY=test\n');
    expect(execFileSync('icacls', [file], { encoding: 'utf8' })).toMatch(/\(I\)/);

    tightenSecretFile(file);

    const acl = execFileSync('icacls', [file], { encoding: 'utf8' });
    expect(acl).not.toMatch(/\(I\)/);
    expect(acl).not.toMatch(/S-1-1-0|Everyone/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
