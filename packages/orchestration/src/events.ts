import type { Db, Prisma } from '@yelio/db';

export type DomainEventType = 'job.updated' | 'gpu.session' | 'budget.alert' | 'campaign.updated';

type Tx = Prisma.TransactionClient | Db;

export async function emitEvent(
  tx: Tx,
  type: DomainEventType,
  payload: Prisma.InputJsonObject,
): Promise<void> {
  await tx.eventLog.create({ data: { type, payload } });
}

export interface StoredEvent {
  id: string;
  type: string;
  payload: unknown;
  createdAt: Date;
}

/** Events after `afterId` (exclusive), oldest first. `id` is a string: it is a bigint. */
export async function readEvents(db: Db, afterId: bigint, limit = 200): Promise<StoredEvent[]> {
  const rows = await db.eventLog.findMany({
    where: { id: { gt: afterId } },
    orderBy: { id: 'asc' },
    take: limit,
  });
  return rows.map((r) => ({
    id: r.id.toString(),
    type: r.type,
    payload: r.payload,
    createdAt: r.createdAt,
  }));
}

export async function latestEventId(db: Db): Promise<bigint> {
  const last = await db.eventLog.findFirst({ orderBy: { id: 'desc' }, select: { id: true } });
  return last?.id ?? 0n;
}

export function pruneEvents(db: Db, olderThan: Date): Promise<Prisma.BatchPayload> {
  return db.eventLog.deleteMany({ where: { createdAt: { lt: olderThan } } });
}
