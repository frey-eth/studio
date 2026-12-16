/** The browser talks to one origin; /api is forwarded to the Go API. */
const api = process.env.API_URL?.trim() || 'http://127.0.0.1:8080';

export default {
  agentRules: false,
  // Vercel builds its own output; the container image needs the standalone server.
  ...(process.env.VERCEL
    ? {}
    : { output: 'standalone', outputFileTracingRoot: new URL('../..', import.meta.url).pathname }),
  // Compression would buffer the server-sent event stream.
  compress: false,
  async redirects() {
    return [{ source: '/campaigns', destination: '/', permanent: false }];
  },
  // On Vercel app/api/[...path]/route.ts forwards instead.
  async rewrites() {
    if (process.env.VERCEL) return [];
    return [{ source: '/api/:path*', destination: `${api}/api/:path*` }];
  },
};
