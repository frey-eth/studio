import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { assemble, canDrawText, inspect, wrap } from '../src/render.js';

describe('final cut', () => {
  it('wraps subtitles without losing words', () => {
    const lines = wrap('Có những bữa tối ngon hơn khi có người ngồi cùng', 20);
    expect(lines.join(' ')).toBe('Có những bữa tối ngon hơn khi có người ngồi cùng');
    expect(lines.every((l) => l.length <= 20)).toBe(true);
  });

  it('joins clips to the storyboard length and passes its checks', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'yelio-cut-'));
    try {
      const scenes = ['red', 'blue'].map((color) => {
        const file = join(dir, `${color}.mp4`);
        execFileSync('ffmpeg', [
          ...['-loglevel', 'error', '-f', 'lavfi', '-i', `color=${color}:s=704x1280:r=24:d=1.04`],
          ...['-pix_fmt', 'yuv420p', file],
        ]);
        return { file, key: '', durationMs: 2000, voiceLine: "it's 100% fine: a, b" };
      });
      const output = await assemble(dir, scenes, await canDrawText());
      const checks = await inspect(output, 4000);
      expect(checks.filter((c) => c.verdict !== 'PASS')).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
