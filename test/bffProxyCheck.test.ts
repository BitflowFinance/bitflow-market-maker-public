import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const run = promisify(execFile);

it.skipIf(!process.allowedNodeEnvironmentFlags.has('--use-env-proxy'))(
  'finds the environment proxy when direct Node fetch cannot reach the API',
  async () => {
    // Neither server forwards traffic. The proxy answers the status request itself.
    const direct = createServer((req) => req.socket.destroy());
    const proxy = createServer((_req, res) => { res.writeHead(204).end(); });
    proxy.on('connect', (_req, socket) => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      socket.once('data', () => socket.end('HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n'));
    });
    const listen = (server: typeof direct) => new Promise<number>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
    });
    const directPort = await listen(direct);
    try {
      const proxyUrl = 'http://127.0.0.1:' + await listen(proxy);
      const env = { ...process.env, NODE_OPTIONS: '', NODE_USE_ENV_PROXY: '0',
        http_proxy: proxyUrl, HTTP_PROXY: proxyUrl, no_proxy: '', NO_PROXY: '' };
      const { stdout } = await run(process.execPath,
        ['scripts/check-bff.mjs', 'http://127.0.0.1:' + directPort + '/api'], { env });
      expect(stdout).toMatch(/Node \(current settings\): (?!HTTP )/);
      expect(stdout).toContain('Node (environment proxy enabled): HTTP 204');
      expect(stdout).toContain('Use NODE_USE_ENV_PROXY=1');
    } finally {
      direct.close();
      proxy.close();
    }
  },
);

it.each([200, 403])('reports a direct HTTP %s response without retrying', async (status) => {
  const server = createServer((_req, res) => { res.writeHead(status).end(); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const attempt = run(process.execPath, ['scripts/check-bff.mjs', 'http://127.0.0.1:' + port], {
      env: { ...process.env, NODE_OPTIONS: '', NODE_USE_ENV_PROXY: '0', no_proxy: '*', NO_PROXY: '*' },
    });
    if (status === 200) {
      const { stdout } = await attempt;
      expect(stdout).toContain('Node (current settings): HTTP 200');
      expect(stdout).not.toContain('environment proxy enabled');
    } else {
      await expect(attempt).rejects.toMatchObject({ code: 1,
        stdout: expect.stringContaining('Node (current settings): HTTP 403') });
    }
  } finally {
    server.close();
  }
});
