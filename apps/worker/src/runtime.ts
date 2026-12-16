import { createHmac } from 'node:crypto';
import { BudgetLedger, usdToMicros } from '@yelio/budget';
import { loadConfig, type Config } from '@yelio/config';
import { createDb } from '@yelio/db';
import { ComfyUIProvider, LocalStorage, R2Storage, RunPodClient } from '@yelio/providers';
import { createLogger, initTelemetry } from '@yelio/telemetry';
import { ConceptAgents } from './agents.js';
import { JobRunner } from './jobs.js';
import { ClaudeCodeLlm, ClaudeLlm, fakeLlm } from './llm.js';
import { Renderer } from './render.js';
import { SessionManager } from './sessions.js';
import type { Deps } from './settings.js';

function need(value: string | undefined): string {
  // loadConfig has already validated presence; this narrows the type.
  if (value === undefined) throw new Error('missing configuration');
  return value;
}

async function cloudFor(config: Config) {
  if (config.GPU_BACKEND === 'runpod') {
    const client = new RunPodClient({
      apiKey: need(config.RUNPOD_API_KEY),
      image: need(config.RUNPOD_POD_IMAGE),
      cloud: config.RUNPOD_CLOUD,
      ...(config.RUNPOD_NETWORK_VOLUME_ID
        ? { networkVolumeId: config.RUNPOD_NETWORK_VOLUME_ID }
        : {}),
      ...(config.RUNPOD_DATA_CENTER ? { dataCenterId: config.RUNPOD_DATA_CENTER } : {}),
    });
    return { client, gpuType: need(config.RUNPOD_GPU_TYPE), stop: () => Promise.resolve() };
  }
  const { FakeComfy, FakeRunPod } = await import('@yelio/providers/testing');
  const comfy = await new FakeComfy().start();
  const runpod = await new FakeRunPod().start();
  const client = new RunPodClient({
    apiKey: 'fake',
    image: 'fake',
    networkVolumeId: 'fake',
    dataCenterId: 'fake',
    baseUrl: runpod.url,
    podUrl: () => comfy.url,
  });
  const stop = async () => {
    await comfy.stop();
    await runpod.stop();
  };
  return { client, gpuType: 'RTX 4090', stop };
}

function textModel(config: Config) {
  if (config.LLM_BACKEND === 'fake') return fakeLlm;
  if (config.LLM_BACKEND === 'claude-code') {
    const token = config.CLAUDE_CODE_OAUTH_TOKEN;
    return token ? new ClaudeCodeLlm(token, config.LLM_MODEL) : undefined;
  }
  const key = config.ANTHROPIC_API_KEY;
  return key ? new ClaudeLlm(key, config.LLM_MODEL) : undefined;
}

export async function createRuntime() {
  const config = loadConfig();
  const log = createLogger('worker', config.LOG_LEVEL);
  const stopTelemetry = initTelemetry('yelio-worker', config.OTEL_EXPORTER_OTLP_ENDPOINT);
  const db = createDb(config.DATABASE_URL);
  const cloud = await cloudFor(config);
  const fake = config.GPU_BACKEND === 'fake';
  const tokenSecret = config.POD_TOKEN_SECRET ?? 'fake-backend-only';

  const deps: Deps = {
    db,
    log,
    cloud: cloud.client,
    ledger: new BudgetLedger(db, (alert) =>
      log.warn(
        { ...alert, committedMicros: String(alert.committedMicros), limitMicros: undefined },
        'ALERT: budget threshold reached',
      ),
    ),
    providerFor: (baseUrl, token) => new ComfyUIProvider({ baseUrl, token }),
    now: () => new Date(),
    settings: {
      gpuType: cloud.gpuType,
      podNamespace: config.POD_NAMESPACE,
      monthlyLimitMicros: usdToMicros(config.GPU_BUDGET_LIMIT_USD),
      sessionMaxMicros: usdToMicros(config.GPU_SESSION_MAX_USD),
      idleMs: config.GPU_IDLE_SECONDS * 1000,
      bootTimeoutMs: config.GPU_BOOT_TIMEOUT_SECONDS * 1000,
      pollMs: fake ? 50 : 3000,
      safetyFactor: 1.5,
      ledgerPrefix: fake ? 'fake:' : '',
      podToken: (sessionId) => createHmac('sha256', tokenSecret).update(sessionId).digest('hex'),
    },
  };

  const storage =
    config.STORAGE_DRIVER === 'r2'
      ? new R2Storage({
          accountId: need(config.R2_ACCOUNT_ID),
          bucket: need(config.R2_BUCKET),
          accessKeyId: need(config.R2_ACCESS_KEY_ID),
          secretAccessKey: need(config.R2_SECRET_ACCESS_KEY),
        })
      : new LocalStorage(config.STORAGE_LOCAL_DIR);

  const sessions = new SessionManager(deps);
  const fakeText = config.LLM_BACKEND === 'fake';
  const agents = new ConceptAgents({
    db,
    log,
    ledger: deps.ledger,
    llm: textModel(config),
    now: deps.now,
    monthlyLimitMicros: usdToMicros(config.LLM_BUDGET_LIMIT_USD),
    ledgerPrefix: fakeText ? 'fake:' : '',
  });
  return {
    config,
    deps,
    storage,
    sessions,
    agents,
    jobs: new JobRunner(deps, sessions, storage),
    renderer: new Renderer(deps, storage),
    async close() {
      await cloud.stop();
      await db.$disconnect();
      await stopTelemetry();
    },
  };
}
