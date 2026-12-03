import { spawn } from 'child_process';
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
import { startVitePage } from './uiProcess';

const root = process.cwd();
const apiPort = Number(process.env.CONSOLE_API_PORT || 4173);
const pagePort = Number(process.env.CONSOLE_PAGE_PORT || 5191);

const main = async (): Promise<void> => {
  if (!existsSync(join(root, 'ui', 'node_modules'))) {
    await new Promise<void>((resolve, reject) => {
      const child = spawn('npm', ['install', '--prefix', 'ui', '--no-audit', '--no-fund'], {
        cwd: root,
        stdio: 'inherit',
        ...(process.platform === 'win32' ? { shell: true } : {}),
      });
      child.on('error', reject);
      child.on('close', (status) => (status === 0 ? resolve() : reject(new Error(`ui install exited ${status}`))));
    });
  }

  const demo = process.env.CONSOLE_BRIDGE_DEMO === '1' ? demoBridge() : null;
  const store = new ConsoleStore(root, processHost(root), demo || liveBridgeClient(), Date.now(), livePoolDepth(), livePoolCatalog(), liveWalletTokens());
  store.bridgeDemo = demo;
  const server = await listenConsole(store, apiPort);
  // Deposits are found and registered with the signers from here, so they go through even with the page closed.
  const bridgeTimer = setInterval(() => void store.syncBridges(new Date()).catch(() => undefined), demo ? 3000 : 20_000);

  const startupAbort = new AbortController();
  let page: Awaited<ReturnType<typeof startVitePage>> | null = null;
  let shuttingDown = false;
  const cleanup = (code: number): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    startupAbort.abort();
    page?.stop();
    clearInterval(bridgeTimer);
    server.close();
    process.exit(code);
  };

  const shutdown = (): void => cleanup(0);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  try {
    page = await startVitePage({
      root,
      apiPort,
      pagePort,
      signal: startupAbort.signal,
      onUnexpectedExit: (code, signal) => {
        if (shuttingDown) return;
        const detail = signal ? `signal ${signal}` : `exit code ${code ?? 'unknown'}`;
        console.error(`Local page stopped unexpectedly (${detail}).`);
        cleanup(1);
      },
    });
  } catch (err) {
    clearInterval(bridgeTimer);
    server.close();
    if (shuttingDown) return;
    throw err;
  }

  console.log('');
  console.log(`Bitflow Market Maker is running: http://127.0.0.1:${pagePort}`);
  console.log('Only this computer can open it. Bots started from the page stop when this process stops.');
  if (demo) console.log('Bridge demo mode: balances and transfers on the Bridge page are made up. Do not send real BTC.');
  console.log('');
};

main().catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});
