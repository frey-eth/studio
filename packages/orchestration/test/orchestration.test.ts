import { randomUUID } from 'node:crypto';
import { createTestDb, migrateTestDatabase, resetDatabase } from '@yelio/db/testing';
import type { Queue } from 'bullmq';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  addOutbox,
  cancelGeneration,
  createQueue,
  createRedis,
  emitEvent,
  latestEventId,
  OutboxPublisher,
  QUEUES,
  readEvents,
  retryGeneration,
  submitGeneration,
} from '../src/index.js';

const db = createTestDb(migrateTestDatabase('yelio_test_orchestration'));
// Dedicated Redis database number so tests never touch dev data.
const redis = createRedis(process.env.TEST_REDIS_URL ?? 'redis://localhost:56379/9');
const queues = {
  gpu: createQueue(QUEUES.gpu, redis),
  maintenance: createQueue(QUEUES.maintenance, redis),
  llm: createQueue(QUEUES.llm, redis),
};
const image = {
  kind: 'TEXT_TO_IMAGE',
  params: { prompt: 'a cafe table', seed: 1, checkpoint: 'x' },
} as const;

beforeAll(() => db.$connect());
afterAll(async () => {
  await Promise.all(Object.values(queues).map((q: Queue) => q.close()));
  redis.disconnect();
  await db.$disconnect();
});
beforeEach(async () => {
  await resetDatabase(db);
  await Promise.all(Object.values(queues).map((q: Queue) => q.obliterate({ force: true })));
});
afterEach(() => undefined);

describe('outbox', () => {
  it('publishes each row once, keeps it unpublished until then, and ignores duplicates', async () => {
    await addOutbox(db, {
      queue: 'gpu',
      jobName: 'generate',
      payload: { jobId: 'a' },
      dedupeKey: 'k-1',
    });
    await addOutbox(db, {
      queue: 'gpu',
      jobName: 'generate',
      payload: { jobId: 'a' },
      dedupeKey: 'k-1',
    });
    expect(await db.outboxEvent.count({ where: { publishedAt: null } })).toBe(1);

    const publisher = new OutboxPublisher({ db, queues });
    expect(await publisher.publishOnce()).toBe(1);
    expect(await publisher.publishOnce()).toBe(0);
    expect(await queues.gpu.getJobCounts('waiting')).toMatchObject({ waiting: 1 });
  });

  it('after a crash between add and marking, re-publishing does not queue a second job', async () => {
    await addOutbox(db, {
      queue: 'gpu',
      jobName: 'generate',
      payload: { jobId: 'a' },
      dedupeKey: 'k:2',
    });
    const publisher = new OutboxPublisher({ db, queues });
    await publisher.publishOnce();
    await db.outboxEvent.updateMany({ data: { publishedAt: null } }); // simulate the lost update
    await publisher.publishOnce();
    expect(await queues.gpu.getJobCounts('waiting')).toMatchObject({ waiting: 1 });
  });

  it('rolls back with the transaction: nothing is queued if the state change fails', async () => {
    await expect(
      db.$transaction(async (tx) => {
        await addOutbox(tx, { queue: 'gpu', jobName: 'generate', payload: {}, dedupeKey: 'k-3' });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await db.outboxEvent.count()).toBe(0);
  });

  it('survives a Redis outage: rows stay unpublished and go out later', async () => {
    await addOutbox(db, { queue: 'gpu', jobName: 'generate', payload: {}, dedupeKey: 'k-4' });
    const broken = {
      gpu: { add: () => Promise.reject(new Error('redis down')) },
      maintenance: queues.maintenance,
      llm: queues.llm,
    };
    const failing = new OutboxPublisher({ db, queues: broken as never });
    await expect(failing.publishOnce()).rejects.toThrow('redis down');
    expect(await db.outboxEvent.count({ where: { publishedAt: null } })).toBe(1);
    expect(await new OutboxPublisher({ db, queues }).publishOnce()).toBe(1);
  });
});

describe('generation jobs', () => {
  it('creating the same job twice gives one job and one queue message', async () => {
    const a = await submitGeneration(db, image);
    const b = await submitGeneration(db, image);
    expect(b.id).toBe(a.id);
    expect(await db.outboxEvent.count()).toBe(1);
  });

  it('cancels a queued job at once', async () => {
    const job = await submitGeneration(db, image);
    const cancelled = await cancelGeneration(db, job.id);
    expect(cancelled?.status).toBe('CANCELLED');
  });

  it('only flags a job that is already on the pod; the worker ends it', async () => {
    const job = await submitGeneration(db, image);
    await db.generationJob.update({ where: { id: job.id }, data: { status: 'RUNNING' } });
    const flagged = await cancelGeneration(db, job.id);
    expect(flagged?.status).toBe('RUNNING');
    expect(flagged?.cancelRequestedAt).not.toBeNull();
  });

  it('refuses to cancel or retry jobs in the wrong state', async () => {
    const job = await submitGeneration(db, image);
    await db.generationJob.update({ where: { id: job.id }, data: { status: 'SUCCEEDED' } });
    expect(await cancelGeneration(db, job.id)).toBeNull();
    expect(await retryGeneration(db, job.id)).toBeNull();
    expect(await retryGeneration(db, randomUUID())).toBeNull();
  });

  it('retry resets a failed job and queues it under a new message', async () => {
    const job = await submitGeneration(db, image);
    await db.generationJob.update({
      where: { id: job.id },
      data: { status: 'FAILED', errorCode: 'X', externalId: job.id },
    });
    const again = await retryGeneration(db, job.id);
    expect(again).toMatchObject({ status: 'QUEUED', externalId: null, errorCode: null });
    expect(await db.outboxEvent.count()).toBe(2);
  });
});

describe('event feed', () => {
  it('returns events after an id in order, as strings, and reports the newest id', async () => {
    expect(await latestEventId(db)).toBe(0n);
    await emitEvent(db, 'job.updated', { jobId: 'a', status: 'RUNNING' });
    await emitEvent(db, 'gpu.session', { sessionId: 's', status: 'CLOSED' });
    const all = await readEvents(db, 0n);
    expect(all.map((e) => e.type)).toEqual(['job.updated', 'gpu.session']);
    const firstId = all[0]?.id ?? '';
    expect(typeof firstId).toBe('string');
    expect((await readEvents(db, BigInt(firstId))).map((e) => e.type)).toEqual(['gpu.session']);
    expect(await latestEventId(db)).toBe(BigInt(all[1]?.id ?? '0'));
  });
});
