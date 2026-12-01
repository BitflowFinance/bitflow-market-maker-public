import path from 'path';

// A first-time `npm run tick -- --pool sbtc` without `.env.sbtc` used to load
// nothing, log "POOL_ID unset; nothing to do" and exit 0, which reads as a
// successful dry-run tick. Settings passed through the process environment
// (POOL_ID set, no file) stay valid, so only the case where nothing names a
// pool is refused.
export const missingEnvFileError = (
  envFile: string,
  envFileExists: boolean,
  poolId: string,
  profile: string,
): string | null => {
  if (envFileExists || poolId) return null;
  const example = profile ? `.env.${profile}.example` : '.env.example';
  const target = path.basename(envFile);
  return (
    `env file not found path="${envFile}" and POOL_ID is unset, so there is nothing to run. ` +
    `Copy the template first: cp ${example} ${target} (Windows: copy ${example} ${target}), ` +
    'or pass --env <path> to an existing file'
  );
};
