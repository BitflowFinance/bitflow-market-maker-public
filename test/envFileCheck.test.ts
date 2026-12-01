import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { checkEnvFile } from '../src/config';

describe('checkEnvFile', () => {
  it('accepts an env file that exists', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mm-env-'));
    const file = join(dir, '.env.sbtc');
    writeFileSync(file, '');
    expect(checkEnvFile(file, dir)).toBeNull();
  });

  // A typo'd --pool used to start the CLI with defaults and end the tick as
  // no_data with exit 0, which reads like a successful dry run.
  it('names the requested file and the profiles that exist when it is missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mm-env-'));
    writeFileSync(join(dir, '.env.sbtc'), '');
    writeFileSync(join(dir, '.env.stx'), '');
    writeFileSync(join(dir, '.env.sbtc.example'), '');

    const message = checkEnvFile(join(dir, '.env.sbct'), dir);
    expect(message).toContain('env file not found');
    expect(message).toContain('.env.sbct');
    expect(message).toContain('known profiles: sbtc, stx');
    // The copiable examples must not be mistaken for profiles.
    expect(message).not.toContain('sbtc.example,');
  });

  it('falls back to the example copy when no profile exists yet', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mm-env-'));
    const message = checkEnvFile(join(dir, '.env.sbtc'), dir);
    expect(message).toContain('env file not found');
    expect(message).toContain('cp .env.sbtc.example .env.sbtc');
  });
});
