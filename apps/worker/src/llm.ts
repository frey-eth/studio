import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import type { z } from 'zod';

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

/** Canned answers for local runs and demos. Costs nothing. */
export const fakeLlm: Llm = {
  model: 'fake',
  complete(request) {
    const text = request.maxSearches
      ? 'Ghi chú thử nghiệm.'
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
