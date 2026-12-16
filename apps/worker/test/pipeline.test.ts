import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createHarness, db, imageInput, type Harness } from './harness.js';

let h: Harness;
afterEach(() => h.dispose());
afterAll(() => db.$disconnect());

const period = async () => {
  const p = await h.ledger.period('GPU', '2026-12');
  if (!p) throw new Error('no period');
  return p;
};
const session = () => db.gpuSession.findFirstOrThrow({ orderBy: { createdAt: 'desc' } });

describe('generation pipeline', () => {
  it('makes a keyframe, animates it, stores both and settles the money', async () => {
    h = await createHarness();
    const image = await h.jobs.create(imageInput);
    expect(await h.jobs.run(image.id)).toMatchObject({ status: 'SUCCEEDED' });
    const keyframe = await db.asset.findFirstOrThrow({ where: { jobId: image.id } });
    expect(keyframe).toMatchObject({ kind: 'KEYFRAME', mimeType: 'image/png' });

    const video = await h.jobs.create({
      kind: 'IMAGE_TO_VIDEO',
      params: { prompt: 'slow push in', seed: 2, inputImageKey: keyframe.r2Key },
    });
    h.clock.advance(60_000);
    expect(await h.jobs.run(video.id)).toMatchObject({ status: 'SUCCEEDED' });
    const take = await db.asset.findFirstOrThrow({ where: { jobId: video.id } });
    expect(take.r2Key).toBe(`takes/${video.id}/${video.id}.mp4`);
    expect((await h.storage.get(take.r2Key)).byteLength).toBeGreaterThan(0);
    expect(h.runpod.creates).toHaveLength(1); // one pod served both jobs

    h.clock.advance(60_000);
    await h.sessions.close((await session()).id, 'done');
    expect(h.runpod.pods.size).toBe(0);
    // 120 s at $0.89/h
    expect(await period()).toMatchObject({ reservedMicros: 0n, spentMicros: 29_667n });
  });

  it('does not run or submit a finished job again', async () => {
    h = await createHarness();
    const job = await h.jobs.create(imageInput);
    await h.jobs.run(job.id);
    expect((await h.jobs.create(imageInput)).id).toBe(job.id);
    await h.jobs.run(job.id);
    expect(h.comfy.submissions).toHaveLength(1);
  });

  it('resumes after a failure following submit without submitting twice', async () => {
    h = await createHarness();
    h.comfy.outageAfterSubmit = '/history/';
    h.comfy.runningPolls = 0;
    const job = await h.jobs.create(imageInput);
    await expect(h.jobs.run(job.id)).rejects.toThrow(/503/);
    expect(h.comfy.submissions).toHaveLength(1);
    expect(await db.generationJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({
      externalId: job.id,
    });

    h.comfy.outage = undefined;
    expect(await h.jobs.run(job.id)).toMatchObject({ status: 'SUCCEEDED', attempts: 1 });
    expect(h.comfy.submissions).toHaveLength(1);
    expect(h.runpod.creates).toHaveLength(1);
  });

  it('fails a job on a node error without retrying it', async () => {
    h = await createHarness();
    h.comfy.failNext = true;
    const job = await h.jobs.create(imageInput);
    expect(await h.jobs.run(job.id)).toMatchObject({
      status: 'FAILED',
      errorCode: 'PROVIDER_ERROR',
    });
    await h.jobs.run(job.id);
    expect(h.comfy.submissions).toHaveLength(1);
  });
});

describe('GPU spend guards', () => {
  it('rents nothing when the month cannot cover a session', async () => {
    h = await createHarness({ monthlyLimitMicros: 10_000n });
    const job = await h.jobs.create(imageInput);
    expect(await h.jobs.run(job.id)).toMatchObject({ status: 'WAITING_BUDGET' });
    expect(h.runpod.creates).toHaveLength(0);
    expect(h.comfy.submissions).toHaveLength(0);
  });

  it('sets a pod deadline that matches the reserved money', async () => {
    h = await createHarness({ sessionMaxMicros: 890_000n }); // exactly one hour
    await h.sessions.ensure(1000);
    expect(h.runpod.creates[0]?.body.stopAt).toBe('2026-12-14T13:00:00.000Z');
    expect((await period()).reservedMicros).toBe(890_000n);
  });

  it('replaces a session whose deadline is too near for the next job', async () => {
    h = await createHarness({ sessionMaxMicros: 890_000n });
    const first = await h.sessions.ensure(1000);
    h.clock.advance(59 * 60_000);
    const second = await h.sessions.ensure(300_000);
    expect(second.id).not.toBe(first.id);
    expect(h.runpod.pods.size).toBe(1);
  });

  it('terminates an idle pod, but not before the idle time passes', async () => {
    h = await createHarness();
    const job = await h.jobs.create(imageInput);
    await h.jobs.run(job.id);
    h.clock.advance(299_000);
    await h.sessions.sweep();
    expect(h.runpod.pods.size).toBe(1);
    h.clock.advance(2000);
    await h.sessions.sweep();
    expect(h.runpod.pods.size).toBe(0);
    expect(await session()).toMatchObject({ status: 'CLOSED', activeSlot: null });
  });

  it('terminates a pod that never becomes ready', async () => {
    h = await createHarness({ bootTimeoutMs: 20, pollMs: 5 });
    h.comfy.ready = false;
    const tick = setInterval(() => h.clock.advance(10), 2);
    await expect(h.sessions.ensure(0)).rejects.toThrow(/did not become ready/);
    clearInterval(tick);
    expect(h.runpod.pods.size).toBe(0);
    expect(await session()).toMatchObject({ status: 'CLOSED' });
    expect((await period()).reservedMicros).toBe(0n);
  });

  it('terminates orphans in its own namespace only', async () => {
    h = await createHarness();
    h.runpod.addPod('yelio-test-gpu-lost');
    const other = h.runpod.addPod('yelio-prod-gpu-abc');
    const unrelated = h.runpod.addPod('someone-elses-pod');
    await h.sessions.sweep();
    expect([...h.runpod.pods.keys()].sort()).toEqual([other.id, unrelated.id].sort());
  });

  it('terminates a pod created just before the process died', async () => {
    h = await createHarness();
    const open = await h.sessions.ensure(0);
    // As if the process died after RunPod created the pod and before saving its id.
    await db.gpuSession.update({
      where: { id: open.id },
      data: { podId: null, status: 'RESERVED' },
    });
    h.clock.advance(601_000);
    await h.sessions.sweep();
    expect(h.runpod.pods.size).toBe(0);
    expect((await session()).actualMicros).toBeGreaterThan(0n);
  });

  it('keeps the session active, and starts no second pod, while terminate fails', async () => {
    h = await createHarness();
    const open = await h.sessions.ensure(0);
    h.runpod.terminateFails = true;
    await expect(h.sessions.close(open.id, 'test')).rejects.toThrow();
    expect(await session()).toMatchObject({ status: 'STOPPING', activeSlot: 1 });
    await expect(h.sessions.ensure(0)).rejects.toThrow(/STOPPING/);
    expect(h.runpod.creates).toHaveLength(1);

    h.runpod.terminateFails = false;
    await h.sessions.sweep();
    expect(h.runpod.pods.size).toBe(0);
    expect(await session()).toMatchObject({ status: 'CLOSED' });
  });

  it('refuses a pod that costs more than was reserved', async () => {
    h = await createHarness();
    h.runpod.podCost = 2.5;
    await expect(h.sessions.ensure(0)).rejects.toThrow(/more than the rate/);
    expect(h.runpod.pods.size).toBe(0);
  });

  it('allows only one session when two are opened at once', async () => {
    h = await createHarness();
    const results = await Promise.allSettled([h.sessions.ensure(0), h.sessions.ensure(0)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(h.runpod.creates).toHaveLength(1);
    expect((await period()).reservedMicros).toBe(2_000_000n);
  });

  it('requeues work that was on a pod that disappeared', async () => {
    h = await createHarness();
    h.comfy.outageAfterSubmit = '/history/';
    h.comfy.runningPolls = 0;
    const job = await h.jobs.create(imageInput);
    await expect(h.jobs.run(job.id)).rejects.toThrow();
    expect(h.comfy.submissions).toHaveLength(1);
    h.runpod.pods.clear();
    await h.sessions.sweep();
    expect(await db.generationJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({
      status: 'QUEUED',
      externalId: null,
      sessionId: null,
    });

    h.comfy.outage = undefined;
    expect(await h.jobs.run(job.id)).toMatchObject({ status: 'SUCCEEDED', attempts: 2 });
  });

  it('queues the lost job again so it cannot be stranded in QUEUED', async () => {
    h = await createHarness();
    h.comfy.outageAfterSubmit = '/history/';
    h.comfy.runningPolls = 0;
    const job = await h.jobs.create(imageInput);
    await expect(h.jobs.run(job.id)).rejects.toThrow();
    h.runpod.pods.clear();
    await h.sessions.sweep();
    const rows = await db.outboxEvent.findMany({
      where: { dedupeKey: { startsWith: `generate-${job.id}-requeue` } },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload).toEqual({ jobId: job.id });
  });
});

describe('cancellation and events', () => {
  it('ends a job cancelled before it reached a pod, without renting one', async () => {
    h = await createHarness();
    const job = await h.jobs.create(imageInput);
    await db.generationJob.update({
      where: { id: job.id },
      data: { cancelRequestedAt: new Date() },
    });
    expect(await h.jobs.run(job.id)).toMatchObject({ status: 'CANCELLED' });
    expect(h.runpod.creates).toHaveLength(0);
  });

  it('cancels a running job on the pod, charges the time used, and releases the hold', async () => {
    h = await createHarness();
    h.comfy.runningPolls = 1000;
    const job = await h.jobs.create(imageInput);
    const running = h.jobs.run(job.id);
    for (let i = 0; i < 200; i++) {
      const row = await db.generationJob.findUniqueOrThrow({ where: { id: job.id } });
      if (row.status === 'SUBMITTED' || row.status === 'RUNNING') break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    h.clock.advance(60_000);
    await db.generationJob.update({
      where: { id: job.id },
      data: { cancelRequestedAt: new Date() },
    });
    expect(await running).toMatchObject({ status: 'CANCELLED' });
    const final = await db.generationJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(final.actualMicros).toBeGreaterThan(0n);
    const hold = await db.reservation.findUniqueOrThrow({ where: { refKey: `job:${job.id}` } });
    expect(hold.status).toBe('SETTLED');
  });

  it('writes a job event for each state change', async () => {
    h = await createHarness();
    const job = await h.jobs.create(imageInput);
    await h.jobs.run(job.id);
    const events = await db.eventLog.findMany({ orderBy: { id: 'asc' } });
    const statuses = events
      .filter((e) => e.type === 'job.updated')
      .map((e) => (e.payload as { status: string }).status);
    expect(statuses[0]).toBe('SUBMITTED');
    expect(statuses.at(-1)).toBe('SUCCEEDED');
    expect(events.some((e) => e.type === 'gpu.session')).toBe(true);
  });

  it('moves to the next GPU type when one is out of stock, without spending', async () => {
    h = await createHarness({ gpuType: 'RTX 3090, RTX 4090' });
    const price = h.deps.cloud.hourlyRateUsd.bind(h.deps.cloud);
    h.deps.cloud.hourlyRateUsd = () => price('RTX 4090');
    const create = h.deps.cloud.createPod.bind(h.deps.cloud);
    h.deps.cloud.createPod = (req) =>
      req.gpuType === 'RTX 3090'
        ? Promise.reject(new Error('There are no longer any instances available'))
        : create(req);
    const job = await h.jobs.create(imageInput);
    expect(await h.jobs.run(job.id)).toMatchObject({ status: 'SUCCEEDED' });
    const first = await db.gpuSession.findFirstOrThrow({ where: { gpuType: 'RTX 3090' } });
    expect(first).toMatchObject({ status: 'CLOSED', actualMicros: 0n });
    expect((await session()).gpuType).toBe('RTX 4090');
  });

  it('replaces the pod when another GPU is chosen, and fills the scene', async () => {
    h = await createHarness();
    const image = await h.jobs.create(imageInput);
    await h.jobs.run(image.id);
    const price = h.deps.cloud.hourlyRateUsd.bind(h.deps.cloud);
    h.deps.cloud.hourlyRateUsd = () => price('RTX 4090');
    const next = await h.jobs.create(imageInput, 2);
    await db.generationJob.update({ where: { id: next.id }, data: { gpuType: 'L40' } });
    expect(await h.jobs.run(next.id)).toMatchObject({ status: 'SUCCEEDED' });
    expect((await session()).gpuType).toBe('L40');
    expect(await db.gpuSession.count({ where: { status: 'CLOSED' } })).toBe(1);
  });
});
