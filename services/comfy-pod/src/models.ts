import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export interface ManifestModel {
  name: string;
  dir: string;
  url: string;
  sha256: string;
  sizeBytes: number;
}

export interface Manifest {
  version: 1;
  models: ManifestModel[];
}

const SHA256 = /^[0-9a-f]{64}$/;
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Hand-validated so the pod image needs no npm dependencies. */
export function parseManifest(raw: unknown): Manifest {
  const fail = (message: string): never => {
    throw new Error(`Invalid model manifest: ${message}`);
  };
  if (typeof raw !== 'object' || raw === null) return fail('not an object');
  const body = raw as { version?: unknown; models?: unknown };
  if (body.version !== 1) fail('unsupported version');
  if (!Array.isArray(body.models) || body.models.length === 0) fail('no models');
  const models = (body.models as unknown[]).map((entry, index): ManifestModel => {
    const model = entry as Partial<Record<keyof ManifestModel, unknown>>;
    const where = `models[${index}]`;
    if (typeof model.name !== 'string' || !SAFE_SEGMENT.test(model.name)) fail(`${where}.name`);
    if (typeof model.dir !== 'string' || !SAFE_SEGMENT.test(model.dir)) fail(`${where}.dir`);
    if (typeof model.url !== 'string' || !model.url.startsWith('https://')) fail(`${where}.url`);
    if (typeof model.sha256 !== 'string' || !SHA256.test(model.sha256)) fail(`${where}.sha256`);
    if (!Number.isSafeInteger(model.sizeBytes) || (model.sizeBytes as number) <= 0) {
      fail(`${where}.sizeBytes`);
    }
    return model as unknown as ManifestModel;
  });
  return { version: 1, models };
}

export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

export type ModelOutcome = 'present' | 'downloaded';

export interface EnsureOptions {
  modelsRoot: string;
  log?: (message: string, fields?: Record<string, unknown>) => void;
  fetchImpl?: typeof fetch;
}

/**
 * Makes sure one model file exists with the pinned checksum.
 *
 * Hashing a 10 GB file on every boot costs paid GPU minutes, so a verified
 * file leaves a `<file>.verified` marker holding the expected checksum and
 * size. The marker is trusted only while both still match. A file without a
 * valid marker is hashed once and is deleted if it does not match.
 */
export async function ensureModel(
  model: ManifestModel,
  options: EnsureOptions,
): Promise<ModelOutcome> {
  const log = options.log ?? (() => undefined);
  const fetchImpl = options.fetchImpl ?? fetch;
  const dir = path.join(options.modelsRoot, model.dir);
  const target = path.join(dir, model.name);
  const marker = `${target}.verified`;
  const expectedMarker = `${model.sha256} ${model.sizeBytes}`;
  await mkdir(dir, { recursive: true });

  const existing = await stat(target).catch(() => null);
  if (existing?.size === model.sizeBytes) {
    const trusted = (await readFile(marker, 'utf8').catch(() => '')).trim() === expectedMarker;
    if (trusted) return 'present';
    if ((await sha256File(target)) === model.sha256) {
      await writeFile(marker, expectedMarker);
      return 'present';
    }
    log('existing file failed its checksum and will be replaced', { name: model.name });
  }
  await rm(target, { force: true });
  await rm(marker, { force: true });

  const partial = `${target}.part`;
  await rm(partial, { force: true });
  log('downloading model', { name: model.name, sizeBytes: model.sizeBytes });
  const response = await fetchImpl(model.url, { redirect: 'follow' });
  if (!response.ok || response.body === null) {
    throw new Error(`Download of ${model.name} failed with HTTP ${response.status}`);
  }
  const hash = createHash('sha256');
  let size = 0;
  const source = Readable.fromWeb(response.body);
  source.on('data', (chunk: Buffer) => {
    hash.update(chunk);
    size += chunk.length;
  });
  await pipeline(source, createWriteStream(partial));

  const actual = hash.digest('hex');
  if (size !== model.sizeBytes || actual !== model.sha256) {
    await rm(partial, { force: true });
    throw new Error(
      `Downloaded ${model.name} does not match the manifest (size ${size}, sha256 ${actual})`,
    );
  }
  await rename(partial, target);
  await writeFile(marker, expectedMarker);
  return 'downloaded';
}

/** Downloads run together: boot time is billed. */
export async function ensureModels(
  manifest: Manifest,
  options: EnsureOptions,
): Promise<Record<string, ModelOutcome>> {
  const results = await Promise.all(
    manifest.models.map(async (model) => [model.name, await ensureModel(model, options)] as const),
  );
  return Object.fromEntries(results);
}
