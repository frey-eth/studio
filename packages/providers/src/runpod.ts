import { z } from 'zod';
import { HttpError, request, type RequestOptions } from './http.js';

export interface PodInfo {
  id: string;
  name: string;
  status: string;
  hourlyUsd: number;
}

export interface CreatePodRequest {
  name: string;
  gpuType: string;
  /** Enforced by the provider even if this process dies. */
  stopAt: Date;
  idempotencyKey: string;
  env: Record<string, string>;
}

export interface CloudGpu {
  hourlyRateUsd(gpuType: string): Promise<number>;
  createPod(req: CreatePodRequest): Promise<PodInfo>;
  listPods(): Promise<PodInfo[]>;
  /** Succeeds if the pod is already gone. */
  terminatePod(id: string): Promise<void>;
  podUrl(podId: string, port: number): string;
}

const Pod = z
  .object({ id: z.string(), name: z.string(), status: z.string(), cost: z.number() })
  .transform(({ cost, ...pod }): PodInfo => ({ ...pod, hourlyUsd: cost }));
const PodPage = z.object({
  pods: z.array(Pod),
  pagination: z.object({ nextCursor: z.string().nullable(), hasNextPage: z.boolean() }),
});
const Catalog = z.object({
  gpus: z.array(
    z.object({
      id: z.string(),
      price: z.object({ secure: z.number().nullish(), community: z.number().nullish() }),
    }),
  ),
});

export interface RunPodOptions {
  apiKey: string;
  image: string;
  /**
   * COMMUNITY is cheaper but has no network volumes, so the models are downloaded on
   * every pod start. SECURE mounts a network volume that keeps them.
   */
  cloud?: 'SECURE' | 'COMMUNITY';
  /** Required for SECURE. */
  networkVolumeId?: string;
  /** Required for SECURE. */
  dataCenterId?: string;
  baseUrl?: string;
  containerDiskGb?: number;
  podUrl?: (podId: string, port: number) => string;
  retryDelayMs?: number;
}

export class RunPodClient implements CloudGpu {
  constructor(private readonly options: RunPodOptions) {
    if (this.cloud === 'SECURE' && (!options.networkVolumeId || !options.dataCenterId)) {
      throw new Error('Secure Cloud needs a network volume id and a data center');
    }
  }

  private get cloud(): 'SECURE' | 'COMMUNITY' {
    return this.options.cloud ?? 'SECURE';
  }

  private send(path: string, init: RequestOptions = {}): Promise<Response> {
    return request(`${this.options.baseUrl ?? 'https://api.runpod.io'}/v2${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${this.options.apiKey}`,
        'content-type': 'application/json',
        ...(init.headers as Record<string, string> | undefined),
      },
      retryDelayMs: this.options.retryDelayMs ?? 1000,
    });
  }

  async hourlyRateUsd(gpuType: string): Promise<number> {
    const body = await (await this.send('/catalog/gpus', { attempts: 3 })).json();
    const entry = Catalog.parse(body).gpus.find((g) => g.id === gpuType)?.price;
    const price = this.cloud === 'SECURE' ? entry?.secure : entry?.community;
    if (!price || price <= 0) {
      throw new Error(`No ${this.cloud} Cloud price for GPU "${gpuType}"`);
    }
    return price;
  }

  async createPod(req: CreatePodRequest): Promise<PodInfo> {
    const response = await this.send('/pods', {
      method: 'POST',
      headers: { 'idempotency-key': req.idempotencyKey },
      body: JSON.stringify({
        name: req.name,
        image: this.options.image,
        cloud: this.cloud,
        gpu: { id: req.gpuType, count: 1 },
        ...(this.cloud === 'SECURE'
          ? {
              // Network volumes are Secure Cloud only.
              dataCenterIds: [this.options.dataCenterId],
              mounts: { network: [{ volumeId: this.options.networkVolumeId, path: '/workspace' }] },
            }
          : {}),
        // Community pods keep the 18 GB of models on this disk.
        disk: this.options.containerDiskGb ?? (this.cloud === 'SECURE' ? 30 : 60),
        ports: ['8188/http'],
        env: req.env,
        stopAt: req.stopAt.toISOString(),
      }),
    });
    return Pod.parse(await response.json());
  }

  async listPods(): Promise<PodInfo[]> {
    const pods: PodInfo[] = [];
    let cursor: string | null = null;
    do {
      const query: string = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
      const response = await this.send(`/pods${query}`, { attempts: 3 });
      const page = PodPage.parse(await response.json());
      pods.push(...page.pods);
      cursor = page.pagination.hasNextPage ? page.pagination.nextCursor : null;
    } while (cursor);
    return pods;
  }

  async terminatePod(id: string): Promise<void> {
    try {
      await this.send(`/pods/${encodeURIComponent(id)}`, { method: 'DELETE', attempts: 3 });
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return;
      throw error;
    }
  }

  podUrl(podId: string, port: number): string {
    return this.options.podUrl?.(podId, port) ?? `https://${podId}-${port}.proxy.runpod.net`;
  }
}
