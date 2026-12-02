import { ChildProcess, spawn } from 'child_process';
import { FSWatcher, watch } from 'fs';
import { join } from 'path';

const WATCHER_LIMIT_CODES = new Set(['EMFILE', 'ENOSPC']);
const STDERR_CAP_BYTES = 8192;
const DEFAULT_READY_TIMEOUT_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 200;

export interface WatchProbeResult {
  ok: boolean;
  code?: string;
}

export type WatchFn = (filename: string) => Pick<FSWatcher, 'close'>;

// Probe whether OS file-watching (inotify / kqueue) has a free handle before
// spawning Vite. On Linux VPSes, containers, and devcontainers with the default
// fs.inotify.max_user_instances=128, Vite crashes on ui/vite.config.ts with
// EMFILE unless CHOKIDAR_USEPOLLING=1 is set.
export const probeNativeWatch = (
  targetPath: string,
  watchFn: WatchFn = (p) => watch(p),
): WatchProbeResult => {
  let watcher: Pick<FSWatcher, 'close'> | null = null;
  try {
    watcher = watchFn(targetPath);
    return { ok: true };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code && WATCHER_LIMIT_CODES.has(code)) {
      return { ok: false, code };
    }
    return { ok: true };
  } finally {
    try {
      watcher?.close();
    } catch {
      // ignore close errors on an aborted probe
    }
  }
};

export const isWatcherLimitOutput = (stderr: string): boolean =>
  /(?:^|[\s:(])(EMFILE|ENOSPC)(?:$|[\s:),])/m.test(stderr) ||
  /too many open files/i.test(stderr) ||
  /System limit for number of file watchers reached/i.test(stderr);

export const buildViteEnv = (
  baseEnv: NodeJS.ProcessEnv,
  apiPort: number,
  usePolling: boolean,
): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    CONSOLE_API_PORT: String(apiPort),
  };
  if (usePolling && baseEnv.CHOKIDAR_USEPOLLING === undefined) {
    env.CHOKIDAR_USEPOLLING = '1';
  }
  return env;
};

export interface ViteChildLike {
  stderr: NodeJS.ReadableStream | null;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: 'error', listener: (err: Error) => void): this;
  removeListener(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  removeListener(event: 'error', listener: (err: Error) => void): this;
  kill(signal?: NodeJS.Signals): boolean;
}

export interface StartViteOptions {
  root: string;
  apiPort: number;
  pagePort: number;
  baseEnv?: NodeJS.ProcessEnv;
  readyTimeoutMs?: number;
  pollIntervalMs?: number;
  onUnexpectedExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
  watchFn?: WatchFn;
  spawnVite?: (args: string[], env: NodeJS.ProcessEnv) => ViteChildLike;
  probeUrl?: (url: string) => Promise<boolean>;
  log?: (message: string) => void;
  forwardStderr?: (chunk: Buffer | string) => void;
}

export interface VitePageHandle {
  child: ViteChildLike;
  usedPolling: boolean;
  stop: () => void;
}

const defaultProbeUrl = async (url: string): Promise<boolean> => {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
    return res.status === 200;
  } catch {
    return false;
  }
};

const defaultSpawnVite = (root: string) => (args: string[], env: NodeJS.ProcessEnv): ChildProcess =>
  spawn('npm', args, {
    cwd: root,
    stdio: ['inherit', 'inherit', 'pipe'],
    env,
  });

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const formatExit = (code: number | null, signal: NodeJS.Signals | null): string =>
  signal ? `signal ${signal}` : `exit code ${code ?? 'unknown'}`;

interface AttemptResult {
  ready: boolean;
  child: ViteChildLike;
  stderr: string;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  error?: Error;
}

const attemptViteStart = async (
  args: string[],
  env: NodeJS.ProcessEnv,
  readyUrl: string,
  opts: {
    readyTimeoutMs: number;
    pollIntervalMs: number;
    spawnVite: (args: string[], env: NodeJS.ProcessEnv) => ViteChildLike;
    probeUrl: (url: string) => Promise<boolean>;
    forwardStderr: (chunk: Buffer | string) => void;
  },
): Promise<AttemptResult> => {
  const child = opts.spawnVite(args, env);
  let stderr = '';
  let exited = false;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let spawnError: Error | undefined;

  if (child.stderr) {
    child.stderr.on('data', (chunk: Buffer | string) => {
      opts.forwardStderr(chunk);
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (stderr.length < STDERR_CAP_BYTES) {
        stderr += text.slice(0, STDERR_CAP_BYTES - stderr.length);
      }
    });
  }

  const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    exited = true;
    exitCode = code;
    exitSignal = signal;
  };
  const onError = (err: Error): void => {
    exited = true;
    spawnError = err;
  };

  child.on('exit', onExit);
  child.on('error', onError);

  const deadline = Date.now() + opts.readyTimeoutMs;
  while (!exited && Date.now() < deadline) {
    if (await opts.probeUrl(readyUrl)) {
      child.removeListener('exit', onExit);
      child.removeListener('error', onError);
      return { ready: true, child, stderr, exitCode, exitSignal };
    }
    if (exited) break;
    await sleep(opts.pollIntervalMs);
  }

  child.removeListener('exit', onExit);
  child.removeListener('error', onError);

  if (!exited) {
    child.kill('SIGTERM');
    return {
      ready: false,
      child,
      stderr,
      exitCode: null,
      exitSignal: null,
      error: new Error(`Local page did not respond at ${readyUrl} within ${Math.round(opts.readyTimeoutMs / 1000)}s`),
    };
  }

  return { ready: false, child, stderr, exitCode, exitSignal, error: spawnError };
};

// Launch the Vite UI dev server, fall back to polling if OS file watchers are
// exhausted (EMFILE / ENOSPC), and wait until /api/fleet answers HTTP 200
// before reporting the page URL as ready.
export const startVitePage = async (opts: StartViteOptions): Promise<VitePageHandle> => {
  const baseEnv = opts.baseEnv ?? process.env;
  const readyTimeoutMs = opts.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  const pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const spawnVite = opts.spawnVite ?? defaultSpawnVite(opts.root);
  const probeUrl = opts.probeUrl ?? defaultProbeUrl;
  const log = opts.log ?? ((msg: string) => console.warn(msg));
  const forwardStderr = opts.forwardStderr ?? ((chunk: Buffer | string) => process.stderr.write(chunk));

  const args = [
    'run',
    'dev',
    '--prefix',
    'ui',
    '--',
    '--port',
    String(opts.pagePort),
    '--strictPort',
    '--host',
    '127.0.0.1',
  ];
  const readyUrl = `http://127.0.0.1:${opts.pagePort}/api/fleet`;

  const explicitPolling = baseEnv.CHOKIDAR_USEPOLLING;
  let usePolling = explicitPolling === '1' || explicitPolling === 'true';

  if (explicitPolling === undefined) {
    const probe = probeNativeWatch(join(opts.root, 'ui', 'vite.config.ts'), opts.watchFn);
    if (!probe.ok) {
      usePolling = true;
      log(`File-watcher limit reached (${probe.code}); starting the local page with polling (CHOKIDAR_USEPOLLING=1).`);
    }
  }

  const runAttempt = (polling: boolean): Promise<AttemptResult> =>
    attemptViteStart(args, buildViteEnv(baseEnv, opts.apiPort, polling), readyUrl, {
      readyTimeoutMs,
      pollIntervalMs,
      spawnVite,
      probeUrl,
      forwardStderr,
    });

  let attempt = await runAttempt(usePolling);

  // Even if the single-file probe succeeded, Vite opens additional watchers for
  // ui/src; retry once with polling if it hits EMFILE/ENOSPC mid-startup.
  if (!attempt.ready && !usePolling && explicitPolling === undefined && isWatcherLimitOutput(attempt.stderr)) {
    usePolling = true;
    log('Local page hit the OS file-watcher limit; retrying with polling (CHOKIDAR_USEPOLLING=1).');
    attempt = await runAttempt(true);
  }

  if (!attempt.ready) {
    if (attempt.error) throw attempt.error;
    throw new Error(
      `Local page exited before becoming ready at http://127.0.0.1:${opts.pagePort} (${formatExit(attempt.exitCode, attempt.exitSignal)})`,
    );
  }

  let stopping = false;
  attempt.child.on('exit', (code, signal) => {
    if (!stopping && opts.onUnexpectedExit) {
      opts.onUnexpectedExit(code, signal);
    }
  });

  return {
    child: attempt.child,
    usedPolling: usePolling,
    stop: () => {
      stopping = true;
      attempt.child.kill('SIGTERM');
    },
  };
};
