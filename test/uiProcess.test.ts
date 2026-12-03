import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ViteChildLike,
  buildViteEnv,
  isWatcherLimitOutput,
  probeNativeWatch,
  startVitePage,
} from '../src/console/uiProcess';

beforeEach(() => {
  vi.stubGlobal('fetch', async () => {
    throw new Error('unexpected live network fetch in offline uiProcess test');
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

class FakeChild extends EventEmitter implements ViteChildLike {
  stderr = new PassThrough();
  killedWith: Array<NodeJS.Signals | undefined> = [];

  kill(signal?: NodeJS.Signals): boolean {
    this.killedWith.push(signal);
    return true;
  }
}

const errno = (code: string, message: string): NodeJS.ErrnoException => {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
};

describe('uiProcess watcher probe and env helpers', () => {
  it('closes the watcher and returns ok when native fs.watch succeeds', () => {
    let closed = false;
    const res = probeNativeWatch('/tmp/vite.config.ts', () => ({
      close: () => {
        closed = true;
      },
    }));
    expect(res).toEqual({ ok: true });
    expect(closed).toBe(true);
  });

  it('detects EMFILE and ENOSPC watcher limits from native fs.watch', () => {
    expect(
      probeNativeWatch('/tmp/vite.config.ts', () => {
        throw errno('EMFILE', 'EMFILE: too many open files');
      }),
    ).toEqual({ ok: false, code: 'EMFILE' });

    expect(
      probeNativeWatch('/tmp/vite.config.ts', () => {
        throw errno('ENOSPC', 'ENOSPC: System limit for number of file watchers reached');
      }),
    ).toEqual({ ok: false, code: 'ENOSPC' });
  });

  it('does not swallow unrelated errors as watcher-limit failures', () => {
    expect(
      probeNativeWatch('/tmp/missing.ts', () => {
        throw errno('ENOENT', 'no such file');
      }),
    ).toEqual({ ok: true });
  });

  it('recognizes EMFILE and ENOSPC in Vite stderr without false positives', () => {
    expect(
      isWatcherLimitOutput("Error: EMFILE: too many open files, watch '/repo/ui/vite.config.ts'"),
    ).toBe(true);
    expect(
      isWatcherLimitOutput('Error: ENOSPC: System limit for number of file watchers reached'),
    ).toBe(true);
    expect(isWatcherLimitOutput('Error: Port 5191 is already in use')).toBe(false);
    expect(isWatcherLimitOutput('EADDRINUSE: address already in use 127.0.0.1:5191')).toBe(false);
  });

  it('sets CONSOLE_API_PORT and respects explicit CHOKIDAR_USEPOLLING', () => {
    const native = buildViteEnv({ PATH: '/usr/bin' }, 4173, false);
    expect(native.CONSOLE_API_PORT).toBe('4173');
    expect(native.CHOKIDAR_USEPOLLING).toBeUndefined();

    const polling = buildViteEnv({ PATH: '/usr/bin' }, 4180, true);
    expect(polling.CONSOLE_API_PORT).toBe('4180');
    expect(polling.CHOKIDAR_USEPOLLING).toBe('1');

    const userOverride = buildViteEnv({ CHOKIDAR_USEPOLLING: '0' }, 4180, true);
    expect(userOverride.CHOKIDAR_USEPOLLING).toBe('0');
  });
});

describe('startVitePage', () => {
  it('waits until /api/fleet answers before resolving', async () => {
    const child = new FakeChild();
    const seenUrls: string[] = [];
    let checks = 0;

    const handle = await startVitePage({
      root: '/repo',
      apiPort: 4173,
      pagePort: 5191,
      baseEnv: {},
      pollIntervalMs: 5,
      readyTimeoutMs: 1000,
      watchFn: () => ({ close: () => undefined }),
      spawnVite: () => child,
      probeUrl: async (url) => {
        seenUrls.push(url);
        checks += 1;
        return checks >= 3;
      },
      log: () => undefined,
      forwardStderr: () => undefined,
    });

    expect(checks).toBe(3);
    expect(seenUrls[0]).toBe('http://127.0.0.1:5191/api/fleet');
    expect(handle.usedPolling).toBe(false);
  });

  it('starts immediately with CHOKIDAR_USEPOLLING=1 when native watch probe hits EMFILE', async () => {
    const child = new FakeChild();
    const envs: NodeJS.ProcessEnv[] = [];
    const logs: string[] = [];

    const handle = await startVitePage({
      root: '/repo',
      apiPort: 4173,
      pagePort: 5191,
      baseEnv: {},
      pollIntervalMs: 5,
      readyTimeoutMs: 1000,
      watchFn: () => {
        throw errno('EMFILE', 'too many open files');
      },
      spawnVite: (_args, env) => {
        envs.push(env);
        return child;
      },
      probeUrl: async () => true,
      log: (msg) => logs.push(msg),
      forwardStderr: () => undefined,
    });

    expect(envs).toHaveLength(1);
    expect(envs[0].CHOKIDAR_USEPOLLING).toBe('1');
    expect(handle.usedPolling).toBe(true);
    expect(logs.some((l) => l.includes('EMFILE') && l.includes('CHOKIDAR_USEPOLLING=1'))).toBe(true);
  });

  it('retries once with polling when Vite exits mid-startup with EMFILE', async () => {
    const envs: NodeJS.ProcessEnv[] = [];
    const logs: string[] = [];
    let attempt = 0;

    const handle = await startVitePage({
      root: '/repo',
      apiPort: 4173,
      pagePort: 5191,
      baseEnv: {},
      pollIntervalMs: 5,
      readyTimeoutMs: 1000,
      watchFn: () => ({ close: () => undefined }),
      spawnVite: (_args, env) => {
        attempt += 1;
        envs.push(env);
        const child = new FakeChild();
        if (attempt === 1) {
          queueMicrotask(() => {
            child.stderr.write("Error: EMFILE: too many open files, watch '/repo/ui/vite.config.ts'\n");
            child.emit('exit', 1, null);
          });
        }
        return child;
      },
      probeUrl: async () => attempt === 2,
      log: (msg) => logs.push(msg),
      forwardStderr: () => undefined,
    });

    expect(attempt).toBe(2);
    expect(envs[0].CHOKIDAR_USEPOLLING).toBeUndefined();
    expect(envs[1].CHOKIDAR_USEPOLLING).toBe('1');
    expect(handle.usedPolling).toBe(true);
    expect(logs.some((l) => l.includes('retrying with polling'))).toBe(true);
  });

  it('fails cleanly instead of hanging when Vite exits with a non-watcher error', async () => {
    let attempts = 0;

    await expect(
      startVitePage({
        root: '/repo',
        apiPort: 4173,
        pagePort: 5191,
        baseEnv: {},
        pollIntervalMs: 5,
        readyTimeoutMs: 1000,
        watchFn: () => ({ close: () => undefined }),
        spawnVite: () => {
          attempts += 1;
          const child = new FakeChild();
          queueMicrotask(() => {
            child.stderr.write('Error: Port 5191 is already in use\n');
            child.emit('exit', 1, null);
          });
          return child;
        },
        probeUrl: async () => false,
        log: () => undefined,
        forwardStderr: () => undefined,
      }),
    ).rejects.toThrow('Local page exited before becoming ready at http://127.0.0.1:5191 (exit code 1)');

    expect(attempts).toBe(1);
  });

  it('notifies onUnexpectedExit after startup, but not on intentional stop()', async () => {
    const childA = new FakeChild();
    let unexpectedCount = 0;
    let lastCode: number | null = null;

    await startVitePage({
      root: '/repo',
      apiPort: 4173,
      pagePort: 5191,
      baseEnv: {},
      pollIntervalMs: 5,
      readyTimeoutMs: 1000,
      watchFn: () => ({ close: () => undefined }),
      spawnVite: () => childA,
      probeUrl: async () => true,
      onUnexpectedExit: (code) => {
        unexpectedCount += 1;
        lastCode = code;
      },
      log: () => undefined,
      forwardStderr: () => undefined,
    });

    childA.emit('exit', 1, null);
    expect(unexpectedCount).toBe(1);
    expect(lastCode).toBe(1);

    const childB = new FakeChild();
    let unexpectedAfterStop = 0;

    const handleB = await startVitePage({
      root: '/repo',
      apiPort: 4173,
      pagePort: 5191,
      baseEnv: {},
      pollIntervalMs: 5,
      readyTimeoutMs: 1000,
      watchFn: () => ({ close: () => undefined }),
      spawnVite: () => childB,
      probeUrl: async () => true,
      onUnexpectedExit: () => {
        unexpectedAfterStop += 1;
      },
      log: () => undefined,
      forwardStderr: () => undefined,
    });

    handleB.stop();
    childB.emit('exit', 0, 'SIGTERM');
    expect(childB.killedWith).toEqual(['SIGTERM']);
    expect(unexpectedAfterStop).toBe(0);
  });

  it('captures late stderr flushed between exit and close before deciding whether to retry', async () => {
    const envs: NodeJS.ProcessEnv[] = [];
    let attempt = 0;

    const handle = await startVitePage({
      root: '/repo',
      apiPort: 4173,
      pagePort: 5191,
      baseEnv: {},
      pollIntervalMs: 5,
      readyTimeoutMs: 1000,
      watchFn: () => ({ close: () => undefined }),
      spawnVite: (_args, env) => {
        attempt += 1;
        envs.push(env);
        const child = new FakeChild();
        if (attempt === 1) {
          queueMicrotask(() => {
            // Simulate Node firing 'exit' before buffered stderr drains and 'close' fires.
            child.emit('exit', 1, null);
            setTimeout(() => {
              child.stderr.write('Error: ENOSPC: System limit for number of file watchers reached\n');
              child.stderr.end();
              child.emit('close', 1, null);
            }, 15);
          });
        }
        return child;
      },
      probeUrl: async () => attempt === 2,
      log: () => undefined,
      forwardStderr: () => undefined,
    });

    expect(attempt).toBe(2);
    expect(envs[0].CHOKIDAR_USEPOLLING).toBeUndefined();
    expect(envs[1].CHOKIDAR_USEPOLLING).toBe('1');
    expect(handle.usedPolling).toBe(true);
  });

  it('does not treat a dead Vite child as ready if another server answers on pagePort', async () => {
    const child = new FakeChild();

    await expect(
      startVitePage({
        root: '/repo',
        apiPort: 4173,
        pagePort: 5191,
        baseEnv: {},
        pollIntervalMs: 5,
        readyTimeoutMs: 1000,
        watchFn: () => ({ close: () => undefined }),
        spawnVite: () => child,
        probeUrl: async () => {
          // Our Vite child fails (--strictPort) while an unrelated server answers 200.
          child.stderr.write('Error: Port 5191 is already in use\n');
          child.stderr.end();
          child.emit('exit', 1, null);
          child.emit('close', 1, null);
          return true;
        },
        log: () => undefined,
        forwardStderr: () => undefined,
      }),
    ).rejects.toThrow('Local page exited before becoming ready at http://127.0.0.1:5191 (exit code 1)');
  });

  it('kills Vite and throws when readiness probe times out', async () => {
    const child = new FakeChild();

    await expect(
      startVitePage({
        root: '/repo',
        apiPort: 4173,
        pagePort: 5191,
        baseEnv: {},
        pollIntervalMs: 5,
        readyTimeoutMs: 25,
        watchFn: () => ({ close: () => undefined }),
        spawnVite: () => child,
        probeUrl: async () => false,
        log: () => undefined,
        forwardStderr: () => undefined,
      }),
    ).rejects.toThrow('Local page did not respond at http://127.0.0.1:5191/api/fleet');

    expect(child.killedWith).toEqual(['SIGTERM']);
  });

  it('aborts startup cleanly via AbortSignal without leaving an orphan or retrying', async () => {
    const child = new FakeChild();
    const ac = new AbortController();
    let attempts = 0;

    await expect(
      startVitePage({
        root: '/repo',
        apiPort: 4173,
        pagePort: 5191,
        baseEnv: {},
        pollIntervalMs: 50,
        readyTimeoutMs: 1000,
        signal: ac.signal,
        watchFn: () => ({ close: () => undefined }),
        spawnVite: () => {
          attempts += 1;
          setTimeout(() => {
            child.stderr.write('Error: EMFILE: too many open files\n');
            ac.abort();
          }, 10);
          return child;
        },
        probeUrl: async () => false,
        log: () => undefined,
        forwardStderr: () => undefined,
      }),
    ).rejects.toThrow('Local page startup aborted');

    expect(attempts).toBe(1);
    expect(child.killedWith).toEqual(['SIGTERM']);
  });

  it('propagates child spawn errors immediately without hanging', async () => {
    const child = new FakeChild();

    await expect(
      startVitePage({
        root: '/repo',
        apiPort: 4173,
        pagePort: 5191,
        baseEnv: {},
        pollIntervalMs: 50,
        readyTimeoutMs: 1000,
        watchFn: () => ({ close: () => undefined }),
        spawnVite: () => {
          queueMicrotask(() => child.emit('error', errno('ENOENT', 'spawn npm ENOENT')));
          return child;
        },
        probeUrl: async () => false,
        log: () => undefined,
        forwardStderr: () => undefined,
      }),
    ).rejects.toThrow('spawn npm ENOENT');
  });
});
