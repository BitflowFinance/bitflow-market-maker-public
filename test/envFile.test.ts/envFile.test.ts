import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// config.ts resolves the env file from argv/env at import time, so each case
// re-imports it fresh with a controlled argv and cwd.
let dir: string;
let savedArgv: string[];
let savedCwd: string;
let savedEnv: NodeJS.ProcessEnv;

const loadConfig = async () => {
  vi.resetModules();
  return import('../src/config');
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-envfile-'));
  savedArgv = process.argv;
  savedCwd = process.cwd();
  savedEnv = { ...process.env };
  delete process.env.POOL_PROFILE;
  delete process.env.ENV_FILE;
  process.chdir(dir);
});

afterEach(() => {
  process.argv = savedArgv;
  process.chdir(savedCwd);
  process.env = savedEnv;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('missingExplicitEnvFile', () => {
  it('names the missing profile file and the cp fix when an example exists', async () => {
    fs.writeFileSync(path.join(dir, '.env.ghost.example'), 'POOL_ID=\n');
    process.argv = ['node', 'index', '--pool', 'ghost'];
    const { missingExplicitEnvFile } = await loadConfig();
    expect(missingExplicitEnvFile()).toEqual({
      file: path.join(dir, '.env.ghost'),
      hint: 'cp .env.ghost.example .env.ghost',
    });
  });

  it('reports a missing profile file without a hint when no example exists', async () => {
    process.argv = ['node', 'index', '--pool', 'ghost'];
    const { missingExplicitEnvFile } = await loadConfig();
    const res = missingExplicitEnvFile();
    expect(res?.file).toBe(path.join(dir, '.env.ghost'));
    expect(res?.hint).toBeUndefined();
  });

  it('is quiet when the selected profile file exists', async () => {
    fs.writeFileSync(path.join(dir, '.env.real'), 'POOL_ID=x\n');
    process.argv = ['node', 'index', '--pool', 'real'];
    const { missingExplicitEnvFile } = await loadConfig();
    expect(missingExplicitEnvFile()).toBeNull();
  });

  it('is quiet for the default .env fallback (no explicit selection)', async () => {
    process.argv = ['node', 'index'];
    const { missingExplicitEnvFile } = await loadConfig();
    expect(missingExplicitEnvFile()).toBeNull();
  });

  it('reports an explicitly passed --env path that does not exist', async () => {
    process.argv = ['node', 'index', '--env', 'custom.env'];
    const { missingExplicitEnvFile } = await loadConfig();
    expect(missingExplicitEnvFile()?.file).toBe(path.join(dir, 'custom.env'));
  });
});
