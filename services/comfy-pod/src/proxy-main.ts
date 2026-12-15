import { createProxy } from './proxy.js';

const token = process.env.COMFY_AUTH_TOKEN ?? '';
const listenPort = Number(process.env.PROXY_PORT ?? 8188);
const upstreamPort = Number(process.env.COMFY_INTERNAL_PORT ?? 8189);

// Never log the token or request headers.
const log = (message: string, fields?: Record<string, unknown>): void => {
  process.stderr.write(`${JSON.stringify({ level: 'warn', msg: message, ...fields })}\n`);
};

try {
  const server = createProxy({ token, upstreamHost: '127.0.0.1', upstreamPort, log });
  server.listen(listenPort, '0.0.0.0', () => {
    process.stderr.write(
      `${JSON.stringify({ level: 'info', msg: 'auth proxy listening', listenPort, upstreamPort })}\n`,
    );
  });
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
