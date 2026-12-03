// First-run guard. The most common new-user failure is a silent no-op: with
// no --pool flag and no env file, POOL_ID is empty and every tick reports
// no_data with exit code 0, which reads as a clean pass. Fail at startup with
// the fix instead of after a confusing tick.
export const poolConfigError = (poolId: string): string | null =>
  poolId
    ? null
    : 'POOL_ID is unset, so there is no pool to run. Pass --pool <name> (for example --pool sbtc) ' +
      'with its env file (cp .env.sbtc.example .env.sbtc), or set POOL_ID in .env. Nothing was done.';
