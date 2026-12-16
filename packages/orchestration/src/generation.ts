import { createHash, randomUUID } from 'node:crypto';
import { GenerationSpec, type GenerationSpecInput } from '@yelio/contracts';
import type { Db, GenerationJob } from '@yelio/db';
import { loadWorkflow } from '@yelio/providers';
import { addOutbox } from './outbox.js';
import { JOB_NAMES, QUEUES } from './queues.js';

/** JSON with sorted keys, so equal inputs always hash the same. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );
}

/** The same input, template and take number always yield the same job. */
export async function createGenerationJob(
  db: Db,
  input: GenerationSpecInput,
  take = 1,
  sceneId?: string,
): Promise<GenerationJob> {
  const spec = GenerationSpec.parse(input);
  const workflow = loadWorkflow(spec.kind);
  const idempotencyKey = createHash('sha256')
    .update(canonical({ spec, take, sceneId: sceneId ?? null, workflow: workflow.hash }))
    .digest('hex');
  return db.generationJob.upsert({
    where: { idempotencyKey },
    update: {},
    create: {
      idempotencyKey,
      kind: spec.kind,
      provider: 'COMFYUI',
      workflowName: workflow.name,
      workflowHash: workflow.hash,
      params: spec.params,
      sceneId: sceneId ?? null,
      estimateMicros: 0n,
    },
  });
}

/**
 * Creates the job and its queue message in one transaction. A job that already
 * exists in a final state is returned as it is and not queued again.
 */
export async function submitGeneration(
  db: Db,
  input: GenerationSpecInput,
  take = 1,
  sceneId?: string,
): Promise<GenerationJob> {
  const job = await createGenerationJob(db, input, take, sceneId);
  if (['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(job.status)) return job;
  await addOutbox(db, {
    queue: QUEUES.gpu,
    jobName: JOB_NAMES.generate,
    payload: { jobId: job.id },
    dedupeKey: `generate-${job.id}`,
  });
  return job;
}

const RETRYABLE = ['FAILED', 'CANCELLED'];

/** Puts a failed or cancelled job back in the queue. Returns null if it is not retryable. */
export async function retryGeneration(db: Db, jobId: string): Promise<GenerationJob | null> {
  return db.$transaction(async (tx) => {
    const job = await tx.generationJob.findUnique({ where: { id: jobId } });
    if (!job || !RETRYABLE.includes(job.status)) return null;
    // A cancelled or failed job keeps its pod id only if it never got a result, so
    // clearing it makes the next run submit afresh under the same id.
    const reset = await tx.generationJob.update({
      where: { id: jobId },
      data: {
        status: 'QUEUED',
        externalId: null,
        sessionId: null,
        progress: 0,
        errorCode: null,
        errorMessage: null,
        cancelRequestedAt: null,
        finishedAt: null,
      },
    });
    await addOutbox(tx, {
      queue: QUEUES.gpu,
      jobName: JOB_NAMES.generate,
      payload: { jobId },
      dedupeKey: `generate-${jobId}-retry-${randomUUID()}`,
    });
    return reset;
  });
}

/**
 * Cancels a job. Queued jobs end at once. A job already on the pod is flagged and the
 * worker cancels it at its next poll. Returns null if the job is already final.
 */
export async function cancelGeneration(db: Db, jobId: string): Promise<GenerationJob | null> {
  const queued = await db.generationJob.updateMany({
    where: { id: jobId, status: { in: ['QUEUED', 'WAITING_BUDGET'] } },
    data: { status: 'CANCELLED', finishedAt: new Date(), cancelRequestedAt: new Date() },
  });
  if (queued.count === 0) {
    await db.generationJob.updateMany({
      where: { id: jobId, status: { in: ['SUBMITTED', 'RUNNING'] } },
      data: { cancelRequestedAt: new Date() },
    });
  }
  const job = await db.generationJob.findUnique({ where: { id: jobId } });
  if (!job || ['SUCCEEDED', 'FAILED'].includes(job.status)) return null;
  return job;
}
