import { migrateTestDatabase, createTestDb, resetDatabase } from '@yelio/db/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  BudgetExceededError,
  BudgetLedger,
  timeCostMicros,
  type BudgetAlert,
} from '../src/index.js';

const db = createTestDb(migrateTestDatabase('yelio_test_budget'));
const alerts: BudgetAlert[] = [];
const ledger = new BudgetLedger(db, (a) => alerts.push(a));
const month = '2026-12';
const reserve = (refKey: string, amountMicros: bigint, m = month) =>
  ledger.reserve({ refKey, category: 'GPU', month: m, amountMicros });
const period = async (m = month) => {
  const p = await ledger.period('GPU', m);
  if (!p) throw new Error('missing period');
  return p;
};

beforeAll(() => db.$connect());
afterAll(() => db.$disconnect());
beforeEach(async () => {
  await resetDatabase(db);
  alerts.length = 0;
  await ledger.ensurePeriod('GPU', month, 1000n);
});

describe('budget ledger', () => {
  it('never holds more than the limit under 100 concurrent reservations', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 100 }, (_, i) => reserve(`r${i}`, 70n)),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(14);
    for (const r of results) {
      if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(BudgetExceededError);
    }
    expect((await period()).reservedMicros).toBe(980n);
  });

  it('is idempotent for a repeated reservation and settlement', async () => {
    await reserve('a', 400n);
    await reserve('a', 400n);
    expect((await period()).reservedMicros).toBe(400n);

    const source = { sourceType: 'test', sourceId: 'a' };
    await Promise.all([ledger.settle('a', 250n, source), ledger.settle('a', 250n, source)]);
    expect(await period()).toMatchObject({ reservedMicros: 0n, spentMicros: 250n });
    expect(await db.costEntry.count()).toBe(1);
  });

  it('returns released money to the budget', async () => {
    await reserve('a', 1000n);
    await expect(reserve('b', 1n)).rejects.toThrow(BudgetExceededError);
    await ledger.release('a');
    await reserve('b', 1000n);
  });

  it('charges the month that held the money, not the month of settlement', async () => {
    await ledger.ensurePeriod('GPU', '2027-01', 1000n);
    await reserve('a', 300n);
    await ledger.settle('a', 300n, { sourceType: 'test', sourceId: 'a' });
    expect((await period()).spentMicros).toBe(300n);
    expect((await period('2027-01')).spentMicros).toBe(0n);
  });

  it('refuses new holds when the limit is lowered below what is committed', async () => {
    await reserve('a', 500n);
    await ledger.ensurePeriod('GPU', month, 100n);
    await expect(reserve('b', 1n)).rejects.toThrow(BudgetExceededError);
  });

  it('alerts once per threshold', async () => {
    await reserve('a', 500n);
    await reserve('b', 10n);
    await reserve('c', 450n);
    expect(alerts.map((a) => a.percent)).toEqual([50, 95]);
  });

  it('rounds pod time cost up', () => {
    expect(timeCostMicros(890_000n, 3_600_000)).toBe(890_000n);
    expect(timeCostMicros(890_000n, 1)).toBe(1n);
  });
});
