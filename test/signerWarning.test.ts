import { describe, expect, it } from 'vitest';
import { signerPreviewWarning } from '../src/wallet';

// A first-run dry_run with SIGNER_ADDRESS unset used to pass startup silently:
// the snapshot then reads balances and positions as empty and the tick plans
// an "initial deploy" against a wallet that does not exist. The warning names
// the gap at startup; a usable address must stay quiet.
describe('signerPreviewWarning', () => {
  it('warns when SIGNER_ADDRESS is unset', () => {
    const warning = signerPreviewWarning('');
    expect(warning).not.toBeNull();
    expect(warning).toContain('SIGNER_ADDRESS');
  });

  it('warns when SIGNER_ADDRESS is not a valid Stacks address', () => {
    expect(signerPreviewWarning('not-an-address')).not.toBeNull();
  });

  it('stays quiet for a valid standard principal', () => {
    expect(signerPreviewWarning('SP1VKS050212SXEFR22DX8MYF4NFV8BB19S16JXRM')).toBeNull();
  });

  it('stays quiet for a valid contract principal', () => {
    expect(
      signerPreviewWarning(
        'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10',
      ),
    ).toBeNull();
  });
});
