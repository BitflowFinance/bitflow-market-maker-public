import { validateStacksAddress } from '@stacks/transactions';

// Everything a tick reads comes from the env file. When one of these is missing
// the process used to keep going: a typo in --pool ran with every default and
// logged "POOL_ID unset; nothing to do", and an empty SIGNER_ADDRESS still
// produced a full curve plan against a zero balance that reads exactly like a
// clean dry run. Both exit 0, so nothing downstream can tell the setup is broken.
// The check runs before any chain read and returns the lines to print; index.ts
// owns the exit.
export interface StartupInput {
  envFile: string;
  envFileExists: boolean;
  // A named profile or --env is a promise the user made; `.env` may be absent
  // when the whole configuration comes from real environment variables.
  envFileExplicit: boolean;
  poolProfile: string;
  poolId: string;
  signerAddress: string;
  executionMode: string;
  signerKeySet: boolean;
  // Basenames found next to the process, for the "you meant one of these" hint.
  availableEnvFiles: string[];
}

export interface StartupProblem {
  code: string;
  message: string;
}

export const startupProblems = (input: StartupInput): StartupProblem[] => {
  const problems: StartupProblem[] = [];

  if ((input.poolProfile || input.envFileExplicit) && !input.envFileExists) {
    const why = input.poolProfile
      ? `--pool ${input.poolProfile} reads .env.${input.poolProfile}`
      : '--env points at it';
    const found = input.availableEnvFiles.length
      ? `found ${input.availableEnvFiles.join(', ')}`
      : 'no .env.<profile> file in this directory';
    problems.push({
      code: 'env_file_missing',
      message:
        `env file "${input.envFile}" does not exist (${why}); ${found}. ` +
        'Copy a pair file first: cp .env.sbtc.example .env.sbtc (or .env.stx.example .env.stx)',
    });
    // The rest of the checks describe what the missing file should contain.
    return problems;
  }

  if (!input.poolId.trim()) {
    problems.push({
      code: 'pool_id_missing',
      message: `POOL_ID is empty in "${input.envFile}"; set it to the pool's contract id (the pair example files have it)`,
    });
  }

  const address = input.signerAddress.trim();
  if (!address) {
    problems.push({
      code: 'signer_address_missing',
      message:
        `SIGNER_ADDRESS is empty in "${input.envFile}"; a dry run still reads balances and positions ` +
        'for that address, so without it every plan is sized against a zero balance',
    });
  } else if (!validateStacksAddress(address)) {
    problems.push({
      code: 'signer_address_invalid',
      message: `SIGNER_ADDRESS "${address}" is not a valid Stacks address; copy the full SP…/SM… address from the wallet`,
    });
  }

  if (input.executionMode === 'live' && !input.signerKeySet) {
    problems.push({
      code: 'signer_key_missing',
      message: `EXECUTION_MODE=live needs SIGNER_KEY in "${input.envFile}" (it must derive to SIGNER_ADDRESS)`,
    });
  }

  return problems;
};
