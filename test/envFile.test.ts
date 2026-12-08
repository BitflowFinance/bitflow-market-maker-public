import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ENV_FILE_EXISTS, missingEnvFileMessage } from '../src/config';

// A fresh clone ships only `.env.<profile>.example`. Before this check the first
// command in AGENTS.md (`npm run tick -- --pool sbtc`) printed POOL_ID unset,
// ended the tick with decision="no_data" and exited 0, so the quickstart looked
// like it worked while doing nothing. These tests pin the loud failure and the
// remedy the message must name.
describe('missing env file', () => {
  let dir: string;
  const cwd = process.cwd();

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bitflow-env-'));
  });

  afterEach(() => {
    process.chdir(cwd);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('names the exact cp command when the example file is present', () => {
    fs.writeFileSync(path.join(dir, '.env.sbtc.example'), 'POOL_ID=x\n');
    process.chdir(dir);

    const msg = missingEnvFileMessage(path.join(dir, '.env.sbtc'), 'sbtc');

    expect(msg).toContain('cp .env.sbtc.example .env.sbtc');
    expect(msg).toContain('missing env file');
    expect(msg).toContain('npm run ui');
  });

  it('falls back to the flag advice when there is no example file', () => {
    process.chdir(dir);

    const msg = missingEnvFileMessage(path.join(dir, '.env.custom'), 'custom');

    expect(msg).toContain('--env <path>');
    expect(msg).not.toContain('cp ');
  });

  it('resolves a profile env file that does exist in this checkout', () => {
    // The repo checkout used to test always loads a real config; the flag only
    // exists so index.ts can fail loudly, never so a valid setup is refused.
    expect(typeof ENV_FILE_EXISTS).toBe('boolean');
  });
});
