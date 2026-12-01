import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { missingEnvFileWarning } from '../src/config';

// A missing env file used to fail silently: dotenv loaded nothing, POOL_ID
// stayed unset, and the first tick ended as decision="no_data" with exit 0.
// The startup warning names the file and the fix; these tests pin its shape.
describe('missingEnvFileWarning', () => {
  it('returns null when the env file exists', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-env-'));
    const file = path.join(dir, '.env.sbtc');
    fs.writeFileSync(file, 'EXECUTION_MODE=dry_run\n');
    expect(missingEnvFileWarning(file, 'sbtc')).toBeNull();
  });

  it('names the cp remedy for a missing pool env file', () => {
    const missing = path.join(os.tmpdir(), 'mm-env-definitely-missing', '.env.sbtc');
    const warning = missingEnvFileWarning(missing, 'sbtc');
    expect(warning).toContain(missing);
    expect(warning).toContain('cp .env.sbtc.example .env.sbtc');
  });

  it('points at --env when no pool profile is set', () => {
    const missing = path.join(os.tmpdir(), 'mm-env-definitely-missing', '.env');
    expect(missingEnvFileWarning(missing, '')).toContain('--env');
  });
});
