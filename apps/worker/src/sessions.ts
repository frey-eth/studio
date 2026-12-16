import { randomUUID } from 'node:crypto';
import { BudgetExceededError, monthOf, timeCostMicros } from '@yelio/budget';
import { Prisma, type GpuSession } from '@yelio/db';
import { addOutbox, emitEvent, JOB_NAMES, QUEUES } from '@yelio/orchestration';
import type { PodInfo, VideoProvider } from '@yelio/providers';
import { withSpan } from '@yelio/telemetry';
import { COMFY_PORT, sleep, type Deps } from './settings.js';

export class SessionBusyError extends Error {
  override name = 'SessionBusyError';
}

/** A job older than this no longer counts as activity: its runner has died. */
const STALE_JOB_MS = 30 * 60_000;
const MAX_JOB_ATTEMPTS = 3;
const DEAD_POD = new Set(['EXITED', 'ERROR', 'TERMINATED']);

/**
 * Owns the lifecycle of the single GPU pod. Money is reserved before the pod exists,
 * every pod carries a provider-side deadline, and a session is only marked closed
 * after the provider confirms the pod is gone.
 */
const NO_STOCK = /no longer any instances|no instances/i;

export class SessionManager {
  constructor(private readonly deps: Deps) {}

  private get prefix(): string {
    return `${this.deps.settings.podNamespace}-gpu-`;
  }

  podName(sessionId: string): string {
    return `${this.prefix}${sessionId}`;
  }

  provider(session: Pick<GpuSession, 'id' | 'podId'>): VideoProvider {
    if (!session.podId) throw new Error(`Session ${session.id} has no pod`);
    return this.deps.providerFor(
      this.deps.cloud.podUrl(session.podId, COMFY_PORT),
      this.deps.settings.podToken(session.id),
    );
  }

  active(): Promise<GpuSession | null> {
    return this.deps.db.gpuSession.findUnique({ where: { activeSlot: 1 } });
  }

  /**
   * Returns a running session with at least `neededMs` left before its deadline.
   * `wanted` pins the GPU type: a pod of another type is replaced.
   */
  async ensure(neededMs: number, wanted?: string): Promise<GpuSession> {
    const current = await this.active();
    if (!current) return this.open(neededMs, wanted);

    if (current.status === 'STARTING' && current.podId) {
      await this.waitUntilReady(current);
      return this.ensure(neededMs, wanted);
    }
    if (current.status !== 'RUNNING') {
      throw new SessionBusyError(`GPU session ${current.id} is ${current.status}`);
    }
    const pods = await this.deps.cloud.listPods();
    const alive = pods.some((p) => p.id === current.podId && !DEAD_POD.has(p.status));
    const remaining = current.stopAt.getTime() - this.deps.now().getTime();
    const suitable = !wanted || current.gpuType === wanted;
    if (alive && suitable && remaining >= neededMs) return current;

    const reason = !alive ? 'pod disappeared' : suitable ? 'deadline too near' : 'other GPU chosen';
    await this.close(current.id, reason);
    return this.open(neededMs, wanted);
  }

  /** `gpuType` may list several types, best first: cloud stock runs out. */
  private async open(neededMs: number, wanted?: string): Promise<GpuSession> {
    const types = (wanted ?? this.deps.settings.gpuType)
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    let last: unknown;
    for (const gpuType of types) {
      try {
        return await this.openOn(gpuType, neededMs);
      } catch (error) {
        if (!(error instanceof Error && NO_STOCK.test(error.message))) throw error;
        this.deps.log.warn({ gpuType }, 'GPU type out of stock, trying the next one');
        last = error;
      }
    }
    throw last;
  }

  private openOn(gpuType: string, neededMs: number): Promise<GpuSession> {
    return withSpan('gpu.session.open', {}, async () => {
      const { db, ledger, cloud, settings, log } = this.deps;
      const rate = BigInt(Math.ceil((await cloud.hourlyRateUsd(gpuType)) * 1_000_000));
      const now = this.deps.now();
      const month = `${settings.ledgerPrefix}${monthOf(now)}`;
      const period = await ledger.ensurePeriod('GPU', month, settings.monthlyLimitMicros);
      const available = period.limitMicros - period.spentMicros - period.reservedMicros;
      const maxCost = available < settings.sessionMaxMicros ? available : settings.sessionMaxMicros;
      const needed = timeCostMicros(rate, settings.bootTimeoutMs + neededMs);
      if (maxCost < needed) {
        throw new BudgetExceededError(
          `A GPU session needs ${needed} micro-USD; ${maxCost < 0n ? 0n : maxCost} is allowed`,
        );
      }

      const id = randomUUID();
      const stopAt = new Date(now.getTime() + Number((maxCost * 3_600_000n) / rate));
      try {
        await db.$transaction(async (tx) => {
          await tx.gpuSession.create({
            data: {
              id,
              activeSlot: 1,
              gpuType,
              hourlyRateMicros: rate,
              maxCostMicros: maxCost,
              stopAt,
              startedAt: now,
            },
          });
          await ledger.reserve(
            {
              refKey: `session:${id}`,
              category: 'GPU',
              month,
              amountMicros: maxCost,
              sessionId: id,
            },
            tx,
          );
        });
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          throw new SessionBusyError('Another GPU session was opened at the same time');
        }
        throw error;
      }
      await ledger.checkAlerts(period.id);

      try {
        const pod = await cloud.createPod({
          name: this.podName(id),
          gpuType,
          stopAt,
          idempotencyKey: id,
          env: { COMFY_AUTH_TOKEN: settings.podToken(id) },
        });
        const session = await db.gpuSession.update({
          where: { id },
          data: { podId: pod.id, status: 'STARTING' },
        });
        if (BigInt(Math.ceil(pod.hourlyUsd * 1_000_000)) > rate) {
          throw new Error(`Pod costs $${pod.hourlyUsd}/h, more than the rate that was reserved`);
        }
        log.info({ sessionId: id, podId: pod.id, stopAt }, 'GPU pod created');
        return await this.waitUntilReady(session);
      } catch (error) {
        log.error({ sessionId: id, err: error }, 'GPU session failed to start');
        await this.close(id, 'startup failed');
        throw error;
      }
    });
  }

  private async waitUntilReady(session: GpuSession): Promise<GpuSession> {
    const provider = this.provider(session);
    const deadline = (session.startedAt ?? session.createdAt).getTime();
    while (!(await provider.isReady())) {
      if (this.deps.now().getTime() - deadline > this.deps.settings.bootTimeoutMs) {
        await this.close(session.id, 'boot timeout');
        throw new Error(`GPU session ${session.id} did not become ready in time`);
      }
      await sleep(this.deps.settings.pollMs);
    }
    const running = await this.deps.db.gpuSession.update({
      where: { id: session.id },
      data: { status: 'RUNNING', readyAt: this.deps.now() },
    });
    await emitEvent(this.deps.db, 'gpu.session', { sessionId: running.id, status: 'RUNNING' });
    return running;
  }

  /**
   * Terminates the pod and settles the money. Throws, leaving the session active, if
   * the pod cannot be confirmed gone, so that no second pod can be started.
   */
  async close(sessionId: string, reason: string): Promise<void> {
    const { db, ledger, cloud, log, settings } = this.deps;
    const session = await db.gpuSession.findUniqueOrThrow({ where: { id: sessionId } });
    if (session.status === 'CLOSED') return;
    await db.gpuSession.update({ where: { id: sessionId }, data: { status: 'STOPPING' } });

    const mine = (pod: PodInfo) => pod.id === session.podId || pod.name === this.podName(sessionId);
    let found: PodInfo[];
    try {
      found = (await cloud.listPods()).filter(mine);
      for (const pod of found) await cloud.terminatePod(pod.id);
      if ((await cloud.listPods()).some(mine)) throw new Error('pod still listed after terminate');
    } catch (error) {
      log.error({ sessionId, err: error }, 'ALERT: could not terminate GPU pod, will retry');
      throw error;
    }

    // No pod ever existed (create failed): nothing was billed.
    const existed = session.podId !== null || found.length > 0;
    const started = (session.startedAt ?? session.createdAt).getTime();
    const ended = Math.min(this.deps.now().getTime(), session.stopAt.getTime());
    const actual = existed ? timeCostMicros(session.hourlyRateMicros, ended - started) : 0n;

    await db.$transaction(async (tx) => {
      const claimed = await tx.gpuSession.updateMany({
        where: { id: sessionId, status: { not: 'CLOSED' } },
        data: {
          status: 'CLOSED',
          activeSlot: null,
          endedAt: this.deps.now(),
          actualMicros: actual,
        },
      });
      if (claimed.count !== 1) return;
      await ledger.settle(
        `session:${sessionId}`,
        actual,
        { sourceType: 'gpu-session', sourceId: sessionId },
        tx,
      );
      // Work that was on the pod is lost: queue it again, up to the attempt limit.
      const unfinished = await tx.generationJob.findMany({
        where: { sessionId, status: { in: ['SUBMITTED', 'RUNNING'] } },
      });
      for (const job of unfinished) {
        await ledger.release(`job:${job.id}`, tx);
        const exhausted = job.attempts >= MAX_JOB_ATTEMPTS;
        await tx.generationJob.update({
          where: { id: job.id },
          data: exhausted
            ? { status: 'FAILED', errorCode: 'SESSION_LOST', errorMessage: reason }
            : { status: 'QUEUED', sessionId: null, externalId: null },
        });
        if (!exhausted) {
          await addOutbox(tx, {
            queue: QUEUES.gpu,
            jobName: JOB_NAMES.generate,
            payload: { jobId: job.id },
            dedupeKey: `generate-${job.id}-requeue-${sessionId}`,
          });
        }
        await emitEvent(tx, 'job.updated', {
          jobId: job.id,
          status: exhausted ? 'FAILED' : 'QUEUED',
          progress: 0,
        });
      }
      await emitEvent(tx, 'gpu.session', { sessionId, status: 'CLOSED', reason });
    });
    const period = await ledger.period(
      'GPU',
      `${settings.ledgerPrefix}${monthOf(new Date(started))}`,
    );
    if (period) await ledger.checkAlerts(period.id);
    log.info({ sessionId, reason, actualMicros: String(actual) }, 'GPU session closed');
  }

  /** Watchdog tick. Safe to run at any time, from any process in this namespace. */
  async sweep(): Promise<void> {
    const { db, cloud, settings, log } = this.deps;
    // List pods before reading the session: a session row is always written before its
    // pod exists, so every listed pod that is legitimate has a row by now.
    const pods = (await cloud.listPods()).filter((p) => p.name.startsWith(this.prefix));
    const session = await this.active();

    for (const pod of pods) {
      if (session && pod.name === this.podName(session.id)) continue;
      log.warn({ podId: pod.id, podName: pod.name }, 'ALERT: terminating orphan GPU pod');
      await cloud.terminatePod(pod.id);
    }
    if (!session) return;

    const now = this.deps.now().getTime();
    const age = now - (session.startedAt ?? session.createdAt).getTime();
    if (session.status === 'STOPPING') return this.close(session.id, 'retrying stop');
    if (now >= session.stopAt.getTime()) return this.close(session.id, 'deadline reached');
    if (session.status !== 'RUNNING') {
      if (age > settings.bootTimeoutMs) await this.close(session.id, 'boot timeout');
      return;
    }
    const pod = pods.find((p) => p.id === session.podId);
    if (!pod || DEAD_POD.has(pod.status)) return this.close(session.id, 'pod disappeared');

    const busy = await db.generationJob.count({
      where: {
        sessionId: session.id,
        status: { in: ['SUBMITTED', 'RUNNING'] },
        startedAt: { gt: new Date(now - STALE_JOB_MS) },
      },
    });
    if (busy > 0) return;
    const last = await db.generationJob.aggregate({
      _max: { finishedAt: true },
      where: { sessionId: session.id },
    });
    const idleSince = Math.max(
      (session.readyAt ?? session.createdAt).getTime(),
      last._max.finishedAt?.getTime() ?? 0,
    );
    if (now - idleSince >= settings.idleMs) await this.close(session.id, 'idle');
  }
}
