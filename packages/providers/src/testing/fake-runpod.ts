import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { closeServer, listen, readBody, reply } from './server.js';

export interface FakePod {
  id: string;
  name: string;
  status: string;
  cost: number;
}

/** Enough of the RunPod REST v2 API to exercise the client and session manager. */
export class FakeRunPod {
  url = '';
  price = 0.89;
  communityPrice = 0.34;
  /** Hourly rate reported by created pods; defaults to the catalog price. */
  podCost: number | undefined;
  terminateFails = false;
  readonly pods = new Map<string, FakePod>();
  readonly creates: { body: Record<string, unknown>; idempotencyKey: string | undefined }[] = [];
  private server: Server | undefined;

  addPod(name: string): FakePod {
    const pod = { id: `pod-${randomUUID()}`, name, status: 'RUNNING', cost: this.price };
    this.pods.set(pod.id, pod);
    return pod;
  }

  async start(): Promise<this> {
    const { server, url } = await listen(async (req, res) => {
      const { pathname } = new URL(req.url ?? '/', 'http://fake');
      if (pathname === '/v2/catalog/gpus') {
        return reply(res, 200, {
          gpus: [{ id: 'RTX 4090', price: { secure: this.price, community: this.communityPrice } }],
        });
      }
      if (pathname === '/v2/pods' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)).toString()) as { name: string };
        const key = req.headers['idempotency-key'];
        this.creates.push({ body, idempotencyKey: typeof key === 'string' ? key : undefined });
        const pod = this.addPod(body.name);
        pod.cost = this.podCost ?? this.price;
        return reply(res, 201, pod);
      }
      if (pathname === '/v2/pods') {
        return reply(res, 200, {
          pods: [...this.pods.values()],
          pagination: { nextCursor: null, hasNextPage: false },
        });
      }
      const match = /^\/v2\/pods\/([^/]+)$/.exec(pathname);
      if (match?.[1] && req.method === 'DELETE') {
        if (this.terminateFails) return reply(res, 500);
        return reply(res, this.pods.delete(match[1]) ? 204 : 404);
      }
      return reply(res, 404);
    });
    this.server = server;
    this.url = url;
    return this;
  }

  async stop(): Promise<void> {
    if (this.server) await closeServer(this.server);
  }
}
