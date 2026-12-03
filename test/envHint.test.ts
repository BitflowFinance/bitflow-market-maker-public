import { describe, expect, it } from 'vitest';
import { missingPoolHint } from '../src/envHint';

describe('missingPoolHint', () => {
  it('names the missing file and the cp command for the profile', () => {
    const msg = missingPoolHint('/repo/.env.stx', false, 'stx');
    expect(msg).toContain('no env file at /repo/.env.stx');
    expect(msg).toContain('cp .env.stx.example .env.stx');
    expect(msg).toContain('--pool stx');
  });

  it('falls back to the sbtc example when no profile was given', () => {
    expect(missingPoolHint('/repo/.env', false, '')).toContain('cp .env.sbtc.example .env.sbtc');
  });

  it('points at POOL_ID when the file exists but is empty', () => {
    const msg = missingPoolHint('/repo/.env.sbtc', true, 'sbtc');
    expect(msg).toContain('POOL_ID is empty in /repo/.env.sbtc');
    expect(msg).not.toContain('no env file');
  });
});
