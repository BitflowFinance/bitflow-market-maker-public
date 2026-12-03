import { ChildProcess, SpawnOptions, spawn } from 'child_process';
import { existsSync } from 'fs';
import { join } from 'path';
import { demoBridge } from './bridgeDemo';
import { liveBridgeClient } from './bridgeLive';
import { processHost } from './host';
import { livePoolDepth } from './poolDepth';
import { livePoolCatalog } from './pools';
import { liveWalletTokens } from './walletTokens';
import { listenConsole } from './server';
import { ConsoleStore } from './store';

const root = process.cwd();
const apiPort = Number(process.env.CONSOLE_API_PORT || 4173);
const pagePort = Number(process.env.CONSOLE_PAGE_PORT || 5191);

// Windows resolves `npm` through `npm.cmd`, which Node >=20 rejects directly without cmd.exe.
export const npmSpawnSpec = (
  args: string[],
  platform = process.platform,
  comspec = process.env.ComSpec || 'cmd.exe',
): { command: string; args: string[] } =>
  platform === 'win32'
    ? { command: comspec, args: ['/d', '/s', '/c', 'npm', ...args] }
    : { command: 'npm', args };

export const spawnNpm = (
  args: string[],
  options: SpawnOptions,
  platform = process.platform,
): ChildProcess => {
  const spec = npmSpawnSpec(args, platform);
  return spawn(spec.command, spec.args, options);
};

export const isDemoMode = (
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv.slice(2),
): boolean => env.CONSOLE_BRIDGE_DEMO === '1' || argv.includes('--demo');

export const main = async (): Promise<void> => {
  if (!existsSync(join(root, 'ui', 'node_modules'))) {
    await new Promise<void>((resolve, reject) => {
      const child = spawnNpm(['install', '--prefix', 'ui', '--no-audit', '--no-fund'], {
        cwd: root,
        stdio: 'inherit',
      });
      child.on('error', reject);
      child.on('close', (status) => (status === 0 ? resolve() : reject(new Error(`ui install exited ${status}`))));
    });
  }

  const demo = isDemoMode() ? demoBridge() : null;
  const store = new ConsoleStore(root, processHost(root), demo || liveBridgeClient(), Date.now(), livePoolDepth(), livePoolCatalog(), liveWalletTokens());
  store.bridgeDemo = demo;
  await listenConsole(store, apiPort);
  // Deposits are found and registered with the signers from here, so they go through even with the page closed.
  setInterval(() => void store.syncBridges(new Date()).catch(() => undefined), demo ? 3000 : 20_000);

  const vite = spawnNpm(
    ['run', 'dev', '--prefix', 'ui', '--', '--port', String(pagePort), '--strictPort', '--host', '127.0.0.1'],
    {
      cwd: root,
      stdio: 'inherit',
      env: { ...process.env, CONSOLE_API_PORT: String(apiPort) },
    },
  );
  vite.on('error', (err: Error) => {
    console.error(`Failed to start UI dev server: ${err.message}`);
    process.exit(1);
  });

  console.log('');
  console.log(`Bitflow Market Maker is running: http://127.0.0.1:${pagePort}`);
  console.log('Only this computer can open it. Bots started from the page stop when this process stops.');
  if (demo) console.log('Bridge demo mode: balances and transfers on the Bridge page are made up. Do not send real BTC.');
  console.log('');

  const shutdown = (): void => {
    vite.kill('SIGTERM');
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
};

if (require.main === module) {
  main().catch((err) => {
    console.error((err as Error).message);
    process.exit(1);
  });
}
