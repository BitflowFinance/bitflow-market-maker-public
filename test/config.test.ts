import { describe, expect, it } from 'vitest';
import { DRY_RUN_SIGNER_ADDRESS, resolveSignerAddress } from '../src/config';

describe('resolveSignerAddress', () => {
  it('uses the burn address for a dry run without a configured wallet', () => {
    expect(resolveSignerAddress('dry_run', '')).toBe(DRY_RUN_SIGNER_ADDRESS);
  });

  it('keeps an explicitly configured address in a dry run', () => {
    const address = 'SP2J6ZY48GV1EZ5V2V5RB9MP66SW86PYKKNRV9EJ7';
    expect(resolveSignerAddress('dry_run', address)).toBe(address);
  });

  it('does not give live mode a placeholder address', () => {
    expect(resolveSignerAddress('live', '')).toBe('');
  });
});
