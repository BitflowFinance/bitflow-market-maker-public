import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prettyFactory } from 'pino-pretty';
import { PRETTY_OPTIONS } from '../src/logger';
import { parseLogLine } from '../src/console/model';

// 2026-01-01T16:15:02.123Z, which is 10:15:02 in Chicago (UTC-6 in January).
const TIME = Date.UTC(2026, 0, 1, 16, 15, 2, 123);
const record = JSON.stringify({ level: 30, time: TIME, pid: 1, hostname: 'h', msg: '[mm] tick_start id=1' });

describe('pretty log timestamps', () => {
  let savedTz: string | undefined;
  beforeEach(() => {
    savedTz = process.env.TZ;
    process.env.TZ = 'America/Chicago';
  });
  afterEach(() => {
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
  });

  it('prints local time, not unlabeled UTC', () => {
    const line = prettyFactory({ ...PRETTY_OPTIONS, colorize: false })(record);
    expect(line.startsWith('[10:15:02.123]')).toBe(true);
  });

  it('gives the local page the same time for pretty and JSON lines', () => {
    const pretty = parseLogLine(prettyFactory(PRETTY_OPTIONS)(record));
    const json = parseLogLine(record);
    expect(pretty.t).toBe('10:15:02');
    expect(pretty.t).toBe(json.t);
    expect(pretty.text).toBe('[mm] tick_start id=1');
  });
});
