import { GenerationSpec } from '@yelio/contracts';
import { describe, expect, it } from 'vitest';
import fixtures from '../../contracts/fixtures/generation-specs.json' with { type: 'json' };

// The Go API validates against the same file (apps/api/api_test.go).
describe('shared generation spec fixtures', () => {
  it.each(fixtures)('$name', ({ kind, params, valid }) => {
    expect(GenerationSpec.safeParse({ kind, params }).success).toBe(valid);
  });
});
