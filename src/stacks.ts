import { StacksMainnet, StacksTestnet } from '@stacks/network';
import {
  ClarityValue,
  cvToHex,
  parseReadOnlyResponse,
  standardPrincipalCV,
  contractPrincipalCV,
  uintCV,
} from '@stacks/transactions';
import { CONFIG } from './config';

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const retry = async <T>(fn: () => Promise<T>, attempts: number): Promise<T> => {
  let lastError: Error | null = null;
  for (let i = 0; i <= attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err as Error;
      if (i === attempts) break;
      await sleep(1000 * 2 ** i);
    }
  }
  throw lastError ?? new Error('retry failed');
};

export const parseContract = (contract: string): { address: string; name: string } => {
  const [address, name] = String(contract).split('.');
  return { address, name };
};

export const cvToValue = (cv: unknown): unknown => {
  if (!cv) return null;
  const value = (cv as { value?: unknown }).value;
  if (value !== undefined) {
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'object') return cvToValue(value);
    return value;
  }
  return cv;
};

export const cvToBigInt = (cv: unknown): bigint => {
  const v = cvToValue(cv);
  if (v === null || v === undefined) return BigInt(0);
  try {
    return BigInt(String(v));
  } catch {
    return BigInt(0);
  }
};

export const microToString = (atomic: bigint, decimals = 6): string => {
  const negative = atomic < BigInt(0);
  const abs = (negative ? -atomic : atomic).toString().padStart(decimals + 1, '0');
  const whole = abs.slice(0, abs.length - decimals);
  const frac = abs.slice(abs.length - decimals).replace(/0+$/, '');
  const out = frac ? `${whole}.${frac}` : whole;
  return negative ? `-${out}` : out;
};

export const getNetwork = (): StacksMainnet | StacksTestnet => {
  const isMainnet =
    String(CONFIG.STACKS_NETWORK_VERSION || 'mainnet').toLowerCase() === 'mainnet';
  const url = CONFIG.STACKS_NODE_URL || undefined;

  const fetchFn = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), CONFIG.STACKS_CALL_TIMEOUT_MS);
    const headers: Record<string, string> = {
      ...(init?.headers as Record<string, string> | undefined),
    };
    if (CONFIG.STACKS_NODE_KEY) headers['X-API-Key'] = CONFIG.STACKS_NODE_KEY;
    return fetch(input, { ...(init || {}), headers, signal: controller.signal }).finally(() =>
      clearTimeout(timeoutId),
    );
  };

  return isMainnet
    ? new StacksMainnet({ url, fetchFn })
    : new StacksTestnet({ url, fetchFn });
};

export const callReadOnly = async (
  contract: string,
  functionName: string,
  functionArgs: ClarityValue[],
  sender: string,
): Promise<ClarityValue> => {
  const { address, name } = parseContract(contract);
  const network = getNetwork();
  const url = network.getReadOnlyFunctionCallApiUrl(address, name, functionName);
  const body = JSON.stringify({
    sender: sender || address,
    arguments: functionArgs.map((arg) => cvToHex(arg)),
  });

  return retry(async () => {
    const res = await network.fetchFn(url, {
      method: 'POST',
      body,
      headers: { 'Content-Type': 'application/json' },
    });
    if (!res.ok) {
      const msg = await res.text().catch(() => '');
      throw new Error(`read-only ${name}.${functionName} failed (${res.status}): ${msg}`);
    }
    return parseReadOnlyResponse(await res.json());
  }, CONFIG.STACKS_CALL_MAX_RETRIES);
};

// Node's fetch rejects with a bare "fetch failed" and hides the reason in
// err.cause. That reason (TLS, DNS, refused, timeout) plus the host is what lets
// an operator tell a VPN/proxy/filter on their side from an outage or a bad URL.
export const describeFetchError = (err: unknown, url: string): Error => {
  const error = err as Error & { cause?: { code?: string; message?: string } };
  let host = url;
  try {
    host = new URL(url).host;
  } catch {
    // keep the raw url
  }
  const { code } = error.cause ?? {};
  // OpenSSL messages end in a newline, which would split a single-line log entry.
  const message = error.cause?.message?.replace(/\s+/g, ' ').trim();
  const detail = code && message && !message.includes(code) ? `${code}: ${message}` : message || code;
  return new Error(`${error.message} host="${host}"${detail ? ` cause="${detail}"` : ''}`);
};

const fetchOrDescribe = async (url: string, init: RequestInit): Promise<Response> => {
  try {
    return await fetch(url, init);
  } catch (err) {
    throw describeFetchError(err, url);
  }
};

// The BFF names the cause of an HTTP error in the response body
// (`errorCode`, or `detail.error_code` on degraded-position answers). The
// body is only readable once and fetchJson throws it away, so the operator
// used to see a bare "503 Service Unavailable" with no way to tell a wallet
// the engine never registered from a briefly degraded position endpoint.
// Attach the code to the thrown error (message + property) so callers that
// decide on it -- readCurrentBins -- can use it without a second fetch,
// whose answer may already differ from the failed one.
export const bffErrorCode = (err: unknown): string => {
  const withCode = err as Error & { bffErrorCode?: unknown };
  return typeof withCode?.bffErrorCode === 'string' ? withCode.bffErrorCode : '';
};

const readErrorCode = async (res: { json?: () => Promise<unknown> }): Promise<string> => {
  try {
    const body = (await res.json?.()) as { errorCode?: unknown; detail?: { error_code?: unknown } } | null;
    if (!body || typeof body !== 'object') return '';
    if (typeof body.errorCode === 'string') return body.errorCode;
    if (body.detail && typeof body.detail === 'object' && typeof body.detail.error_code === 'string') {
      return body.detail.error_code;
    }
    return '';
  } catch {
    return '';
  }
};

const httpError = async (res: { status: number; statusText: string; json?: () => Promise<unknown> }, url: string): Promise<Error> => {
  const code = await readErrorCode(res);
  const err = new Error(`${res.status} ${res.statusText} (${url})${code ? ` code="${code}"` : ''}`);
  return Object.assign(err, code ? { bffErrorCode: code } : {});
};

export const fetchJson = async <T = unknown>(
  url: string,
  apiKey = '',
): Promise<T> => {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (apiKey) headers['X-API-Key'] = apiKey;
  return retry(async () => {
    const res = await fetchOrDescribe(url, { headers });
    if (!res.ok) throw await httpError(res, url);
    return (await res.json()) as T;
  }, CONFIG.STACKS_CALL_MAX_RETRIES);
};

// Total shares outstanding in one bin, straight from the pool. Bins are SIP-013
// token-ids on the pool contract, keyed by the unsigned id.
export const getBinTotalSupply = async (
  poolContract: string,
  binId: number,
  sender: string,
): Promise<bigint> => {
  const res = await callReadOnly(poolContract, 'get-total-supply', [uintCV(binId)], sender);
  return cvToBigInt((res as { value?: unknown }).value ?? res);
};

// Same as fetchJson but treats 404 as a legitimate "nothing here" answer rather
// than a failure to retry, for endpoints that 404 instead of returning an empty
// collection.
export const fetchJsonAllowMissing = async <T = unknown>(
  url: string,
  apiKey = '',
): Promise<T | null> => {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (apiKey) headers['X-API-Key'] = apiKey;
  return retry(async () => {
    const res = await fetchOrDescribe(url, { headers });
    if (res.status === 404) return null;
    if (!res.ok) throw await httpError(res, url);
    return (await res.json()) as T;
  }, CONFIG.STACKS_CALL_MAX_RETRIES);
};

export const getFtBalance = async (
  tokenContract: string,
  address: string,
): Promise<bigint> => {
  if (!tokenContract || !address) return BigInt(0);
  const owner = address.includes('.')
    ? (() => {
        const { address: a, name: n } = parseContract(address);
        return contractPrincipalCV(a, n);
      })()
    : standardPrincipalCV(address);
  const response = await callReadOnly(tokenContract, 'get-balance', [owner], address);
  return cvToBigInt((response as { value?: unknown }).value ?? response);
};