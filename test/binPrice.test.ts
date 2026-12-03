import { describe, expect, it } from 'vitest';
import { formatBinPrice } from '../src/binPrice';

describe('formatBinPrice', () => {
  it('keeps adjacent STX/USDCx bins (10 bps apart near 0.26) distinct', () => {
    const active = 0.259134;
    const next = active * 1.001;
    expect(formatBinPrice(active)).toBe('0.259134');
    expect(formatBinPrice(next)).not.toBe(formatBinPrice(active));
  });

  it('keeps the sBTC/USDCx whole-token price at one decimal', () => {
    expect(formatBinPrice(58948.04)).toBe('58948.0');
    expect(formatBinPrice(58948.04 * 1.001)).not.toBe(formatBinPrice(58948.04));
  });

  it('shows six significant digits between 1 and 1000', () => {
    expect(formatBinPrice(589.479605)).toBe('589.480');
    expect(formatBinPrice(5.123456)).toBe('5.12346');
  });

  it('marks a missing or zero price instead of printing 0.0', () => {
    expect(formatBinPrice(0)).toBe('?');
    expect(formatBinPrice(Number.NaN)).toBe('?');
    expect(formatBinPrice(-1)).toBe('?');
  });
});
