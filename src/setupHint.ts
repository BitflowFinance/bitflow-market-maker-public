import fs from 'fs';
import path from 'path';

// Pure so tests can cover it without touching CONFIG or the disk.
export const missingPoolHint = (opts: {
  envFile: string;
  profile: string;
  envFileExists: boolean;
  exampleExists: boolean;
}): string => {
  const name = path.basename(opts.envFile);
  if (!opts.envFileExists) {
    const copy = opts.exampleExists
      ? ` Create it first: cp ${name}.example ${name}`
      : ` Create ${name} with at least POOL_ID, or set POOL_ID in the environment.`;
    return `POOL_ID is not set and ${name} was not found in ${path.dirname(opts.envFile)}.${copy}`;
  }
  return `POOL_ID is not set in ${name}. Copy it from ${name}.example (or .env.${opts.profile || '<pool>'}.example) and fill SIGNER_ADDRESS.`;
};

export const describeMissingPool = (envFile: string, profile: string): string =>
  missingPoolHint({
    envFile,
    profile,
    envFileExists: fs.existsSync(envFile),
    exampleExists: fs.existsSync(`${envFile}.example`),
  });
