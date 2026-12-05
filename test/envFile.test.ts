import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { envFileExists, missingEnvFileMessage } from '../src/config';

// A missing env file used to be invisible: dotenv loaded nothing, POOL_ID
// stayed unset, and `npm run tick -- --pool <typo>` exited 0 with
// decision="no_data". These pin the startup check that names the problem.
describe('envFileExists', () => {
  it('is false for a path that does not exist and true for one that does', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-env-'));
    const file = path.join(dir, '.env.sbtc');
    expect(envFileExists(file)).toBe(false);
    fs.writeFileSync(file, 'EXECUTION_MODE=dry_run\n');
    expect(envFileExists(file)).toBe(true);
  });
});

describe('missingEnvFileMessage', () => {
  it('points at the pair example when the profile has one', () => {
    const msg = missingEnvFileMessage('/repo/.env.sbtx', 'sbtx', false);
    expect(msg).toContain('/repo/.env.sbtx');
    const withExample = missingEnvFileMessage('/repo/.env.sbtc', 'sbtc', true);
    expect(withExample).toContain('cp .env.sbtc.example .env.sbtc');
  });

  it('falls back to a generic fix when there is no profile', () => {
    const msg = missingEnvFileMessage('/repo/.env', '', false);
    expect(msg).toContain('/repo/.env');
    expect(msg).toContain('--pool <name>');
  });
});
