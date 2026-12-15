import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { z } from 'zod';
import { HttpError, request, type RequestOptions } from './http.js';
import {
  ProviderRejectedError,
  type OutputRef,
  type ProviderStatus,
  type SubmitRequest,
  type VideoProvider,
} from './types.js';
import { bindWorkflow, loadWorkflow } from './workflows.js';

const Queue = z.object({
  queue_running: z.array(z.array(z.unknown())),
  queue_pending: z.array(z.array(z.unknown())),
});
const FileRef = z.object({ filename: z.string(), subfolder: z.string(), type: z.string() });
const History = z.record(
  z.string(),
  z.object({
    outputs: z.record(z.string(), z.record(z.string(), z.unknown())),
    status: z
      .object({ status_str: z.string(), completed: z.boolean(), messages: z.unknown().optional() })
      .nullish(),
  }),
);
const Progress = z.object({
  type: z.literal('progress'),
  data: z.object({ value: z.number(), max: z.number().positive(), prompt_id: z.string() }),
});

export interface ComfyOptions {
  baseUrl: string;
  token?: string;
  retryDelayMs?: number;
}

export class ComfyUIProvider implements VideoProvider {
  readonly id = 'comfyui';
  private readonly clientId = randomUUID();
  private readonly baseUrl: string;

  constructor(private readonly options: ComfyOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, '');
  }

  private headers(): Record<string, string> {
    return this.options.token ? { authorization: `Bearer ${this.options.token}` } : {};
  }

  private send(path: string, init: RequestOptions = {}): Promise<Response> {
    return request(`${this.baseUrl}${path}`, {
      ...init,
      headers: { ...this.headers(), ...(init.headers as Record<string, string> | undefined) },
      retryDelayMs: this.options.retryDelayMs ?? 500,
    });
  }

  private async json(path: string): Promise<unknown> {
    return (await this.send(path, { attempts: 3 })).json();
  }

  async isReady(): Promise<boolean> {
    try {
      await this.send('/system_stats', { timeoutMs: 5_000 });
      return true;
    } catch {
      return false;
    }
  }

  async uploadInput(data: Uint8Array, name: string): Promise<string> {
    const form = new FormData();
    form.set('image', new Blob([new Uint8Array(data)]), name);
    form.set('overwrite', 'true');
    const response = await this.send('/upload/image', { method: 'POST', body: form, attempts: 3 });
    const body = z.object({ name: z.string(), subfolder: z.string() }).parse(await response.json());
    return body.subfolder ? `${body.subfolder}/${body.name}` : body.name;
  }

  async submit({ spec, externalId, filenamePrefix, inputImage }: SubmitRequest) {
    const graph = bindWorkflow(loadWorkflow(spec.kind), {
      ...spec.params,
      inputImage,
      filenamePrefix,
    });
    let response: Response;
    try {
      // Deliberately not retried: after an ambiguous failure the caller polls first.
      response = await this.send('/prompt', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: graph, client_id: this.clientId, prompt_id: externalId }),
      });
    } catch (error) {
      if (error instanceof HttpError && error.status === 400) {
        throw new ProviderRejectedError(error.message);
      }
      throw error;
    }
    const body = z.object({ prompt_id: z.string() }).parse(await response.json());
    return { externalId: body.prompt_id };
  }

  async poll(externalId: string): Promise<ProviderStatus> {
    // Queue first, then history. A job moves queue -> history, so checking in this
    // order cannot miss one that finishes between the two calls.
    const queue = Queue.parse(await this.json('/queue'));
    const has = (entries: unknown[][]) => entries.some((entry) => entry[1] === externalId);
    if (has(queue.queue_running)) return { state: 'running' };
    if (has(queue.queue_pending)) return { state: 'queued' };

    const entry = History.parse(await this.json(`/history/${externalId}`))[externalId];
    if (!entry) return { state: 'unknown' };
    if (entry.status?.status_str === 'error') {
      return { state: 'failed', error: JSON.stringify(entry.status.messages).slice(0, 2000) };
    }
    // Output key names differ between save nodes, so collect every file reference.
    const outputs: OutputRef[] = Object.values(entry.outputs)
      .flatMap((node) => Object.values(node))
      .flatMap((value) => (Array.isArray(value) ? (value as unknown[]) : []))
      .flatMap((item) => {
        const parsed = FileRef.safeParse(item);
        return parsed.success && parsed.data.type === 'output' ? [parsed.data] : [];
      });
    return { state: 'succeeded', outputs };
  }

  watch(externalId: string, onProgress: (percent: number) => void): () => void {
    const url = `${this.baseUrl.replace(/^http/, 'ws')}/ws?clientId=${this.clientId}`;
    const socket = new WebSocket(url, { headers: this.headers() });
    socket.on('error', () => undefined); // polling covers a lost socket
    socket.on('message', (raw, isBinary) => {
      if (isBinary) return;
      try {
        const message = Progress.safeParse(JSON.parse((raw as Buffer).toString('utf8')));
        if (message.success && message.data.data.prompt_id === externalId) {
          const { value, max } = message.data.data;
          onProgress(Math.min(100, Math.round((value / max) * 100)));
        }
      } catch {
        // ignore malformed frames
      }
    });
    return () => socket.terminate();
  }

  async fetchOutput(ref: OutputRef): Promise<Uint8Array> {
    const query = new URLSearchParams({ ...ref }).toString();
    const response = await this.send(`/view?${query}`, { attempts: 3, timeoutMs: 120_000 });
    return new Uint8Array(await response.arrayBuffer());
  }

  async cancel(externalId: string): Promise<void> {
    const post = (path: string, body: unknown) =>
      this.send(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    await post('/queue', { delete: [externalId] });
    if ((await this.poll(externalId)).state === 'running') await post('/interrupt', {});
  }
}
