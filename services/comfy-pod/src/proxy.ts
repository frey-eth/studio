import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';

/**
 * Authenticating reverse proxy in front of ComfyUI.
 *
 * ComfyUI has no authentication and the RunPod HTTP proxy URL is public, so
 * without this anyone who finds the URL could run workloads on our GPU. The
 * proxy requires `Authorization: Bearer <token>` on every request and every
 * WebSocket upgrade, and only forwards the routes the worker actually uses.
 * Everything else (ComfyUI's userdata, manager, model and extension routes) is
 * refused even with a valid token.
 */

export const MIN_TOKEN_LENGTH = 24;
export const MAX_BODY_BYTES = 64 * 1024 * 1024;

interface Route {
  method: string;
  /** Exact path or a prefix ending in `/`. */
  path: string;
}

const ROUTES: readonly Route[] = [
  { method: 'GET', path: '/system_stats' },
  { method: 'POST', path: '/upload/image' },
  { method: 'POST', path: '/prompt' },
  { method: 'GET', path: '/queue' },
  { method: 'POST', path: '/queue' },
  { method: 'GET', path: '/history/' },
  { method: 'GET', path: '/view' },
  { method: 'POST', path: '/interrupt' },
  { method: 'GET', path: '/ws' },
];

export function isAllowed(method: string, pathname: string): boolean {
  return ROUTES.some(
    (route) =>
      route.method === method &&
      (route.path.endsWith('/') ? pathname.startsWith(route.path) : pathname === route.path),
  );
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/** Constant-time comparison; hashing first makes the lengths equal. */
export function tokenMatches(header: string | undefined, token: string): boolean {
  if (header === undefined) return false;
  const match = /^Bearer (.+)$/.exec(header);
  const presented = match?.[1];
  if (presented === undefined) return false;
  return timingSafeEqual(digest(presented), digest(token));
}

export interface ProxyOptions {
  token: string;
  upstreamHost: string;
  upstreamPort: number;
  log?: (message: string, fields?: Record<string, unknown>) => void;
}

export function createProxy(options: ProxyOptions): http.Server {
  if (options.token.length < MIN_TOKEN_LENGTH) {
    throw new Error(`COMFY_AUTH_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters`);
  }
  const log = options.log ?? (() => undefined);

  const reject = (res: http.ServerResponse, status: number, message: string): void => {
    res.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
    res.end(JSON.stringify({ error: message }));
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://proxy');
    if (!tokenMatches(req.headers.authorization, options.token)) {
      log('rejected: bad credentials', { method: req.method, path: url.pathname });
      return reject(res, 401, 'unauthorized');
    }
    if (!isAllowed(req.method ?? '', url.pathname)) {
      log('rejected: route not allowed', { method: req.method, path: url.pathname });
      return reject(res, 404, 'not found');
    }
    const declared = Number(req.headers['content-length'] ?? 0);
    if (declared > MAX_BODY_BYTES) return reject(res, 413, 'body too large');

    const headers = { ...req.headers };
    delete headers.authorization;
    delete headers.host;
    const upstream = http.request(
      {
        host: options.upstreamHost,
        port: options.upstreamPort,
        method: req.method,
        path: `${url.pathname}${url.search}`,
        headers,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    upstream.on('error', (error) => {
      log('upstream error', { message: error.message });
      if (!res.headersSent) reject(res, 502, 'ComfyUI is not reachable');
      else res.destroy();
    });
    let received = 0;
    req.on('data', (chunk: Buffer) => {
      received += chunk.length;
      if (received > MAX_BODY_BYTES) {
        upstream.destroy();
        req.destroy();
      }
    });
    req.pipe(upstream);
  });

  server.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? '/', 'http://proxy');
    const refuse = (status: string): void => {
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    };
    if (!tokenMatches(req.headers.authorization, options.token)) {
      log('rejected: bad websocket credentials', { path: url.pathname });
      return refuse('401 Unauthorized');
    }
    if (!isAllowed('GET', url.pathname)) return refuse('404 Not Found');

    const upstream = net.connect(options.upstreamPort, options.upstreamHost, () => {
      const lines = [`GET ${url.pathname}${url.search} HTTP/1.1`, `Host: ${options.upstreamHost}`];
      for (const [name, value] of Object.entries(req.headers)) {
        if (name === 'authorization' || name === 'host' || value === undefined) continue;
        lines.push(`${name}: ${Array.isArray(value) ? value.join(', ') : value}`);
      }
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head.length > 0) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    const close = (): void => {
      upstream.destroy();
      socket.destroy();
    };
    upstream.on('error', close);
    socket.on('error', close);
    socket.on('close', close);
    upstream.on('close', close);
  });

  return server;
}
