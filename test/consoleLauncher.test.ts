import { spawn } from 'child_process';
import { once } from 'events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { pathToFileURL } from 'url';
import { expect, it, vi } from 'vitest';

it('installs and launches the preview with the npm CLI supplied by the running script', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bitflow console launch '));
  const bin = join(root, 'npm with spaces');
  const calls = join(root, 'npm-calls.jsonl');
  mkdirSync(bin);
  const npmCli = join(bin, 'npm-cli.js');
  writeFileSync(npmCli, [
    "const fs = require('node:fs');",
    "fs.appendFileSync('npm-calls.jsonl', JSON.stringify(process.argv.slice(2)) + '\\n');",
  ].join('\n'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !['path', 'npm_execpath'].includes(name.toLowerCase())));
  const child = spawn(process.execPath, [
    '--import', pathToFileURL(require.resolve('tsx')).href, resolve('src/console/main.ts'), '--bridge-demo',
  ], {
    cwd: root,
    env: {
      ...env, PATH: bin, npm_execpath: npmCli,
      CONSOLE_BRIDGE_DEMO: '', CONSOLE_API_PORT: '0', CONSOLE_PAGE_PORT: '45913',
      EXECUTION_MODE: 'dry_run', SIGNER_KEY: '', SIGNER_ADDRESS: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });

  try {
    await vi.waitFor(() => {
      if (child.exitCode !== null) throw new Error(output);
      expect(output).toContain('Bridge demo mode');
      expect(existsSync(calls)).toBe(true);
      const args = readFileSync(calls, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      expect(args).toEqual([
        ['install', '--prefix', 'ui', '--no-audit', '--no-fund'],
        ['run', 'dev', '--prefix', 'ui', '--', '--port', '45913', '--strictPort', '--host', '127.0.0.1'],
      ]);
    }, { timeout: 8000 });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);
