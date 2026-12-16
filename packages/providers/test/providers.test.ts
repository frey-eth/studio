import { GenerationSpec } from '@yelio/contracts';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  bindWorkflow,
  ComfyUIProvider,
  LocalStorage,
  loadWorkflow,
  ProviderRejectedError,
  RunPodClient,
} from '../src/index.js';
import { FakeComfy, FakeRunPod } from '../src/testing/index.js';

const video = GenerationSpec.parse({
  kind: 'IMAGE_TO_VIDEO',
  params: { prompt: 'a calm street at dawn', seed: 7, inputImageKey: 'k.png' },
});

describe('workflow templates', () => {
  it.each(['TEXT_TO_IMAGE', 'IMAGE_TO_VIDEO'] as const)('%s maps every node link', (kind) => {
    const { graph, params } = loadWorkflow(kind);
    for (const node of Object.values(graph)) {
      for (const input of Object.values(node.inputs)) {
        if (Array.isArray(input)) expect(graph).toHaveProperty(String(input[0]));
      }
    }
    for (const [nodeId, input] of Object.values(params)) {
      expect(graph[nodeId]?.inputs).toHaveProperty(input);
    }
  });

  it('binds values without changing the template, and rejects missing ones', () => {
    const template = loadWorkflow('IMAGE_TO_VIDEO');
    const values = { ...video.params, inputImage: 'in.png', filenamePrefix: 'p' };
    const graph = bindWorkflow(template, values);
    expect(graph['55']?.inputs).toMatchObject({ width: 704, height: 1280, length: 121 });
    expect(graph['3']?.inputs.seed).toBe(7);
    expect(template.graph['3']?.inputs.seed).toBe(0);
    expect(() => bindWorkflow(template, { ...values, inputImage: undefined })).toThrow(
      /inputImage/,
    );
  });

  it('rejects a frame count Wan cannot generate', () => {
    expect(
      GenerationSpec.safeParse({
        kind: 'IMAGE_TO_VIDEO',
        params: { prompt: 'x', seed: 1, inputImageKey: 'k', lengthFrames: 120 },
      }).success,
    ).toBe(false);
  });
});

describe('ComfyUIProvider', () => {
  let comfy: FakeComfy;
  let provider: ComfyUIProvider;
  beforeEach(async () => {
    comfy = await new FakeComfy().start();
    provider = new ComfyUIProvider({ baseUrl: comfy.url, token: 't', retryDelayMs: 1 });
  });
  afterEach(() => comfy.stop());

  it('goes unknown -> running -> succeeded under the caller supplied id', async () => {
    const externalId = 'job-1';
    expect(await provider.poll(externalId)).toEqual({ state: 'unknown' });
    const inputImage = await provider.uploadInput(new Uint8Array([1]), 'in.png');
    await provider.submit({ spec: video, externalId, filenamePrefix: 'y/job-1', inputImage });
    expect(await provider.poll(externalId)).toEqual({ state: 'running' });
    const done = await provider.poll(externalId);
    expect(done).toMatchObject({ state: 'succeeded', outputs: [{ filename: 'job-1.mp4' }] });
  });

  it('reports WebSocket progress for its own job only', async () => {
    const seen: number[] = [];
    const stop = provider.watch('job-ws', (percent) => seen.push(percent));
    await new Promise((resolve) => setTimeout(resolve, 100)); // let the socket connect
    const request = { spec: video, filenamePrefix: 'y/p', inputImage: 'in.png' };
    await provider.submit({ ...request, externalId: 'someone-else' });
    await provider.submit({ ...request, externalId: 'job-ws' });
    await expect.poll(() => seen).toEqual([50]);
    stop();
  });

  it('reports node errors as failed', async () => {
    comfy.failNext = true;
    comfy.runningPolls = 0;
    await provider.submit({
      spec: video,
      externalId: 'j',
      filenamePrefix: 'y/j',
      inputImage: 'in.png',
    });
    expect(await provider.poll('j')).toMatchObject({ state: 'failed' });
  });

  it('turns a 400 on submit into a non-retryable rejection', async () => {
    const { server, url } = await (
      await import('../src/testing/server.js')
    ).listen((_, res) => {
      res.writeHead(400).end('{"error":"bad node"}');
      return Promise.resolve();
    });
    const rejecting = new ComfyUIProvider({ baseUrl: url });
    await expect(
      rejecting.submit({ spec: video, externalId: 'j', filenamePrefix: 'p', inputImage: 'i' }),
    ).rejects.toThrow(ProviderRejectedError);
    server.close();
  });
});

describe('RunPodClient', () => {
  it('creates a Community pod without volume or data center, at the Community price', async () => {
    const fake = await new FakeRunPod().start();
    const client = new RunPodClient({
      apiKey: 'k',
      image: 'img',
      cloud: 'COMMUNITY',
      baseUrl: fake.url,
      retryDelayMs: 1,
    });
    expect(await client.hourlyRateUsd('RTX 4090')).toBe(0.34);
    await client.createPod({
      name: 'n',
      gpuType: 'RTX 4090',
      stopAt: new Date('2026-12-14T10:00:00Z'),
      idempotencyKey: 'key-2',
      env: {},
    });
    const body = fake.creates[0]?.body ?? {};
    expect(body).toMatchObject({ cloud: 'COMMUNITY', disk: 60 });
    expect(body).not.toHaveProperty('mounts');
    expect(body).not.toHaveProperty('dataCenterIds');
    await fake.stop();
  });

  it('refuses Secure Cloud without a network volume', () => {
    expect(() => new RunPodClient({ apiKey: 'k', image: 'img', cloud: 'SECURE' })).toThrow(
      /network volume/,
    );
  });

  it('creates a Secure Cloud pod with a deadline and idempotency key', async () => {
    const fake = await new FakeRunPod().start();
    const client = new RunPodClient({
      apiKey: 'k',
      image: 'img',
      networkVolumeId: 'vol',
      dataCenterId: 'DC',
      baseUrl: fake.url,
      retryDelayMs: 1,
    });
    expect(await client.hourlyRateUsd('RTX 4090')).toBe(0.89);
    const stopAt = new Date('2026-12-14T10:00:00Z');
    const pod = await client.createPod({
      name: 'n',
      gpuType: 'RTX 4090',
      stopAt,
      idempotencyKey: 'key-1',
      env: {},
    });
    expect(fake.creates[0]).toMatchObject({
      idempotencyKey: 'key-1',
      body: { cloud: 'SECURE', stopAt: stopAt.toISOString(), gpu: { id: 'RTX 4090', count: 1 } },
    });
    await client.terminatePod(pod.id);
    await client.terminatePod(pod.id); // already gone
    expect(await client.listPods()).toEqual([]);
    await fake.stop();
  });
});

describe('LocalStorage', () => {
  it('stores bytes and refuses keys outside its root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'yelio-'));
    const storage = new LocalStorage(root);
    await storage.put('takes/a/b.bin', new Uint8Array([1, 2]));
    expect([...(await storage.get('takes/a/b.bin'))]).toEqual([1, 2]);
    await expect(storage.put('../escape', new Uint8Array())).rejects.toThrow(/Unsafe/);
    await rm(root, { recursive: true });
  });
});
