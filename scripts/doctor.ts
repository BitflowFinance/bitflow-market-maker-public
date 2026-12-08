// Preflight checker for the onboarding path: verifies, in a few seconds, the
// things a tick needs before it is allowed to run — env file present, pool
// configured, wallet fields sane for the execution mode, and both remote APIs
// (Bitflow BFF + Stacks node) reachable from this network.
//
// Without it, an unreachable BFF costs ~2 minutes of probe/token-meta/snapshot
// retries before the tick reports `frozen`; this names the failing check up
// front. Run before the first tick, or any time a tick holds on api_error:
//
//   npm run doctor                  # default .env
//   npm run doctor -- --pool sbtc   # same env-file resolution as the bot
//   npm run doctor -- --env .env.stx
//
// Exit code: 0 when every check passes (warnings allowed), 1 on any failure.

import { existsSync } from 'fs';
import { CONFIG } from '../src/config';

interface Check {
  name: string;
  ok: boolean;
  warn?: boolean;
  detail: string;
}

const checks: Check[] = [];
const record = (name: string, ok: boolean, detail: string, warn = false): void => {
  checks.push({ name, ok, warn, detail });
};

// Any HTTP response — even 4xx/5xx — proves the host is reachable; only a
// transport failure means the tick would freeze on snapshot_fetch_failed.
const probeHttp = async (url: string, timeoutMs = 8_000): Promise<string | null> => {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return res.status >= 500 ? `HTTP ${res.status}` : null;
  } catch (err) {
    return (err as Error).message;
  }
};

const main = async (): Promise<void> => {
  const [major] = process.versions.node.split('.').map(Number);
  record('node>=20', major >= 20, `v${process.versions.node}`);

  record(
    'env_file',
    existsSync(CONFIG.ENV_FILE),
    existsSync(CONFIG.ENV_FILE) ? CONFIG.ENV_FILE : `${CONFIG.ENV_FILE} (copy the matching .env.*.example first)`,
  );

  record('pool_id', CONFIG.POOL_ID.length > 0, CONFIG.POOL_ID || 'unset — set POOL_ID to the pool contract id');
  record(
    'signer_address',
    CONFIG.SIGNER_ADDRESS.length > 0,
    CONFIG.SIGNER_ADDRESS || 'unset — dry_run works without it, live cannot',
    true,
  );
  if (CONFIG.EXECUTION_MODE === 'live') {
    record('signer_key', CONFIG.SIGNER_KEY.length > 0, CONFIG.SIGNER_KEY ? 'set' : 'unset — live mode cannot sign');
  } else {
    record('execution_mode', true, 'dry_run (no signing, safe to run)');
  }

  const bffUrl = `${CONFIG.BFF_API_BASE_URL}/quotes/v2/status`;
  const bffErr = await probeHttp(bffUrl);
  record('bff_reachable', bffErr === null, bffErr === null ? bffUrl : `${bffUrl} -> ${bffErr}`);

  const nodeUrl = (CONFIG.STACKS_NODE_URL || 'https://api.hiro.so').replace(/\/$/, '');
  const nodeErr = await probeHttp(`${nodeUrl}/v2/info`);
  record('stacks_node_reachable', nodeErr === null, nodeErr === null ? `${nodeUrl}/v2/info` : `${nodeUrl}/v2/info -> ${nodeErr}`);

  let failed = 0;
  for (const c of checks) {
    // A warn check that fails is reported but does not fail the run.
    const tag = c.ok ? 'PASS ' : c.warn ? 'WARN ' : 'FAIL ';
    if (!c.ok && !c.warn) failed += 1;
    console.log(`[doctor] ${tag}${c.name} ${c.detail}`);
  }
  console.log(
    failed === 0
      ? '[doctor] all checks passed — safe to run `npm run tick`'
      : `[doctor] ${failed} check(s) failed — fix them before ticking`,
  );
  process.exitCode = failed === 0 ? 0 : 1;
};

main().catch((err) => {
  console.error(`[doctor] failed error="${(err as Error).message}"`);
  process.exit(1);
});
