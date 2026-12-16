import type { NextRequest } from 'next/server';

/**
 * Forwards /api to the Go API when the dashboard runs on Vercel. A rewrite cannot be used
 * there: Vercel's router does not resolve a subdomain of a domain the account also holds
 * whose DNS is elsewhere. Outside Vercel the rewrite in next.config.mjs answers first.
 */
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const API = process.env.API_URL?.trim() || 'https://studio-api.yelio.org';
const REQUEST = [
  'cookie',
  'content-type',
  'origin',
  'idempotency-key',
  'last-event-id',
  'range',
  'accept',
];
const RESPONSE = [
  'content-type',
  'cache-control',
  'accept-ranges',
  'content-range',
  'last-modified',
  'x-content-type-options',
];

async function forward(request: NextRequest): Promise<Response> {
  const headers = new Headers({ 'accept-encoding': 'identity' });
  for (const name of REQUEST) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  const upstream = await fetch(`${API}${request.nextUrl.pathname}${request.nextUrl.search}`, {
    method: request.method,
    headers,
    body: hasBody ? await request.arrayBuffer() : null,
    cache: 'no-store',
    redirect: 'manual',
    signal: request.signal,
  });
  const out = new Headers();
  for (const name of RESPONSE) {
    const value = upstream.headers.get(name);
    if (value) out.set(name, value);
  }
  for (const cookie of upstream.headers.getSetCookie()) out.append('set-cookie', cookie);
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

export { forward as GET, forward as POST, forward as PUT, forward as PATCH, forward as DELETE };
