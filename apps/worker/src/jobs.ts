import { createHash } from 'node:crypto';
import { createGenerationJob, emitEvent } from '@yelio/orchestration';
import { BudgetExceededError, timeCostMicros } from '@yelio/budget';
import { GenerationSpec, type GenerationSpecInput } from '@yelio/contracts';
import type { GenerationJob, GpuSession, Prisma } from '@yelio/db';
import {
  estimateSeconds,
  ProviderRejectedError,
  type OutputRef,
  type VideoProvider,
} from '@yelio/providers';
import type { Storage } from '@yelio/providers';
import { withSpan } from '@yelio/telemetry';
import type { SessionManager } from './sessions.js';
import { sleep, type Deps } from './settings.js';

const MIN_TIMEOUT_MS = 10 * 60_000;
const MIME: Record<string, string> = { mp4: 'video/mp4', png: 'image/png', webm: 'video/webm' };

export class JobRunner {
  constructor(
    private readonly deps: Deps,
    private readonly sessions: SessionManager,
    private readonly storage: Storage,
  ) {}

  /** The same input, template and take number always yield the same job. */
  create(input: GenerationSpecInput, take = 1, sceneId?: string): Promise<GenerationJob> {
    return createGenerationJob(this.deps.db, input, take, sceneId);
  }

  /**
   * Drives a job to a final state. Safe to call again after a crash or an error: it
   * asks the provider about the stored id before ever submitting.
   */
  run(jobId: string): Promise<GenerationJob> {
    return withSpan('generation.job', { 'job.id': jobId }, async () => {
      const { db, settings, log } = this.deps;
      let job = await db.generationJob.findUniqueOrThrow({ where: { id: jobId } });
      if (['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(job.status)) return job;
      if (job.cancelRequestedAt && job.externalId === null) {
        return this.cancelled(job, undefined);
      }

      const spec = GenerationSpec.parse({ kind: job.kind, params: job.params });
      const seconds = Math.ceil(estimateSeconds(spec) * settings.safetyFactor);

      let session: GpuSession;
      try {
        const current = await this.sessions.active();
        const resuming = job.externalId !== null && current?.id === job.sessionId;
        // A resumed job is already on the pod; it must not force a new one.
        const wanted = job.gpuType ?? undefined;
        session = await this.sessions.ensure(resuming ? 0 : seconds * 1000, wanted);
        if (!(resuming && session.id === job.sessionId)) {
          session = await this.reserve(session, job.id, seconds, wanted);
          job = await db.generationJob.update({
            where: { id: job.id },
            data: {
              // Persisted BEFORE submitting, so a crash cannot lead to a second submit.
              externalId: job.id,
              status: 'SUBMITTED',
              sessionId: session.id,
              startedAt: this.deps.now(),
              attempts: { increment: 1 },
              estimateMicros: timeCostMicros(session.hourlyRateMicros, seconds * 1000),
              errorCode: null,
              errorMessage: null,
            },
          });
          await this.publish(job);
        }
      } catch (error) {
        if (!(error instanceof BudgetExceededError)) throw error;
        log.warn({ jobId, err: error }, 'job is waiting for budget');
        const waiting = await db.generationJob.update({
          where: { id: jobId },
          data: { status: 'WAITING_BUDGET', sessionId: null, errorMessage: error.message },
        });
        await this.publish(waiting);
        return waiting;
      }

      const provider = this.sessions.provider(session);
      const externalId = job.externalId ?? job.id;
      try {
        const state = await provider.poll(externalId);
        if (state.state === 'unknown') {
          const submitted = await this.submit(provider, job, spec, externalId);
          if (submitted !== externalId) {
            job = await db.generationJob.update({
              where: { id: job.id },
              data: { externalId: submitted },
            });
          }
        }
        const outputs = await this.wait(provider, job, Math.max(MIN_TIMEOUT_MS, seconds * 2000));
        return await this.succeed(provider, job, session, outputs);
      } catch (error) {
        if (error instanceof JobCancelled) return this.cancelled(job, session);
        if (error instanceof JobFailed || error instanceof ProviderRejectedError) {
          const code = error instanceof JobFailed ? error.code : 'REJECTED';
          return this.fail(job, session, code, error.message);
        }
        // Infrastructure error: the job stays SUBMITTED and a later run resumes it.
        log.warn({ jobId, err: error }, 'job interrupted');
        throw error;
      }
    });
  }

  /** Reserves allowance, starting one fresh session if the current one is used up. */
  private async reserve(session: GpuSession, jobId: string, seconds: number, wanted?: string) {
    const amount = (s: GpuSession) => timeCostMicros(s.hourlyRateMicros, seconds * 1000);
    try {
      await this.deps.ledger.reserveInSession(session.id, jobId, amount(session));
      return session;
    } catch (error) {
      if (!(error instanceof BudgetExceededError)) throw error;
      await this.sessions.close(session.id, 'allowance used up');
      const fresh = await this.sessions.ensure(seconds * 1000, wanted);
      await this.deps.ledger.reserveInSession(fresh.id, jobId, amount(fresh));
      return fresh;
    }
  }

  private async submit(
    provider: VideoProvider,
    job: GenerationJob,
    spec: GenerationSpec,
    externalId: string,
  ): Promise<string> {
    let inputImage: string | undefined;
    if (spec.kind === 'IMAGE_TO_VIDEO') {
      const bytes = await this.storage.get(spec.params.inputImageKey);
      inputImage = await provider.uploadInput(bytes, `${job.id}.png`);
    }
    const result = await provider.submit({
      spec,
      externalId,
      filenamePrefix: `yelio/${job.id}`,
      ...(inputImage === undefined ? {} : { inputImage }),
    });
    return result.externalId;
  }

  private async wait(
    provider: VideoProvider,
    job: GenerationJob,
    timeoutMs: number,
  ): Promise<OutputRef[]> {
    const { db, settings } = this.deps;
    const externalId = job.externalId ?? job.id;
    const started = (job.startedAt ?? job.createdAt).getTime();
    let saved = 0;
    const unwatch = provider.watch(externalId, (percent) => {
      if (percent - saved < 5) return;
      saved = percent;
      void db.generationJob
        .updateMany({
          // A late progress frame must not reopen a finished job.
          where: { id: job.id, status: { in: ['SUBMITTED', 'RUNNING'] } },
          data: { progress: percent, status: 'RUNNING' },
        })
        .then(() =>
          emitEvent(db, 'job.updated', { jobId: job.id, status: 'RUNNING', progress: percent }),
        )
        .catch(() => undefined);
    });
    try {
      for (;;) {
        const flagged = await db.generationJob.findUnique({
          where: { id: job.id },
          select: { cancelRequestedAt: true },
        });
        if (flagged?.cancelRequestedAt) {
          await provider.cancel(externalId);
          throw new JobCancelled();
        }
        const status = await provider.poll(externalId);
        if (status.state === 'succeeded') {
          if (status.outputs.length === 0) throw new JobFailed('NO_OUTPUT', 'no files produced');
          return status.outputs;
        }
        if (status.state === 'failed') throw new JobFailed('PROVIDER_ERROR', status.error);
        // Submitted earlier in this call, so "unknown" means the server lost it.
        if (status.state === 'unknown') throw new Error('provider lost the job; run it again');
        if (this.deps.now().getTime() - started > timeoutMs) {
          await provider.cancel(externalId);
          throw new JobFailed('TIMEOUT', `no result after ${Math.round(timeoutMs / 1000)} s`);
        }
        await sleep(settings.pollMs);
      }
    } finally {
      unwatch();
    }
  }

  private cost(job: GenerationJob, session: GpuSession): bigint {
    const elapsed = this.deps.now().getTime() - (job.startedAt ?? job.createdAt).getTime();
    return timeCostMicros(session.hourlyRateMicros, elapsed);
  }

  private async succeed(
    provider: VideoProvider,
    job: GenerationJob,
    session: GpuSession,
    outputs: OutputRef[],
  ): Promise<GenerationJob> {
    const assets: Prisma.AssetCreateManyInput[] = [];
    for (const ref of outputs) {
      const bytes = await provider.fetchOutput(ref);
      const extension = ref.filename.split('.').pop() ?? '';
      // Take files are never overwritten by selection; selection copies elsewhere.
      const r2Key = `takes/${job.id}/${ref.filename}`;
      const mimeType = MIME[extension] ?? 'application/octet-stream';
      await this.storage.put(r2Key, bytes, mimeType);
      assets.push({
        jobId: job.id,
        kind: job.kind === 'TEXT_TO_IMAGE' ? 'KEYFRAME' : 'SCENE_TAKE',
        r2Key,
        mimeType,
        sizeBytes: BigInt(bytes.byteLength),
        sha256: createHash('sha256').update(bytes).digest('hex'),
      });
    }
    const actual = this.cost(job, session);
    return this.deps.db.$transaction(async (tx) => {
      await tx.asset.createMany({ data: assets, skipDuplicates: true });
      await this.deps.ledger.settle(
        `job:${job.id}`,
        actual,
        { sourceType: 'generation-job', sourceId: job.id },
        tx,
      );
      if (job.sceneId) await useTake(tx, job.sceneId, job.id);
      const done = await tx.generationJob.update({
        where: { id: job.id },
        data: {
          status: 'SUCCEEDED',
          progress: 100,
          actualMicros: actual,
          finishedAt: this.deps.now(),
        },
      });
      await this.publish(done, tx);
      return done;
    });
  }

  private fail(job: GenerationJob, session: GpuSession, code: string, message: string) {
    const actual = this.cost(job, session);
    return this.deps.db.$transaction(async (tx) => {
      await this.deps.ledger.settle(
        `job:${job.id}`,
        actual,
        { sourceType: 'generation-job', sourceId: job.id },
        tx,
      );
      const failed = await tx.generationJob.update({
        where: { id: job.id },
        data: {
          status: 'FAILED',
          errorCode: code,
          errorMessage: message.slice(0, 2000),
          actualMicros: actual,
          finishedAt: this.deps.now(),
        },
      });
      await this.publish(failed, tx);
      return failed;
    });
  }

  /** Ends a cancelled job. If it was on a pod, the time it used is still charged. */
  private cancelled(job: GenerationJob, session: GpuSession | undefined) {
    const actual = session && job.externalId ? this.cost(job, session) : 0n;
    return this.deps.db.$transaction(async (tx) => {
      await this.deps.ledger.settle(
        `job:${job.id}`,
        actual,
        { sourceType: 'generation-job', sourceId: job.id },
        tx,
      );
      const done = await tx.generationJob.update({
        where: { id: job.id },
        data: { status: 'CANCELLED', actualMicros: actual, finishedAt: this.deps.now() },
      });
      await this.publish(done, tx);
      return done;
    });
  }

  private publish(job: GenerationJob, tx: Prisma.TransactionClient | Deps['db'] = this.deps.db) {
    return emitEvent(tx, 'job.updated', {
      jobId: job.id,
      status: job.status,
      progress: job.progress,
    });
  }
}

/** The newest take wins. A new keyframe makes the scene's old clip stale. */
async function useTake(tx: Prisma.TransactionClient, sceneId: string, jobId: string) {
  const asset = await tx.asset.findFirst({ where: { jobId }, orderBy: { createdAt: 'asc' } });
  if (!asset) return;
  await tx.scene.update({
    where: { id: sceneId },
    data:
      asset.kind === 'KEYFRAME'
        ? { keyframeAssetId: asset.id, selectedAssetId: null }
        : { selectedAssetId: asset.id },
  });
}

class JobCancelled extends Error {
  constructor() {
    super('cancelled by request');
  }
}

class JobFailed extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
