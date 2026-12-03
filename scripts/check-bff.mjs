// Compare transports without loading a pool, credentials, or the bot.
import { spawnSync } from 'node:child_process';

const base = process.argv[2] || 'https://bff.bitflowapis.finance/api';
const url = new URL(base.replace(/\/+$/, '') + '/quotes/v2/status');
if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
  throw new Error('Pass an HTTP(S) API base URL without credentials, query or fragment.');
}

function check(label, executable, args, env = process.env) {
  const result = spawnSync(executable, args, { env, encoding: 'utf8', timeout: 12000 });
  const status = result.stdout?.trim();
  const gotStatus = result.status === 0 && /^[1-5]\d\d$/.test(status);
  const failure = result.error?.code || result.stderr?.trim().split('\n').pop() || ('exit ' + result.status);
  console.log(label + ': ' + (gotStatus ? 'HTTP ' + status : failure));
  return gotStatus ? Number(status) : undefined;
}

const fetchStatus = `
  fetch(process.argv[1], { signal: AbortSignal.timeout(10000), redirect: 'manual' })
    .then(response => { console.log(response.status); return response.body?.cancel(); })
    .catch(error => { console.error(error.cause?.code || error.name); process.exitCode = 1; });
`;
const address = url.href;
console.log('Checking ' + address);
check('curl', 'curl', ['-q', '-s', '-o', process.platform === 'win32' ? 'NUL' : '/dev/null',
  '-w', '%{http_code}', '--max-time', '10', address]);
const args = ['-e', fetchStatus, address];
const current = check('Node (current settings)', process.execPath, args);
if (!current && process.allowedNodeEnvironmentFlags.has('--use-env-proxy')) {
  const reached = check('Node (environment proxy enabled)', process.execPath, args,
    { ...process.env, NODE_USE_ENV_PROXY: '1' });
  if (reached >= 200 && reached < 300) {
    console.log('Use NODE_USE_ENV_PROXY=1 when starting your dry-run tick.');
  } else {
    process.exitCode = 1;
  }
} else if (!current) {
  console.log('This Node version lacks --use-env-proxy. See Network access in README.md.');
  process.exitCode = 1;
} else if (current < 200 || current >= 300) {
  process.exitCode = 1;
}
