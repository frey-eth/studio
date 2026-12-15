import type { CostCategory, Db, Prisma, Reservation } from '@yelio/db';

export class BudgetExceededError extends Error {
  override name = 'BudgetExceededError';
}

export interface BudgetAlert {
  category: CostCategory;
  month: string;
  percent: number;
  committedMicros: bigint;
  limitMicros: bigint;
}

const ALERT_THRESHOLDS = [95, 80, 50];
const TX = { maxWait: 20_000, timeout: 20_000 };

export const usdToMicros = (usd: number): bigint => BigInt(Math.ceil(usd * 1_000_000));
export const microsToUsd = (micros: bigint): number => Number(micros) / 1_000_000;
export const monthOf = (date: Date): string => date.toISOString().slice(0, 7);

/** Cost of `ms` of pod time, rounded up to the next micro-dollar. */
export const timeCostMicros = (hourlyRateMicros: bigint, ms: number): bigint =>
  (hourlyRateMicros * BigInt(Math.max(0, Math.ceil(ms))) + 3_599_999n) / 3_600_000n;

export interface ReserveInput {
  refKey: string;
  category: CostCategory;
  month: string;
  amountMicros: bigint;
  sessionId?: string;
  jobId?: string;
}

export interface SettleSource {
  sourceType: string;
  sourceId: string;
  campaignId?: string;
}

export class BudgetLedger {
  constructor(
    private readonly db: Db,
    private readonly onAlert: (alert: BudgetAlert) => void = () => undefined,
  ) {}

  async ensurePeriod(category: CostCategory, month: string, limitMicros: bigint) {
    return this.db.budgetPeriod.upsert({
      where: { category_month: { category, month } },
      create: { category, month, limitMicros },
      update: { limitMicros },
    });
  }

  async period(category: CostCategory, month: string) {
    return this.db.budgetPeriod.findUnique({
      where: { category_month: { category, month } },
    });
  }

  /**
   * Holds money against a monthly period. The limit check and the increment are one
   * SQL statement, so concurrent callers cannot both take the last of the budget.
   */
  async reserve(input: ReserveInput, tx?: Prisma.TransactionClient): Promise<Reservation> {
    if (input.amountMicros <= 0n) throw new RangeError('reservation must be positive');
    const run = async (client: Prisma.TransactionClient) => {
      const existing = await client.reservation.findUnique({ where: { refKey: input.refKey } });
      if (existing) return existing;

      const updated = await client.$executeRaw`
        UPDATE "BudgetPeriod"
        SET "reservedMicros" = "reservedMicros" + ${input.amountMicros}
        WHERE "category" = ${input.category}::"CostCategory" AND "month" = ${input.month}
          AND "spentMicros" + "reservedMicros" + ${input.amountMicros} <= "limitMicros"`;
      if (updated !== 1) {
        throw new BudgetExceededError(
          `${input.category} budget for ${input.month} cannot cover ${input.amountMicros} micro-USD`,
        );
      }
      const period = await client.budgetPeriod.findUniqueOrThrow({
        where: { category_month: { category: input.category, month: input.month } },
      });
      return client.reservation.create({
        data: {
          refKey: input.refKey,
          periodId: period.id,
          amountMicros: input.amountMicros,
          sessionId: input.sessionId ?? null,
          jobId: input.jobId ?? null,
        },
      });
    };
    if (tx) return run(tx);
    const reservation = await this.db.$transaction(run, TX);
    await this.checkAlerts(reservation.periodId);
    return reservation;
  }

  /**
   * Gives a job part of its GPU session's allowance. The period is not charged again:
   * the session reservation already holds the money.
   */
  async reserveInSession(sessionId: string, jobId: string, amountMicros: bigint): Promise<void> {
    await this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "GpuSession" WHERE "id" = ${sessionId}::uuid FOR UPDATE`;
      const session = await tx.reservation.findUniqueOrThrow({ where: { sessionId } });
      await tx.generationJob.update({ where: { id: jobId }, data: { sessionId } });
      const used = await tx.reservation.aggregate({
        _sum: { amountMicros: true },
        where: {
          drawsOnPeriod: false,
          status: { in: ['HELD', 'SETTLED'] },
          job: { sessionId, id: { not: jobId } },
        },
      });
      if ((used._sum.amountMicros ?? 0n) + amountMicros > session.amountMicros) {
        throw new BudgetExceededError(
          `GPU session ${sessionId} has no allowance left for this job`,
        );
      }
      const data = {
        periodId: session.periodId,
        amountMicros,
        status: 'HELD' as const,
        drawsOnPeriod: false,
        closedAt: null,
      };
      await tx.reservation.upsert({
        where: { refKey: `job:${jobId}` },
        create: { ...data, refKey: `job:${jobId}`, jobId },
        update: data,
      });
    }, TX);
  }

  /** Turns a hold into spend. Calling it again for the same reservation does nothing. */
  async settle(
    refKey: string,
    actualMicros: bigint,
    source: SettleSource,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const periodId = await this.close(refKey, 'SETTLED', actualMicros, source, tx);
    if (periodId && !tx) await this.checkAlerts(periodId);
  }

  async release(refKey: string, tx?: Prisma.TransactionClient): Promise<void> {
    await this.close(refKey, 'RELEASED', 0n, undefined, tx);
  }

  private async close(
    refKey: string,
    status: 'SETTLED' | 'RELEASED',
    actualMicros: bigint,
    source: SettleSource | undefined,
    tx: Prisma.TransactionClient | undefined,
  ): Promise<string | undefined> {
    const run = async (client: Prisma.TransactionClient) => {
      const held = await client.reservation.findUnique({
        where: { refKey },
        include: { period: true },
      });
      if (held?.status !== 'HELD') return undefined;
      const claimed = await client.reservation.updateMany({
        where: { id: held.id, status: 'HELD' },
        data: {
          status,
          closedAt: new Date(),
          // A job inside a session keeps what it really used, so the rest is free again.
          ...(held.drawsOnPeriod ? {} : { amountMicros: actualMicros }),
        },
      });
      if (claimed.count !== 1 || !held.drawsOnPeriod) return undefined;
      await client.budgetPeriod.update({
        where: { id: held.periodId },
        data: {
          reservedMicros: { decrement: held.amountMicros },
          spentMicros: { increment: actualMicros },
        },
      });
      if (source && actualMicros > 0n) {
        await client.costEntry.create({
          data: {
            periodId: held.periodId,
            category: held.period.category,
            amountMicros: actualMicros,
            estimated: true,
            sourceType: source.sourceType,
            sourceId: source.sourceId,
            campaignId: source.campaignId ?? null,
          },
        });
      }
      return held.periodId;
    };
    return tx ? run(tx) : this.db.$transaction(run, TX);
  }

  /** Reports each threshold once per period. */
  async checkAlerts(periodId: string): Promise<void> {
    const p = await this.db.budgetPeriod.findUniqueOrThrow({ where: { id: periodId } });
    const committed = p.spentMicros + p.reservedMicros;
    const percent = ALERT_THRESHOLDS.find((t) => committed * 100n >= p.limitMicros * BigInt(t));
    if (percent === undefined || p.limitMicros === 0n) return;
    const claimed = await this.db.budgetPeriod.updateMany({
      where: { id: p.id, alertedPercent: { lt: percent } },
      data: { alertedPercent: percent },
    });
    if (claimed.count === 1) {
      this.onAlert({
        category: p.category,
        month: p.month,
        percent,
        committedMicros: committed,
        limitMicros: p.limitMicros,
      });
    }
  }
}
