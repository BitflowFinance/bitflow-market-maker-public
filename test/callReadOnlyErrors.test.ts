import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { uintCV } from '@stacks/transactions';
import { CONFIG } from '../src/config';
import { callReadOnly, getFtBalance } from '../src/stacks';

// Found on a first-run dry-run tick (2026-12-02): one stalled read-only
// balance call burned the whole retry ladder (4 attempts x 30s timeout +
// backoff, ~129s) and froze the tick, and the error that surfaced was a bare
// transport failure with no host or cause — unlike fetchJson, whose failures
// PR #13 taught to name both. callReadOnly now describes transport failures
// the same way; HTTP status errors keep their existing shape.

const tlsFailure = (): Error =>
  Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('error:0A00010B:SSL routines::wrong version number'), {
      code: 'ERR_SSL_WRONG_VERSION_NUMBER',
    }),
  });

const TOKEN = 'SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4.sbtc-token';
const SENDER = 'SP1DV2KSFZNY1YF40P4TB83YTJ1AN3JA19J3BSXCZ';
const saved = { retries: CONFIG.STACKS_CALL_MAX_RETRIES, nodeUrl: CONFIG.STACKS_NODE_URL };

beforeEach(() => {
  CONFIG.STACKS_CALL_MAX_RETRIES = 0;
  CONFIG.STACKS_NODE_URL = '';
});

afterEach(() => {
  CONFIG.STACKS_CALL_MAX_RETRIES = saved.retries;
  CONFIG.STACKS_NODE_URL = saved.nodeUrl;
  vi.unstubAllGlobals();
});

describe('callReadOnly transport failures', () => {
  it('rejects with the host and cause named, not a bare "fetch failed"', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(tlsFailure())));
    await expect(callReadOnly(TOKEN, 'get-balance', [], SENDER)).rejects.toThrow(
      /^fetch failed host="api\.mainnet\.hiro\.so" cause="ERR_SSL_WRONG_VERSION_NUMBER/,
    );
  });

  it('getFtBalance surfaces the described error to its caller', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(tlsFailure())));
    await expect(getFtBalance(TOKEN, SENDER)).rejects.toThrow(/host="api\.mainnet\.hiro\.so"/);
  });

  it('leaves HTTP status errors in their existing shape', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 500, text: async () => 'boom', json: async () => ({}) })),
    );
    await expect(callReadOnly(TOKEN, 'get-balance', [], SENDER)).rejects.toThrow(
      /^read-only sbtc-token\.get-balance failed \(500\): boom$/,
    );
  });

  it('still parses a successful read-only response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ okay: true, result: '0x0100000000000000000000000000000007' }),
        text: async () => '',
      })),
    );
    const res = await callReadOnly(TOKEN, 'get-balance', [], SENDER);
    expect(res).toEqual(uintCV(7));
  });
});
