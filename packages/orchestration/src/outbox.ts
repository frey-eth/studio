import type { Db, Prisma } from '@yelio/db';
import type { Queue } from 'bullmq';
import { queueJobId, type QueueName } from './queues.js';

type Tx = Prisma.TransactionClient | Db;

export interface OutboxMessage {
  queue: QueueName;
  jobName: string;
  payload: Prisma.InputJsonObject;
  /** Same key, same message: a second insert is ignored. */
  dedupeKey: string;
}

/**
 * Write inside the same transaction as the state change. If the transaction rolls
 * back, nothing is queued; if it commits, the publisher will queue it.
 */
export async function addOutbox(tx: Tx, message: OutboxMessage): Promise<void> {
  await tx.outboxEvent.upsert({
    where: { dedupeKey: message.dedupeKey },
    update: {},
    create: message,
  });
}

export interface PublisherOptions {
  db: Db;
  queues: Record<QueueName, Queue>;
  intervalMs?: number;
  batchSize?: number;
  onError?: (error: unknown) => void;
}

/**
 * Moves outbox rows into BullMQ. Delivery is at-least-once: the BullMQ job id is the
 * dedupe key, so a crash between `add` and marking the row published only re-adds a
 * job that BullMQ already holds. Handlers are idempotent anyway.
 */
export class OutboxPublisher {
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(private readonly options: PublisherOptions) {}

  async publishOnce(): Promise<number> {
    const { db, queues } = this.options;
    const rows = await db.outboxEvent.findMany({
      where: { publishedAt: null },
      orderBy: { createdAt: 'asc' },
      take: this.options.batchSize ?? 100,
    });
    for (const row of rows) {
      const queue = queues[row.queue as QueueName] as Queue | undefined;
      if (!queue) throw new Error(`Outbox row ${row.id} names unknown queue "${row.queue}"`);
      await queue.add(row.jobName, row.payload, { jobId: queueJobId(row.dedupeKey) });
      await db.outboxEvent.update({ where: { id: row.id }, data: { publishedAt: new Date() } });
    }
    return rows.length;
  }

  start(): void {
    if (this.timer) return;
    const tick = async (): Promise<void> => {
      if (this.running) return;
      this.running = true;
      try {
        while ((await this.publishOnce()) >= (this.options.batchSize ?? 100)) {
          // keep draining a backlog
        }
      } catch (error) {
        this.options.onError?.(error);
      } finally {
        this.running = false;
      }
    };
    this.timer = setInterval(() => void tick(), this.options.intervalMs ?? 500);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
