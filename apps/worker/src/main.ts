import { createRedis } from '@yelio/orchestration';
import { createRuntime } from './runtime.js';
import { startService } from './service.js';

const runtime = await createRuntime();
const redis = createRedis(runtime.config.REDIS_URL);
const service = await startService(
  {
    deps: runtime.deps,
    sessions: runtime.sessions,
    jobs: runtime.jobs,
    agents: runtime.agents,
    renderer: runtime.renderer,
  },
  redis,
);
runtime.deps.log.info({ backend: runtime.config.GPU_BACKEND }, 'worker service started');

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  // A running job is resumed on restart; the pod keeps its own deadline meanwhile.
  const force = setTimeout(() => process.exit(0), 20_000);
  await service.stop();
  redis.disconnect();
  await runtime.close();
  clearTimeout(force);
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
