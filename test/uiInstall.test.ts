import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { uiInstallArgs } from '../src/console/uiInstall';

const dirs: string[] = [];
const checkout = (withLock: boolean): string => {
  const root = mkdtempSync(join(tmpdir(), 'mm-ui-install-'));
  dirs.push(root);
  mkdirSync(join(root, 'ui'));
  writeFileSync(join(root, 'ui', 'package.json'), '{}');
  if (withLock) writeFileSync(join(root, 'ui', 'package-lock.json'), '{}');
  return root;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

describe('ui dependency install on first `npm run ui`', () => {
  it('uses npm ci when ui/package-lock.json is tracked, so the lockfile is never rewritten', () => {
    expect(uiInstallArgs(checkout(true))).toEqual(['ci', '--prefix', 'ui', '--no-audit', '--no-fund']);
  });

  it('falls back to npm install when there is no lockfile to install from', () => {
    expect(uiInstallArgs(checkout(false))).toEqual(['install', '--prefix', 'ui', '--no-audit', '--no-fund']);
  });

  it('the shipped ui lockfile matches ui/package.json, which npm ci requires', () => {
    const repo = join(__dirname, '..');
    expect(uiInstallArgs(repo)[0]).toBe('ci');
    const pkg = JSON.parse(readFileSync(join(repo, 'ui', 'package.json'), 'utf8'));
    const lock = JSON.parse(readFileSync(join(repo, 'ui', 'package-lock.json'), 'utf8'));
    const rootEntry = lock.packages[''];
    expect(rootEntry.dependencies || {}).toEqual(pkg.dependencies || {});
    expect(rootEntry.devDependencies || {}).toEqual(pkg.devDependencies || {});
  });
});
