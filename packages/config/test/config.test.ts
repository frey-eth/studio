import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/index.js';

const base = { DATABASE_URL: 'postgresql://x@localhost/db' };

describe('configuration', () => {
  it('spends nothing by default', () => {
    expect(loadConfig(base)).toMatchObject({ GPU_BACKEND: 'fake', GPU_BUDGET_LIMIT_USD: 47 });
  });

  it('cannot raise the GPU limit above the $50 ceiling', () => {
    expect(() => loadConfig({ ...base, GPU_BUDGET_LIMIT_USD: '51' })).toThrow(/GPU_BUDGET/);
  });

  it('requires credentials before using real GPUs and never echoes values', () => {
    const attempt = () =>
      loadConfig({ ...base, GPU_BACKEND: 'runpod', POD_TOKEN_SECRET: 'short-secret' });
    expect(attempt).toThrow(/RUNPOD_API_KEY/);
    expect(attempt).not.toThrow(/short-secret/);
  });

  it('refuses the fake backend in production', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'production' })).toThrow(/fake backend/);
  });
});
