// Startup validation for the CLI entry point (src/index.ts).
//
// A first-time user copies an example env file, fills two values and runs a
// tick. Before this module, a tick with a missing env file, an unset POOL_ID
// or an unset SIGNER_ADDRESS burned three network round-trips (BFF probe,
// token metadata, pool-id resolve) and then exited 0 having done nothing —
// `POOL_ID unset; nothing to do` — or, with an unset signer, happily planned
// a deploy for a wallet with no funds. Both look like success.
//
// validateStartupConfig runs before any network call and returns one fatal,
// actionable error per missing piece (empty array = good to go). The caller
// logs them, sets a non-zero exit code and returns without starting.
//
// The env file itself is only required when the values it should carry are
// missing: a setup that passes POOL_ID / SIGNER_ADDRESS through the shell
// environment (CI, Docker) with no file at all is fine.
import { existsSync } from 'fs';
import { isValidStacksAddress } from './wallet';

export interface StartupConfigInput {
  // Resolved env file path (CONFIG.ENV_FILE).
  envFile: string;
  // Pool profile from --pool / POOL_PROFILE, '' for the default `.env`.
  poolProfile: string;
  poolId: string;
  signerAddress: string;
  // Bridge withdrawals (--sbtc-withdraw / --usdcx-withdraw) move funds out
  // and never touch a pool, so they need a signer but no POOL_ID.
  needsPool: boolean;
}

// The exact command that creates the missing env file for this profile.
export const envSetupHint = (poolProfile: string): string =>
  poolProfile ? `cp .env.${poolProfile}.example .env.${poolProfile}` : 'cp .env.example .env';

export const validateStartupConfig = (input: StartupConfigInput): string[] => {
  const errors: string[] = [];
  const envFileExists = existsSync(input.envFile);
  const fileLabel = input.envFile;

  if (input.needsPool && !input.poolId) {
    if (!envFileExists) {
      errors.push(
        `POOL_ID is unset and env file ${fileLabel} does not exist; create it with: ${envSetupHint(input.poolProfile)}`,
      );
    } else {
      errors.push(
        `POOL_ID is unset in ${fileLabel}; set it to the pool's contract id (see .env.${input.poolProfile || 'example'} for the value)`,
      );
    }
  }

  if (!input.signerAddress) {
    if (!envFileExists && input.needsPool && !input.poolId) {
      // Already covered by the POOL_ID error above; one error is enough to
      // point at the missing file.
    } else if (!envFileExists) {
      errors.push(
        `SIGNER_ADDRESS is unset and env file ${fileLabel} does not exist; create it with: ${envSetupHint(input.poolProfile)}`,
      );
    } else {
      errors.push(
        `SIGNER_ADDRESS is unset in ${fileLabel}; set it to the wallet address this bot reads (a dry-run tick plans for that wallet; live signs with its key)`,
      );
    }
  } else if (!isValidStacksAddress(input.signerAddress)) {
    errors.push(
      `SIGNER_ADDRESS "${input.signerAddress}" in ${fileLabel} is not a valid Stacks address; check it against the wallet address`,
    );
  }

  return errors;
};
