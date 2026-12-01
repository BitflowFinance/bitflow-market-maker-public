import { readdirSync } from 'fs';

export interface StartupFacts {
  /** The env file this process would load (CONFIG.ENV_FILE). */
  envFile: string;
  envFileExists: boolean;
  /** `--pool <name>`, empty for the default `.env`. */
  poolProfile: string;
  poolId: string;
  signerAddress: string;
  executionMode: 'dry_run' | 'live';
  /** Profiles that ship a template in this checkout, e.g. ['sbtc', 'stx']. */
  shippedProfiles: string[];
}

export interface StartupReport {
  errors: string[];
  warnings: string[];
}

// `.env.sbtc.example` -> `sbtc`. The templates are how a new operator learns which
// profiles exist, so the messages below quote them instead of a hard-coded list.
export const shippedProfiles = (dir: string): string[] => {
  try {
    return readdirSync(dir)
      .map((name) => (name.endsWith('.example') ? /^\.env\.(.+)\.example$/.exec(name)?.[1] || '' : ''))
      .filter((name) => name !== '')
      .sort();
  } catch {
    return [];
  }
};

const listOrNone = (names: string[]): string => (names.length ? names.join(', ') : 'none found in this checkout');

// A tick with no POOL_ID does nothing and still exits 0, so a missing or mistyped
// `--pool <name>` looks exactly like a clean run to an agent that trusts the exit
// code. These messages name the file and the command that fixes it, before any
// network call.
export const checkStartup = (facts: StartupFacts): StartupReport => {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!facts.poolId && !facts.envFileExists) {
    if (facts.poolProfile && facts.shippedProfiles.includes(facts.poolProfile)) {
      errors.push(
        `no env file at ${facts.envFile}; create it first: cp .env.${facts.poolProfile}.example .env.${facts.poolProfile}`,
      );
    } else if (facts.poolProfile) {
      errors.push(
        `--pool ${facts.poolProfile} has no env file (${facts.envFile}). Shipped profiles: ${listOrNone(facts.shippedProfiles)}. ` +
          'A custom bot needs its own .env.<name> with BOT_PROFILE=sbtc or stx, or --env <path>.',
      );
    } else {
      const example = facts.shippedProfiles[0] || 'sbtc';
      errors.push(
        `no env file at ${facts.envFile} and POOL_ID is not set in the environment; ` +
          `start from a template: cp .env.${example}.example .env.${example}, then run with --pool ${example}`,
      );
    }
  } else if (!facts.poolId) {
    errors.push(
      `POOL_ID is empty in ${facts.envFile}; copy its POOL_ID line from a .env.<profile>.example file, ` +
        "or set the pool's contract id there",
    );
  }

  // Dry run needs no key, but a run with no address reads an empty wallet and plans
  // for 0/0 without saying so; live already fails the signer key/address check.
  if (!facts.signerAddress && facts.executionMode === 'dry_run') {
    warnings.push(
      'SIGNER_ADDRESS is unset, so this run reads an empty wallet (0 balances) and its plan does not reflect your position. ' +
        'Set SIGNER_ADDRESS to a Stacks address (SP…) to plan against your own balances; only live needs SIGNER_KEY.',
    );
  }

  return { errors, warnings };
};
