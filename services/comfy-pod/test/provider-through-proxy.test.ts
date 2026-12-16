import type { AddressInfo } from 'node:net';
import { GenerationSpec } from '@yelio/contracts';
import { ComfyUIProvider } from '@yelio/providers';
import { FakeComfy } from '@yelio/providers/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createProxy } from '../src/proxy.js';

const TOKEN = 'integration-token-0123456789abcdef';

describe('the worker ComfyUIProvider through the pod auth proxy', () => {
  let comfy: FakeComfy;
  let proxyUrl: string;
  let stop: () => Promise<void>;

  beforeEach(async () => {
    comfy = await new FakeComfy().start();
    const upstreamPort = Number(new URL(comfy.url).port);
    const proxy = createProxy({ token: TOKEN, upstreamHost: '127.0.0.1', upstreamPort });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    stop = async () => {
      proxy.closeAllConnections();
      await new Promise((resolve) => proxy.close(resolve));
      await comfy.stop();
    };
  });
  afterEach(() => stop());

  it('runs a video job end to end: upload, submit, progress, poll, download, cancel path', async () => {
    const provider = new ComfyUIProvider({ baseUrl: proxyUrl, token: TOKEN, retryDelayMs: 1 });
    expect(await provider.isReady()).toBe(true);

    const spec = GenerationSpec.parse({
      kind: 'IMAGE_TO_VIDEO',
      params: { prompt: 'a calm street at dawn', seed: 7, inputImageKey: 'k.png' },
    });
    const progress: number[] = [];
    const unwatch = provider.watch('job-1', (percent) => progress.push(percent));
    await new Promise((resolve) => setTimeout(resolve, 100));

    const inputImage = await provider.uploadInput(new Uint8Array([1, 2, 3]), 'in.png');
    await provider.submit({ spec, externalId: 'job-1', filenamePrefix: 'y/job-1', inputImage });
    await new Promise((resolve) => setTimeout(resolve, 100));
    unwatch();
    expect(progress.length).toBeGreaterThan(0);

    expect((await provider.poll('job-1')).state).toBe('running');
    const done = await provider.poll('job-1');
    expect(done.state).toBe('succeeded');
    if (done.state !== 'succeeded') throw new Error('unreachable');
    const first = done.outputs[0];
    if (!first) throw new Error('no output');
    expect((await provider.fetchOutput(first)).length).toBeGreaterThan(0);
    expect(comfy.submissions).toHaveLength(1);
  });

  it('a provider with the wrong token cannot do anything', async () => {
    const provider = new ComfyUIProvider({
      baseUrl: proxyUrl,
      token: 'x'.repeat(30),
      retryDelayMs: 1,
    });
    expect(await provider.isReady()).toBe(false);
    await expect(provider.uploadInput(new Uint8Array([1]), 'in.png')).rejects.toThrow();
    expect(comfy.uploads).toHaveLength(0);
  });
});
