import { describe, expect, it } from 'vitest';
import { missingPoolHint } from '../src/setupHint';

describe('missingPoolHint', () => {
  it('tells a fresh clone to copy the example file', () => {
    const msg = missingPoolHint({ envFile: '/repo/.env.sbtc', profile: 'sbtc', envFileExists: false, exampleExists: true });
    expect(msg).toContain('.env.sbtc was not found in /repo');
    expect(msg).toContain('cp .env.sbtc.example .env.sbtc');
  });

  it('does not suggest a missing example file', () => {
    const msg = missingPoolHint({ envFile: '/repo/.env.custom', profile: 'custom', envFileExists: false, exampleExists: false });
    expect(msg).not.toContain('cp ');
    expect(msg).toContain('POOL_ID');
  });

  it('points at the file when it exists but has no POOL_ID', () => {
    const msg = missingPoolHint({ envFile: '/repo/.env.stx', profile: 'stx', envFileExists: true, exampleExists: true });
    expect(msg).toContain('POOL_ID is not set in .env.stx');
  });
});
