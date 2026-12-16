import { z } from 'zod';

/** Owner-mandated ceiling. Configuration can lower the limit but never raise it above this. */
export const GPU_BUDGET_CEILING_USD = 50;

const optional = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v === '' ? undefined : v));

const Env = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    DATABASE_URL: z.string().startsWith('postgres'),
    REDIS_URL: z.string().startsWith('redis').default('redis://localhost:56379'),
    GPU_BACKEND: z.enum(['fake', 'runpod']).default('fake'),
    GPU_BUDGET_LIMIT_USD: z.coerce.number().min(0).max(GPU_BUDGET_CEILING_USD).default(47),
    /** Claude spend has its own monthly cap. 'fake' returns canned concepts, for local runs. */
    LLM_BACKEND: z.enum(['anthropic', 'claude-code', 'fake']).default('anthropic'),
    LLM_BUDGET_LIMIT_USD: z.coerce.number().min(0).max(100).default(5),
    LLM_MODEL: z.string().default('claude-opus-5-5'),
    ANTHROPIC_API_KEY: optional,
    /** From `claude setup-token`, used when LLM_BACKEND=claude-code. */
    CLAUDE_CODE_OAUTH_TOKEN: optional,
    GPU_SESSION_MAX_USD: z.coerce.number().positive().max(GPU_BUDGET_CEILING_USD).default(2),
    GPU_IDLE_SECONDS: z.coerce.number().int().min(30).default(300),
    /** Time allowed for the pod to boot. The first boot downloads the models, so raise it then. */
    GPU_BOOT_TIMEOUT_SECONDS: z.coerce.number().int().min(120).max(3600).default(600),
    POD_NAMESPACE: z
      .string()
      .regex(/^[a-z0-9-]{3,30}$/)
      .default('yelio-dev'),
    /** COMMUNITY is cheaper but cannot mount a network volume: models download on every start. */
    RUNPOD_CLOUD: z.enum(['SECURE', 'COMMUNITY']).default('COMMUNITY'),
    RUNPOD_API_KEY: optional,
    RUNPOD_GPU_TYPE: optional,
    RUNPOD_POD_IMAGE: optional,
    RUNPOD_NETWORK_VOLUME_ID: optional,
    RUNPOD_DATA_CENTER: optional,
    POD_TOKEN_SECRET: optional,
    KEYFRAME_CHECKPOINT: z.string().min(1).default('flux1-schnell-fp8.safetensors'),
    STORAGE_DRIVER: z.enum(['local', 'r2']).default('local'),
    STORAGE_LOCAL_DIR: z.string().default('.data/storage'),
    R2_ACCOUNT_ID: optional,
    R2_BUCKET: optional,
    R2_ACCESS_KEY_ID: optional,
    R2_SECRET_ACCESS_KEY: optional,
    OTEL_EXPORTER_OTLP_ENDPOINT: optional,
    LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('info'),
  })
  .superRefine((env, ctx) => {
    const require = (names: (keyof typeof env)[], why: string) => {
      for (const name of names) {
        if (env[name] === undefined) {
          ctx.addIssue({ code: 'custom', path: [name], message: `required ${why}` });
        }
      }
    };
    if (env.GPU_BACKEND === 'runpod') {
      require([
        'RUNPOD_API_KEY',
        'RUNPOD_GPU_TYPE',
        'RUNPOD_POD_IMAGE',
        'POD_TOKEN_SECRET',
      ], 'when GPU_BACKEND=runpod');
      if (env.RUNPOD_CLOUD === 'SECURE') {
        require(['RUNPOD_NETWORK_VOLUME_ID', 'RUNPOD_DATA_CENTER'], 'when RUNPOD_CLOUD=SECURE');
      }
      if (env.POD_TOKEN_SECRET !== undefined && env.POD_TOKEN_SECRET.length < 32) {
        ctx.addIssue({ code: 'custom', path: ['POD_TOKEN_SECRET'], message: 'min 32 characters' });
      }
    }
    if (env.LLM_BACKEND === 'fake' && env.NODE_ENV === 'production') {
      ctx.addIssue({ code: 'custom', path: ['LLM_BACKEND'], message: 'fake is not allowed' });
    }
    if (env.GPU_BACKEND === 'fake' && env.NODE_ENV === 'production') {
      ctx.addIssue({
        code: 'custom',
        path: ['GPU_BACKEND'],
        message: 'fake backend would write fake spend into the production ledger',
      });
    }
    if (env.STORAGE_DRIVER === 'r2') {
      require([
        'R2_ACCOUNT_ID',
        'R2_BUCKET',
        'R2_ACCESS_KEY_ID',
        'R2_SECRET_ACCESS_KEY',
      ], 'when STORAGE_DRIVER=r2');
    }
  });

export type Config = z.infer<typeof Env>;

export function loadConfig(source: Record<string, string | undefined> = process.env): Config {
  const result = Env.safeParse(source);
  if (!result.success) {
    // Report names and reasons only, never values: they may be secrets.
    const issues = result.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid configuration:\n${issues.join('\n')}`);
  }
  return result.data;
}
