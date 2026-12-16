import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { emitEvent } from '@yelio/orchestration';
import type { Storage } from '@yelio/providers';
import type { Deps } from './settings.js';

const run = promisify(execFile);
const WIDTH = 704;
const HEIGHT = 1280;
const FONT = '/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf';

interface SceneSpec {
  key: string;
  durationMs: number;
  voiceLine: string | null;
}

export interface Check {
  id: string;
  verdict: 'PASS' | 'WARN' | 'FAIL';
  measured: string;
  expected: string;
}

/** Splits a subtitle into lines short enough for a 704 px wide frame. */
export function wrap(text: string, width = 30): string[] {
  const lines: string[] = [];
  for (const word of text.trim().split(/\s+/)) {
    const last = lines.at(-1);
    if (last !== undefined && `${last} ${word}`.length <= width) {
      lines[lines.length - 1] = `${last} ${word}`;
    } else if (word) {
      lines.push(word);
    }
  }
  return lines;
}

export async function canDrawText(): Promise<boolean> {
  if (!existsSync(FONT)) return false;
  const { stdout } = await run('ffmpeg', ['-hide_banner', '-filters']);
  return stdout.includes(' drawtext ');
}

const ffmpeg = (args: string[]) =>
  run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { timeout: 5 * 60_000 });

/** Cuts the scene clips together, in order, with their subtitles. */
export async function assemble(
  dir: string,
  scenes: (SceneSpec & { file: string })[],
  subtitles: boolean,
): Promise<string> {
  const parts: string[] = [];
  for (const [i, scene] of scenes.entries()) {
    const seconds = (scene.durationMs / 1000).toFixed(3);
    const filters = [
      `scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=increase`,
      `crop=${WIDTH}:${HEIGHT}`,
      'fps=24',
      // A clip may be a frame short of its scene: hold the last frame.
      'tpad=stop_mode=clone:stop_duration=2',
      `trim=duration=${seconds}`,
    ];
    const lines = subtitles && scene.voiceLine ? wrap(scene.voiceLine) : [];
    for (const [n, line] of lines.entries()) {
      // Text goes through a file, so no character in it can change the filter.
      const file = join(dir, `line-${i}-${n}.txt`);
      await writeFile(file, line);
      filters.push(
        `drawtext=fontfile=${FONT}:textfile=${file}:expansion=none:fontsize=38:fontcolor=white` +
          `:borderw=3:bordercolor=black@0.8:x=(w-text_w)/2:y=h-${240 - n * 52}`,
      );
    }
    const part = join(dir, `part-${i}.mp4`);
    await ffmpeg([
      ...['-i', scene.file, '-vf', filters.join(','), '-an'],
      ...['-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p', part],
    ]);
    parts.push(part);
  }
  const list = join(dir, 'parts.txt');
  await writeFile(list, parts.map((p) => `file '${p}'`).join('\n'));
  const output = join(dir, 'final.mp4');
  await ffmpeg([
    ...['-f', 'concat', '-safe', '0', '-i', list],
    // A silent track: some platforms refuse a video without sound.
    ...['-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000'],
    ...['-c:v', 'copy', '-c:a', 'aac', '-shortest', '-movflags', '+faststart', output],
  ]);
  return output;
}

export async function inspect(file: string, expectedMs: number): Promise<Check[]> {
  const probe = await run('ffprobe', [
    ...['-v', 'error', '-select_streams', 'v:0'],
    ...['-show_entries', 'stream=width,height:format=duration', '-of', 'json', file],
  ]);
  const info = JSON.parse(probe.stdout) as {
    streams: { width: number; height: number }[];
    format: { duration: string };
  };
  const video = info.streams[0];
  const size = `${video?.width ?? 0}x${video?.height ?? 0}`;
  const seconds = Number(info.format.duration);
  const expected = expectedMs / 1000;
  const dark = await run('ffmpeg', [
    ...['-hide_banner', '-i', file, '-vf', 'blackdetect=d=0.5:pix_th=0.10', '-an'],
    ...['-f', 'null', '-'],
  ]);
  const black = dark.stderr.includes('black_start');
  return [
    {
      id: 'resolution',
      verdict: size === `${WIDTH}x${HEIGHT}` ? 'PASS' : 'FAIL',
      measured: size,
      expected: `${WIDTH}x${HEIGHT}`,
    },
    {
      id: 'duration',
      verdict: Math.abs(seconds - expected) <= expected * 0.1 ? 'PASS' : 'FAIL',
      measured: `${seconds.toFixed(1)} s`,
      expected: `${expected.toFixed(1)} s`,
    },
    {
      id: 'black-frames',
      verdict: black ? 'FAIL' : 'PASS',
      measured: black ? 'found' : 'none',
      expected: 'none',
    },
  ];
}

export class Renderer {
  constructor(
    private readonly deps: Pick<Deps, 'db' | 'log'>,
    private readonly storage: Storage,
  ) {}

  /** Renders once. A failure is recorded on the render; the user starts a new one. */
  async run(renderId: string): Promise<void> {
    const { db, log } = this.deps;
    const claimed = await db.render.updateMany({
      where: { id: renderId, status: { in: ['QUEUED', 'RENDERING', 'QA'] } },
      data: { status: 'RENDERING' },
    });
    if (claimed.count === 0) return;
    const render = await db.render.findUniqueOrThrow({ where: { id: renderId } });
    const spec = render.spec as unknown as { scenes: SceneSpec[] };
    const dir = await mkdtemp(join(tmpdir(), 'yelio-render-'));
    try {
      const scenes = [];
      for (const [i, scene] of spec.scenes.entries()) {
        const file = join(dir, `clip-${i}`);
        await writeFile(file, await this.storage.get(scene.key));
        scenes.push({ ...scene, file });
      }
      const wanted = scenes.some((s) => s.voiceLine);
      const subtitles = wanted && (await canDrawText());
      const output = await assemble(dir, scenes, subtitles);
      await db.render.update({ where: { id: renderId }, data: { status: 'QA' } });
      const total = scenes.reduce((sum, s) => sum + s.durationMs, 0);
      const checks = await inspect(output, total);
      if (wanted && !subtitles) {
        checks.push({
          id: 'subtitles',
          verdict: 'WARN',
          measured: 'not drawn',
          expected: 'drawn',
        });
      }
      const verdict = checks.some((c) => c.verdict === 'FAIL')
        ? 'FAIL'
        : checks.some((c) => c.verdict === 'WARN')
          ? 'WARN'
          : 'PASS';

      const bytes = new Uint8Array(await readFile(output));
      const key = `renders/${renderId}-${randomUUID().slice(0, 8)}.mp4`;
      await this.storage.put(key, bytes, 'video/mp4');
      await db.$transaction(async (tx) => {
        const asset = await tx.asset.create({
          data: {
            kind: 'RENDER',
            r2Key: key,
            mimeType: 'video/mp4',
            sizeBytes: BigInt(bytes.byteLength),
            sha256: createHash('sha256').update(bytes).digest('hex'),
            durationMs: total,
          },
        });
        await tx.qaReport.create({
          data: { renderId, verdict, checks: checks.map((c) => ({ ...c })) },
        });
        await tx.render.update({
          where: { id: renderId },
          data: { status: 'AWAITING_APPROVAL', outputAssetId: asset.id },
        });
        await emitEvent(tx, 'campaign.updated', { campaignId: render.campaignId });
      });
    } catch (error) {
      log.error({ renderId, err: error }, 'render failed');
      const message = error instanceof Error ? error.message : String(error);
      await db.render.update({
        where: { id: renderId },
        data: {
          status: 'FAILED',
          spec: JSON.parse(JSON.stringify({ ...spec, error: message.slice(0, 500) })) as object,
        },
      });
      await emitEvent(db, 'campaign.updated', { campaignId: render.campaignId });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
