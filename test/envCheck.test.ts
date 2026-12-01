import { describe, expect, it } from 'vitest';
import { missingEnvFileError } from '../src/envCheck';

describe('missingEnvFileError', () => {
  it('refuses a --pool run whose env file is missing and names the template to copy', () => {
    const msg = missingEnvFileError('/repo/.env.sbtc', false, '', 'sbtc');
    expect(msg).toContain('path="/repo/.env.sbtc"');
    expect(msg).toContain('cp .env.sbtc.example .env.sbtc');
  });

  it('points a run without --pool at .env.example', () => {
    expect(missingEnvFileError('/repo/.env', false, '', '')).toContain('cp .env.example .env');
  });

  it('accepts an existing env file', () => {
    expect(missingEnvFileError('/repo/.env.stx', true, '', 'stx')).toBeNull();
  });

  it('accepts settings passed through the process environment without a file', () => {
    expect(
      missingEnvFileError('/repo/.env.sbtc', false, 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10', 'sbtc'),
    ).toBeNull();
  });
});
