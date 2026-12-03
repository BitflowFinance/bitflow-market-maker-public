// Startup check for the env file. Without it a missing `.env.<pool>` (example
// not copied, `--pool STX` for `stx`, or started from another directory) loads
// nothing, every tick logs "POOL_ID unset; nothing to do", and `--once` still
// exits 0, so a person or agent reads the run as a clean dry-run tick.
// Pure: index.ts passes in what it found on disk.

export interface EnvSetup {
  envFile: string;
  // ENV_FILE_SOURCE from config.ts; empty when nothing picked a file and the
  // default `.env` was tried.
  source: string;
  profile: string;
  envFileExists: boolean;
  poolId: string;
  cwd: string;
  // False for bridge withdrawals (--sbtc-withdraw / --usdcx-withdraw): they
  // move tokens out of the wallet and never read POOL_ID.
  needsPool: boolean;
  // `<name>` of every `.env.<name>` and `.env.<name>.example` in cwd.
  profiles: string[];
  exampleProfiles: string[];
}

export const listEnvProfiles = (files: string[]): { profiles: string[]; exampleProfiles: string[] } => {
  const profiles: string[] = [];
  const exampleProfiles: string[] = [];
  for (const f of files) {
    const example = /^\.env\.([^.]+)\.example$/.exec(f);
    if (example) exampleProfiles.push(example[1]);
    else if (/^\.env\.[^.]+$/.test(f) && f !== '.env.example') profiles.push(f.slice(5));
  }
  return { profiles: profiles.sort(), exampleProfiles: exampleProfiles.sort() };
};

const howToCreate = (s: EnvSetup, wanted: string): string => {
  if (s.exampleProfiles.length === 0) {
    return `no .env.<name>.example files in ${s.cwd}; run from the repo root`;
  }
  const lower = wanted.toLowerCase();
  const near = [...s.profiles, ...s.exampleProfiles].find((p) => p !== wanted && p.toLowerCase() === lower);
  if (near && s.profiles.includes(near)) return `profile names are case-sensitive: use --pool ${near}`;
  if (near) return `profile names are case-sensitive: cp .env.${near}.example .env.${near}, then use --pool ${near}`;
  if (s.exampleProfiles.includes(wanted)) return `create it from the example: cp .env.${wanted}.example .env.${wanted}`;
  const known = [...new Set([...s.profiles, ...s.exampleProfiles])].sort();
  const first = s.exampleProfiles[0];
  return `profiles here: ${known.join(', ')}; create one with: cp .env.${first}.example .env.${first}`;
};

export const envSetupProblem = (s: EnvSetup): string | null => {
  if (s.source && !s.envFileExists) {
    const fix = s.profile && !/^(--env|ENV_FILE)/.test(s.source)
      ? howToCreate(s, s.profile)
      : `check the path (relative paths resolve from ${s.cwd})`;
    return `env file not found: ${s.envFile} (from ${s.source}); ${fix}`;
  }
  if (!s.poolId && s.needsPool) {
    const choices = s.exampleProfiles.map((p) => `--pool ${p}`).join(' or ') || '--pool <name>';
    if (!s.source && !s.envFileExists) {
      const first = s.exampleProfiles[0];
      const create = first ? ` (first: cp .env.${first}.example .env.${first})` : '';
      return `no pool selected: no --pool flag and no ${s.envFile}; run with ${choices}${create}`;
    }
    return `POOL_ID is not set in ${s.envFile}; set it to the pool's contract id (the .env.<name>.example files have it)`;
  }
  return null;
};

// A dry run with SIGNER_ADDRESS blank reads an empty wallet, so the logged plan
// is an initial deploy from zero balances, not a preview of the operator's own
// position. The startup line only says signer="unset", so say it plainly.
export const drySignerNote = (mode: string, signerAddress: string, envFile: string): string | null =>
  mode === 'dry_run' && !signerAddress
    ? `dry run with SIGNER_ADDRESS unset: the plan assumes an empty wallet (no balances, no positions); set SIGNER_ADDRESS in ${envFile} to preview your own wallet`
    : null;
