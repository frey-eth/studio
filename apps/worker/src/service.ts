import {
  addOutbox,
  createQueue,
  JOB_NAMES,
  OutboxPublisher,
  pruneEvents,
  QUEUES,
  emitEvent,
} from '@yelio/orchestration';
import { Worker } from 'bullmq';
import type { ConceptAgents } from './agents.js';
import type { Redis } from 'ioredis';
import type { JobRunner } from './jobs.js';
import type { Renderer } from './render.js';
import type { SessionManager } from './sessions.js';
import type { Deps } from './settings.js';

const REQUEUE_AFTER_MS = 2 * 60_000;
const REQUEUE_BUCKET_MS = 10 * 60_000;
const EVENT_RETENTION_MS = 7 * 86_400_000;
/** This many pods that never became ready within the window stops further attempts. */
const MAX_FAILED_BOOTS = 2;
const FAILED_BOOT_WINDOW_MS = 60 * 60_000;

export interface ServiceParts {
  deps: Deps;
  sessions: SessionManager;
  jobs: JobRunner;
  agents?: ConceptAgents;
  renderer?: Renderer;
}

export class Orchestrator {
  constructor(private readonly parts: ServiceParts) {}

  /** Runs one queued generation job. Throws on infrastructure errors so BullMQ retries. */
  async generate(jobId: string): Promise<void> {
    const { db, log, now } = this.parts.deps;
    if (!(await db.generationJob.findUnique({ where: { id: jobId }, select: { id: true } })))
      return;
    try {
      await this.parts.jobs.run(jobId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await db.generationJob.updateMany({
        where: { id: jobId, status: { in: ['QUEUED', 'SUBMITTED', 'RUNNING'] } },
        data: { errorMessage: message.slice(0, 2000) },
      });
      // A pod that boots and never works is billed every time. Do not keep renting it.
      const failedBoots = await db.gpuSession.count({
        where: {
          podId: { not: null },
          readyAt: null,
          status: 'CLOSED',
          createdAt: { gt: new Date(now().getTime() - FAILED_BOOT_WINDOW_MS) },
        },
      });
      if (failedBoots < MAX_FAILED_BOOTS) throw error;
      log.error({ jobId, failedBoots }, 'ALERT: GPU pods keep failing to start; giving up on job');
      const failed = await db.generationJob.updateMany({
        where: { id: jobId, status: 'QUEUED' },
        data: { status: 'FAILED', errorCode: 'GPU_START_FAILED', finishedAt: now() },
      });
      if (failed.count === 0) throw error;
      await emitEvent(db, 'job.updated', { jobId, status: 'FAILED', progress: 0 });
    }
  }

  /** Kill switch: cancels all unfinished work so nothing starts another pod, then terminates. */
  async stopSession(sessionId: string): Promise<void> {
    const { db, now } = this.parts.deps;
    const open = await db.generationJob.findMany({
      where: { status: { in: ['QUEUED', 'WAITING_BUDGET', 'SUBMITTED', 'RUNNING'] } },
      select: { id: true },
    });
    const ids = open.map((job) => job.id);
    await db.generationJob.updateMany({
      where: { id: { in: ids } },
      data: { status: 'CANCELLED', cancelRequestedAt: now(), finishedAt: now() },
    });
    for (const id of ids) {
      await this.parts.deps.ledger.release(`job:${id}`);
      await emitEvent(db, 'job.updated', { jobId: id, status: 'CANCELLED', progress: 0 });
    }
    await this.parts.sessions.close(sessionId, 'stopped from the dashboard');
  }

  /** Watchdog tick: reap pods, and requeue jobs whose queue message was used up. */
  async maintain(): Promise<void> {
    const { db, now } = this.parts.deps;
    await this.parts.sessions.sweep();
    await this.parts.agents?.reapStale();
    const stalled = await db.generationJob.findMany({
      where: {
        status: { in: ['QUEUED', 'WAITING_BUDGET'] },
        createdAt: { lt: new Date(now().getTime() - REQUEUE_AFTER_MS) },
      },
      select: { id: true },
      take: 50,
    });
    const bucket = Math.floor(now().getTime() / REQUEUE_BUCKET_MS);
    for (const { id } of stalled) {
      await addOutbox(db, {
        queue: QUEUES.gpu,
        jobName: JOB_NAMES.generate,
        payload: { jobId: id },
        dedupeKey: `generate-${id}-sweep-${bucket}`,
      });
    }
    await pruneEvents(db, new Date(now().getTime() - EVENT_RETENTION_MS));
  }
}

export async function startService(parts: ServiceParts, redis: Redis) {
  const { db, log } = parts.deps;
  const orchestrator = new Orchestrator(parts);
  const queues = {
    gpu: createQueue(QUEUES.gpu, redis),
    maintenance: createQueue(QUEUES.maintenance, redis),
    llm: createQueue(QUEUES.llm, redis),
  };
  // One pod, one job at a time, even with several worker processes.
  await queues.gpu.setGlobalConcurrency(1);
  await queues.maintenance.upsertJobScheduler(
    JOB_NAMES.watchdog,
    { every: 60_000 },
    { name: JOB_NAMES.watchdog, data: {} },
  );

  const gpu = new Worker(
    QUEUES.gpu,
    async (job) => orchestrator.generate((job.data as { jobId: string }).jobId),
    { connection: redis, concurrency: 1 },
  );
  const maintenance = new Worker(
    QUEUES.maintenance,
    async (job) => {
      if (job.name === JOB_NAMES.stopSession) {
        await orchestrator.stopSession((job.data as { sessionId: string }).sessionId);
      } else if (job.name === JOB_NAMES.render) {
        await parts.renderer?.run((job.data as { renderId: string }).renderId);
      } else {
        await orchestrator.maintain();
      }
    },
    { connection: redis, concurrency: 2 },
  );
  const llm = new Worker(
    QUEUES.llm,
    async (job) => parts.agents?.run((job.data as { runId: string }).runId),
    { connection: redis, concurrency: 1, lockDuration: 5 * 60_000 },
  );
  for (const worker of [gpu, maintenance, llm]) {
    worker.on('failed', (job, err) => log.warn({ job: job?.name, err }, 'queue job failed'));
    worker.on('error', (err) => log.error({ err }, 'queue worker error'));
  }

  const publisher = new OutboxPublisher({
    db,
    queues,
    onError: (err) => log.error({ err }, 'outbox publish failed'),
  });
  publisher.start();

  return {
    async stop(): Promise<void> {
      publisher.stop();
      await Promise.all([gpu.close(), maintenance.close(), llm.close()]);
      await Promise.all(Object.values(queues).map((q) => q.close()));
    },
  };
}
