import { describe, expect, it } from 'vitest';
import { isDemoMode, npmSpawnSpec, spawnNpm } from '../src/console/main';

describe('console launcher cross-platform npm spawning', () => {
  it('wraps npm via ComSpec on win32 and invokes npm directly on POSIX', () => {
    expect(npmSpawnSpec(['--version'], 'win32', 'C:\\Windows\\System32\\cmd.exe')).toEqual({
      command: 'C:\\Windows\\System32\\cmd.exe',
      args: ['/d', '/s', '/c', 'npm', '--version'],
    });
    expect(npmSpawnSpec(['--version'], 'linux')).toEqual({
      command: 'npm',
      args: ['--version'],
    });
    expect(npmSpawnSpec(['--version'], 'darwin')).toEqual({
      command: 'npm',
      args: ['--version'],
    });
  });

  it('detects bridge demo mode from either CONSOLE_BRIDGE_DEMO=1 or --demo', () => {
    expect(isDemoMode({ CONSOLE_BRIDGE_DEMO: '1' }, [])).toBe(true);
    expect(isDemoMode({}, ['--demo'])).toBe(true);
    expect(isDemoMode({}, [])).toBe(false);
  });

  it('spawns npm --version cleanly on the current platform without DEP0190', async () => {
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const child = spawnNpm(['--version'], { cwd: process.cwd(), stdio: 'ignore' });
      child.on('error', reject);
      child.on('close', resolve);
    });
    expect(exitCode).toBe(0);
  });
});
