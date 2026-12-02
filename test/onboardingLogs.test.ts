import { describe, expect, it } from 'vitest';
import { envRemediation } from '../src/config';
import { humanPrice } from '../src/stacks';

// First-tick log clarity: prices are displayed in human quote-per-base units
// (comparable with the reference price), and a missing env file names the
// exact command that fixes it.

describe('humanPrice (micro ratio -> quote per base)', () => {
  it('sBTC/USDCx: 8d base, 6d quote scales the micro ratio by 100', () => {
    // Live dry-run 2026-12-02: ref price 59635.00, micro ratio 597.786179.
    expect(humanPrice(597.786179, 8, 6)).toBeCloseTo(59778.6179, 4);
    expect(humanPrice(596.35, 8, 6)).toBeCloseTo(59635, 6);
  });

  it('STX/USDCx: equal decimals leave the price unchanged', () => {
    expect(humanPrice(0.266488, 6, 6)).toBeCloseTo(0.266488, 9);
  });

  it('quote with more decimals than base scales down', () => {
    expect(humanPrice(2500, 6, 8)).toBeCloseTo(25, 9);
  });

  it('round-trips against the micro conversion used for divergence', () => {
    const refUsd = 59635;
    const micro = refUsd * 10 ** (6 - 8);
    expect(humanPrice(micro, 8, 6)).toBeCloseTo(refUsd, 6);
  });
});

describe('envRemediation', () => {
  it('missing profile env file names the cp command for that profile', () => {
    const hint = envRemediation('/repo/.env.sbtc', 'sbtc', false);
    expect(hint).toContain('cp .env.sbtc.example .env.sbtc');
    expect(hint).toContain('/repo/.env.sbtc');
    expect(hint).toContain('dry-run tick needs no wallet');
  });

  it('missing default env file points at .env.example', () => {
    expect(envRemediation('/repo/.env', '', false)).toContain('cp .env.example .env');
  });

  it('existing env file needs no remediation', () => {
    expect(envRemediation('/repo/.env.stx', 'stx', true)).toBeNull();
  });
});
