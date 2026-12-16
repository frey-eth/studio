import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod';

export interface LlmRequest {
  system: string;
  prompt: string;
  schema?: z.ZodType;
  /** Lets the model search the web, at most this many times. */
  maxSearches?: number;
}

export interface LlmReply {
  text: string;
  inputTokens: number;
  outputTokens: number;
  costMicros: bigint;
}

export interface Llm {
  readonly model: string;
  complete(request: LlmRequest): Promise<LlmReply>;
}

/** A reply that was billed but cannot be used (refusal, cut off). */
export class LlmReplyError extends Error {
  constructor(
    message: string,
    readonly reply: LlmReply,
  ) {
    super(message);
  }
}

/** USD per million tokens [input, output]. An unknown model is priced high, never low. */
const PRICES: Record<string, [number, number]> = {
  'claude-opus-5-5': [4, 20],
  'claude-opus-5': [5, 25],
  'claude-opus-4-8': [5, 25],
  'claude-sonnet-5-5': [2, 10],
};
const SEARCH_MICROS = 10_000; // $10 per 1,000 searches

export function costMicros(
  model: string,
  inputTokens: number,
  outputTokens: number,
  searches: number,
): bigint {
  const [input, output] = PRICES[model] ?? [10, 50];
  return BigInt(Math.ceil(inputTokens * input + outputTokens * output + searches * SEARCH_MICROS));
}

export class ClaudeLlm implements Llm {
  private readonly client: Anthropic;
  constructor(
    apiKey: string,
    readonly model: string,
  ) {
    this.client = new Anthropic({ apiKey });
  }

  async complete(request: LlmRequest): Promise<LlmReply> {
    const messages: Anthropic.Beta.BetaMessageParam[] = [
      { role: 'user', content: request.prompt },
    ];
    const total = { text: '', inputTokens: 0, outputTokens: 0, costMicros: 0n };
    // A long search turn can pause; send it back so the server continues it.
    for (let turn = 0; turn < 4; turn++) {
      const message = await this.client.beta.messages
        .stream({
          model: this.model,
          max_tokens: 16_000,
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
          system: request.system,
          messages,
          output_config: {
            effort: 'medium',
            ...(request.schema ? { format: zodOutputFormat(request.schema) } : {}),
          },
          ...(request.maxSearches
            ? {
                tools: [
                  {
                    type: 'web_search_20260318' as const,
                    name: 'web_search' as const,
                    max_uses: request.maxSearches,
                  },
                ],
              }
            : {}),
        })
        .finalMessage();
      const usage = message.usage;
      const input =
        usage.input_tokens +
        (usage.cache_creation_input_tokens ?? 0) +
        (usage.cache_read_input_tokens ?? 0);
      total.inputTokens += input;
      total.outputTokens += usage.output_tokens;
      total.costMicros += costMicros(
        message.model,
        input,
        usage.output_tokens,
        usage.server_tool_use?.web_search_requests ?? 0,
      );
      total.text += message.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
      if (message.stop_reason === 'pause_turn') {
        messages.push({ role: 'assistant', content: message.content });
        continue;
      }
      if (message.stop_reason !== 'end_turn') {
        throw new LlmReplyError(`Claude stopped early: ${message.stop_reason ?? 'unknown'}`, total);
      }
      return total;
    }
    throw new LlmReplyError('Claude did not finish the search turn', total);
  }
}

const CliResult = z.object({
  is_error: z.boolean(),
  result: z.string().default(''),
  structured_output: z.unknown().optional(),
  usage: z.object({ input_tokens: z.number(), output_tokens: z.number() }),
});
const CLI_TIMEOUT_MS = 8 * 60_000;

/**
 * Runs `claude -p` with a subscription token from `claude setup-token`. Plan usage, so
 * nothing is charged per call. The child process gets no other secret, an empty directory
 * and no tool except web search when research asks for it.
 */
export class ClaudeCodeLlm implements Llm {
  constructor(
    private readonly token: string,
    readonly model: string,
    private readonly binary = 'claude',
  ) {}

  async complete(request: LlmRequest): Promise<LlmReply> {
    const cwd = await mkdtemp(join(tmpdir(), 'yelio-claude-'));
    const tools = request.maxSearches ? 'WebSearch' : '';
    const args = [
      '-p',
      ...['--output-format', 'json'],
      ...['--model', this.model],
      ...['--system-prompt', request.system],
      ...['--tools', tools],
      ...(tools ? ['--allowedTools', tools] : []),
      '--strict-mcp-config',
      ...['--setting-sources', ''],
      '--no-session-persistence',
      ...(request.schema
        ? ['--json-schema', JSON.stringify(z.toJSONSchema(request.schema, { io: 'input' }))]
        : []),
    ];
    try {
      const out = await this.exec(args, request.prompt, cwd);
      let parsed: z.infer<typeof CliResult>;
      try {
        parsed = CliResult.parse(JSON.parse(out));
      } catch {
        throw new Error(`Claude Code returned no result: ${out.slice(0, 300)}`);
      }
      if (parsed.is_error) throw new Error(`Claude Code: ${parsed.result.slice(0, 500)}`);
      return {
        text:
          parsed.structured_output === undefined
            ? parsed.result
            : JSON.stringify(parsed.structured_output),
        inputTokens: parsed.usage.input_tokens,
        outputTokens: parsed.usage.output_tokens,
        costMicros: 0n,
      };
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }

  private exec(args: string[], input: string, cwd: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.binary, args, {
        cwd,
        env: {
          PATH: process.env['PATH'],
          HOME: cwd,
          CLAUDE_CODE_OAUTH_TOKEN: this.token,
          DISABLE_AUTOUPDATER: '1',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        },
        timeout: CLI_TIMEOUT_MS,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
      child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
      child.on('error', reject);
      child.on('close', (code) => {
        // A failed run still prints its JSON result, which carries the reason.
        if (out.trim()) resolve(out);
        else reject(new Error(`Claude Code exited ${String(code)}: ${err.slice(0, 300)}`));
      });
      child.stdin.end(input);
    });
  }
}

/** Canned answers for local runs and demos. Costs nothing. */
export const fakeLlm: Llm = {
  model: 'fake',
  complete(request) {
    const text = request.maxSearches
      ? 'Ghi chú thử nghiệm.'
      : request.prompt.includes('SCRIPT TO STORYBOARD')
        ? JSON.stringify({
            scenes: [1, 2, 3, 4].map((n) => ({
              keyframePrompt: `test keyframe ${n}, warm morning light`,
              motionPrompt: 'slow push-in',
              voiceLine: 'Một ngày mới bắt đầu.',
              durationMs: 5000,
            })),
          })
        : request.prompt.includes('CHOSEN CONCEPT')
          ? JSON.stringify({ title: 'Kịch bản thử', lines: ['Một ngày mới bắt đầu.'] })
          : request.prompt.includes('RESEARCH NOTES')
        ? JSON.stringify({
            concepts: [1, 2, 3, 4, 5].map((n) => ({
              title: `Concept thử ${n}`,
              hook: 'Một buổi sáng yên tĩnh',
              narrative: 'Nhân vật bắt đầu ngày mới.',
              visualStyle: 'Ánh sáng ấm, điện ảnh',
              targetEmotion: 'Bình yên',
              rationale: 'Dữ liệu giả để chạy thử.',
            })),
          })
        : JSON.stringify({ insights: [{ finding: 'Phát hiện thử', sourceUrl: '' }] });
    return Promise.resolve({ text, inputTokens: 0, outputTokens: 0, costMicros: 0n });
  },
};
