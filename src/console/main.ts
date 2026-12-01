import { spawn } from 'child_process';
import { existsSync } from 'fs';
import { Server } from 'http';
import { join } from 'path';
import { demoBridge } from './bridgeDemo';
import { liveBridgeClient } from './bridgeLive';
import { processHost } from './host';
import { livePoolDepth } from './poolDepth';
import { livePoolCatalog } from './pools';
import { portInUseMessage } from './ports';
import { liveWalletTokens } from './walletTokens';
import { listenConsole } from './server';
import { ConsoleStore } from './store';

const root = process.cwd();
const apiPort = Number(process.env.CONSOLE_API_PORT || 4173);
const pagePort = Number(process.env.CONSOLE_PAGE_PORT || 5191);

const main = async (): Promise<void> => {
  if (!existsSync(join(root, 'ui', 'node_modules'))) {
    await new Promise<void>((resolve, reject) => {
      const child = spawn('npm', ['install', '--prefix', 'ui', '--no-audit', '--no-fund'], {
        cwd: root,
        stdio: 'inherit',
      });
      child.on('error', reject);
      child.on('close', (status) => (status === 0 ? resolve() : reject(new Error(`ui install exited ${status}`))));
    });
  }

  const demo = process.env.CONSOLE_BRIDGE_DEMO === '1' ? demoBridge() : null;
  const store = new ConsoleStore(root, processHost(root), demo || liveBridgeClient(), Date.now(), livePoolDepth(), livePoolCatalog(), liveWalletTokens());
  store.bridgeDemo = demo;

  let api: Server;
  try {
    api = await listenConsole(store, apiPort);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      console.error(portInUseMessage('api', apiPort));
      process.exit(1);
    }
    throw err;
  }
  // Deposits are found and registered with the signers from here, so they go through even with the page closed.
  setInterval(() => void store.syncBridges(new Date()).catch(() => undefined), demo ? 3000 : 20_000);

  const vite = spawn('npm', ['run', 'dev', '--prefix', 'ui', '--', '--port', String(pagePort), '--strictPort', '--host', '127.0.0.1'], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, CONSOLE_API_PORT: String(apiPort) },
  });

  // Vite binds the page port asynchronously. Announcing the URL before it did made a
  // helper with a dead page look healthy, and a check against that URL answered 200
  // from whatever else owned the port -- so wait for Vite's own ready line.
  let pageReady = false;
  let shuttingDown = false;
  const announce = (): void => {
    console.log('');
    console.log(`Bitflow Market Maker is running: http://127.0.0.1:${pagePort}`);
    console.log('Only this computer can open it. Bots started from the page stop when this process stops.');
    if (demo) console.log('Bridge demo mode: balances and transfers on the Bridge page are made up. Do not send real BTC.');
    console.log('');
  };
  const relay = (stream: NodeJS.WriteStream) => (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    stream.write(text);
    if (!pageReady && /ready in \d+ ?ms|Local:\s+http/i.test(text)) {
      pageReady = true;
      announce();
    }
  };
  vite.stdout.on('data', relay(process.stdout));
  vite.stderr.on('data', relay(process.stderr));
  vite.on('exit', (code) => {
    if (shuttingDown) return;
    // Without the page there is nothing to control, so the helper goes with it
    // instead of staying up as a process the user cannot reach.
    if (pageReady) console.error('The page server stopped, so the console stops with it. Start it again with npm run ui.');
    else {
      console.error(`The page server exited (code ${code}) before it was listening.`);
      console.error(portInUseMessage('page', pagePort));
    }
    api.close();
    process.exit(1);
  });

  const shutdown = (): void => {
    shuttingDown = true;
    vite.kill('SIGTERM');
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
};

main().catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});
