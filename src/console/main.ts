import { spawn } from 'child_process';
import { demoBridge } from './bridgeDemo';
import { liveBridgeClient } from './bridgeLive';
import { processHost } from './host';
import { livePoolDepth } from './poolDepth';
import { livePoolCatalog } from './pools';
import { listenConsole } from './server';
import { ConsoleStore } from './store';
import { entryProblem, entryScripts, missingUiDeps, pageProblem } from './uiDeps';
import { liveWalletTokens } from './walletTokens';

const root = process.cwd();
const apiPort = Number(process.env.CONSOLE_API_PORT || 4173);
const pagePort = Number(process.env.CONSOLE_PAGE_PORT || 5191);
const UI_INSTALL_HINT = 'run "rm -rf ui/node_modules && npm install --prefix ui" and start again';

const installUiDeps = async (reason: string): Promise<void> => {
  // The install prints nothing while it runs (npm goes quiet without a TTY) and
  // takes a minute or two on a cold cache, which is long enough to look hung.
  console.log(`[console] ${reason}; installing ui/ dependencies now (this can take a few minutes and stays quiet while it runs)`);
  await new Promise<void>((resolve, reject) => {
    const child = spawn('npm', ['install', '--prefix', 'ui', '--no-audit', '--no-fund'], {
      cwd: root,
      stdio: 'inherit',
    });
    child.on('error', reject);
    child.on('close', (status) =>
      status === 0 ? resolve() : reject(new Error(`ui install exited ${status}; ${UI_INSTALL_HINT}`)),
    );
  });
};

// "Running" used to be printed the moment Vite was spawned, so a page that never
// compiled still announced itself as up. Ask for the shell and then the entry
// module, which is where a broken dependency shows up, before saying it runs.
const waitForPage = async (timeoutMs: number): Promise<string | null> => {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    try {
      const html = await (await fetch(`http://127.0.0.1:${pagePort}/`)).text();
      const shellProblem = pageProblem(html);
      if (!shellProblem) {
        const entries = entryScripts(html);
        if (entries.length === 0) {
          last = 'the page served no entry script';
        } else {
          last = '';
          for (const entry of entries) {
            const problem = entryProblem(await (await fetch(`http://127.0.0.1:${pagePort}${entry}`)).text());
            if (problem) {
              last = problem;
              break;
            }
          }
          if (!last) return null;
        }
      } else {
        last = shellProblem;
      }
      // A build error does not fix itself by waiting.
      if (last.includes('build error')) return last;
    } catch (err) {
      last = (err as Error).message;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return last || `no answer on 127.0.0.1:${pagePort}`;
};

const main = async (): Promise<void> => {
  const missing = missingUiDeps(root);
  if (missing.length > 0) {
    const sample = missing.slice(0, 3).join(', ') + (missing.length > 3 ? ', …' : '');
    await installUiDeps(`${missing.length} ui/ dependency(ies) are not installed (${sample})`);
  }

  const demo = process.env.CONSOLE_BRIDGE_DEMO === '1' ? demoBridge() : null;
  const store = new ConsoleStore(root, processHost(root), demo || liveBridgeClient(), Date.now(), livePoolDepth(), livePoolCatalog(), liveWalletTokens());
  store.bridgeDemo = demo;
  await listenConsole(store, apiPort);
  // Deposits are found and registered with the signers from here, so they go through even with the page closed.
  setInterval(() => void store.syncBridges(new Date()).catch(() => undefined), demo ? 3000 : 20_000);

  const vite = spawn('npm', ['run', 'dev', '--prefix', 'ui', '--', '--port', String(pagePort), '--strictPort', '--host', '127.0.0.1'], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, CONSOLE_API_PORT: String(apiPort) },
  });

  const pageError = await waitForPage(120_000);
  if (pageError) {
    console.error('');
    console.error(`The page did not start: ${pageError}.`);
    console.error(`The usual cause is an incomplete ui/ dependency tree: ${UI_INSTALL_HINT}.`);
    vite.kill('SIGTERM');
    process.exit(1);
  }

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

main().catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});
