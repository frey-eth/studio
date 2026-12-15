-- AlterTable
ALTER TABLE "GpuSession" ADD COLUMN     "readyAt" TIMESTAMP(3);

-- At most one live GPU session: the column is unique and may only be NULL or 1.
ALTER TABLE "GpuSession" ADD CONSTRAINT "GpuSession_activeSlot_check" CHECK ("activeSlot" = 1);

ALTER TABLE "BudgetPeriod" ADD CONSTRAINT "BudgetPeriod_non_negative_check"
  CHECK ("limitMicros" >= 0 AND "reservedMicros" >= 0 AND "spentMicros" >= 0);
