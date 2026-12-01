import { describe, expect, it } from 'vitest';
import { setupProblems } from '../src/config';

const valid = {
  POOL_ID: 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10',
  SIGNER_ADDRESS: 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR',
  POOL_PROFILE: 'sbtc',
  ENV_FILE: '.env.sbtc',
};

describe('setupProblems', () => {
  it('accepts a complete pair setup', () => {
    expect(setupProblems(valid)).toEqual([]);
  });

  it('names the copy command when the pair env file is missing', () => {
    const problems = setupProblems({ ...valid, POOL_ID: '' });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('cp .env.sbtc.example .env.sbtc');
    expect(problems[0]).toContain('.env.sbtc');
  });

  it('points at the pair flags when no profile is selected', () => {
    const problems = setupProblems({ ...valid, POOL_ID: '', POOL_PROFILE: '', ENV_FILE: '.env' });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('--pool sbtc');
  });

  it('says a dry-run tick needs only the address when the signer is unset', () => {
    const problems = setupProblems({ ...valid, SIGNER_ADDRESS: '' });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('SIGNER_ADDRESS is unset');
    expect(problems[0]).toContain('no SIGNER_KEY and no funds');
  });

  it('reports both gaps for a bare clone with no env file', () => {
    const problems = setupProblems({ POOL_ID: '', SIGNER_ADDRESS: '', POOL_PROFILE: 'stx', ENV_FILE: '.env.stx' });
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain('cp .env.stx.example .env.stx');
    expect(problems[1]).toContain('SIGNER_ADDRESS is unset');
  });
});
