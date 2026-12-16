import { Queue } from 'bullmq';
import { Redis } from 'ioredis';

/** Queue names. `gpu` is processed with concurrency 1: the pod runs one job at a time. */
export const QUEUES = {
  gpu: 'gpu',
  maintenance: 'maintenance',
  llm: 'llm',
} as const;
export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

export const JOB_NAMES = {
  generate: 'generate',
  concepts: 'concepts',
  stopSession: 'stop-session',
  render: 'render',
  watchdog: 'watchdog',
  pruneEvents: 'prune-events',
} as const;

/** BullMQ requires `maxRetriesPerRequest: null` on connections used by workers. */
export function createRedis(url: string): Redis {
  return new Redis(url, { maxRetriesPerRequest: null });
}

export function createQueue(name: QueueName, connection: Redis): Queue {
  return new Queue(name, {
    connection,
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: 'exponential', delay: 5_000 },
      // Kept for a while so a re-published outbox row with the same id is ignored.
      removeOnComplete: { age: 7 * 86_400 },
      removeOnFail: { age: 30 * 86_400 },
    },
  });
}

/** BullMQ custom ids must not contain ":". */
export function queueJobId(dedupeKey: string): string {
  return dedupeKey.replaceAll(':', '_');
}
