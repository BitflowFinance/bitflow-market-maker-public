import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { parseLogLine } from '../src/console/model';
import { useColor } from '../src/logger';

const ROOT = join(__dirname, '..');
const ESC = '\u001b[';

// Real processes with stdout piped, the way an agent, `> tick.log` or the
// console's data/bot.<profile>.log see the bot.
const runPiped = (code: string, env: Record<string, string>): string => {
  const base = { ...process.env };
  delete base.NO_COLOR;
  delete base.FORCE_COLOR;
  delete base.DOTENV_CONFIG_QUIET;
  return execFileSync(process.execPath, ['--import', 'tsx', '-e', code], {
    cwd: ROOT,
    env: { ...base, ...env },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 30_000,
  });
};

describe('useColor', () => {
  it('colours a terminal and nothing else by default', () => {
    expect(useColor({}, true)).toBe(true);
    expect(useColor({}, false)).toBe(false);
  });

  it('honours NO_COLOR and FORCE_COLOR', () => {
    expect(useColor({ NO_COLOR: '1' }, true)).toBe(false);
    expect(useColor({ NO_COLOR: '1', FORCE_COLOR: '1' }, true)).toBe(false);
    expect(useColor({ FORCE_COLOR: '1' }, false)).toBe(true);
    expect(useColor({ FORCE_COLOR: '0' }, true)).toBe(true);
    expect(useColor({ FORCE_COLOR: '0' }, false)).toBe(false);
  });
});

describe('bot output outside a terminal', () => {
  it('loading the env file prints nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mm-output-'));
    try {
      const envFile = join(dir, '.env.sbtc');
      writeFileSync(envFile, 'EXECUTION_MODE=dry_run\nPOOL_ID=SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10\n');
      const out = runPiped("require('./src/config')", { ENV_FILE: envFile });
      expect(out).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pretty logs carry no ANSI codes and still parse for the page', () => {
    const out = runPiped("require('./src/logger').logInfo('[mm] DECISION=hold probe')", { LOG_PRETTY: 'true' });
    expect(out).toContain('[mm] DECISION=hold probe');
    expect(out).not.toContain(ESC);
    const line = parseLogLine(out.trim());
    expect(line.level).toBe('info');
    expect(line.text).toBe('[mm] DECISION=hold probe');
    expect(line.t).toMatch(/^\d{2}:\d{2}:\d{2}$/);
  });

  it('FORCE_COLOR still colours a pipe', () => {
    const out = runPiped("require('./src/logger').logInfo('[mm] forced')", { LOG_PRETTY: 'true', FORCE_COLOR: '1' });
    expect(out).toContain(ESC);
  });
});
