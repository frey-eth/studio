import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BudgetLedger, usdToMicros } from '@yelio/budget';
import type { GenerationSpecInput } from '@yelio/contracts';
import { createTestDb, migrateTestDatabase, resetDatabase } from '@yelio/db/testing';
import { ComfyUIProvider, LocalStorage, RunPodClient } from '@yelio/providers';
import { FakeComfy, FakeRunPod } from '@yelio/providers/testing';
import { createLogger } from '@yelio/telemetry';
import { JobRunner } from '../src/jobs.js';
import { SessionManager } from '../src/sessions.js';
import type { Deps, GpuSettings } from '../src/settings.js';

export const db = createTestDb(migrateTestDatabase('yelio_test_worker'));

export const imageInput: GenerationSpecInput = {
  kind: 'TEXT_TO_IMAGE',
  params: { prompt: 'a calm street at dawn', seed: 1, checkpoint: 'x.safetensors' },
};

export interface Clock {
  now: Date;
  advance(ms: number): void;
}

export async function createHarness(overrides: Partial<GpuSettings> = {}) {
  await resetDatabase(db);
  const comfy = await new FakeComfy().start();
  const runpod = await new FakeRunPod().start();
  const root = await mkdtemp(join(tmpdir(), 'yelio-'));
  const clock: Clock = {
    now: new Date('2026-12-14T12:00:00Z'),
    advance(ms) {
      this.now = new Date(this.now.getTime() + ms);
    },
  };
  const ledger = new BudgetLedger(db);
  const deps: Deps = {
    db,
    ledger,
    cloud: new RunPodClient({
      apiKey: 'k',
      image: 'i',
      networkVolumeId: 'v',
      dataCenterId: 'd',
      baseUrl: runpod.url,
      podUrl: () => comfy.url,
      retryDelayMs: 1,
    }),
    providerFor: (baseUrl, token) => new ComfyUIProvider({ baseUrl, token, retryDelayMs: 1 }),
    log: createLogger('test', 'silent'),
    now: () => clock.now,
    settings: {
      gpuType: 'RTX 4090',
      podNamespace: 'yelio-test',
      monthlyLimitMicros: usdToMicros(47),
      sessionMaxMicros: usdToMicros(2),
      idleMs: 300_000,
      bootTimeoutMs: 600_000,
      pollMs: 2,
      safetyFactor: 1.5,
      ledgerPrefix: '',
      podToken: (id) => `token-${id}`,
      ...overrides,
    },
  };
  const storage = new LocalStorage(root);
  const sessions = new SessionManager(deps);
  return {
    comfy,
    runpod,
    clock,
    deps,
    ledger,
    storage,
    sessions,
    jobs: new JobRunner(deps, sessions, storage),
    async dispose() {
      await comfy.stop();
      await runpod.stop();
      await rm(root, { recursive: true, force: true });
    },
  };
}

export type Harness = Awaited<ReturnType<typeof createHarness>>;
