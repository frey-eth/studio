import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BudgetLedger, usdToMicros } from '@yelio/budget';
import { createLogger } from '@yelio/telemetry';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { bannedHits, ConceptAgents } from '../src/agents.js';
import { ClaudeCodeLlm, costMicros, fakeLlm, type Llm } from '../src/llm.js';
import { db } from './harness.js';
import { resetDatabase } from '@yelio/db/testing';

beforeEach(async () => {
  await resetDatabase(db);
  await db.$executeRawUnsafe('TRUNCATE "BrandKit","Campaign" CASCADE');
});
afterAll(() => db.$disconnect());

async function queuedRun() {
  const brand = await db.brandKit.create({
    data: { name: 'Yelio', language: 'vi', voiceGuide: 'Ấm áp.', bannedPhrases: [], palette: {} },
  });
  const campaign = await db.campaign.create({
    data: {
      brandKitId: brand.id,
      name: 'c',
      objective: 'BRAND_AWARENESS',
      brief: {
        goal: 'Giới thiệu sản phẩm',
        audience: 'Người đi làm',
        keyMessage: '',
        callToAction: '',
        durationSec: 20,
      },
    },
  });
  return db.agentRun.create({
    data: {
      campaignId: campaign.id,
      agent: 'CREATIVE_DIRECTOR',
      model: '',
      promptVersion: 'test',
      input: {},
    },
  });
}

const agents = (llm: Llm | undefined, limit = 5) =>
  new ConceptAgents({
    db,
    ledger: new BudgetLedger(db),
    llm,
    log: createLogger('test', 'silent'),
    now: () => new Date(),
    monthlyLimitMicros: usdToMicros(limit),
    ledgerPrefix: '',
  });

const run = (id: string) => db.agentRun.findUniqueOrThrow({ where: { id } });
const spend = () => db.budgetPeriod.findFirst({ where: { category: 'LLM' } });

/** The fake, but billing 0.01 USD per call and letting a test rewrite the concepts. */
function billed(rewrite: (text: string, call: number) => string = (t) => t): Llm & { calls: number } {
  const llm = {
    model: 'fake',
    calls: 0,
    async complete(request: Parameters<Llm['complete']>[0]) {
      const reply = await fakeLlm.complete(request);
      const concepts = request.prompt.includes('RESEARCH NOTES');
      if (concepts) llm.calls++;
      return {
        ...reply,
        costMicros: 10_000n,
        text: concepts ? rewrite(reply.text, llm.calls) : reply.text,
      };
    },
  };
  return llm;
}

describe('concept agents', () => {
  it('stores five concepts, the research and the real cost, only once', async () => {
    const queued = await queuedRun();
    const service = agents(billed());
    await service.run(queued.id);
    await service.run(queued.id);
    expect((await run(queued.id)).status).toBe('SUCCEEDED');
    expect(await db.concept.count()).toBe(5);
    expect(await db.researchReport.count()).toBe(1);
    expect(await spend()).toMatchObject({ spentMicros: 30_000n, reservedMicros: 0n });
  });

  it('retries a banned phrase once, then accepts the fixed answer', async () => {
    const queued = await queuedRun();
    const llm = billed((t, call) => (call === 1 ? t.replace('Bình yên', 'Hẹn hò') : t));
    await agents(llm).run(queued.id);
    expect(llm.calls).toBe(2);
    expect((await run(queued.id)).status).toBe('SUCCEEDED');
  });

  it('stores nothing when the banned phrase stays', async () => {
    const queued = await queuedRun();
    await agents(billed((t) => t.replace('Bình yên', 'Dating'))).run(queued.id);
    expect(await run(queued.id)).toMatchObject({ status: 'FAILED' });
    expect(await db.concept.count()).toBe(0);
    expect(await db.campaign.findFirstOrThrow()).toMatchObject({ status: 'DRAFT' });
  });

  it('does not call the model without budget or without a key', async () => {
    const first = await queuedRun();
    const llm = billed();
    await agents(llm, 0).run(first.id);
    expect((await run(first.id)).error).toContain('ngân sách');
    expect(llm.calls).toBe(0);
    await db.agentRun.update({ where: { id: first.id }, data: { status: 'QUEUED' } });
    await agents(undefined).run(first.id);
    expect((await run(first.id)).error).toContain('Chưa cấu hình Claude');
  });

  it('writes a script and scenes for the chosen concept', async () => {
    const first = await queuedRun();
    await agents(billed()).run(first.id);
    const concept = await db.concept.findFirstOrThrow();
    const next = await db.agentRun.create({
      data: {
        campaignId: first.campaignId,
        agent: 'STORYBOARD_ARTIST',
        model: '',
        promptVersion: 'test',
        input: { conceptId: concept.id },
      },
    });
    await agents(billed()).run(next.id);
    expect((await run(next.id)).error).toBeNull();
    expect(await db.scene.count()).toBe(4);
    expect(await db.campaign.findFirstOrThrow()).toMatchObject({ status: 'STORYBOARD_READY' });
  });

  it('runs the CLI with only its own token and reads the structured result', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cli-'));
    const bin = join(dir, 'claude');
    await writeFile(
      bin,
      `#!/usr/bin/env node
console.log(JSON.stringify({ is_error: false, result: '', usage: { input_tokens: 3, output_tokens: 4 },
  structured_output: { env: Object.keys(process.env), args: process.argv.slice(2) } }));
`,
    );
    await chmod(bin, 0o755);
    process.env['RUNPOD_API_KEY'] = 'must-not-leak';
    const reply = await new ClaudeCodeLlm('t', 'm', bin).complete({ system: 's', prompt: 'p' });
    delete process.env['RUNPOD_API_KEY'];
    const seen = JSON.parse(reply.text) as { env: string[]; args: string[] };
    expect(seen.env).not.toContain('RUNPOD_API_KEY');
    expect(seen.args[seen.args.indexOf('--tools') + 1]).toBe('');
    expect(reply).toMatchObject({ inputTokens: 3, costMicros: 0n });
    await rm(dir, { recursive: true });
  });

  it('matches banned phrases case-insensitively and prices unknown models high', () => {
    const concept = { title: 'MATCHMAKING', hook: '', narrative: '', visualStyle: '', targetEmotion: '', rationale: '' };
    expect(bannedHits([concept], ['  '])).toEqual(['matchmaking']);
    expect(costMicros('claude-opus-5-5', 1000, 1000, 1)).toBe(34_000n);
    expect(costMicros('unknown', 1000, 1000, 0)).toBe(60_000n);
  });
});
