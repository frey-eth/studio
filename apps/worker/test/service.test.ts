import { createRedis, createQueue, QUEUES, submitGeneration } from '@yelio/orchestration';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { Orchestrator, startService } from '../src/service.js';
import { createHarness, db, imageInput, type Harness } from './harness.js';

const redis = createRedis(process.env.TEST_REDIS_URL ?? 'redis://localhost:56379/10');
let h: Harness;
afterEach(() => h.dispose());
afterAll(async () => {
  redis.disconnect();
  await db.$disconnect();
});

const job = (id: string) => db.generationJob.findUniqueOrThrow({ where: { id } });
async function until(check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('condition not reached');
}

describe('worker service', () => {
  it('takes a job from the outbox through the queue to a finished result', async () => {
    h = await createHarness();
    for (const name of Object.values(QUEUES)) {
      const queue = createQueue(name, redis);
      await queue.obliterate({ force: true });
      await queue.close();
    }
    const created = await submitGeneration(db, imageInput);
    const service = await startService(h, redis);
    try {
      await until(async () => (await job(created.id)).status === 'SUCCEEDED');
    } finally {
      await service.stop();
    }
    expect(h.comfy.submissions).toHaveLength(1);
  });

  it('kill switch cancels unfinished jobs and terminates the pod', async () => {
    h = await createHarness();
    const session = await h.sessions.ensure(60_000);
    const queued = await h.jobs.create(imageInput);
    await new Orchestrator(h).stopSession(session.id);
    expect((await job(queued.id)).status).toBe('CANCELLED');
    expect(h.runpod.pods.size).toBe(0);
  });

  it('stops renting after pods repeatedly fail to start', async () => {
    h = await createHarness({ bootTimeoutMs: 1 });
    h.comfy.ready = false;
    const created = await h.jobs.create(imageInput);
    const orchestrator = new Orchestrator(h);
    const realNow = h.deps.now;
    let tick = 0;
    h.deps.now = () => new Date(realNow().getTime() + (tick += 10));
    await expect(orchestrator.generate(created.id)).rejects.toThrow();
    await orchestrator.generate(created.id);
    expect(await job(created.id)).toMatchObject({
      status: 'FAILED',
      errorCode: 'GPU_START_FAILED',
    });
    expect(h.runpod.creates).toHaveLength(2);
    expect(h.runpod.pods.size).toBe(0);
  });
});
