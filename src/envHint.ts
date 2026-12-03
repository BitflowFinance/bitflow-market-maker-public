// Explains why POOL_ID is empty. A missing env file (a skipped `cp .env.sbtc.example
// .env.sbtc`, or a mistyped --pool) used to end a tick with only "POOL_ID unset;
// nothing to do" and exit code 0, which looks like a clean dry-run tick.
export const missingPoolHint = (envFile: string, envFileExists: boolean, profile: string): string => {
  const name = profile || 'sbtc';
  if (!envFileExists) {
    return (
      `no env file at ${envFile}, so POOL_ID is unset and nothing will run. ` +
      `Create it with: cp .env.${name}.example .env.${name} (profiles: sbtc, stx), then run again with --pool ${name}`
    );
  }
  return `POOL_ID is empty in ${envFile}; set it (the .env.<pool>.example files include it) and run again`;
};
