import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { createProxy, isAllowed, tokenMatches } from '../src/proxy.js';

const TOKEN = 'test-token-0123456789-abcdefghij';

interface Harness {
  proxyUrl: string;
  seen: { path: string; authorization: string | undefined; body: string }[];
  close: () => Promise<void>;
}

async function start(): Promise<Harness> {
  const seen: Harness['seen'] = [];
  const upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      seen.push({
        path: req.url ?? '',
        authorization: req.headers.authorization,
        body: Buffer.concat(chunks).toString(),
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  const wss = new WebSocketServer({ server: upstream, path: '/ws' });
  wss.on('connection', (socket) => {
    socket.send('hello from comfy');
    socket.on('message', (m: Buffer) => socket.send(`echo:${String(m)}`));
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = (upstream.address() as AddressInfo).port;

  const proxy = createProxy({ token: TOKEN, upstreamHost: '127.0.0.1', upstreamPort });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const proxyPort = (proxy.address() as AddressInfo).port;
  return {
    proxyUrl: `127.0.0.1:${proxyPort}`,
    seen,
    close: async () => {
      wss.close();
      for (const server of [proxy, upstream]) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    },
  };
}

describe('auth proxy', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await start();
  });
  afterEach(async () => {
    await h.close();
  });

  const auth = { authorization: `Bearer ${TOKEN}` };

  it('refuses requests without or with a wrong token and never reaches ComfyUI', async () => {
    for (const headers of [{}, { authorization: 'Bearer wrong' }, { authorization: TOKEN }]) {
      const res = await fetch(`http://${h.proxyUrl}/system_stats`, { headers });
      expect(res.status).toBe(401);
    }
    expect(h.seen).toHaveLength(0);
  });

  it('forwards allowed routes with the token stripped', async () => {
    const res = await fetch(`http://${h.proxyUrl}/prompt`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: '{"prompt":{}}',
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(h.seen).toEqual([{ path: '/prompt', authorization: undefined, body: '{"prompt":{}}' }]);
  });

  it('keeps the query string for /view', async () => {
    await fetch(`http://${h.proxyUrl}/view?filename=a.mp4&type=output`, { headers: auth });
    expect(h.seen[0]?.path).toBe('/view?filename=a.mp4&type=output');
  });

  it('refuses routes the worker does not use, even with a valid token', async () => {
    for (const [method, path] of [
      ['GET', '/userdata'],
      ['GET', '/manager/queue/status'],
      ['POST', '/free'],
      ['GET', '/object_info'],
      ['DELETE', '/prompt'],
      ['GET', '/prompt'],
    ] as const) {
      const res = await fetch(`http://${h.proxyUrl}${path}`, { method, headers: auth });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    expect(h.seen).toHaveLength(0);
  });

  it('is not fooled by path tricks', async () => {
    const raw = (rawPath: string): Promise<number> =>
      new Promise((resolve, reject) => {
        const [host, port] = h.proxyUrl.split(':');
        http
          .get({ host, port: Number(port), path: rawPath, headers: auth }, (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          })
          .on('error', reject);
      });
    expect(await raw('/history/../userdata')).toBe(404);
    expect(await raw('/history/%2e%2e/userdata')).toBe(404);
    expect(await raw('/system_stats/')).toBe(404);
    expect(isAllowed('GET', '/VIEW')).toBe(false);
    expect(h.seen).toHaveLength(0);
  });

  it('rejects oversized uploads by declared length', async () => {
    const res = await fetch(`http://${h.proxyUrl}/upload/image`, {
      method: 'POST',
      headers: { ...auth, 'content-length': String(65 * 1024 * 1024) },
      body: 'x',
    }).catch(() => null);
    // Either a clean 413 or the connection is refused outright; it must not reach ComfyUI.
    if (res) expect(res.status).toBe(413);
    expect(h.seen).toHaveLength(0);
  });

  it('proxies an authenticated websocket both ways', async () => {
    const socket = new WebSocket(`ws://${h.proxyUrl}/ws?clientId=abc`, { headers: auth });
    const messages: string[] = [];
    socket.on('message', (m: Buffer) => messages.push(m.toString()));
    await new Promise((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    socket.send('ping');
    await new Promise((resolve) => setTimeout(resolve, 150));
    socket.close();
    expect(messages).toEqual(['hello from comfy', 'echo:ping']);
  });

  it('refuses websocket upgrades without a valid token', async () => {
    const socket = new WebSocket(`ws://${h.proxyUrl}/ws`);
    const status = await new Promise<number>((resolve) => {
      socket.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      socket.once('error', () => undefined);
    });
    expect(status).toBe(401);
  });

  it('answers 502 when ComfyUI is down', async () => {
    const proxy = createProxy({ token: TOKEN, upstreamHost: '127.0.0.1', upstreamPort: 1 });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const port = (proxy.address() as AddressInfo).port;
    const res = await fetch(`http://127.0.0.1:${port}/system_stats`, { headers: auth });
    expect(res.status).toBe(502);
    proxy.closeAllConnections();
    await new Promise((resolve) => proxy.close(resolve));
  });

  it('refuses to start with a missing or short token', () => {
    expect(() => createProxy({ token: '', upstreamHost: 'x', upstreamPort: 1 })).toThrow();
    expect(() => createProxy({ token: 'short', upstreamHost: 'x', upstreamPort: 1 })).toThrow();
  });

  it('compares tokens exactly', () => {
    expect(tokenMatches(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(tokenMatches(`Bearer ${TOKEN} `, TOKEN)).toBe(false);
    expect(tokenMatches(`bearer ${TOKEN}`, TOKEN)).toBe(false);
    expect(tokenMatches(undefined, TOKEN)).toBe(false);
  });
});
