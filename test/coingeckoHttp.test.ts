import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from '../src/config';
import { createCoingeckoFeed } from '../src/feeds/coingeckoFeed';

const originalBase = CONFIG.COINGECKO_BASE_URL;
const originalTimeout = CONFIG.REFERENCE_FEED_TIMEOUT_MS;
const makeFeed = () => createCoingeckoFeed({
  referenceId: 'bitcoin', refreshMs: 60000, volSamples: 20, pegBreakBps: 100,
});

beforeEach(() => {
  vi.useFakeTimers();
  CONFIG.COINGECKO_BASE_URL = 'https://prices.example.test/api/v3';
  CONFIG.REFERENCE_FEED_TIMEOUT_MS = 1000;
});

afterEach(() => {
  CONFIG.COINGECKO_BASE_URL = originalBase;
  CONFIG.REFERENCE_FEED_TIMEOUT_MS = originalTimeout;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const waitForAbort = (signal: AbortSignal): Promise<never> => new Promise((_, reject) => {
  signal.addEventListener('abort', () => reject(new DOMException('This operation was aborted', 'AbortError')), { once: true });
});

describe('CoinGecko HTTP failures', () => {
  it('identifies the host and configured deadline when headers never arrive', async () => {
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => waitForAbort(init.signal!)));
    const result = makeFeed().read().catch((err: Error) => err);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await result).toBeInstanceOf(Error);
    expect((await result as Error).message).toContain('timed out after 1000ms host="prices.example.test"');
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([true, false])('keeps the deadline active while reading the body (HTTP ok=%s)', async (ok) => {
    let settled = false;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => ({
      ok, status: ok ? 200 : 429, statusText: ok ? 'OK' : 'Too Many Requests',
      json: () => waitForAbort(init.signal!),
      text: () => waitForAbort(init.signal!),
    })));
    const result = makeFeed().read().catch((err: Error) => err).finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(1000);
    // Check settlement first so the old implementation fails without hanging the test.
    expect(settled).toBe(true);
    expect((await result as Error).message).toContain('timed out after 1000ms host="prices.example.test"');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('preserves transport causes without mislabelling them as timeouts', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' }),
      });
    }));
    await expect(makeFeed().read()).rejects.toThrow(
      'fetch failed host="prices.example.test" cause="CERT_HAS_EXPIRED: certificate has expired"',
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it('preserves an HTTP error and clears its timer', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('slow down', { status: 429, statusText: 'Too Many Requests' })));
    await expect(makeFeed().read()).rejects.toThrow('coingecko 429 Too Many Requests: slow down');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('returns a successful quote and clears its timer', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ bitcoin: { usd: 60000 } })));
    expect((await makeFeed().read()).reference?.price).toBe(60000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears its timer after malformed JSON', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{')));
    await expect(makeFeed().read()).rejects.toThrow('coingecko reference unavailable');
    expect(vi.getTimerCount()).toBe(0);
  });
});
