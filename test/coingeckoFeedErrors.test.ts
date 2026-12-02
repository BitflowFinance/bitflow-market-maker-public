import { describe, expect, it, vi } from 'vitest';
import { CONFIG } from '../src/config';
import { createCoingeckoFeed } from '../src/feeds/coingeckoFeed';

// The peg feed must fail with a diagnosable error: a bare "fetch failed" from
// global fetch leaves a frozen bot with nothing to act on. The enriched
// message carries the URL (host + query) and the underlying cause, matching
// what describeFetchError already does for the Stacks endpoints.
describe('coingecko feed surfaces fetch failures with context', () => {
  it('names the host and the cause when the network rejects the request', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed');
      }),
    );
    const saved = CONFIG.COINGECKO_BASE_URL;
    CONFIG.COINGECKO_BASE_URL = 'https://api.coingecko.com/api/v3';
    try {
      const feed = createCoingeckoFeed({
        referenceId: 'bitcoin',
        refreshMs: 60_000,
        volSamples: 8,
        pegBreakBps: 500,
      });
      await expect(feed.read()).rejects.toThrow(/fetch failed host="api\.coingecko\.com"/);
    } finally {
      CONFIG.COINGECKO_BASE_URL = saved;
      vi.unstubAllGlobals();
    }
  });

  it('names the host and the cause on abort (timeout)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init?: { signal?: AbortSignal }) =>
          new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
          }),
      ),
    );
    const saved = { url: CONFIG.COINGECKO_BASE_URL, timeout: CONFIG.REFERENCE_FEED_TIMEOUT_MS };
    CONFIG.COINGECKO_BASE_URL = 'https://api.coingecko.com/api/v3';
    CONFIG.REFERENCE_FEED_TIMEOUT_MS = 20;
    try {
      const feed = createCoingeckoFeed({
        referenceId: 'bitcoin',
        refreshMs: 60_000,
        volSamples: 8,
        pegBreakBps: 500,
      });
      await expect(feed.read()).rejects.toThrow(/api\.coingecko\.com/s);
    } finally {
      CONFIG.COINGECKO_BASE_URL = saved.url;
      CONFIG.REFERENCE_FEED_TIMEOUT_MS = saved.timeout;
      vi.unstubAllGlobals();
    }
  });
});
