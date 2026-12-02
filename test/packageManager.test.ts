import { spawnSync } from 'child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { npmCommand } from '../src/console/packageManager';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function root() { const dir = mkdtempSync(join(tmpdir(), 'bitflow npm launch ')); roots.push(dir); return dir; }

describe('console package-manager launch', () => {
  it('runs a JavaScript CLI with spaces in its path and preserves literal arguments', () => {
    const dir = root(), cli = join(dir, 'npm-cli.js');
    writeFileSync(cli, 'console.log(JSON.stringify(process.argv.slice(2)));');
    const args = ['run', 'dev', '--prefix', 'folder with spaces', '--', 'literal&argument', '--port', '5191'];
    const [command, ...rest] = npmCommand(args, { npm_execpath: cli }, 'win32');
    const child = spawnSync(command, rest, { encoding: 'utf8', windowsHide: true });
    expect(child.status).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual(args);
    expect(command).toBe(process.execPath);
  });
  it('resolves the npm entry adjacent to a normal Windows Node installation', () => {
    const dir = root(), node = join(dir, 'node.exe');
    const npmDir = join(dir, 'node_modules', 'npm', 'bin'); mkdirSync(npmDir, { recursive: true });
    const cli = join(npmDir, 'npm-cli.js'); writeFileSync(cli, '');
    expect(npmCommand(['install'], {}, 'win32', node)).toEqual([node, cli, 'install']);
  });
  it('explains the missing CLI on Windows instead of attempting npm.cmd as an executable', () => {
    expect(() => npmCommand(['run', 'dev'], {}, 'win32', join(root(), 'node.exe'))).toThrow('npm CLI not found');
  });
  it('keeps the POSIX fallback when no npm script context is present', () => {
    expect(npmCommand(['run', 'dev'], {}, 'linux')).toEqual(['npm', 'run', 'dev']);
  });
});
