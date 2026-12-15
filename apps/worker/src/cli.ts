import { readFile } from 'node:fs/promises';
import { createHash, randomInt } from 'node:crypto';
import { parseArgs } from 'node:util';
import { microsToUsd, monthOf } from '@yelio/budget';
import { GenerationSpec, type GenerationSpecInput } from '@yelio/contracts';
import { estimateSeconds } from '@yelio/providers';
import { createRuntime } from './runtime.js';
import { sleep } from './settings.js';

const HELP = `Usage:
  cli generate image --prompt "..." [--seed n]
  cli generate video --prompt "..." --image keyframe.png [--seed n] [--frames 121]
  cli budget
  cli watchdog [--once]
  cli stop

Options: --confirm-spend (required for real GPUs), --keep-pod (leave the pod running
until the watchdog or deadline stops it).`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    prompt: { type: 'string' },
    image: { type: 'string' },
    seed: { type: 'string' },
    frames: { type: 'string' },
    'confirm-spend': { type: 'boolean', default: false },
    'keep-pod': { type: 'boolean', default: false },
    once: { type: 'boolean', default: false },
  },
});
const [command, kind] = positionals;

async function generate(runtime: Awaited<ReturnType<typeof createRuntime>>) {
  const { config, deps, jobs, sessions, storage } = runtime;
  if ((kind !== 'image' && kind !== 'video') || !values.prompt) throw new Error(HELP);
  const seed = values.seed ? Number(values.seed) : randomInt(2 ** 31);

  let input: GenerationSpecInput;
  if (kind === 'image') {
    input = {
      kind: 'TEXT_TO_IMAGE',
      params: { prompt: values.prompt, seed, checkpoint: config.KEYFRAME_CHECKPOINT },
    };
  } else {
    if (!values.image) throw new Error('video needs --image\n' + HELP);
    const bytes = await readFile(values.image);
    const inputImageKey = `inputs/${createHash('sha256').update(bytes).digest('hex')}.png`;
    await storage.put(inputImageKey, bytes, 'image/png');
    input = {
      kind: 'IMAGE_TO_VIDEO',
      params: {
        prompt: values.prompt,
        seed,
        inputImageKey,
        ...(values.frames ? { lengthFrames: Number(values.frames) } : {}),
      },
    };
  }

  if (config.GPU_BACKEND === 'runpod' && !values['confirm-spend']) {
    const seconds = estimateSeconds(GenerationSpec.parse(input));
    throw new Error(
      `This rents a real GPU (worst case about ${seconds} s plus boot time, ` +
        `capped at $${config.GPU_SESSION_MAX_USD} per session). Add --confirm-spend to proceed.`,
    );
  }

  const job = await jobs.create(input);
  try {
    let result;
    for (let attempt = 1; ; attempt++) {
      try {
        result = await jobs.run(job.id);
        break;
      } catch (error) {
        // Retry only to resume work already on a pod. Retrying a failed pod startup
        // would pay for another boot.
        const current = await deps.db.generationJob.findUniqueOrThrow({ where: { id: job.id } });
        const onPod = current.status === 'SUBMITTED' || current.status === 'RUNNING';
        if (!onPod || attempt >= 3) throw error;
        await sleep(deps.settings.pollMs * 2 ** attempt);
      }
    }
    const assets = await deps.db.asset.findMany({ where: { jobId: job.id } });
    console.log(
      JSON.stringify(
        {
          jobId: result.id,
          status: result.status,
          error: result.errorMessage,
          costUsd: result.actualMicros === null ? null : microsToUsd(result.actualMicros),
          outputs: assets.map((a) => a.r2Key),
          backend: config.GPU_BACKEND,
        },
        null,
        2,
      ),
    );
    if (result.status !== 'SUCCEEDED') process.exitCode = 1;
  } finally {
    const active = await sessions.active();
    // Fake pods live inside this process, so they cannot be left for later.
    if (active && (!values['keep-pod'] || config.GPU_BACKEND === 'fake')) {
      await sessions.close(active.id, 'command finished');
    }
  }
}

async function main() {
  if (!command || command === 'help') return console.log(HELP);
  const runtime = await createRuntime();
  const { config, deps, sessions } = runtime;
  try {
    if (command === 'generate') {
      await generate(runtime);
    } else if (command === 'budget') {
      const month = `${deps.settings.ledgerPrefix}${monthOf(deps.now())}`;
      const period = await deps.ledger.period('GPU', month);
      console.log(
        JSON.stringify({
          month,
          limitUsd: config.GPU_BUDGET_LIMIT_USD,
          spentUsd: microsToUsd(period?.spentMicros ?? 0n),
          reservedUsd: microsToUsd(period?.reservedMicros ?? 0n),
        }),
      );
    } else if (command === 'watchdog') {
      for (;;) {
        await sessions.sweep().catch((error: unknown) => {
          deps.log.error({ err: error }, 'ALERT: watchdog sweep failed');
          if (values.once) process.exitCode = 1;
        });
        if (values.once) break;
        await sleep(60_000);
      }
    } else if (command === 'stop') {
      const active = await sessions.active();
      if (active) await sessions.close(active.id, 'stopped by operator');
      console.log(active ? `stopped ${active.id}` : 'no active session');
    } else {
      throw new Error(HELP);
    }
  } finally {
    await runtime.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
