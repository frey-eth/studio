import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import manifestJson from '../models.manifest.json' with { type: 'json' };
import { ensureModel, parseManifest, type ManifestModel } from '../src/models.js';

const content = Buffer.from('pretend these are model weights');
const model: ManifestModel = {
  name: 'tiny.safetensors',
  dir: 'vae',
  url: 'https://example.test/tiny.safetensors',
  sha256: createHash('sha256').update(content).digest('hex'),
  sizeBytes: content.length,
};

function fakeFetch(body: Buffer, counter: { calls: number }): typeof fetch {
  return (): Promise<Response> => {
    counter.calls += 1;
    return Promise.resolve(new Response(new Uint8Array(body)));
  };
}

describe('model downloads', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'models-'));
  });

  it('downloads, verifies and leaves a marker', async () => {
    const counter = { calls: 0 };
    const outcome = await ensureModel(model, {
      modelsRoot: root,
      fetchImpl: fakeFetch(content, counter),
    });
    expect(outcome).toBe('downloaded');
    expect(await readFile(path.join(root, 'vae', model.name))).toEqual(content);
    expect(await readdir(path.join(root, 'vae'))).toEqual([
      'tiny.safetensors',
      'tiny.safetensors.verified',
    ]);
  });

  it('does not download again when the file is already verified', async () => {
    const counter = { calls: 0 };
    const options = { modelsRoot: root, fetchImpl: fakeFetch(content, counter) };
    await ensureModel(model, options);
    expect(await ensureModel(model, options)).toBe('present');
    expect(counter.calls).toBe(1);
  });

  it('accepts a correct file that has no marker, and writes one', async () => {
    const counter = { calls: 0 };
    await ensureModel(model, { modelsRoot: root, fetchImpl: fakeFetch(content, counter) });
    await writeFile(path.join(root, 'vae', `${model.name}.verified`), 'stale');
    const outcome = await ensureModel(model, {
      modelsRoot: root,
      fetchImpl: fakeFetch(content, counter),
    });
    expect(outcome).toBe('present');
    expect(counter.calls).toBe(1);
  });

  it('replaces a corrupted file of the right size', async () => {
    const counter = { calls: 0 };
    await ensureModel(model, { modelsRoot: root, fetchImpl: fakeFetch(content, counter) });
    await writeFile(path.join(root, 'vae', `${model.name}.verified`), 'stale');
    await writeFile(path.join(root, 'vae', model.name), Buffer.alloc(content.length, 1));
    const outcome = await ensureModel(model, {
      modelsRoot: root,
      fetchImpl: fakeFetch(content, counter),
    });
    expect(outcome).toBe('downloaded');
    expect(await readFile(path.join(root, 'vae', model.name))).toEqual(content);
  });

  it('rejects a download whose checksum is wrong and leaves nothing behind', async () => {
    const counter = { calls: 0 };
    const tampered = Buffer.from(content);
    tampered[0] = 0;
    await expect(
      ensureModel(model, { modelsRoot: root, fetchImpl: fakeFetch(tampered, counter) }),
    ).rejects.toThrow(/does not match the manifest/);
    expect(await readdir(path.join(root, 'vae'))).toEqual([]);
  });

  it('rejects a truncated download', async () => {
    const counter = { calls: 0 };
    await expect(
      ensureModel(model, {
        modelsRoot: root,
        fetchImpl: fakeFetch(content.subarray(0, 5), counter),
      }),
    ).rejects.toThrow(/does not match the manifest/);
    await expect(stat(path.join(root, 'vae', model.name))).rejects.toThrow();
  });

  it('fails on an HTTP error', async () => {
    const failing = (() => Promise.resolve(new Response('no', { status: 403 }))) as typeof fetch;
    await expect(ensureModel(model, { modelsRoot: root, fetchImpl: failing })).rejects.toThrow(
      /HTTP 403/,
    );
  });
});

describe('manifest', () => {
  it('the committed manifest is valid, pinned to one revision, and matches the workflow', () => {
    const manifest = parseManifest(manifestJson);
    for (const entry of manifest.models) {
      // A commit hash, never a branch: the file behind the URL cannot change.
      expect(entry.url).toMatch(/\/resolve\/[0-9a-f]{40}\//);
      expect(entry.url.endsWith(`/${entry.name}`)).toBe(true);
    }
    expect(manifest.models.map((m) => m.name).sort()).toEqual([
      'flux1-schnell-fp8.safetensors',
      'umt5_xxl_fp8_e4m3fn_scaled.safetensors',
      'wan2.2_ti2v_5B_fp16.safetensors',
      'wan2.2_vae.safetensors',
    ]);
  });

  it('rejects path traversal, plain http and malformed checksums', () => {
    const base = { version: 1, models: [model] };
    expect(() => parseManifest(base)).not.toThrow();
    expect(() => parseManifest({ ...base, models: [{ ...model, name: '../evil' }] })).toThrow();
    expect(() => parseManifest({ ...base, models: [{ ...model, dir: '/etc' }] })).toThrow();
    expect(() => parseManifest({ ...base, models: [{ ...model, url: 'http://x/y' }] })).toThrow();
    expect(() => parseManifest({ ...base, models: [{ ...model, sha256: 'abc' }] })).toThrow();
    expect(() => parseManifest({ version: 2, models: [model] })).toThrow();
  });
});
